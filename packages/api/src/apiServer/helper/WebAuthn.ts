// WebAuthn (passkeys) verification on node:crypto: what a relying party has to check, and no more.
// Registration keeps the credential's public key; attestation is not checked ("none" is requested),
// so a passkey proves possession of a key the user registered while signed in, not its make.
// Specs: W3C Web Authentication Level 2 §7.1 (registration), §7.2 (assertion); RFC 8949 (CBOR);
// RFC 8152 (COSE keys).

import crypto from "crypto";

// ---- CBOR: the subset WebAuthn uses (no tags, no indefinite lengths, no floats) ----

export function cborDecode(buf: Buffer, offset = 0): { value: any; offset: number } {
    if (offset >= buf.length) throw new Error("CBOR: unexpected end");
    const first = buf[offset++];
    const major = first >> 5, info = first & 0x1f;
    let len: number;
    if (info < 24) len = info;
    else if (info === 24) { len = buf.readUInt8(offset); offset += 1; }
    else if (info === 25) { len = buf.readUInt16BE(offset); offset += 2; }
    else if (info === 26) { len = buf.readUInt32BE(offset); offset += 4; }
    else if (info === 27) {
        const big = buf.readBigUInt64BE(offset); offset += 8;
        if (big > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error("CBOR: integer too large");
        len = Number(big);
    } else throw new Error("CBOR: unsupported length encoding");

    switch (major) {
        case 0: return { value: len, offset };
        case 1: return { value: -1 - len, offset };
        case 2: case 3: {
            if (offset + len > buf.length) throw new Error("CBOR: string past the end");
            const bytes = buf.subarray(offset, offset + len);
            return { value: major === 2 ? Buffer.from(bytes) : bytes.toString("utf-8"), offset: offset + len };
        }
        case 4: {
            const arr: any[] = [];
            for (let i = 0; i < len; i++) { const r = cborDecode(buf, offset); arr.push(r.value); offset = r.offset; }
            return { value: arr, offset };
        }
        case 5: {
            const map = new Map<any, any>();
            for (let i = 0; i < len; i++) {
                const k = cborDecode(buf, offset), v = cborDecode(buf, k.offset);
                map.set(k.value, v.value); offset = v.offset;
            }
            return { value: map, offset };
        }
        case 7:
            if (info === 20) return { value: false, offset };
            if (info === 21) return { value: true, offset };
            if (info === 22) return { value: null, offset };
            throw new Error("CBOR: unsupported simple value");
        default:
            throw new Error("CBOR: unsupported type " + major);
    }
}

// ---- authenticator data ----

export interface IAuthData {
    rpIdHash: Buffer;
    flags: { userPresent: boolean; userVerified: boolean; attested: boolean };
    signCount: number;
    credentialId?: Buffer;
    publicKey?: Map<number, any>;   // COSE key
}

export function parseAuthData(buf: Buffer): IAuthData {
    if (buf.length < 37) throw new Error("authenticator data too short");
    const f = buf[32];
    const out: IAuthData = {
        rpIdHash: buf.subarray(0, 32),
        flags: { userPresent: !!(f & 0x01), userVerified: !!(f & 0x04), attested: !!(f & 0x40) },
        signCount: buf.readUInt32BE(33),
    };
    if (out.flags.attested) {
        if (buf.length < 55) throw new Error("attested credential data too short");
        const idLen = buf.readUInt16BE(53);
        out.credentialId = buf.subarray(55, 55 + idLen);
        const key = cborDecode(buf, 55 + idLen).value;
        if (!(key instanceof Map)) throw new Error("credential public key is not a COSE map");
        out.publicKey = key;
    }
    return out;
}

// ---- COSE key → node key ----

export const COSE_ALGS = { ES256: -7, EdDSA: -8, RS256: -257 } as const;

export function coseToPublicKey(cose: Map<number, any>): { key: crypto.KeyObject; alg: number } {
    const kty = cose.get(1), alg = cose.get(3);
    const b64u = (b: Buffer) => Buffer.from(b).toString("base64url");
    if (kty === 2 && alg === COSE_ALGS.ES256 && cose.get(-1) === 1)
        return { alg, key: crypto.createPublicKey({ key: { kty: "EC", crv: "P-256", x: b64u(cose.get(-2)), y: b64u(cose.get(-3)) }, format: "jwk" }) };
    if (kty === 1 && alg === COSE_ALGS.EdDSA && cose.get(-1) === 6)
        return { alg, key: crypto.createPublicKey({ key: { kty: "OKP", crv: "Ed25519", x: b64u(cose.get(-2)) }, format: "jwk" }) };
    if (kty === 3 && alg === COSE_ALGS.RS256)
        return { alg, key: crypto.createPublicKey({ key: { kty: "RSA", n: b64u(cose.get(-1)), e: b64u(cose.get(-2)) }, format: "jwk" }) };
    throw new Error(`unsupported credential key (kty ${kty}, alg ${alg})`);
}

// ---- checks shared by both ceremonies ----

export interface IExpected { challenge: string; origin: string; rpId: string }

function checkClientData(clientDataJSON: Buffer, type: string, e: IExpected): void {
    let cd: any;
    try { cd = JSON.parse(clientDataJSON.toString("utf-8")); } catch { throw new Error("clientDataJSON is not JSON"); }
    if (cd?.type !== type) throw new Error(`clientData.type is not ${type}`);
    const a = Buffer.from(String(cd?.challenge ?? "")), b = Buffer.from(e.challenge);
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) throw new Error("challenge mismatch");
    if (cd?.origin !== e.origin) throw new Error(`origin ${cd?.origin} is not ${e.origin}`);
    if (cd?.crossOrigin === true) throw new Error("cross-origin ceremony");
}

