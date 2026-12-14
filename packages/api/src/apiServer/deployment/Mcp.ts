import fs from "fs";
import path from "path";
import readline from "readline";
import { Validator } from "../helper/Validator";
import DefaultErrors from "../structures/DefaultErrors";
import { CHECK_RULES, checkProject, formatCheck, projectSources } from "./Check";

// `bmfk mcp` — a Model Context Protocol server on stdin/stdout for the AI assistant working in a project: the
// documentation of the installed @bmfk/api, the project's endpoints and services, `bmfk check`, what a validation
// model accepts, the standard errors. Read-only: it never writes a file, runs project code, opens a port or touches
// the network, deploy keys, access files or secrets. It reads only the project folder and the package's own docs.
//
// The protocol is JSON-RPC 2.0, one message per line (MCP stdio transport); no SDK, no dependencies. Nothing but
// protocol messages goes to stdout.

export const MCP_PROTOCOL_VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];
const MAX_TEXT = 200_000;

export interface IMcpContext { root: string, docsDir: string | null, version: string }

/** The installed package's folder: where its package.json says it is @bmfk/api. */
export function packageRoot(from = __dirname): string | null {
    for (let d = from; ; d = path.dirname(d)) {
        try {
            const pkg = JSON.parse(fs.readFileSync(path.join(d, "package.json"), "utf-8"));
            if (pkg?.name === "@bmfk/api") return d;
        } catch { /* not here */ }
        if (path.dirname(d) === d) return null;
    }
}

function docsPages(docsDir: string | null): { page: string, title: string, summary: string }[] {
    if (!docsDir || !fs.existsSync(docsDir)) return [];
    return fs.readdirSync(docsDir).filter(f => f.endsWith(".md") && f !== "README.md").sort().map(f => {
        const text = fs.readFileSync(path.join(docsDir, f), "utf-8");
        const title = /^#\s+(.+)$/m.exec(text)?.[1]?.trim() ?? f;
        const summary = text.split(/\r?\n/).map(l => l.trim()).find(l => l && !l.startsWith("#")) ?? "";
        return { page: f.replace(/\.md$/, ""), title, summary };
    });
}

