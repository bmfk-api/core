import fs from "fs";
import os from "os";
import path from "path";
import { IUnitSettings, memoryBytes, settingsProblems } from "./ConfigRules";

export { memoryBytes, settingsProblems };
export type { IUnitSettings };

// systemd user units for deployed projects: one per project, or one per blue-green slot,
// named bmfk-<project>[-<slot>].service in ~/.config/systemd/user. Written by the deployer
// (SystemdRunner), read by `bmfk ps`. Everything bmfk needs to know about a process is in the
// unit itself, under X-Bmfk-* keys (systemd ignores keys that start with X-), so there is no
// second registry to drift from what systemd runs.
//
// Values are never escaped into the file: anything that would need escaping (spaces, quotes, "%",
// "$", control characters) is refused before a unit is written.

export const UNIT_PREFIX = "bmfk-";

export interface IUnitSpec {
    id: number;
    name: string;               // process name: <project> or <project>-<slot>
    project: string;
    slot: "blue" | "green" | null;
    port: string | null;
    workingDirectory: string;   // the deploy (slot) folder
    node: string;               // absolute path of node
    entry: string;              // absolute path of the entry script
    sourceMaps: boolean;        // add --enable-source-maps
    dataDir: string;            // the project's data folder (stays writable in the sandbox)
    dataRoot?: string | null;   // BMFK_DATA_DIR for the app, when its data is not in the default place
    control?: string | null;    // the app's control socket (BMFK_CONTROL_SOCKET), in dataDir
    settings: IUnitSettings;
    // With settings.isolate: existing folders that are empty for the process, and files in them that it may read.
    hide?: string[];
    readable?: string[];
    // The deployer's own unit: no sandbox and no NoNewPrivileges — it writes the projects' folders and
    // nginx files, and its switch hook may use sudo. Never set from a project config.
    deployer?: boolean;
}

export interface IUnitInfo {
    unit: string;               // bmfk-shop-blue.service
    file: string;
    id: number | null;
    name: string;
    project: string | null;
    slot: "blue" | "green" | null;
    port: string | null;
    control: string | null;
    workingDirectory?: string | null;
    entry?: string | null;      // the script ExecStart runs
}

const SAFE_PATH = /^\/[A-Za-z0-9._\/@+-]*$/;
const UNIT_NAME = /^[a-z0-9][a-z0-9._-]{0,120}$/;

export function unitName(name: string): string {
    return UNIT_PREFIX + name + ".service";
}

export function userUnitDir(): string {
    const base = process.env.XDG_CONFIG_HOME && path.isAbsolute(process.env.XDG_CONFIG_HOME)
        ? process.env.XDG_CONFIG_HOME
        : path.join(os.homedir(), ".config");
    return path.join(base, "systemd", "user");
}

const sandboxed = (spec: IUnitSpec) => spec.settings?.sandbox !== false && !spec.deployer;
const isolated = (spec: IUnitSpec) => sandboxed(spec) && spec.settings?.isolate === true;
const inside = (p: string, dir: string) => p === dir || p.startsWith(dir + "/");

// ProtectHome= covers these. /run/user holds the sockets of the user's systemd and D-Bus: a process that reaches them
// can have another one started outside of any sandbox.
const HOMES = ["/home", "/root", "/run/user"];

// An isolated process sees the system, its own code (writable) and its own data (writable), and nothing else of the
// deployer's user. systemd fills the hidden folders with empty ones and puts the process's own back into them.
function isolationLines(spec: IUnitSpec): string[] {
    const own = [spec.workingDirectory, spec.dataDir];
    const hide = [...new Set((spec.hide ?? []).map(d => path.resolve(d)))].filter(d => d !== "/" && !own.some(o => inside(d, o)));
    const hidden = hide.filter(d => ![...HOMES, ...hide].some(o => o !== d && inside(d, o)) && !HOMES.includes(d));
    const readable = [...new Set([spec.node, ...(spec.readable ?? [])])]
        .filter(f => [...HOMES, ...hidden].some(d => inside(f, d)) && !own.some(o => inside(f, o)));
    return [
        "ProtectHome=tmpfs",
        ...hidden.map(d => `TemporaryFileSystem=${d}:ro`),
        `BindPaths=${own.map(d => "-" + d).join(" ")}`,
        ...(readable.length ? [`BindReadOnlyPaths=${readable.map(f => "-" + f).join(" ")}`] : []),
    ];
}

function specProblems(spec: IUnitSpec): string[] {
    const out = settingsProblems(spec.settings);
    if (!UNIT_NAME.test(spec.name)) out.push(`process name "${spec.name}" can't be a unit name`);
    for (const [what, p] of [["deploy folder", spec.workingDirectory], ["node", spec.node], ["entry", spec.entry], ["data folder", spec.dataDir],
        ...(spec.control ? [["control socket", spec.control]] : []), ...(spec.dataRoot ? [["data root", spec.dataRoot]] : []),
        ...(isolated(spec) ? [...(spec.hide ?? []).map(d => ["hidden folder", d]), ...(spec.readable ?? []).map(f => ["readable file", f])] : [])] as const)
        if (!SAFE_PATH.test(p)) out.push(`${what} path "${p}" — the systemd runner needs absolute paths of letters, digits and . _ / @ + - only`);
    if (spec.port !== null && !/^[0-9]{1,5}$/.test(spec.port)) out.push(`port "${spec.port}" is not a number`);
    if (!Number.isInteger(spec.id) || spec.id < 1) out.push(`bad process id ${spec.id}`);
    return out;
}

