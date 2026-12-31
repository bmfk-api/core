import fs from "fs";
import path from "path";
import { palette } from "./cliCommon";

// `bmfk check [folder] [--json] [--strict]` — reads a project's sources and points at what goes against the
// framework: SQL built from request data, console.log, a public endpoint without a reason, CORS open to every
// site, production mode turned off, secrets in the code, deep imports, checks the validation model already does.
// It reads only; nothing is run. Exit code 1 when there are errors (with --strict, warnings too), so CI can use it.
//
// The rules look at the text, line by line or a template literal at a time: they are meant to catch what slips in,
// not to prove the code right. A line (or the line above it) with `bmfk-check-ignore <rule>` and a reason is
// skipped for that rule.

export type TCheckSeverity = "error" | "warning";

export interface ICheckFinding {
    rule: string,
    severity: TCheckSeverity,
    file: string,         // relative to the project folder
    line: number,         // 1-based
    message: string,
}

export interface ICheckRule { id: string, severity: TCheckSeverity, summary: string }

export const CHECK_RULES: ICheckRule[] = [
    { id: "sql-from-data", severity: "error", summary: "SQL built with ${…} or + — values go through REQ_DB fields and @placeholders" },
    { id: "raw-sql-field", severity: "error", summary: "dbField(…, { system: true }) with request data — raw SQL only from your own code" },
    { id: "quoted-placeholder", severity: "error", summary: "'@name' in quotes in a query — a value brings its own quotes; for LIKE: CONCAT('%', @name, '%')" },
    { id: "secret-in-code", severity: "error", summary: "a password, key or token written in the code — use a \"_{{KEY}}_\" placeholder the deployer fills" },
    { id: "private-key-in-code", severity: "error", summary: "a PEM private key in the sources" },
    { id: "cors-any", severity: "error", summary: "corsHostWhiteList with \"*\": any site may call the API" },
    { id: "production-off", severity: "error", summary: "isProductionEnvironment: false — stacks reach clients; leave it to NODE_ENV=development" },
    { id: "deep-import", severity: "error", summary: "import from @bmfk/api/… — everything comes from \"@bmfk/api\"" },
    { id: "gitignore", severity: "error", summary: "deploy.json or .env not in .gitignore — they hold a private key and local secrets" },
    { id: "trusted-proxies-any", severity: "error", summary: "trustedProxies open to everyone: clients can fake their address" },
    { id: "no-interceptor", severity: "warning", summary: "APIService without `interceptor`: anyone may call every endpoint that doesn't say ignoreInterceptor: true" },
    { id: "public-endpoint", severity: "warning", summary: "ignoreInterceptor: true without a comment saying why it is public" },
    { id: "console", severity: "warning", summary: "console.* — use logInfo / logWarn / logError (masked, leveled, in the monitor)" },
    { id: "error-detail-to-client", severity: "warning", summary: "an exception's message or stack sent to the client — log it, return a DefaultErrors entry" },
    { id: "manual-validation", severity: "warning", summary: "a type or presence check of req.data — the validation model does it before the handler runs" },
];

const RULE = new Map(CHECK_RULES.map(r => [r.id, r]));
const SOURCE = /\.(ts|tsx|mts|cts|js|mjs|cjs)$/;
const SKIP_DIRS = new Set(["node_modules", "bin", "dist", "build", "build-test", "coverage", ".git"]);
const SQL = /\b(SELECT\s[\s\S]*\bFROM|INSERT\s+INTO|UPDATE\s+\S+\s+SET|DELETE\s+FROM|REPLACE\s+INTO)\b/i;
// Or a part of a query. Upper case only: "where" and "like" are words of a log text too.
const SQL_PART = /\b(SELECT|INSERT|UPDATE|DELETE|WHERE|AND|OR|SET|LIKE|VALUES)\s/;
const QUOTED_PLACEHOLDER = /'%?@[A-Za-z_]\w*%?\\?'/g;
const MAX_FILE = 2_000_000;

