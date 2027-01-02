// `bmfk ps monit` — the server's console in the terminal, in the manner of Midnight Commander: a menu line with the
// screens, framed panels, the F keys at the bottom, keyboard and mouse.
//
//   Processes  the processes on the left; the chosen one on the right, live — state, CPU and memory charts, what the
//              app says about itself (requests, 5xx, event loop, heap, readiness, open alerts), its last deploys —
//              and its log as it comes. Restart, stop, start (confirmed) and the log level.
//   Deploys    the deployer's journal: who deployed, switched, rolled back or restored what, and when.
//   Alerts     open alerts of every running app, and the recent ones.
//   Backups    each project's deploy backups (to look at; a restore goes through the deployer: signed and logged).
//   Projects   the deployer's projects; F7 — a form for a new one (NewProject.ts), F4 — the chosen one in the same form
//              (EditProject.ts).
//
// systemd processes of this user only; no network port, no dependencies (a small renderer of its own in ./tui).

import fs from "fs";
import path from "path";
import { spawn } from "child_process";
import { IUnitInfo, listUnits } from "./SystemdUnit";
import { userManagerEnv } from "./SystemdRunner";
import { IControlMetrics, IControlPing, IControlReady, LOG_LEVEL_NAMES } from "../control/Control";
import type { IAlert, IAlertFeed } from "../alerts/Alerts";
import { DeployLog, IDeployEvent } from "./DeployLog";
import { findDeployer, portFree } from "./DeployerInit";
import { NewProject } from "./NewProject";
import { EditProject, IEditServer } from "./EditProject";
import { IProjectServer } from "./ProjectForm";
import { cannotAddProjects, openProject, projectConfigs, serverContext } from "./ProjectFiles";
import { NginxHelper } from "./NginxHelper";
import { BackupManager, IBackupInfo, MAX_BACKUPS } from "./BackupManager";
import { oldProjectFormat, projectNameProblem } from "./ConfigRules";
import { fmtDate, fmtMs, fmtSize } from "./cliCommon";
import {
    IPsDeps, IPsRow, ISysInfo, IUnitState, NOT_STARTED, buildRows, cpuPercent, fmtBytes, formatJournalLine, isBmfkApp, journalArgs,
    metricsCells, packageOf, sanitizeTerminal, startingOf, stateIcon, stateInk, summaryLine, sysInfo, systemUptime, unitAction, unitStates,
} from "./Ps";
import { Screen, textWidth } from "./tui/Screen";
import { IKeyEvent, IMouseEvent, TInputEvent } from "./tui/Input";
import { Terminal } from "./tui/Terminal";
import {
    CLASSIC, MONO, IDialog, IRect, ITheme, ListState, LogState, columns, dialogKey, dialogMouse, drawDialog, drawFrame,
    drawKeyBar, drawList, drawMenu, innerOf, inside,
} from "./tui/Widgets";
import { wrap } from "./tui/Form";

type Ink = ITheme["ink"];

const listWidth = (cols: number) => Math.min(40, Math.max(28, Math.floor(cols * 0.3)));
const SPARK = "▁▂▃▄▅▆▇█";

/** A chart of the last values, scaled to `max` (or to the largest value). */
export function sparkline(values: number[], width: number, max?: number): string {
    const v = values.slice(-width);
    const top = max ?? Math.max(...v, 0);
    const s = v.map(x => top > 0 ? SPARK[Math.min(SPARK.length - 1, Math.floor(x / top * (SPARK.length - 1) + 0.5))] : SPARK[0]).join("");
    return s.padStart(width, " ");
}

const MAX_POINTS = 120;
const LOG_LINES = 2000;

/** The detail lines of one process. */
export function detailLines(r: IPsRow, s: IUnitState | undefined, hist: { cpu: number[], mem: number[] }, extra: {
    version: string, metrics?: IControlMetrics, ready?: IControlReady | null, alerts?: IAlert[], deploys?: IDeployEvent[], chartWidth: number,
}, c: Ink): string[] {
    const state = stateInk(r, c)(`${stateIcon(r)} ${r.state}`);
    const lines = [
        `${state} ${r.uptime !== "—" ? r.uptime : ""} · pid ${r.pid} · ↺ ${r.restarts} · ${extra.version} · port ${r.port} · boot ${r.boot}`,
        `cpu ${c.blue(sparkline(hist.cpu, extra.chartWidth, 100))} ${r.cpu}`,
        `mem ${c.blue(sparkline(hist.mem, extra.chartWidth))} ${r.mem}${s?.memoryPeak ? c.dim(` (peak ${fmtBytes(s.memoryPeak)})`) : ""}${r.threads !== "—" ? c.dim(` · ${r.threads} threads`) : ""}`,
    ];
    if (extra.metrics) {
        const m = metricsCells(extra.metrics);
        lines.push(`req/m ${m.rpm} · 5xx/m ${Number(m.epm) ? c.red(m.epm) : m.epm} · lag p99 ${m.lag} · heap ${m.heap} · in flight ${extra.metrics.inFlight}`);
    } else if (r.state === "starting") lines.push(c.yellow(NOT_STARTED));
    else if (r.state === "online") lines.push(c.dim("no metrics from the app"));
    if (extra.ready) {
        const failed = extra.ready.checks.filter(k => !k.ok);
        lines.push(extra.ready.ready ? `ready ${c.green("✓")}` : `ready ${c.red("✗")} ${failed.map(k => `${k.name}${k.detail ? ": " + sanitizeTerminal(k.detail) : ""}`).join(", ")}`);
    }
    const open = extra.alerts ?? [];
    lines.push(open.length ? open.map(a => (a.severity === "critical" ? c.red : c.yellow)(`⚠ ${sanitizeTerminal(a.text)}`)).join("  ") : c.dim("no open alerts"));
    for (const e of extra.deploys ?? []) {
        const d = new Date(e.at), p = (n: number) => String(n).padStart(2, "0");
        lines.push(c.dim(`${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`) + ` ${e.action} ${resultText(e.result, c)} ${sanitizeTerminal(e.user)}${e.version ? " " + sanitizeTerminal(e.version) : ""}${e.slot ? " " + sanitizeTerminal(e.slot) : ""}`);
    }
    return lines;
}

const resultText = (r: string, c: Ink) => r === "ok" || r === "accepted" ? c.green(r) : r === "failed" || r === "declined" ? c.red(r) : c.yellow(r);

