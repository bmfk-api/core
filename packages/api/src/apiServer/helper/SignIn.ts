import crypto from "crypto";
import { PasswordHash } from "./PasswordHash";

// Common to the built-in sign-ins: the monitor, the API documentation, the deployer's hub and the deploy review.

// scrypt runs in libuv's thread pool (4 threads by default), which the application's own file, DNS and crypto calls need too.
const AT_ONCE = 2, MAX_WAITING = 50;
// A longer password is wrong without hashing it.
const MAX_PASSWORD_LENGTH = 1024;
// The hash of no password.
const NOBODY = `scrypt$16384$8$1$${crypto.randomBytes(16).toString("base64")}$${crypto.randomBytes(32).toString("base64")}`;

let running = 0;
const waiting: (() => void)[] = [];

/**
 * Checks a password against its stored hash. Pass null for a login that doesn't exist: the answer takes the same time, so
 * it doesn't tell which logins do. Two are hashed at a time and 50 wait; beyond that the answer is null: not checked.
 */
export async function checkPassword(password: unknown, stored: string | null | undefined): Promise<boolean | null> {
    const real = PasswordHash.isHash(stored) && typeof password === "string" && password.length <= MAX_PASSWORD_LENGTH;
    if (running < AT_ONCE) running++;
    else {
        if (waiting.length >= MAX_WAITING) return null;
        await new Promise<void>(go => waiting.push(go));    // whoever finishes hands over its place
    }
    try {
        const ok = await PasswordHash.verify(real ? password as string : "", real ? stored as string : NOBODY);
        return ok && real;
    } finally {
        const next = waiting.shift();
        if (next) next(); else running--;
    }
}

export const SIGN_IN_BUSY = "Too many sign-ins at the moment, try again in a few seconds";

/** What a session was opened with: another password or 2FA secret since then ends it. */
export function credentialStamp(passwordHash: string | undefined, totpSecret: string | null): string {
    return crypto.createHash("sha256").update(JSON.stringify([passwordHash ?? null, totpSecret])).digest("hex");
}
