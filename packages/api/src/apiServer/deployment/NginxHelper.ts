import fs from "fs";
import os from "os";
import path from "path";
import { execFile } from "child_process";
import { promisify } from "util";
import { logError, logWarn } from "../LogService";
import { IError } from "../structures/Interfaces";
import { DEFAULT_SERVER_TEMPLATE, UPSTREAM_TEMPLATE, fillTemplate, isDomainList, isNginxName, isPort } from "./NginxTemplates";
import { nginxHelperPath } from "./NginxRoot";

export { DEFAULT_SERVER_TEMPLATE };

const execFileAsync = promisify(execFile);
const ENV = { PATH: process.env.PATH ?? "/usr/bin:/bin" };

export interface INginxSite {
    dir: string;            // nginx.config_dir
    project: string;
    upstream: string;       // the upstream's name
    port: string;           // where the traffic goes, on this machine
    domain: string | null;  // server_name of a new site
}

// Two-file per-project design:
//   <name>.upstream.conf — TINY, deployer owns fully, overwritten on every activate
//   <name>.server.conf   — LARGE, deployer seeds once, devops owns forever after
// Deployer only touches the port (via upstream name → server mapping). Devops edits the
// server block freely (SSL from certbot, extra locations, CORS, whatever). Ownership never
// overlaps → no marker parsing, no in-place surgery, no risk of clobbering devops edits.
export class NginxHelper {

    // Root's helper script and how to call it, or null when this server has none. Replaced in tests.
    static rootHelper: () => string[] | null = () => {
        let user = "";
        try { user = os.userInfo().username; } catch { return null; }   // a container without this user in passwd
        const helper = nginxHelperPath(user);
        const sudo = ["/usr/bin/sudo", "/bin/sudo", "/usr/local/bin/sudo"].find(f => fs.existsSync(f));
        return sudo && fs.existsSync(helper) ? [sudo, "-n", helper] : null;
    };

    /** Whether this process may write into the folder (or make it) itself. Meant for root's helper only: see NginxRoot. */
    static writable(dir: string): boolean {
        let p = path.resolve(dir);
        while (!fs.existsSync(p) && path.dirname(p) !== p) p = path.dirname(p);
        try { fs.accessSync(p, fs.constants.W_OK); return true; } catch { return false; }
    }

    /**
     * Sends the project's traffic to the port, and makes its site when there is none (it is never changed afterwards).
     * After an error nothing is different from before. Through root's helper nginx has also checked and loaded it.
     */
    static async apply(site: INginxSite): Promise<IError | null> {
        // They go into a config that nginx reads as root: nothing but names, a port and domains.
        const problem = !isNginxName(site.project) ? `project "${site.project}"`
            : !isNginxName(site.upstream) ? `nginx.upstream_name "${site.upstream}"`
            : !isPort(site.port) ? `port "${site.port}"` : null;
        if (problem) return { code: 52, message: "Can't write the nginx config: " + problem + " is not valid", httpStatus: 500 };
        const domain = site.domain?.trim().split(/\s+/).join(" ") ?? "";
        const dir = path.resolve(site.dir);

        if (!NginxHelper.writable(dir)) {
            const helper = NginxHelper.rootHelper();
            if (!helper) return { code: 48, message: `Can't write nginx configs to ${dir}: the folder is not this user's, and root's helper isn't installed (sudo npx @bmfk/api nginx-init)`, httpStatus: 500 };
            const refused = await NginxHelper._callHelper(helper, ["site", dir, site.project, site.upstream, site.port, isDomainList(domain) ? domain : "-"]);
            return refused ? { code: 48, message: "nginx didn't take the config", details: refused, httpStatus: 500 } : null;
        }

        try { fs.mkdirSync(dir, { recursive: true }); }
        catch (e: any) { return { code: 50, message: "Cannot create nginx config_dir: " + String(e?.message ?? e), httpStatus: 500 }; }
        const conf = path.join(dir, site.project + ".server.conf");
        if (!fs.existsSync(conf)) {
            if (!isDomainList(domain)) return { code: 49, message: `nginx.domain "${site.domain ?? ""}" is not a domain name`, httpStatus: 500 };
            const seeded = NginxHelper.seedServerConfig(conf, DEFAULT_SERVER_TEMPLATE, { DOMAIN: domain, UPSTREAM: site.upstream });
            if (seeded.error) return seeded.error;
            logWarn(`Seeded nginx server config for ${site.project} at ${conf} — run \`certbot --nginx -d ${domain.split(" ")[0]}\` to add SSL`);
        }
        return NginxHelper.writeUpstream(path.join(dir, site.project + ".upstream.conf"), site.upstream, site.port);
    }

