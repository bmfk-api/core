// `bmfk ps` — the processes the deployer runs as systemd user units, pm2-style:
//
//   bmfk ps [list]                      table of every process (and pm2's, if any; and bmfk units it doesn't manage)
//   bmfk ps watch [-i 2]                the list, redrawn every few seconds
//   bmfk ps log <id|name|all> [-f] [-n 100] [--errors] [--since 1h]
//   bmfk ps show <id|name>              details: unit, paths, state, last exit, recent log
//   bmfk ps start|stop|restart <id|name|all>
//   bmfk ps loglevel <id|name|all> [all|api|info|db|warn|error|crit]
//   bmfk ps startup                     what's missing for the processes to start at boot, and how to fix it
//   bmfk ps boot-check                  what starts after a reboot
//
// It talks to systemd directly (systemctl --user, journalctl), never to the deployer, so it works
// while the deployer is down. Only bmfk-*.service units from the user's unit folder are touched:
// an argument is looked up there first and only a unit found there reaches systemctl.

import fs from "fs";
import os from "os";
import path from "path";
import { execFile, execFileSync, spawn } from "child_process";
import { promisify } from "util";
import { palette } from "./cliCommon";
import { IUnitInfo, listUnits, userUnitDir, UNIT_PREFIX } from "./SystemdUnit";
import { unitFromCgroup } from "./PortOwner";
import { Monit } from "./Monit";
import { JOURNALD_DROPIN, journaldSettings, realList } from "./JournalConf";
import { Systemctl, realSystemctl, sessionHint, userManagerEnv } from "./SystemdRunner";
import { ControlOp, IControlMetrics, IControlPing, IControlReady, LOG_LEVEL_NAMES, controlCall } from "../control/Control";

const execFileAsync = promisify(execFile);

// ---- pure parts (tested) --------------------------------------------------------------------

export interface IUnitState {
    activeState: string;      // active / inactive / failed / activating / deactivating
    subState: string;         // running / dead / auto-restart / exited …
    pid: number | null;
    restarts: number | null;
    memory: number | null;    // bytes
    memoryPeak: number | null;
    tasks: number | null;     // threads
    ioRead: number | null;    // bytes since start
    ioWrite: number | null;
    cpuNs: number | null;     // total CPU time, ns
    activeSinceUs: number | null; // CLOCK_MONOTONIC µs of the last start
    enabled: boolean;         // starts at boot
    result: string | null;    // success / exit-code / signal / start-limit-hit …
    exitStatus: string | null;
}

export const SHOW_PROPERTIES = ["Id", "ActiveState", "SubState", "MainPID", "NRestarts", "MemoryCurrent", "CPUUsageNSec",
    "ActiveEnterTimestampMonotonic", "UnitFileState", "Result", "ExecMainStatus", "MemoryPeak", "TasksCurrent", "IOReadBytes", "IOWriteBytes"];

const num = (v: string | undefined): number | null => {
    if (v === undefined || v === "" || v === "[not set]") return null;
    const n = Number(v);
    // systemd prints UINT64_MAX for "unknown".
    return Number.isFinite(n) && n >= 0 && n < 1.8e19 ? n : null;
};

// `systemctl show a b --property=…`: one block per unit, separated by a blank line. Keyed by Id.
export function parseShow(out: string): Map<string, IUnitState> {
    const res = new Map<string, IUnitState>();
    for (const block of out.split(/\n\s*\n/)) {
        const v: Record<string, string> = {};
        for (const l of block.split("\n")) { const i = l.indexOf("="); if (i > 0) v[l.slice(0, i).trim()] = l.slice(i + 1).trim(); }
        if (!v.Id) continue;
        const pid = num(v.MainPID);
        res.set(v.Id, {
            activeState: v.ActiveState || "unknown",
            subState: v.SubState || "",
            pid: pid ? pid : null,
            restarts: num(v.NRestarts),
            memory: num(v.MemoryCurrent),
            memoryPeak: num(v.MemoryPeak),
            tasks: num(v.TasksCurrent),
            ioRead: num(v.IOReadBytes),
            ioWrite: num(v.IOWriteBytes),
            cpuNs: num(v.CPUUsageNSec),
            activeSinceUs: num(v.ActiveEnterTimestampMonotonic) || null,
            enabled: v.UnitFileState === "enabled" || v.UnitFileState === "enabled-runtime",
            result: v.Result || null,
            exitStatus: v.ExecMainStatus || null,
        });
    }
    return res;
}

// An argument → the units it names: an id, a process name (shop-blue), a project (shop → both
// slots), or "all". Unknown → [].
export function resolveTargets(arg: string, units: IUnitInfo[], allowAll: boolean): IUnitInfo[] {
    if (allowAll && arg === "all") return units;
    if (/^[0-9]+$/.test(arg)) return units.filter(u => u.id === Number(arg));
    const exact = units.filter(u => u.name === arg || u.unit === arg || u.unit === arg + ".service");
    if (exact.length) return exact;
    return units.filter(u => u.project === arg);
}

export interface ILogOptions { follow: boolean; lines: number; errors: boolean; since: string | null }

/** `followByDefault`: like `tail -f` in a terminal; a script (no terminal) gets the lines and returns. */
export function parseLogArgs(args: string[], followByDefault = false): { target?: string; opts?: ILogOptions; error?: string } {
    const opts: ILogOptions = { follow: followByDefault, lines: 100, errors: false, since: null };
    let target: string | undefined;
    for (let i = 0; i < args.length; i++) {
        const a = args[i];
        if (a === "-f" || a === "--follow") opts.follow = true;
        else if (a === "--no-follow" || a === "--once") opts.follow = false;
        else if (a === "--errors" || a === "-e") opts.errors = true;
        else if (a === "-n" || a === "--lines") {
            const v = args[++i];
            if (!v || !/^[0-9]{1,6}$/.test(v)) return { error: `${a} needs a number of lines` };
            opts.lines = Number(v);
        } else if (a === "--since") {
            const v = args[++i];
            if (!v) return { error: "--since needs a time: 1h, 30m, 2d, or \"2026-11-27 10:00\"" };
            const rel = v.match(/^([0-9]{1,5})([smhd])$/);
            if (rel) opts.since = `-${rel[1]}${rel[2]}`;
            else if (/^[0-9: -]{4,19}$/.test(v) || ["today", "yesterday"].includes(v)) opts.since = v;
            else return { error: `--since "${v}": use 1h, 30m, 2d, "2026-11-27 10:00", today or yesterday` };
        } else if (a.startsWith("-")) return { error: `unknown option ${a}` };
        else if (target) return { error: `one process at a time ("${target}" and "${a}")` };
        else target = a;
    }
    if (!target) return { error: "which process? an id or a name from `bmfk ps list`, or all" };
    return { target, opts };
}

export function journalArgs(units: IUnitInfo[] | "all", o: ILogOptions): string[] {
    // --user-unit reads the units of this user from every journal the user may read: their own
    // user journal, and the system one for an admin in the adm / systemd-journal group.
    const match = units === "all" ? [`--user-unit=${UNIT_PREFIX}*`] : units.map(u => `--user-unit=${u.unit}`);
    return ["-o", "json", "--no-pager", "-n", String(o.lines), ...match,
        ...(o.errors ? ["-p", "warning"] : []), ...(o.since ? [`--since=${o.since}`] : []), ...(o.follow ? ["-f"] : [])];
}

