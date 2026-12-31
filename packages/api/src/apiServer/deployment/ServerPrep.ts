import fs from "fs";
import path from "path";
import { execFileSync, spawnSync } from "child_process";
import { palette } from "./cliCommon";
import { ask, askValid, yes, list } from "./cliPrompt";
import { boundsProblems } from "./DeployBounds";
import { DEFAULT_PORT, publicUrlProblem } from "./DeployerInit";
import { describeOwner, portOwner, stopCommands } from "./PortOwner";
import { IJournaldLimits, JOURNALD_DEFAULTS, JOURNALD_DROPIN, journaldDropIn, sizeProblem, spanProblem } from "./JournalConf";
import { nginxDirProblem, nginxInclude, nginxSteps, nginxTakeover } from "./NginxRoot";

// `sudo npx @bmfk/api deployer-init`: the part only root can do — the deployer's user, linger, the deploy
// roots, its SSH keys, the nginx folder with root's helper script — shown as commands and confirmed first.
// Then the rest of deployer-init runs as that user (runuser, never ssh to itself) and, at the end,
// certbot for the deployer's domain. Nothing is downloaded as root: npm runs as the user.

export interface IServerPrep {
    user: string;
    home: string;
    exists: boolean;              // the user is there already
    deployRoots: string[];
    sshKeys: string[];            // public keys to add to <home>/.ssh/authorized_keys
    nginx: { dir: string, include: string | null, sudo: string, systemctl: string, nginx: string } | null; // include: the file to make, null = none needed
    journald: IJournaldLimits | null; // the journal's rotation: a drop-in, then journald restarted
    publicUrl: string;
}

/** Passed to the deployer-init that runs as the user: the defaults prepared here. */
export interface IPrepared { deploy_roots: string[], nginx_dirs: string[], switch_commands: string[], publicUrl: string }

/**
 * A command, or a file. `undo`: a file to take away again when the command fails, if this run made it.
 * `check`: a command that must accept the new file (its path comes last) before it takes its place.
 */
export type TPrepStep = { cmd: string[], undo?: string } | { file: string, content: string, mode: number, check?: string[] };

const SSH_KEY = /^(ssh-ed25519|ssh-rsa|ecdsa-sha2-nistp(256|384|521)|sk-ssh-ed25519@openssh\.com|sk-ecdsa-sha2-nistp256@openssh\.com) [A-Za-z0-9+/]+={0,3}( .*)?$/;

export function sshKeyProblem(line: string): string | null {
    return SSH_KEY.test(line.trim()) ? null : "a public SSH key: one line, ssh-ed25519 AAAA… (from ~/.ssh/id_ed25519.pub on your computer)";
}

export function userNameProblem(name: string): string | null {
    if (!/^[a-z_][a-z0-9_-]{0,31}$/.test(name)) return "lowercase letters, digits, '_' and '-', up to 32";
    return name === "root" ? "not root: the deployer runs as a user of its own" : null;
}

/** `existing` with the lines of `add` that it doesn't have yet. */
export function mergeLines(existing: string, add: string[]): string {
    const have = new Set(existing.split("\n").map(l => l.trim()).filter(Boolean));
    const fresh = add.map(l => l.trim()).filter(l => l && !have.has(l));
    if (!fresh.length) return existing;
    return (existing && !existing.endsWith("\n") ? existing + "\n" : existing) + fresh.join("\n") + "\n";
}

export const reloadCommand = (sudo: string, systemctl: string) => `${sudo} -n ${systemctl} reload nginx`;

