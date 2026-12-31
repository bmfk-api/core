import fs from "fs";
import os from "os";
import path from "path";
import crypto from "crypto";
import { execFile } from "child_process";
import { promisify } from "util";
import { isSensitive } from "../helper/SensitiveKeys";
import { hideNamed } from "../helper/SecretText";
import { brokenUp, hasInvisible, lookAlikes, visible, visibleName } from "./ReviewText";
import { ILockChange, lockChanges } from "./ReviewLock";

const execFileAsync = promisify(execFile);

export interface IFileChange {
    path: string;
    status: "added" | "removed" | "modified";
    kind: "text" | "binary" | "symlink" | "sensitive" | "large" | "special";
    sizeBefore: number | null;
    sizeAfter: number | null;
    diff?: string;           // unified diff, or a symlink's targets
    truncated?: boolean;
    notes?: string[];        // what to look at, or how the content is shown
}

export interface IDependencyChange { name: string, section: string, before: string | null, after: string | null }

export interface IReviewDiff {
    baseline: { at: number, version: string | null } | null;   // null → first reviewed deploy
    versionBefore: string | null;
    versionAfter: string | null;
    dependencies: IDependencyChange[];
    lock: { changes: ILockChange[], more: number };
    files: IFileChange[];
    unchanged: number;
    /** What the reviewer can't see here, by reason: shown next to the decision. */
    hidden: { why: string, paths: string[], more: number }[];
    /** What deserves a closer look: shown next to the decision. */
    warnings: { path: string, text: string }[];
    moreWarnings: number;
}

interface IEntry { kind: "file" | "symlink" | "special", size: number, hash: string, target?: string }

const JSON_LIMIT = 32 * 1024 * 1024;

// What changes between the last deployed archive and the one waiting for review. Both are the RAW
// archives — deployed folders have config values (secrets) substituted and are never read here.
//
// The uploader decides what is in the archive, the reviewer relies on this view: nothing may be missing from it
// without saying so. Code is text whatever its name, size or bytes; what can't be shown is listed in `hidden`.
export class ReviewDiff {
    static MAX_ARCHIVE_BYTES = 200 * 1024 * 1024;
    static MAX_FILES = 100_000;                  // in an archive
    static MAX_CHANGES = 3000;                   // listed
    static MAX_TEXT_FILE = 8 * 1024 * 1024;      // compared line by line
    static MAX_FILE_DIFF = 500 * 1024;
    static MAX_TOTAL_DIFF = 8 * 1024 * 1024;
    static DIFF_TIMEOUT_MS = 15_000;

    // Listed, never shown: the page must not become a way to read credentials.
    static SENSITIVE = [/\.(pem|key|p12|pfx|jks|keystore)$/i, /(^|\/)id_(rsa|dsa|ecdsa|ed25519)$/i, /(^|\/)\.netrc$/i];
    // Code runs whatever it is called, so it is always shown.
    static CODE = /\.(?:[cm]?[jt]sx?|vue|svelte|html?|sh|bash|sql|py|rb|php|pl)$/i;
    // Shown without their values: which settings change matters — .npmrc decides where packages come from.
    static SETTINGS = /(^|\/)(?:[^/]*\.env(\.[^/]*)?|\.npmrc)$/i;
    // Data of this name is listed only, code is shown without the values of its passwords and keys.
    static CREDENTIALS = /(^|\/)(credentials|secrets?)(\.[a-z]+)?$/i;
    // Text whatever bytes they hold: Node runs a script with a NUL byte in a comment like any other.
    static TEXT = /\.(?:[cm]?[jt]sx?|json[5c]?|html?|css|s[ac]ss|less|sql|sh|bash|zsh|ya?ml|toml|ini|conf|cfg|properties|mdx?|txt|xml|svg|vue|svelte|py|rb|php|pl|graphql|gql|proto|ejs|hbs|njk|pug|csv|map|lock|patch)$|(?:^|\/)(?:Dockerfile|Makefile|Procfile|\.[a-z-]+(?:rc|ignore|config))$/i;

