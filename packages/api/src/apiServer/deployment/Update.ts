import fs from "fs";
import os from "os";
import path from "path";
import { execFileSync, spawnSync } from "child_process";
import { palette } from "./cliCommon";
import { AppData } from "../helper/AppDataPath";
import { DEPLOYER_CONFIG, deployerConfigProblem, IDeployerConfig } from "./deployerMain";
import { unitName, userUnitDir } from "./SystemdUnit";
import { realSystemctl } from "./SystemdRunner";

// `bmfk update` — the global install of @bmfk/api, like `npm i -g pm2@latest && pm2 update`: the new version,
// then this user's deployers restarted onto it. `bmfk --as <user> …` — any command as the deployer's user.

/** The command that runs `bmfk <args>` as `user`, with its own PATH and its systemd user manager. */
export function asUserCommand(user: string, uid: number, home: string, args: string[], by = ""): string[] {
    return ["sudo", "-u", user, "env", "-i",
        `HOME=${home}`, `USER=${user}`, `LOGNAME=${user}`, `TERM=${process.env.TERM ?? "xterm"}`, `LANG=${process.env.LANG ?? "C.UTF-8"}`,
        ...(process.env.NO_COLOR ? [`NO_COLOR=${process.env.NO_COLOR}`] : []),
        // Who is behind it, for the deploy journal (ProjectFiles.operatorName): env -i drops sudo's own SUDO_USER.
        ...(by ? [`BMFK_AS_BY=${by}`] : []),
        `PATH=${path.join(home, ".npm-global", "bin")}:/usr/local/bin:/usr/bin:/bin`,
        `XDG_RUNTIME_DIR=/run/user/${uid}`, `DBUS_SESSION_BUS_ADDRESS=unix:path=/run/user/${uid}/bus`,
        "bash", "-c", 'cd ~ && exec bmfk "$@"', "bmfk", ...args];
}

export function RunAs(user: string | undefined, args: string[]): number {
    const { red, dim } = palette();
    if (!user || !/^[a-z_][a-z0-9_-]{0,31}$/.test(user)) { console.error(red("Usage: bmfk --as <user> <command> …")); return 1; }
    if (user === os.userInfo().username) return -1;
    let pw: string[];
    try { pw = execFileSync("getent", ["passwd", user], { encoding: "utf-8" }).trim().split(":"); }
    catch { console.error(red(`✗ no user "${user}" here`)); return 1; }
    const cmd = asUserCommand(user, Number(pw[2]), pw[5], args, process.env.SUDO_USER || os.userInfo().username);
    console.error(dim(`  as ${user} (sudo): bmfk ${args.join(" ")}`));
    return spawnSync(cmd[0], cmd.slice(1), { stdio: "inherit" }).status ?? 1;
}

/** The deployers of this user that run from the global install: their deployer.json. */
export function globalDeployers(root = AppData.root()): IDeployerConfig[] {
    let names: string[] = [];
    try { names = fs.readdirSync(root); } catch { return []; }
    const out: IDeployerConfig[] = [];
    for (const n of names) {
        try {
            const c = JSON.parse(fs.readFileSync(path.join(root, n, DEPLOYER_CONFIG), "utf-8"));
            if (!deployerConfigProblem(c)) out.push(c);
        } catch { }
    }
    return out;
}

const run = (cmd: string, args: string[]) => { try { return execFileSync(cmd, args, { encoding: "utf-8", stdio: ["ignore", "pipe", "pipe"] }).trim(); } catch { return null; } };

async function alive(c: IDeployerConfig, ms = 20_000): Promise<boolean> {
    const until = Date.now() + ms;
    while (Date.now() < until) {
        try { if ((await fetch(`http://127.0.0.1:${c.port}${c.baseEndPoint}liveness`)).ok) return true; } catch { }
        await new Promise(r => setTimeout(r, 500));
    }
    return false;
}

