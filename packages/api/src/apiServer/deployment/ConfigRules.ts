// Rules and builders shared by the CLI wizards and the config generator on the website. No Node
// imports: the site bundles this file and runs it in the browser. Tests check what it builds
// against the deployer's and the access file's own validation.

export const PROJECT_NAME = /^[a-z0-9][a-z0-9._-]{0,99}$/;

export function projectNameProblem(name: unknown): string | null {
    if (typeof name !== "string" || name.length === 0) return "the project has no \"name\"";
    if (!PROJECT_NAME.test(name))
        return `project name "${name}" is not allowed — lowercase letters, digits, ".", "_" and "-" only, starting with a letter or digit, up to 100 characters (e.g. "api.gateway.example.com")`;
    return null;
}

// PCI DSS v4.0 (8.3.6) wants 12 characters.
export const MIN_PASSWORD_LENGTH = 12;

export function passwordProblem(password: string): string | null {
    if (!password || !password.trim()) return "the password is empty";
    if (password.length < MIN_PASSWORD_LENGTH) return `at least ${MIN_PASSWORD_LENGTH} characters`;
    return null;
}

/** Monitor and documentation logins: ":" separates the realm in sessions and 2FA records. */
export function accessLoginProblem(login: string): string | null {
    if (!login.trim()) return "required";
    return login.includes(":") ? "no \":\" in logins" : null;
}

/** Deployer users and reviewers. */
export function deployerLoginProblem(login: string): string | null {
    return /^[A-Za-z0-9._@-]{1,64}$/.test(login) ? null : "letters, digits, \".\", \"_\", \"-\", \"@\" only";
}

/** The deployer's upload URL: https (http only to this machine, through an SSH tunnel), ending in /pckg/add. */
export function deployUrlProblem(url: string): string | null {
    let u: URL;
    try { u = new URL(url); } catch { return "not a URL"; }
    if (!/\/pckg\/add\/?$/.test(u.pathname)) return "must end with /pckg/add";
    const local = ["localhost", "127.0.0.1", "[::1]"].includes(u.hostname);
    return u.protocol === "https:" || (u.protocol === "http:" && local) ? null : "must be https (http only to localhost)";
}

export const MONITOR_ROLES = { admin: "everything", it: "dashboard and logs", analytic: "dashboard only" } as const;
export type TMonitorRoleName = keyof typeof MONITOR_ROLES;

// ---- scrypt hashes: scrypt$<N>$<r>$<p>$<salt base64>$<hash base64>, as PasswordHash writes them ----

export const SCRYPT = { N: 16384, r: 8, p: 1, dkLen: 32 } as const;
export type TScrypt = (password: Uint8Array, salt: Uint8Array, o: { N: number, r: number, p: number, dkLen: number }) => Promise<Uint8Array>;

export function toBase64(bytes: Uint8Array): string {
    let s = "";
    for (const b of bytes) s += String.fromCharCode(b);
    return btoa(s);
}

/** A PasswordHash-compatible hash, with the scrypt implementation of the environment (Node or browser). */
export async function scryptHash(scrypt: TScrypt, secret: string, salt: Uint8Array): Promise<string> {
    const key = await scrypt(new TextEncoder().encode(secret), salt, SCRYPT);
    return `scrypt$${SCRYPT.N}$${SCRYPT.r}$${SCRYPT.p}$${toBase64(salt)}$${toBase64(key)}`;
}

// ---- the "systemd" block of a project config ("runner": "systemd") ----

