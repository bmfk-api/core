// The deployer's journal of who deployed, switched, rolled back or restored what, and when — one
// JSON line per event in <projects_path>/.audit/deploys-YYYY-MM.jsonl (0600). Append-only: nothing
// is rewritten or deleted. Months older than the last three are gzipped (deploys-YYYY-MM.jsonl.gz)
// and kept: the journal is never shortened by the deployer (PCI DSS 10.5.1 wants a year).

import fs from "fs";
import path from "path";
import zlib from "zlib";
import crypto from "crypto";
import { logError } from "../LogService";

export type TDeployAction = "deploy" | "upload" | "review" | "switch" | "rollback" | "restore" | "config";
export type TDeployResult = "ok" | "failed" | "waiting" | "accepted" | "declined";

export interface IDeployEvent {
    at: number;
    project: string;
    action: TDeployAction;
    result: TDeployResult;
    user: string;
    ip?: string | null;
    slot?: string | null;
    live?: boolean | null;          // the deployed slot took the traffic
    version?: string | null;        // package.json "version" of what was deployed or restored
    sha256?: string | null;         // of the uploaded archive
    size?: number | null;
    durationMs?: number;
    detail?: string | null;         // the error, the backup restored, the reviewers…
}

const FILE = /^deploys-(\d{4}-\d{2})\.jsonl(\.gz)?$/;

export class DeployLog {
    static PLAIN_MONTHS = 3;
    // The deployer's journal when this process is a deployer (read by the monitor).
    static current: DeployLog | null = null;

    private compactedFor = "";

    constructor(readonly dir: string) { }

    private static month(at: number) { return new Date(at).toISOString().slice(0, 7); }

