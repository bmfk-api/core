import path from "path";
import readline from "readline";
import { spawn, ChildProcess } from "child_process";
import { palette } from "./cliCommon";
import { IUnitInfo, listUnits } from "./SystemdUnit";
import { userManagerEnv } from "./SystemdRunner";
import { IControlMetrics, IControlReady } from "../control/Control";
import type { IAlert, IAlertFeed } from "../alerts/Alerts";
import { DeployLog, IDeployEvent } from "./DeployLog";
import { findDeployer } from "./DeployerInit";
import {
    IPsDeps, IPsRow, IUnitState, buildRows, cpuPercent, fmtBytes, fmtDuration, formatJournalLine, journalArgs, metricsCells,
    packageOf, sanitizeTerminal, summaryLine, sysInfo, systemUptime, unitAction, unitStates, visibleLength,
} from "./Ps";

// `bmfk ps monit` — like `pm2 monit`: the processes on the left, the chosen one on the right, live — state, CPU
// and memory charts, what the app says about itself (requests, 5xx, event loop, heap, readiness, open alerts),
// its last deploys, and its log. Restart, stop and start with a confirmation. systemd processes of this user only.

const listWidth = (cols: number) => Math.min(40, Math.max(28, Math.floor(cols * 0.3)));
const SPARK = "▁▂▃▄▅▆▇█";

/** A chart of the last values, scaled to `max` (or to the largest value). */
export function sparkline(values: number[], width: number, max?: number): string {
    const v = values.slice(-width);
    const top = max ?? Math.max(...v, 0);
    const s = v.map(x => top > 0 ? SPARK[Math.min(SPARK.length - 1, Math.floor(x / top * (SPARK.length - 1) + 0.5))] : SPARK[0]).join("");
    return s.padStart(width, " ");
}