// ---- where the data comes from ---------------------------------------------------------------

export interface IBackupProject { project: string; bluegreen: boolean; active: string | null; root: string; enabled: boolean; backups: IBackupInfo[] }

/** A project as its config has it. No values, no token. `problem`: why the deployer doesn't use the file. */
export interface IProjectRow {
    /** The config's name in the projects folder. */
    file: string;
    project: string; description: string; destination: string; runner: string; bluegreen: boolean; active: string | null;
    domain: string; deployers: string[]; reviewers: string[]; problem?: string;
}

export interface IMonitSource {
    /** The deployer's projects — or why there are none to show. */
    projects(): IProjectRow[] | string;
    /** What the form for a new project needs — or why there can't be one here. */
    newProject(): IProjectServer | string;
    /** The same for changing one that exists, by the name of its file. */
    editProject(file: string): IEditServer | string;
    units(): IUnitInfo[];
    states(units: IUnitInfo[]): Promise<Map<string, IUnitState>>;
    ask: IPsDeps["ask"];
    version(u: IUnitInfo): string;
    /** Whether it runs an app built on this library. */
    bmfk(u: IUnitInfo): boolean;
    sys(): ISysInfo;
    uptime(): number | null;
    /** Follows a process's journal: `onLine` gets each JSON entry. Returns what stops it. */
    follow(u: IUnitInfo, errorsOnly: boolean, onLine: (json: string) => void): () => void;
    action(action: "start" | "stop" | "restart", u: IUnitInfo): Promise<void>;
    /** The deploy journal, newest first — or why there is none. */
    deploys(): IDeployEvent[] | string;
    /** Every project's backups — or why there are none; `sizes`: the project whose folder sizes to count. */
    backups(sizes?: string): Promise<IBackupProject[] | string>;
}

const NO_DEPLOYER = "No deployer of this user found (run as the deployer's user: bmfk --as <user> ps monit).";

/** The projects in a deployer's projects folder and their backups; nothing but names, folders and slots is read. */
export async function readBackups(projectsPath: string, sizes?: string): Promise<IBackupProject[] | string> {
    let names: string[];
    try { names = fs.readdirSync(projectsPath).filter(n => n.endsWith(".json")).sort(); }
    catch (e: any) { return `Can't read ${projectsPath} (${e?.code ?? e?.message}). ${NO_DEPLOYER}`; }
    const out: IBackupProject[] = [];
    for (const n of names) {
        let c: any;
        try { c = JSON.parse(fs.readFileSync(path.join(projectsPath, n), "utf-8")); } catch { continue; }
        if (typeof c?.name !== "string" || projectNameProblem(c.name) || typeof c.destination !== "string" || !c.destination) continue;
        const bluegreen = !!(c.bluegreen?.blue_config && c.bluegreen?.green_config);
        // As the deployer keeps them: one level above what a deploy overwrites (the slot, or the destination).
        const dest = path.resolve(c.destination);
        const root = bluegreen ? dest : path.dirname(dest);
        let active: string | null = null;
        if (bluegreen) try { active = JSON.parse(fs.readFileSync(path.join(projectsPath, c.name + "_state_.json"), "utf-8"))?.active || null; } catch { }
        let backups: IBackupInfo[] = [];
        try { backups = await BackupManager.list(root, c.name, sizes === c.name); } catch { }
        out.push({ project: c.name, bluegreen, active, root, enabled: c.backup !== false, backups });
    }
    return out;
}

/** The projects in a deployer's projects folder, as their configs have them: no values, no tokens. */
export function readProjects(projectsPath: string): IProjectRow[] | string {
    let configs: ReturnType<typeof projectConfigs>;
    try { configs = projectConfigs(projectsPath); }
    catch (e: any) { return `Can't read ${projectsPath} (${e?.code ?? e?.message}). ${NO_DEPLOYER}`; }
    const s = (v: unknown) => typeof v === "string" ? v : "";
    const logins = (v: unknown) => Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
    return configs.map(({ file, cfg }) => {
        const bluegreen = !!(cfg?.bluegreen?.blue_config && cfg?.bluegreen?.green_config), name = projectNameProblem(cfg?.name);
        let active: string | null = null;
        if (bluegreen && !name) try { active = JSON.parse(fs.readFileSync(path.join(projectsPath, cfg.name + "_state_.json"), "utf-8"))?.active || null; } catch { }
        const problem = !cfg ? "the file can't be read: not valid JSON, or no access" : name ?? oldProjectFormat(cfg);
        return { file, project: s(cfg?.name) || file, description: s(cfg?.description), destination: s(cfg?.destination), runner: s(cfg?.runner), bluegreen, active,
            domain: s(cfg?.nginx?.domain), deployers: logins(cfg?.deployers), reviewers: logins(cfg?.reviewers), ...(problem ? { problem } : {}) };
    });
}

