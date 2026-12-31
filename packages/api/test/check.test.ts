import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "fs";
import os from "os";
import path from "path";
import { CHECK_RULES, checkInterceptor, checkProject, checkSource } from "../src/apiServer/deployment/Check";
import { projectFiles } from "../src/apiServer/deployment/ProjectInit";

const rules = (code: string) => checkSource("x.ts", code).map(f => f.rule);

test("bmfk check: each rule finds what it is for", () => {
    const cases: Record<string, string> = {
        "sql-from-data": "const q = `SELECT * FROM users WHERE id = ${req.data.id}`;",
        "raw-sql-field": "fields: { created: dbField(req.data.when, { system: true }) }",
        "quoted-placeholder": `query: "SELECT * FROM users WHERE id = '@id'",`,
        "secret-in-code": `const dbPassword = "hunter2hunter2";`,
        "private-key-in-code": `const k = "-----BEGIN PRIVATE KEY-----MC4CAQ";`,
        "cors-any": `corsHostWhiteList: ["*"],`,
        "production-off": "isProductionEnvironment: false,",
        "deep-import": `import { X } from "@bmfk/api/dist/apiServer/APIService";`,
        "trusted-proxies-any": `trustedProxies: ["0.0.0.0/0"],`,
        "public-endpoint": `{ endpoint: "open", handler: this.open, ignoreInterceptor: true },`,
        "console": `console.log("user", user);`,
        "error-detail-to-client": "return { error: { ...DefaultErrors.DB_ERROR, details: e.message } };",
        "manual-validation": `if (typeof req.data.amount !== "number") throw x;`,
    };
    // These two look at the project as a whole: below.
    for (const r of CHECK_RULES.filter(r => r.id !== "gitignore" && r.id !== "no-interceptor"))
        assert.ok(cases[r.id], `a case for ${r.id}`);
    for (const [rule, code] of Object.entries(cases))
        assert.ok(rules(code).includes(rule), `${rule}: ${code} → ${rules(code).join(",") || "nothing"}`);
});

test("bmfk check: SQL split over lines and concatenation are found; @placeholders are not", () => {
    assert.ok(rules("const q = `\n  UPDATE orders\n  SET status = '${s}'\n  WHERE id = 1`;").includes("sql-from-data"));
    assert.ok(rules(`const q = "SELECT * FROM t WHERE id = " + id;`).includes("sql-from-data"));
    assert.deepEqual(rules(`await REQ_DB.request({ query: "SELECT id FROM users WHERE id = @id", fields: { id: req.data.id } });`), []);
    assert.deepEqual(rules("logInfo(`order ${id} paid`);"), [], "a template without SQL");
});

test("bmfk check: a placeholder in quotes, wherever the query is written", () => {
    const at = (code: string) => checkSource("x.ts", code).filter(f => f.rule === "quoted-placeholder").map(f => f.line);
    assert.deepEqual(at("const q = `\n  SELECT id FROM users\n  WHERE name LIKE '%@q%'\n    AND status = @status\n    AND id = '@id'`;"), [3, 5]);
    assert.deepEqual(at(`where.push("AND id = '@id'");`), [1], "a part of a query");
    assert.deepEqual(at(`const q = 'UPDATE users SET name = \\'@name\\' WHERE id = @id';`), [1]);
    assert.deepEqual(at("await run(`select id from users where id = '@id'`);"), [1]);
    for (const fine of [
        "`SELECT id FROM users WHERE name LIKE CONCAT('%', @q, '%') AND kind = 'user'`",
        "`SELECT id FROM users WHERE email = 'ann@example.com'`",
        "import x from '@types/node';",
        "if (mention === '@here') notify();",
        `logInfo("Nobody is called like '@bob' or '@ann'");`,
        "// `SELECT id FROM users WHERE id = '@id'` was wrong",
        "/**\n * never `WHERE id = '@id'`\n */",
    ]) assert.deepEqual(at(fine), [], fine);
});