/** Text from a log or an app, safe to print: no escape sequences or control characters that could move the cursor or retitle the terminal. */
export function sanitizeTerminal(s: string): string {
    return s.replace(/\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)|[@-Z\\-_])/g, "").replace(/\t/g, "  ").replace(/[\x00-\x1f\x7f-\x9f]/g, "");
}

// One journal JSON entry → a line: time, [process], message. Warnings yellow, errors red.
export function formatJournalLine(json: string, withName: boolean, c = palette()): string | null {
    let e: any;
    try { e = JSON.parse(json); } catch { return null; }
    let msg: string = sanitizeTerminal(Array.isArray(e.MESSAGE) ? Buffer.from(e.MESSAGE).toString("utf-8") : String(e.MESSAGE ?? ""));
    const raw = msg;
    const us = Number(e.__REALTIME_TIMESTAMP);
    const d = new Date(Number.isFinite(us) ? us / 1000 : Date.now()), p = (n: number, w = 2) => String(n).padStart(w, "0");
    const time = `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
    const unit = String(e._SYSTEMD_USER_UNIT ?? e.USER_UNIT ?? e.SYSLOG_IDENTIFIER ?? "");
    const name = unit.replace(/\.service$/, "").replace(new RegExp("^" + UNIT_PREFIX), "");
    // systemd's own lines about the unit (Started, Stopped, Main process exited …).
    const fromSystemd = e.SYSLOG_IDENTIFIER === "systemd" || (e._COMM === "systemd" && !e._SYSTEMD_USER_UNIT);
    if (fromSystemd) msg = c.dim("systemd: " + msg);
    const prio = Number(e.PRIORITY);
    if (prio <= 3) msg = c.red(msg); else if (prio === 4) msg = c.yellow(msg);
    // Lines of a bmfk app carry their own time (logLine): the journal's would be the same, twice.
    const ownTime = /^\d{4}-\d\d-\d\d[ T]\d\d:\d\d:\d\d/.test(raw);
    return `${ownTime ? "" : c.dim(time) + " "}${withName ? c.blue(name.padEnd(18)) + " " : ""}${msg}`;
}

export function fmtBytes(b: number | null): string {
    if (b === null) return "—";
    if (b < 1024 * 1024) return `${Math.round(b / 1024)} KB`;
    if (b < 1024 ** 3) return `${Math.round(b / 1024 / 1024)} MB`;
    return `${(b / 1024 ** 3).toFixed(1)} GB`;
}

export function fmtDuration(sec: number | null): string {
    if (sec === null || sec < 0) return "—";
    const d = Math.floor(sec / 86400), h = Math.floor(sec % 86400 / 3600), m = Math.floor(sec % 3600 / 60);
    if (d) return `${d}d ${h}h`;
    if (h) return `${h}h ${m}m`;
    if (m) return `${m}m`;
    return `${Math.floor(sec)}s`;
}

export interface IPsRow {
    id: string; name: string; slot: string; state: string; pid: string; uptime: string;
    restarts: string; mem: string; cpu: string; port: string; boot: string; bad: boolean;
    // From inside the app (control channel); "—" when it has none.
    rpm: string; epm: string; lag: string; heap: string; hot: boolean;
    cpuPct: number | null; memBytes: number | null; threads: string;
}

// Numbers worth a colour: 5xx answers, an event loop that stalls, a heap near its limit.
export function metricsCells(m: IControlMetrics | undefined): { rpm: string; epm: string; lag: string; heap: string; hot: boolean } {
    if (!m) return { rpm: "—", epm: "—", lag: "—", heap: "—", hot: false };
    const heapPct = m.heapLimit ? m.heapUsed / m.heapLimit * 100 : 0;
    return {
        rpm: String(m.requestsPerMin),
        epm: String(m.errorsPerMin),
        lag: m.loopDelayP99Ms === null ? "—" : `${Math.round(m.loopDelayP99Ms)}ms`,
        heap: `${fmtBytes(m.heapUsed)}${heapPct >= 80 ? ` (${Math.round(heapPct)}%)` : ""}`,
        hot: m.errorsPerMin > 0 || (m.loopDelayP99Ms ?? 0) >= 200 || heapPct >= 80,
    };
}

export function stateText(s: IUnitState | undefined): { text: string; bad: boolean } {
    if (!s) return { text: "unknown", bad: true };
    if (s.activeState === "active" && s.subState === "running") return { text: "online", bad: false };
    if (s.activeState === "activating" && s.subState === "auto-restart") return { text: "restarting", bad: true };
    if (s.activeState === "failed") return { text: s.result === "start-limit-hit" ? "failed (loop)" : "failed", bad: true };
    if (s.activeState === "inactive") return { text: "stopped", bad: false };
    return { text: s.activeState + (s.subState ? "/" + s.subState : ""), bad: s.activeState !== "active" };
}

type TRuns = Pick<IUnitInfo, "entry" | "workingDirectory">;

/** The package.json of what a unit runs, with its version. */
export function packageOf(u: TRuns, read: (p: string) => string | null): { version: string, file: string } | null {
    return findPackage(u, read, (p, file) => typeof p.version === "string" ? { version: p.version, file } : null);
}

/** Whether a unit runs an app built on this library: such an app opens its control socket when it has started. */
export function isBmfkApp(u: TRuns, read: (p: string) => string | null): boolean {
    return !!findPackage(u, read, p => p.name === "@bmfk/api" || !!p.dependencies?.["@bmfk/api"] || !!p.devDependencies?.["@bmfk/api"] || null);
}

/**
 * The processes that run, but whose app hasn't finished starting: it opens its control socket last. An app that only
 * answers slowly is not one of them, nor is a process that is no bmfk app.
 */
export async function startingUnits(ask: IPsDeps["ask"], procs: { key: string, control: string | null | undefined, app: () => boolean }[]): Promise<Set<string>> {
    const out = new Set<string>();
    await Promise.all(procs.map(async p => {
        if (!p.control) return;
        try { await ask<IControlPing>(p.control, "ping"); }
        catch (e: any) { if (e?.code === "unreachable" && p.app()) out.add(p.key); }
    }));
    return out;
}

/** `startingUnits` for systemd units, by unit name; only the active ones are asked. */
export const startingOf = (ask: IPsDeps["ask"], units: IUnitInfo[], states: Map<string, IUnitState>, app: (u: IUnitInfo) => boolean) =>
    startingUnits(ask, units.filter(u => stateText(states.get(u.unit)).text === "online").map(u => ({ key: u.unit, control: u.control, app: () => app(u) })));

// Up from the unit's script (a project's slot, or @bmfk/api for a deployer from the global install), else its working
// folder itself — never further up, where an unrelated package.json may be.
function findPackage<T>(u: TRuns, read: (p: string) => string | null, take: (json: any, file: string) => T | null): T | null {
    const at = (f: string) => { try { return take(JSON.parse(read(f) ?? ""), f); } catch { return null; } };
    if (u.entry && path.isAbsolute(u.entry)) {
        let dir = path.dirname(u.entry);
        for (let i = 0; i < 6; i++) {
            const found = at(path.join(dir, "package.json"));
            if (found) return found;
            if (u.workingDirectory && dir === u.workingDirectory) break;
            const up = path.dirname(dir);
            if (up === dir) break;
            dir = up;
        }
    }
    return u.workingDirectory ? at(path.join(u.workingDirectory, "package.json")) : null;
}

export function buildRows(units: IUnitInfo[], states: Map<string, IUnitState>, uptimeSec: number | null,
    cpu: Map<string, number>, metrics: Map<string, IControlMetrics> = new Map(), starting: Set<string> = new Set()): IPsRow[] {
    return units.map(u => {
        const s = states.get(u.unit);
        const st = stateText(s);
        const running = st.text === "online";
        const since = running && s?.activeSinceUs && uptimeSec !== null ? uptimeSec - s.activeSinceUs / 1e6 : null;
        const pct = cpu.get(u.unit);
        return {
            id: u.id === null ? "?" : String(u.id),
            name: u.project ?? u.name,
            slot: u.slot ?? "—",
            state: running && starting.has(u.unit) ? "starting" : st.text,
            pid: running && s?.pid ? String(s.pid) : "—",
            uptime: fmtDuration(since),
            restarts: s?.restarts === null || s?.restarts === undefined ? "—" : String(s.restarts),
            mem: running ? fmtBytes(s?.memory ?? null) : "—",
            cpu: running && pct !== undefined ? `${pct.toFixed(1)}%` : "—",
            port: u.port ?? "—",
            boot: s?.enabled ? "✓" : "—",
            bad: st.bad,
            cpuPct: running && pct !== undefined ? pct : null,
            memBytes: running ? s?.memory ?? null : null,
            threads: running && s?.tasks ? String(s.tasks) : "—",
            ...metricsCells(running ? metrics.get(u.unit) : undefined),
        };
    });
}

export const NOT_STARTED = "the app hasn't finished starting: see its log";

type TState = Pick<IPsRow, "state" | "bad">;
export const stateIcon = (r: TState) => r.state === "online" ? "●" : r.state === "starting" ? "◐" : r.bad ? "✖" : "○";
export const stateInk = (r: TState, c: ReturnType<typeof palette>) => r.state === "online" ? c.green : r.state === "starting" ? c.yellow : r.bad ? c.red : c.dim;

const ANSI = /\x1b\[[0-9;]*m/g;
export const visibleLength = (s: string) => [...s.replace(ANSI, "")].length;

/** A bar of `width` cells for 0..1: ██░░░░. */
export function bar(fraction: number | null, width = 6): string {
    if (fraction === null || !Number.isFinite(fraction)) return " ".repeat(width);
    const full = Math.round(Math.min(1, Math.max(0, fraction)) * width);
    return "█".repeat(full) + "░".repeat(width - full);
}

export interface IBoxOptions {
    right?: number[];                                   // right-aligned columns
    color?: (row: number, col: number, text: string) => string;
    maxWidth?: number;                                  // the terminal's width
    drop?: number[];                                    // columns to leave out first when it is too narrow
    footer?: string[];                                  // a totals row under a rule
}

/** A table with rounded borders; colours are applied after padding, so they don't move the columns. */
export function renderBox(header: string[], rows: string[][], o: IBoxOptions = {}): string[] {
    let cols = header.map((_, i) => i);
    const all = o.footer ? [...rows, o.footer] : rows;
    const widthOf = (i: number) => Math.max(visibleLength(header[i]), ...all.map(r => visibleLength(r[i] ?? "")));
    const total = (cs: number[]) => cs.reduce((s, i) => s + widthOf(i) + 3, 1);
    for (const d of o.drop ?? []) if (o.maxWidth && total(cols) > o.maxWidth) cols = cols.filter(i => i !== d);
    const w = new Map(cols.map(i => [i, widthOf(i)]));
    const pad = (t: string, i: number) => {
        const gap = " ".repeat(w.get(i)! - visibleLength(t));
        return o.right?.includes(i) ? gap + t : t + gap;
    };
    const rule = (l: string, m: string, r: string) => l + cols.map(i => "─".repeat(w.get(i)! + 2)).join(m) + r;
    const line = (r: string[], ri: number) => "│" + cols.map(i => {
        const t = pad(r[i] ?? "", i);
        return " " + (o.color && ri >= 0 ? o.color(ri, i, t) : t) + " ";
    }).join("│") + "│";
    return [
        rule("╭", "┬", "╮"), line(header, -1), rule("├", "┼", "┤"),
        ...rows.map((r, i) => line(r, i)),
        ...(o.footer ? [rule("├", "┼", "┤"), line(o.footer, -1)] : []),
        rule("╰", "┴", "╯"),
    ];
}

export interface ISysInfo { host: string; uptimeSec: number | null; load: number[]; cpus: number; memTotal: number; memFree: number; disk: { path: string; total: number; free: number } | null }

/** The line above the table: the machine, then how the processes are. */
export function summaryLine(s: ISysInfo, rows: IPsRow[], c: ReturnType<typeof palette>): string {
    const used = s.memTotal - s.memFree;
    const memPct = s.memTotal ? used / s.memTotal : 0;
    const loadHot = s.load[0] > s.cpus;
    const parts = [
        c.bold(s.host),
        `up ${fmtDuration(s.uptimeSec)}`,
        `load ${(loadHot ? c.yellow : (t: string) => t)(s.load.map(l => l.toFixed(2)).join(" "))} ${c.dim(`/ ${s.cpus} cpu`)}`,
        `mem ${(memPct >= 0.9 ? c.red : memPct >= 0.75 ? c.yellow : c.green)(bar(memPct, 8))} ${fmtBytes(used)} / ${fmtBytes(s.memTotal)}`,
    ];
    if (s.disk && s.disk.total) {
        const dp = 1 - s.disk.free / s.disk.total;
        parts.push(`disk ${(dp >= 0.9 ? c.red : dp >= 0.75 ? c.yellow : c.green)(bar(dp, 8))} ${Math.round(dp * 100)}% of ${fmtBytes(s.disk.total)}`);
    }
    const n = (t: string) => rows.filter(r => r.state === t).length;
    const online = n("online"), starting = n("starting"), stopped = n("stopped"), bad = rows.filter(r => r.bad).length;
    const counts = [c.green(`● ${online} online`), starting ? c.yellow(`◐ ${starting} starting`) : "", stopped ? c.dim(`○ ${stopped} stopped`) : "", bad ? c.red(`✖ ${bad} failing`) : ""].filter(Boolean).join("  ");
    return " " + parts.join(c.dim("  ·  ")) + "\n " + counts;
}

export function renderTable(header: string[], rows: string[][], color?: (row: number, col: number, text: string) => string): string {
    return renderBox(header, rows, { color }).join("\n");
}

// ---- side effects ---------------------------------------------------------------------------

export interface IPm2Proc { id: number; name: string; status: string; pid: number | null; restarts: number; memory: number | null; cpu: number | null; uptimeMs: number | null; control?: string | null; entry?: string | null; cwd?: string | null }

async function pm2List(): Promise<IPm2Proc[] | null> {
    try {
        const r = await execFileAsync("pm2", ["jlist"], { timeout: 10_000, maxBuffer: 32 * 1024 * 1024 });
        const list = JSON.parse(String(r.stdout));
        if (!Array.isArray(list)) return [];
        return list.map((p: any) => ({
            id: Number(p?.pm_id), name: String(p?.name ?? "?"), status: String(p?.pm2_env?.status ?? "?"),
            pid: p?.pid || null, restarts: Number(p?.pm2_env?.restart_time ?? 0),
            memory: typeof p?.monit?.memory === "number" ? p.monit.memory : null,
            cpu: typeof p?.monit?.cpu === "number" ? p.monit.cpu : null,
            uptimeMs: p?.pm2_env?.status === "online" && p?.pm2_env?.pm_uptime ? Date.now() - Number(p.pm2_env.pm_uptime) : null,
            control: typeof p?.pm2_env?.BMFK_CONTROL_SOCKET === "string" ? p.pm2_env.BMFK_CONTROL_SOCKET : null,
            entry: typeof p?.pm2_env?.pm_exec_path === "string" ? p.pm2_env.pm_exec_path : null,
            cwd: typeof p?.pm2_env?.pm_cwd === "string" ? p.pm2_env.pm_cwd : null,
        }));
    } catch { return null; }   // no pm2 here
}

export function systemUptime(): number | null {
    try { return Number(fs.readFileSync("/proc/uptime", "utf-8").split(" ")[0]); } catch { return null; }
}

export function sysInfo(): ISysInfo {
    let disk: ISysInfo["disk"] = null;
    try { const s = fs.statfsSync(os.homedir()); disk = { path: os.homedir(), total: s.blocks * s.bsize, free: s.bavail * s.bsize }; } catch { }
    return { host: os.hostname(), uptimeSec: systemUptime() ?? os.uptime(), load: os.loadavg(), cpus: os.cpus().length || 1,
        memTotal: os.totalmem(), memFree: os.freemem(), disk };
}

export interface IProc { pid: number; uid: number; cgroup: string; cmd: string }

const userName = (uid: number) => {
    try { return execFileSync("getent", ["passwd", String(uid)], { encoding: "utf-8", stdio: ["ignore", "pipe", "ignore"] }).split(":")[0] || String(uid); }
    catch { return String(uid); }
};

function realProcs(): IProc[] {
    const out: IProc[] = [];
    let pids: string[] = [];
    try { pids = fs.readdirSync("/proc").filter(n => /^\d+$/.test(n)); } catch { return out; }
    for (const p of pids) {
        try {
            const cgroup = fs.readFileSync(`/proc/${p}/cgroup`, "utf-8");
            if (!cgroup.includes("/" + UNIT_PREFIX)) continue;
            const uid = Number(fs.readFileSync(`/proc/${p}/status`, "utf-8").match(/^Uid:\s+(\d+)/m)?.[1]);
            const cmd = fs.readFileSync(`/proc/${p}/cmdline`, "utf-8").split("\0").filter(Boolean).join(" ");
            out.push({ pid: Number(p), uid, cgroup, cmd });
        } catch { }   // gone meanwhile, or hidden (hidepid)
    }
    return out;
}

export interface IStray { user: string; uid: number; unit: string; system: boolean; pid: number; cmd: string; why: string }

/**
 * Processes in bmfk-* units that this list doesn't manage: another user's (an old deployer and its
 * projects, say) or this user's whose unit file is gone. One per unit, its first process.
 */
export function strays(procs: IProc[], myUid: number, units: IUnitInfo[], userOf: (uid: number) => string): IStray[] {
    const mine = new Set(units.map(u => u.unit));
    const seen = new Map<string, IStray>();
    for (const p of procs.sort((a, b) => a.pid - b.pid)) {
        const how = unitFromCgroup(p.cgroup);
        if (!how.unit?.startsWith(UNIT_PREFIX) || (how.kind !== "user-unit" && how.kind !== "system-unit")) continue;
        const system = how.kind === "system-unit";
        if (!system && p.uid === myUid && mine.has(how.unit)) continue;
        const key = `${system ? "system" : p.uid}/${how.unit}`;
        if (seen.has(key)) continue;
        const why = system ? "a system unit" : p.uid === myUid ? "its unit file is gone" : `a unit of ${userOf(p.uid)}`;
        seen.set(key, { user: userOf(p.uid), uid: p.uid, unit: how.unit, system, pid: p.pid, cmd: p.cmd, why });
    }
    return [...seen.values()];
}

export interface IPsDeps {
    systemctl: Systemctl;
    unitDir: string;
    platform: NodeJS.Platform;
    out: (s: string) => void;
    err: (s: string) => void;
    pm2: () => Promise<IPm2Proc[] | null>;
    journal: (args: string[], onLine: (l: string) => void) => Promise<number>;
    user: string;
    exists: (p: string) => boolean;
    read: (p: string) => string | null;
    list?: (dir: string) => string[];
    // One request to an app's control socket (control/Control.ts).
    ask: <T>(socket: string, op: ControlOp, args?: Record<string, unknown>) => Promise<T>;
    // Every process in a bmfk-* unit on the machine (/proc), for the ones this list doesn't manage.
    procs?: () => IProc[];
    // The mount namespace of a process (this one without a pid); null: unknown.
    mountNs?: (pid?: number) => string | null;
    uid?: number;
    userOf?: (uid: number) => string;
    sys?: () => ISysInfo;
    width?: number;                                     // the terminal's columns
}

function realJournal(args: string[], onLine: (l: string) => void): Promise<number> {
    return new Promise((resolve) => {
        const child = spawn("journalctl", args, { env: userManagerEnv(), stdio: ["ignore", "pipe", "inherit"] });
        let buf = "";
        child.stdout.setEncoding("utf-8");
        child.stdout.on("data", (chunk: string) => {
            buf += chunk;
            let i: number;
            while ((i = buf.indexOf("\n")) >= 0) { onLine(buf.slice(0, i)); buf = buf.slice(i + 1); }
        });
        child.on("error", () => resolve(127));
        child.on("close", (code) => { if (buf) onLine(buf); resolve(code ?? 0); });
        process.once("SIGINT", () => child.kill("SIGTERM"));
    });
}

export function defaultDeps(): IPsDeps {
    return {
        systemctl: realSystemctl,
        unitDir: userUnitDir(),
        platform: process.platform,
        out: (s) => console.log(s),
        err: (s) => console.error(s),
        pm2: pm2List,
        journal: realJournal,
        user: os.userInfo().username,
        exists: (p) => fs.existsSync(p),
        read: (p) => { try { return fs.readFileSync(p, "utf-8"); } catch { return null; } },
        ask: (socket, op, args) => controlCall(socket, op, args, 1500),
        procs: realProcs,
        mountNs: (pid) => { try { return fs.readlinkSync(`/proc/${pid ?? "self"}/ns/mnt`); } catch { return null; } },
        uid: process.getuid?.(),
        sys: sysInfo,
        width: process.stdout.isTTY ? process.stdout.columns : undefined,
    };
}

export async function unitStates(systemctl: Systemctl, units: IUnitInfo[]): Promise<Map<string, IUnitState>> {
    if (!units.length) return new Map();
    const out = await systemctl(["show", ...units.map(u => u.unit), ...SHOW_PROPERTIES.map(p => `--property=${p}`)]);
    return parseShow(out);
}
const states = (d: IPsDeps, units: IUnitInfo[]) => unitStates(d.systemctl, units);

const USAGE = [
    "Usage:",
    "  bmfk ps [list]                                      — every process: state, pid, uptime, restarts, memory, cpu, port, boot",
    "  bmfk ps watch [-i 2]                                — the list, live (cpu between frames), until Ctrl+C",
    "  bmfk ps monit                                       — the console, like mc: processes (live, log, restart/stop/start), deploys, alerts, backups, projects (F4: change, F7: a new one); keys and mouse",
    "  bmfk ps log <id|name|all> [-n 100] [--no-follow] [--errors] [--since 1h] — like tail -f: the last 100 lines, then new ones",
    "  bmfk ps show <id|name>                              — unit, paths, state, last exit, recent log",
    "  bmfk ps start|stop|restart <id|name|all>            — stop also keeps it from starting at boot; start undoes that",
    "  bmfk ps loglevel <id|name|all> [level]             — show or change the log level, until the next restart",
    "  bmfk ps startup                                     — what's missing for the processes to start at boot, and the fix",
    "  bmfk ps boot-check                                  — what starts after a reboot",
    "A name is a process (shop-blue) or a project (shop: both slots).",
].join("\n");

export async function Ps(args: string[], d: IPsDeps = defaultDeps()): Promise<number> {
    const c = palette();
    const [sub = "list", ...rest] = args;
    if (sub === "help" || sub === "--help" || sub === "-h") { d.out(USAGE); return 0; }

    const linux = d.platform === "linux";
    if (!linux && sub !== "list") {
        d.err(`bmfk ps ${sub} needs Linux with systemd (this is ${d.platform}). For pm2 processes use pm2 itself.`);
        return 1;
    }
    const units = linux ? listUnits(d.unitDir) : [];

    const pick = (arg: string | undefined, allowAll: boolean): IUnitInfo[] | null => {
        if (!arg) { d.err(`which process? an id or a name from \`bmfk ps list\`${allowAll ? ", or all" : ""}`); return null; }
        const found = resolveTargets(arg, units, allowAll);
        if (!found.length) {
            d.err(`no bmfk process "${arg}" — see \`bmfk ps list\`.`);
            return null;
        }
        return found;
    };

    try {
        switch (sub) {
            case "list": case "ls": return await list(d, units, c, linux);
            case "watch": return await watch(d, rest, c);
            case "monit": return await Monit(d);
            case "log": case "logs": return await log(d, units, rest, c);
            case "show": {
                if (rest.length !== 1) { d.err("Usage: bmfk ps show <id|name>"); return 1; }
                const t = pick(rest[0], false); if (!t) return 1;
                return await show(d, t, c);
            }
            case "start": case "stop": case "restart": {
                if (rest.length !== 1) { d.err(`Usage: bmfk ps ${sub} <id|name|all>`); return 1; }
                const t = pick(rest[0], true); if (!t) return 1;
                return await control(d, sub, t, c);
            }
            case "loglevel": {
                if (rest.length < 1 || rest.length > 2) { d.err(`Usage: bmfk ps loglevel <id|name|all> [${LOG_LEVEL_NAMES.join("|")}]`); return 1; }
                const t = pick(rest[0], true); if (!t) return 1;
                return await logLevel(d, t, rest[1], c);
            }
            case "startup": return bootReport(d, units, c, true);
            case "boot-check": return bootReport(d, units, c, false);
            default:
                d.err(`Unknown: bmfk ps ${sub}\n\n${USAGE}`);
                return 1;
        }
    } catch (e: any) {
        const why = String(e?.stderr || e?.message || e).trim();
        d.err(c.red("✗ ") + why);
        if (/Failed to connect to bus|XDG_RUNTIME_DIR|No medium found/i.test(why))
            d.err("  The systemd user manager of this user isn't reachable — " + sessionHint(d.user));
        return 1;
    }
}

