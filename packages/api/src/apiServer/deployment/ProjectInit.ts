import fs from "fs";
import path from "path";
import crypto from "crypto";
import { palette } from "./cliCommon";
import { projectNameProblem } from "./ConfigRules";
import { withImport, withMcpServer, withSection } from "./Agents";

// `bmfk project init [folder] [--name <name>] [--port <port>] [--db mysql]` — a new service in the current (or
// given) folder, ready for `npm run dev` and `bmfk deploy`: src/Main.ts with the logs, the API service, an
// interceptor and (with --db) the database wired up, an example endpoint, tsconfig, .gitignore, .env and the notes
// for AI assistants. It never overwrites a file: what exists is kept and listed. package.json gets only what it
// lacks (main, scripts, devDependencies).

export interface IProjectInitOptions {
    name: string,
    port: number,
    db: "mysql" | null,
}

/** The files of a new project, by path relative to its folder. package.json, AGENTS.md and CLAUDE.md are merged, not here. */
export function projectFiles(o: IProjectInitOptions): Record<string, string> {
    const db = o.db === "mysql";
    const files: Record<string, string> = {};

    files["tsconfig.json"] = JSON.stringify({
        compilerOptions: {
            target: "ES2022",
            module: "commonjs",
            types: ["node"],
            strict: true,
            esModuleInterop: true,
            forceConsistentCasingInFileNames: true,
            skipLibCheck: true,
            sourceMap: true,
            rootDir: "src",
            outDir: "bin",
        },
        include: ["src"],
    }, null, 2) + "\n";

    files[".gitignore"] = [
        "node_modules/",
        "bin/",
        "*.tgz",
        "# local values and secrets — never in git",
        ".env",
        "deploy.json",
        "deploy/",
        "",
    ].join("\n");

    // Local values. NODE_ENV=development turns off production mode (error stacks in responses) — only here.
    files[".env"] = [
        "# Local values for `npm run dev`; not in git. On the server the deployer fills the _{{…}}_ placeholders instead.",
        "NODE_ENV=development",
        `PORT=${o.port}`,
        `API_KEY=${crypto.randomBytes(32).toString("base64url")}`,
        ...(db ? ["DB_HOST=127.0.0.1", "DB_PORT=3306", `DB_NAME=${o.name.replace(/[^a-z0-9_]/g, "_")}`, "DB_USER=", "DB_PASS="] : []),
        "",
    ].join("\n");

    files["src/Config.ts"] = `// Values that differ between this computer and the server.
// Locally (npm run dev) they come from .env. On the server the deployer replaces each "_{{key}}_" with the
// value from the project's config — keep passwords in its \`secrets\` file, so the deployed code holds none.
// A key missing there stops the start with a clear error instead of running with a placeholder.
const local = process.env.NODE_ENV === "development";
const value = (env: string, placeholder: string): string => local ? (process.env[env] ?? "") : placeholder;

export const Config = {
    /** Per blue-green slot (\`blue_config\` / \`green_config\` → "port") on the server. */
    PORT: Number(value("PORT", "_{{port}}_")) || ${o.port},
    /** The key callers send as \`Authorization: Bearer <key>\` — see src/auth/ApiKeyInterceptor.ts. */
    API_KEY: value("API_KEY", "_{{API_KEY}}_"),${db ? `
    DB_HOST: value("DB_HOST", "_{{DB_HOST}}_"),
    DB_PORT: Number(value("DB_PORT", "_{{DB_PORT}}_")) || 3306,
    DB_NAME: value("DB_NAME", "_{{DB_NAME}}_"),
    DB_USER: value("DB_USER", "_{{DB_USER}}_"),
    DB_PASS: value("DB_PASS", "_{{DB_PASS}}_"),` : ""}
};
`;

    files["src/Main.ts"] = `// The service: every part is started by Initializer, in order. Docs: node_modules/@bmfk/api/docs/README.md
import fs from "fs";
import path from "path";
import {
    Initializer, APIService, getDefaultOptions, LogService, getDefaultLogOptions, logLine,${db ? " DBService," : ""}
} from "@bmfk/api";
import { Config } from "./Config";
import { ApiKeyInterceptor } from "./auth/ApiKeyInterceptor";
import { Example } from "./endpoints/Example";

const version: string = JSON.parse(fs.readFileSync(path.join(__dirname, "..", "package.json"), "utf-8")).version;

// The log goes to stdout, where the systemd journal or pm2 keeps it (npx bmfk ps log). Without an output it would stay
// in memory. Card numbers and secrets are masked before anything is written.
const logs = getDefaultLogOptions();
logs.output = item => console.log(logLine(item));

Initializer([
    new LogService(logs),   // first: the others log while they start
${db ? `
    // The database before the services that use it. Queries: REQ_DB.request({ query: "… WHERE id = @id", fields: { id } }).
    new DBService({
        id: "main",
        type: "mysql",
        connection: {
            host: Config.DB_HOST, port: Config.DB_PORT, database: Config.DB_NAME,
            user: Config.DB_USER, password: Config.DB_PASS,
            connectionLimit: 10,
            maxQueryTimeout: 30_000,
            // A database on another host: TLS, with the server's certificate checked (host = the name in it).
            // ssl: { ca: "/etc/ssl/db-ca.pem" },
        },
    }),
` : ""}
    new APIService(getDefaultOptions({
        projectName: ${JSON.stringify(o.name)},   // also its data folder: ~/.bmfk/${o.name}
        port: Config.PORT,
        host: "127.0.0.1",                 // nginx on the same machine proxies to it; remove to listen on every interface
        baseEndPoint: "/api/",
        appVersion: version,
        // Every endpoint goes through it unless it sets ignoreInterceptor: true (say why in a comment).
        interceptor: new ApiKeyInterceptor(Config.API_KEY),
        endpoints: [new Example()],
        // Browser origins allowed besides the API's own; [] = same-origin only. List exact origins, never "*" with cookies.
        corsHostWhiteList: [],
        // Monitor (/api/sm/html) and API docs (/api/doc/html): closed until users are added with \`npx bmfk access-config\`.
        access: "",
    })),

    // More parts, when you need them (all from "@bmfk/api"):
    //   new TimeframeService()                         — scheduled tasks (REQ_TIMEFRAME_TASK_ADD)
    //   new MicroserviceClient({ id, host, kid, privateKey, hostPublicKey }) — signed calls to another bmfk service
    //   websocketServer: { endpoint: "ws", onAuthorize } — in the options above
]);
`;

    files["src/auth/ApiKeyInterceptor.ts"] = `import crypto from "crypto";
import { IInterceptor, IRequest, IError, DefaultErrors } from "@bmfk/api";

/** What a handler gets in req.interceptorResult. */
export interface ICaller { client: string }

/**
 * A starting point: one shared key, sent as \`Authorization: Bearer <key>\`. Replace it with your own sessions, or
 * InterceptorSignedAuth for other servers (Ed25519, no shared secret) — docs/interceptors.md.
 * A key shorter than 32 characters, or none, refuses every request: the service never starts open.
 */
export class ApiKeyInterceptor implements IInterceptor<ICaller> {
    private readonly expected: Buffer | null;

    constructor(key: string) {
        this.expected = key.length >= 32 ? crypto.createHash("sha256").update(key).digest() : null;
    }

    async intercept(req: IRequest): Promise<ICaller | IError> {
        const m = /^Bearer (\\S+)$/.exec(req.headers?.["authorization"] ?? "");
        if (!this.expected || !m) return { ...DefaultErrors.UNAUTHORIZED };
        // Equal-length digests, compared in constant time.
        const got = crypto.createHash("sha256").update(m[1]).digest();
        return crypto.timingSafeEqual(got, this.expected) ? { client: "api-key" } : { ...DefaultErrors.UNAUTHORIZED };
    }
}
`;

    files["src/endpoints/Example.ts"] = `import { BaseEndpoint, IRequest, IResponse, DefaultErrors, ValidationModel, logInfo${db ? ", REQ_DB" : ""} } from "@bmfk/api";
import type { ICaller } from "../auth/ApiKeyInterceptor";

// A validation model is a sample object: "" means "a string", 0 "a number". Limits go in $__<field>.
// The request is checked before the handler runs, so the handler doesn't check types or required fields again.
const greetModel = {
    name: "",
    $__name: { regex: "^.{1,100}$", details: "Who to greet" },
    times: 0,
    $__times: { min: 1, max: 5, details: "How many times" },
    $__times_optional: true,
};
type Greet = ValidationModel<typeof greetModel>;
${db ? `
const getModel = { id: 0, $__id: { min: 1 } };
type Get = ValidationModel<typeof getModel>;
` : ""}
export class Example extends BaseEndpoint {
    constructor() {
        super("example");                       // → /api/example/…
        this.registerEndpoints([
            { endpoint: "greet", handler: this.greet, title: "Greet someone", validationModel: greetModel },${db ? `
            { endpoint: "get", handler: this.get, title: "Get a row", validationModel: getModel },` : ""}
        ]);
    }

    async greet(req: IRequest<Greet, ICaller>): Promise<IResponse> {
        const caller = req.interceptorResult as ICaller;
        logInfo(\`greet by \${caller.client}\`);   // logInfo, not console.log; never log whole requests or tokens
        return { data: { text: Array(req.data.times ?? 1).fill(\`Hello, \${req.data.name}!\`).join(" ") } };
    }
${db ? `
    async get(req: IRequest<Get, ICaller>): Promise<IResponse> {
        // Values always go through @placeholders — never build SQL from request data.
        const r = await REQ_DB.request({ query: "SELECT id, name FROM items WHERE id = @id LIMIT 1", fields: { id: req.data.id } });
        if (r.error) return { error: { ...DefaultErrors.INTERNAL_SERVER_ERROR } };   // the cause is already in the log
        const row = Array.isArray(r.data) ? r.data[0] : null;
        if (!row) throw { ...DefaultErrors.NOT_FOUND, details: "no such item" };
        return { data: row };
    }
` : ""}}
`;

    return files;
}