/** Endpoints and services, read from the sources (nothing is run): what a class registers and how. */
export function describeProject(root: string) {
    const endpoints: { file: string, base: string, endpoint: string, title?: string, public: boolean, validated: boolean }[] = [];
    const services = new Set<string>();
    let interceptor = false;
    for (const f of projectSources(root)) {
        // Comments out: a commented-out `new TimeframeService()` is not a service.
        const text = fs.readFileSync(f, "utf-8").replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:"'`\\])\/\/.*$/gm, "$1");
        const rel = path.relative(root, f);
        for (const m of text.matchAll(/\bnew\s+(\w*(?:Service|Client|Host))\s*\(/g)) services.add(m[1]);
        if (/\binterceptor\s*:\s*[^,}\s]/.test(text) && !/\binterceptor\s*:\s*undefined\b/.test(text)) interceptor = true;
        if (!/extends\s+BaseEndpoint\b/.test(text)) continue;
        const base = /super\s*\(\s*["'`]([^"'`]*)["'`]/.exec(text)?.[1] ?? "";
        // Each `{ endpoint: "…", … }` entry: its own object literal up to the next entry.
        const starts = [...text.matchAll(/\bendpoint\s*:\s*["'`]([^"'`]+)["'`]/g)];
        starts.forEach((m, i) => {
            const chunk = text.slice(m.index!, starts[i + 1]?.index ?? Math.min(text.length, m.index! + 2000));
            const entry = chunk;   // up to the next entry: an inline model's braces don't cut it short
            endpoints.push({
                file: rel, base, endpoint: m[1],
                title: /\btitle\s*:\s*["'`]([^"'`]*)["'`]/.exec(entry)?.[1],
                public: /ignoreInterceptor\s*:\s*true/.test(entry),
                validated: /validationModel\s*:/.test(entry),
            });
        });
    }
    let pkg: any = {};
    try { pkg = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf-8")); } catch { /* none */ }
    let installed: string | undefined;
    try { installed = JSON.parse(fs.readFileSync(path.join(root, "node_modules/@bmfk/api/package.json"), "utf-8")).version; } catch { /* none */ }
    return {
        name: pkg.name, version: pkg.version, main: pkg.main, scripts: pkg.scripts,
        bmfk: { wanted: pkg.dependencies?.["@bmfk/api"], installed },
        services: [...services].sort(),
        interceptor,
        endpoints,
        note: (interceptor ? "" : "No interceptor is set in getDefaultOptions: every endpoint is open to anyone. ")
            + "Read from the sources, not from a running service: an endpoint built dynamically may be missing. Routes are <baseEndPoint><base>/<endpoint>.",
    };
}

interface ITool { name: string, description: string, inputSchema: any, run: (args: any, ctx: IMcpContext) => Promise<string> | string }

export const MCP_TOOLS: ITool[] = [
    {
        name: "docs_list",
        description: "The pages of the @bmfk/api documentation (for the installed version), with a line on each. Read the one you need with docs_get before writing code with the framework.",
        inputSchema: { type: "object", properties: {}, additionalProperties: false },
        run: (_a, ctx) => {
            const pages = docsPages(ctx.docsDir);
            if (!pages.length) return "No documentation found next to the installed package. Online: https://bmfk.net/llms.txt";
            return pages.map(p => `${p.page} — ${p.title}: ${p.summary}`).join("\n");
        },
    },
    {
        name: "docs_get",
        description: "One page of the @bmfk/api documentation as Markdown, e.g. \"endpoints\", \"validation\", \"database\", \"interceptors\", \"deployer\".",
        inputSchema: { type: "object", properties: { page: { type: "string", description: "A page name from docs_list" } }, required: ["page"], additionalProperties: false },
        run: (a, ctx) => {
            const page = String(a?.page ?? "").replace(/\.md$/, "");
            const known = docsPages(ctx.docsDir).map(p => p.page);
            if (!known.includes(page)) throw new Error(`no page "${page}"; pages: ${known.join(", ")}`);
            return fs.readFileSync(path.join(ctx.docsDir!, page + ".md"), "utf-8");
        },
    },
    {
        name: "docs_search",
        description: "Search the @bmfk/api documentation: the sections that mention every word of the query, with the page and heading.",
        inputSchema: { type: "object", properties: { query: { type: "string" } }, required: ["query"], additionalProperties: false },
        run: (a, ctx) => {
            const words = String(a?.query ?? "").toLowerCase().split(/\s+/).filter(Boolean);
            if (!words.length) throw new Error("query is empty");
            const hits: { score: number, text: string }[] = [];
            for (const p of docsPages(ctx.docsDir)) {
                const text = fs.readFileSync(path.join(ctx.docsDir!, p.page + ".md"), "utf-8");
                for (const section of text.split(/\n(?=#{1,3} )/)) {
                    const low = section.toLowerCase();
                    if (!words.every(w => low.includes(w))) continue;
                    const heading = /^#{1,3}\s+(.+)$/m.exec(section)?.[1] ?? p.title;
                    const score = words.reduce((s, w) => s + low.split(w).length - 1, 0);
                    hits.push({ score, text: `## ${p.page} › ${heading}\n${section.slice(0, 1500).trim()}` });
                }
            }
            hits.sort((x, y) => y.score - x.score);
            return hits.length ? hits.slice(0, 8).map(h => h.text).join("\n\n---\n\n") : "Nothing found. docs_list shows every page.";
        },
    },
    {
        name: "project_describe",
        description: "This project as the framework sees it, read from its sources: package scripts, the @bmfk/api version, the services started, every endpoint with its route, whether it is public (ignoreInterceptor) and validated.",
        inputSchema: { type: "object", properties: {}, additionalProperties: false },
        run: (_a, ctx) => JSON.stringify(describeProject(ctx.root), null, 2),
    },
    {
        name: "check",
        description: "Run `bmfk check` on this project: SQL built from request data, secrets in code, open CORS, public endpoints without a reason, console.*, checks the validation model already does. Run it after changing code.",
        inputSchema: { type: "object", properties: { json: { type: "boolean", description: "Findings as JSON" } }, additionalProperties: false },
        run: (a, ctx) => {
            const r = checkProject(ctx.root);
            return a?.json ? JSON.stringify(r, null, 2) : formatCheck(r, false) + "\n\nRules:\n" + CHECK_RULES.map(x => `${x.id} (${x.severity}): ${x.summary}`).join("\n");
        },
    },
    {
        name: "validation_model",
        description: "What a validation model accepts: each field's type, required or optional, allowed values, min/max, regex. With `request`, also whether that request passes and why not — so the handler doesn't repeat these checks.",
        inputSchema: {
            type: "object",
            properties: {
                model: { type: "object", description: "The validation model, as JSON (a sample object with $__ options)" },
                request: { type: "object", description: "Optional: a request body to validate against it" },
            },
            required: ["model"], additionalProperties: false,
        },
        run: async a => {
            const model = a?.model;
            if (!model || typeof model !== "object") throw new Error("model must be an object");
            const out: any = { fields: Validator.documentStructure(model) };
            const samples = Validator.numericSamples(model);
            if (samples.length) out.note = `A sample number is only the type, not a bound: ${samples.join(", ")} — give min/max in $__<field>.`;
            if (a.request !== undefined) {
                const report = await Validator.validateStructure(model, a.request);
                out.request = report?.length ? { passes: false, problems: report } : { passes: true };
            }
            return JSON.stringify(out, null, 2);
        },
    },
    {
        name: "errors_list",
        description: "The standard errors (DefaultErrors): code, message, HTTP status. Answer with `throw { ...DefaultErrors.X, details }` instead of inventing error objects.",
        inputSchema: { type: "object", properties: {}, additionalProperties: false },
        run: () => Object.entries(DefaultErrors as any)
            .filter(([, v]: any) => v && typeof v === "object" && typeof v.code === "number")
            .map(([k, v]: any) => `${k}: code ${v.code}, "${v.message}"${v.httpStatus ? `, HTTP ${v.httpStatus}` : ""}`)
            .join("\n"),
    },
];

const INSTRUCTIONS = `This project uses @bmfk/api. Before writing code with it, read the page you need (docs_list, docs_get, docs_search) \
instead of guessing: validation models check requests before handlers run, REQ_DB escapes values, interceptors authenticate, \
logInfo/logWarn/logError mask secrets. After changing code, run the check tool. Keep the framework's safe defaults.`;

/** One JSON-RPC message in, the answer out (null for a notification). */
export async function handleMcpMessage(msg: any, ctx: IMcpContext): Promise<any | null> {
    const id = msg?.id;
    const isRequest = id !== undefined && id !== null;
    const reply = (result: any) => ({ jsonrpc: "2.0", id, result });
    const fail = (code: number, message: string) => ({ jsonrpc: "2.0", id: isRequest ? id : null, error: { code, message } });
    if (!msg || msg.jsonrpc !== "2.0" || typeof msg.method !== "string") return isRequest ? fail(-32600, "invalid request") : null;
    if (!isRequest) return null;   // notifications/initialized, notifications/cancelled: nothing to answer

    switch (msg.method) {
        case "initialize": {
            const asked = msg.params?.protocolVersion;
            return reply({
                protocolVersion: MCP_PROTOCOL_VERSIONS.includes(asked) ? asked : MCP_PROTOCOL_VERSIONS[0],
                capabilities: { tools: { listChanged: false } },
                serverInfo: { name: "bmfk", title: "@bmfk/api", version: ctx.version },
                instructions: INSTRUCTIONS,
            });
        }
        case "ping": return reply({});
        case "tools/list":
            return reply({ tools: MCP_TOOLS.map(t => ({ name: t.name, description: t.description, inputSchema: t.inputSchema, annotations: { readOnlyHint: true, openWorldHint: false } })) });
        case "tools/call": {
            const tool = MCP_TOOLS.find(t => t.name === msg.params?.name);
            if (!tool) return fail(-32602, `unknown tool: ${msg.params?.name}`);
            try {
                let text = await tool.run(msg.params?.arguments ?? {}, ctx);
                if (text.length > MAX_TEXT) text = text.slice(0, MAX_TEXT) + "\n… (cut)";
                return reply({ content: [{ type: "text", text }], isError: false });
            } catch (e: any) {
                return reply({ content: [{ type: "text", text: String(e?.message ?? e) }], isError: true });
            }
        }
        default: return fail(-32601, `method not found: ${msg.method}`);
    }
}

export function mcpContext(root: string): IMcpContext {
    const pkg = packageRoot();
    let version = "unknown";
    try { version = JSON.parse(fs.readFileSync(path.join(pkg!, "package.json"), "utf-8")).version; } catch { /* unknown */ }
    const docs = pkg ? path.join(pkg, "docs") : null;
    return { root, docsDir: docs && fs.existsSync(docs) ? docs : null, version };
}

export function Mcp(args: string[]): Promise<number> {
    if (args.length > 1 || args.some(a => a.startsWith("-"))) {
        console.error("Usage: bmfk mcp [project folder]   (an MCP server on stdio, for AI assistants)");
        return Promise.resolve(2);
    }
    const ctx = mcpContext(path.resolve(args[0] ?? "."));
    // stdout carries the protocol only: anything else the process prints goes to stderr.
    console.log = console.info = console.warn = console.debug = (...a: any[]) => process.stderr.write(a.join(" ") + "\n");
    const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
    let queue = Promise.resolve();
    rl.on("line", line => {
        if (!line.trim()) return;
        queue = queue.then(async () => {
            let msg: any;
            try { msg = JSON.parse(line); }
            catch { process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "parse error" } }) + "\n"); return; }
            const answer = await handleMcpMessage(msg, ctx);
            if (answer) process.stdout.write(JSON.stringify(answer) + "\n");
        });
    });
    return new Promise(resolve => rl.on("close", () => { queue.then(() => resolve(0)); }));
}
