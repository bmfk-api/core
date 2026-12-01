// Alerts on the app's own health: CPU, memory, a sudden drop of traffic, the database (no connection,
// no free connection, slow queries) and probing clients.
//
// Every 10 s the detectors report conditions; the engine turns them into incidents: one "open" event
// when a problem starts, one "resolved" when it is over, never a stream. The events go to:
//   - S_ALERT, in this process: the app reacts (stop a consumer, shed load, page someone);
//   - the control channel ("alerts"), where the deployer reads them and sends Telegram / email.

import crypto from "crypto";
import os from "os";
import v8 from "v8";
import { Signal } from "../../signal/Signal";
import { S_STAT_REGISTRATE_REQUEST, S_STAT_REGISTRATE_SQL_REQUEST } from "../MonitorService";
import { DBService } from "../DBService";
import { ThreatMonitor } from "../monitor/ThreatMonitor";
import { getBlueGreenStateSync } from "../deployment/BlueGreenState";
import { logInfo, logWarn } from "../LogService";

export type TAlertKind = "cpu" | "memory" | "traffic" | "db-down" | "db-pool" | "db-slow" | "threats";

export interface IAlert {
    id: string;                     // the kind, or kind:database for database alerts ("db-slow:main")
    kind: TAlertKind;
    subject?: string;               // the database id
    state: "open" | "resolved";
    severity: "warning" | "critical";
    text: string;                   // one line for people
    value: number;                  // what was measured (percent, requests, queries, …)
    threshold: number;
    since: number;                  // when the problem started, epoch ms
    at: number;                     // when this event happened
    seq: number;                    // grows by one per event in this process
}

export interface IAlertOptions {
    // Process CPU, percent of one core, averaged over `minutes`. Default 90 % over 5 min.
    cpu?: false | { percent?: number; minutes?: number };
    // The highest of: V8 heap of its limit, the process of its memory limit (systemd MemoryMax, a
    // container), the server's memory in use. Averaged over `minutes`. Default 90 % over 2 min.
    memory?: false | { percent?: number; minutes?: number };
    // Requests in the last `windowMinutes` against the window before: down by `dropPercent` or more,
    // when the window before had at least `minRequests`. Default 10 min, 50 %, 100 requests.
    traffic?: false | { windowMinutes?: number; dropPercent?: number; minRequests?: number };
    // No connection, every connection busy for `busySeconds`, or `slowQueries` queries over
    // `slowQueryMs` within `minutes`. Default 30 s, 5 queries over 1000 ms in 5 min.
    db?: false | { slowQueryMs?: number; slowQueries?: number; minutes?: number; busySeconds?: number };
    // Clients probing the API at the threat monitor's "high" level. Default on.
    threats?: boolean;
}

export interface IAlertFeed { boot: string; seq: number; open: IAlert[]; events: IAlert[] }

/** Every alert event of this process: open and resolved. */
export const S_ALERT = new Signal<IAlert>("S_ALERT");

export interface ICondition {
    id: string;
    kind: TAlertKind;
    subject?: string;
    severity: "warning" | "critical";
    active: boolean;
    value: number;
    threshold: number;
    text: string;                   // the open text, or the resolved one when inactive
    forMs?: number;                 // active this long before it opens
    clearMs?: number;               // inactive this long before it resolves
}

const MAX_EVENTS = 100;

/** Conditions → incidents, with the debounce of each condition. No timers, no I/O: tests drive it. */
export class AlertEngine {
    readonly boot = crypto.randomUUID();
    private seq = 0;
    private events: IAlert[] = [];
    private track = new Map<string, { activeSince: number | null; inactiveSince: number | null; clearMs: number; open: IAlert | null; last: ICondition }>();

    constructor(private readonly emit: (a: IAlert) => void = () => { }) { }

    isOpen(id: string): boolean { return !!this.track.get(id)?.open; }

    open(): IAlert[] { return [...this.track.values()].flatMap(t => t.open ? [t.open] : []); }

