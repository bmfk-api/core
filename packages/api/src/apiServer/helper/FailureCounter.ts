import crypto from "crypto";
import net from "net";

// Failures per key (a login, an address): `max` of them lock the key for `lockMs`; failures older than `lockMs` are
// forgotten. Bounded: random keys can't grow it past `cap` (the oldest unlocked entries go first), and a long key is
// kept as its hash.
export class FailureCounter {
    private entries = new Map<string, { count: number, lockedUntil: number, lastAt: number }>();

    constructor(private max: number, private lockMs: number, private cap = 10_000) {}

    lockedFor(key: string, now = Date.now()): number {
        const e = this.entries.get(FailureCounter.short(key));
        return e && e.lockedUntil > now ? e.lockedUntil - now : 0;
    }

    fail(key: string, now = Date.now()) {
        const k = FailureCounter.short(key);
        let e = this.entries.get(k);
        if (e && e.lockedUntil > now) return;
        if (e && (e.lockedUntil || now - e.lastAt > this.lockMs)) e = undefined;    // its lock is over, or it was long ago
        e = e ?? { count: 0, lockedUntil: 0, lastAt: now };
        e.count++;
        e.lastAt = now;
        if (e.count >= this.max) e.lockedUntil = now + this.lockMs;
        this.entries.delete(k);   // re-inserted: the map stays in last-failure order
        this.entries.set(k, e);
        this.prune(now);
    }

    /** Takes one failure back, and the lock it caused. */
    refund(key: string) {
        const k = FailureCounter.short(key);
        const e = this.entries.get(k);
        if (!e) return;
        e.count--;
        if (e.count < this.max) e.lockedUntil = 0;
        if (e.count <= 0) this.entries.delete(k);
    }

    clear(key: string) { this.entries.delete(FailureCounter.short(key)); }

    get size(): number { return this.entries.size; }

    private static short(key: string): string {
        return key.length <= 128 ? key : "sha256:" + crypto.createHash("sha256").update(key).digest("base64");
    }

    private prune(now: number) {
        if (this.entries.size <= this.cap) return;
        for (const [k, e] of this.entries) {
            if (this.entries.size <= this.cap) return;
            if (e.lockedUntil <= now) this.entries.delete(k);
        }
        for (const k of this.entries.keys()) {
            if (this.entries.size <= this.cap) return;
            this.entries.delete(k);
        }
    }
}

// Failed sign-ins: per login (PCI DSS 8.3.4 — the user ID is locked after at most `max` failures, from anywhere)
// and per address over all logins, so one address can't go through many logins. A login can still be locked by
// anyone who can reach the sign-in: keep it behind an address list (monitorAllowedIps, hub_allowed_ips).
// Behind a proxy the address must be the client's (X-Real-IP from trustedProxies), or everyone shares one.
export class SignInLimiter {
    private perLogin: FailureCounter;
    private perIp: FailureCounter;

    constructor(max: number, lockMs: number, maxPerIp = max * 5) {
        this.perLogin = new FailureCounter(max, lockMs);
        this.perIp = new FailureCounter(maxPerIp, lockMs);
    }

    lockedFor(login: string, ip?: string | null, now = Date.now()): number {
        return Math.max(this.perLogin.lockedFor(login, now), ip ? this.perIp.lockedFor(SignInLimiter.network(ip), now) : 0);
    }

    /**
     * Takes one attempt before anything is checked, as if it had already failed: requests sent at once can't try more
     * than `max` passwords while the first ones are still being hashed. Then `succeeded()` or `giveBack()`; a failed one
     * needs nothing more. Returns how long the login or the address is locked (ms), 0 when the attempt may go on.
     */
    take(login: string, ip?: string | null, now = Date.now()): number {
        const locked = this.lockedFor(login, ip, now);
        if (!locked) this.fail(login, ip, now);
        return locked;
    }

    /** The attempt was right: the login starts afresh, the address gets this attempt back. */
    succeeded(login: string, ip?: string | null) {
        this.perLogin.clear(login);
        if (ip) this.perIp.refund(SignInLimiter.network(ip));
    }

    /** The attempt doesn't count: nothing wrong was given. */
    giveBack(login: string, ip?: string | null) {
        this.perLogin.refund(login);
        if (ip) this.perIp.refund(SignInLimiter.network(ip));
    }

    fail(login: string, ip?: string | null, now = Date.now()) {
        this.perLogin.fail(login, now);
        if (ip) this.perIp.fail(SignInLimiter.network(ip), now);
    }

    /** One subscriber has a whole IPv6 /64 to choose addresses from: it counts as one address. */
    static network(ip: string): string {
        if (!net.isIPv6(ip)) return ip;
        const v4 = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(ip);
        if (v4) return v4[1];
        const [head, tail] = ip.split("%")[0].split("::");
        const left = head ? head.split(":") : [], right = tail ? tail.split(":") : [];
        const groups = tail === undefined ? left : [...left, ...Array(Math.max(0, 8 - left.length - right.length)).fill("0"), ...right];
        return groups.slice(0, 4).map(g => parseInt(g, 16).toString(16)).join(":") + "::/64";
    }
}
