import crypto from "crypto";

// A software authenticator: what a phone does for navigator.credentials, for the passkey tests.

export function cbor(v: any): Buffer {
    const head = (major: number, n: number) => n < 24 ? Buffer.from([major << 5 | n])
        : n < 256 ? Buffer.from([major << 5 | 24, n]) : n < 65536 ? Buffer.from([major << 5 | 25, n >> 8, n & 255])
        : (() => { const b = Buffer.alloc(5); b[0] = major << 5 | 26; b.writeUInt32BE(n, 1); return b; })();
    if (typeof v === "number") return v >= 0 ? head(0, v) : head(1, -1 - v);
    if (Buffer.isBuffer(v)) return Buffer.concat([head(2, v.length), v]);
    if (typeof v === "string") { const b = Buffer.from(v); return Buffer.concat([head(3, b.length), b]); }
    if (v instanceof Map) return Buffer.concat([head(5, v.size), ...[...v].flatMap(([k, x]) => [cbor(k), cbor(x)])]);
    throw new Error("cbor: " + typeof v);
}

export class Authenticator {
    keys = crypto.generateKeyPairSync("ec", { namedCurve: "P-256" });
    id = crypto.randomBytes(16);
    count = 0;
    constructor(readonly counts = false) { }
    private authData(rpId: string, flags: number, attested: boolean) {
        const count = Buffer.alloc(4); count.writeUInt32BE(this.counts ? ++this.count : 0);
        const parts: Buffer[] = [crypto.createHash("sha256").update(rpId).digest(), Buffer.from([flags]), count];
        if (attested) {
            const jwk = this.keys.publicKey.export({ format: "jwk" }) as any;
            const cose = new Map<number, any>([[1, 2], [3, -7], [-1, 1], [-2, Buffer.from(jwk.x, "base64url")], [-3, Buffer.from(jwk.y, "base64url")]]);
            const len = Buffer.alloc(2); len.writeUInt16BE(this.id.length);
            parts.push(Buffer.alloc(16), len, this.id, cbor(cose));
        }
        return Buffer.concat(parts);
    }
    create(challenge: string, origin: string, rpId: string, flags = 0x45) {
        const clientDataJSON = Buffer.from(JSON.stringify({ type: "webauthn.create", challenge, origin }));
        const attestationObject = cbor(new Map<string, any>([["fmt", "none"], ["attStmt", new Map()], ["authData", this.authData(rpId, flags, true)]]));
        return { id: this.id.toString("base64url"), attestationObject: attestationObject.toString("base64url"), clientDataJSON: clientDataJSON.toString("base64url") };
    }
    get(challenge: string, origin: string, rpId: string, flags = 0x05) {
        const clientDataJSON = Buffer.from(JSON.stringify({ type: "webauthn.get", challenge, origin }));
        const authenticatorData = this.authData(rpId, flags, false);
        const signature = crypto.sign("sha256", Buffer.concat([authenticatorData, crypto.createHash("sha256").update(clientDataJSON).digest()]), this.keys.privateKey);
        return { id: this.id.toString("base64url"), authenticatorData: authenticatorData.toString("base64url"), clientDataJSON: clientDataJSON.toString("base64url"), signature: signature.toString("base64url") };
    }
}

/** The current TOTP code of a base32 secret (offset in 30 s steps). */
export function totpCode(secret: string, offset = 0): string {
    const A = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
    let bits = 0, value = 0; const bytes: number[] = [];
    for (const ch of secret) { value = (value << 5) | A.indexOf(ch); bits += 5; if (bits >= 8) { bytes.push((value >>> (bits - 8)) & 255); bits -= 8; } }
    const counter = Math.floor(Date.now() / 30000) + offset, buf = Buffer.alloc(8);
    buf.writeUInt32BE(Math.floor(counter / 2 ** 32), 0); buf.writeUInt32BE(counter >>> 0, 4);
    const h = crypto.createHmac("sha1", Buffer.from(bytes)).update(buf).digest(), o = h[19] & 15;
    return String((((h[o] & 127) << 24) | (h[o + 1] << 16) | (h[o + 2] << 8) | h[o + 3]) % 1e6).padStart(6, "0");
}