// The unit file text, or the reasons it can't be written.
export function renderUnit(spec: IUnitSpec): { text?: string; problems?: string[] } {
    const problems = specProblems(spec);
    if (problems.length) return { problems };
    const s = spec.settings ?? {};
    const nodeArgs = (s.node_args ?? []).filter(a => a !== "");
    if (spec.sourceMaps && !nodeArgs.includes("--enable-source-maps")) nodeArgs.unshift("--enable-source-maps");
    const unit = unitName(spec.name);

    const lines = [
        ...(spec.deployer ? [
            "# The bmfk deployer — written by `bmfk deployer-init`. Run it again to change it.",
        ] : [
            "# Written by the bmfk deployer on every deploy — changes here are overwritten.",
            "# Settings: the \"systemd\" block of the project config.",
        ]),
        "[Unit]",
        `Description=bmfk ${spec.name}`,
        `X-Bmfk-Id=${spec.id}`,
        `X-Bmfk-Project=${spec.project}`,
        ...(spec.slot ? [`X-Bmfk-Slot=${spec.slot}`] : []),
        ...(spec.port ? [`X-Bmfk-Port=${spec.port}`] : []),
        ...(spec.deployer ? ["X-Bmfk-Role=deployer"] : []),
        ...(spec.control ? [`X-Bmfk-Control=${spec.control}`] : []),
        // Crash loop: more than 10 starts in 2 minutes → the unit stays failed (bmfk ps shows it).
        "StartLimitIntervalSec=120",
        "StartLimitBurst=10",
        "",
        "[Service]",
        "Type=simple",
        `WorkingDirectory=${spec.workingDirectory}`,
        `ExecStart=${[spec.node, ...nodeArgs, spec.entry].join(" ")}`,
        `Environment=BMFK_RUNNER=systemd`,
        `Environment=BMFK_UNIT=${unit}`,
        ...(spec.control ? [`Environment=BMFK_CONTROL_SOCKET=${spec.control}`] : []),
        ...(spec.dataRoot ? [`Environment=BMFK_DATA_DIR=${spec.dataRoot}`] : []),
        ...Object.entries(s.env ?? {}).map(([k, v]) => `Environment="${k}=${v}"`),
        // Always, like pm2's autorestart: the monitor's restart is the process exiting.
        "Restart=always",
        "RestartSec=2",
        "KillSignal=SIGTERM",
        `TimeoutStopSec=${s.stop_timeout ?? 15}`,
        `SyslogIdentifier=${UNIT_PREFIX}${spec.name}`,
        ...(s.memory_high ? [`MemoryHigh=${s.memory_high}`] : []),
        ...(s.memory_max ? [`MemoryMax=${s.memory_max}`] : []),
        // Disk read/write per process for `bmfk ps show` (shown when the io controller is delegated).
        "IOAccounting=yes",
        ...(spec.deployer ? [] : ["NoNewPrivileges=yes"]),
        ...(sandboxed(spec) ? [
            // A user's systemd may mount nothing without a user namespace. From 254 on it makes one by itself; before, it
            // silently starts the process without the sandbox, or not at all (226/NAMESPACE) when folders are hidden.
            // Written out, it also fails the start where the kernel has no user namespaces, on every version.
            "PrivateUsers=yes",
            "PrivateTmp=yes",
            "ProtectSystem=strict",
            // "-": a missing folder doesn't stop the start.
            ...(isolated(spec) ? isolationLines(spec) : ["ProtectHome=read-only", `ReadWritePaths=-${spec.workingDirectory} -${spec.dataDir}`]),
            "RestrictSUIDSGID=yes",
            "LockPersonality=yes",
        ] : []),
        "",
        "[Install]",
        "WantedBy=default.target",
        "",
    ];
    return { text: lines.join("\n") };
}

// The X-Bmfk-* keys and the unit name of a unit file's text.
export function parseUnit(file: string, text: string): IUnitInfo {
    const get = (key: string) => {
        const m = text.match(new RegExp("^" + key + "=(.*)$", "m"));
        return m ? m[1].trim() : null;
    };
    const unit = path.basename(file);
    const id = Number(get("X-Bmfk-Id"));
    const slot = get("X-Bmfk-Slot");
    return {
        unit,
        file,
        id: Number.isInteger(id) && id > 0 ? id : null,
        name: unit.slice(UNIT_PREFIX.length, -".service".length),
        project: get("X-Bmfk-Project"),
        slot: slot === "blue" || slot === "green" ? slot : null,
        port: get("X-Bmfk-Port"),
        control: get("X-Bmfk-Control"),
        workingDirectory: get("WorkingDirectory"),
        entry: (get("ExecStart") ?? "").split(/\s+/).filter(Boolean).pop() ?? null,
    };
}

// Every bmfk unit in the folder, by id (units without an id last, by name).
export function listUnits(dir: string = userUnitDir()): IUnitInfo[] {
    let files: string[];
    try { files = fs.readdirSync(dir); } catch { return []; }
    const out: IUnitInfo[] = [];
    for (const f of files) {
        if (!f.startsWith(UNIT_PREFIX) || !f.endsWith(".service")) continue;
        const file = path.join(dir, f);
        try { out.push(parseUnit(file, fs.readFileSync(file, "utf-8"))); } catch { }
    }
    return out.sort((a, b) => (a.id ?? Infinity) - (b.id ?? Infinity) || a.name.localeCompare(b.name));
}

// The id of a process: the one its unit already has, else the next free one. Ids never change
// once given, so `bmfk ps log 3` means the same process tomorrow.
export function allocateId(name: string, units: IUnitInfo[]): number {
    const own = units.find(u => u.name === name);
    if (own?.id) return own.id;
    return units.reduce((m, u) => Math.max(m, u.id ?? 0), 0) + 1;
}
