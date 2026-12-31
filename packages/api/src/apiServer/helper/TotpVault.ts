// The 2FA (TOTP) secrets on disk are encrypted (PCI DSS 8.3.2): AES-256-GCM, each bound to its login, with a key in a file
// of its own — 2fa.key next to the store, made at the first enrollment, or the file named by BMFK_2FA_KEY_FILE. Who has
// the key and the store has the secrets: for a backup or a copy of the store to be worthless, keep the key elsewhere.
//
// A store that already holds plain secrets stays plain until `bmfk encrypt-2fa`: an older release that runs beside this
// one (the other blue-green slot, a rollback) can't read encrypted ones.

import crypto from "crypto";
import fs from "fs";
import path from "path";

export const TOTP_KEY_FILE_ENV = "BMFK_2FA_KEY_FILE";

// enc:v1:<first 8 hex digits of the key's SHA-256>:<nonce (12 bytes), tag (16), ciphertext in base64url>
const SEALED = /^enc:v1:([0-9a-f]{8}):([A-Za-z0-9_-]{39,})$/;

const keyId = (key: Buffer) => crypto.createHash("sha256").update(key).digest("hex").slice(0, 8);
const boundTo = (login: string) => Buffer.from("bmfk-2fa\0" + login, "utf-8");

export class TotpVault {
    /** `store`: the file the secrets are kept in. */
    constructor(private readonly store: string) { }

    get keyFile(): string {
        const env = process.env[TOTP_KEY_FILE_ENV]?.trim();
        return env ? path.resolve(env) : path.join(path.dirname(this.store), "2fa.key");
    }

    static isSealed(stored: string): boolean { return stored.startsWith("enc:"); }

    /** The secret of a login from what the store holds. Throws when it can't be decrypted. */
    open(login: string, stored: string): string {
        if (!TotpVault.isSealed(stored)) return stored;
        const m = SEALED.exec(stored);
        if (!m) throw new Error("encrypted in a way this version doesn't know");
        const key = this.key();
        if (!key) throw new Error(`the key ${this.keyFile} is missing`);
        if (keyId(key) !== m[1]) throw new Error(`encrypted with the key ${m[1]}, but ${this.keyFile} holds ${keyId(key)}`);
        const data = Buffer.from(m[2], "base64url");
        try {
            const d = crypto.createDecipheriv("aes-256-gcm", key, data.subarray(0, 12), { authTagLength: 16 });
            d.setAAD(boundTo(login));
            d.setAuthTag(data.subarray(12, 28));
            return Buffer.concat([d.update(data.subarray(28)), d.final()]).toString("utf-8");
        } catch { throw new Error("damaged, or taken from another login"); }
    }

    seal(login: string, secret: string): string {
        const key = this.key() ?? this.makeKey();
        const nonce = crypto.randomBytes(12);
        const c = crypto.createCipheriv("aes-256-gcm", key, nonce, { authTagLength: 16 });
        c.setAAD(boundTo(login));
        const text = Buffer.concat([c.update(secret, "utf-8"), c.final()]);
        return `enc:v1:${keyId(key)}:${Buffer.concat([nonce, c.getAuthTag(), text]).toString("base64url")}`;
    }

    /** What to store for a new enrollment. `stored`: the secrets the store holds already. */
    forStore(login: string, secret: string, stored: string[]): string {
        if (stored.some(s => !TotpVault.isSealed(s))) return secret;
        // A new key would only hide that the old one is gone, and be in the way when it is restored.
        if (stored.length && !this.key()) throw new Error(`the key ${this.keyFile} is missing, and ${this.store} has secrets encrypted with it`);
        return this.seal(login, secret);
    }

    private key(): Buffer | null {
        let text: string;
        try { text = fs.readFileSync(this.keyFile, "utf-8"); }
        catch (e: any) {
            if (e?.code === "ENOENT") return null;
            throw new Error(`the key ${this.keyFile} can't be read (${e?.code ?? e})`);
        }
        const key = Buffer.from(text.trim(), "base64");
        if (key.length !== 32) throw new Error(`${this.keyFile} is not a key: 32 bytes in base64 (openssl rand -base64 32)`);
        return key;
    }

    private makeKey(): Buffer {
        const file = this.keyFile, tmp = `${file}.${crypto.randomBytes(6).toString("hex")}.tmp`;
        fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
        const fd = fs.openSync(tmp, "wx", 0o600);
        try {
            fs.writeSync(fd, crypto.randomBytes(32).toString("base64") + "\n");
            fs.fsyncSync(fd);
        } finally { fs.closeSync(fd); }
        // Never over the key that another process (the other slot, a pm2 worker) made meanwhile.
        try { fs.linkSync(tmp, file); }
        catch (e: any) { if (e?.code !== "EEXIST") fs.copyFileSync(tmp, file, fs.constants.COPYFILE_EXCL); }
        finally { fs.rmSync(tmp, { force: true }); }
        const key = this.key();
        if (!key) throw new Error(`the key ${file} can't be made`);
        return key;
    }
}

/** Encrypts the secrets of a store that are plain (or the other way round). `write` false: only counts them. */
export function convertTotpStore(file: string, to: "encrypted" | "plain", write: boolean): { total: number, changed: number } {
    const doc = JSON.parse(fs.readFileSync(file, "utf-8"));
    const vault = new TotpVault(file);
    let total = 0, changed = 0;
    // The monitor's store has a section per project, the deployer's one list.
    for (const users of [doc?.users, ...Object.values<any>(doc?.projects ?? {}).map(p => p?.users)])
        for (const [login, r] of Object.entries<any>(users ?? {})) {
            if (typeof r?.secret !== "string" || !r.secret) continue;
            total++;
            if (TotpVault.isSealed(r.secret) === (to === "encrypted")) continue;
            changed++;
            if (write) r.secret = to === "encrypted" ? vault.seal(login, r.secret) : vault.open(login, r.secret);
        }
    if (write && changed) {
        const tmp = file + ".tmp";
        fs.writeFileSync(tmp, JSON.stringify(doc, null, 2), { encoding: "utf-8", mode: 0o600 });
        fs.renameSync(tmp, file);
    }
    return { total, changed };
}