    private static cache = new Map<string, IReviewDiff>();
    // Hidden values are told apart by a code that means nothing outside this process.
    private static readonly key = crypto.randomBytes(32);

    static async compute(baseline: string | null, pending: string): Promise<IReviewDiff> {
        const key = `${baseline ? await ReviewDiff.sha(baseline) : "-"}:${await ReviewDiff.sha(pending)}`;
        const hit = ReviewDiff.cache.get(key);
        if (hit) return hit;

        const tmp = await fs.promises.mkdtemp(path.join(os.tmpdir(), "review-diff-"));
        try {
            await fs.promises.chmod(tmp, 0o700);
            for (const f of [baseline, pending])
                if (f && (await fs.promises.stat(f)).size > ReviewDiff.MAX_ARCHIVE_BYTES)
                    throw new Error(`archive is larger than ${ReviewDiff.MAX_ARCHIVE_BYTES / 1048576} MB — too large to compare`);

            const before = path.join(tmp, "a"), after = path.join(tmp, "b");
            await fs.promises.mkdir(before); await fs.promises.mkdir(after);
            if (baseline) await execFileAsync("tar", ["-xzf", baseline, "-C", before]);
            await execFileAsync("tar", ["-xzf", pending, "-C", after]);

            const a = baseline ? await ReviewDiff.walk(before) : new Map<string, IEntry>();
            const b = await ReviewDiff.walk(after);
            const result = await ReviewDiff.compare(before, after, a, b, tmp, !!baseline);
            result.baseline = baseline ? { at: (await fs.promises.stat(baseline)).mtimeMs, version: result.versionBefore } : null;

            ReviewDiff.cache.set(key, result);
            if (ReviewDiff.cache.size > 3) ReviewDiff.cache.delete(ReviewDiff.cache.keys().next().value!);
            return result;
        } finally {
            await fs.promises.rm(tmp, { recursive: true, force: true }).catch(() => {});
        }
    }

    private static sha(file: string): Promise<string> {
        return new Promise((resolve, reject) => {
            const h = crypto.createHash("sha256");
            fs.createReadStream(file).on("data", d => h.update(d)).on("error", reject).on("end", () => resolve(h.digest("hex")));
        });
    }

    // Files, symlinks and what is neither (a pipe, a device) by relative path. Symlinks are recorded, never followed.
    private static async walk(root: string): Promise<Map<string, IEntry>> {
        const out = new Map<string, IEntry>();
        const visit = async (dir: string) => {
            for (const d of await fs.promises.readdir(dir, { withFileTypes: true })) {
                const abs = path.join(dir, d.name);
                const rel = path.relative(root, abs).split(path.sep).join("/");
                if (d.isDirectory()) { await visit(abs); continue; }
                if (out.size >= ReviewDiff.MAX_FILES) throw new Error(`more than ${ReviewDiff.MAX_FILES} files — too many to compare`);
                if (d.isSymbolicLink()) {
                    const target = await fs.promises.readlink(abs);
                    out.set(rel, { kind: "symlink", size: 0, hash: "link:" + target, target });
                } else if (d.isFile()) {
                    out.set(rel, { kind: "file", size: (await fs.promises.stat(abs)).size, hash: await ReviewDiff.sha(abs) });
                } else out.set(rel, { kind: "special", size: 0, hash: "special" });
            }
        };
        await visit(root);
        return out;
    }

    private static isText(name: string, buf: Buffer): boolean {
        return ReviewDiff.TEXT.test(name) || buf.subarray(0, 2).toString("latin1") === "#!" || !buf.subarray(0, 8192).includes(0);
    }