/** Source files of a project: under src/ when there is one, else the folder; never node_modules or build output. */
export function projectSources(root: string): string[] {
    const base = fs.existsSync(path.join(root, "src")) ? path.join(root, "src") : root;
    const out: string[] = [];
    const walk = (dir: string) => {
        let entries: fs.Dirent[];
        try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
        for (const e of entries) {
            if (e.name.startsWith(".") || SKIP_DIRS.has(e.name)) continue;
            const p = path.join(dir, e.name);
            if (e.isDirectory()) walk(p);
            else if (e.isFile() && SOURCE.test(e.name) && !e.name.endsWith(".d.ts")) out.push(p);
        }
    };
    walk(base);
    return out.sort();
}

/** Findings in one file's text. `file` is only the name to report. */
export function checkSource(file: string, text: string): ICheckFinding[] {
    const found: ICheckFinding[] = [];
    const lines = text.split(/\r?\n/);
    const lineAt = (index: number) => text.slice(0, index).split("\n").length;
    const ignored = (rule: string, line: number) =>
        [lines[line - 1], lines[line - 2]].some(l => l !== undefined && new RegExp(`bmfk-check-ignore\\b[^\\n]*\\b${rule}\\b`).test(l));
    const add = (rule: string, line: number, message?: string) => {
        if (ignored(rule, line)) return;
        if (found.some(f => f.rule === rule && f.line === line)) return;
        const r = RULE.get(rule)!;
        found.push({ rule, severity: r.severity, file, line, message: message ?? r.summary });
    };

    // Template literals with SQL and ${…}. A literal is matched as a whole, so it may span lines.
    for (const m of text.matchAll(/`(?:[^`\\]|\\[\s\S])*`/g)) {
        const t = m[0];
        if (t.includes("${") && SQL.test(t)) add("sql-from-data", lineAt(m.index!));
        if (SQL.test(t) || SQL_PART.test(t)) for (const p of t.matchAll(QUOTED_PLACEHOLDER)) {
            const n = lineAt(m.index! + p.index!);
            if (!/^\s*(\/\/|\/?\*)/.test(lines[n - 1])) add("quoted-placeholder", n);   // not in a comment of the code
        }
    }

    let inBlockComment = false;
    lines.forEach((raw, i) => {
        const n = i + 1;
        let line = raw;
        // Comments are not code: skip block comments and whole-line // comments; strip a trailing // comment.
        if (inBlockComment) { if (!line.includes("*/")) return; line = line.slice(line.indexOf("*/") + 2); inBlockComment = false; }
        const t = line.trim();
        if (t.startsWith("//") || t.startsWith("*")) return;
        if (t.startsWith("/*")) { if (!t.includes("*/")) inBlockComment = true; return; }
        const code = line.replace(/(^|[^:"'`\\])\/\/.*$/, "$1");

        // "SELECT … " + value, or value + " WHERE …". Upper-case keywords only: log text is full of "set" and "values".
        if (/(["'])[^"'\n]*\b(SELECT\b[^"'\n]*\bFROM|INSERT INTO|UPDATE \S+ SET|DELETE FROM|WHERE \w+\s*(=|<|>|LIKE|IN))\b[^"'\n]*\1\s*\+/.test(code)
            || /\+\s*(["'])\s*(WHERE|AND|OR|LIMIT|ORDER BY|VALUES|SET)\b[^"'\n]*\1/.test(code))
            add("sql-from-data", n);

        if (code.search(QUOTED_PLACEHOLDER) >= 0 && (SQL.test(code) || SQL_PART.test(code))) add("quoted-placeholder", n);

        if (/\bdbField\s*\(/.test(code) && /system\s*:\s*true/.test(code) && /\breq\.(data|body|query|params|headers)\b/.test(code))
            add("raw-sql-field", n);

        if (/-----BEGIN [A-Z ]*PRIVATE KEY-----/.test(code)) add("private-key-in-code", n);

        // password: "…", apiKey = '…' — a literal of 8+ characters that is not a deployer placeholder.
        const secret = /\b([A-Za-z_]*(?:password|passwd|secret|token|api_?key|private_?key|client_?secret)[A-Za-z_]*)\s*[:=]\s*(["'`])([^"'`]{8,})\2/i.exec(code);
        // Not secrets: a deployer placeholder, a marker such as "__PRIVATE_KEY__", a name ("password" in cfg).
        if (secret && !/^_\{\{[A-Za-z0-9_]+\}\}_$/.test(secret[3]) && !/^_*[A-Z][A-Z0-9]*(_[A-Z0-9]+)*_*$/.test(secret[3])
            && !/^[a-z_]*(password|passwd|secret|token|key)[a-z_]*$/i.test(secret[3]) && !/\$\{/.test(secret[3]) && !/^(process\.env|<|\.\.\.|[a-z]+:\/\/|\.{0,2}\/)/i.test(secret[3])
            && !/\s/.test(secret[3].trim()))
            add("secret-in-code", n, `"${secret[1]}" holds a literal — use a "_{{KEY}}_" placeholder the deployer fills (and its secrets file)`);

        if (/corsHostWhiteList\s*:\s*\[[^\]]*["']\*["']/.test(code)) add("cors-any", n);
        if (/isProductionEnvironment\s*:\s*false\b/.test(code)) add("production-off", n);
        if (/trustedProxies\s*:\s*\[[^\]]*["'](\*|0\.0\.0\.0\/0|::\/0)["']/.test(code)) add("trusted-proxies-any", n);
        if (/(from\s+|require\s*\(\s*|import\s*\(\s*)["']@bmfk\/api\/(?!package\.json)/.test(code)) add("deep-import", n);

        if (/ignoreInterceptor\s*:\s*true/.test(code)) {
            const commented = /\/\/|\/\*/.test(raw) || /^\s*(\/\/|\*|\/\*)/.test(lines[i - 1] ?? "");
            if (!commented) add("public-endpoint", n);
        }

        // console.log(logLine(item)) is how the log's own `output` prints: masked already.
        if (/\bconsole\.(log|info|warn|error|debug|trace)\s*\((?!\s*logLine\s*\()/.test(code)) add("console", n);

        if (/\b(details|message)\s*:\s*\w+\.(message|stack)\b/.test(code) && !/\blog(Info|Warn|Error|Crit|Line)\s*\(/.test(code))
            add("error-detail-to-client", n);

        if (/typeof\s+req\.data\.[\w.]+\s*[!=]==?\s*["'](string|number|boolean|object)["']/.test(code)
            || /\bif\s*\(\s*!\s*req\.data\.\w+\s*\)/.test(code)
            || /req\.data\.\w+\s*===?\s*(undefined|null)\b/.test(code))
            add("manual-validation", n);
    });
    return found;
}

/** The project as a whole: an APIService, endpoints that don't say they are public, and nowhere an interceptor. */
export function checkInterceptor(sources: { file: string, text: string }[]): ICheckFinding[] {
    const rule = RULE.get("no-interceptor")!;
    let at: ICheckFinding | null = null, endpoints = 0, open = 0;
    for (const { file, text } of sources) {
        const lines = text.split(/\r?\n/);
        let inBlockComment = false;
        for (let i = 0; i < lines.length; i++) {
            let line = lines[i];
            if (inBlockComment) { if (!line.includes("*/")) continue; line = line.slice(line.indexOf("*/") + 2); inBlockComment = false; }
            const t = line.trim();
            if (t.startsWith("//") || t.startsWith("*")) continue;
            if (t.startsWith("/*")) { if (!t.includes("*/")) inBlockComment = true; continue; }
            const code = line.replace(/(^|[^:"'`\\])\/\/.*$/, "$1");
            if (/\binterceptor\b\s*([:=,}]|$)/.test(code)) return [];
            endpoints += code.match(/\bendpoint\s*:\s*["'`]/g)?.length ?? 0;
            open += code.match(/\bignoreInterceptor\s*:\s*true\b/g)?.length ?? 0;
            if (!at && /\bnew\s+APIService\s*\(/.test(code)
                && ![line, lines[i - 1]].some(l => l !== undefined && /bmfk-check-ignore\b[^\n]*\bno-interceptor\b/.test(l)))
                at = { rule: rule.id, severity: rule.severity, file, line: i + 1, message: rule.summary };
        }
    }
    return at && endpoints > open ? [at] : [];
}

/** .gitignore must keep deploy.json and .env out of git when they exist. */
export function checkGitignore(root: string): ICheckFinding[] {
    const ignore = fs.existsSync(path.join(root, ".gitignore")) ? fs.readFileSync(path.join(root, ".gitignore"), "utf-8").split(/\r?\n/).map(l => l.trim()) : [];
    const out: ICheckFinding[] = [];
    for (const f of ["deploy.json", ".env"]) {
        if (!fs.existsSync(path.join(root, f))) continue;
        const covered = ignore.some(l => l === f || l === "/" + f || (f === ".env" && (l === ".env*" || l === ".env.*")));
        if (!covered) out.push({ rule: "gitignore", severity: "error", file: ".gitignore", line: 1, message: `${f} exists and is not in .gitignore` });
    }
    return out;
}

export interface ICheckResult { root: string, files: number, findings: ICheckFinding[], errors: number, warnings: number }

export function checkProject(root: string): ICheckResult {
    const findings: ICheckFinding[] = [];
    const files = projectSources(root);
    const sources: { file: string, text: string }[] = [];
    for (const f of files) {
        let text: string;
        try { if (fs.statSync(f).size > MAX_FILE) continue; text = fs.readFileSync(f, "utf-8"); } catch { continue; }
        const file = path.relative(root, f);
        sources.push({ file, text });
        findings.push(...checkSource(file, text));
    }
    findings.push(...checkInterceptor(sources), ...checkGitignore(root));
    return {
        root, files: files.length, findings,
        errors: findings.filter(f => f.severity === "error").length,
        warnings: findings.filter(f => f.severity === "warning").length,
    };
}

export function formatCheck(r: ICheckResult, color = true): string {
    const { red, yellow, dim, green, bold } = color ? palette() : { red: (s: string) => s, yellow: (s: string) => s, dim: (s: string) => s, green: (s: string) => s, bold: (s: string) => s };
    const out: string[] = [];
    for (const f of r.findings)
        out.push(`${f.severity === "error" ? red("✗") : yellow("!")} ${f.file}:${f.line}  ${f.message} ${dim(`[${f.rule}]`)}`);
    out.push("");
    out.push(r.findings.length
        ? `${bold(`${r.errors} error${r.errors === 1 ? "" : "s"}, ${r.warnings} warning${r.warnings === 1 ? "" : "s"}`)} ${dim(`in ${r.files} files`)}`
        : green(`✓ ${r.files} files, nothing found`));
    if (r.findings.length) out.push(dim("A line (or the line above) with `// bmfk-check-ignore <rule> — why` skips that rule there."));
    return out.join("\n");
}

export function Check(args: string[]): number {
    const json = args.includes("--json"), strict = args.includes("--strict");
    const rest = args.filter(a => a !== "--json" && a !== "--strict");
    if (rest.length > 1 || rest.some(a => a.startsWith("-"))) {
        console.error("Usage: bmfk check [folder] [--json] [--strict]");
        return 2;
    }
    const r = checkProject(path.resolve(rest[0] ?? "."));
    if (json) console.log(JSON.stringify(r, null, 2));
    else console.log(formatCheck(r));
    return r.errors > 0 || (strict && r.warnings > 0) ? 1 : 0;
}
