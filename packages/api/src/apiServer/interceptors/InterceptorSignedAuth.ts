import crypto from "crypto";
import fs from "fs";
import { IInterceptor } from "../APIService";
import { JSONStableStringify } from "../helper/JSONStableStringify";
import DefaultErrors from "../structures/DefaultErrors";
import { IRequest } from "../structures/Interfaces";
import { isMultipart } from "../helper/Uploads";

// Request signing with Ed25519 key pairs: the client holds the private key, the server only the
// public one — so nothing on the server can be stolen and replayed (unlike an HMAC key or a
// password hash used as a bearer).
//
//   Authorization: Signature kid="<key id>", ts="<epoch ms>", nonce="<random>", digest="<hex>", sig="<base64>"
//
// The signature covers, one per line:
//   bmfk-sig-v1 · METHOD · URL path · ts · nonce · digest = sha256(stable JSON of { data, files })
// where `data` is the request's fields as sent (JSON or form body, plus query) and `files` maps
// every uploaded field to the sha256 of its content. So a captured request can't be replayed
// (nonce), reused later (ts window), or pointed at another path, other fields or another file.
// The digest is also sent in the header, so a request with files is checked before its body is read;
// the fields and files received must then hash to it. Required with files, optional otherwise.
//
// Keys are base64 DER: the public key as SPKI ("MCowBQYDK2VwAyEA…"), the private one as PKCS#8.

export interface ISignedAuthResult { kid: string }

export interface ISignedAuthVerdict {
    present: boolean;     // a Signature header was sent at all
    kid?: string;         // verified key id
    error?: string;       // why it failed (for the server log — the caller decides what to reveal)
    pending?: boolean;    // precheck() only: the header holds, the signature is checked once the body is received
}

// digest: the one in the header, whose signature is already checked; the fields and files received must match it.
interface IPending { kid: string; ts: string; nonce: string; sig: string; key: crypto.KeyObject; nonceKey: string; digest?: string }

const SCHEME = "signature ";
const VERSION = "bmfk-sig-v1";

export class InterceptorSignedAuth implements IInterceptor<ISignedAuthResult> {

    // Same window as InterceptorPayAuth: a little skew into the future, a tight past — the past
    // bound is what limits how long a captured request stays usable.
    static TS_PAST_SEC = 300;
    static TS_FUTURE_SEC = 60;
    private static readonly NONCE_MAX = 100_000;

    // kid:nonce → epoch ms after which it may be forgotten. Same TTL for all, so insertion order
    // is expiry order. Shared by every instance in the process.
    private static nonceSeen = new Map<string, number>();
    // Nonces whose check is still running (key lookup, file hashing): a parallel copy is refused.
    private static nonceChecking = new Set<string>();

    // resolveKey(kid) → that key's public key (base64 SPKI), or null when the kid is unknown.
    constructor(private resolveKey: (kid: string) => Promise<string | null | undefined> | string | null | undefined) {}

    // ---- server ----

    // A request with files is checked in two steps: the header before the body is read (a refused caller writes
    // nothing to disk), the signature against the fields and files once they are received. Keyed by the raw request.
    private static states = new WeakMap<object, { ctx: IPending } | { verdict: ISignedAuthVerdict }>();

    async intercept(req: IRequest): Promise<ISignedAuthResult> {
        const v = isMultipart(req.headers ?? {}) ? await this.precheck(req) : await this.verify(req);
        if (!v.kid) throw { ...DefaultErrors.UNAUTHORIZED, details: v.present ? "Invalid signature" : "Signature required" };
        return { kid: v.kid };
    }

