import { visibleName } from "./ReviewText";

// What changes in package-lock.json, package by package. `npm ci` installs what "resolved" and "integrity" say, so an
// address or a checksum changed among thousands of lines brings other code under the same name and version.

export interface ILockChange {
    name: string;              // the package; for one inside another, with the way to it
    before: string | null;     // version, or null
    after: string | null;
    notes: string[];
}

export interface ILockChanges {
    changes: ILockChange[];
    more: number;              // left out of `changes`
    warnings: { path: string, text: string }[];
}

const REGISTRY = "registry.npmjs.org";
const FIELDS = ["version", "resolved", "integrity", "name", "link"] as const;

// By path. Lockfiles of npm 7 and later have "packages", older ones a tree of "dependencies".
function packagesOf(lock: any): Map<string, any> {
    const out = new Map<string, any>();
    if (lock?.packages && typeof lock.packages === "object") {
        for (const [p, v] of Object.entries(lock.packages)) if (p.includes("node_modules/") && v && typeof v === "object") out.set(p, v);
        return out;
    }
    const visit = (deps: any, at: string, depth: number) => {
        if (!deps || typeof deps !== "object" || depth > 50) return;
        for (const [name, v] of Object.entries<any>(deps)) {
            if (!v || typeof v !== "object") continue;
            const p = `${at}node_modules/${name}`;
            // Here the address of a git or file dependency stands in "version".
            out.set(p, v.resolved || /^\d/.test(String(v.version)) ? v : { ...v, resolved: v.version });
            visit(v.dependencies, p + "/", depth + 1);
        }
    };
    visit(lock?.dependencies, "", 0);
    return out;
}

const addressOf = (v: any): URL | null => { try { return new URL(String(v.resolved)); } catch { return null; } };
const nameOf = (p: string) => p.slice(p.lastIndexOf("node_modules/") + 13);

function notesOf(p: string, x: any, y: any): string[] {
    if (y.link) return [];
    const notes: string[] = [];
    if (x && x.version === y.version && x.integrity !== y.integrity && (x.integrity || y.integrity)) notes.push("the same version with other content");
    if (y.resolved === undefined) return notes;          // bundled in its parent, or left to the registry of .npmrc
    const url = addressOf(y), from = visibleName(String(y.resolved).slice(0, 200));
    if (!url || !/^https?:$/.test(url.protocol)) return [...notes, `not from a registry: ${from}`];
    if (url.protocol !== "https:") notes.push("downloaded without TLS");
    if (!y.integrity) notes.push("no checksum");
    // …/<name>/-/<file>.tgz: an address of another package installs that one under this name.
    let file = url.pathname;
    try { file = decodeURIComponent(file); } catch { /* as it is */ }
    if ((url.host === REGISTRY || file.includes("/-/")) && !file.includes(`/${typeof y.name === "string" ? y.name : nameOf(p)}/-/`))
        notes.push(`the address is of another package: ${from}`);
    return notes;
}

/**
 * The packages that change, those with something to look at first. Without a lockfile to compare with (`before` is
 * undefined: the first reviewed deploy) only those.
 */
export function lockChanges(before: any, after: any, max = 500): ILockChanges {
    const a = packagesOf(before), b = packagesOf(after);
    const changes: ILockChange[] = [], warnings: { path: string, text: string }[] = [];
    const known = new Set([REGISTRY, ...Array.from(a.values(), v => addressOf(v)?.host ?? "")]);
    const hosts = new Map<string, string[]>();
    const version = (v: any) => v ? visibleName(String(v.version ?? (v.link ? "link to " + v.resolved : "—")).slice(0, 200)) : null;

    for (const p of Array.from(new Set([...a.keys(), ...b.keys()])).sort()) {
        const x = a.get(p), y = b.get(p);
        if (x && y && FIELDS.every(f => x[f] === y[f])) continue;
        const alias = typeof y?.name === "string" && y.name !== nameOf(p) ? ` (${visibleName(y.name)})` : "";
        const name = visibleName(p.replace(/^node_modules\//, "").replace(/\/node_modules\//g, " → ")) + alias;
        const notes = y ? notesOf(p, x, y) : [];
        for (const text of notes) warnings.push({ path: name, text });
        const host = y && !y.link ? addressOf(y)?.host : "";
        if (host && !known.has(host)) {
            const names = hosts.get(host);
            if (names) names.push(name); else hosts.set(host, [name]);
        }
        if (before !== undefined || notes.length) changes.push({ name, before: version(x), after: version(y), notes });
    }
    // Once for each address: with a registry of one's own it is about every package.
    for (const [host, names] of hosts)
        warnings.push({ path: host, text: `${names.slice(0, 3).join(", ")}${names.length > 3 ? ` and ${names.length - 3} more packages come` : names.length > 1 ? " come" : " comes"} from this address, none did before` });
    changes.sort((x, y) => Number(y.notes.length > 0) - Number(x.notes.length > 0));
    return { changes: changes.slice(0, max), more: Math.max(0, changes.length - max), warnings };
}