    private static async compare(beforeRoot: string, afterRoot: string, a: Map<string, IEntry>, b: Map<string, IEntry>, tmp: string, compared: boolean): Promise<IReviewDiff> {
        const files: IFileChange[] = [];
        const hidden = new Map<string, string[]>();
        const warnings: { path: string, text: string }[] = [];
        const hide = (why: string, p: string) => { const l = hidden.get(why); if (l) l.push(p); else hidden.set(why, [p]); };
        let budget = ReviewDiff.MAX_TOTAL_DIFF;

        const all = Array.from(new Set([...a.keys(), ...b.keys()])).sort();
        const changed = all.filter(p => a.get(p)?.hash !== b.get(p)?.hash || a.get(p)?.kind !== b.get(p)?.kind);
        for (const p of changed.slice(ReviewDiff.MAX_CHANGES)) hide("not in the list of files: there are too many", visibleName(p));
        // What takes the most room and says the least comes last, so it can't use up the room of the code.
        const order = (p: string) => /(^|\/)(package-lock|npm-shrinkwrap)\.json$|\.(map|lock|svg|csv)$/i.test(p) ? 1 : 0;
        for (const p of changed.slice(0, ReviewDiff.MAX_CHANGES).sort((x, y) => order(x) - order(y))) {
            const x = a.get(p), y = b.get(p), name = visibleName(p);
            const change: IFileChange = {
                path: name,
                status: !x ? "added" : !y ? "removed" : "modified",
                kind: "text",
                sizeBefore: x ? x.size : null,
                sizeAfter: y ? y.size : null,
            };
            files.push(change);
            if (name !== p) warnings.push({ path: name, text: "the file name has invisible characters" });
            if (x?.kind === "special" || y?.kind === "special") {
                change.kind = "special";
                hide("not regular files", name);
            } else if (x?.kind === "symlink" || y?.kind === "symlink") {
                change.kind = "symlink";
                change.diff = `${x?.target ? "- → " + visibleName(x.target) + "\n" : ""}${y?.target ? "+ → " + visibleName(y.target) + "\n" : ""}`;
            } else if (ReviewDiff.SENSITIVE.some(re => re.test(p)) || (ReviewDiff.CREDENTIALS.test(p) && !ReviewDiff.CODE.test(p))) {
                change.kind = "sensitive";
                hide("may hold credentials", name);
            } else if (Math.max(x?.size ?? 0, y?.size ?? 0) > Math.min(ReviewDiff.MAX_TEXT_FILE, ReviewDiff.isSettings(p) ? 512 * 1024 : Infinity)) {
                change.kind = "large";
                hide("too large to compare", name);
            } else {
                const ba = x ? await fs.promises.readFile(path.join(beforeRoot, p)) : null, bb = y ? await fs.promises.readFile(path.join(afterRoot, p)) : null;
                if ((ba && !ReviewDiff.isText(p, ba)) || (bb && !ReviewDiff.isText(p, bb))) {
                    change.kind = "binary";
                    hide("binary", name);
                } else if (budget <= 0) {
                    change.truncated = true;
                    hide("left out: the comparison is too long", name);
                } else {
                    const room = Math.min(ReviewDiff.MAX_FILE_DIFF, budget);
                    const d = await ReviewDiff.textDiff(p, name, ba, bb, tmp, room);
                    if (d === null) {
                        change.kind = "large";
                        hide("too large to compare", name);
                        continue;
                    }
                    budget = d.cut && room === budget ? 0 : budget - d.text.length;
                    if (d.cut) { change.truncated = true; hide("cut short", name); }
                    change.diff = d.text;
                    if (d.masked) hide("without their values", name);
                    if (d.notes.length || d.warnings.length) change.notes = [...d.warnings, ...d.notes];
                    for (const text of d.warnings) warnings.push({ path: name, text });
                }
            }
        }
        files.sort((x, y) => x.path < y.path ? -1 : 1);

        const pkgA = ReviewDiff.readJson(path.join(beforeRoot, "package.json"));
        const pkgB = ReviewDiff.readJson(path.join(afterRoot, "package.json"));
        const dependencies: IDependencyChange[] = [];
        for (const section of ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies"]) {
            const da = pkgA?.[section] ?? {}, db = pkgB?.[section] ?? {};
            for (const name of Array.from(new Set([...Object.keys(da), ...Object.keys(db)])).sort()) {
                const before = typeof da[name] === "string" ? da[name] : null, after = typeof db[name] === "string" ? db[name] : null;
                if (before !== after) dependencies.push({ name: visibleName(name), section, before: before && visibleName(before), after: after && visibleName(after) });
            }
        }
        const lockfile = ReviewDiff.lockfile(afterRoot);
        const lock = lockChanges(compared ? ReviewDiff.lockfile(beforeRoot).lock : undefined, lockfile.lock);
        if (lockfile.lock === null && lockfile.file) warnings.push({ path: lockfile.file, text: "not a readable lockfile: the packages npm installs can't be compared" });
        for (const w of lock.warnings) warnings.push(w);

        const version = (pkg: any) => typeof pkg?.version === "string" ? visibleName(pkg.version.slice(0, 100)) : null;
        const unseen = Array.from(hidden, ([why, paths]) => ({ why, paths: paths.slice(0, 20), more: Math.max(0, paths.length - 20) }));
        if (lock.more) unseen.push({ why: "packages of the lockfile left out of the list", paths: [], more: lock.more });
        return {
            baseline: null, versionBefore: version(pkgA), versionAfter: version(pkgB),
            dependencies, lock: { changes: lock.changes, more: lock.more }, files, unchanged: all.length - changed.length, hidden: unseen,
            warnings: warnings.slice(0, 200), moreWarnings: Math.max(0, warnings.length - 200),
        };
    }