    /**
     * The first step for a request whose body is still to come: header, time window, nonce, key, and the signature over
     * the `digest` the header declares. The verdict has `pending: true`; `settle()` (APIService calls it once the files
     * are received) or `verify()` then checks that the fields and files received are what that digest says.
     */
    async precheck(req: IRequest): Promise<ISignedAuthVerdict> {
        const r = await this.begin(req);
        if ("verdict" in r) return r.verdict;
        if (!r.ctx.digest) {
            InterceptorSignedAuth.nonceChecking.delete(r.ctx.nonceKey);
            return { present: true, error: "no digest in the Signature header — a request with files is signed with it since @bmfk/api 1.5.4: update the client" };
        }
        const k = InterceptorSignedAuth.keyOf(req);
        InterceptorSignedAuth.states.set(k, { ctx: r.ctx });
        // A request that ends before it is settled frees its nonce for nobody but a new, valid signature.
        const done = () => { const st = InterceptorSignedAuth.states.get(k); if (st && "ctx" in st) { InterceptorSignedAuth.states.delete(k); InterceptorSignedAuth.nonceChecking.delete(r.ctx.nonceKey); } };
        const owner: any = req.response ?? req.raw;
        if (typeof owner?.once === "function") owner.once("close", done);
        return { present: true, kid: r.ctx.kid, pending: true };
    }

    /** Checks the signature of a prechecked request against what was received; null when none is pending. */
    static async settle(req: IRequest): Promise<ISignedAuthVerdict | null> {
        const k = InterceptorSignedAuth.keyOf(req);
        const st = InterceptorSignedAuth.states.get(k);
        if (!st) return null;
        if ("verdict" in st) return st.verdict;
        const verdict = await InterceptorSignedAuth.finish(req, st.ctx);
        InterceptorSignedAuth.states.set(k, { verdict });
        return verdict;
    }

    async verify(req: IRequest): Promise<ISignedAuthVerdict> {
        const settled = await InterceptorSignedAuth.settle(req);
        if (settled) return settled;
        const r = await this.begin(req);
        return "verdict" in r ? r.verdict : InterceptorSignedAuth.finish(req, r.ctx);
    }

    private static keyOf(req: IRequest): object { return (req.raw as object | undefined) ?? req; }

    // Everything but the signature itself. On success the nonce is held (nonceChecking) until finish() runs.
    private async begin(req: IRequest): Promise<{ verdict: ISignedAuthVerdict } | { ctx: IPending }> {
        const header = String(req.headers?.["authorization"] ?? "");
        if (!header.toLowerCase().startsWith(SCHEME)) return { verdict: { present: false } };

        const p = InterceptorSignedAuth.parseHeader(header.slice(SCHEME.length));
        const refuse = (error: string) => ({ verdict: { present: true, error } });
        if (!p.kid || !p.ts || !p.nonce || !p.sig) return refuse("malformed Signature header");
        if (!/^[A-Za-z0-9._@-]{1,128}$/.test(p.kid)) return refuse("malformed key id");
        if (!/^[A-Za-z0-9_-]{16,128}$/.test(p.nonce)) return refuse("malformed nonce");
        if (!/^\d{13}$/.test(p.ts)) return refuse("ts must be epoch milliseconds (13 digits)");
        if (p.digest !== undefined && !/^[0-9a-f]{64}$/.test(p.digest)) return refuse("malformed digest");

        const now = Date.now();
        const delta = Math.round((Number(p.ts) - now) / 1000);
        if (delta < -InterceptorSignedAuth.TS_PAST_SEC || delta > InterceptorSignedAuth.TS_FUTURE_SEC)
            return refuse(`ts out of window: off by ${delta}s — check the client's clock`);

        InterceptorSignedAuth.purge(now);
        const nonceKey = p.kid + ":" + p.nonce;
        if (InterceptorSignedAuth.nonceSeen.has(nonceKey) || InterceptorSignedAuth.nonceChecking.has(nonceKey))
            return refuse("nonce already used (replayed request)");
        InterceptorSignedAuth.nonceChecking.add(nonceKey);
        let ok = false;
        try {
            const publicKey = await this.resolveKey(p.kid);
            if (!publicKey) return refuse(`unknown key id "${p.kid}"`);
            let key: crypto.KeyObject;
            try { key = crypto.createPublicKey({ key: Buffer.from(publicKey, "base64"), format: "der", type: "spki" }); }
            catch { return refuse(`the public key of "${p.kid}" is not a valid Ed25519 key`); }
            // With a declared digest the signature is checked now, before any body: a wrong one costs nothing.
            if (p.digest && !InterceptorSignedAuth.verifySig(InterceptorSignedAuth.messageOf(InterceptorSignedAuth.methodOf(req), InterceptorSignedAuth.pathFor(req), p.ts, p.nonce, p.digest), key, p.sig))
                return refuse("signature does not match (wrong key, or the request was changed)");
            ok = true;
            return { ctx: { kid: p.kid, ts: p.ts, nonce: p.nonce, sig: p.sig, key, nonceKey, digest: p.digest } };
        } finally {
            if (!ok) InterceptorSignedAuth.nonceChecking.delete(nonceKey);
        }
    }

