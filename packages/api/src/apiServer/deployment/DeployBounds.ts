import fs from "fs";
import path from "path";

// Where projects may go, set in the deployer's setup.json (only over SSH):
//   deploy_roots     destinations must be inside one of these (not the root itself)
//   nginx_dirs       nginx.config_dir must be one of these or inside one
//   secrets_roots    secrets.dir / secrets.file must be inside one of these
//   switch_commands  bluegreen.on_switch must be one of these, word for word
// No deploy_roots: no project can be deployed. Paths are compared after resolving symlinks.

export interface IBounds {
    deploy_roots?: string[];
    nginx_dirs?: string[];
    secrets_roots?: string[];
    switch_commands?: string[];
}

// Never a root itself; nothing below them is a place for deployed code.
const SYSTEM = ["/", "/bin", "/boot", "/dev", "/etc", "/home", "/lib", "/lib32", "/lib64", "/opt", "/proc", "/root",
    "/run", "/sbin", "/srv", "/sys", "/tmp", "/usr", "/var", "/var/lib", "/var/log", "/var/run"];
const NEVER_BELOW = ["/bin", "/boot", "/dev", "/lib", "/lib32", "/lib64", "/proc", "/run", "/sbin", "/sys", "/usr"];
const NO_CODE_BELOW = [...NEVER_BELOW, "/etc", "/root"];
// Secrets files are config, not code: /etc/node-secrets is fine.
const NO_SECRETS_BELOW = [...NEVER_BELOW, "/root"];

/** The path with symlinks resolved as far as it exists. */
export function realPath(p: string): string {
    let cur = path.resolve(p);
    const rest: string[] = [];
    for (;;) {
        try { return path.join(fs.realpathSync(cur), ...rest.reverse()); }
        catch {
            const parent = path.dirname(cur);
            if (parent === cur) return path.resolve(p);
            rest.push(path.basename(cur));
            cur = parent;
        }
    }
}

/** A folder the system needs (/, /etc, /var…), as it is written or once links are resolved. */
export const isSystemFolder = (p: string) => SYSTEM.includes(path.resolve(p)) || SYSTEM.includes(realPath(p));

const inside = (child: string, parent: string) => {
    const r = path.relative(parent, child);
    return r !== "" && !r.startsWith("..") && !path.isAbsolute(r);
};
const within = (child: string, parent: string) => child === parent || inside(child, parent);
const list = (v: unknown): string[] => Array.isArray(v) ? v.filter((x): x is string => typeof x === "string" && x.trim() !== "") : [];

function rootProblem(what: string, p: string, below: string[]): string | null {
    if (!path.isAbsolute(p)) return `${what} "${p}" must be an absolute path`;
    const r = path.resolve(p), real = realPath(p);
    if (isSystemFolder(p)) return `${what} "${p}" is a system folder — use a folder of its own, e.g. /var/node`;
    const under = below.find(s => inside(r, s) || inside(real, s));
    return under ? `${what} "${p}" is inside ${under}` : null;
}

/** What is wrong with the bounds in setup.json. Empty = fine (an empty deploy_roots is said separately). */
export function boundsProblems(b: IBounds | null | undefined): string[] {
    const out: string[] = [];
    for (const p of list(b?.deploy_roots)) { const e = rootProblem("deploy_roots", p, NO_CODE_BELOW); if (e) out.push(e); }
    for (const p of list(b?.secrets_roots)) { const e = rootProblem("secrets_roots", p, NO_SECRETS_BELOW); if (e) out.push(e); }
    for (const p of list(b?.nginx_dirs)) { const e = rootProblem("nginx_dirs", p, NEVER_BELOW); if (e) out.push(e); }
    for (const c of list(b?.switch_commands))
        if (!path.isAbsolute(c.trim().split(/\s+/)[0])) out.push(`switch_commands "${c}" must start with an absolute path to the program`);
    return out;
}

const validRoots = (paths: unknown, below: string[]) => list(paths).filter(p => !rootProblem("", p, below)).map(realPath);

/**
 * Why this project config is outside the deployer's bounds, or nothing. `others`: the other projects;
 * `deployerDirs`: the deployer's own folders (projects, setup, its code), which no project may touch.
 */
export function projectBoundsProblems(cfg: any, b: IBounds | null | undefined, others: { name: string, destination?: string }[] = [], deployerDirs: string[] = []): string[] {
    const out: string[] = [];
    const roots = validRoots(b?.deploy_roots, NO_CODE_BELOW);
    const dest = typeof cfg?.destination === "string" && path.isAbsolute(cfg.destination) ? realPath(cfg.destination) : null;
    if (!roots.length) out.push("deploy_roots is not set in setup.json — no project can be deployed until it lists the folders projects may go to");
    else if (!dest) out.push("destination must be an absolute path");
    else if (!roots.some(r => inside(dest, r))) out.push(`destination "${cfg.destination}" is not inside deploy_roots (${list(b?.deploy_roots).join(", ")})`);
    if (dest) {
        for (const d of deployerDirs.filter(Boolean).map(realPath))
            if (within(dest, d) || within(d, dest)) out.push(`destination "${cfg.destination}" overlaps the deployer's own folder ${d}`);
        for (const o of others) {
            if (!o || o.name === cfg.name || typeof o.destination !== "string" || !path.isAbsolute(o.destination)) continue;
            const od = realPath(o.destination);
            if (within(dest, od) || within(od, dest)) out.push(`destination "${cfg.destination}" overlaps the destination of "${o.name}"`);
        }
    }

    const nginxDir = cfg?.nginx?.config_dir;
    if (typeof nginxDir === "string" && nginxDir) {
        const dirs = validRoots(b?.nginx_dirs, NEVER_BELOW);
        if (!dirs.length) out.push("nginx.config_dir is set, but nginx_dirs is not set in setup.json");
        else if (!path.isAbsolute(nginxDir) || !dirs.some(d => within(realPath(nginxDir), d))) out.push(`nginx.config_dir "${nginxDir}" is not in nginx_dirs (${list(b?.nginx_dirs).join(", ")})`);
    }

    const s = cfg?.secrets;
    const target = typeof s?.dir === "string" && s.dir ? s.dir : typeof s?.file === "string" && s.file ? path.dirname(s.file) : null;
    if (target) {
        const sr = validRoots(b?.secrets_roots, NO_SECRETS_BELOW);
        if (!sr.length) out.push("secrets.dir / secrets.file is set, but secrets_roots is not set in setup.json — leave them out to use the data folder");
        else if (!path.isAbsolute(target) || !sr.some(r => within(realPath(target), r))) out.push(`the secrets file of "${cfg.name}" is not inside secrets_roots (${list(b?.secrets_roots).join(", ")})`);
    }

    const hook = cfg?.bluegreen?.on_switch;
    if (Array.isArray(hook) && hook.length) {
        const cmd = hook.map(String).join(" ").trim();
        if (cmd && !list(b?.switch_commands).map(c => c.trim().split(/\s+/).join(" ")).includes(cmd))
            out.push(`bluegreen.on_switch "${cmd}" is not in switch_commands of setup.json`);
    }
    return out;
}