// Metrics of several apps at once; an app that doesn't answer is just left out.
async function gatherMetrics(d: IPsDeps, sockets: [string, string][]): Promise<Map<string, IControlMetrics>> {
    const out = new Map<string, IControlMetrics>();
    await Promise.all(sockets.map(async ([key, sock]) => {
        try { out.set(key, await d.ask<IControlMetrics>(sock, "metrics")); } catch { }
    }));
    return out;
}

// CPU between two readings, as % of one core. A new pid (restart) has no comparable reading.
export function cpuPercent(first: Map<string, IUnitState>, second: Map<string, IUnitState>, ms: number): Map<string, number> {
    const cpu = new Map<string, number>();
    for (const [k, s] of second) {
        const f = first.get(k), a = f?.cpuNs, b = s.cpuNs;
        if (a !== null && a !== undefined && b !== null && b >= a && f?.pid === s.pid && ms > 0) cpu.set(k, (b - a) / (ms * 1e4));
    }
    return cpu;
}

// The `list` screen. `prev` (with its time) gives CPU without waiting; without it, two readings
// half a second apart. Returns the lines and this reading, for the next frame of `watch`.
async function listLines(d: IPsDeps, units: IUnitInfo[], c: ReturnType<typeof palette>, linux: boolean,
    prev?: { at: number; states: Map<string, IUnitState> }): Promise<{ lines: string[]; reading?: { at: number; states: Map<string, IUnitState> } }> {
    const lines: string[] = [];
    let reading: { at: number; states: Map<string, IUnitState> } | undefined;
    if (linux && units.length) {
        let base = prev;
        if (!base) {
            base = { at: Date.now(), states: await states(d, units) };
            await new Promise(r => setTimeout(r, 500));
        }
        reading = { at: Date.now(), states: await states(d, units) };
        const [metrics, starting] = await Promise.all([
            gatherMetrics(d, units.filter(u => u.control && reading!.states.get(u.unit)?.activeState === "active").map(u => [u.unit, u.control!])),
            startingOf(d.ask, units, reading.states, u => isBmfkApp(u, d.read)),
        ]);
        const rows = buildRows(units, reading.states, systemUptime(), cpuPercent(base.states, reading.states, reading.at - base.at), metrics, starting);
        const sys = d.sys?.();
        if (sys) lines.push(summaryLine(sys, rows, c), "");
        // A version on disk newer than the process: updated or deployed, not restarted yet.
        const upNow = systemUptime();
        const versions = units.map(u => {
            const p = packageOf(u, d.read);
            if (!p) return { text: "—", stale: false };
            let stale = false;
            const s = reading!.states.get(u.unit);
            try {
                if (s?.activeState === "active" && s.activeSinceUs && upNow !== null)
                    stale = fs.statSync(p.file).mtimeMs > Date.now() - (upNow - s.activeSinceUs / 1e6) * 1000 + 1000;
            } catch { }
            return { text: p.version + (stale ? " ↻" : ""), stale };
        });
        const icon = (r: IPsRow) => `${stateIcon(r)} ${r.state}`;
        const cpuCell = (r: IPsRow) => r.cpuPct === null ? "—" : `${r.cpu} ${bar(r.cpuPct / 100, 5)}`;
        const memCell = (r: IPsRow) => r.memBytes === null || !sys?.memTotal ? r.mem : `${r.mem} ${bar(r.memBytes / sys.memTotal, 5)}`;
        const header = ["id", "name", "slot", "state", "pid", "uptime", "↺", "cpu", "memory", "thr", "req/m", "5xx/m", "lag p99", "heap", "port", "boot", "version"];
        const sum = (f: (r: IPsRow) => number | null) => rows.reduce((s, r) => s + (f(r) ?? 0), 0);
        const intOf = (v: string) => /^\d+$/.test(v) ? Number(v) : null;
        const footer = rows.length > 1 ? ["", c.bold("total"), "", `${rows.filter(r => r.state === "online").length}/${rows.length} online`, "", "",
            String(sum(r => intOf(r.restarts))), `${sum(r => r.cpuPct).toFixed(1)}%`, fmtBytes(sum(r => r.memBytes)), String(sum(r => intOf(r.threads))),
            String(sum(r => intOf(r.rpm))), String(sum(r => intOf(r.epm))), "", "", "", "", ""] : undefined;
        lines.push(...renderBox(header, rows.map((r, i) => [r.id, c.bold(r.name), r.slot, icon(r), r.pid, r.uptime, r.restarts, cpuCell(r), memCell(r), r.threads,
            r.rpm, r.epm, r.lag, r.heap, r.port, r.boot, versions[i].text]), {
            right: [0, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14],
            maxWidth: d.width,
            drop: [9, 13, 12, 4, 2, 15, 6, 11, 10, 16],
            footer,
            color: (ri, col, t) => {
                const r = rows[ri];
                if (col === 16 && versions[ri].stale) return c.yellow(t);
                if (col === 3) return stateInk(r, c)(t);
                if (col === 7 && r.cpuPct !== null) return r.cpuPct >= 80 ? c.red(t) : r.cpuPct >= 50 ? c.yellow(t) : t;
                if (col === 6 && intOf(r.restarts)) return c.yellow(t);
                if (col === 11 && intOf(r.epm)) return c.red(t);
                if (col >= 10 && col <= 13 && r.hot) return c.yellow(t);
                if (t.trim() === "—") return c.dim(t);
                return t;
            },
        }));
    } else if (linux) {
        lines.push(c.dim("No bmfk processes under systemd yet (projects with \"runner\": \"systemd\" appear here after their first deploy)."));
    } else {
        lines.push(c.dim(`systemd processes: none on ${d.platform}.`));
    }

    const pm2 = await d.pm2();
    if (pm2 && pm2.length) {
        lines.push("");
        lines.push(c.bold("pm2") + c.dim("  — manage with pm2 (pm2 logs <name>, pm2 restart <name>)"));
        const up = pm2.filter(p => p.control && p.status === "online");
        const [pm, starting] = await Promise.all([
            gatherMetrics(d, up.map(p => [String(p.id), p.control!])),
            startingUnits(d.ask, up.map(p => ({ key: String(p.id), control: p.control, app: () => isBmfkApp({ entry: p.entry ?? null, workingDirectory: p.cwd ?? null }, d.read) }))),
        ]);
        for (const p of pm2) if (starting.has(String(p.id))) p.status = "starting";
        const header = ["pm2 id", "name", "state", "pid", "uptime", "↺", "mem", "cpu", "req/m", "5xx/m", "lag p99", "heap"];
        lines.push(renderTable(header, pm2.map(p => { const m = metricsCells(pm.get(String(p.id))); return [String(p.id), p.name, p.status, p.pid ? String(p.pid) : "—",
            fmtDuration(p.uptimeMs === null ? null : p.uptimeMs / 1000), String(p.restarts), fmtBytes(p.memory), p.cpu === null ? "—" : `${p.cpu}%`, m.rpm, m.epm, m.lag, m.heap]; }),
            (ri, col, t) => col === 2 ? stateInk({ state: pm2[ri].status, bad: true }, c)(t) : t));
    }

    const other = linux && d.procs && d.uid !== undefined ? strays(d.procs(), d.uid, units, d.userOf ?? userName) : [];
    if (other.length) {
        lines.push("");
        lines.push(c.bold(c.yellow("Not managed here")) + c.dim("  — bmfk units of other users or without a unit file (an old deployer?)"));
        lines.push(renderTable(["user", "unit", "pid", "why", "command"], other.map(s => [s.user, s.unit, String(s.pid), s.why, s.cmd.length > 60 ? s.cmd.slice(0, 59) + "…" : s.cmd])));
        for (const s of other)
            lines.push(c.dim(`  stop for good: ${s.system ? `sudo systemctl disable --now ${s.unit}`
                : s.uid === d.uid ? `systemctl --user stop ${s.unit} && systemctl --user reset-failed`
                : `sudo systemctl --user -M ${s.user}@ disable --now ${s.unit}   (to manage it instead: bmfk --as ${s.user} ps list)`}`));
    }
    return { lines, reading };
}