    feed(since = 0, boot?: string): IAlertFeed {
        const events = boot === this.boot ? this.events.filter(e => e.seq > since) : this.events.slice();
        return { boot: this.boot, seq: this.seq, open: this.open(), events };
    }

    evaluate(conditions: ICondition[], now = Date.now()) {
        const seen = new Set<string>();
        for (const c of conditions) {
            seen.add(c.id);
            let t = this.track.get(c.id);
            if (!t) { t = { activeSince: null, inactiveSince: null, clearMs: 0, open: null, last: c }; this.track.set(c.id, t); }
            t.last = c;
            t.clearMs = c.clearMs ?? 0;
            if (c.active) {
                t.inactiveSince = null;
                t.activeSince ??= now;
                if (!t.open && now - t.activeSince >= (c.forMs ?? 0)) t.open = this.push(c, "open", t.activeSince, now);
            } else {
                t.activeSince = null;
                t.inactiveSince ??= now;
                if (t.open && now - t.inactiveSince >= t.clearMs) { this.push(c, "resolved", t.open.since, now); t.open = null; }
            }
        }
        // A condition no detector reports any more (a database removed, a detector turned off) is over.
        for (const [id, t] of this.track) {
            if (seen.has(id)) continue;
            if (t.open) this.push({ ...t.last, active: false, text: `${t.last.id}: no longer checked` }, "resolved", t.open.since, now);
            this.track.delete(id);
        }
    }

    private push(c: ICondition, state: "open" | "resolved", since: number, at: number): IAlert {
        const a: IAlert = { id: c.id, kind: c.kind, ...(c.subject ? { subject: c.subject } : {}), state, severity: c.severity,
            text: c.text, value: c.value, threshold: c.threshold, since, at, seq: ++this.seq };
        this.events.push(a);
        if (this.events.length > MAX_EVENTS) this.events.shift();
        (state === "open" ? logWarn : logInfo)(`ALERT ${state} ${c.id}: ${c.text}`);
        try { this.emit(a); } catch { }
        return a;
    }
}

// ---- detectors ----

const pct = (v: number) => Math.round(v * 10) / 10;
const minutes = (ms: number) => ms >= 60_000 ? `${Math.round(ms / 60_000)} min` : `${Math.round(ms / 1000)} s`;

/** Samples averaged over a time window. */
export class Window {
    private samples: { at: number; v: number }[] = [];
    constructor(private readonly ms: number) { }
    add(v: number, now: number) {
        this.samples.push({ at: now, v });
        while (this.samples.length && now - this.samples[0].at > this.ms) this.samples.shift();
    }
    // The mean, once the window is covered (the first sample is at least a window old, give or take a tick).
    mean(now: number, tick = 10_000): number | null {
        if (!this.samples.length || now - this.samples[0].at < this.ms - tick) return null;
        return this.samples.reduce((s, x) => s + x.v, 0) / this.samples.length;
    }
}

export class CpuDetector {
    private win: Window;
    private prev = process.cpuUsage();
    private prevAt = Date.now();
    constructor(private readonly percent: number, private readonly ms: number) { this.win = new Window(ms); }

    sample(now = Date.now(), usage = process.cpuUsage()): number {
        const v = now > this.prevAt ? (usage.user - this.prev.user + usage.system - this.prev.system) / ((now - this.prevAt) * 10) : 0;
        this.prev = usage; this.prevAt = now;
        return v;
    }

    conditions(now: number, value = this.sample(now)): ICondition[] {
        this.win.add(value, now);
        const mean = this.win.mean(now);
        if (mean === null) return [];
        const active = mean >= this.percent;
        return [{ id: "cpu", kind: "cpu", severity: "warning", active, value: pct(mean), threshold: this.percent, clearMs: this.ms,
            text: active ? `CPU ${pct(mean)}% of a core for ${minutes(this.ms)} (threshold ${this.percent}%)` : `CPU back to ${pct(mean)}%` }];
    }
}