/** `s` cut or padded to `width` visible characters; colour codes are kept, a cut line is reset at the end. */
export function fit(s: string, width: number): string {
    if (width <= 0) return "";
    let out = "", n = 0, i = 0, cut = false;
    while (i < s.length) {
        const esc = s.slice(i).match(/^\x1b\[[0-9;]*m/);
        if (esc) { out += esc[0]; i += esc[0].length; continue; }
        const ch = String.fromCodePoint(s.codePointAt(i)!);
        if (n === width) { cut = true; break; }
        out += ch; n++; i += ch.length;
    }
    return out + (cut || out.includes("\x1b[") ? "\x1b[0m" : "") + " ".repeat(Math.max(0, width - n));
}

export interface IMonitItem { name: string; slot: string; state: string; bad: boolean; online: boolean; version: string }
export interface IMonitFrame {
    header: string[];
    items: IMonitItem[];
    selected: number;
    title: string;
    detail: string[];
    log: string[];
    footer: string;
    logOnly?: boolean;
}

/** The whole screen, `rows` lines of `cols` columns: header, the list on the left, details and log on the right, footer. */
export function renderMonit(f: IMonitFrame, cols: number, rows: number, c = palette()): string[] {
    const out = f.header.map(h => fit(h, cols));
    const body = Math.max(4, rows - out.length - 1);
    const leftW = f.logOnly ? 0 : listWidth(cols);
    const rightW = cols - leftW;
    const box = (title: string, width: number, lines: string[], height: number): string[] => {
        const inner = width - 2;
        const label = fit(`─ ${title} `, Math.min(inner, visibleLength(title) + 3));
        const top = "╭" + label + "─".repeat(Math.max(0, inner - visibleLength(label))) + "╮";
        const rowsOut = lines.slice(0, height - 2).map(l => "│ " + fit(l, inner - 2) + " │");
        while (rowsOut.length < height - 2) rowsOut.push("│" + " ".repeat(inner) + "│");
        return [top, ...rowsOut, "╰" + "─".repeat(inner) + "╯"];
    };
    const list = f.items.map((it, i) => {
        const icon = it.online ? c.green("●") : it.bad ? c.red("✖") : c.dim("○");
        const label = `${i === f.selected ? "▸" : " "} ${icon} ${it.name}${it.slot !== "—" ? " " + it.slot : ""}`;
        const ver = c.dim(it.version);
        const pad = Math.max(1, leftW - 4 - visibleLength(label) - visibleLength(ver));
        const line = label + " ".repeat(pad) + ver;
        return i === f.selected ? c.bold(line) : line;
    });
    const left = leftW ? box("processes", leftW, list.length ? list : [c.dim(" none yet")], body) : [];
    const detailH = f.logOnly ? 0 : Math.min(f.detail.length + 2, Math.max(4, Math.floor(body * 0.5)));
    const right = [
        ...(detailH ? box(f.title, rightW, f.detail, detailH) : []),
        ...box(f.logOnly ? `${f.title} — log` : "log", rightW, f.log.slice(-(body - detailH - 2)), body - detailH),
    ];
    for (let i = 0; i < body; i++) out.push((left[i] ?? "") + (right[i] ?? ""));
    out.push(fit(f.footer, cols));
    return out;
}

const MAX_POINTS = 120;
const LOG_LINES = 500;

/** The detail lines of one process. */
export function detailLines(r: IPsRow, s: IUnitState | undefined, hist: { cpu: number[], mem: number[] }, extra: {
    version: string, metrics?: IControlMetrics, ready?: IControlReady | null, alerts?: IAlert[], deploys?: IDeployEvent[], chartWidth: number,
}, c = palette()): string[] {
    const state = r.state === "online" ? c.green(`● ${r.state}`) : r.bad ? c.red(`✖ ${r.state}`) : c.dim(`○ ${r.state}`);
    const lines = [
        `${state} ${r.uptime !== "—" ? r.uptime : ""} · pid ${r.pid} · ↺ ${r.restarts} · ${extra.version} · port ${r.port} · boot ${r.boot}`,
        `cpu ${c.blue(sparkline(hist.cpu, extra.chartWidth, 100))} ${r.cpu}`,
        `mem ${c.blue(sparkline(hist.mem, extra.chartWidth))} ${r.mem}${s?.memoryPeak ? c.dim(` (peak ${fmtBytes(s.memoryPeak)})`) : ""}${r.threads !== "—" ? c.dim(` · ${r.threads} threads`) : ""}`,
    ];
    if (extra.metrics) {
        const m = metricsCells(extra.metrics);
        lines.push(`req/m ${m.rpm} · 5xx/m ${Number(m.epm) ? c.red(m.epm) : m.epm} · lag p99 ${m.lag} · heap ${m.heap} · in flight ${extra.metrics.inFlight}`);
    } else if (r.state === "online") lines.push(c.dim("no metrics from the app (no control socket, or not a bmfk app)"));
    if (extra.ready) {
        const failed = extra.ready.checks.filter(k => !k.ok);
        lines.push(extra.ready.ready ? `ready ${c.green("✓")}` : `ready ${c.red("✗")} ${failed.map(k => `${k.name}${k.detail ? ": " + sanitizeTerminal(k.detail) : ""}`).join(", ")}`);
    }
    const open = extra.alerts ?? [];
    lines.push(open.length ? open.map(a => (a.severity === "critical" ? c.red : c.yellow)(`⚠ ${sanitizeTerminal(a.text)}`)).join("  ") : c.dim("no open alerts"));
    for (const e of extra.deploys ?? []) {
        const d = new Date(e.at), p = (n: number) => String(n).padStart(2, "0");
        const res = e.result === "ok" || e.result === "accepted" ? c.green(e.result) : e.result === "failed" || e.result === "declined" ? c.red(e.result) : c.yellow(e.result);
        lines.push(c.dim(`${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`) + ` ${e.action} ${res} ${sanitizeTerminal(e.user)}${e.version ? " " + sanitizeTerminal(e.version) : ""}${e.slot ? " " + e.slot : ""}`);
    }
    return lines;
}

export async function Monit(d: IPsDeps): Promise<number> {
    const c = palette();
    if (!process.stdout.isTTY || !process.stdin.isTTY) { d.err("bmfk ps monit needs a terminal; for a script: bmfk ps list"); return 1; }
    const out = process.stdout, input = process.stdin;
    const deployer = findDeployer(process.cwd());
    const journal = deployer ? new DeployLog(path.join(deployer.projectsPath, ".audit")) : null;

    let units: IUnitInfo[] = listUnits(d.unitDir);
    let selected = 0, logOnly = false, errorsOnly = false, quit = false;
    let confirm: { text: string, run: () => Promise<void> } | null = null;
    let message = "";
    let prev: { at: number, states: Map<string, IUnitState> } | null = null;
    let reading: { at: number, states: Map<string, IUnitState> } = { at: Date.now(), states: new Map() };
    let cpu = new Map<string, number>();
    const hist = new Map<string, { cpu: number[], mem: number[] }>();
    const app = new Map<string, { metrics?: IControlMetrics, ready?: IControlReady | null, alerts?: IAlert[] }>();
    let deploys: { project: string, at: number, events: IDeployEvent[] } | null = null;
    let log: string[] = [];
    let follower: ChildProcess | null = null;
    let following = "";

    const current = () => units[Math.min(selected, Math.max(0, units.length - 1))];

    const follow = () => {
        const u = current();
        const key = u ? `${u.unit}:${errorsOnly}` : "";
        if (key === following) return;
        follower?.kill("SIGTERM");
        follower = null; following = key; log = [];
        if (!u) return;
        const args = journalArgs([u], { follow: true, lines: 100, errors: errorsOnly, since: null });
        const child = spawn("journalctl", args, { env: userManagerEnv(), stdio: ["ignore", "pipe", "ignore"] });
        follower = child;
        let buf = "";
        child.stdout!.setEncoding("utf-8");
        child.stdout!.on("data", (chunk: string) => {
            buf += chunk;
            let i: number;
            while ((i = buf.indexOf("\n")) >= 0) {
                const line = formatJournalLine(buf.slice(0, i), false, c);
                buf = buf.slice(i + 1);
                if (line !== null) { log.push(line); if (log.length > LOG_LINES) log.splice(0, log.length - LOG_LINES); }
            }
            draw();
        });
        child.on("error", () => { log.push(c.red("journalctl not found")); });
    };

    const refresh = async () => {
        units = listUnits(d.unitDir);
        if (selected >= units.length) selected = Math.max(0, units.length - 1);
        if (!units.length) return;
        try {
            const states = await unitStates(d.systemctl, units);
            prev = reading.states.size ? reading : null;
            reading = { at: Date.now(), states };
            if (prev) cpu = cpuPercent(prev.states, reading.states, reading.at - prev.at);
        } catch (e: any) { message = c.red(String(e?.stderr || e?.message || e).trim().split("\n")[0]); }
        for (const u of units) {
            const s = reading.states.get(u.unit);
            const h = hist.get(u.unit) ?? { cpu: [], mem: [] };
            h.cpu.push(cpu.get(u.unit) ?? 0); h.mem.push(s?.memory ?? 0);
            if (h.cpu.length > MAX_POINTS) { h.cpu.shift(); h.mem.shift(); }
            hist.set(u.unit, h);
        }
        const u = current();
        if (u?.control && reading.states.get(u.unit)?.activeState === "active") {
            const a = app.get(u.unit) ?? {};
            try { a.metrics = await d.ask<IControlMetrics>(u.control, "metrics"); } catch { a.metrics = undefined; }
            try { a.ready = await d.ask<IControlReady>(u.control, "ready"); } catch { a.ready = null; }
            try { a.alerts = (await d.ask<IAlertFeed>(u.control, "alerts", { since: 0 })).open; } catch { a.alerts = undefined; }
            app.set(u.unit, a);
        } else if (u) app.delete(u.unit);
        const project = u?.project ?? u?.name;
        if (journal && project && (!deploys || deploys.project !== project || Date.now() - deploys.at > 10_000))
            deploys = { project, at: Date.now(), events: journal.list({ project, limit: 3 }).events };
    };

    const draw = () => {
        if (quit) return;
        const cols = out.columns || 100, rows = out.rows || 30;
        const rowsData = buildRows(units, reading.states, systemUptime(), cpu);
        const items: IMonitItem[] = units.map((u, i) => ({
            name: u.project ?? u.name, slot: u.slot ?? "—", state: rowsData[i].state, bad: rowsData[i].bad, online: rowsData[i].state === "online",
            version: packageOf(u, d.read)?.version ?? "",
        }));
        const u = current(), r = u ? rowsData[units.indexOf(u)] : null;
        const a = u ? app.get(u.unit) : undefined;
        const rightW = cols - (logOnly ? 0 : listWidth(cols));
        const detail = u && r ? detailLines(r, reading.states.get(u.unit), hist.get(u.unit) ?? { cpu: [], mem: [] }, {
            version: packageOf(u, d.read)?.version ?? "—", metrics: a?.metrics, ready: a?.ready, alerts: a?.alerts,
            deploys: deploys?.project === (u.project ?? u.name) ? deploys.events : [], chartWidth: Math.max(10, Math.min(60, rightW - 30)),
        }, c) : [c.dim("No bmfk processes under systemd for this user yet.")];
        const keys = confirm ? c.yellow(`${confirm.text} (y/n)`)
            : `↑↓ select · r restart · s ${r?.state === "online" ? "stop" : "start"} · l ${logOnly ? "details" : "log only"} · e ${errorsOnly ? "all lines" : "errors only"} · q quit`;
        const sys = d.sys?.() ?? sysInfo();
        const frame = renderMonit({
            header: summaryLine(sys, rowsData, c).split("\n"),
            items, selected, title: u ? (u.slot ? `${u.project} ${u.slot}` : u.name) : "—", detail, log,
            footer: " " + keys + (message ? "   " + message : ""), logOnly,
        }, cols, rows, c);
        out.write("\x1b[H" + frame.join("\x1b[K\n") + "\x1b[K\x1b[J");
    };

    const act = (action: "start" | "stop" | "restart") => {
        const u = current();
        if (!u) return;
        confirm = {
            text: `${action} ${u.name}?`, run: async () => {
                message = c.dim(`${action}…`); draw();
                try { await unitAction(d.systemctl, action, u); message = c.green(`✓ ${action} ${u.name}`); }
                catch (e: any) { message = c.red(`✗ ${action} ${u.name}: ${String(e?.stderr || e?.message || e).trim().split("\n")[0]}`); }
                await refresh(); draw();
            },
        };
        draw();
    };

    // Terminal: alternate screen, no cursor, keys one by one. Restored on every way out.
    readline.emitKeypressEvents(input);
    input.setRawMode(true);
    out.write("\x1b[?1049h\x1b[?25l");
    let done!: () => void;
    const finished = new Promise<void>(res => { done = res; });
    const restore = () => {
        if (quit) return;
        quit = true;
        follower?.kill("SIGTERM");
        input.setRawMode(false);
        input.pause();
        out.write("\x1b[?25h\x1b[?1049l");
        done();
    };
    process.once("SIGTERM", restore);
    process.once("exit", restore);
    out.on("resize", draw);
    input.on("keypress", (_s: string, key: readline.Key) => {
        if (!key) return;
        if (key.ctrl && key.name === "c") return restore();
        if (confirm) {
            const run = confirm.run;
            confirm = null;
            if (key.name === "y") void run(); else { message = c.dim("cancelled"); draw(); }
            return;
        }
        message = "";
        switch (key.name) {
            case "q": case "escape": return restore();
            case "up": case "k": selected = Math.max(0, selected - 1); break;
            case "down": case "j": selected = Math.min(units.length - 1, selected + 1); break;
            case "l": logOnly = !logOnly; break;
            case "e": errorsOnly = !errorsOnly; break;
            case "r": return act("restart");
            case "s": return act(reading.states.get(current()?.unit ?? "")?.activeState === "active" ? "stop" : "start");
            default: return;
        }
        follow();
        void refresh().then(draw);
        draw();
    });

    await refresh();
    follow();
    draw();
    const timer = setInterval(() => { void refresh().then(draw); }, 2000);
    await finished;
    clearInterval(timer);
    return 0;
}