async function list(d: IPsDeps, units: IUnitInfo[], c: ReturnType<typeof palette>, linux: boolean): Promise<number> {
    for (const l of (await listLines(d, units, c, linux)).lines) d.out(l);
    return 0;
}

// `list`, redrawn every few seconds until Ctrl+C. Units are re-read each frame: a deploy that adds
// a process shows up without restarting watch.
async function watch(d: IPsDeps, args: string[], c: ReturnType<typeof palette>): Promise<number> {
    let seconds = 2;
    for (let i = 0; i < args.length; i++) {
        if ((args[i] === "-i" || args[i] === "--interval") && /^[0-9]{1,3}$/.test(args[i + 1] ?? "") && Number(args[i + 1]) >= 1) seconds = Number(args[++i]);
        else { d.err("Usage: bmfk ps watch [-i seconds]"); return 1; }
    }
    let stop = false;
    process.once("SIGINT", () => { stop = true; });
    let prev: { at: number; states: Map<string, IUnitState> } | undefined;
    const tty = !!process.stdout.isTTY;
    while (!stop) {
        const r = await listLines(d, listUnits(d.unitDir), c, true, prev);
        prev = r.reading;
        const head = c.dim(`bmfk ps watch — every ${seconds}s, Ctrl+C to quit · ${new Date().toLocaleTimeString()}`);
        d.out((tty ? "\x1b[2J\x1b[H" : "") + [head, "", ...r.lines].join("\n"));
        for (let t = 0; t < seconds * 10 && !stop; t++) await new Promise(res => setTimeout(res, 100));
    }
    return 0;
}