export function monitSource(d: IPsDeps): IMonitSource {
    const deployer = findDeployer(process.cwd());
    const auditDir = deployer ? path.join(deployer.projectsPath, ".audit") : null;
    const journal = auditDir ? new DeployLog(auditDir) : null;
    // What a form for a project needs; `file`: the project that is being changed.
    const projectServer = (file?: string): IProjectServer | string => {
        if (!deployer) return NO_DEPLOYER;
        const no = cannotAddProjects(deployer.projectsPath);
        if (no) return no;
        const { setup, setupFile } = serverContext(deployer);
        if (!setup) return `Can't read ${setupFile}: projects are checked against it. Make or fix it: npx bmfk setup-config`;
        const nginx = setup.nginx_dirs?.[0];
        return {
            context: () => serverContext(deployer, process.cwd(), file), portFree,
            // As in the hub: root's helper reloads nginx itself.
            onSwitch: (!nginx || NginxHelper.writable(nginx)) && setup.switch_commands?.[0] || "",
        };
    };
    return {
        units: () => listUnits(d.unitDir),
        states: (units) => unitStates(d.systemctl, units),
        ask: d.ask,
        version: (u) => packageOf(u, d.read)?.version ?? "",
        bmfk: (u) => isBmfkApp(u, d.read),
        sys: () => d.sys?.() ?? sysInfo(),
        uptime: systemUptime,
        follow: (u, errorsOnly, onLine) => {
            const child = spawn("journalctl", journalArgs([u], { follow: true, lines: 200, errors: errorsOnly, since: null }),
                { env: userManagerEnv(), stdio: ["ignore", "pipe", "ignore"] });
            let buf = "";
            child.stdout!.setEncoding("utf-8");
            child.stdout!.on("data", (chunk: string) => {
                buf += chunk;
                let i: number;
                while ((i = buf.indexOf("\n")) >= 0) { onLine(buf.slice(0, i)); buf = buf.slice(i + 1); }
            });
            child.on("error", () => onLine(JSON.stringify({ MESSAGE: "journalctl not found", PRIORITY: "3" })));
            return () => { child.kill("SIGTERM"); };
        },
        action: (a, u) => unitAction(d.systemctl, a, u),
        deploys: () => {
            if (!journal || !auditDir) return NO_DEPLOYER;
            // The journal reports an unreadable file to the log, which would land on this screen: check first.
            try { fs.accessSync(auditDir, fs.constants.R_OK | fs.constants.X_OK); }
            catch (e: any) { return fs.existsSync(auditDir) ? `Can't read ${auditDir} (${e?.code}). ${NO_DEPLOYER}` : "No deploys yet."; }
            return journal.list({ limit: 500 }).events;
        },
        backups: async (sizes) => deployer ? readBackups(deployer.projectsPath, sizes) : NO_DEPLOYER,
        projects: () => deployer ? readProjects(deployer.projectsPath) : NO_DEPLOYER,
        newProject: () => projectServer(),
        editProject: (file) => {
            const server = projectServer(file);
            return typeof server === "string" ? server : { ...server, project: openProject(deployer!.projectsPath, file) };
        },
    };
}

// ---- the application --------------------------------------------------------------------------

const SCREENS = ["~P~rocesses", "~D~eploys", "~A~lerts", "~B~ackups", "Pro~j~ects"];
const HOT = ["p", "d", "a", "b", "j"];
const PROJECTS = 4;

interface IAlertRow { name: string; alert: IAlert; open: boolean }
interface IBackupRow { p: IBackupProject; b: IBackupInfo | null }

const HELP = [
    "F1 or ?         this help",
    "1–5, Alt+letter  the screens (or a click on the menu line); F9 the next one",
    "↑↓ PgUp PgDn    move; Home/End to the first/last; the wheel scrolls what it is over",
    "Tab             processes: the list ⇄ the log (End: follow the log again)",
    "F2 log level · F3 log only · F4 errors only · F5 restart · F6 stop/start",
    "F5 reload the deploys, alerts, backups or projects · F3 backup sizes",
    "F4 or Enter projects: change the chosen one, in a form · F7 a new one",
    "F10 or q        quit",
    "",
    "Esc then a digit is an F key, for terminals that keep them (macOS Terminal).",
    "Shift+drag selects text while the mouse is on.",
];

const FORM_HELP = [
    "Tab, Enter, ↑↓   the next or previous field",
    "PgUp PgDn        the pages (or a click on them)",
    "Space            tick, or the next option; ←→ the options",
    "F2               create or save: what is wrong is said at its field",
    "F4               show or hide the values",
    "F8               remove the line of NAME = value",
    "Esc or F10       leave the form",
    "",
    "Paste works as usual (Ctrl+Shift+V or Cmd+V). Ctrl+U clears the text before the cursor.",
    "Nothing is written until you confirm after F2.",
];

export class MonitApp {
    screen = 0;
    focus: "list" | "log" = "list";
    quit = false;
    dialog: IDialog | null = null;
    message = "";
    logOnly = false;
    errorsOnly = false;
    units: IUnitInfo[] = [];
    readonly procs = new ListState();
    readonly log = new LogState(LOG_LINES);
    readonly tables = [new ListState(), new ListState(), new ListState(), new ListState()];   // deploys, alerts, backups, projects
    /** The form for a project, a new one or the one being changed, while it is open. */
    form: NewProject | EditProject | null = null;
    private writing = false;
    private size = { cols: 80, rows: 24 };
    private projects: IProjectRow[] | string | null = null;
    private reading = { at: 0, states: new Map<string, IUnitState>() };
    private cpu = new Map<string, number>();
    private starting = new Set<string>();
    private hist = new Map<string, { cpu: number[], mem: number[] }>();
    private app = new Map<string, { metrics?: IControlMetrics, ready?: IControlReady | null, alerts?: IAlert[] }>();
    private deploys: { at: number, events: IDeployEvent[] | string } | null = null;
    private alerts: { at: number, rows: IAlertRow[] } | null = null;
    private backups: { at: number, data: IBackupProject[] | string } | null = null;
    private sizesFor: string | undefined;
    private stopFollow: (() => void) | null = null;
    private following = "";
    private running: Promise<void> | null = null;
    private again = false;
    private at: { menu: IRect[], keys: IRect[], list?: IRect, log?: IRect, table?: IRect } = { menu: [], keys: [] };

    /** `show`: prints a text on the plain terminal, to be copied, and comes back when it was read. */
    constructor(private src: IMonitSource, private t: ITheme, private changed: () => void, private show: (text: string) => Promise<void> = async () => { }) { }

    current(): IUnitInfo | undefined { return this.units[Math.min(this.procs.selected, Math.max(0, this.units.length - 1))]; }
    private label(u: IUnitInfo) { return u.slot ? `${u.project} ${u.slot}` : u.name; }

    close() { this.stopFollow?.(); this.stopFollow = null; }

    private follow() {
        const u = this.screen === 0 ? this.current() : undefined;
        const key = u ? `${u.unit}:${this.errorsOnly}` : "";
        if (key === this.following) return;
        this.close();
        this.following = key;
        this.log.clear();
        if (!u) return;
        this.stopFollow = this.src.follow(u, this.errorsOnly, (json) => {
            const line = formatJournalLine(json, false, this.t.ink);
            if (line !== null) { this.log.push(line); this.changed(); }
        });
    }

    /** Reads again what the current screen shows; one at a time — a call meanwhile gets one more pass after it. */
    refresh(): Promise<void> {
        if (this.running) { this.again = true; return this.running; }
        this.running = (async () => {
            try {
                do { this.again = false; await this.load(); } while (this.again);
            } finally { this.running = null; }
        })();
        return this.running;
    }

    private refreshSoon() { void this.refresh().then(() => this.changed()); }

