// Passkeys (Face ID, Touch ID, Windows Hello, a phone's screen lock) as the monitor's second factor,
// in place of the TOTP code: sign-in is login + password + the passkey. A passkey is added only by a
// user signed in with TOTP who enters a fresh code again, so a stolen session can't add one. TOTP
// stays: it is how a new device is added and the way in when the passkey is gone.

import crypto from "crypto";
import { MonitorAuth } from "./MonitorAuth";
import { PrivateJsonFile } from "./PrivateJsonFile";
import { IExpected, IRegisteredCredential, verifyAssertion, verifyRegistration } from "../helper/WebAuthn";

export interface IPasskey extends IRegisteredCredential { name: string; createdAt: number; lastUsedAt?: number }
type TStore = { version: 1; users: Record<string, IPasskey[]> };

const CHALLENGE_TTL_MS = 2 * 60 * 1000;
const MAX_CHALLENGES = 1000;
const MAX_PER_USER = 10;

// One store of passkeys: the monitor's (next to its 2FA store) or the deployer hub's.
export class PasskeyStore {
    private file: PrivateJsonFile<TStore> | null = null;
    private fileFor: string | null | undefined;
    // challenge → what it was issued for; single use.
    private challenges = new Map<string, { purpose: "register" | "login"; login?: string; expires: number }>();

    constructor(private readonly fileOf: () => string | null) { }

    private store(): PrivateJsonFile<TStore> {
        const f = this.fileOf();
        if (!this.file || this.fileFor !== f) {
            this.fileFor = f;
            this.file = new PrivateJsonFile<TStore>(f, () => ({ version: 1, users: {} }), raw => {
                if (!raw || typeof raw !== "object" || typeof raw.users !== "object") throw new Error("no users");
                return { version: 1, users: raw.users };
            });
        }
        return this.file;
    }

    list(login: string): IPasskey[] { return this.store().get().users[login] ?? []; }

    challenge(purpose: "register" | "login", login?: string): string {
        const now = Date.now();
        for (const [c, v] of this.challenges) if (v.expires < now) this.challenges.delete(c);
        if (this.challenges.size >= MAX_CHALLENGES) this.challenges.delete(this.challenges.keys().next().value as string);
        const c = crypto.randomBytes(32).toString("base64url");
        this.challenges.set(c, { purpose, login, expires: now + CHALLENGE_TTL_MS });
        return c;
    }

    // The challenge the browser signed, taken out of clientDataJSON: valid, unexpired, for this purpose.
    private take(clientDataJSON: string, purpose: "register" | "login", login?: string): string {
        let c = "";
        try { c = String(JSON.parse(Buffer.from(clientDataJSON, "base64url").toString("utf-8")).challenge ?? ""); } catch { }
        const v = this.challenges.get(c);
        this.challenges.delete(c);
        if (!v || v.expires < Date.now() || v.purpose !== purpose || (v.login !== undefined && v.login !== login))
            throw new Error("the passkey challenge is unknown or expired — try again");
        return c;
    }

    register(login: string, name: string, r: { id: string; attestationObject: string; clientDataJSON: string }, rp: { origin: string; rpId: string }): IPasskey {
        const challenge = this.take(r.clientDataJSON, "register", login);
        const cred = verifyRegistration(r, { challenge, ...rp });
        const data = this.store().get();
        const mine = data.users[login] ?? [];
        if (mine.some(p => p.id === cred.id)) throw new Error("this passkey is already registered");
        if (mine.length >= MAX_PER_USER) throw new Error(`at most ${MAX_PER_USER} passkeys per user`);
        const passkey: IPasskey = { ...cred, name: name.trim().slice(0, 60) || "passkey", createdAt: Date.now() };
        if (!this.store().set({ ...data, users: { ...data.users, [login]: [...mine, passkey] } }))
            throw new Error("can't save the passkey on the server");
        return passkey;
    }

    remove(login: string, id: string): boolean {
        const data = this.store().get();
        const mine = data.users[login] ?? [];
        if (!mine.some(p => p.id === id)) return false;
        return this.store().set({ ...data, users: { ...data.users, [login]: mine.filter(p => p.id !== id) } });
    }

    /** null when the assertion is a valid passkey of `login`, otherwise the reason. Consumes the challenge. */
    verifyLogin(login: string, a: { id: string; authenticatorData: string; clientDataJSON: string; signature: string }, rp: { origin: string; rpId: string }): string | null {
        try {
            const challenge = this.take(a.clientDataJSON, "login");
            const data = this.store().get();
            const mine = data.users[login] ?? [];
            const cred = mine.find(p => p.id === a.id);
            if (!cred) return "this passkey is not registered for this login";
            const expected: IExpected = { challenge, ...rp };
            const signCount = verifyAssertion(a, cred, expected);
            this.store().set({ ...data, users: { ...data.users, [login]: mine.map(p => p.id === cred.id ? { ...p, signCount, lastUsedAt: Date.now() } : p) } });
            return null;
        } catch (e: any) {
            return "passkey: " + (e?.message ?? e);
        }
    }

    /** Test helper. */
    reset() { this.challenges.clear(); this.file = null; this.fileFor = undefined; }
}

/** The monitor's passkeys, next to its 2FA store. */
export const Passkeys = new PasskeyStore(() => MonitorAuth.storeFile("passkeys"));