    // The signature against the fields (body and query) and the sha256 of every file; burns the nonce when it holds.
    private static async finish(req: IRequest, c: IPending): Promise<ISignedAuthVerdict> {
        try {
            if (InterceptorSignedAuth.nonceSeen.has(c.nonceKey)) return { present: true, error: "nonce already used (replayed request)" };
            const raw: any = req.raw ?? {};
            const files: Record<string, string> = {};
            for (const [field, f] of Object.entries((raw.files ?? {}) as Record<string, any>)) {
                // One hash per field is signed, so one file per field: the handler would get every file.
                if (Array.isArray(f) && f.length !== 1) return { present: true, error: `field "${field}" holds ${f.length} files — one file per field` };
                files[field] = await InterceptorSignedAuth.hashUpload(Array.isArray(f) ? f[0] : f);
            }
            const data = { ...(raw.body ?? {}), ...(raw.query ?? {}) };
            const digest = InterceptorSignedAuth.digest(data, files);
            if (c.digest ? digest !== c.digest
                : !InterceptorSignedAuth.verifySig(InterceptorSignedAuth.messageOf(InterceptorSignedAuth.methodOf(req), InterceptorSignedAuth.pathFor(req), c.ts, c.nonce, digest), c.key, c.sig))
                return { present: true, error: c.digest ? "signature does not match: the fields or files received differ from the signed digest" : "signature does not match (wrong key, or the request was changed)" };

            // Burnt only after a valid signature: otherwise anyone could spend a client's nonce.
            InterceptorSignedAuth.nonceSeen.set(c.nonceKey, Date.now() + (InterceptorSignedAuth.TS_PAST_SEC + InterceptorSignedAuth.TS_FUTURE_SEC) * 1000);
            return { present: true, kid: c.kid };
        } finally {
            InterceptorSignedAuth.nonceChecking.delete(c.nonceKey);
        }
    }

    private static verifySig(message: string, key: crypto.KeyObject, sig: string): boolean {
        try { return crypto.verify(null, Buffer.from(message), key, Buffer.from(sig, "base64")); } catch { return false; }
    }
    private static methodOf(req: IRequest): string { return String(req.method ?? (req.raw as any)?.method ?? "").toUpperCase(); }
    private static pathFor(req: IRequest): string {
        const raw: any = req.raw ?? {};
        return InterceptorSignedAuth.pathOf(raw.originalUrl ?? raw.url ?? req.endpoint ?? "");
    }

    private static purge(now: number) {
        const seen = InterceptorSignedAuth.nonceSeen;
        for (const [k, exp] of seen) { if (exp > now) break; seen.delete(k); }
        while (seen.size > InterceptorSignedAuth.NONCE_MAX) {
            const oldest = seen.keys().next().value;
            if (oldest === undefined) break;
            seen.delete(oldest);
        }
    }

    static parseHeader(s: string): Record<string, string> {
        const out: Record<string, string> = {};
        for (const part of s.split(",")) {
            const eq = part.indexOf("=");
            if (eq < 1) continue;
            let v = part.slice(eq + 1).trim();
            if (v.length > 1 && ((v[0] === '"' && v.endsWith('"')) || (v[0] === "'" && v.endsWith("'")))) v = v.slice(1, -1);
            out[part.slice(0, eq).trim().toLowerCase()] = v;
        }
        return out;
    }