    private static isSettings(p: string): boolean { return ReviewDiff.SETTINGS.test(p) && !ReviewDiff.CODE.test(p); }

    // As much of the text as there is room for: to the end of a line, unless that leaves out most of it.
    private static fit(text: string, room: number): string {
        if (text.length <= room) return text;
        const line = text.lastIndexOf("\n", room - 1);
        return text.slice(0, line > room / 2 ? line + 1 : room);
    }

    // The diff of one text file as the page shows it, or null when comparing takes too long. `cut`: there was no room for
    // all of it; `masked`: a value that changes isn't shown. The warnings are about the whole diff.
    private static async textDiff(p: string, name: string, before: Buffer | null, after: Buffer | null, tmp: string, room: number)
        : Promise<{ text: string, cut: boolean, masked: boolean, warnings: string[], notes: string[] } | null> {
        const notes: string[] = [], warnings: string[] = [];
        const settings = ReviewDiff.isSettings(p), credentials = ReviewDiff.CREDENTIALS.test(p);
        const [a, b] = [before, after].map(buf => {
            if (!buf) return null;
            const raw = buf.toString("utf-8");
            return settings ? ReviewDiff.withoutValues(raw, /npmrc$/i.test(p)) : credentials ? hideNamed(raw) : raw;
        });
        if (settings) notes.push("values are hidden: another code in <hidden …> means another value");
        if (credentials) notes.push("passwords and keys are hidden");
        // A minified file is one line: broken up, its diff is the statements that change instead of the whole file twice.
        const [sa, sb] = [a, b].map(s => s && brokenUp(s));
        if (sa !== a || sb !== b) notes.push("long lines are broken up for this view");

        const raw = await ReviewDiff.unified(sa, sb, name, tmp);
        if (raw === null) return null;
        const lines = raw.split("\n").slice(2), mark = settings ? "<hidden" : "<REDACTED>";
        if (lines.some(l => l[0] === "+" && hasInvisible(l.endsWith("\r") ? l.slice(0, -1) : l))) warnings.push("invisible characters, shown as ⟦U+…⟧");
        if (!raw && before && after) warnings.push(credentials ? "a hidden password or key changes" : "only bytes that aren't valid text change");
        if (ReviewDiff.CODE.test(p)) {
            const words = lookAlikes(raw);
            if (words.length) warnings.push(`letters of two alphabets in one word: ${words.join(", ")}`);
        }
        const masked = (settings || credentials) && (!raw || lines.some(l => /[+-]/.test(l[0] ?? "") && l.includes(mark)));
        const text = visible(ReviewDiff.fit(raw, room));
        return { text: ReviewDiff.fit(text, room), cut: raw.length > room || text.length > room, masked, warnings, notes };
    }