/** What root does, in order. `files`: the current content of the files that get lines added. */
export function prepSteps(p: IServerPrep, files: { authorizedKeys: string, npmrc: string, profile: string }): TPrepStep[] {
    const own = `${p.user}:${p.user}`;
    const dir = (d: string, mode = "755"): TPrepStep => ({ cmd: ["install", "-d", "-m", mode, "-o", p.user, "-g", p.user, d] });
    const steps: TPrepStep[] = [];
    if (!p.exists) {
        steps.push({ cmd: ["useradd", "--create-home", "--shell", "/bin/bash", "--user-group", p.user] });
        // "*": no password login, but not locked — sshd refuses locked users ("!") when UsePAM is off.
        steps.push({ cmd: ["usermod", "-p", "*", p.user] });
    }
    steps.push({ cmd: ["loginctl", "enable-linger", p.user] });
    for (const r of p.deployRoots) steps.push(dir(r));
    if (p.sshKeys.length) {
        const ssh = path.join(p.home, ".ssh"), keys = path.join(ssh, "authorized_keys");
        steps.push(dir(ssh, "700"));
        steps.push({ file: keys, content: mergeLines(files.authorizedKeys, p.sshKeys), mode: 0o600 });
        steps.push({ cmd: ["chown", "-h", own, keys] });
    }
    // Global npm packages of the user in their home: `bmfk` without npx, and without sudo.
    const npmrc = path.join(p.home, ".npmrc"), profile = path.join(p.home, ".profile");
    steps.push({ file: npmrc, content: mergeLines(files.npmrc, [`prefix=${path.join(p.home, ".npm-global")}`]), mode: 0o600 });
    steps.push({ file: profile, content: mergeLines(files.profile, ['export PATH="$HOME/.npm-global/bin:$PATH"']), mode: 0o644 });
    steps.push({ cmd: ["chown", "-h", own, npmrc, profile] });
    if (p.nginx) steps.push(...nginxSteps({ user: p.user, dir: p.nginx.dir, nginx: p.nginx.nginx, systemctl: p.nginx.systemctl }, p.nginx.include));
    if (p.journald) {
        steps.push({ file: JOURNALD_DROPIN, content: journaldDropIn(p.journald), mode: 0o644 });
        steps.push({ cmd: ["systemctl", "restart", "systemd-journald"] });
    }
    return steps;
}

export const showStep = (s: TPrepStep) => "cmd" in s
    ? "$ " + s.cmd.map(a => /^[\w@%+=:,./-]+$/.test(a) ? a : `'${a}'`).join(" ")
    : `write ${s.file} (${s.mode.toString(8)}${s.check ? `, once ${s.check.join(" ")} accepts it` : ""})`;

/** Runs the steps in order, each said first. Stops at the first that fails and returns what is wrong; null when all are done. */
export function runSteps(steps: TPrepStep[], say: (line: string) => void): string | null {
    const made: string[] = [];
    for (const s of steps) {
        say(showStep(s));
        if ("cmd" in s) {
            const target = s.cmd[0] === "install" ? s.cmd[s.cmd.length - 1] : null;
            if (target && fs.existsSync(target) && fs.realpathSync(target) !== target) return `${target}: a symlink on the way — not changed`;
            if (spawnSync(s.cmd[0], s.cmd.slice(1), { stdio: "inherit" }).status === 0) continue;
            const undo = s.undo && made.includes(s.undo) ? s.undo : null;
            if (undo) fs.rmSync(undo, { force: true });
            return `failed: ${s.cmd.join(" ")}${undo ? ` — ${undo} removed again` : ""}`;
        }
        // Root writing into a folder the user may own: no symlink on the way, and the temp file made with O_EXCL.
        const parent = path.dirname(s.file);
        fs.mkdirSync(parent, { recursive: true });
        if (fs.realpathSync(parent) !== parent || fs.lstatSync(s.file, { throwIfNoEntry: false })?.isSymbolicLink()) return `${s.file}: a symlink on the way — not written`;
        const isNew = !fs.existsSync(s.file);
        const tmp = s.file + ".bmfk-tmp";   // a name with a dot: sudo doesn't read it in sudoers.d
        fs.rmSync(tmp, { force: true });
        fs.writeFileSync(tmp, s.content, { mode: s.mode, flag: "wx" });
        fs.chmodSync(tmp, s.mode);
        if (s.check && spawnSync(s.check[0], [...s.check.slice(1), tmp], { stdio: "inherit" }).status !== 0) {
            fs.rmSync(tmp, { force: true });
            return `${s.file}: ${s.check.join(" ")} didn't accept it — not written`;
        }
        fs.renameSync(tmp, s.file);
        if (isNew) made.push(s.file);
    }
    return null;
}

