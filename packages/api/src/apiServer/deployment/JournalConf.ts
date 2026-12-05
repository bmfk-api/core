import fs from "fs";
import path from "path";

// journald's settings, as systemd reads them: journald.conf, then the drop-ins (journald.conf.d/*.conf) in name order,
// a later one winning. The deployer and its projects log there under systemd, so these are their logs' rotation.

export const JOURNALD_DROPIN = "/etc/systemd/journald.conf.d/50-bmfk.conf";

export interface IJournaldLimits { maxFileSize: string; maxUse: string; maxFileSec: string; retention: string }
export const JOURNALD_DEFAULTS: IJournaldLimits = { maxFileSize: "100M", maxUse: "2G", maxFileSec: "1day", retention: "90day" };

/** The drop-in deployer-init writes: kept on disk, rotated by size and by day, bounded in total and in age. */
export function journaldDropIn(l: IJournaldLimits): string {
    return `# bmfk deployer-init: the logs of the deployer and its projects (systemd journal).
# Ship them off the server for the long run (PCI DSS 10.5.1: a year): see bmfk.net/docs/deployer-guide
[Journal]
Storage=persistent
SystemMaxFileSize=${l.maxFileSize}
MaxFileSec=${l.maxFileSec}
SystemMaxUse=${l.maxUse}
${l.retention ? `MaxRetentionSec=${l.retention}` : "#MaxRetentionSec="}
`;
}

/** `100M`, `2G`, `500K`, `1T`: a journald size. */
export const sizeProblem = (v: string) => /^\d+(\.\d+)?[KMGT]$/.test(v) ? null : "a size like 100M or 2G";
/** `1day`, `90day`, `2week`, `1month`, `1year`; empty for none. */
export const spanProblem = (v: string) => !v || /^\d+\s*(s|min|h|day|week|month|year)s?$/.test(v) ? null : "a time like 1day, 90day, 1year (empty = none)";

/** The [Journal] settings in force: journald.conf, then its drop-ins in name order. */
export function journaldSettings(read: (p: string) => string | null, list: (dir: string) => string[]): Record<string, string> {
    const out: Record<string, string> = {};
    const take = (text: string | null) => {
        let inJournal = false;
        for (const raw of (text ?? "").split("\n")) {
            const line = raw.trim();
            if (/^\[.*\]$/.test(line)) { inJournal = line === "[Journal]"; continue; }
            const m = inJournal && line.match(/^([A-Za-z]+)\s*=\s*(.*)$/);
            if (m) out[m[1]] = m[2].trim();
        }
    };
    take(read("/etc/systemd/journald.conf"));
    const files: string[] = [];
    for (const dir of ["/usr/lib/systemd/journald.conf.d", "/etc/systemd/journald.conf.d"])
        for (const f of list(dir)) if (f.endsWith(".conf")) files.push(path.join(dir, f));
    // A file in /etc overrides one of the same name in /usr/lib; all in name order.
    const byName = new Map(files.map(f => [path.basename(f), f]));
    for (const name of [...byName.keys()].sort()) take(read(byName.get(name)!));
    return out;
}

export const realList = (dir: string) => { try { return fs.readdirSync(dir); } catch { return []; } };