async function log(d: IPsDeps, units: IUnitInfo[], args: string[], c: ReturnType<typeof palette>): Promise<number> {
    const parsed = parseLogArgs(args, !!process.stdout.isTTY);
    if (parsed.error) { d.err(parsed.error + "\nUsage: bmfk ps log <id|name|all> [-n 100] [--no-follow] [--errors] [--since 1h]"); return 1; }
    const target = parsed.target!, o = parsed.opts!;
    let selected: IUnitInfo[] | "all";
    if (target === "all") selected = "all";
    else {
        const found = resolveTargets(target, units, false);
        if (!found.length) {
            const pm2 = await d.pm2();
            if (pm2?.some(p => p.name === target || String(p.id) === target))
                d.err(`"${target}" runs under pm2 — its log: pm2 logs ${target}`);
            else d.err(`no bmfk process "${target}" — see \`bmfk ps list\`.`);
            return 1;
        }
        selected = found;
    }
    const withName = selected === "all" || selected.length > 1;
    let shown = 0;
    const code = await d.journal(journalArgs(selected, o), (l) => {
        const line = formatJournalLine(l, withName, c);
        if (line !== null) { shown++; d.out(line); }
    });
    if (code === 127) { d.err("journalctl not found."); return 1; }
    if (!shown && !o.follow)
        d.err(c.dim("No log lines. If the process has run, the journal may keep user logs only in memory, or in the system journal — see `bmfk ps startup`."));
    return code === 0 || o.follow ? 0 : code;
}