    private async load() {
        const ink = this.t.ink;
        this.units = this.src.units();
        this.procs.clamp(this.units.length, this.at.list?.h ?? 0);
        if (this.units.length) {
            try {
                const states = await this.src.states(this.units);
                const prev = this.reading.states.size ? this.reading : null;
                this.reading = { at: Date.now(), states };
                if (prev) this.cpu = cpuPercent(prev.states, states, this.reading.at - prev.at);
                this.starting = await startingOf(this.src.ask, this.units, states, u => this.src.bmfk(u));
            } catch (e: any) { this.message = ink.red(String(e?.stderr || e?.message || e).trim().split("\n")[0]); }
            for (const u of this.units) {
                const s = this.reading.states.get(u.unit);
                const h = this.hist.get(u.unit) ?? { cpu: [], mem: [] };
                h.cpu.push(this.cpu.get(u.unit) ?? 0); h.mem.push(s?.memory ?? 0);
                if (h.cpu.length > MAX_POINTS) { h.cpu.shift(); h.mem.shift(); }
                this.hist.set(u.unit, h);
            }
        }
        const now = Date.now();
        // The last deploys also show in a process's details.
        if (!this.deploys || now - this.deploys.at > 10_000) this.deploys = { at: now, events: this.src.deploys() };
        if (this.screen === 0) {
            const u = this.current();
            if (u?.control && this.reading.states.get(u.unit)?.activeState === "active") {
                const a = this.app.get(u.unit) ?? {};
                const [m, r, al] = await Promise.allSettled([
                    this.src.ask<IControlMetrics>(u.control, "metrics"), this.src.ask<IControlReady>(u.control, "ready"),
                    this.src.ask<IAlertFeed>(u.control, "alerts", { since: 0 })]);
                a.metrics = m.status === "fulfilled" ? m.value : undefined;
                a.ready = r.status === "fulfilled" ? r.value : null;
                a.alerts = al.status === "fulfilled" ? al.value.open : undefined;
                this.app.set(u.unit, a);
            } else if (u) this.app.delete(u.unit);
        }
        if (this.screen === 2 && (!this.alerts || now - this.alerts.at > 5_000)) this.alerts = { at: now, rows: await this.loadAlerts() };
        if (this.screen === 3 && (!this.backups || now - this.backups.at > 30_000)) this.backups = { at: now, data: await this.src.backups(this.sizesFor) };
        if (this.screen === PROJECTS) this.projects = this.src.projects();
        this.follow();
    }

    private async loadAlerts(): Promise<IAlertRow[]> {
        const live = this.units.filter(u => u.control && this.reading.states.get(u.unit)?.activeState === "active");
        const feeds = await Promise.all(live.map(async u => {
            try { return { u, feed: await this.src.ask<IAlertFeed>(u.control!, "alerts", { since: 0 }) }; } catch { return null; }
        }));
        const open: IAlertRow[] = [], past: IAlertRow[] = [];
        for (const f of feeds) {
            if (!f) continue;
            for (const a of f.feed.open ?? []) open.push({ name: this.label(f.u), alert: a, open: true });
            for (const a of f.feed.events ?? []) past.push({ name: this.label(f.u), alert: a, open: false });
        }
        open.sort((a, b) => (a.alert.severity === b.alert.severity ? 0 : a.alert.severity === "critical" ? -1 : 1) || b.alert.since - a.alert.since);
        past.sort((a, b) => b.alert.at - a.alert.at);
        return [...open, ...past.slice(0, 200)];
    }

    // ---- drawing ----

    draw(s: Screen) {
        const t = this.t, ink = t.ink;
        this.size = { cols: s.cols, rows: s.rows };
        s.fill(0, 0, s.cols, s.rows, t.panel);
        const rows = buildRows(this.units, this.reading.states, this.src.uptime(), this.cpu, undefined, this.starting);
        const sys = this.src.sys();
        this.at.menu = drawMenu(s, 0, SCREENS, this.screen, `bmfk ps monit · ${sys.host}`, t);
        s.put(0, 1, " " + summaryLine(sys, rows, ink).split("\n").map(l => l.trim()).join("   "), t.panel);
        const body: IRect = { x: 0, y: 2, w: s.cols, h: Math.max(3, s.rows - 4) };
        this.at.list = this.at.log = this.at.table = undefined;
        if (this.screen === 0) this.drawProcesses(s, body, rows);
        else if (this.screen === 1) this.drawDeploys(s, body);
        else if (this.screen === 2) this.drawAlerts(s, body);
        else if (this.screen === 3) this.drawBackups(s, body);
        else if (this.form) {
            drawFrame(s, body, this.formTitle(), t, true);
            this.form.form.draw(s, innerOf(body), t);
        } else this.drawProjects(s, body);
        s.fill(0, s.rows - 2, s.cols, 1, t.status);
        s.put(1, s.rows - 2, this.message || ink.dim(this.hint()), t.status, s.cols - 2);
        this.at.keys = drawKeyBar(s, s.rows - 1, this.keyLabels(), t);
        if (this.dialog) drawDialog(s, this.dialog, t);
    }

    private hint(): string {
        if (this.form) return `Tab: the next field · PgDn: the next page · F2: ${this.form instanceof EditProject ? "save" : "create"} · Esc: leave`;
        if (this.screen === 0) return this.units.length ? "Tab: list ⇄ log · F1 help" : "";
        return "↑↓ to choose · F1 help";
    }

    private keyLabels(): string[] {
        if (this.form) return ["Help", this.form instanceof EditProject ? "Save" : "Create", "", "Values", "", "", "", "DelRow", "", "Leave"];
        const run = this.reading.states.get(this.current()?.unit ?? "")?.activeState === "active";
        switch (this.screen) {
            case PROJECTS: return ["Help", "", "", this.rowCount() ? "Edit" : "", "Reload", "", "New", "", "Next", "Quit"];
            case 0: return ["Help", "Level", this.logOnly ? "Panels" : "Log", this.errorsOnly ? "AllLog" : "Errors", "Restrt", run ? "Stop" : "Start", "", "", "Next", "Quit"];
            case 3: return ["Help", "", "Sizes", "", "Reload", "", "", "", "Next", "Quit"];
            default: return ["Help", "", "", "", "Reload", "", "", "", "Next", "Quit"];
        }
    }

