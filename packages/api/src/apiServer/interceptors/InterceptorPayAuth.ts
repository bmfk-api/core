
import crypto from "crypto";
import { IInterceptor } from "../APIService";
import { NonceStore } from "../helper/NonceStore";
import { ValidationModel, Validator } from "../helper/Validator";
import DefaultErrors from "../structures/DefaultErrors";
import { IRequest } from "../structures/Interfaces";
import { logError, logWarn } from "../LogService";


const _TAuthParams = {
	v: 0,
	ts: "",
	nonce: "",
	kid: "",
	alg: "",
	$__alg_optional: true,
	sig: ""
}
type TAuthParams = ValidationModel<typeof _TAuthParams>

/** A shared HMAC key: hex, at least 16 bytes. `v1: false` refuses the legacy v1 signature for this key. */
export interface IPayAuthKey { kid: string, key: string, v1?: boolean }

// v2 signs one field per line:  bmfk-payauth-v2 · METHOD · URL path · kid · ts · nonce · b64.
// The separators make the message unambiguous, and method, path and kid bind it to one endpoint and key.
// v1 signs b64 + ts + nonce glued together; kept for existing clients, see intercept().
const V2 = "bmfk-payauth-v2";


export class InterceptorPayAuth implements IInterceptor<any> {

	// Freshness window for `ts`. Asymmetric on purpose: we tolerate a little clock skew into the
	// future, but keep the past tight — the past bound is what limits how long a captured request
	// stays replayable.
	private static readonly TS_PAST_SEC = 300;
	private static readonly TS_FUTURE_SEC = 60;

	// Used nonces and v1 signatures, each kept until its ts is too old. Shared by every instance, so a request
	// accepted by one endpoint can't be replayed against another.
	private static nonces = new NonceStore("InterceptorPayAuth");
	private static warnedV1 = new Set<string>();

	private authorizationsPreset:IPayAuthKey[]|null|undefined;
	constructor(authorizations?:IPayAuthKey[]) {
		for (const a of authorizations ?? []) {
			const problem = InterceptorPayAuth.keyProblem(a.key);
			if (problem) throw new Error(`InterceptorPayAuth: key of "${a.kid}" ${problem}`);
		}
		this.authorizationsPreset = authorizations;
	}

	// Buffer.from(key, "hex") silently stops at the first non-hex character: a base64 key turns
	// into a few bytes or none at all, and an empty HMAC key lets anyone sign.
	private static keyProblem(key: unknown): string | null {
		if (typeof key !== "string" || !/^[0-9a-fA-F]*$/.test(key) || key.length % 2 !== 0)
			return "must be hex";
		if (key.length < 32)
			return "must be at least 16 bytes (32 hex characters)";
		return null;
	}

