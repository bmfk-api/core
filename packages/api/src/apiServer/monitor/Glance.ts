// The dashboard at a glance, for a phone or a TV: the state of the service now and over the last
// hour, in one small answer. Requests, server errors and latency come from the request signal;
// CPU, memory and the event loop are sampled every 10 s. Kept per minute, in memory, for an hour.

import os from "os";
import v8 from "v8";
import { monitorEventLoopDelay } from "perf_hooks";
import { S_STAT_REGISTRATE_REQUEST } from "../MonitorService";
import { serverMemoryPct } from "../alerts/Alerts";

interface IMinute {
    t: number;                  // epoch ms of the minute
    requests: number;
    errors: number;             // answers with a 5xx status
    latencies: number[];        // a sample, for p95
    cpu: number[];              // % of one core, per 10 s sample
    rss: number; heapUsed: number;
    loopP99: number;            // ms, worst sample of the minute
}

export interface IGlancePoint { t: number; requests: number; errors: number; p95: number | null; cpu: number | null; rssMb: number | null; loopP99: number | null }

const KEEP = 60;
const SAMPLE_MS = 10_000;
const MAX_LATENCIES = 500;

export class Glance {
    private static minutes: IMinute[] = [];
    private static started = false;
    private static prevCpu = process.cpuUsage();
    private static prevAt = Date.now();
    private static loop = monitorEventLoopDelay({ resolution: 10 });

    static start() {
        if (Glance.started) return;
        Glance.started = true;
        S_STAT_REGISTRATE_REQUEST.subscribe(r => {
            const status = (r as any)?.error ? Number((r as any).error?.httpStatus ?? (r as any).httpStatus ?? 500) : Number((r as any)?.httpStatus ?? 200);
            Glance.request(status, Number((r as any)?.responseTime));
        });
        Glance.loop.enable();
        setInterval(() => Glance.sample(), SAMPLE_MS).unref();
    }

    private static minute(now = Date.now()): IMinute {
        const t = Math.floor(now / 60_000) * 60_000;
        let m = Glance.minutes[Glance.minutes.length - 1];
        if (!m || m.t !== t) {
            m = { t, requests: 0, errors: 0, latencies: [], cpu: [], rss: 0, heapUsed: 0, loopP99: 0 };
            Glance.minutes.push(m);
            while (Glance.minutes.length > KEEP + 1) Glance.minutes.shift();
        }
        return m;
    }

    static request(status: number, ms: number, now = Date.now()) {
        const m = Glance.minute(now);
        m.requests++;
        if (status >= 500) m.errors++;
        if (Number.isFinite(ms) && ms >= 0) {
            // Reservoir sample: every request has the same chance to be in the 500 kept.
            if (m.latencies.length < MAX_LATENCIES) m.latencies.push(ms);
            else { const i = Math.floor(Math.random() * m.requests); if (i < MAX_LATENCIES) m.latencies[i] = ms; }
        }
    }

    static sample(now = Date.now()) {
        const cpu = process.cpuUsage(), dt = now - Glance.prevAt;
        const m = Glance.minute(now);
        if (dt > 0) m.cpu.push((cpu.user - Glance.prevCpu.user + cpu.system - Glance.prevCpu.system) / (dt * 10));
        Glance.prevCpu = cpu; Glance.prevAt = now;
        const mem = process.memoryUsage();
        m.rss = mem.rss; m.heapUsed = mem.heapUsed;
        const p99 = Glance.loop.percentile(99) / 1e6;
        if (Number.isFinite(p99)) m.loopP99 = Math.max(m.loopP99, p99);
        Glance.loop.reset();
    }

    private static p95(values: number[]): number | null {
        if (!values.length) return null;
        const s = [...values].sort((a, b) => a - b);
        return s[Math.min(s.length - 1, Math.ceil(s.length * 0.95) - 1)];
    }

    /** The last hour, per minute (minutes without traffic count 0), oldest first. */
    static series(now = Date.now()): IGlancePoint[] {
        const cur = Math.floor(now / 60_000) * 60_000;
        const by = new Map(Glance.minutes.map(m => [m.t, m]));
        const out: IGlancePoint[] = [];
        for (let t = cur - (KEEP - 1) * 60_000; t <= cur; t += 60_000) {
            const m = by.get(t);
            const r1 = (v: number) => Math.round(v * 10) / 10;
            out.push({
                t, requests: m?.requests ?? 0, errors: m?.errors ?? 0, p95: m ? Glance.p95(m.latencies) : null,
                cpu: m?.cpu.length ? r1(m.cpu.reduce((a, b) => a + b, 0) / m.cpu.length) : null,
                rssMb: m?.rss ? r1(m.rss / 1048576) : null, loopP99: m?.loopP99 ? r1(m.loopP99) : null,
            });
        }
        return out;
    }

    /** Now: the last complete minute for rates; the latest sample for resources. */
    static now(now = Date.now()) {
        const s = Glance.series(now);
        const last = s[s.length - 2] ?? s[s.length - 1];
        const latest = [...s].reverse().find(p => p.cpu !== null);
        const mem = process.memoryUsage(), heapLimit = v8.getHeapStatistics().heap_size_limit;
        return {
            requestsPerMin: last.requests, errorsPerMin: last.errors, p95Ms: last.p95,
            cpuPct: latest?.cpu ?? null, loopP99Ms: latest?.loopP99 ?? null,
            rssMb: Math.round(mem.rss / 1048576), heapPct: Math.round(mem.heapUsed / heapLimit * 100),
            serverMemPct: serverMemoryPct() === null ? null : Math.round(serverMemoryPct()!), load1: Math.round(os.loadavg()[0] * 100) / 100, cores: os.cpus().length,
        };
    }

    /** Test helper. */
    static reset() { Glance.minutes = []; }
}