    private drawProcesses(s: Screen, b: IRect, rows: IPsRow[]) {
        const t = this.t, ink = t.ink;
        const leftW = this.logOnly || !this.units.length ? 0 : listWidth(b.w);
        if (leftW) {
            const frame = { x: b.x, y: b.y, w: leftW, h: b.h };
            drawFrame(s, frame, "Processes", t, this.focus === "list");
            const inner = innerOf(frame);
            const items = this.units.map((u, i) => {
                const r = rows[i];
                const icon = stateInk(r, ink)(stateIcon(r));
                const label = ` ${icon} ${this.label(u)}`, ver = this.src.version(u);
                return label + " ".repeat(Math.max(1, inner.w - textWidth(label) - textWidth(ver) - 1)) + ink.dim(ver);
            });
            drawList(s, inner, items, this.procs, t, this.focus === "list");
            this.at.list = inner;
        }
        const u = this.current(), r = u ? rows[this.units.indexOf(u)] : undefined;
        const right = { x: b.x + leftW, y: b.y, w: b.w - leftW, h: b.h };
        let detailH = 0;
        if (!this.logOnly || !u) {
            const a = u ? this.app.get(u.unit) : undefined;
            const project = u?.project ?? u?.name;
            const deploys = Array.isArray(this.deploys?.events) ? this.deploys!.events.filter(e => e.project === project).slice(0, 3) : [];
            const detail = u && r ? detailLines(r, this.reading.states.get(u.unit), this.hist.get(u.unit) ?? { cpu: [], mem: [] }, {
                version: this.src.version(u) || "—", metrics: a?.metrics, ready: a?.ready, alerts: a?.alerts, deploys,
                chartWidth: Math.max(10, Math.min(60, right.w - 30)),
            }, ink) : [ink.dim("No bmfk processes under systemd for this user yet."), ink.dim("Projects with \"runner\": \"systemd\" appear here after their first deploy.")];
            detailH = u ? Math.min(detail.length + 2, Math.max(4, Math.floor(b.h * 0.5))) : b.h;
            const frame = { x: right.x, y: right.y, w: right.w, h: detailH };
            drawFrame(s, frame, u ? this.label(u) : "Processes", t, false);
            const inner = innerOf(frame);
            detail.slice(0, inner.h).forEach((l, i) => s.put(inner.x + 1, inner.y + i, l, t.panel, inner.w - 2));
        }
        if (!u) return;
        const frame = { x: right.x, y: right.y + detailH, w: right.w, h: right.h - detailH };
        const title = (this.logOnly ? `${this.label(u)} — log` : "Log") + (this.errorsOnly ? " · errors only" : "") +
            (this.log.back ? ` · ↑${this.log.back} (End: follow)` : "");
        drawFrame(s, frame, title, t, this.focus === "log");
        const inner = innerOf(frame);
        const view = this.log.view(inner.h);
        if (!view.length) s.put(inner.x + 1, inner.y, ink.dim("no log lines yet"), t.panel, inner.w - 2);
        view.forEach((l, i) => s.put(inner.x + 1, inner.y + i, l, t.panel, inner.w - 2));
        this.at.log = inner;
    }

    // A table with a header, its rows and the details of the chosen one under it. The column of width -1 takes what is
    // left; on a narrow terminal the columns in `drop` go first, in that order.
    private drawTable(s: Screen, b: IRect, title: string, header: string[], widths: number[], right: number[], drop: number[],
        rows: string[][], st: ListState, details: (i: number) => string[], empty: string) {
        const t = this.t;
        const detailH = rows.length ? Math.min(6, Math.max(3, Math.floor(b.h * 0.3))) : 0;
        const frame = { x: b.x, y: b.y, w: b.w, h: b.h - detailH };
        drawFrame(s, frame, title, t, true);
        const inner = innerOf(frame);
        let cols = widths.map((_, i) => i);
        const need = (cs: number[]) => cs.reduce((sum, i) => sum + (widths[i] < 0 ? 12 : widths[i]) + 1, 0);
        for (const d of drop) if (need(cols) > inner.w - 2) cols = cols.filter(i => i !== d);
        const fixed = cols.reduce((sum, i) => sum + (widths[i] < 0 ? 0 : widths[i] + 1), 0);
        const ws = cols.map(i => widths[i] < 0 ? Math.max(4, inner.w - 2 - fixed) : widths[i]);
        const rightAt = cols.map((c, k) => right.includes(c) ? k : -1).filter(k => k >= 0);
        const pick = (r: string[]) => cols.map(i => r[i] ?? "");
        s.put(inner.x + 1, inner.y, columns(pick(header), ws, rightAt), t.header, inner.w - 2);
        const list = { x: inner.x, y: inner.y + 1, w: inner.w, h: Math.max(0, inner.h - 1) };
        drawList(s, list, rows.map(r => " " + columns(pick(r), ws, rightAt)), st, t, true, empty);
        this.at.table = list;
        if (!detailH) return;
        const df = { x: b.x, y: b.y + frame.h, w: b.w, h: detailH };
        drawFrame(s, df, "Details", t, false);
        const di = innerOf(df);
        details(st.selected).slice(0, di.h).forEach((l, i) => s.put(di.x + 1, di.y + i, l, t.panel, di.w - 2));
    }

    private drawDeploys(s: Screen, b: IRect) {
        const ink = this.t.ink, events = this.deploys?.events ?? [];
        const list = Array.isArray(events) ? events : [];
        const clean = (v: unknown) => v === null || v === undefined || v === "" ? "—" : sanitizeTerminal(String(v));
        this.drawTable(s, b, "Deploys", ["when", "project", "action", "result", "user", "version", "slot", "took", "address"],
            [16, 14, 8, 8, 12, 10, 5, 6, -1], [7], [8, 7, 6, 5],
            list.map(e => [fmtDate(e.at), clean(e.project), e.action, resultText(e.result, ink), clean(e.user), clean(e.version), clean(e.slot),
                e.durationMs === undefined ? "—" : fmtMs(e.durationMs), clean(e.ip)]),
            this.tables[0], (i) => {
                const e = list[i];
                if (!e) return [];
                return [
                    `${new Date(e.at).toLocaleString("sv-SE")} · ${clean(e.project)} · ${e.action} ${resultText(e.result, ink)} · by ${clean(e.user)}${e.ip ? " from " + clean(e.ip) : ""}`,
                    `version ${clean(e.version)} · slot ${clean(e.slot)}${e.live === undefined || e.live === null ? "" : ` · took the traffic: ${e.live ? "yes" : "no"}`}${e.durationMs === undefined ? "" : ` · ${fmtMs(e.durationMs)}`}`,
                    ...(e.sha256 ? [`archive sha256 ${clean(e.sha256)}${e.size ? ` · ${fmtBytes(e.size)}` : ""}`] : []),
                    ...(e.detail ? [clean(e.detail)] : []),
                ];
            }, typeof events === "string" ? events : "No deploys yet.");
    }