/** package.json with what a bmfk project needs added; what is already there stays. */
export function mergePackageJson(existing: any, o: IProjectInitOptions, apiVersion: string): { pkg: any, added: string[] } {
    const pkg = existing && typeof existing === "object" ? { ...existing } : {};
    const added: string[] = [];
    const set = (key: string, value: any) => { if (pkg[key] === undefined) { pkg[key] = value; added.push(key); } };
    set("name", o.name);
    set("version", "0.1.0");
    set("private", true);
    set("main", "bin/Main.js");
    const scripts = { ...(pkg.scripts ?? {}) };
    const want: Record<string, string> = {
        build: "tsc -p .",
        start: "node --enable-source-maps bin/Main.js",
        dev: "tsc -p . && node --env-file-if-exists=.env --enable-source-maps bin/Main.js",
        deploy: "bmfk deploy",
    };
    for (const [k, v] of Object.entries(want)) if (scripts[k] === undefined) { scripts[k] = v; added.push(`scripts.${k}`); }
    pkg.scripts = scripts;
    const deps = { ...(pkg.dependencies ?? {}) };
    if (deps["@bmfk/api"] === undefined) { deps["@bmfk/api"] = `^${apiVersion}`; added.push("dependencies.@bmfk/api"); }
    pkg.dependencies = deps;
    const dev = { ...(pkg.devDependencies ?? {}) };
    for (const [k, v] of Object.entries({ typescript: "^7.0.2", "@types/node": "^24.0.0" }))
        if (dev[k] === undefined && deps[k] === undefined) { dev[k] = v; added.push(`devDependencies.${k}`); }
    pkg.devDependencies = dev;
    return { pkg, added };
}