/** The defaults for the deployer-init that runs as the user. */
export function prepared(p: IServerPrep): IPrepared {
    return {
        deploy_roots: p.deployRoots,
        nginx_dirs: p.nginx ? [p.nginx.dir] : [],
        switch_commands: p.nginx ? [reloadCommand(p.nginx.sudo, p.nginx.systemctl)] : [],
        publicUrl: p.publicUrl,
    };
}

const BIN_DIRS = ["/usr/sbin", "/usr/bin", "/sbin", "/bin", "/usr/local/sbin", "/usr/local/bin"];
export const findBin = (name: string) => BIN_DIRS.map(d => path.join(d, name)).find(f => { try { fs.accessSync(f, fs.constants.X_OK); return true; } catch { return false; } }) ?? null;
const read = (f: string) => { try { return fs.readFileSync(f, "utf-8"); } catch { return ""; } };

export function passwd(user: string): { uid: number, home: string, groups: string } | null {
    try {
        const f = execFileSync("getent", ["passwd", user], { encoding: "utf-8", stdio: ["ignore", "pipe", "ignore"] }).trim().split(":");
        const groups = execFileSync("id", ["-Gn", user], { encoding: "utf-8", stdio: ["ignore", "pipe", "ignore"] }).trim();
        return { uid: Number(f[2]), home: f[5], groups };
    } catch { return null; }
}

const ownVersion = () => {
    try { return String(JSON.parse(fs.readFileSync(path.resolve(__dirname, "../../../package.json"), "utf-8")).version); } catch { return "latest"; }
};