    /** The deployer's own site, made and loaded through root's helper. Returns what is wrong, or null. */
    static makeDeployerSite(helper: string[], a: { dir: string, name: string, port: number, domain: string, base: string, maxMb: number }): Promise<string | null> {
        return NginxHelper._callHelper(helper, ["deployer", path.resolve(a.dir), a.name, String(a.port), a.domain, a.base, String(a.maxMb)]);
    }

    private static async _callHelper(helper: string[], args: string[]): Promise<string | null> {
        try {
            await execFileAsync(helper[0], [...helper.slice(1), ...args], { timeout: 60_000, maxBuffer: 4 * 1024 * 1024, env: ENV });
            return null;
        } catch (e: any) {
            return String(e?.stderr || e?.message || e).trim().slice(0, 2000) || "failed";
        }
    }

    // Overwrites (atomically) the upstream config file with the current active port.
    // Called by deployer on every activate — this is the only nginx file deployer owns fully.
    // Content is minimal: single `upstream {}` block with one `server` line.
    static writeUpstream(filePath: string, upstreamName: string, port: string): IError | null {
        try {
            const tmp = filePath + ".tmp";
            try { fs.unlinkSync(tmp); } catch {}
            fs.writeFileSync(tmp, fillTemplate(UPSTREAM_TEMPLATE, { UPSTREAM: upstreamName, PORT: port }), "utf-8");
            fs.renameSync(tmp, filePath);   // atomic on POSIX
            return null;
        } catch (e: any) {
            return { code: 48, message: "Failed to write nginx upstream file: " + String(e?.message ?? e), httpStatus: 500 };
        }
    }

    // Seeds the server-block config file from template — ONLY if the file doesn't already exist.
    // If the file is already there, this is a no-op (returns {seeded: false}) — deployer respects
    // whatever devops has done to it (certbot injections, custom locations, extra headers).
    static seedServerConfig(filePath: string, template: string, values: Record<string, string>): { seeded: boolean, error?: IError } {
        if (fs.existsSync(filePath)) {
            return { seeded: false };
        }
        try {
            const content = fillTemplate(template, values);
            const leftover = content.match(/_\{\{[A-Za-z0-9_]+\}\}_/g);
            if (leftover && leftover.length > 0) {
                const unique = [...new Set(leftover)];
                logWarn("Unresolved placeholders in seeded nginx server config " + filePath + ": " + unique.join(", "));
            }
            const tmp = filePath + ".tmp";
            try { fs.unlinkSync(tmp); } catch {}
            fs.writeFileSync(tmp, content, "utf-8");
            fs.renameSync(tmp, filePath);
            return { seeded: true };
        } catch (e: any) {
            return { seeded: false, error: { code: 49, message: "Failed to seed nginx server config: " + String(e?.message ?? e), httpStatus: 500 } };
        }
    }

    // Reload hook — typically ["/usr/bin/sudo", "-n", "/bin/systemctl", "reload", "nginx"].
    // Non-fatal: config files are already committed on disk; a failed reload can be retried
    // manually. Hardened: async (doesn't block event loop), timeout 30s, absolute-path required,
    // minimal env (PATH only) so hook can't slurp our credentials, stderr captured for debugging.
    static async runHook(cmd: string[] | undefined | null): Promise<string | null> {
        if (!Array.isArray(cmd)) return null;
        const filtered = cmd.filter(s => typeof s === "string" && s.length > 0);
        if (filtered.length === 0) return null;

        if (!path.isAbsolute(filtered[0])) {
            const err = "nginx hook command must be an absolute path, got: " + filtered[0];
            logError(err);
            return err;
        }

        try {
            const result = await execFileAsync(filtered[0], filtered.slice(1), {
                timeout: 30_000,
                maxBuffer: 4 * 1024 * 1024,
                env: ENV,
            });
            if (result.stderr) logWarn("nginx hook stderr:", result.stderr);
            return null;
        } catch (e: any) {
            const err = String(e?.stderr || e?.message || e);
            logError("nginx hook failed:", err);
            return err;
        }
    }
}
