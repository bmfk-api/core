import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "fs";
import os from "os";
import path from "path";
import { CHECK_RULES, checkProject, checkSource } from "../src/apiServer/deployment/Check";
import { projectFiles } from "../src/apiServer/deployment/ProjectInit";

const rules = (code: string) => checkSource("x.ts", code).map(f => f.rule);

test("bmfk check: each rule finds what it is for", () => {
    const cases: Record<string, string> = {
        "sql-from-data": "const q = `SELECT * FROM users WHERE id = ${req.data.id}`;",
        "raw-sql-field": "fields: { created: dbField(req.data.when, { system: true }) }",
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
    for (const r of CHECK_RULES.filter(r => r.id !== "gitignore"))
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

test("bmfk check: placeholders, comments and a reasoned ignore are not findings", () => {
    assert.deepEqual(rules(`password: "_{{DB_PASS}}_",`), []);
    assert.deepEqual(rules(`// console.log("debug")`), []);
    assert.deepEqual(rules("/*\n console.log(1)\n*/"), []);
    assert.deepEqual(rules(`{ endpoint: "health", ignoreInterceptor: true },   // load balancer probe`), []);
    assert.deepEqual(rules(`// bmfk-check-ignore console — CLI output\nconsole.log("done");`), []);
    assert.deepEqual(rules(`const tokenUrl = "https://auth.example.com/token";`), [], "a URL is not a secret");
    assert.deepEqual(rules(`const hadPassword = "password" in cfg;`), [], "a property name");
    assert.deepEqual(rules(`const d = { privateKey: "__PRIVATE_KEY__" };`), [], "a marker");
    assert.deepEqual(rules(`logInfo("Values was changed in " + file);`), [], "log text");
    assert.deepEqual(rules(`logWarn("domain not set for " + name + " — seeding server_name=" + name);`), [], "log text");
    assert.deepEqual(rules(`const secretsFile = "/etc/node-secrets/app.json";`), [], "nor a path");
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
