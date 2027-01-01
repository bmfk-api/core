import fs from "fs";
import net from "net";
import os from "os";
import path from "path";
import crypto from "crypto";
import { execFileSync } from "child_process";
import { stdin as input } from "process";
import { AppData, LEGACY_ROOT, homeRoot } from "../helper/AppDataPath";
import { IpAllowList } from "../helper/IpAllowList";
import { PasswordHash } from "../helper/PasswordHash";
import { MonitorAuth } from "../monitor/MonitorAuth";
import { projectNameProblem } from "./ConfigService";
import { ISetupUser } from "./ConfigRules";
import { IBounds, boundsProblems } from "./DeployBounds";
import { askHidden, askEnrollMinutes, askPasswordHash } from "./HashPassword";
import { enrollUntil } from "../helper/EnrollWindow";
import { palette } from "./cliCommon";
import { ask, askValid, yes, list } from "./cliPrompt";
import { allocateId, listUnits, renderUnit, unitName, userUnitDir } from "./SystemdUnit";
import { realSystemctl, sessionHint } from "./SystemdRunner";
import { controlSocketPath } from "../control/Control";
import { Ps } from "./Ps";
import { IPrepared, ServerPrep } from "./ServerPrep";
import { describeOwner, portOwner, stopCommands } from "./PortOwner";
import { DEPLOYER_CONFIG, IDeployerConfig, deployerConfigProblem } from "./deployerMain";
import { userManagerEnv } from "./SystemdRunner";
import { NginxHelper } from "./NginxHelper";
import { DEPLOYER_LOCATIONS_TEMPLATE, DEPLOYER_SITE_TEMPLATE, fillTemplate } from "./NginxTemplates";

// `bmfk deployer-init` — turns an empty folder on the server into a running deployer:
//   bin/Main.js        the service (public API of @bmfk/api only)
//   ~/.config/systemd/user/bmfk-<name>.service   how systemd runs it (Linux, the default), or
//   ecosystem.config.cjs                          how pm2 runs it
//   package.json           name, main, start script
//   <setup>/setup.json     who may deploy (mode 600), in the deployer's data folder
//   <projects>/            where project configs go (bmfk project-config writes them)
// Run it in the folder where `npm i @bmfk/api` was done. It never overwrites without asking.

export interface IDeployerInitAnswers {
    name: string;                 // process name and package.json name; also its data folder
    runner?: "systemd" | "pm2";   // default pm2 (as before 1.2.0)
    port: number;
    baseEndPoint: string;         // "/api/" → deploys go to <domain>/api/pckg/add
    maxArchiveMb: number;
    projectsPath: string;
    setupPath: string;
    users: ISetupUser[];          // password: a hash
    allowedIps: string[];
    hubAllowedIps?: string[];
    bounds?: IBounds;             // deploy_roots, nginx_dirs, secrets_roots, switch_commands
    publicUrl?: string;           // "https://deploy.example.com": the review links and the printed addresses
    telegram?: { bot: string, chat: string };
}

/** The groups that give full sudo, among the user's groups (`id -Gn`). */
export function adminGroups(groups: string): string[] {
    return groups.split(/\s+/).filter(g => ["sudo", "wheel", "admin", "root"].includes(g));
}

/** "https://host[:port]" without a path, or null when empty. */
export function publicUrlProblem(url: string): string | null {
    if (!url) return null;
    return /^https:\/\/[A-Za-z0-9.-]+(:\d+)?\/?$/.test(url) ? null : "https://<domain>, without a path";
}

export const DEFAULT_PORT = 9915;

const ownerOf = (p: string): string => {
    try {
        const uid = fs.statSync(p).uid;
        return execFileSync("getent", ["passwd", String(uid)], { encoding: "utf-8", stdio: ["ignore", "pipe", "ignore"] }).split(":")[0] || String(uid);
    } catch { return "another user"; }
};

/** Why this user can't write `target` (a file, or a folder still to be made), or null. */
export function writableProblem(target: string): string | null {
    let p = path.resolve(target);
    while (!fs.existsSync(p) && path.dirname(p) !== p) p = path.dirname(p);
    try { fs.accessSync(p, fs.constants.W_OK); return null; } catch { }
    return `${p} belongs to ${ownerOf(p)}`;
}

/** Ed25519 public key, base64 SPKI — what `bmfk deploy-key` prints. Null when it is one. */
export function publicKeyProblem(key: string): string | null {
    try {
        const k = crypto.createPublicKey({ key: Buffer.from(key, "base64"), format: "der", type: "spki" });
        return k.asymmetricKeyType === "ed25519" ? null : `an ${k.asymmetricKeyType} key — deploy keys are Ed25519`;
    } catch {
        return "not an Ed25519 public key — on the machine that deploys run npx bmfk deploy-key deploy.json and paste what it prints (MCowBQYDK2VwAyEA…)";
    }
}