export interface IMemorySample { heap: number; process: number | null; server: number | null }

// The server's memory in use, where the OS tells it honestly: Linux counts reclaimable cache as
// available (MemAvailable); macOS reports only free pages, so it always looks full.
export function serverMemoryPct(): number | null {
    return process.platform === "linux" ? (1 - os.freemem() / os.totalmem()) * 100 : null;
}

export function memorySample(): IMemorySample {
    const m = process.memoryUsage();
    const limit = typeof process.constrainedMemory === "function" ? process.constrainedMemory() : 0;
    return {
        heap: m.heapUsed / v8.getHeapStatistics().heap_size_limit * 100,
        process: limit > 0 && limit < 2 ** 50 ? m.rss / limit * 100 : null,
        server: serverMemoryPct(),
    };
}

export class MemoryDetector {
    private heap: Window; private proc: Window; private server: Window;
    constructor(private readonly percent: number, private readonly ms: number) {
        this.heap = new Window(ms); this.proc = new Window(ms); this.server = new Window(ms);
    }

    conditions(now: number, s: IMemorySample = memorySample()): ICondition[] {
        this.heap.add(s.heap, now);
        if (s.server !== null) this.server.add(s.server, now);
        if (s.process !== null) this.proc.add(s.process, now);
        const parts = ([["heap", this.heap.mean(now), "of the V8 heap limit"], ["process", s.process === null ? null : this.proc.mean(now), "of the process's memory limit"],
            ["server", s.server === null ? null : this.server.mean(now), "of the server's memory in use"]] as const).filter(p => p[1] !== null) as [string, number, string][];
        if (!parts.length) return [];
        const [, top, what] = parts.reduce((a, b) => b[1] > a[1] ? b : a);
        const active = top >= this.percent;
        return [{ id: "memory", kind: "memory", severity: "critical", active, value: pct(top), threshold: this.percent, clearMs: this.ms,
            text: active ? `memory ${pct(top)}% ${what} (threshold ${this.percent}%)` : `memory back to ${pct(top)}% ${what}` }];
    }
}

/** Requests per minute; the last window against the one before it. */
export class TrafficDetector {
    private minutes = new Map<number, number>();
    private baseline = 0;
    constructor(private readonly windowMin: number, private readonly dropPercent: number, private readonly minRequests: number) { }

    add(now = Date.now()) {
        const m = Math.floor(now / 60_000);
        this.minutes.set(m, (this.minutes.get(m) ?? 0) + 1);
    }

    reset() { this.minutes.clear(); }

    private sum(from: number, to: number) {
        let s = 0;
        for (let m = from; m < to; m++) s += this.minutes.get(m) ?? 0;
        return s;
    }

    // `live` false (a blue-green standby): no traffic is expected, nothing is checked.
    conditions(now: number, isOpen: boolean, live: boolean | null = true, startedAt = 0): ICondition[] {
        const cur = Math.floor(now / 60_000), w = this.windowMin;
        for (const m of this.minutes.keys()) if (m < cur - 2 * w) this.minutes.delete(m);
        if (live === false) return [];
        // Two whole windows since the start: the one before must not be a partial one.
        if (startedAt && Math.floor(startedAt / 60_000) > cur - 2 * w - 1) return [];
        const last = this.sum(cur - w, cur), before = this.sum(cur - 2 * w, cur - w);
        const keep = 1 - this.dropPercent / 100;
        let active: boolean;
        if (isOpen) active = last < this.baseline * keep;
        else {
            active = before >= this.minRequests && last < before * keep;
            if (active) this.baseline = before;
        }
        const drop = Math.round((1 - last / Math.max(1, active ? this.baseline : before)) * 100);
        return [{ id: "traffic", kind: "traffic", severity: "warning", active, value: last, threshold: Math.ceil(this.baseline * keep),
            text: active ? `traffic down ${drop}%: ${last} requests in the last ${w} min, ${this.baseline} in the ${w} min before`
                : `traffic back: ${last} requests in the last ${w} min` }];
    }
}

