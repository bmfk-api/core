// The deployer's side of the apps' health alerts (alerts/Alerts.ts): Watchdog polls each app's control
// socket, and this decides what is worth a message.
//
// One message when a problem opens and one when it is resolved. An alert that opens again within
// `cooldownMs` of the last message about it waits out the cooldown, and is sent only if it is still
// open then: a flapping condition costs at most a pair of messages per cooldown.

import type { IAlert, IAlertFeed } from "../alerts/Alerts";

export interface IAlertMessage { proc: string; alert: IAlert; status: string }

export class AlertRelay {
    private seen = new Map<string, { boot: string; seq: number }>();
    private sent = new Map<string, { state: "open" | "resolved"; at: number; pending: boolean }>();
    private readonly startedAt: number;

    constructor(private readonly cooldownMs = 15 * 60_000, private readonly now: () => number = Date.now) {
        this.startedAt = now();
    }

    /** The cursor to ask the app with: { since, boot } of the last feed taken from it. */
    cursor(proc: string): { since: number; boot?: string } {
        const s = this.seen.get(proc);
        return s ? { since: s.seq, boot: s.boot } : { since: 0 };
    }

    /** One feed from one process (a project, or a blue-green slot) → the messages to send now. */
    take(proc: string, feed: IAlertFeed): IAlertMessage[] {
        const now = this.now(), out: IAlertMessage[] = [];
        const prev = this.seen.get(proc);
        let events: IAlert[];
        if (!prev) events = feed.events.filter(e => e.at >= this.startedAt);   // first look: only what happened since the deployer started
        else if (prev.boot === feed.boot) events = feed.events.filter(e => e.seq > prev.seq);
        else {
            // The app restarted: what the old process had open is no longer reported by anyone.
            events = feed.events;
            for (const [key, s] of this.sent) {
                if (!key.startsWith(proc + "\u0000") || s.state !== "open") continue;
                const id = key.slice(proc.length + 1);
                if (feed.open.some(a => a.id === id)) continue;
                s.state = "resolved"; s.at = now; s.pending = false;
                out.push({ proc, alert: { id } as IAlert, status: `resolved: ${id} — the process restarted` });
            }
        }
        this.seen.set(proc, { boot: feed.boot, seq: feed.seq });

        for (const e of events) {
            const key = proc + "\u0000" + e.id, s = this.sent.get(key);
            if (e.state === "open") {
                if (s?.state === "open") continue;
                if (s && now - s.at < this.cooldownMs) { s.pending = true; continue; }
                this.sent.set(key, { state: "open", at: now, pending: false });
                out.push(this.message(proc, e));
            } else if (s) {
                if (s.pending) { s.pending = false; continue; }      // opened and resolved within the cooldown: nothing to say
                if (s.state === "open") { s.state = "resolved"; s.at = now; out.push(this.message(proc, e)); }
            }
        }

        // Cooldowns that ran out with the alert still open.
        for (const a of feed.open) {
            const key = proc + "\u0000" + a.id, s = this.sent.get(key);
            if (s?.pending && now - s.at >= this.cooldownMs) {
                this.sent.set(key, { state: "open", at: now, pending: false });
                out.push(this.message(proc, a, true));
            }
        }
        return out;
    }

    private message(proc: string, a: IAlert, again = false): IAlertMessage {
        return { proc, alert: a, status: a.state === "open" ? `alert${again ? " again" : ""}: ${a.text}` : `resolved: ${a.text}` };
    }
}
