import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "fs";
import os from "os";
import path from "path";
import { spawn } from "child_process";
import { handleMcpMessage, describeProject, IMcpContext, MCP_TOOLS } from "../src/apiServer/deployment/Mcp";
import { projectFiles } from "../src/apiServer/deployment/ProjectInit";
import { withMcpServer } from "../src/apiServer/deployment/Agents";

function project(): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bmfk-mcp-"));
    for (const [rel, text] of Object.entries(projectFiles({ name: "svc", port: 8080, db: "mysql" }))) {
        fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
        fs.writeFileSync(path.join(dir, rel), text);
    }
    fs.writeFileSync(path.join(dir, "src/endpoints/Health.ts"), `import { BaseEndpoint } from "@bmfk/api";
export class Health extends BaseEndpoint {
    constructor() { super("health"); this.registerEndpoints([
        { endpoint: "ping", handler: this.ping, ignoreInterceptor: true },   // load balancer
    ]); }
    async ping() { return { data: "ok" }; }
}
`);
    return dir;
}

function docs(): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bmfk-docs-"));
    fs.writeFileSync(path.join(dir, "README.md"), "# Index\n");
    fs.writeFileSync(path.join(dir, "database.md"), "# Database\n\nMySQL through DBService.\n\n## Queries\n\nREQ_DB.request with @placeholders; values are escaped.\n");
    fs.writeFileSync(path.join(dir, "validation.md"), "# Validation models\n\nSample objects.\n");
    return dir;
}

const call = async (ctx: IMcpContext, name: string, args: any = {}) => {
    const r = await handleMcpMessage({ jsonrpc: "2.0", id: 7, method: "tools/call", params: { name, arguments: args } }, ctx);
    return { text: r.result.content[0].text as string, isError: r.result.isError as boolean };
};

test("bmfk mcp: initialize, tools/list, unknown method; notifications get no answer", async () => {
    const ctx: IMcpContext = { root: project(), docsDir: docs(), version: "1.7.1" };
    const init = await handleMcpMessage({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } } }, ctx);
    assert.equal(init.result.protocolVersion, "2025-06-18");
    assert.equal(init.result.serverInfo.name, "bmfk");
    assert.ok(init.result.capabilities.tools);
    const odd = await handleMcpMessage({ jsonrpc: "2.0", id: 2, method: "initialize", params: { protocolVersion: "1999-01-01" } }, ctx);
    assert.equal(odd.result.protocolVersion, "2025-11-25", "an unknown version gets the newest we speak");
    assert.equal(await handleMcpMessage({ jsonrpc: "2.0", method: "notifications/initialized" }, ctx), null);
    const list = await handleMcpMessage({ jsonrpc: "2.0", id: 3, method: "tools/list" }, ctx);
    assert.deepEqual(list.result.tools.map((t: any) => t.name), MCP_TOOLS.map(t => t.name));
    assert.ok(list.result.tools.every((t: any) => t.annotations.readOnlyHint === true && t.inputSchema.type === "object"));
    const none = await handleMcpMessage({ jsonrpc: "2.0", id: 4, method: "resources/list" }, ctx);
    assert.equal(none.error.code, -32601);
    const bad = await handleMcpMessage({ jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "deploy" } }, ctx);
    assert.equal(bad.error.code, -32602);
});

test("bmfk mcp: docs, only pages of the package's docs folder", async () => {
    const ctx: IMcpContext = { root: project(), docsDir: docs(), version: "x" };
    assert.match((await call(ctx, "docs_list")).text, /^database — Database: MySQL through DBService\./m);
    assert.match((await call(ctx, "docs_get", { page: "database" })).text, /@placeholders/);
    const outside = await call(ctx, "docs_get", { page: "../package" });
    assert.equal(outside.isError, true);
    const found = await call(ctx, "docs_search", { query: "REQ_DB escaped" });
    assert.match(found.text, /database › Queries/);
});