// What the unit asks for, and whether the running process has it: systemd before 254 starts a user's unit without its
// sandbox, and says nothing, when the unit has no PrivateUsers= (units written before 1.8.0).
function sandboxText(d: IPsDeps, unit: string, pid: number | null | undefined, c: ReturnType<typeof palette>): string {
    if (!/^ProtectSystem=strict$/m.test(unit)) return "no";
    const ns = pid ? d.mountNs?.(pid) : null;
    if (ns && ns === d.mountNs?.()) return c.red("NOT in effect: the process sees the same files as this command") +
        (/^PrivateUsers=yes$/m.test(unit) ? " — check: bmfk ps startup" : " — deploy it again, with the deployer on 1.8.0 or newer");
    return /^ProtectHome=tmpfs$/m.test(unit) ? "yes, isolated from the other projects" : "yes";
}

async function show(d: IPsDeps, targets: IUnitInfo[], c: ReturnType<typeof palette>): Promise<number> {
    const st = await states(d, targets);
    const starting = await startingOf(d.ask, targets, st, u => isBmfkApp(u, d.read));
    for (const u of targets) {
        const s = st.get(u.unit);
        const text = d.read(u.file) ?? "";
        const get = (k: string) => (text.match(new RegExp("^" + k + "=(.*)$", "m"))?.[1] ?? "—").trim();
        const is = stateText(s), state: TState = { state: starting.has(u.unit) ? "starting" : is.text, bad: is.bad };
        d.out(c.bold(`${u.id ?? "?"}  ${u.name}`) + "  " + stateInk(state, c)(state.state));
        const rows: [string, string][] = [
            ["unit", u.unit], ["unit file", u.file], ["project", u.project ?? "—"], ["slot", u.slot ?? "—"], ["port", u.port ?? "—"],
            ["folder", get("WorkingDirectory")], ["command", get("ExecStart")],
            ["pid", s?.pid ? String(s.pid) : "—"], ["restarts", s?.restarts === null || !s ? "—" : String(s.restarts)],
            ["memory", fmtBytes(s?.memory ?? null) + (s?.memoryPeak ? c.dim(`  (peak ${fmtBytes(s.memoryPeak)})`) : "")],
            ["memory limits", `high ${get("MemoryHigh")}, max ${get("MemoryMax")}`],
            ["threads", s?.tasks === null || !s ? "—" : String(s.tasks)],
            ["disk i/o", s?.ioRead === null && s?.ioWrite === null || !s ? "—" : `read ${fmtBytes(s.ioRead)}, written ${fmtBytes(s.ioWrite)}`],
            ["last result", s?.result ? `${s.result}${s.exitStatus && s.exitStatus !== "0" ? ` (exit status ${s.exitStatus})` : ""}` : "—"],
            ["starts at boot", s?.enabled ? "yes" : "no"],
            ["sandbox", sandboxText(d, text, s?.pid, c)],
        ];
        for (const [k, v] of rows) d.out(`  ${c.dim(k.padEnd(15))} ${v}`);
        if (starting.has(u.unit)) d.out(`  ${c.dim("inside the app".padEnd(15))} ${c.yellow(NOT_STARTED)}`);
        else for (const l of await insideLines(d, u, c)) d.out(l);
        d.out(c.dim("  recent log:"));
        await d.journal(journalArgs([u], { follow: false, lines: 15, errors: false, since: null }), (l) => {
            const line = formatJournalLine(l, false, c); if (line !== null) d.out("    " + line);
        });
        d.out("");
    }
    return 0;
}