/** `bmfk --version`: this bmfk's version, where it is installed, and Node's. */
export function Version(): number {
    const pkgRoot = fs.realpathSync(path.resolve(__dirname, "../../.."));
    const version = JSON.parse(fs.readFileSync(path.join(pkgRoot, "package.json"), "utf-8")).version;
    const globalRoot = run("npm", ["root", "-g"]);
    const globalPkg = globalRoot ? path.join(globalRoot, "@bmfk", "api") : "";
    const where = /[\\/]_npx[\\/]/.test(pkgRoot) ? "npx cache" : globalPkg && fs.existsSync(globalPkg) && fs.realpathSync(globalPkg) === pkgRoot ? "global" : "project";
    console.log(`@bmfk/api ${version}  (${where}: ${pkgRoot})\nnode ${process.versions.node}`);
    return 0;
}

export async function Update(args: string[]): Promise<number> {
    const { red, green, yellow, dim, bold } = palette();
    let version = "latest", restart = true;
    for (let i = 0; i < args.length; i++) {
        if (args[i] === "--version" && /^\d+\.\d+\.\d+(-[\w.]+)?$/.test(args[i + 1] ?? "")) version = args[++i];
        else if (args[i] === "--no-restart") restart = false;
        else { console.error("Usage: bmfk update [--version x.y.z] [--no-restart]"); return 1; }
    }
    const pkgRoot = fs.realpathSync(path.resolve(__dirname, "../../.."));
    const current = JSON.parse(fs.readFileSync(path.join(pkgRoot, "package.json"), "utf-8")).version as string;
    const globalRoot = run("npm", ["root", "-g"]);
    const globalPkg = globalRoot ? path.join(globalRoot, "@bmfk", "api") : "";
    if (!globalPkg || !fs.existsSync(globalPkg) || fs.realpathSync(globalPkg) !== pkgRoot) {
        console.error(red(`✗ this bmfk (${pkgRoot}) is not the global install.`));
        console.error(dim("  In a project: npm i @bmfk/api@latest there. For the deployer like pm2: npm i -g @bmfk/api, then bmfk update."));
        return 1;
    }
    const target = run("npm", ["view", `@bmfk/api@${version}`, "version"]);
    if (!target) { console.error(red(`✗ @bmfk/api@${version} not found in the registry`)); return 1; }
    console.log(bold(`\n@bmfk/api ${current} → ${target}`) + dim(`  (${globalRoot})`));
    if (target !== current) {
        if (spawnSync("npm", ["i", "-g", `@bmfk/api@${target}`], { stdio: "inherit" }).status !== 0) {
            console.error(red("✗ npm install failed — nothing was restarted"));
            return 1;
        }
        console.log(green(`  ✓ installed ${target}`));
    } else console.log(dim("  already installed"));

    const deployers = globalDeployers();
    if (!restart || !deployers.length) {
        console.log(dim(deployers.length ? "  not restarted (--no-restart)" : "  no deployer of this user runs from the global install"));
        return 0;
    }
    let failed = 0;
    for (const c of deployers) {
        const unit = unitName(c.name);
        const how = fs.existsSync(path.join(userUnitDir(), unit)) ? "systemd" : run("pm2", ["pid", c.name]) ? "pm2" : null;
        if (!how) { console.log(yellow(`  ! ${c.name}: neither a systemd unit nor a pm2 process — start it yourself`)); continue; }
        try {
            if (how === "systemd") await realSystemctl(["restart", unit]);
            else execFileSync("pm2", ["restart", c.name, "--update-env"], { stdio: "ignore" });
        } catch (e: any) {
            console.error(red(`  ✗ ${c.name}: restart failed — ${String(e?.stderr || e?.message || e).trim()}`));
            failed++;
            continue;
        }
        if (await alive(c)) console.log(green(`  ✓ ${c.name} restarted and answering`) + dim(` (${how})`));
        else { console.error(red(`  ✗ ${c.name} doesn't answer on 127.0.0.1:${c.port} — bmfk ps log ${c.name}`)); failed++; }
    }
    console.log(dim("  Deployed projects keep their own @bmfk/api (their node_modules): they change with their next deploy.\n"));
    return failed ? 1 : 0;
}