    // NAME=value lines of .env and .npmrc, commented out or not. The names, placeholders, numbers and switches are shown;
    // so are the values of .npmrc that aren't credentials (the registry). A line of another kind is hidden whole.
    private static withoutValues(text: string, npmrc: boolean): string {
        return text.split("\n").map(line => {
            const eq = line.indexOf("="), end = line.endsWith("\r") ? "\r" : "";
            if (eq < 0) return /^(?:[#;]|$)/.test(line.trimStart()) ? line : `<hidden ${ReviewDiff.code(line)}>${end}`;
            const name = line.slice(0, eq), value = line.slice(eq + 1).trim();
            const last = name.trimEnd().split(/[\s#;:]/).pop()!.replace(/^_/, "");
            const secret = isSensitive(last, value) || (npmrc && /^(?:auth|authtoken|username|email|cert|key)$/i.test(last));
            const placeholder = /^["']?(?:_\{\{\w+\}\}_|\$\{\w+\})?["']?$/.test(value);
            if (placeholder || (!secret && (npmrc || /^["']?(?:\d{1,9}|true|false)["']?$/i.test(value))))
                return `${name}=${value.replace(/\/\/[^/@\s]+@/g, "//<hidden>@")}${end}`;
            return `${name}=<hidden ${ReviewDiff.code(value)}>${end}`;
        }).join("\n");
    }

    private static code(value: string): string {
        return crypto.createHmac("sha256", ReviewDiff.key).update(value).digest("hex").slice(0, 6);
    }

    // npm takes npm-shrinkwrap.json before package-lock.json.
    private static lockfile(root: string): { file: string | null, lock: any } {
        const file = ["npm-shrinkwrap.json", "package-lock.json"].find(f => fs.lstatSync(path.join(root, f), { throwIfNoEntry: false })) ?? null;
        return { file, lock: file && ReviewDiff.readJson(path.join(root, file)) };
    }

    private static readJson(file: string): any {
        try {
            const s = fs.lstatSync(file);
            const v = s.isFile() && s.size <= JSON_LIMIT ? JSON.parse(fs.readFileSync(file, "utf-8").replace(/^\ufeff/, "")) : null;
            return v && typeof v === "object" ? v : null;
        } catch { return null; }
    }

    // `diff -u` with clean labels; exit code 1 just means "files differ". `-a`: text, whatever bytes are in it.
    private static async unified(a: string | null, b: string | null, name: string, tmp: string): Promise<string | null> {
        // Nothing to compare with: every line, as `diff` prints it (a first deploy has thousands of such files).
        if (a === null || b === null) {
            const text = (a ?? b)!, mark = a === null ? "+" : "-";
            if (!text) return "";
            const lines = text.split("\n"), open = lines[lines.length - 1] !== "";
            if (!open) lines.pop();
            const range = (s: string | null) => s === null ? "0,0" : lines.length === 1 ? "1" : `1,${lines.length}`;
            return `--- ${a === null ? "/dev/null" : "a/" + name}\n+++ ${b === null ? "/dev/null" : "b/" + name}\n@@ -${range(a)} +${range(b)} @@\n`
                + lines.map(l => mark + l).join("\n") + (open ? "\n\\ No newline at end of file\n" : "\n");
        }
        const fa = path.join(tmp, "before"), fb = path.join(tmp, "after");
        await fs.promises.writeFile(fa, a, { mode: 0o600 });
        await fs.promises.writeFile(fb, b, { mode: 0o600 });
        try {
            const { stdout } = await execFileAsync("diff", ["-a", "-u", "--label", "a/" + name, "--label", "b/" + name, fa, fb],
                { maxBuffer: 64 * 1024 * 1024, timeout: ReviewDiff.DIFF_TIMEOUT_MS });
            return stdout;
        } catch (e: any) {
            if (e?.code === 1 && typeof e.stdout === "string") return e.stdout;
            if (e?.killed || e?.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") return null;
            throw e;
        }
    }
}