export interface IDbState {
    id: string;
    connectionLimit: number;
    busy: number;                   // connections in use
    lastSuccessAt: number;          // epoch ms, 0 = never
    lastConnectionErrorAt: number;  // epoch ms, 0 = never
    lastConnectionError: string | null;
}

export class DbDetector {
    private slow = new Map<string, number[]>();
    constructor(private readonly slowMs: number, private readonly slowCount: number, private readonly windowMs: number, private readonly busyMs: number) { }

    query(db: string, ms: number, now = Date.now()) {
        if (ms < this.slowMs) return;
        const list = this.slow.get(db) ?? [];
        list.push(now);
        if (list.length > 1000) list.shift();
        this.slow.set(db, list);
    }

    conditions(now: number, dbs: IDbState[], isOpen: (id: string) => boolean): ICondition[] {
        const out: ICondition[] = [];
        for (const d of dbs) {
            const name = `database ${d.id}`;
            const down = d.lastConnectionErrorAt > d.lastSuccessAt;
            out.push({ id: `db-down:${d.id}`, kind: "db-down", subject: d.id, severity: "critical", active: down,
                value: down ? Math.round((now - d.lastConnectionErrorAt) / 1000) : 0, threshold: 30, forMs: 30_000, clearMs: 60_000,
                text: down ? `${name}: no connection${d.lastConnectionError ? ` (${d.lastConnectionError})` : ""}` : `${name}: connected again` });

            if (d.connectionLimit > 0) {
                const full = d.busy >= d.connectionLimit;
                out.push({ id: `db-pool:${d.id}`, kind: "db-pool", subject: d.id, severity: "warning", active: full,
                    value: d.busy, threshold: d.connectionLimit, forMs: this.busyMs, clearMs: 60_000,
                    text: full ? `${name}: all ${d.connectionLimit} connections busy for ${minutes(this.busyMs)}` : `${name}: free connections again` });
            }

            const list = (this.slow.get(d.id) ?? []).filter(t => now - t <= this.windowMs);
            this.slow.set(d.id, list);
            const id = `db-slow:${d.id}`;
            // Opens at slowCount; stays open while any slow query is in the window.
            const active = isOpen(id) ? list.length > 0 : list.length >= this.slowCount;
            out.push({ id, kind: "db-slow", subject: d.id, severity: "warning", active, value: list.length, threshold: this.slowCount,
                text: active ? `${name}: ${list.length} queries over ${this.slowMs} ms in ${minutes(this.windowMs)}`
                    : `${name}: no queries over ${this.slowMs} ms in ${minutes(this.windowMs)}` });
        }
        return out;
    }
}

export function threatCondition(high: { count: number; top: string | null }): ICondition {
    const active = high.count > 0;
    return { id: "threats", kind: "threats", severity: "warning", active, value: high.count, threshold: 1, clearMs: 10 * 60_000,
        text: active ? `${high.count} client(s) probing the API at the high threat level${high.top ? ` (top: ${high.top})` : ""}`
            : "no client at the high threat level" };
}

// ---- the running instance ----

const num = (v: unknown, def: number, min: number, max: number, what: string): number => {
    if (v === undefined) return def;
    if (typeof v !== "number" || !Number.isFinite(v) || v < min || v > max) throw new Error(`alerts.${what}: a number from ${min} to ${max}`);
    return v;
};

/**
 * The app's alerts. APIService starts them (option `alerts`); the app listens:
 *   S_ALERT.subscribe(a => { if (a.kind === "db-down") a.state === "open" ? pauseQueue() : resumeQueue(); });
 */
export class Alerts {
    static TICK_MS = 10_000;
    private static engine = new AlertEngine(a => S_ALERT.invoke(a));
    private static timer: NodeJS.Timeout | null = null;
    private static subs: (() => void)[] = [];

    /** Open alerts of this process. */
    static list(): IAlert[] { return Alerts.engine.open(); }