export async function ServerPrep(args: string[]): Promise<void> {
    const { red, green, yellow, dim, bold } = palette();
    console.log(bold("\nbmfk deployer-init — with sudo: the server first, then the deployer as its own user\n"));
    if (process.platform !== "linux" || !fs.existsSync("/run/systemd/system")) {
        console.error(red("✗ with sudo, deployer-init prepares a Linux server with systemd. Here: run it as the deployer's user."));
        process.exit(1);
    }
    for (const b of ["useradd", "loginctl", "runuser", "visudo"]) if (!findBin(b)) { console.error(red(`✗ ${b} not found`)); process.exit(1); }
    const nodeMajor = Number(process.versions.node.split(".")[0]);
    if (nodeMajor < 24) { console.error(red(`✗ Node.js ${process.versions.node} — @bmfk/api needs 24 or later`)); process.exit(1); }
    if (/^\/(root|home)\//.test(process.execPath)) {
        console.error(red(`✗ Node.js is at ${process.execPath}, inside a home folder (nvm?): the deployer's user can't run it.`));
        console.error(dim("  Install Node.js for the whole system (your distribution's packages or NodeSource), then run this again."));
        process.exit(1);
    }

    // ---- questions ----
    const user = await askValid("  the deployer's user (owns and runs the projects; no sudo)", "bmfk", userNameProblem);
    const found = passwd(user);
    if (found && /\b(sudo|wheel|admin)\b/.test(found.groups)) {
        console.log(yellow(`  ! ${user} is in ${found.groups}: a broken app would get full sudo. A user of its own is safer.`));
        if (!(await yes(`  continue with ${user}?`, false))) return;
    }
    const home = found?.home ?? `/home/${user}`;
    const deployRoots = list(await askValid("  deploy roots — project folders go inside these (comma-separated)", "/var/node",
        v => !list(v).length ? "required" : boundsProblems({ deploy_roots: list(v) })[0] ?? null));

    const sshKeys: string[] = [];
    const admin = process.env.SUDO_USER && process.env.SUDO_USER !== "root" ? passwd(process.env.SUDO_USER) : null;
    const adminKeysFile = path.join(admin?.home ?? "/root", ".ssh", "authorized_keys");
    const adminKeys = read(adminKeysFile).split("\n").map(l => l.trim()).filter(l => l && !l.startsWith("#") && !sshKeyProblem(l));
    console.log(dim(`\n  SSH: you log in as ${user} with a key. The key pair is made on your computer, never here:`));
    console.log(dim("    ssh-keygen -t ed25519 && cat ~/.ssh/id_ed25519.pub   (if you have none)"));
    if (adminKeys.length && await yes(`  copy the ${adminKeys.length} key(s) of ${adminKeysFile} to ${user}?`, true)) sshKeys.push(...adminKeys);
    while (await yes(sshKeys.length ? "  add another public key?" : "  paste a public key?", !sshKeys.length))
        sshKeys.push(await askValid("  public key", "", sshKeyProblem));
    if (!sshKeys.length) console.log(yellow(`  ! no SSH key: log in as ${user} with sudo machinectl shell ${user}@ /bin/bash`));

    let nginx: IServerPrep["nginx"] = null;
    const nginxBin = findBin("nginx"), systemctl = findBin("systemctl"), sudo = findBin("sudo");
    if (nginxBin && systemctl && sudo) {
        console.log(dim("\n  nginx: the configs of the projects (and of the deployer's own site) are kept in a folder of root's. The"));
        console.log(dim("  deployer can't write there: it calls a script of root's with sudo, which makes a site for a domain, moves its"));
        console.log(dim("  traffic to another local port and reloads nginx, nothing else. Needed for blue-green."));
        let dir = "";
        for (;;) {
            dir = await askValid("  nginx folder of the projects (empty = none)", "/etc/nginx/node-projects",
                v => !v ? null : boundsProblems({ nginx_dirs: [v] })[0] ?? nginxDirProblem(v));
            // The folder of an older deployer beside this one, most likely: it would lose it without a word.
            const notice = dir ? nginxTakeover(dir, user) : [];
            notice.forEach(l => console.log(yellow(`  ! ${l}`)));
            if (!notice.length || await yes("  make this folder root's? (n: choose another one)", false)) break;
        }
        if (dir) nginx = { dir, include: nginxInclude(nginxBin, dir, s => console.log(yellow(`  ! ${s}`))), sudo, systemctl, nginx: nginxBin };
    } else console.log(dim("\n  nginx is not installed: the deployer's site and the projects' nginx configs are left to you."));
    let journald: IJournaldLimits | null = null;
    if (systemctl) {
        console.log(dim("\n  logs: the deployer and the projects log to the systemd journal. Kept on disk, rotated by size and by day;"));
        console.log(dim("  the oldest go first once the total or the age is reached. Ship them off the server for the long run."));
        if (await yes(`  set the journal's rotation (${JOURNALD_DROPIN})?`, true)) {
            const d = JOURNALD_DEFAULTS;
            journald = {
                maxFileSize: await askValid("  size of one journal file", d.maxFileSize, sizeProblem),
                maxFileSec: await askValid("  a new file at least every", d.maxFileSec, v => spanProblem(v) ?? (v ? null : "a time like 1day")),
                maxUse: await askValid("  all the journal on disk at most", d.maxUse, sizeProblem),
                retention: await askValid("  drop entries older than (empty = only by size)", d.retention, spanProblem),
            };
        }
    }
    const publicUrl = (await askValid("\n  public address of the deployer (https://<domain>; empty = later)", "", publicUrlProblem)).replace(/\/$/, "");

    // ---- an old deployer on the port ----
    let stopOld: string[][] = [];
    const old = portOwner(DEFAULT_PORT);
    if (old) {
        console.log(yellow(`\n  ! port ${DEFAULT_PORT} (the deployer's) is in use — ${describeOwner(old)}`));
        if (await yes("  an old deployer? stop it for good (its data stays)?", false)) stopOld = stopCommands(old, true);
    }

    // ---- plan ----
    const p: IServerPrep = { user, home, exists: !!found, deployRoots, sshKeys, nginx, journald, publicUrl };
    const steps = prepSteps(p, {
        authorizedKeys: read(path.join(home, ".ssh", "authorized_keys")), npmrc: read(path.join(home, ".npmrc")), profile: read(path.join(home, ".profile")),
    });
    const version = ownVersion();
    const asUser = [
        `npm i -g @bmfk/api@${version}            (like pm2: bmfk for ${user}, in ~/.npm-global)`,
        `bmfk deployer-init                       (the questions about the deployer; it runs from the global install)`,
    ];
    console.log(bold("\nAs root"));
    stopOld.forEach(c => console.log("  " + showStep({ cmd: c })));
    steps.forEach(s => console.log("  " + showStep(s)));
    console.log(bold(`Then as ${user}`));
    asUser.forEach(s => console.log("  $ " + s));
    if (nginx && publicUrl) console.log(bold("Then as root") + `\n  $ certbot --nginx -d ${new URL(publicUrl).hostname}   ${dim("(if certbot is installed)")}`);
    if (!(await yes("\nDo it?", true))) return;

    // ---- root ----
    for (const c of stopOld) {
        console.log(dim("  " + showStep({ cmd: c })));
        if (c[0] === "rm" && fs.existsSync(path.dirname(c[2])) && fs.realpathSync(path.dirname(c[2])) !== path.dirname(c[2])) {
            console.log(yellow(`  ! ${c[2]}: a symlink on the way — not removed`));
            continue;
        }
        if (spawnSync(c[0], c.slice(1), { stdio: "inherit" }).status !== 0) console.log(yellow(`  ! failed: ${c.join(" ")}`));
    }
    const failed = runSteps(steps, line => console.log(dim("  " + line)));
    if (failed) { console.error(red(`  ✗ ${failed}`)); process.exit(1); }
    const pw = passwd(user);
    if (!pw) { console.error(red(`✗ ${user} is not there after useradd`)); process.exit(1); }
    spawnSync("systemctl", ["start", `user@${pw.uid}.service`], { stdio: "inherit" });

    // ---- as the user ----
    const run = (cmd: string[], cwd = pw.home) => {
        const env: Record<string, string> = {
            HOME: pw.home, USER: user, LOGNAME: user, SHELL: "/bin/bash",
            PATH: [path.dirname(process.execPath), path.join(pw.home, ".npm-global", "bin"), "/usr/local/bin", "/usr/bin", "/bin"].join(":"),
            XDG_RUNTIME_DIR: `/run/user/${pw.uid}`, DBUS_SESSION_BUS_ADDRESS: `unix:path=/run/user/${pw.uid}/bus`,
            TERM: process.env.TERM ?? "xterm", LANG: process.env.LANG ?? "C.UTF-8",
            BMFK_INIT_PREP: JSON.stringify(prepared(p)),
        };
        console.log(dim(`  ${user}$ ${cmd.join(" ")}`));
        return spawnSync("runuser", ["-u", user, "--", "env", "-i", ...Object.entries(env).map(([k, v]) => `${k}=${v}`), ...cmd], { stdio: "inherit", cwd }).status === 0;
    };
    if (!run(["node", "-v"])) { console.error(red(`✗ ${user} can't run ${process.execPath}`)); process.exit(1); }
    // Like pm2: installed globally for the user (in ~/.npm-global), the deployer runs from there.
    if (!run(["npm", "i", "-g", `@bmfk/api@${version}`])) process.exit(1);
    console.log("");
    if (!run([path.join(pw.home, ".npm-global", "bin", "bmfk"), "deployer-init"])) process.exit(1);

    // ---- TLS for the deployer's site ----
    if (nginx && publicUrl) {
        const domain = new URL(publicUrl).hostname;
        const certbot = findBin("certbot");
        if (certbot && await yes(`\nGet a TLS certificate for ${domain} now (certbot --nginx)?`, true))
            spawnSync(certbot, ["--nginx", "-d", domain], { stdio: "inherit" });
        else console.log(`\n  TLS: ${bold(`sudo certbot --nginx -d ${domain}`)}${certbot ? "" : dim("  (install certbot first)")}`);
    }
    console.log(green(`\n✓ Done. From now on, as ${user}: ssh ${user}@<server>, bmfk ps list, bmfk setup-config, bmfk project-config\n`));
}