// What the app says about itself over the control channel: version, live, log level, load, readiness.
async function insideLines(d: IPsDeps, u: IUnitInfo, c: ReturnType<typeof palette>): Promise<string[]> {
    const row = (k: string, v: string) => `  ${c.dim(k.padEnd(15))} ${v}`;
    if (!u.control) return [row("inside the app", c.dim("no control channel (deployed before 1.2.0)"))];
    try {
        const [ping, m, ready] = await Promise.all([
            d.ask<IControlPing>(u.control, "ping"), d.ask<IControlMetrics>(u.control, "metrics"), d.ask<IControlReady>(u.control, "ready")]);
        const out = [
            row("app", `@bmfk/api ${ping.version}, node ${ping.node}, up ${fmtDuration(ping.uptimeSec)}`),
            row("live", ping.live === null ? "unknown" : ping.live ? c.green("yes") : "no (standby)"),
            row("log level", ping.logLevel),
            row("requests", `${m.requestsPerMin}/min, 5xx ${m.errorsPerMin}/min, in progress ${m.inFlight}, connections ${m.connections ?? "—"}`),
            row("event loop", m.loopDelayP99Ms === null ? "—" : `delay p99 ${m.loopDelayP99Ms} ms, mean ${m.loopDelayMeanMs} ms, busy ${m.loopUtilizationPct}%`),
            row("heap", `${fmtBytes(m.heapUsed)} of ${fmtBytes(m.heapLimit)}, rss ${fmtBytes(m.rss)}`),
            row("ready", ready.ready ? c.green("yes") : c.red("no")),
        ];
        for (const ch of ready.checks)
            out.push(row("", `${ch.ok ? c.green("✓") : c.red("✗")} ${ch.name} ${c.dim(ch.ms + " ms")}${ch.detail ? " — " + ch.detail : ""}`));
        return out;
    } catch (e: any) {
        return [row("inside the app", c.yellow(String(e?.message ?? e)))];
    }
}