	async intercept(req: IRequest,authorizations?:IPayAuthKey[]): Promise<any> {
		
		const authScheme = "payauth "
		let headerData = req.headers["authorization"];
		if (!headerData)
			throw { ...DefaultErrors.UNAUTHORIZED, details: "No authorization header" }

		if (!headerData.toLowerCase().startsWith(authScheme))
			throw { ...DefaultErrors.UNAUTHORIZED, details: "wrong authorization scheme" }

		const b64 = req.data.b64;
		if (req.data.b64) {
			let json = null;
			try {
				json = Buffer.from(req.data.b64, "base64").toString("utf-8")
				json = JSON.parse(json);
			} catch (e) {
				throw { ...DefaultErrors.BAD_REQUEST, details: "JSON malformed" }
			}
			req.data = json;
		}


		const params = {} as TAuthParams;
		headerData.substring(authScheme.length).trim().split(",").forEach(v => {
			v = v.trim()
			// Split on the FIRST '=' only: a value may legitimately contain '=' (base64 padding),
			// and splitting on every '=' would silently drop the whole pair.
			const eq = v.indexOf("=");
			if (eq > 0) {
				const key = v.substring(0, eq).trim().toLowerCase();
				let value = v.substring(eq + 1).trim();
				if (value.length > 1 &&
					((value.startsWith("'") && value.endsWith("'")) ||
					 (value.startsWith('"') && value.endsWith('"')))) {
					value = value.substring(1, value.length - 1)
				}
				(params as any)[key] = value
			}
		});

		const errors = await Validator.validateStructure(_TAuthParams, params)
		if (errors)
			throw { ...DefaultErrors.UNAUTHORIZED, details: "Malformed authorization header", stack: errors }

		const version = String(params.v);
		if (version !== "1" && version !== "2")
			throw { ...DefaultErrors.UNAUTHORIZED, details: "Unsupported version: v=1 or v=2" }

		// `ts` is Unix epoch time — an epoch has no timezone, so a correct client in any zone produces
		// the same number; never hand it to Date.parse(), which reads a zone-less string as local time.
		// v2: milliseconds (13 digits) only. v1: seconds (10) or milliseconds (13); only the window check
		// normalizes to seconds, the signature uses the exact string the client sent.
		if (version === "2" ? !/^\d{13}$/.test(params.ts) : !/^\d{10}$/.test(params.ts) && !/^\d{13}$/.test(params.ts))
			throw { ...DefaultErrors.UNAUTHORIZED, details: version === "2"
				? "ts must be Unix epoch milliseconds (13 digits), UTC"
				: "ts must be Unix epoch seconds (10 digits) or milliseconds (13 digits), UTC" }

		const nowMs = Date.now();
		const nowSec = Math.floor(nowMs / 1000);
		const tsSec = params.ts.length === 13
			? Math.floor(parseInt(params.ts, 10) / 1000)
			: parseInt(params.ts, 10);
		const delta = tsSec - nowSec;   // >0 — client is ahead of us
		if (delta < -InterceptorPayAuth.TS_PAST_SEC || delta > InterceptorPayAuth.TS_FUTURE_SEC)
			// The delta is deliberately echoed back: ts is the caller's own value, so nothing is
			// leaked, and the number tells an integrator what is wrong at a glance — a whole-hour
			// offset means a timezone bug, a ragged one means an unsynced clock.
			throw { ...DefaultErrors.UNAUTHORIZED, details: `ts out of window: off by ${delta}s (server epoch ${nowSec})` }

		// In v1 the signature is remembered too: digits moved from the end of ts to the start of the nonce give a
		// new nonce with the same signature.
		const nonces = InterceptorPayAuth.nonces;
		const nonce = "n" + params.nonce, sigNonce = "s" + String(params.sig).toLowerCase();
		if (nonces.has(params.kid, nonce, nowMs) || (version === "1" && nonces.has(params.kid, sigNonce, nowMs)))
			throw { ...DefaultErrors.UNAUTHORIZED, details: "Duplicate nonce" }
		if (nonces.full(params.kid, nowMs))
			throw { ...DefaultErrors.TOO_MANY_REQUESTS }

		// The endpoint's own keys, else the constructor's. An empty list of its own means nobody: a filter that found no
		// key must not let every key in.
		authorizations ??= this.authorizationsPreset ?? [];
		if(authorizations.length === 0)
			throw { ...DefaultErrors.UNAUTHORIZED, details: "No authorizations provided" }

		for (let i of authorizations) {
			if (i.kid === params.kid) {
				// found key
				if (params.alg && params.alg.toLowerCase() === "hmac-sha256") {

					if (b64) {
						// Keys given per call skip the constructor's check.
						const problem = InterceptorPayAuth.keyProblem(i.key);
						if (problem) {
							logError(`InterceptorPayAuth: key of "${i.kid}" ${problem} — request refused`);
							throw { ...DefaultErrors.UNAUTHORIZED, details: "Key not usable" }
						}
						if (version === "1" && i.v1 === false)
							throw { ...DefaultErrors.UNAUTHORIZED, details: "PayAuth v1 is turned off for this key: sign with v=2" }
						const message = version === "2"
							? InterceptorPayAuth.message(String(req.method ?? "").toUpperCase(), InterceptorPayAuth.pathOf(req), params.kid, params.ts, params.nonce, b64)
							: b64 + params.ts + params.nonce;
						const sig = crypto.createHmac("sha256", Buffer.from(i.key, "hex")).update(message).digest("hex")
						// Constant-time compare: a plain === leaks, through response timing, how
						// many leading characters of a guess were right. Length is not secret, so
						// checking it first (timingSafeEqual throws on unequal lengths) is fine.
						const got = Buffer.from(String(params.sig), "utf-8");
						const want = Buffer.from(sig, "utf-8");
						if (got.length === want.length && crypto.timingSafeEqual(got, want)) {
							// Burn the nonce only now: recording it before verification would let
							// anyone invalidate a legitimate client's nonce with a junk signature.
							const expiresAt = (tsSec + InterceptorPayAuth.TS_PAST_SEC + 1) * 1000;
							nonces.add(params.kid, nonce, expiresAt);
							if (version === "1") nonces.add(params.kid, sigNonce, expiresAt);
							if (version === "1" && !InterceptorPayAuth.warnedV1.has(i.kid)) {
								InterceptorPayAuth.warnedV1.add(i.kid);
								logWarn(`InterceptorPayAuth: "${i.kid}" signs with PayAuth v1 — move it to v2 (InterceptorPayAuth.sign()), then set v1: false on its key`);
							}
							// Becomes req.interceptorResult, which is logged: everything but the secret.
							const { key: _secret, ...result } = i;
							return result;
						}
						// Never echo the expected signature — that would hand out a valid one.
						throw { ...DefaultErrors.UNAUTHORIZED, details: "Signature mismatch" }
					} else {
						throw { ...DefaultErrors.UNAUTHORIZED, details: "Can't calc signature, no b64" }
					}

				} else {
					throw { ...DefaultErrors.UNAUTHORIZED, details: "Unsupported alg" }
				}
			}
		}

		throw { ...DefaultErrors.UNAUTHORIZED, details: "Key not found" }
	}

	/** The v2 signed message. */
	static message(method: string, path: string, kid: string, ts: string, nonce: string, b64: string): string {
		return [V2, method, path, kid, ts, nonce, b64].join("\n");
	}

	private static pathOf(req: IRequest): string {
		const raw: any = req.raw ?? {};
		const url = String(raw.originalUrl ?? raw.url ?? req.endpoint ?? "");
		try { return new URL(url, "http://localhost").pathname; } catch { return url; }
	}

	/**
	 * Client side (v2): the Authorization header and the `b64` field for one request. `key` is the
	 * shared key in hex, `url` the address called (its path is signed), `data` the request body; send
	 * it as { b64 }.
	 */
	static sign(o: { key: string, kid: string, method: string, url: string, data: unknown, nonce?: string }): { authorization: string, b64: string } {
		const b64 = Buffer.from(JSON.stringify(o.data ?? {}), "utf-8").toString("base64");
		const ts = String(Date.now());
		const nonce = o.nonce ?? crypto.randomBytes(18).toString("base64url");
		const path = new URL(o.url, "http://localhost").pathname;
		const message = InterceptorPayAuth.message(o.method.toUpperCase(), path, o.kid, ts, nonce, b64);
		const sig = crypto.createHmac("sha256", Buffer.from(o.key, "hex")).update(message).digest("hex");
		return { authorization: `PayAuth v=2, ts=${ts}, nonce=${nonce}, kid=${o.kid}, alg=hmac-sha256, sig=${sig}`, b64 };
	}
}
