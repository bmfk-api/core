// What the hub shows about each project, read over the apps' control sockets (Control.ts), and the
// one-time sign-in that opens a project's monitor.

import fs from "fs";
import path from "path";
import { ControlError, IControlMetrics, IControlPing, IControlSso, controlCall, controlSocketPath } from "../control/Control";
import type { IAlertFeed } from "../alerts/Alerts";
import { IConfig } from "../deployment/ConfigService";
import { runnerKind } from "../deployment/ProcessRunner";
import type { TMonitorRole } from "../monitor/MonitorAuth";

export interface IFleetProcess {
    slot: "blue" | "green" | null;
    up: boolean;                 // answers on its control socket
    live: boolean | null;
    version?: string; node?: string; uptimeSec?: number;
    requestsPerMin?: number; errorsPerMin?: number; loopDelayP99Ms?: number | null;
    heapPct?: number; rss?: number;
    alerts: { severity: "warning" | "critical"; text: string; since: number }[];
}

export interface IFleetProject {
    name: string;
    description: string;
    role: TMonitorRole;
    runner: string;
    bluegreen: boolean;
    active: "blue" | "green" | null;
    health: "ok" | "warning" | "critical" | "down" | "unknown";
    monitor: boolean;            // the hub knows where its monitor is
    processes: IFleetProcess[];
}

type TCall = typeof controlCall;
const TIMEOUT_MS = 1500;

export class Fleet {
    constructor(private projectsPath: string, private call: TCall = controlCall) { }

    private slots(cfg: IConfig): ("blue" | "green" | null)[] {
        return cfg.bluegreen ? ["blue", "green"] : [null];
    }

    private activeSlot(cfg: IConfig): "blue" | "green" | null {
        if (!cfg.bluegreen) return null;
        try {
            const a = JSON.parse(fs.readFileSync(path.resolve(this.projectsPath, cfg.name + "_state_.json"), "utf-8"))?.active;
            return a === "blue" || a === "green" ? a : null;
        } catch { return null; }
    }

    private async process(cfg: IConfig, slot: "blue" | "green" | null): Promise<IFleetProcess> {
        const socket = controlSocketPath(cfg.name, slot);
        const down: IFleetProcess = { slot, up: false, live: null, alerts: [] };
        if (!socket) return down;
        let ping: IControlPing;
        try { ping = await this.call<IControlPing>(socket, "ping", undefined, TIMEOUT_MS); }
        catch { return down; }
        const [m, feed] = await Promise.all([
            this.call<IControlMetrics>(socket, "metrics", undefined, TIMEOUT_MS).catch(() => null),
            this.call<IAlertFeed>(socket, "alerts", { since: 0 }, TIMEOUT_MS).catch(() => null),
        ]);
        return {
            slot, up: true, live: ping.live, version: ping.version, node: ping.node, uptimeSec: ping.uptimeSec,
            ...(m ? {
                requestsPerMin: m.requestsPerMin, errorsPerMin: m.errorsPerMin, loopDelayP99Ms: m.loopDelayP99Ms,
                heapPct: m.heapLimit ? Math.round(m.heapUsed / m.heapLimit * 100) : undefined, rss: m.rss,
            } : {}),
            alerts: (feed?.open ?? []).map(a => ({ severity: a.severity, text: String(a.text).slice(0, 300), since: a.since })),
        };
    }

    async project(cfg: IConfig, role: TMonitorRole): Promise<IFleetProject> {
        const kind = runnerKind(cfg as any);
        const runner = typeof kind === "string" ? kind : "invalid";
        const processes = runner === "none" || runner === "invalid" ? [] : await Promise.all(this.slots(cfg).map(s => this.process(cfg, s)));
        // The deployer's state first; without it, the slot that says it is live.
        const active = this.activeSlot(cfg) ?? (cfg.bluegreen ? processes.find(p => p.live)?.slot ?? null : null);
        // The process that takes the traffic: the active slot, or the only one.
        const serving = cfg.bluegreen ? processes.find(p => p.slot === active) : processes[0];
        const alerts = processes.flatMap(p => p.alerts);
        const health: IFleetProject["health"] = !serving ? "unknown"
            : !serving.up ? "down"
            : alerts.some(a => a.severity === "critical") ? "critical"
            : alerts.length ? "warning" : "ok";
        return {
            name: cfg.name, description: String(cfg.description ?? ""), role, runner, bluegreen: !!cfg.bluegreen,
            active, health, monitor: !!(Fleet.monitorBase(cfg) || cfg.nginx?.domain), processes,
        };
    }

    // monitor_url, when set and safe to send a ticket to.
    static monitorBase(cfg: IConfig): string | null {
        const u = String((cfg as any).monitor_url ?? "").trim();
        if (!u) return null;
        try {
            const url = new URL(u);
            const local = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
            if (url.protocol !== "https:" && !(url.protocol === "http:" && local)) return null;
            url.hash = "";
            return url.toString();
        } catch { return null; }
    }

    /**
     * A one-time sign-in to the project's monitor: the link to open (ticket in the fragment, which
     * never reaches a server log), or the reason there is none.
     */
    async open(cfg: IConfig, operator: string, role: TMonitorRole): Promise<{ url?: string, error?: string }> {
        const configured = String((cfg as any).monitor_url ?? "").trim();
        const base = Fleet.monitorBase(cfg);
        if (configured && !base) return { error: `monitor_url of "${cfg.name}" must be an https:// address` };
        const domain = String(cfg.nginx?.domain ?? "").trim();
        if (!base && !/^[A-Za-z0-9.-]+(:\d+)?$/.test(domain))
            return { error: `Where is the monitor of "${cfg.name}"? Set monitor_url in its config (or nginx.domain).` };

        // The process that takes the traffic answers: the live slot first.
        const active = this.activeSlot(cfg);
        const order = this.slots(cfg).sort((a, b) => Number(b === active) - Number(a === active));
        let last = "the app isn't running, or was started without the control channel";
        for (const slot of order) {
            const socket = controlSocketPath(cfg.name, slot);
            if (!socket) continue;
            try {
                const r = await this.call<IControlSso>(socket, "sso", { login: operator, role }, TIMEOUT_MS);
                const url = new URL(base ?? `https://${domain}${r.path}`);
                url.hash = "sso=" + r.ticket;
                return { url: url.toString() };
            } catch (e: any) {
                last = e instanceof ControlError && e.code === "refused" ? e.message : last;
            }
        }
        return { error: `Can't open the monitor of "${cfg.name}": ${last}` };
    }

    /** Ends the operator's monitor sessions in these projects (signed out of the hub). */
    async endSessions(configs: IConfig[], operator: string): Promise<void> {
        await Promise.all(configs.flatMap(cfg => this.slots(cfg).map(async slot => {
            const socket = controlSocketPath(cfg.name, slot);
            if (socket) await this.call(socket, "sso-end", { login: operator }, TIMEOUT_MS).catch(() => null);
        })));
    }
}