test("bmfk check: placeholders, comments and a reasoned ignore are not findings", () => {
    assert.deepEqual(rules(`password: "_{{DB_PASS}}_",`), []);
    assert.deepEqual(rules(`// console.log("debug")`), []);
    assert.deepEqual(rules("/*\n console.log(1)\n*/"), []);
    assert.deepEqual(rules(`{ endpoint: "health", ignoreInterceptor: true },   // load balancer probe`), []);
    assert.deepEqual(rules(`// bmfk-check-ignore console — CLI output\nconsole.log("done");`), []);
    assert.deepEqual(rules("logs.output = item => console.log(logLine(item));"), [], "how the log prints");
    assert.deepEqual(rules(`const tokenUrl = "https://auth.example.com/token";`), [], "a URL is not a secret");
    assert.deepEqual(rules(`const hadPassword = "password" in cfg;`), [], "a property name");
    assert.deepEqual(rules(`const d = { privateKey: "__PRIVATE_KEY__" };`), [], "a marker");
    assert.deepEqual(rules(`logInfo("Values was changed in " + file);`), [], "log text");
    assert.deepEqual(rules(`logWarn("domain not set for " + name + " — seeding server_name=" + name);`), [], "log text");
    assert.deepEqual(rules(`const secretsFile = "/etc/node-secrets/app.json";`), [], "nor a path");
});

test("bmfk check: an APIService that nobody guards", () => {
    const service = (options: string) => ({ file: "Main.ts", text: `import { APIService } from "@bmfk/api";\n\nconst api = new APIService(getDefaultOptions({\n${options}\n  endpoints: [new Orders()],\n}));` });
    const orders = (...endpoints: string[]) => ({ file: "Orders.ts", text: endpoints.map(e => `{ ${e} },`).join("\n") });
    const guarded = `endpoint: "list", handler: this.list`;
    const open = `endpoint: "health", handler: this.health, ignoreInterceptor: true`;

    const found = checkInterceptor([service(""), orders(guarded, open)]);
    assert.deepEqual(found.map(f => [f.rule, f.severity, f.file, f.line]), [["no-interceptor", "warning", "Main.ts", 3]]);
    assert.equal(checkInterceptor([service("  // interceptor: new Auth(),"), orders(guarded)]).length, 1, "commented out is not there");

    assert.deepEqual(checkInterceptor([service("  interceptor: new Auth(),"), orders(guarded)]), []);
    assert.deepEqual(checkInterceptor([service("  interceptor,"), orders(guarded)]), []);
    assert.deepEqual(checkInterceptor([service(""), { file: "Options.ts", text: "options.interceptor = new Auth();" }, orders(guarded)]), []);
    assert.deepEqual(checkInterceptor([service(""), orders(open)]), [], "every endpoint says it is public");
    assert.deepEqual(checkInterceptor([service("")]), [], "no endpoints of its own: a microservice");
    assert.deepEqual(checkInterceptor([orders(guarded)]), [], "a library of endpoints");
    const skipped = service("");
    skipped.text = skipped.text.replace("const api", "// bmfk-check-ignore no-interceptor — behind the gateway only\nconst api");
    assert.deepEqual(checkInterceptor([skipped, orders(guarded)]), []);
});

test("bmfk check: the project init template is clean; deploy.json outside .gitignore is an error", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bmfk-check-"));
    for (const db of [null, "mysql"] as const) {
        for (const [rel, text] of Object.entries(projectFiles({ name: "svc", port: 8080, db }))) {
            fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
            fs.writeFileSync(path.join(dir, rel), text);
        }
        const r = checkProject(dir);
        assert.deepEqual(r.findings, [], JSON.stringify(r.findings));
        assert.ok(r.files >= 4);
    }
    fs.writeFileSync(path.join(dir, "deploy.json"), "{}");
    fs.writeFileSync(path.join(dir, ".gitignore"), "node_modules/\n");
    const r = checkProject(dir);
    assert.ok(r.findings.some(f => f.rule === "gitignore" && f.message.includes("deploy.json")));
    assert.ok(r.findings.some(f => f.rule === "gitignore" && f.message.includes(".env")));
    assert.ok(r.errors >= 2);
});