    private static async hashUpload(f: any): Promise<string> {
        if (typeof f?.sha256 === "string" && /^[0-9a-f]{64}$/.test(f.sha256)) return f.sha256;   // counted while it was received
        if (f?.tempFilePath) return InterceptorSignedAuth.sha256File(f.tempFilePath);
        return crypto.createHash("sha256").update(f?.data ?? Buffer.alloc(0)).digest("hex");
    }

    // ---- shared by both sides ----

    static pathOf(url: string): string {
        try { return new URL(url, "http://localhost").pathname; } catch { return url; }
    }

    static message(method: string, path: string, ts: string, nonce: string, data: unknown, files: Record<string, string>): string {
        return InterceptorSignedAuth.messageOf(method, path, ts, nonce, InterceptorSignedAuth.digest(data, files));
    }

    /** sha256 of the stable JSON of { data, files }: what the signature covers of the fields and files. */
    static digest(data: unknown, files: Record<string, string>): string {
        // Through JSON first: the client hashes what it actually sends (undefined fields vanish).
        const payload = JSONStableStringify(JSON.parse(JSON.stringify({ data: data ?? {}, files })));
        return crypto.createHash("sha256").update(payload).digest("hex");
    }

    private static messageOf(method: string, path: string, ts: string, nonce: string, digest: string): string {
        return [VERSION, method, path, ts, nonce, digest].join("\n");
    }

    static sha256File(file: string): Promise<string> {
        return new Promise((resolve, reject) => {
            const h = crypto.createHash("sha256");
            fs.createReadStream(file).on("data", d => h.update(d)).on("error", reject).on("end", () => resolve(h.digest("hex")));
        });
    }

    // ---- client ----

    /** A fresh Ed25519 key pair, base64 DER: publicKey for the server, privateKey for the client. */
    static generateKeyPair(): { publicKey: string, privateKey: string } {
        const { publicKey, privateKey } = crypto.generateKeyPairSync("ed25519");
        return {
            publicKey: publicKey.export({ format: "der", type: "spki" }).toString("base64"),
            privateKey: privateKey.export({ format: "der", type: "pkcs8" }).toString("base64"),
        };
    }

    /** The public key that belongs to a private one — to check a pair, or to print it again. */
    static publicKeyOf(privateKey: string): string {
        const key = crypto.createPrivateKey({ key: Buffer.from(privateKey, "base64"), format: "der", type: "pkcs8" });
        return crypto.createPublicKey(key).export({ format: "der", type: "spki" }).toString("base64");
    }

    /**
     * The Authorization header for one request. `data` is exactly the fields sent (JSON body or
     * form fields); `files` maps form field → sha256 of the uploaded content. `nonce` is generated
     * when omitted; pass one when the caller needs to know it (a signed answer bound to it).
     */
    static sign(o: { privateKey: string, kid: string, method: string, url: string, data?: unknown, files?: Record<string, string>, nonce?: string }): string {
        const key = crypto.createPrivateKey({ key: Buffer.from(o.privateKey, "base64"), format: "der", type: "pkcs8" });
        const ts = String(Date.now());
        const nonce = o.nonce ?? crypto.randomBytes(18).toString("base64url");
        const digest = InterceptorSignedAuth.digest(o.data ?? {}, o.files ?? {});
        const message = InterceptorSignedAuth.messageOf(o.method.toUpperCase(), InterceptorSignedAuth.pathOf(o.url), ts, nonce, digest);
        const sig = crypto.sign(null, Buffer.from(message), key).toString("base64");
        // The digest lets a server check the signature before it reads a body (files); the signature covers it.
        return `Signature kid="${o.kid}", ts="${ts}", nonce="${nonce}", digest="${digest}", sig="${sig}"`;
    }
}