    private drawAlerts(s: Screen, b: IRect) {
        const ink = this.t.ink, rows = this.alerts?.rows ?? [];
        const when = (r: IAlertRow) => fmtDate(r.open ? r.alert.since : r.alert.at);
        this.drawTable(s, b, "Alerts", ["", "process", "severity", "state", "since / at", "what"], [1, 18, 8, 8, 16, -1], [], [3, 2],
            rows.map(r => [r.open ? (r.alert.severity === "critical" ? ink.red("⚠") : ink.yellow("⚠")) : ink.dim("·"), r.name,
                r.alert.severity === "critical" ? ink.red(r.alert.severity) : ink.yellow(r.alert.severity),
                r.open ? "open" : r.alert.state, when(r), sanitizeTerminal(r.alert.text)]),
            this.tables[1], (i) => {
                const r = rows[i];
                if (!r) return [];
                return [sanitizeTerminal(r.alert.text),
                    `${r.name} · ${r.alert.kind}${r.alert.subject ? " " + sanitizeTerminal(r.alert.subject) : ""} · measured ${r.alert.value} · threshold ${r.alert.threshold}`,
                    `since ${fmtDate(r.alert.since)} · ${r.open ? "still open" : `${r.alert.state} at ${fmtDate(r.alert.at)}`}`];
            }, this.alerts ? "No alerts from the running apps." : "Reading the alerts…");
    }

    private backupRows(): IBackupRow[] {
        const data = this.backups?.data;
        if (!Array.isArray(data)) return [];
        return data.flatMap((p): IBackupRow[] => p.backups.length ? p.backups.map(b => ({ p, b })) : [{ p, b: null }]);
    }

    private drawBackups(s: Screen, b: IRect) {
        const ink = this.t.ink, data = this.backups?.data, rows = this.backupRows();
        this.drawTable(s, b, "Backups", ["project", "backup", "version", "slot", "reason", "by", "size"], [14, 32, 10, 6, 11, 12, 8], [6], [4, 6, 3, 5],
            rows.map(({ p, b }) => b
                ? [p.project, b.name, sanitizeTerminal(b.appVersion ?? "—"), b.slot ?? "—", b.reason === "pre-restore" ? ink.yellow(b.reason) : b.reason, sanitizeTerminal(b.user), fmtSize(b.sizeKb)]
                : [p.project, ink.dim(p.enabled ? "no backups yet" : "backups off"), "", "", "", "", ""]),
            this.tables[2], (i) => {
                const r = rows[i];
                if (!r) return [];
                const where = r.p.bluegreen ? `blue-green, live: ${r.p.active ?? "—"}` : "one folder";
                return [
                    `${r.p.project} · ${where} · backup on deploy: ${r.p.enabled ? "on" : ink.yellow("off")} · the newest ${MAX_BACKUPS} are kept`,
                    r.b ? `${path.join(r.p.root, r.b.name)} · ${fmtDate(r.b.createdAt)}` : r.p.root,
                    ink.dim(r.b ? `restore from where you deploy (signed, logged): bmfk restore [config.json] ${r.b.name}` : ""),
                ];
            }, typeof data === "string" ? data : data ? "No projects." : "Reading the backups…");
    }

    private drawProjects(s: Screen, b: IRect) {
        const ink = this.t.ink, rows = Array.isArray(this.projects) ? this.projects : [];
        // What runs is known of systemd's processes only.
        const state = (p: IProjectRow): string => {
            if (p.problem) return ink.red("✗ not used");
            if (p.runner !== "systemd") return ink.dim("—");
            const units = this.units.filter(u => u.project === p.project);
            if (!units.length) return ink.dim("not deployed");
            const up = units.filter(u => this.reading.states.get(u.unit)?.activeState === "active" && !this.starting.has(u.unit)).length;
            if (!up && units.some(u => this.starting.has(u.unit))) return ink.yellow("starting");
            return up ? ink.green(units.length > 1 ? `online ${up}/${units.length}` : "online") : ink.red("stopped");
        };
        const clean = (v: string) => sanitizeTerminal(v) || "—";
        this.drawTable(s, b, "Projects", ["project", "state", "runner", "live", "deployers", "folder"], [20, 12, 8, 6, 18, -1], [], [3, 4, 2],
            rows.map(p => [clean(p.project), state(p), clean(p.runner), p.bluegreen ? p.active ?? "—" : "", clean(p.deployers.join(", ")), clean(p.destination)]),
            this.tables[3], (i) => {
                const p = rows[i];
                if (!p) return [];
                return [
                    ...(p.problem ? [ink.red(`✗ ${sanitizeTerminal(p.problem)}`)] : []),
                    `${clean(p.project)}${p.description && p.description !== p.project ? " · " + clean(p.description) : ""}${p.domain ? " · " + clean(p.domain) : ""}`,
                    `${p.bluegreen ? `blue-green, live: ${p.active ?? "—"}` : "one folder"} · ${clean(p.destination)}`,
                    `deployed by ${p.deployers.length ? clean(p.deployers.join(", ")) : ink.yellow("nobody: no deployers listed")}${p.reviewers.length ? ` · approved by ${clean(p.reviewers.join(", "))}` : ""}`,
                ];
            }, typeof this.projects === "string" ? this.projects : this.projects ? "No projects yet. F7: a new one." : "Reading the projects…");
    }

    // ---- a project in the form: a new one, or one that exists ----

    private openForm(file?: string) {
        const no = (text: string) => { this.message = this.t.ink.red(sanitizeTerminal(text)); };
        try {
            if (file === undefined) {
                const server = this.src.newProject();
                if (typeof server === "string") return no(server);
                this.form = new NewProject(server, this.changed);
            } else {
                const server = this.src.editProject(file);
                if (typeof server === "string") return no(server);
                this.form = new EditProject(server, this.changed);
            }
        } catch (e: any) { no(String(e?.message ?? e)); }
    }