// bmfk ps loglevel <id|name|all> [level]: show or change the log level, without a restart. Until the
// next restart: the app's own options decide after that.
async function logLevel(d: IPsDeps, targets: IUnitInfo[], level: string | undefined, c: ReturnType<typeof palette>): Promise<number> {
    if (level !== undefined && !(LOG_LEVEL_NAMES as readonly string[]).includes(level)) {
        d.err(`level must be one of ${LOG_LEVEL_NAMES.join(", ")}`);
        return 1;
    }
    let failed = 0;
    for (const u of targets) {
        if (!u.control) { failed++; d.err(`${c.red("✗")} ${u.name}: no control channel (deployed before 1.2.0)`); continue; }
        try {
            const r = await d.ask<{ level: string; before?: string }>(u.control, "loglevel", level ? { level } : undefined);
            d.out(level ? `${c.green("✓")} ${u.name}: ${r.before} → ${r.level} ${c.dim("(until the next restart)")}` : `  ${u.name}: ${r.level}`);
        } catch (e: any) {
            failed++;
            d.err(`${c.red("✗")} ${u.name}: ${String(e?.message ?? e)}`);
        }
    }
    return failed ? 1 : 0;
}

/** stop also keeps it from starting at boot; start undoes that. */
export async function unitAction(systemctl: Systemctl, action: "start" | "stop" | "restart", u: IUnitInfo): Promise<void> {
    if (action === "stop") {
        await systemctl(["stop", u.unit]);
        await systemctl(["disable", u.unit]);
        return;
    }
    await systemctl(["reset-failed", u.unit]).catch(() => "");
    if (action === "start") await systemctl(["enable", u.unit]);
    await systemctl([action, u.unit]);
}

async function control(d: IPsDeps, action: "start" | "stop" | "restart", targets: IUnitInfo[], c: ReturnType<typeof palette>): Promise<number> {
    let failed = 0;
    for (const u of targets) {
        try {
            await unitAction(d.systemctl, action, u);
            d.out(`${c.green("✓")} ${action === "stop" ? "stopped (won't start at boot)" : action === "start" ? "started (starts at boot)" : "restarted"}  ${u.id ?? "?"} ${u.name}`);
        } catch (e: any) {
            failed++;
            d.err(`${c.red("✗")} ${action} ${u.name}: ${String(e?.stderr || e?.message || e).trim()}`);
        }
    }
    return failed ? 1 : 0;
}

// Boot readiness: linger (the user manager starts without a login), persistent journal, the
// manager reachable, and which units are enabled. startup = the same plus the commands to fix.
async function bootReport(d: IPsDeps, units: IUnitInfo[], c: ReturnType<typeof palette>, fixes: boolean): Promise<number> {
    const problems: { what: string; fix: string }[] = [];
    const ok = (t: string) => d.out(`  ${c.green("✓")} ${t}`);
    const bad = (t: string, fix: string) => { d.out(`  ${c.red("✗")} ${t}`); problems.push({ what: t, fix }); };

    d.out(c.bold(`Boot check for user ${d.user}`));
    if (d.exists(`/var/lib/systemd/linger/${d.user}`)) ok("linger on — the user's services start at boot, without a login");
    else bad("linger off — the user's services start only when the user logs in", `sudo loginctl enable-linger ${d.user}`);

    let reachable = true;
    try { await d.systemctl(["is-system-running"]); ok("systemd user manager reachable"); }
    catch (e: any) {
        // is-system-running exits non-zero for "degraded" too; that still means it answered.
        if (String(e?.stdout ?? "").trim()) ok(`systemd user manager reachable (${String(e.stdout).trim()})`);
        else { reachable = false; bad("systemd user manager not reachable", sessionHint(d.user)); }
    }

    // The projects' sandbox (ProtectSystem, PrivateTmp … in a user unit) needs user namespaces.
    const sysctl = (p: string) => (d.read(p) ?? "").trim();
    if (sysctl("/proc/sys/user/max_user_namespaces") === "0" || sysctl("/proc/sys/kernel/unprivileged_userns_clone") === "0")
        bad("user namespaces off — units with the sandbox (the default) won't start",
            `sudo sysctl -w kernel.unprivileged_userns_clone=1 (and the same in /etc/sysctl.d/), or "systemd": { "sandbox": false } in the project config`);
    else if (sysctl("/proc/sys/kernel/apparmor_restrict_unprivileged_userns") === "1")
        d.out(`  ${c.yellow("!")} AppArmor restricts user namespaces — if a unit fails at start with 217/USER or 226/NAMESPACE, set "systemd": { "sandbox": false } for that project. \`bmfk ps show <name>\` says whether the sandbox is in effect`);
    else ok("user namespaces available — the projects' sandbox can work");

    const jc = journaldSettings(d.read, d.list ?? realList);
    const storage = jc.Storage ?? "auto";
    const volatile = storage === "volatile" || storage === "none";
    if (!volatile && (storage === "persistent" || d.exists("/var/log/journal"))) ok("journal kept on disk — logs survive a reboot");
    else bad("journal kept in memory only — logs are lost at reboot",
        volatile ? `set Storage=persistent in ${JOURNALD_DROPIN}, then: sudo systemctl restart systemd-journald`
            : "sudo mkdir -p /var/log/journal && sudo systemd-tmpfiles --create --prefix /var/log/journal && sudo systemctl restart systemd-journald");
    // Rotation: journald's own defaults are a file at 1/8 of the cap and a cap at 10% of the disk (4G at most), no age limit.
    const lim = (k: string, dflt: string) => jc[k] ? jc[k] : c.dim(dflt);
    d.out(`    ${c.dim("rotation:")} file ${lim("SystemMaxFileSize", "auto")}, new file every ${lim("MaxFileSec", "1month")}, ` +
        `total ${lim("SystemMaxUse", "10% of disk, ≤ 4G")}, keep ${lim("MaxRetentionSec", "no age limit")}`);
    let usage = "";
    await d.journal(["--disk-usage"], l => { const m = l.match(/take up (\S+)/); if (m) usage = m[1]; });
    if (usage) d.out(`    ${c.dim("on disk now:")} ${usage}${c.dim(" (the journals this user can read)")}`);
    if (!jc.SystemMaxUse || !jc.MaxRetentionSec)
        d.out(`  ${c.yellow("!")} journal limits not set — journald's defaults apply. Set them: sudo npx @bmfk/api deployer-init ` +
            c.dim(`(asks for them, writes ${JOURNALD_DROPIN}); ship the logs off the server for the long run — see the deployer guide`));

    if (reachable && units.length) {
        const st = await states(d, units);
        const on = units.filter(u => st.get(u.unit)?.enabled), off = units.filter(u => !st.get(u.unit)?.enabled);
        d.out("");
        d.out(c.bold("After a reboot"));
        for (const u of on) d.out(`  ${c.green("✓")} ${String(u.id ?? "?").padStart(3)}  ${u.name}`);
        for (const u of off) d.out(`  ${c.dim("—")} ${String(u.id ?? "?").padStart(3)}  ${u.name}  ${c.dim("(stopped with bmfk ps stop — `bmfk ps start " + u.name + "` brings it back)")}`);
    } else if (reachable) {
        d.out(c.dim("\n  No bmfk processes under systemd yet."));
    }

    if (problems.length && fixes) {
        d.out("");
        d.out(c.bold("To fix") + c.dim(" (run as an admin; bmfk never runs sudo itself):"));
        for (const p of problems) d.out(`  ${p.fix}`);
    } else if (problems.length) {
        d.out(c.dim("\n  `bmfk ps startup` prints the commands to fix this."));
    }
    return problems.length ? 1 : 0;
}