export function normalizeBase(base: string): string {
    let b = base.trim() || "/";
    if (!b.startsWith("/")) b = "/" + b;
    if (!b.endsWith("/")) b += "/";
    return b;
}

/** The files to write: path relative to the folder (or absolute) → content and mode. */
export function deployerInitFiles(a: IDeployerInitAnswers, packageJson: string | null): Record<string, { content: string, mode?: number }> {
    const main = `"use strict";
// The deployer — written by \`bmfk deployer-init\`. It runs under ${a.runner === "systemd" ? `systemd (${unitName(a.name)}, bmfk ps)` : "pm2 (ecosystem.config.cjs)"} as the user
// that owns the deployed projects. Who may deploy: ${path.join(a.setupPath, "setup.json")}
// (npx bmfk setup-config ${a.setupPath}); project configs: ${a.projectsPath} (npx bmfk project-config).
const { APIService, Initializer, LogService, getDefaultOptions, getDefaultLogOptions, logLine } = require("@bmfk/api");

const logOptions = getDefaultLogOptions();
logOptions.output = item => console.log(logLine(item));   // with the level for journald under systemd

Initializer([
    new LogService(logOptions),
    new APIService(getDefaultOptions({
        port: ${a.port},
        host: "127.0.0.1",                            // nginx on this machine proxies to it
        baseEndPoint: ${JSON.stringify(a.baseEndPoint)},
        projectName: ${JSON.stringify(a.name)},
        fileLimit: ${a.maxArchiveMb} * 1024 * 1024,   // the largest deploy archive accepted
        deployer: {
            projects_path: ${JSON.stringify(a.projectsPath)},
            setup_path: ${JSON.stringify(a.setupPath)},
        },
    })),
]);
`;
    const ecosystem = `// pm2 process of the deployer — written by \`bmfk deployer-init\`.
//   pm2 start ecosystem.config.cjs && pm2 save
module.exports = {
    apps: [{
        name: ${JSON.stringify(a.name)},
        script: "bin/Main.js",
        cwd: __dirname,
        autorestart: true,
        env: { NODE_ENV: "production" },
    }],
};
`;
    let pkg: any = {};
    let indent: string | number = 2;
    if (packageJson) {
        pkg = JSON.parse(packageJson);
        indent = packageJson.match(/^[ \t]+(?=")/m)?.[0] ?? 2;
    }
    pkg.name = a.name;
    pkg.private = true;
    pkg.main = "bin/Main.js";
    pkg.scripts = { ...(pkg.scripts ?? {}), start: "node bin/Main.js" };
    delete pkg.scripts.test;   // npm init's placeholder

    // watchdog: readiness, crash and health alerts of the projects.
    const users = a.users.map(u => ({ login: u.login, ...(u.public_key ? { public_key: u.public_key } : {}), ...(u.password ? { password: u.password } : {}),
        ...(u.email ? { email: u.email } : {}), can_deploy: !!u.can_deploy, can_review: !!u.can_review, hub_access: !!u.hub_access,
        ...(u.can_admin ? { can_admin: true } : {}), ...(u.can_approve ? { can_approve: true } : {}), ...(u.enroll_until ? { enroll_until: u.enroll_until } : {}) }));
    const setup: any = { ...(users.length ? { users } : {}), watchdog: true };
    for (const k of ["deploy_roots", "nginx_dirs", "secrets_roots", "switch_commands"] as const)
        if (a.bounds?.[k]?.length) setup[k] = a.bounds[k];
    if (a.allowedIps.length) setup.allowed_ips = a.allowedIps;
    if (a.hubAllowedIps?.length) setup.hub_allowed_ips = a.hubAllowedIps;
    if (a.publicUrl) setup.review_url = `${a.publicUrl}${a.baseEndPoint}review/html`;
    if (a.telegram) setup.telegram = a.telegram;

    return {
        "bin/Main.js": { content: main },
        ...(a.runner === "systemd" ? {} : { "ecosystem.config.cjs": { content: ecosystem } }),
        "package.json": { content: JSON.stringify(pkg, null, indent) + "\n" },
        [path.join(a.setupPath, "setup.json")]: { content: JSON.stringify(setup, null, 4) + "\n", mode: 0o600 },
    };
}

/** The deployer's own systemd user unit: no sandbox (see SystemdUnit), restarts always, starts at boot. */
export function deployerUnit(a: IDeployerInitAnswers, dir: string, node = process.execPath, unitDir = userUnitDir(), global?: { entry: string, config: string }): { file: string, text?: string, problems?: string[] } {
    const r = renderUnit({
        id: allocateId(a.name, listUnits(unitDir)), name: a.name, project: a.name, slot: null, port: String(a.port),
        workingDirectory: global ? AppData.projectDir(a.name) : path.resolve(dir), node, entry: global ? global.entry : path.resolve(dir, "bin", "Main.js"), sourceMaps: false,
        dataDir: AppData.projectDir(a.name), control: controlSocketPath(a.name, null),
        settings: { env: { NODE_ENV: "production", ...(global ? { BMFK_DEPLOYER_CONFIG: global.config } : {}) } }, deployer: true,
    });
    return { file: path.join(unitDir, unitName(a.name)), ...r };
}

/** A deployer from the global install: its settings and setup.json in the data folder, no code folder of its own. */
export function deployerGlobalFiles(a: IDeployerInitAnswers, entry: string): Record<string, { content: string, mode?: number }> {
    const dataDir = AppData.projectDir(a.name);
    const config: IDeployerConfig = { name: a.name, port: a.port, baseEndPoint: a.baseEndPoint, maxArchiveMb: a.maxArchiveMb, projects_path: a.projectsPath, setup_path: a.setupPath };
    const setupFile = path.join(a.setupPath, "setup.json");
    const files: Record<string, { content: string, mode?: number }> = {
        [path.join(dataDir, DEPLOYER_CONFIG)]: { content: JSON.stringify(config, null, 4) + "\n", mode: 0o600 },
        [setupFile]: deployerInitFiles(a, null)[setupFile],
    };
    if (a.runner !== "systemd") files[path.join(dataDir, "ecosystem.config.cjs")] = { content: `// pm2 process of the deployer — written by \`bmfk deployer-init\`.
//   pm2 start ecosystem.config.cjs && pm2 save
module.exports = {
    apps: [{
        name: ${JSON.stringify(a.name)},
        script: ${JSON.stringify(entry)},
        cwd: __dirname,
        autorestart: true,
        env: { NODE_ENV: "production", BMFK_DEPLOYER_CONFIG: ${JSON.stringify(path.join(dataDir, DEPLOYER_CONFIG))} },
    }],
};
` };
    return files;
}

export interface IDeployerFolders { projectsPath: string, setupPath: string, baseEndPoint: string }

/**
 * The folders of a deployer made by deployer-init: read from <dir>/bin/Main.js, else the default
 * <data folder>/bmfk-deployer when it exists. Null when neither is found.
 */
export function findDeployer(dir: string): IDeployerFolders | null {
    let main = "";
    try { main = fs.readFileSync(path.join(dir, "bin", "Main.js"), "utf-8"); } catch { }
    const str = (key: string): string | null => {
        const m = main.match(new RegExp(`\\b${key}:\\s*("(?:[^"\\\\]|\\\\.)*")`));
        try { return m ? String(JSON.parse(m[1])) : null; } catch { return null; }
    };
    const projectsPath = str("projects_path"), setupPath = str("setup_path");
    if (projectsPath && setupPath) return { projectsPath, setupPath, baseEndPoint: str("baseEndPoint") ?? "/api/" };
    // A deployer from the global install: deployer.json in its data folder, the default one first.
    let names: string[] = [];
    try { names = fs.readdirSync(AppData.root()); } catch { }
    for (const n of ["bmfk-deployer", ...names.filter(n => n !== "bmfk-deployer")]) {
        let c: any = null;
        try { c = JSON.parse(fs.readFileSync(path.join(AppData.root(), n, DEPLOYER_CONFIG), "utf-8")); } catch { continue; }
        if (!deployerConfigProblem(c)) return { projectsPath: c.projects_path, setupPath: c.setup_path, baseEndPoint: c.baseEndPoint };
    }
    const def = AppData.projectDir("bmfk-deployer");
    if (fs.existsSync(path.join(def, "projects")))
        return { projectsPath: path.join(def, "projects"), setupPath: path.join(def, "setup"), baseEndPoint: "/api/" };
    return null;
}

const siteValues = (a: IDeployerInitAnswers) => ({ PORT: a.port, BASE: a.baseEndPoint, MAX_MB: a.maxArchiveMb });

export const nginxSnippet = (a: IDeployerInitAnswers): string => fillTemplate(DEPLOYER_LOCATIONS_TEMPLATE, siteValues(a));

/** The deployer's own nginx site, for the nginx folder; certbot --nginx adds TLS to it. */
export const deployerSite = (a: IDeployerInitAnswers, domain: string): string =>
    fillTemplate(DEPLOYER_SITE_TEMPLATE, { ...siteValues(a), DOMAIN: domain });

export const portFree = (port: number) => new Promise<boolean>(resolve => {
    const s = net.createServer().once("error", () => resolve(false)).once("listening", () => s.close(() => resolve(true)));
    s.listen(port, "127.0.0.1");
});

function pm2Version(): string | null {
    try { return execFileSync("pm2", ["-v"], { encoding: "utf-8", stdio: ["ignore", "pipe", "ignore"] }).trim(); } catch { return null; }
}

export async function DeployerInit(args: string[]): Promise<void> {
    const { red, green, yellow, dim, bold } = palette();
    if (!input.isTTY) {
        console.error(red("✗ deployer-init is interactive — run it in a terminal on the server."));
        process.exit(1);
    }
    const dir = path.resolve(args[0] ?? ".");
    // A folder of its own (bin/Main.js) only when asked for or already there; else like pm2: the installed package runs it.
    const folderMode = !!args[0] || fs.existsSync(path.join(dir, "bin", "Main.js"));
    const entry = fs.realpathSync(path.join(__dirname, "deployerMain.js"));
    console.log(bold(`\nbmfk deployer-init — ${folderMode ? dir : `${os.userInfo().username}'s deployer, run from ${path.resolve(__dirname, "../../..")}`}\n`));

    // ---- the machine ----
    if (process.getuid?.() === 0) return ServerPrep(args);
    let prep: IPrepared | null = null;
    try { prep = JSON.parse(process.env.BMFK_INIT_PREP ?? "null"); } catch { }
    const user = os.userInfo().username;
    if (!folderMode && /[\\/]_npx[\\/]/.test(entry)) {
        console.error(red("✗ run from npx's cache, which npm may clear: the deployer would lose its code."));
        console.error(dim(`  Install it like pm2, as ${user}:  npm i -g @bmfk/api && bmfk deployer-init`));
        console.error(dim("  (no write access to npm's global folder? npm config set prefix ~/.npm-global and add ~/.npm-global/bin to PATH)"));
        process.exit(1);
    }
    let groups = "";
    try { groups = execFileSync("id", ["-Gn"], { encoding: "utf-8", stdio: ["ignore", "pipe", "ignore"] }); } catch { }
    const admin = adminGroups(groups);
    if (admin.length) {
        console.log(yellow(`  ! ${user} is in ${admin.join(", ")}: a broken app would get full sudo. Safer, a user of its own without sudo —`));
        console.log(dim(`      sudo bmfk deployer-init  makes one (and its folders, SSH key, nginx helper), then continues as it`));
        if (!(await yes(`  continue as ${user}?`, false))) return;
    }
    if (folderMode && !fs.existsSync(path.join(dir, "node_modules", "@bmfk", "api"))) {
        console.error(red(`✗ @bmfk/api is not installed in ${dir}. Either npm i @bmfk/api there, or set up the deployer like pm2: npm i -g @bmfk/api && bmfk deployer-init`));
        process.exit(1);
    }
    // Said now, not after every question: the files this run would write.
    const blocked = folderMode ? [...new Set(["bin/Main.js", "package.json", "ecosystem.config.cjs"].map(f => writableProblem(path.join(dir, f))).filter(Boolean))] : [];
    if (blocked.length) {
        const owner = ownerOf(dir);
        console.error(red(`✗ ${user} can't write the deployer's files here: ${blocked.join("; ")}.`));
        console.error(dim(`  This deployer is ${owner}'s. Run it as ${owner}:  sudo machinectl shell ${owner}@ /bin/bash  →  cd ${dir} && npx bmfk deployer-init`));
        console.error(dim(`  or set up one for ${user}, like pm2:  npm i -g @bmfk/api && bmfk deployer-init  (in another folder)`));
        process.exit(1);
    }
    const nodeMajor = Number(process.versions.node.split(".")[0]);
    console.log(`  ${nodeMajor >= 24 ? green("✓") : red("✗")} Node.js ${process.versions.node}${nodeMajor >= 24 ? "" : " — @bmfk/api needs 24 or later"}`);
    const pm2 = pm2Version();
    let systemd = false;
    if (process.platform === "linux") {
        try { await realSystemctl(["--version"]); await realSystemctl(["is-system-running"]).catch((e: any) => { if (!String(e?.stdout ?? "").trim()) throw e; }); systemd = true; } catch { }
        console.log(`  ${systemd ? green("✓") : yellow("!")} systemd user manager ${systemd ? "reachable" : `not reachable — ${sessionHint(user)}; or use pm2`}`);
    }
    console.log(`  ${pm2 ? green("✓") : dim("–")} pm2 ${pm2 ?? (systemd ? "not installed (not needed with systemd)" : "not found — install it: npm i -g pm2")}`);
    const root = AppData.root();
    try { fs.mkdirSync(root, { recursive: true, mode: 0o700 }); } catch { }
    let rootOk = true;
    try { fs.accessSync(root, fs.constants.W_OK); } catch { rootOk = false; }
    console.log(`  ${rootOk ? green("✓") : yellow("!")} data folder ${root} ${rootOk ? "writable" : "can't be created or written — set BMFK_DATA_DIR to a folder this user owns"}`);
    if (root === LEGACY_ROOT && !process.env.BMFK_DATA_DIR) {
        const home = homeRoot();
        console.log(yellow(home
            ? `  ! ${LEGACY_ROOT} holds the data of projects from 1.0/1.1. For ${home}: quit, run npx bmfk data move, then deployer-init again`
            : `  ! ${user} has no home folder — ${LEGACY_ROOT} is used; a user with a home keeps its data in ~/.bmfk`));
        if (!(await yes("  continue with " + LEGACY_ROOT + "?", false))) return;
    }
    if (!rootOk && !(await yes("  continue anyway (folders are asked next)?", false))) return;

    // ---- the service ----
    console.log(bold("\nThe service"));
    let runner: "systemd" | "pm2" = "pm2";
    if (systemd)
        runner = (await askValid("  run it with systemd (starts at boot, bmfk ps) or pm2", "systemd", v => v === "systemd" || v === "pm2" ? null : "systemd or pm2")) as "systemd" | "pm2";
    else if (!pm2) {
        console.error(red("✗ neither systemd (user manager) nor pm2 is available to run the deployer."));
        console.error(dim(`  For systemd: ${sessionHint(user)}; then run npx bmfk deployer-init again.`));
        process.exit(1);
    } else if (process.platform === "linux") {
        console.log(yellow(`  ! systemd's user manager isn't reachable for ${user}, so the deployer would run under pm2.`));
        console.log(dim(`    For systemd (recommended): ${sessionHint(user)}; then run npx bmfk deployer-init again.`));
        if (!(await yes("  continue with pm2?", false))) return;
    }
    const name = await askValid("  name (process, data folder)", "bmfk-deployer", v => projectNameProblem(v));
    let port = 0;
    for (;;) {
        port = Number(await askValid("  port (local; nginx proxies to it)", String(DEFAULT_PORT), v => /^\d+$/.test(v) && +v > 0 && +v < 65536 ? null : "a port number"));
        if (await portFree(port)) break;
        const owner = portOwner(port);
        if (!owner) {
            console.log(red(`  ✗ port ${port} is in use`) + dim(` — by another user's process? sudo ss -ltnp | grep :${port}; sudo npx @bmfk/api deployer-init offers to stop it`));
            continue;
        }
        console.log(red(`  ✗ port ${port} is in use — ${describeOwner(owner)}`));
        const cmds = stopCommands(owner, false);
        console.log(dim(cmds.map(c => "      $ " + c.join(" ")).join("\n")));
        if (!(await yes("  an old deployer? stop it for good with these commands (its data stays)?", false))) continue;
        for (const c of cmds) {
            try { execFileSync(c[0], c.slice(1), { stdio: "inherit", env: userManagerEnv(), timeout: 60_000 }); }
            catch { console.log(yellow(`  ! failed: ${c.join(" ")}`)); }
        }
        await new Promise(r => setTimeout(r, 1000));
        if (await portFree(port)) { console.log(green(`  ✓ port ${port} is free`)); break; }
        console.log(red(`  ✗ port ${port} is still in use`));
    }
    const baseEndPoint = normalizeBase(await ask("  base path (deploys go to <domain><base>pckg/add)", "/api/"));
    const maxArchiveMb = Number(await askValid("  largest deploy archive, MB", "100", v => /^\d+$/.test(v) && +v > 0 ? null : "a number"));
    const dataDir = path.join(root, name);
    const projectsPath = path.resolve(await askValid("  project configs folder", path.join(dataDir, "projects"), v => writableProblem(v)));
    const setupPath = path.resolve(await askValid("  setup.json folder", path.join(dataDir, "setup"), v => writableProblem(path.join(v, "setup.json"))));

    // ---- where projects may go ----
    console.log(bold("\nWhere projects may go") + dim("  (setup.json; a project outside these is refused; change later: npx bmfk setup-config → b)"));
    const roots = (q: string, def: string, key: keyof IBounds, sep = /,/) =>
        askValid(q, def, v => {
            const items = v.split(sep).map(s => s.trim()).filter(Boolean);
            if (key === "deploy_roots" && !items.length) return "required — the deployer doesn't start without them";
            return boundsProblems({ [key]: items } as IBounds)[0] ?? null;
        })
            .then(v => v.split(sep).map(s => s.trim()).filter(Boolean));
    const bounds: IBounds = {
        deploy_roots: await roots("  deploy roots — project folders go inside these (comma-separated)", prep?.deploy_roots.join(", ") || "/var/node, /var/www", "deploy_roots"),
        nginx_dirs: await roots("  nginx folders for the projects' configs (empty = none)", prep?.nginx_dirs.join(", ") ?? "", "nginx_dirs"),
        secrets_roots: await roots("  folders for secrets files outside the data folder (empty = none)", "", "secrets_roots"),
        switch_commands: await roots("  commands allowed after a blue-green switch, ';'-separated (empty = none)", prep?.switch_commands.join("; ") ?? "", "switch_commands", /;/),
    };
    for (const r of [...bounds.deploy_roots!, ...bounds.secrets_roots!]) {
        let writable = true;
        try { fs.accessSync(r, fs.constants.W_OK); } catch { writable = false; }
        if (!writable) console.log(yellow(`  ! ${r} doesn't exist or isn't writable by ${user}: sudo mkdir -p ${r} && sudo chown ${user} ${r}`));
    }
    // nginx reads its configs as root: the folder is root's, and the deployer changes it through root's helper script.
    for (const d of bounds.nginx_dirs!) {
        if (NginxHelper.writable(d)) console.log(yellow(`  ! ${d}: ${user} can write there, and nginx reads it as root — whoever gets ${user} gets root. Fix it: sudo npx @bmfk/api nginx-init`));
        else if (!NginxHelper.rootHelper()) console.log(yellow(`  ! ${d}: the deployer can't change it without root's helper script: sudo npx @bmfk/api nginx-init`));
    }

    // ---- who may deploy ----
    console.log(bold("\nUsers") + dim("  (one per person; what each may do: deploy, review deploys, open the hub — add more any time: npx bmfk setup-config)"));
    console.log(dim("  Deploying needs the person's public key. The key is made where the deploys come from (CI, a laptop), never here:"));
    console.log(dim("    in the project folder there:  npx bmfk deploy-key deploy.json"));
    console.log(dim("      (no @bmfk/api there: npx -y -p @bmfk/api bmfk deploy-key deploy.json)"));
    console.log(dim("      the private key goes into deploy.json (keep it out of git); the public one (MCowBQYDK2VwAyEA…) is printed"));
    console.log(dim("  The review page and the hub need a password; 2FA is set up at the first sign-in."));
    const users: ISetupUser[] = [];
    while (await yes(users.length ? "  add another user?" : "  add a user now (e.g. yourself, for the hub)?", !users.length)) {
        const login = await askValid("  login", "", v => !/^[A-Za-z0-9._@-]{1,64}$/.test(v) ? "letters, digits, '.', '_', '-', '@' only" : users.some(u => u.login === v) ? "already added" : null);
        const u: ISetupUser = { login };
        u.can_deploy = await yes("  may deploy (you need their public key now)?", false);
        if (u.can_deploy) u.public_key = await askValid("  public key", "", v => publicKeyProblem(v));
        u.can_review = await yes("  may review deploys?", false);
        if (u.can_review) u.email = await askValid("  email (gets the review links)", "", v => /^[^\s@]+@[^\s@]+$/.test(v) ? null : "an email address");
        u.hub_access = await yes("  may open the hub (every project, its monitor as admin)?", true);
        if (u.hub_access) u.can_admin = await yes("  may propose new projects and users in the hub (can_admin)?", !users.length) || undefined;
        u.can_approve = await yes("  may approve those proposals on this server (can_approve: npx bmfk approve, with 2FA)?", !users.length) || undefined;
        if (!u.can_deploy && !u.can_review && !u.hub_access && !u.can_approve) { console.log(yellow("  nothing to do for them — not added")); continue; }
        if (u.can_review || u.hub_access || u.can_approve) u.password = await askPasswordHash(login, u.can_review ? "the review page and the hub" : "the hub");
        if (u.hub_access) u.enroll_until = enrollUntil(await askEnrollMinutes(login));
        users.push(u);
        console.log(green(`  ✓ ${login}`));
    }
    if (!users.some(u => u.can_deploy))
        console.log(yellow("  ! nobody can deploy yet") + dim(` — later: npx bmfk setup-config ${setupPath} (k: login + public key)`));
    const allowedIps = list(await askValid("  addresses allowed to deploy (IPs / subnets, comma-separated; empty = any)", "",
        v => !v.trim() ? null : IpAllowList.build(list(v)).error ?? null));

    let hubAllowedIps: string[] = [];
    if (users.some(u => u.hub_access)) {
        hubAllowedIps = list(await askValid(`  addresses allowed to open the hub (${baseEndPoint}hub/html: office, VPN; empty = as allowed to deploy)`, "",
            v => !v.trim() ? null : IpAllowList.build(list(v)).error ?? null));
        if (!hubAllowedIps.length && !allowedIps.length)
            console.log(yellow("  ! the hub answers any address — limit it later: npx bmfk setup-config → h"));
    }
    const publicUrl = (await askValid("\nPublic address of this deployer (https://<domain>; review links, empty = later)", prep?.publicUrl ?? "", v => publicUrlProblem(v))).replace(/\/$/, "");

    // ---- telegram ----
    let telegram: { bot: string, chat: string } | undefined;
    if (await yes("\nPost deploy events to a Telegram chat?", false)) {
        const bot = (await askHidden("  bot token (hidden): ")).trim();
        const chat = await askValid("  chat id (a group starts with -100)", "", v => /^-?\d+$/.test(v) ? null : "a number");
        if (bot) telegram = { bot, chat };
    }

    const answers: IDeployerInitAnswers = { name, runner, port, baseEndPoint, maxArchiveMb, projectsPath, setupPath, users, allowedIps, hubAllowedIps, bounds, publicUrl, telegram };
    const pkgFile = path.join(dir, "package.json");
    const files = folderMode ? deployerInitFiles(answers, fs.existsSync(pkgFile) ? fs.readFileSync(pkgFile, "utf-8") : null) : deployerGlobalFiles(answers, entry);

    // ---- write ----
    console.log(bold("\nFiles"));
    for (const [rel, f] of Object.entries(files)) {
        const target = path.resolve(dir, rel);
        try {
            if (fs.existsSync(target) && rel !== "package.json") {
                if (fs.readFileSync(target, "utf-8") === f.content) { console.log(dim(`  = ${target} (unchanged)`)); continue; }
                if (!(await yes(`  ${target} exists — replace it?`, false))) { console.log(yellow(`  ! kept ${target}`)); continue; }
            }
            fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
            fs.writeFileSync(target, f.content, { encoding: "utf-8", mode: f.mode ?? 0o644 });
            if (f.mode) fs.chmodSync(target, f.mode);
            console.log(green(`  ✓ ${target}`));
        } catch (e: any) {
            console.error(red(`  ✗ ${target}: ${e?.code === "EACCES" || e?.code === "EPERM" ? (writableProblem(target) ?? "no permission") : e?.message ?? e}`));
            console.error(dim(`    nothing after it was written; run deployer-init as the owner, or: sudo npx @bmfk/api deployer-init`));
            process.exit(1);
        }
    }
    fs.mkdirSync(projectsPath, { recursive: true, mode: 0o700 });
    console.log(green(`  ✓ ${projectsPath}/`));

    let started = false;
    if (runner === "systemd") {
        const unit = deployerUnit(answers, dir, process.execPath, userUnitDir(), folderMode ? undefined : { entry, config: path.join(AppData.projectDir(name), DEPLOYER_CONFIG) });
        if (!unit.text) {
            console.error(red(`  ✗ ${unit.problems!.join("; ")}`));
            process.exit(1);
        }
        const same = fs.existsSync(unit.file) && fs.readFileSync(unit.file, "utf-8") === unit.text;
        if (same) console.log(dim(`  = ${unit.file} (unchanged)`));
        else if (!fs.existsSync(unit.file) || await yes(`  ${unit.file} exists — replace it?`, false)) {
            fs.mkdirSync(path.dirname(unit.file), { recursive: true });
            fs.writeFileSync(unit.file, unit.text, { mode: 0o644 });
            console.log(green(`  ✓ ${unit.file}`));
        }
        await realSystemctl(["daemon-reload"]);
        if (await yes(`\nStart the deployer now (and at every boot)?`, true)) {
            try {
                await realSystemctl(["enable", unitName(name)]);
                await realSystemctl(["restart", unitName(name)]);
                started = true;
                console.log(green(`  ✓ started: ${unitName(name)}`));
            } catch (e: any) {
                console.error(red(`  ✗ ${String(e?.stderr || e?.message || e).trim()}`));
            }
        }
        console.log("");
        await Ps(["startup"]);
    }

    // ---- the deployer's own nginx site, when it may make one ----
    let siteWritten = false;
    const nginxDir = bounds.nginx_dirs![0];
    const direct = !!nginxDir && fs.existsSync(nginxDir) && NginxHelper.writable(nginxDir);
    const helper = nginxDir && !direct ? NginxHelper.rootHelper() : null;
    if ((direct || helper) && publicUrl) {
        const domain = new URL(publicUrl).hostname;
        const site = path.join(nginxDir, `${name}.server.conf`);
        if (helper && fs.existsSync(site)) {
            siteWritten = true;
            console.log(dim(`\n  = ${site} is there already: it is root's, change it with sudo`));
        } else if (helper) {
            if (await yes(`\nMake the deployer's nginx site (${domain}), ${site}?`, true)) {
                const problem = await NginxHelper.makeDeployerSite(helper, { dir: nginxDir, name, port, domain, base: baseEndPoint, maxMb: maxArchiveMb });
                if (problem) console.log(yellow(`  ! ${problem}`));
                else { siteWritten = true; console.log(green(`  ✓ ${site}, nginx reloaded`)); }
            }
        } else if (await yes(`\nWrite the deployer's nginx site (${domain}) to ${site}?`, !fs.existsSync(site))) {
            fs.writeFileSync(site, deployerSite(answers, domain), { mode: 0o644 });
            siteWritten = true;
            console.log(green(`  ✓ ${site}`));
            const reload = bounds.switch_commands![0]?.trim().split(/\s+/);
            if (reload) {
                try { execFileSync(reload[0], reload.slice(1), { stdio: "inherit", timeout: 30_000 }); console.log(green("  ✓ nginx reloaded")); }
                catch { console.log(yellow(`  ! reload failed: ${reload.join(" ")} — check: sudo nginx -t`)); }
            } else console.log(yellow("  ! reload nginx to pick it up: sudo nginx -t && sudo systemctl reload nginx"));
        }
    }

    // ---- next ----
    console.log(bold("\nNext"));
    if (runner === "systemd")
        console.log(`  1. ${started ? "Running" : "Start it"}:${started ? "           " : "          "}${bold(started ? `bmfk ps show ${name}` : `systemctl --user enable --now ${unitName(name)}`)}${started ? "" : dim("  (then: bmfk ps show " + name + ")")}`);
    else {
        console.log(`  1. Start it:          ${bold(`${folderMode ? "" : `cd ${AppData.projectDir(name)} && `}pm2 start ecosystem.config.cjs && pm2 save`)}`);
        console.log(`                        ${dim("once per server, to start pm2 at boot: pm2 startup (run the command it prints)")}`);
        if (process.platform === "linux")
            console.log(`                        ${dim(`under systemd instead: ${sessionHint(user)}; then npx bmfk deployer-init again`)}`);
    }
    console.log(`  2. Check it:          curl -s http://127.0.0.1:${port}${baseEndPoint}liveness`);
    if (siteWritten) console.log(`  3. nginx:             ${dim(`the site is in ${nginxDir}; TLS: sudo certbot --nginx -d ${new URL(publicUrl).hostname}`)}`);
    else console.log(`  3. nginx (TLS site):\n${nginxSnippet(answers).split("\n").map(l => "       " + l).join("\n")}`);
    const site = publicUrl || "https://<this server's domain>";
    const steps: string[] = [];
    const deployer = users.find(u => u.can_deploy);
    if (!deployer)
        steps.push(`Who deploys:        on the deploying machine npx bmfk deploy-key deploy.json, then here npx bmfk setup-config ${setupPath}\n` +
            `                        ${dim("(k: login + public key)")}`);
    steps.push(`Each project:      npx bmfk project-config  → put the config into ${projectsPath}\n` +
        `     and in its deploy.json: "host": "${site}${baseEndPoint}pckg/add", "username": "${deployer?.login ?? "<the deploy user>"}"`);
    if (users.some(u => u.hub_access)) steps.push(`The hub:          ${bold(`${site}${baseEndPoint}hub/html`)}  ${dim("(new projects and credentials from there too)")}`);
    steps.push(`Who deployed what: bmfk history  ${dim("(the deploy journal, also in the hub and the monitor)")}`);
    if (!folderMode) steps.push(`Update it:         ${bold(`npm i -g @bmfk/api@latest && ${runner === "systemd" ? `bmfk ps restart ${name}` : `pm2 restart ${name}`}`)}`);
    steps.forEach((s, i) => console.log(`  ${i + 4}. ${s}`));
    console.log("");
}