    private formTitle() { return this.form instanceof EditProject ? `Project ${sanitizeTerminal(this.form.name)}` : "New project"; }

    private formKey(e: TInputEvent) {
        const p = this.form!, edit = p instanceof EditProject, title = this.formTitle();
        if (this.writing) return;
        const what = p.form.handle(e);
        if (what === "help") this.dialog = { title, lines: FORM_HELP, buttons: ["OK"], focus: 0, done: () => { this.dialog = null; } };
        else if (what === "cancel") {
            if (!p.form.changed) { this.form = null; return; }
            this.dialog = { title: "Leave the form", lines: [edit ? "Leave without saving the changes?" : "Leave without creating the project?", "What you typed is not kept."], buttons: ["Leave", "Stay"], focus: 1, danger: true,
                done: (b) => { this.dialog = null; if (b === 0) this.form = null; } };
        } else if (what === "submit") {
            try { if (!p.ready()) return; }
            catch (err: any) { p.form.message = String(err?.message ?? err); return; }
            const fit = (l: string) => wrap(sanitizeTerminal(l), Math.max(20, this.size.cols - 10)).map((x, i) => i ? "  " + x : x);
            const after = fit(edit ? "Who may deploy and review counts at once, the rest with the next deploy." : "Then deploy.json is shown, once: it has the project's token.");
            // The buttons stay on the screen, however much there is to say.
            const all = p.summary().flatMap(fit), room = Math.max(1, this.size.rows - 8 - after.length);
            const lines = all.length > room ? [...all.slice(0, room - 1), `… and ${all.length - room + 1} more lines: a larger terminal shows them`] : all;
            this.dialog = { title, lines: [...lines, "", ...after], buttons: [edit ? "Save" : "Create", "Back"], focus: 0,
                done: (b) => { this.dialog = null; if (b === 0) void this.write(p); } };
        }
    }

    private async write(p: NewProject | EditProject) {
        const ink = this.t.ink, why = (e: any) => sanitizeTerminal(String(e?.message ?? e)), name = p.form.str("name");
        this.writing = true;
        try {
            if (p instanceof EditProject) {
                await p.save();
                this.form = null;
                this.message = ink.green(`✓ ${name} is changed`) + " — deploy it for the rest to count";
            } else {
                const text = await p.create();
                this.form = null;
                try { await this.show(text); this.message = ink.green(`✓ ${name} is made`); }
                catch (e: any) { this.message = ink.red(`${name} is made, but its deploy.json couldn't be shown (${why(e)}): npx bmfk project-token makes a new token`); }
            }
        } catch (e: any) { p.form.message = why(e); }
        this.writing = false;
        await this.refresh(); this.changed();
    }

    // ---- input ----

    handle(e: TInputEvent): void {
        if (this.dialog) {
            if (e.type === "key") dialogKey(this.dialog, e); else if (e.type === "mouse") dialogMouse(this.dialog, e);
            return;
        }
        if (this.form) {
            // The bar of F keys is the console's; the rest is the form's, letters and digits too.
            const k = e.type === "mouse" && e.action === "down" && e.button === 0 ? this.at.keys.findIndex(r => inside(r, e.x, e.y)) : -1;
            return this.formKey(k >= 0 ? { type: "key", name: `f${k + 1}` } : e);
        }
        if (e.type === "paste") return;
        if (e.type === "mouse") return this.mouse(e);
        this.message = "";
        if (e.ctrl && e.name === "c" || e.name === "f10" || e.name === "q" && !e.alt) { this.quit = true; return; }
        if (e.name === "f1" || e.ch === "?") return this.help();
        if (e.name === "f9") return this.go((this.screen + 1) % SCREENS.length);
        if (e.alt && HOT.includes(e.name)) return this.go(HOT.indexOf(e.name));
        if (!e.alt && /^[1-5]$/.test(e.ch ?? "")) return this.go(Number(e.ch) - 1);
        if (this.screen === 0) return this.processKey(e);
        const st = this.tables[this.screen - 1];
        if (st.key(e, this.rowCount(), this.at.table?.h ?? 10)) return;
        if (e.name === "f5") { this.reload(); return; }
        if (this.screen === PROJECTS && e.name === "f7") return this.openForm();
        if (this.screen === PROJECTS && (e.name === "f4" || e.name === "enter")) {
            const p = Array.isArray(this.projects) ? this.projects[st.selected] : undefined;
            if (p) this.openForm(p.file);
            return;
        }
        if (this.screen === 3 && e.name === "f3") {
            const r = this.backupRows()[st.selected];
            if (r?.b) { this.sizesFor = r.p.project; this.message = this.t.ink.dim(`counting the sizes of ${r.p.project}…`); this.reload(); }
        }
    }

    private rowCount(): number {
        if (this.screen === 1) return Array.isArray(this.deploys?.events) ? this.deploys!.events.length : 0;
        if (this.screen === 2) return this.alerts?.rows.length ?? 0;
        if (this.screen === 3) return this.backupRows().length;
        if (this.screen === PROJECTS) return Array.isArray(this.projects) ? this.projects.length : 0;
        return this.units.length;
    }

    private go(screen: number) {
        if (screen === this.screen) return;
        this.screen = screen;
        this.refreshSoon();
    }

    private reload() {
        if (this.screen === 1) this.deploys = null;
        if (this.screen === 2) this.alerts = null;
        if (this.screen === 3) this.backups = null;
        this.refreshSoon();
    }

    private processKey(e: IKeyEvent) {
        if (e.name === "tab" && !this.logOnly && this.units.length) { this.focus = this.focus === "list" ? "log" : "list"; return; }
        const onLog = this.focus === "log" || this.logOnly;
        if (onLog ? this.log.key(e, this.at.log?.h ?? 10) : this.procs.key(e, this.units.length, this.at.list?.h ?? 10)) {
            if (!onLog) this.refreshSoon();
            return;
        }
        switch (e.name) {
            case "f2": return void this.chooseLevel();
            case "f3": case "l": this.logOnly = !this.logOnly; return;
            case "f4": case "e": this.errorsOnly = !this.errorsOnly; this.follow(); return;
            case "f5": case "r": return this.act("restart");
            case "f6": case "s": return this.act(this.reading.states.get(this.current()?.unit ?? "")?.activeState === "active" ? "stop" : "start");
        }
    }

