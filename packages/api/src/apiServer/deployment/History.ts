import { Http } from "../http/Http";
import { ErrorUtils } from "../structures/DefaultErrors";
import { resolveConfig, IDeployerConfig } from "./resolveConfig";
import { deployerHeaders } from "./cliCommon";
import type { IDeployEvent } from "./DeployLog";

/**
 * `bmfk history [config] [--all] [-n N]` — the deployer's journal (pckg/history), newest first:
 * who deployed, switched, rolled back or restored what, and when. The project of the config by
 * default; --all for every project.
 */
export async function History(args: string[]): Promise<void> {
    let config: string | undefined, all = false, limit = 30;
    for (let i = 0; i < args.length; i++) {
        const a = args[i];
        if (a === "--all") all = true;
        else if (a === "-n" || a === "--limit") {
            limit = Number(args[++i]);
            if (!Number.isInteger(limit) || limit < 1 || limit > 1000) throw new Error("-n takes a number from 1 to 1000");
        }
        else if (a.startsWith("-")) throw new Error(`Unknown option ${a}. Usage: bmfk history [config.json] [--all] [-n N]`);
        else if (config) throw new Error(`Config path specified twice ("${config}" and "${a}").`);
        else config = a;
    }
    const opt: IDeployerConfig = await resolveConfig(config);
    if (!/\/add\/?$/.test(opt.host)) throw new Error(`Cannot derive the history URL from host "${opt.host}" — make sure "host" ends with /add.`);
    const url = opt.host.replace(/\/add\/?$/, "/history");

    const body = { ...(all ? {} : { name: opt.name }), limit };
    const response = await Http.post(url, body, { headers: deployerHeaders(opt, url, body), timeoutMs: 15_000, retry: { enabled: false } });

    const useColor = process.stdout.isTTY && !process.env.NO_COLOR;
    const c = (code: string, t: string) => useColor ? `\x1b[${code}m${t}\x1b[0m` : t;
    const red = (t: string) => c("31", t), green = (t: string) => c("32", t), yellow = (t: string) => c("33", t), dim = (t: string) => c("2", t), bold = (t: string) => c("1", t);

    if (!response.ok) {
        console.error(red(bold("✗ HISTORY FAILED")) + "  " + (response.status ? `HTTP ${response.status}` : "network error"));
        process.exit(1);
    }
    const data: any = response.data;
    const appError = ErrorUtils.isError(data?.error) ? data.error : null;
    if (appError) {
        console.error(red(bold("✗ HISTORY REJECTED BY SERVER")) + "  " + appError.message);
        process.exit(1);
    }

    const events: IDeployEvent[] = data?.data?.events ?? [];
    console.log("\n" + bold(all ? "Deploy journal — all projects" : `Deploy journal — ${opt.name}`));
    if (!events.length) { console.log(dim("  nothing yet")); return; }
    const pad = (n: number) => String(n).padStart(2, "0");
    const when = (at: number) => { const d = new Date(at); return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`; };
    const mark = (r: string) => r === "ok" || r === "accepted" ? green(r) : r === "failed" || r === "declined" ? red(r) : yellow(r);
    for (const e of events) {
        const what = [e.action, e.slot, e.version ? "v" + e.version : null].filter(Boolean).join(" ");
        console.log(`  ${dim(when(e.at))}  ${all ? bold(e.project.padEnd(20)) + " " : ""}${what.padEnd(22)} ${mark(e.result).padEnd(useColor ? 17 : 8)} ${e.user}${e.ip ? dim(" from " + e.ip) : ""}`);
        if (e.detail) console.log(`  ${" ".repeat(16)}  ${dim(e.detail)}`);
    }
    if (data?.data?.more) console.log(dim(`  … older entries: -n ${Math.min(limit * 2, 1000)}`));
    console.log("");
}