    /** For the control channel: events after `since` of the same process (`boot`), all events otherwise. */
    static feed(since?: number, boot?: string): IAlertFeed { return Alerts.engine.feed(since, boot); }

    static start(o: IAlertOptions | false | undefined) {
        Alerts.stop();
        if (o === false) return;
        o ??= {};
        const startedAt = Date.now();
        const detectors: ((now: number) => ICondition[])[] = [];

        if (o.cpu !== false) {
            const c = new CpuDetector(num(o.cpu?.percent, 90, 1, 10_000, "cpu.percent"), num(o.cpu?.minutes, 5, 1, 120, "cpu.minutes") * 60_000);
            detectors.push(now => c.conditions(now));
        }
        if (o.memory !== false) {
            const m = new MemoryDetector(num(o.memory?.percent, 90, 1, 100, "memory.percent"), num(o.memory?.minutes, 2, 1, 120, "memory.minutes") * 60_000);
            detectors.push(now => m.conditions(now));
        }
        if (o.traffic !== false) {
            const t = new TrafficDetector(num(o.traffic?.windowMinutes, 10, 1, 120, "traffic.windowMinutes"),
                num(o.traffic?.dropPercent, 50, 1, 100, "traffic.dropPercent"), num(o.traffic?.minRequests, 100, 1, 1e9, "traffic.minRequests"));
            const add = () => t.add();
            const sub = S_STAT_REGISTRATE_REQUEST.subscribe(add);
            Alerts.subs.push(() => S_STAT_REGISTRATE_REQUEST.unsubscribe(sub));
            let wasLive: boolean | null = null;
            detectors.push(now => {
                const live = getBlueGreenStateSync()?.live ?? null;
                // A switch moves traffic between the slots on purpose: start counting again.
                if (live !== wasLive) { t.reset(); wasLive = live; return []; }
                return t.conditions(now, Alerts.engine.isOpen("traffic"), live, startedAt);
            });
        }
        if (o.db !== false) {
            const d = new DbDetector(num(o.db?.slowQueryMs, 1000, 1, 3_600_000, "db.slowQueryMs"), num(o.db?.slowQueries, 5, 1, 1e6, "db.slowQueries"),
                num(o.db?.minutes, 5, 1, 120, "db.minutes") * 60_000, num(o.db?.busySeconds, 30, 10, 3600, "db.busySeconds") * 1000);
            const onQuery = (q: { db?: string; ms?: number }) => { if (q.db && typeof q.ms === "number") d.query(q.db, q.ms); };
            const sub = S_STAT_REGISTRATE_SQL_REQUEST.subscribe(onQuery);
            Alerts.subs.push(() => S_STAT_REGISTRATE_SQL_REQUEST.unsubscribe(sub));
            detectors.push(now => d.conditions(now, DBService.allInstances.flatMap(i => {
                const s = i.adapter?.poolStatus();
                return s ? [{ id: i.options.id, connectionLimit: i.options.connection.connectionLimit ?? 0, busy: s.acquiredPoolConnections ?? 0,
                    lastSuccessAt: s.lastSuccessAt ?? 0, lastConnectionErrorAt: s.lastConnectionErrorAt ?? 0, lastConnectionError: s.lastConnectionError ?? null }] : [];
            }), id => Alerts.engine.isOpen(id)));
        }
        if (o.threats !== false) detectors.push(() => [threatCondition(ThreatMonitor.highLevel())]);

        Alerts.timer = setInterval(() => {
            const now = Date.now(), all: ICondition[] = [];
            for (const d of detectors) { try { all.push(...d(now)); } catch (e: any) { logWarn(`Alerts: ${e?.message ?? e}`); } }
            Alerts.engine.evaluate(all, now);
        }, Alerts.TICK_MS);
        Alerts.timer.unref();
    }

    static stop() {
        if (Alerts.timer) clearInterval(Alerts.timer);
        Alerts.timer = null;
        for (const s of Alerts.subs) s();
        Alerts.subs = [];
    }
}