    private mouse(e: IMouseEvent): void {
        const a = this.at;
        if (e.action === "down" && e.button === 0) {
            const m = a.menu.findIndex(r => inside(r, e.x, e.y));
            if (m >= 0) return this.go(m);
            const k = a.keys.findIndex(r => inside(r, e.x, e.y));
            if (k >= 0) return this.handle({ type: "key", name: `f${k + 1}` });
            if (a.list && inside(a.list, e.x, e.y)) {
                this.focus = "list";
                if (this.procs.click(e.y - a.list.y, this.units.length, a.list.h)) this.refreshSoon();
                return;
            }
            if (a.log && inside(a.log, e.x, e.y)) { this.focus = "log"; return; }
            if (a.table && inside(a.table, e.x, e.y)) this.tables[this.screen - 1]?.click(e.y - a.table.y, this.rowCount(), a.table.h);
            return;
        }
        if (e.action !== "wheel-up" && e.action !== "wheel-down") return;
        const down = e.action === "wheel-down";
        if (a.list && inside(a.list, e.x, e.y)) { this.procs.wheel(down, this.units.length, a.list.h); this.refreshSoon(); }
        else if (a.log && inside(a.log, e.x, e.y)) this.log.scroll(down ? -3 : 3, a.log.h);
        else if (a.table && inside(a.table, e.x, e.y)) this.tables[this.screen - 1]?.wheel(down, this.rowCount(), a.table.h);
    }

    private help() {
        this.dialog = { title: "Help", lines: HELP, buttons: ["OK"], focus: 0, done: () => { this.dialog = null; } };
    }

    private act(action: "start" | "stop" | "restart") {
        const u = this.current();
        if (!u) return;
        const ink = this.t.ink, name = this.label(u);
        const text = {
            restart: [`Restart ${name}?`, "It stops (requests in flight finish first) and starts again."],
            stop: [`Stop ${name}?`, "It won't start at boot either, until it is started again."],
            start: [`Start ${name}?`, "It starts at boot again too."],
        }[action];
        this.dialog = {
            title: action[0].toUpperCase() + action.slice(1), lines: text, buttons: ["Yes", "No"], focus: 1, danger: action !== "start",
            done: (b) => {
                this.dialog = null;
                if (b !== 0) { this.message = ink.dim("cancelled"); return; }
                void (async () => {
                    this.message = ink.dim(`${action} ${name}…`); this.changed();
                    try { await this.src.action(action, u); this.message = ink.green(`✓ ${action} ${name}`); }
                    catch (e: any) { this.message = ink.red(`✗ ${action} ${name}: ${sanitizeTerminal(String(e?.stderr || e?.message || e).trim().split("\n")[0])}`); }
                    await this.refresh(); this.changed();
                })();
            },
        };
    }

    private async chooseLevel() {
        const u = this.current();
        const ink = this.t.ink;
        if (!u) return;
        const name = this.label(u);
        if (!u.control) { this.message = ink.yellow(`${name}: no control channel (deployed before 1.2.0)`); return; }
        let now: string;
        try { now = (await this.src.ask<IControlPing>(u.control, "ping")).logLevel; }
        catch (e: any) { this.message = ink.red(`${name}: ${sanitizeTerminal(String(e?.message ?? e))}`); this.changed(); return; }
        const levels = [...LOG_LEVEL_NAMES] as string[];
        this.dialog = {
            title: "Log level", lines: [`${name}: now ${sanitizeTerminal(now)}`, "Until the next restart; then the app's options decide."],
            options: levels, option: Math.max(0, levels.indexOf(now)), buttons: ["Set", "Cancel"], focus: 0,
            done: (b, o) => {
                this.dialog = null;
                if (b !== 0 || o === undefined) return;
                void (async () => {
                    try {
                        const r = await this.src.ask<{ level: string, before?: string }>(u.control!, "loglevel", { level: levels[o] });
                        this.message = ink.green(`✓ ${name}: ${r.before} → ${r.level} (until the next restart)`);
                    } catch (e: any) { this.message = ink.red(`✗ ${name}: ${sanitizeTerminal(String(e?.message ?? e))}`); }
                    this.changed();
                })();
            },
        };
        this.changed();
    }
}

export async function Monit(d: IPsDeps): Promise<number> {
    if (!process.stdout.isTTY || !process.stdin.isTTY) { d.err("bmfk ps monit needs a terminal; for a script: bmfk ps list"); return 1; }
    const theme = process.env.NO_COLOR ? MONO : CLASSIC;
    let screen = new Screen(process.stdout.columns || 80, process.stdout.rows || 24);
    let timer: NodeJS.Timeout | null = null;
    let done!: () => void;
    const finished = new Promise<void>(res => { done = res; });
    const draw = () => {
        if (timer) { clearTimeout(timer); timer = null; }
        if (app.quit) return;
        app.draw(screen);
        term.write(screen.flush());
    };
    // Log lines come in bursts: one frame for a burst.
    const soon = () => { if (!timer) timer = setTimeout(draw, 30); };
    const app = new MonitApp(monitSource(d), theme, soon, async (text) => {
        // Out of the full screen: there text is selected and copied as in any shell, without frames in it.
        term.stop();
        try {
            process.stdout.write(`\n${text}\nCopy it, then press Enter to go back to the console. `);
            await new Promise<void>(res => {
                const input = process.stdin;
                const back = () => { input.off("data", back); input.off("end", back); input.pause(); res(); };
                input.on("data", back); input.on("end", back);
                input.resume();
            });
        } finally {
            term.start();
            screen.resize(term.cols, term.rows);
        }
    });
    const term = new Terminal(process.stdout, process.stdin, {
        event: (e) => {
            app.handle(e);
            if (app.quit) return done();
            draw();
        },
        resize: () => { screen = new Screen(term.cols, term.rows); draw(); },
    });
    term.start();
    try {
        await app.refresh();
        draw();
        const tick = setInterval(() => { void app.refresh().then(soon); }, 2000);
        await finished;
        clearInterval(tick);
    } finally {
        if (timer) clearTimeout(timer);
        app.close();
        term.stop();
    }
    return 0;
}