function parseArgs(args: string[]): { folder: string, name?: string, port: number, db: "mysql" | null } | string {
    let folder: string | undefined, name: string | undefined, port = 8080, db: "mysql" | null = null;
    for (let i = 0; i < args.length; i++) {
        const a = args[i];
        if (a === "--name") name = args[++i];
        else if (a === "--port") {
            port = Number(args[++i]);
            if (!Number.isInteger(port) || port < 1 || port > 65535) return `--port: a number 1–65535 ("${args[i]}")`;
        }
        else if (a === "--db") {
            const v = args[++i];
            if (v === "none") db = null;
            else if (v === "mysql") db = "mysql";
            else return `--db: mysql or none ("${v}")`;
        }
        else if (a.startsWith("-")) return `unknown option ${a}`;
        else if (folder) return `folder given twice ("${folder}" and "${a}")`;
        else folder = a;
    }
    return { folder: path.resolve(folder ?? "."), name, port, db };
}

export function ProjectInit(args: string[]): number {
    const { green, dim, yellow, red, bold } = palette();
    const parsed = parseArgs(args);
    if (typeof parsed === "string") {
        console.error(red(`✗ ${parsed}`));
        console.error("Usage: bmfk project init [folder] [--name <name>] [--port <port>] [--db mysql|none]");
        return 1;
    }
    const dir = parsed.folder;
    fs.mkdirSync(dir, { recursive: true });

    const pkgFile = path.join(dir, "package.json");
    let existing: any = null;
    if (fs.existsSync(pkgFile)) {
        try { existing = JSON.parse(fs.readFileSync(pkgFile, "utf-8")); }
        catch (e: any) { console.error(red(`✗ ${pkgFile} is not valid JSON: ${e?.message ?? e}`)); return 1; }
    }
    const name = parsed.name ?? (typeof existing?.name === "string" && !existing.name.startsWith("@") ? existing.name : path.basename(dir).toLowerCase());
    const problem = projectNameProblem(name);
    if (problem) {
        console.error(red(`✗ project name "${name}": ${problem}`) + dim(" — give one with --name"));
        return 1;
    }
    const o: IProjectInitOptions = { name, port: parsed.port, db: parsed.db };

    console.log("");
    console.log(`${bold("▸ NEW PROJECT")} ${bold(name)} ${dim("in " + dir)}`);

    const kept: string[] = [];
    for (const [rel, content] of Object.entries(projectFiles(o))) {
        const file = path.join(dir, rel);
        if (fs.existsSync(file)) { kept.push(rel); console.log(yellow(`  = ${rel}`) + dim(" (exists, kept)")); continue; }
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, content, rel === ".env" ? { mode: 0o600 } : undefined);
        console.log(green(`  ✓ ${rel}`));
    }

    const { pkg, added } = mergePackageJson(existing, o, apiVersion());
    if (added.length) {
        fs.writeFileSync(pkgFile, JSON.stringify(pkg, null, 2) + "\n");
        console.log(green(`  ✓ package.json`) + dim(existing ? ` (added ${added.join(", ")})` : " (new)"));
    } else console.log(dim("  = package.json (has everything)"));
    if (existing && pkg.main !== "bin/Main.js")
        console.log(yellow(`  ! package.json "main" is "${pkg.main}": bmfk deploy starts that file; the template builds bin/Main.js`));

    for (const [rel, next] of [["AGENTS.md", withSection], ["CLAUDE.md", withImport], [".mcp.json", (x: string) => withMcpServer(x) ?? x]] as const) {
        const file = path.join(dir, rel);
        const before = fs.existsSync(file) ? fs.readFileSync(file, "utf-8") : "";
        const after = next(before);
        if (after !== before) { fs.writeFileSync(file, after); console.log(green(`  ✓ ${rel}`) + dim(before ? " (updated)" : "")); }
    }

    const rel = path.relative(process.cwd(), dir);
    const cd = rel.startsWith("..") ? dir : rel;
    console.log("");
    console.log(bold("  Next:"));
    if (cd) console.log(`    cd ${cd}`);
    console.log(`    npm install`);
    console.log(`    npm run dev                ${dim(`→ http://127.0.0.1:${o.port}/api/example/greet (Authorization: Bearer <API_KEY from .env>)`)}`);
    console.log(`    npx bmfk access-config     ${dim("users for the monitor (/api/sm/html) and the API docs (/api/doc/html)")}`);
    console.log(`    npx bmfk deploy-key deploy.json   ${dim("then npm run deploy — see docs/deployer.md")}`);
    if (o.db) console.log(dim("    Fill DB_USER / DB_PASS in .env; on the server the project config's secrets hold them."));
    if (kept.length) console.log(yellow(`  Kept as they were: ${kept.join(", ")} — compare with the template if the build fails.`));
    return 0;
}

function apiVersion(): string {
    try { return JSON.parse(fs.readFileSync(path.resolve(__dirname, "../../../package.json"), "utf-8")).version; }
    catch { return "1.0.0"; }
}
