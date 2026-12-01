// A small JSON file only the service user may read (0600), next to the monitor's 2FA store: read
// again whenever it changes on disk (an operator may edit or delete it), written atomically.

import fs from "fs";
import path from "path";
import { logError, logWarn } from "../LogService";

export class PrivateJsonFile<T> {
    private stamp = "";
    private data: T;

    constructor(private readonly file: string | null, private readonly empty: () => T, private readonly parse: (raw: any) => T) {
        this.data = empty();
    }

    /** The current content; re-read when the file changed since the last call. */
    get(): T {
        if (!this.file) return this.data;
        let st: fs.Stats;
        try { st = fs.statSync(this.file); }
        catch (e: any) {
            if (e?.code === "ENOENT" && this.stamp !== "missing") { this.data = this.empty(); this.stamp = "missing"; }
            return this.data;
        }
        const stamp = `${st.mtimeMs}:${st.size}`;
        if (stamp === this.stamp) return this.data;
        try {
            this.data = this.parse(JSON.parse(fs.readFileSync(this.file, "utf-8")));
            this.stamp = stamp;
            if (st.mode & 0o077) logWarn(`${this.file} is readable by other users — chmod 600 it`);
        } catch (e: any) {
            // A broken edit keeps what was in force; the reason is logged once per change.
            this.stamp = stamp;
            logError(`${this.file}: not valid (${e?.message ?? e}) — change ignored`);
        }
        return this.data;
    }

    /** Writes the new content; false when it couldn't be saved (the change is then not applied). */
    set(next: T): boolean {
        if (!this.file) { this.data = next; return true; }
        try {
            fs.mkdirSync(path.dirname(this.file), { recursive: true, mode: 0o700 });
            const tmp = this.file + ".tmp";
            fs.writeFileSync(tmp, JSON.stringify(next, null, 2), { encoding: "utf-8", mode: 0o600 });
            fs.renameSync(tmp, this.file);
            const st = fs.statSync(this.file);
            this.data = next;
            this.stamp = `${st.mtimeMs}:${st.size}`;
            return true;
        } catch (e: any) {
            logError(`${this.file}: can't save (${e?.message ?? e})`);
            return false;
        }
    }
}
