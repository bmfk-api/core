import crypto from "crypto";
import { logCrit } from "../LogService";

const MINUTE = 60_000;

/**
 * Used nonces, each kept until the request that brought it could no longer pass the time window. One that still could is
 * never dropped to make room for others: a captured request would work again. Instead a client that has used up its share
 * (or all of them together the whole) is refused until its oldest nonces expire. Only requests with a valid signature
 * get here, so nobody else can fill it.
 */
export class NonceStore {
    // client → minute of expiry → nonces: a whole minute is dropped at once.
    private clients = new Map<string, { size: number, minutes: Map<number, Set<string>> }>();
    private size = 0;
    private purgedAt = 0;
    private warnedAt = 0;

    constructor(private readonly name: string, private readonly perClient = 1_000_000, private readonly total = 2_000_000) {}

    has(client: string, nonce: string, now = Date.now()): boolean {
        this.purge(now);
        const n = NonceStore.short(nonce);
        for (const set of this.clients.get(client)?.minutes.values() ?? []) if (set.has(n)) return true;
        return false;
    }

    /** Whether the client's next request must be refused: there is no room to remember its nonce. */
    full(client: string, now = Date.now()): boolean {
        this.purge(now);
        const mine = this.clients.get(client)?.size ?? 0;
        if (mine < this.perClient && this.size < this.total) return false;
        if (now - this.warnedAt >= MINUTE) {
            this.warnedAt = now;
            logCrit(`${this.name}: signed requests of "${client}" are refused — ${mine < this.perClient ? `${this.size} of all clients` : `${mine} of this client`} came within the last minutes, more than can be remembered to refuse repeated ones`);
        }
        return true;
    }

    /** Remembers the nonce until `expiresAt` (epoch ms). */
    add(client: string, nonce: string, expiresAt: number) {
        let c = this.clients.get(client);
        if (!c) this.clients.set(client, c = { size: 0, minutes: new Map() });
        const minute = Math.floor(expiresAt / MINUTE) + 1;
        let set = c.minutes.get(minute);
        if (!set) c.minutes.set(minute, set = new Set());
        const n = NonceStore.short(nonce);
        if (set.has(n)) return;
        set.add(n);
        c.size++;
        this.size++;
    }

    private purge(now: number) {
        const minute = Math.floor(now / MINUTE);
        if (minute === this.purgedAt) return;
        this.purgedAt = minute;
        for (const [client, c] of this.clients) {
            for (const [m, set] of c.minutes) {
                if (m > minute) continue;
                c.minutes.delete(m);
                c.size -= set.size;
                this.size -= set.size;
            }
            if (!c.size) this.clients.delete(client);
        }
    }

    // A client chooses its nonces: a long one is kept as its hash.
    private static short(nonce: string): string {
        return nonce.length <= 44 ? nonce : crypto.createHash("sha256").update(nonce).digest("base64");
    }
}