    add(e: Omit<IDeployEvent, "at"> & { at?: number }) {
        const event: IDeployEvent = { at: Date.now(), ...e };
        for (const k of Object.keys(event) as (keyof IDeployEvent)[]) if (event[k] === undefined) delete event[k];
        const month = DeployLog.month(event.at);
        try {
            fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 });
            fs.appendFileSync(path.join(this.dir, `deploys-${month}.jsonl`), JSON.stringify(event) + "\n", { encoding: "utf-8", mode: 0o600 });
        } catch (e: any) {
            logError(`Deploy journal: can't write ${this.dir} (${e?.message ?? e}) — event: ${JSON.stringify(event)}`);
        }
        if (this.compactedFor !== month) { this.compactedFor = month; this.compact(event.at); }
    }

    /** Gzips the months before the last PLAIN_MONTHS. Never deletes an event. */
    compact(now = Date.now()) {
        const d = new Date(now);
        const cutoff = DeployLog.month(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() - (DeployLog.PLAIN_MONTHS - 1), 1));
        let names: string[];
        try { names = fs.readdirSync(this.dir); } catch { return; }
        for (const name of names) {
            const m = FILE.exec(name);
            if (!m || m[2] || m[1] >= cutoff) continue;
            const src = path.join(this.dir, name), gz = src + ".gz";
            try {
                if (fs.existsSync(gz)) { logError(`Deploy journal: both ${name} and ${name}.gz exist — left as they are`); continue; }
                fs.writeFileSync(gz + ".tmp", zlib.gzipSync(fs.readFileSync(src)), { mode: 0o600 });
                fs.renameSync(gz + ".tmp", gz);
                fs.unlinkSync(src);
            } catch (e: any) {
                logError(`Deploy journal: can't compress ${name} (${e?.message ?? e})`);
            }
        }
    }

    /** Newest first: events before `before` (epoch ms), of one project, of a set, or all; at most `limit`. */
    list(o: { project?: string, projects?: Set<string>, before?: number, limit?: number } = {}): { events: IDeployEvent[], more: boolean } {
        const limit = Math.min(Math.max(Math.floor(o.limit ?? 100), 1), 1000);
        let names: string[];
        try { names = fs.readdirSync(this.dir).filter(n => FILE.test(n)); } catch { return { events: [], more: false }; }
        names.sort((a, b) => FILE.exec(b)![1].localeCompare(FILE.exec(a)![1]));
        const events: IDeployEvent[] = [];
        for (const name of names) {
            const month = FILE.exec(name)![1];
            if (o.before !== undefined && month > DeployLog.month(o.before)) continue;
            let text: string;
            try {
                const raw = fs.readFileSync(path.join(this.dir, name));
                text = name.endsWith(".gz") ? zlib.gunzipSync(raw).toString("utf-8") : raw.toString("utf-8");
            } catch (e: any) {
                logError(`Deploy journal: can't read ${name} (${e?.message ?? e})`);
                continue;
            }
            const lines = text.split("\n");
            for (let i = lines.length - 1; i >= 0; i--) {
                if (!lines[i]) continue;
                let e: IDeployEvent;
                try { e = JSON.parse(lines[i]); } catch { continue; }
                if (o.project && e.project !== o.project) continue;
                if (o.projects && !o.projects.has(e.project)) continue;
                if (o.before !== undefined && !(e.at < o.before)) continue;
                events.push(e);
                if (events.length > limit) return { events: events.slice(0, limit), more: true };
            }
        }
        return { events, more: false };
    }

    /**
     * Project configs as the deployer loaded them, compared with the last load (also across restarts):
     * a project added, removed, or which settings changed. Config values are never written — only the
     * names of the keys; projects.json keeps a hash per setting to compare with.
     * `unread`: projects whose file is there but can't be used.
     */
    trackProjects(configs: Map<string, Record<string, any>>, unread: ReadonlySet<string> = new Set()) {
        type TSnap = Record<string, { fields: Record<string, string>, config: Record<string, string> }>;
        const file = path.join(this.dir, "projects.json");
        const h = (v: unknown) => crypto.createHash("sha256").update(JSON.stringify(v ?? null)).digest("hex");
        const now: TSnap = {};
        for (const [name, c] of configs) {
            const fields: Record<string, string> = {}, config: Record<string, string> = {};
            for (const k of Object.keys(c)) if (k !== "config") fields[k] = h(c[k]);
            for (const k of Object.keys(c.config ?? {})) config[k] = h(c.config[k]);
            now[name] = { fields, config };
        }
        let before: TSnap | null = null;
        try { before = JSON.parse(fs.readFileSync(file, "utf-8")).projects ?? null; }
        catch (e: any) { if (e?.code !== "ENOENT") logError(`Deploy journal: ${file} can't be read (${e?.message ?? e}) — starting it again`); }

        const diff = (a: Record<string, string>, b: Record<string, string>) => [
            ...Object.keys(b).filter(k => !(k in a)).map(k => `${k} added`),
            ...Object.keys(a).filter(k => !(k in b)).map(k => `${k} removed`),
            ...Object.keys(b).filter(k => k in a && a[k] !== b[k]),
        ];
        if (before) {
            const add = (project: string, detail: string) => this.add({ project, action: "config", result: "ok", user: "project config file", detail });
            for (const name of Object.keys(now)) {
                const was = before[name];
                if (!was) { add(name, "project added"); continue; }
                const fields = diff(was.fields, now[name].fields), config = diff(was.config, now[name].config);
                if (fields.length || config.length)
                    add(name, [fields.length ? "changed: " + fields.join(", ") : "", config.length ? "config: " + config.join(", ") : ""].filter(Boolean).join("; "));
            }
            for (const name of Object.keys(before)) {
                if (now[name]) continue;
                if (unread.has(name)) now[name] = before[name];   // not removed: compared again once its file is repaired
                else add(name, "project removed");
            }
        }
        try {
            fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 });
            fs.writeFileSync(file + ".tmp", JSON.stringify({ version: 1, projects: now }), { mode: 0o600 });
            fs.renameSync(file + ".tmp", file);
        } catch (e: any) {
            logError(`Deploy journal: can't save ${file} (${e?.message ?? e})`);
        }
    }
}