test("bmfk mcp: the project's endpoints and services, check, validation models, errors", async () => {
    const root = project();
    const ctx: IMcpContext = { root, docsDir: null, version: "x" };
    const d = describeProject(root);
    assert.deepEqual(d.services, ["DBService", "LogService", "APIService"].sort());
    const greet = d.endpoints.find(e => e.endpoint === "greet")!;
    assert.deepEqual({ base: greet.base, public: greet.public, validated: greet.validated }, { base: "example", public: false, validated: true });
    assert.equal(d.endpoints.find(e => e.endpoint === "ping")!.public, true);
    assert.equal(d.interceptor, true);
    assert.match((await call(ctx, "check")).text, /nothing found/);
    fs.writeFileSync(path.join(root, "src/Main.ts"), fs.readFileSync(path.join(root, "src/Main.ts"), "utf-8").replace(/interceptor: new ApiKeyInterceptor\(Config\.API_KEY\),/, ""));
    const open = describeProject(root);
    assert.equal(open.interceptor, false);
    assert.match(open.note, /open to anyone/);

    assert.match((await call(ctx, "check")).text, /no-interceptor/);
    fs.appendFileSync(path.join(root, "src/endpoints/Health.ts"), "\nconsole.log(`SELECT * FROM t WHERE id = ${1}`);\n");
    const r = JSON.parse((await call(ctx, "check", { json: true })).text);
    assert.deepEqual(r.findings.map((f: any) => f.rule).sort(), ["console", "no-interceptor", "sql-from-data"]);

    const vm = JSON.parse((await call(ctx, "validation_model", {
        model: { amount: 100, status: "", $__status_values: ["new", "paid"], note: "", $__note_optional: true },
        request: { amount: "x", status: "lost" },
    })).text);
    assert.equal(vm.fields.amount.type, "number");
    assert.deepEqual(vm.fields.status.values, ["new", "paid"]);
    assert.equal(vm.fields.note.optional, true);
    assert.match(vm.note, /amount \(100\)/);
    assert.equal(vm.request.passes, false);
    assert.ok(vm.request.problems.length >= 2);

    assert.match((await call(ctx, "errors_list")).text, /^NOT_FOUND: code 13, "Not found", HTTP 404$/m);
});

test("bmfk agents: .mcp.json gets the bmfk server; other servers and a broken file are left alone", () => {
    const fresh = JSON.parse(withMcpServer("")!);
    assert.deepEqual(fresh, { mcpServers: { bmfk: { command: "npx", args: ["bmfk", "mcp"] } } });
    const theirs = JSON.stringify({ mcpServers: { db: { command: "x" } } });
    const merged = JSON.parse(withMcpServer(theirs)!);
    assert.deepEqual(Object.keys(merged.mcpServers), ["db", "bmfk"]);
    const custom = JSON.stringify({ mcpServers: { bmfk: { command: "node", args: ["x"] } } });
    assert.equal(withMcpServer(custom), custom, "their own bmfk entry stays");
    assert.equal(withMcpServer("{ broken"), null);
});

test("bmfk mcp over stdio: only protocol messages on stdout", async () => {
    const cli = path.resolve(__dirname, "../src/apiServer/deployment/cli.js");
    const child = spawn(process.execPath, [cli, "mcp", project()], { stdio: ["pipe", "pipe", "pipe"] });
    let out = "";
    child.stdout.on("data", b => { out += b; });
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18" } }) + "\n");
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");
    child.stdin.write("not json\n");
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "project_describe", arguments: {} } }) + "\n");
    child.stdin.end();
    const code = await new Promise<number | null>(res => child.on("close", res));
    assert.equal(code, 0);
    const msgs = out.trim().split("\n").map(l => JSON.parse(l));
    assert.deepEqual(msgs.map(m => m.id), [1, null, 2]);
    assert.equal(msgs[1].error.code, -32700);
    assert.match(msgs[2].result.content[0].text, /"greet"/);
});
