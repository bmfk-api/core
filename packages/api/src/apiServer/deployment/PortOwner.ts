import fs from "fs";
import path from "path";
import { execFileSync } from "child_process";

// Who listens on a port — an old deployer left running, mostly: its process, user and how it is run
// (a systemd user unit, a system unit, pm2), and the commands that stop it for good.

export interface IPortOwner {
    pid: number;
    uid: number | null;
    user: string | null;
    home: string | null;
    cmd: string;
    cwd: string | null;
    kind: "user-unit" | "system-unit" | "pm2" | "process";
    unit: string | null;            // bmfk-deployer.service
    pm2Id: string | null;
}

/** How the process is run, from /proc/<pid>/cgroup. */
export function unitFromCgroup(text: string): { kind: IPortOwner["kind"], unit: string | null } {
    const line = text.split("\n").find(l => l.startsWith("0::")) ?? text.split("\n")[0] ?? "";
    const user = line.match(/\/user@\d+\.service\/(?:[^/]+\/)*?([^/]+\.service)(?:\/|$)/);
    if (user && !/^(user@\d+|init\.scope)/.test(user[1])) return { kind: "user-unit", unit: user[1] };
    const pm2 = line.match(/\/(pm2-[^/]+\.service)/);
    if (pm2) return { kind: "pm2", unit: pm2[1] };
    const sys = line.match(/\/system\.slice\/(?:[^/]+\/)*?([^/]+\.service)(?:\/|$)/);
    if (sys) return { kind: "system-unit", unit: sys[1] };
    return { kind: "process", unit: null };
}

/** The pid in a line of `ss -ltnpH`, or null (another user's process: ss shows it only to root). */
export function pidFromSs(text: string): number | null {
    const m = text.match(/pid=(\d+)/);
    return m ? Number(m[1]) : null;
}

const read = (f: string) => { try { return fs.readFileSync(f, "utf-8"); } catch { return ""; } };

export function portOwner(port: number): IPortOwner | null {
    if (process.platform !== "linux") return null;
    let ss = "";
    try { ss = execFileSync("ss", ["-ltnpH", `sport = :${port}`], { encoding: "utf-8", stdio: ["ignore", "pipe", "ignore"] }); } catch { return null; }
    const pid = pidFromSs(ss);
    if (!pid) return null;
    const uidLine = read(`/proc/${pid}/status`).match(/^Uid:\s+(\d+)/m);
    const uid = uidLine ? Number(uidLine[1]) : null;
    let user: string | null = null, home: string | null = null;
    try {
        if (uid !== null) {
            const pw = execFileSync("getent", ["passwd", String(uid)], { encoding: "utf-8", stdio: ["ignore", "pipe", "ignore"] }).trim().split(":");
            user = pw[0] || null; home = pw[5] || null;
        }
    } catch { }
    let cwd: string | null = null;
    try { cwd = fs.readlinkSync(`/proc/${pid}/cwd`); } catch { }
    const pm2Id = read(`/proc/${pid}/environ`).split("\0").find(e => e.startsWith("pm_id="))?.slice(6) ?? null;
    const how = unitFromCgroup(read(`/proc/${pid}/cgroup`));
    return { pid, uid, user, home, cwd, pm2Id, cmd: read(`/proc/${pid}/cmdline`).split("\0").filter(Boolean).join(" "), ...how };
}

/** What stops it and keeps it from coming back. `asRoot`: run by root, else by the owner itself. */
export function stopCommands(o: IPortOwner, asRoot: boolean): string[][] {
    if (o.kind === "user-unit" && o.unit) {
        const ctl = asRoot ? ["systemctl", "--user", "-M", `${o.user}@`] : ["systemctl", "--user"];
        const files = o.home ? [["rm", "-f", path.join(o.home, ".config", "systemd", "user", o.unit)]] : [];
        return [[...ctl, "disable", "--now", o.unit], ...files, [...ctl, "daemon-reload"], [...ctl, "reset-failed"]];
    }
    if (o.kind === "system-unit" && o.unit) return [["systemctl", "disable", "--now", o.unit]];
    if (o.kind === "pm2" || o.pm2Id) {
        const pm2 = (args: string[]) => asRoot ? ["runuser", "-u", String(o.user), "--", "pm2", ...args] : ["pm2", ...args];
        return o.pm2Id ? [pm2(["delete", o.pm2Id]), pm2(["save"])] : [pm2(["list"])];
    }
    return [["kill", String(o.pid)]];
}

export function describeOwner(o: IPortOwner): string {
    const how = o.kind === "user-unit" ? `systemd user unit ${o.unit} of ${o.user}`
        : o.kind === "system-unit" ? `system unit ${o.unit}`
        : o.kind === "pm2" || o.pm2Id ? `pm2 of ${o.user}${o.pm2Id ? ` (id ${o.pm2Id})` : ""}`
        : `process of ${o.user}`;
    return `pid ${o.pid}, ${how}: ${o.cmd}${o.cwd ? ` (in ${o.cwd})` : ""}`;
}
