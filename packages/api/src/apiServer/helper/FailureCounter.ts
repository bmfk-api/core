// Failed sign-ins per login: `max` failures lock the login for `lockMs`; failures older than `lockMs`
// are forgotten. Bounded: sign-ins with random logins can't grow it past `cap` (oldest unlocked
// entries go first).
export class FailureCounter {
    private entries = new Map<string, { count: number, lockedUntil: number, lastAt: number }>();

    constructor(private max: number, private lockMs: number, private cap = 10_000) {}

    lockedFor(login: string, now = Date.now()): number {
        const e = this.entries.get(login);
        return e && e.lockedUntil > now ? e.lockedUntil - now : 0;
    }

    fail(login: string, now = Date.now()) {
        let e = this.entries.get(login);
        if (e && e.lockedUntil <= now && now - e.lastAt > this.lockMs) e = undefined;
        e = e ?? { count: 0, lockedUntil: 0, lastAt: now };
        e.count++;
        e.lastAt = now;
        if (e.count >= this.max) { e.lockedUntil = now + this.lockMs; e.count = 0; }
        this.entries.delete(login);   // re-inserted: the map stays in last-failure order
        this.entries.set(login, e);
        this.prune(now);
    }

    clear(login: string) { this.entries.delete(login); }

    get size(): number { return this.entries.size; }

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
        return Math.max(this.perLogin.lockedFor(login, now), ip ? this.perIp.lockedFor(ip, now) : 0);
    }

    fail(login: string, ip?: string | null, now = Date.now()) {
        this.perLogin.fail(login, now);
        if (ip) this.perIp.fail(ip, now);
    }

    clear(login: string, _ip?: string | null) { this.perLogin.clear(login); }
}