export interface IUnitSettings {
    // Extra node flags, one per entry: ["--max-old-space-size=512"].
    node_args?: string[];
    // Extra environment of the process.
    env?: Record<string, string>;
    // Memory limits: above memory_high the app is slowed down and pushed to free memory (MemoryHigh);
    // at memory_max it is killed and systemd starts it again (MemoryMax). "512M", "2G".
    memory_high?: string;
    memory_max?: string;
    // Seconds between SIGTERM and SIGKILL on stop/restart. Default 15.
    stop_timeout?: number;
    // Filesystem sandbox (read-only system and home, private /tmp; the deploy and data folders stay
    // writable). Default true. Needs user namespaces; turn off only where the kernel forbids them.
    sandbox?: boolean;
    // On top of the sandbox: the process doesn't see the other projects, the deployer, the home folder and the user's
    // systemd at all, not even to read. Default false.
    isolate?: boolean;
}

const NODE_ARG = /^--[a-z0-9][a-z0-9-]*(=[A-Za-z0-9._:\/,+=@-]*)?$/;
const ENV_KEY = /^[A-Za-z_][A-Za-z0-9_]*$/;
const ENV_VALUE = /^[^\x00-\x1f\x7f"\\%$]*$/;
const MEMORY = /^[1-9][0-9]*[KMGT]?$/;
// Set by the deployer itself; a project can't override them.
const RESERVED_ENV = new Set(["BMFK_UNIT", "BMFK_RUNNER", "BMFK_CONTROL_SOCKET"]);

// "512M" → bytes; null when not a size.
export function memoryBytes(v: unknown): number | null {
    if (typeof v !== "string" || !MEMORY.test(v)) return null;
    const unit = v.slice(-1), mul = { K: 1024, M: 1024 ** 2, G: 1024 ** 3, T: 1024 ** 4 }[unit];
    return mul ? Number(v.slice(0, -1)) * mul : Number(v);
}

// Problems with the "systemd" block of a project config, worded for the operator. Empty = fine.
export function settingsProblems(s: unknown): string[] {
    if (s === undefined || s === null) return [];
    if (typeof s !== "object" || Array.isArray(s)) return ['"systemd" must be an object'];
    const o = s as Record<string, unknown>, out: string[] = [];
    const known = new Set(["node_args", "env", "memory_high", "memory_max", "stop_timeout", "sandbox", "isolate"]);
    for (const k of Object.keys(o)) if (!known.has(k)) out.push(`systemd.${k} is not a known setting`);
    if (o.node_args !== undefined) {
        if (!Array.isArray(o.node_args)) out.push("systemd.node_args must be a list of flags");
        else for (const a of o.node_args)
            if (typeof a !== "string" || (a !== "" && !NODE_ARG.test(a)))
                out.push(`systemd.node_args: ${JSON.stringify(a)} is not allowed — one "--flag" or "--flag=value" per entry, no spaces or quotes`);
    }
    if (o.env !== undefined) {
        if (typeof o.env !== "object" || o.env === null || Array.isArray(o.env)) out.push("systemd.env must be an object");
        else for (const [k, v] of Object.entries(o.env)) {
            if (!ENV_KEY.test(k)) out.push(`systemd.env: "${k}" is not a valid variable name`);
            else if (RESERVED_ENV.has(k)) out.push(`systemd.env: ${k} is set by the deployer`);
            if (typeof v !== "string" || !ENV_VALUE.test(v))
                out.push(`systemd.env.${k}: must be text without quotes, backslashes, "%", "$" or control characters`);
        }
    }
    for (const k of ["memory_high", "memory_max"] as const)
        if (o[k] !== undefined && (typeof o[k] !== "string" || !MEMORY.test(o[k] as string)))
            out.push(`systemd.${k}: ${JSON.stringify(o[k])} — a size such as "512M" or "2G"`);
    const high = memoryBytes(o.memory_high), max = memoryBytes(o.memory_max);
    if (high !== null && max !== null && high >= max)
        out.push(`systemd.memory_high (${o.memory_high}) must be below memory_max (${o.memory_max})`);
    if (o.stop_timeout !== undefined && (typeof o.stop_timeout !== "number" || !Number.isInteger(o.stop_timeout) || o.stop_timeout < 1 || o.stop_timeout > 600))
        out.push("systemd.stop_timeout: whole seconds, 1–600");
    for (const k of ["sandbox", "isolate"] as const)
        if (o[k] !== undefined && typeof o[k] !== "boolean") out.push(`systemd.${k}: true or false`);
    if (o.isolate === true && o.sandbox === false) out.push("systemd.isolate needs the sandbox: leave out \"sandbox\": false");
    return out;
}

// ---- project: the config for the deployer and the deploy.json for the machine that deploys ----

export interface IProjectAnswers {
    name: string;
    description?: string;
    destination: string;
    kind: "service" | "static";             // a Node service, or files only (a site)
    runner?: "systemd" | "pm2";             // what runs a service; default pm2
    systemd?: IUnitSettings;                // with runner systemd; empty fields are left out
    omitDev?: boolean;
    migrate?: boolean;
    backup?: boolean;
    pm2Attributes?: string[];
    liveness?: string;
    email?: string[];
    configKeys?: string[];                  // _{{KEY}}_ placeholders; values are filled in on the server
    secrets?: boolean;                      // keep config values in a secrets file outside the code
    bluegreen?: { bluePort: string, greenPort: string, onSwitch: string[] };
    nginx?: { configDir: string, domain?: string };
    monitorUrl?: string;                    // the monitor page the deployer's hub opens
    deployers: string[];                    // setup.json users (can_deploy) who may deploy it; empty = nobody
    allowedIps?: string[];                  // addresses that may deploy it, on top of setup.json allowed_ips
    reviewers?: string[];                   // setup.json users (can_review) who approve each deploy; empty = no review
    review?: { mode: "any" | "all", ttl_hours?: number };
    host: string;                           // deployer upload URL, …/pckg/add
    login: string;                          // deployer user in setup.json
}

export function buildProject(a: IProjectAnswers, s: { token: string, tokenHash: string, privateKey: string })
    : { project: Record<string, unknown>, deploy: Record<string, unknown> } {
    const service = a.kind === "service";
    const runner = service ? a.runner ?? "pm2" : "none";
    const systemd = runner === "systemd" ? Object.fromEntries(Object.entries(a.systemd ?? {}).filter(([, v]) =>
        v !== undefined && v !== "" && !(Array.isArray(v) && !v.length) && !(typeof v === "object" && !Array.isArray(v) && !Object.keys(v).length))) : null;
    const config: Record<string, string> = {};
    for (const k of a.configKeys ?? []) config[k] = "";
    const project: Record<string, unknown> = {
        name: a.name,
        destination: a.destination,
        description: a.description?.trim() || a.name,   // required, non-empty
        token: s.tokenHash,
        unpack: true,
        ignoreDirectoryClean: false,
        backup: a.backup ?? true,
        install: service,
        migrate: service && !!a.migrate,
        runner,
        ...(systemd && Object.keys(systemd).length ? { systemd } : {}),
        ...(service && a.omitDev ? { omitDev: true } : {}),
        ...(runner === "pm2" && a.pm2Attributes?.length ? { pm2_attributes: a.pm2Attributes } : {}),
        ...(a.email?.length ? { email: a.email } : {}),
        ...(a.liveness ? { liveness: a.liveness } : {}),
        config,
        ...(service && a.bluegreen ? { bluegreen: {
            blue_config: { port: a.bluegreen.bluePort }, green_config: { port: a.bluegreen.greenPort },
            ...(a.bluegreen.onSwitch.length ? { on_switch: a.bluegreen.onSwitch } : {}),
        } } : {}),
        ...(a.nginx ? { nginx: { config_dir: a.nginx.configDir, ...(a.nginx.domain ? { domain: a.nginx.domain } : {}) } } : {}),
        ...(service && a.monitorUrl ? { monitor_url: a.monitorUrl } : {}),
        deployers: a.deployers,
        ...(a.allowedIps?.length ? { allowed_ips: a.allowedIps } : {}),
        ...(service && a.secrets && a.configKeys?.length ? { secrets: {} } : {}),
        ...(a.reviewers?.length ? { reviewers: a.reviewers, review: { mode: a.review?.mode ?? "any", ...(a.review?.ttl_hours && a.review.ttl_hours !== 24 ? { ttl_hours: a.review.ttl_hours } : {}) } } : {}),
    };
    const deploy: Record<string, unknown> = {
        name: a.name,
        host: a.host,
        token: s.token,
        username: a.login,
        privateKey: s.privateKey,
        ...(service ? {} : { versionBump: false }),
    };
    return { project, deploy };
}

/** Where a project's config goes on the deployer. */
export const projectConfigPath = (projectsPath: string, name: string) => `${projectsPath.replace(/\/+$/, "")}/${name}.json`;

/** The folder offered for a new project: inside a deploy root of setup.json (a …/www one for a site, …/node for a service). */
export function defaultDestination(name: string, kind: "service" | "static", roots: unknown): string {
    if (!name) return "";
    const list = Array.isArray(roots) ? roots.filter((r): r is string => typeof r === "string" && r.startsWith("/")).map(r => r.replace(/\/+$/, "")) : [];
    const root = list.find(r => kind === "static" ? /\/www$/.test(r) : /\/node$/.test(r)) ?? list[0] ?? (kind === "static" ? "/var/www" : "/var/node");
    return `${root}/${name}`;
}

// ---- setup.json (the deployer) and access.json (monitor, documentation): add entries to a document ----

type TDoc = Record<string, any>;

/** Parses a pasted file; empty text starts a new one. */
export function parseDoc(text: string): { doc?: TDoc, error?: string } {
    if (!text.trim()) return { doc: {} };
    try {
        const doc = JSON.parse(text);
        return doc && typeof doc === "object" && !Array.isArray(doc) ? { doc } : { error: "not a JSON object" };
    } catch (e: any) { return { error: "not valid JSON: " + (e?.message ?? e) }; }
}

const withEntry = (doc: TDoc, list: string, entry: TDoc): { doc?: TDoc, error?: string } => {
    const items: TDoc[] = Array.isArray(doc[list]) ? doc[list] : [];
    if (items.some(u => u?.login === entry.login)) return { error: `"${entry.login}" is already in ${list}` };
    return { doc: { ...doc, [list]: [...items, entry] } };
};

// ---- setup.json users: one entry per person, what they may do as flags ----

export interface ISetupUser {
    login: string;
    public_key?: string;        // Ed25519, base64 SPKI, from `bmfk deploy-key`: signs this person's deploys
    password?: string;          // scrypt hash: the hub and the review page, with 2FA
    email?: string;             // where review links go
    can_deploy?: boolean;       // deploy, switch, restore — the projects that list them in "deployers"
    can_review?: boolean;       // approve deploys — the projects that list them in "reviewers"
    hub_access?: boolean;       // the hub: every project, its monitor as admin
    can_admin?: boolean;        // proposes projects and users in the hub
    can_approve?: boolean;      // approves proposals on the server (bmfk approve, with 2FA)
    enroll_until?: string;      // hub_access: until when the first hub sign-in may set up 2FA (EnrollWindow.ts)
}

export const ED25519_PUBLIC_KEY = /^MCowBQYDK2VwAyEA[A-Za-z0-9+/]{43}=$/;
const isHash = (v: unknown) => typeof v === "string" && v.startsWith("scrypt$");
const isEmail = (v: unknown) => typeof v === "string" && /^[^\s@]+@[^\s@]+$/.test(v);

/** What keeps each user from doing what their flags say, worded for the operator. Empty = fine. */
export function userProblems(users: ISetupUser[] | undefined): string[] {
    const out: string[] = [];
    const seen = new Set<string>();
    for (const u of users ?? []) {
        const login = String(u?.login ?? "");
        if (deployerLoginProblem(login)) { out.push(`login ${JSON.stringify(login)}: ${deployerLoginProblem(login)}`); continue; }
        if (seen.has(login)) out.push(`"${login}" is listed twice`);
        seen.add(login);
        if (u.public_key && !ED25519_PUBLIC_KEY.test(u.public_key)) out.push(`"${login}": public_key is not an Ed25519 public key (npx bmfk deploy-key prints one)`);
        if (u.can_deploy && !u.public_key) out.push(`"${login}" may deploy but has no public_key — on their machine: npx bmfk deploy-key deploy.json`);
        if (u.password && !isHash(u.password)) out.push(`"${login}": the password is stored as plain text — refused; store a hash: npx bmfk hash-password`);
        if ((u.can_review || u.hub_access) && !u.password) out.push(`"${login}" needs a password for the ${u.can_review ? "review page" : "hub"}`);
        if (u.can_review && !isEmail(u.email)) out.push(`"${login}" reviews but has no valid email for the review links`);
        if (u.can_admin && !u.hub_access) out.push(`"${login}" has can_admin but no hub_access — proposals are made in the hub`);
        if (u.can_approve && !u.password) out.push(`"${login}" has can_approve but no password — the 2FA that approves is set up at a sign-in to the hub or the review page`);
        if (!u.can_deploy && !u.can_review && !u.hub_access && !u.can_approve) out.push(`"${login}" may do nothing — set can_deploy, can_review or hub_access`);
    }
    return out;
}

/** Adds a user to setup.json; fields left empty are left out. */
export function addUser(doc: TDoc, u: ISetupUser) {
    const problem = deployerLoginProblem(u.login)
        ?? (!u.can_deploy && !u.can_review && !u.hub_access ? "choose what they may do" : null)
        ?? (u.can_deploy && !u.public_key ? "a public key is needed to deploy" : null)
        ?? (u.public_key && !ED25519_PUBLIC_KEY.test(u.public_key) ? "not an Ed25519 public key" : null)
        ?? ((u.can_review || u.hub_access) && !u.password ? "a password is needed for the review page and the hub" : null)
        ?? (u.can_review && !isEmail(u.email) ? "a valid email is needed for the review links" : null);
    if (problem) return { error: problem };
    return withEntry(doc, "users", {
        login: u.login,
        ...(u.public_key ? { public_key: u.public_key } : {}),
        ...(u.password ? { password: u.password } : {}),
        ...(u.email ? { email: u.email } : {}),
        can_deploy: !!u.can_deploy, can_review: !!u.can_review, hub_access: !!u.hub_access,
        ...(u.can_admin ? { can_admin: true } : {}), ...(u.can_approve ? { can_approve: true } : {}),
    });
}

/** Why setup.json is in the format before 1.5, or null. */
export function oldSetupFormat(doc: TDoc): string | null {
    const old = ["reviewers", "operators", "require_signature"].filter(k => k in (doc ?? {}));
    if (old.length) return `it has ${old.map(k => `"${k}"`).join(", ")}`;
    const user = (Array.isArray(doc?.users) ? doc.users : []).find((u: TDoc) => u && ("publicKey" in u || "username" in u
        || !["can_deploy", "can_review", "hub_access"].some(k => k in u)));
    return user ? `user "${user.login ?? user.username}" has ${"publicKey" in user ? "\"publicKey\"" : "no can_deploy, can_review or hub_access"}` : null;
}

/** Why a project config is in the format before 1.5, or null. */
export function oldProjectFormat(cfg: TDoc): string | null {
    if (cfg && "users" in cfg) return "it has \"users\" (now \"deployers\")";
    if (cfg?.review && ("reviewers" in cfg.review || "ttlHours" in cfg.review)) return "it has review.reviewers or review.ttlHours (now \"reviewers\" and review.ttl_hours)";
    if (cfg && !("deployers" in cfg)) return "it has no \"deployers\" (before 1.5 that meant every user)";
    if (cfg && "pm2" in cfg) return "it has \"pm2\" (now \"runner\": \"pm2\", \"systemd\" or \"none\")";
    if (cfg && !("runner" in cfg)) return "it has no \"runner\" (\"pm2\", \"systemd\" or \"none\")";
    return null;
}

/**
 * setup.json from before 1.5 → one user per login: users → can_deploy (their publicKey), reviewers →
 * can_review (password, email), operators → hub_access. Passwords that only signed deploys in are dropped.
 */
export function migrateSetup(doc: TDoc): { doc: TDoc, notes: string[] } {
    const notes: string[] = [];
    const users = new Map<string, TDoc>();
    const get = (login: string) => { if (!users.has(login)) users.set(login, { login }); return users.get(login)!; };
    for (const u of Array.isArray(doc.users) ? doc.users : []) {
        const login = String(u?.login ?? u?.username ?? "");
        if (!login) continue;
        const e = get(login);
        if (["can_deploy", "can_review", "hub_access"].some(k => k in u) && !("publicKey" in u)) { Object.assign(e, u); continue; }
        e.can_deploy = true;
        if (u.publicKey) e.public_key = u.publicKey;
        else notes.push(`"${login}" deployed with a password — passwords no longer deploy; on their machine: npx bmfk deploy-key deploy.json, then here: npx bmfk setup-config → k`);
    }
    for (const r of Array.isArray(doc.reviewers) ? doc.reviewers : []) {
        if (!r?.login) continue;
        const e = get(String(r.login));
        e.can_review = true;
        if (r.email) e.email = r.email;
        if (r.password) e.password = r.password;
    }
    for (const o of Array.isArray(doc.operators) ? doc.operators : []) {
        if (!o?.login) continue;
        const e = get(String(o.login));
        e.hub_access = true;
        if (!e.password) e.password = o.password;
        else if (o.password && o.password !== e.password) notes.push(`"${o.login}": the hub password differed from the review password — the review password is kept for both`);
        const roles = Object.entries(o.projects ?? {}).filter(([, r]) => r !== "admin");
        if (roles.length || !("*" in (o.projects ?? {})))
            notes.push(`"${o.login}" had ${Object.entries(o.projects ?? {}).map(([p, r]) => `${p}: ${r}`).join(", ") || "no projects"} in the hub — the hub now opens every project as admin`);
    }
    if (doc.require_signature === false) notes.push("\"require_signature\": false is gone — only signed deploys are accepted");
    const out: TDoc = {};
    for (const [k, v] of Object.entries(doc)) {
        if (["reviewers", "operators", "require_signature"].includes(k)) continue;
        if (k !== "users") out[k] = v;
    }
    const list = [...users.values()].map(e => ({
        login: e.login,
        ...(e.public_key ? { public_key: e.public_key } : {}),
        ...(e.password ? { password: e.password } : {}),
        ...(e.email ? { email: e.email } : {}),
        can_deploy: !!e.can_deploy, can_review: !!e.can_review, hub_access: !!e.hub_access,
    }));
    return { doc: list.length ? { users: list, ...out } : out, notes };
}

/**
 * A project config from before 1.5: "users" → "deployers" (no list meant every user: now they are
 * listed by name), review.reviewers → "reviewers", review.ttlHours → review.ttl_hours, "pm2": true/false →
 * "runner": "pm2"/"none".
 */
export function migrateProject(cfg: TDoc, deployUsers: string[]): { cfg: TDoc, notes: string[] } {
    const notes: string[] = [];
    const out: TDoc = {};
    const listed = Array.isArray(cfg.users) ? cfg.users.filter((u: unknown) => typeof u === "string" && u) : [];
    const deployers = listed.length ? listed : deployUsers;
    if (!listed.length && !("deployers" in cfg)) notes.push(deployers.length ? `deployers: ${deployers.join(", ")} (it had no list — every user)` : "no deployers: nobody may deploy it until some are listed");
    for (const [k, v] of Object.entries(cfg)) {
        if (k === "users" || k === "pm2") continue;
        if (k === "review" && v && typeof v === "object") {
            const r = v as TDoc;
            if (Array.isArray(r.reviewers)) out.reviewers = r.reviewers;
            out.review = { ...(r.mode ? { mode: r.mode } : {}), ...(r.ttlHours !== undefined || r.ttl_hours !== undefined ? { ttl_hours: r.ttl_hours ?? r.ttlHours } : {}) };
            continue;
        }
        out[k] = v;
    }
    if (!("deployers" in out)) out.deployers = deployers;
    if (!("runner" in out)) {
        out.runner = cfg.pm2 ? "pm2" : "none";
        notes.push(`runner: "${out.runner}" (from "pm2": ${!!cfg.pm2})`);
    } else if ("pm2" in cfg && (cfg.pm2 === true) !== (out.runner === "pm2"))
        notes.push(`"pm2": ${cfg.pm2} removed — "runner": "${out.runner}" decides, as before`);
    return { cfg: out, notes };
}

/**
 * Logins typed as numbers from a shown list (1-based) or as names, comma-separated. Names not in
 * the list are kept and reported in `unknown`: they may be added to setup.json later.
 */
export function pickLogins(text: string, known: string[]): { logins: string[], unknown: string[], error?: string } {
    const logins: string[] = [];
    for (const raw of text.split(",").map(s => s.trim()).filter(Boolean)) {
        let login = raw;
        if (/^\d+$/.test(raw)) {
            if (!known[+raw - 1]) return { logins: [], unknown: [], error: `no number ${raw} in the list` };
            login = known[+raw - 1];
        } else if (!/^[A-Za-z0-9._@-]{1,64}$/.test(raw)) return { logins: [], unknown: [], error: `"${raw}": letters, digits, . _ - @` };
        if (!logins.includes(login)) logins.push(login);
    }
    return { logins, unknown: logins.filter(l => !known.includes(l)) };
}

/** The monitor address the hub opens: https (http only on this machine). */
export function monitorUrlProblem(url: string): string | null {
    let u: URL;
    try { u = new URL(url); } catch { return "not a URL"; }
    const local = ["localhost", "127.0.0.1", "[::1]"].includes(u.hostname);
    return u.protocol === "https:" || (u.protocol === "http:" && local) ? null : "must be https";
}

export function addMonitorUser(doc: TDoc, u: { login: string, passwordHash: string, role: TMonitorRoleName }) {
    const problem = accessLoginProblem(u.login) ?? (u.role in MONITOR_ROLES ? null : "a role is required");
    return problem ? { error: problem } : withEntry(doc, "monitor", { login: u.login, password: u.passwordHash, role: u.role });
}

export function addDocumentationUser(doc: TDoc, u: { login: string, passwordHash: string, endpoints?: string[] }) {
    const problem = accessLoginProblem(u.login);
    return problem ? { error: problem }
        : withEntry(doc, "documentation", { login: u.login, password: u.passwordHash, ...(u.endpoints?.length ? { endpoints: u.endpoints } : {}) });
}

/** "10.0.0.0/8, 203.0.113.7" → a list; the server checks each entry when it loads the file. */
export const listOf = (text: string) => text.split(/[\s,]+/).map(s => s.trim()).filter(Boolean);

/** A file written in one paste into a shell, private to its owner. A path starting with ~/ is in the home folder of whoever pastes it. */
export function shellWrite(file: string, content: string): string {
    let marker = "BMFK_EOF";
    while (content.includes(marker)) marker += "_";
    const q = (p: string) => p === "~" ? `"$HOME"` : p.startsWith("~/") ? `"$HOME"/'${p.slice(2)}'` : `'${p}'`;
    const dir = file.includes("/") ? file.slice(0, file.lastIndexOf("/")) : "";
    return `${dir ? `mkdir -p ${q(dir)} && ` : ""}umask 077 && cat > ${q(file)} <<'${marker}'\n${content}\n${marker}\nchmod 600 ${q(file)}`;
}