function checkAuthData(ad: IAuthData, e: IExpected): void {
    const expectedHash = crypto.createHash("sha256").update(e.rpId).digest();
    if (!crypto.timingSafeEqual(ad.rpIdHash, expectedHash)) throw new Error("rpIdHash mismatch");
    if (!ad.flags.userPresent) throw new Error("user not present");
    if (!ad.flags.userVerified) throw new Error("user not verified (no biometrics or device PIN)");
}

// ---- registration ----

export interface IRegisteredCredential { id: string; publicKey: string; alg: number; signCount: number }

/** Checks a navigator.credentials.create() result. Inputs are base64url, as the browser gives them. */
export function verifyRegistration(r: { id: string; attestationObject: string; clientDataJSON: string }, e: IExpected): IRegisteredCredential {
    checkClientData(Buffer.from(r.clientDataJSON, "base64url"), "webauthn.create", e);
    const att = cborDecode(Buffer.from(r.attestationObject, "base64url")).value;
    if (!(att instanceof Map) || !Buffer.isBuffer(att.get("authData"))) throw new Error("attestationObject has no authData");
    const ad = parseAuthData(att.get("authData"));
    checkAuthData(ad, e);
    if (!ad.credentialId || !ad.publicKey) throw new Error("no attested credential");
    const id = ad.credentialId.toString("base64url");
    if (id !== r.id) throw new Error("credential id mismatch");
    const { key, alg } = coseToPublicKey(ad.publicKey);
    return { id, alg, signCount: ad.signCount, publicKey: key.export({ type: "spki", format: "der" }).toString("base64") };
}

// ---- assertion (sign-in) ----

/** Checks a navigator.credentials.get() result against a stored credential. Returns the new signCount. */
export function verifyAssertion(a: { authenticatorData: string; clientDataJSON: string; signature: string },
    cred: { publicKey: string; alg: number; signCount: number }, e: IExpected): number {
    const clientData = Buffer.from(a.clientDataJSON, "base64url");
    checkClientData(clientData, "webauthn.get", e);
    const authData = Buffer.from(a.authenticatorData, "base64url");
    const ad = parseAuthData(authData);
    checkAuthData(ad, e);
    const key = crypto.createPublicKey({ key: Buffer.from(cred.publicKey, "base64"), format: "der", type: "spki" });
    const signed = Buffer.concat([authData, crypto.createHash("sha256").update(clientData).digest()]);
    const ok = crypto.verify(cred.alg === COSE_ALGS.EdDSA ? null : "sha256", signed, key, Buffer.from(a.signature, "base64url"));
    if (!ok) throw new Error("signature is invalid");
    // A counter that doesn't grow means a cloned authenticator; 0 means the authenticator keeps none (Apple).
    if ((ad.signCount > 0 || cred.signCount > 0) && ad.signCount <= cred.signCount) throw new Error("signature counter did not increase");
    return ad.signCount;
}

/** The relying party of a page: its origin must be https (http only for localhost). */
export function relyingParty(origin: unknown): { origin: string; rpId: string } | null {
    if (typeof origin !== "string") return null;
    let u: URL;
    try { u = new URL(origin); } catch { return null; }
    const local = ["localhost", "127.0.0.1", "[::1]"].includes(u.hostname);
    if (u.protocol !== "https:" && !(u.protocol === "http:" && local)) return null;
    if (u.origin !== origin) return null;
    return { origin: u.origin, rpId: u.hostname };
}
