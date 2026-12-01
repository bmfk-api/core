import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "fs";
import os from "os";
import path from "path";
import { startApi, exitWhenDone } from "./helpers";
import { PasswordHash } from "../src/apiServer/helper/PasswordHash";
import { MonitorAuth } from "../src/apiServer/monitor/MonitorAuth";
import { Hub } from "../src/apiServer/hub/Hub";
import { Fleet } from "../src/apiServer/hub/Fleet";
import { operatorProblems, operatorRole } from "../src/apiServer/hub/HubAuth";
import { DeployerTotp } from "../src/apiServer/review/DeployerTotp";
import { DeployLog } from "../src/apiServer/deployment/DeployLog";
import { REQ_DEPLOYMENT_CONFIG, PROJECT_CONFIG_MODEL } from "../src/apiServer/deployment/ConfigService";
import { Validator } from "../src/apiServer/helper/Validator";
import { ControlError } from "../src/apiServer/control/Control";
import { Authenticator, totpCode } from "./softAuthenticator";

exitWhenDone();

test("operators: problems are named, roles come from the project or \"*\"", async () => {
    const hash = await PasswordHash.hash("a long operator password");
    assert.deepEqual(operatorProblems([{ login: "igor", password: hash, projects: { "*": "analytic" } }]), []);
    const problems = operatorProblems([
        { login: "igor", password: "plain", projects: {} },
        { login: "igor", password: hash, projects: { shop: "root" } },
        { login: "a b", password: hash, projects: {} },
    ]);
    assert.equal(problems.length, 4, problems.join("\n"));
    assert.match(problems.join("\n"), /plain text/);
    assert.match(problems.join("\n"), /twice/);
    assert.match(problems.join("\n"), /"root"/);
    const op = { login: "igor", password: hash, projects: { "*": "analytic", shop: "admin", ledger: "nobody" } };
    assert.equal(operatorRole(op, "shop"), "admin");
    assert.equal(operatorRole(op, "blog"), "analytic");
    assert.equal(operatorRole(op, "ledger"), null);
    assert.equal(operatorRole({ ...op, projects: { shop: "it" } }, "blog"), null);
});

// ---- through the hub ----

const PORT = 18971;
const ORIGIN = `http://localhost:${PORT}`;
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hub-"));
const password = "a long operator password";
// "igor" is also a reviewer, already enrolled on the review page: the hub takes the same code.
const { secret: igorSecret } = MonitorAuth.generateTotpSecret("igor");
new DeployerTotp(path.join(dir, ".review")).save("igor", igorSecret);
const igorKey = new Authenticator();

const calls: { socket: string, op: string, args: any }[] = [];
const fakeCall = (async (socket: string, op: string, args?: any) => {
    calls.push({ socket, op, args });
    if (!socket.includes("shop")) throw new ControlError(`${op}: the app has no control socket open`, "unreachable");
    switch (op) {
        case "ping": return { pid: 1, project: "shop", slot: null, version: "1.2.3", node: "v24", uptimeSec: 7200, live: null, logLevel: "info" };
        case "metrics": return { requestsPerMin: 120, errorsPerMin: 1, inFlight: 0, connections: 3, loopDelayP99Ms: 12, loopDelayMeanMs: 2, loopUtilizationPct: 5, heapUsed: 50, heapLimit: 100, rss: 300 * 1048576 };
        case "alerts": return { boot: "b", seq: 1, open: [{ severity: "warning", text: "CPU 95% for 5 min", since: 1 }], events: [] };
        case "sso": return { ticket: "TICKET", path: "/api/sm/html", expiresInMs: 60000 };
        case "sso-end": return { ended: 1 };
    }
    throw new Error("unexpected " + op);
}) as any;

const deployer: any = { setup: { operators: [], users: [{ login: "ci", publicKey: "MCowBQYDK2VwAyEA" }] }, isHubIpAllowed: (ip?: string) => deployer.allow };
deployer.allow = true;

const ready = (async () => {
    const hash = await PasswordHash.hash(password);
    deployer.setup.operators = [
        { login: "igor", password: hash, projects: { "*": "analytic", shop: "admin" } },
        { login: "ann", password: hash, projects: { ledger: "it" } },
    ];
    REQ_DEPLOYMENT_CONFIG.listener = async () => new Map<string, any>([
        ["shop", { name: "shop", description: "The shop", pm2: false, runner: "systemd", nginx: { domain: "shop.example.com" } }],
        ["ledger", { name: "ledger", description: "", pm2: false, runner: "systemd", monitor_url: "https://ledger.example.com/api/sm/html" }],
        ["blog", { name: "blog", description: "", pm2: false, runner: "none" }],
    ]);
    const hub = new Hub(deployer, { projectName: "deployer", baseEndPoint: "/api/" } as any, dir);
    hub.fleet = new Fleet(dir, fakeCall);
    await startApi(PORT, [], { projectName: "deployer", endpoints: [hub] } as any);
})();

const call = async (ep: string, body: unknown = {}, token?: string) => {
    const r = await fetch(`${ORIGIN}/api/hub/${ep}`, { method: "POST", headers: { "content-type": "application/json", origin: ORIGIN, ...(token ? { authorization: "Bearer " + token } : {}) }, body: JSON.stringify(body) });
    return { status: r.status, body: await r.json() as any };
};

test("hub: an enrolled reviewer signs in with the same code, sees their projects and opens a monitor", async () => {
    await ready;
    assert.equal((await call("login", { login: "igor", password: "wrong password!!", totp: totpCode(igorSecret) })).status, 401);
    const s = await call("login", { login: "igor", password, totp: totpCode(igorSecret) });
    assert.equal(s.status, 200, JSON.stringify(s.body));
    const token = s.body.data.token;

    const list = await call("projects", {}, token);
    assert.equal(list.status, 200, JSON.stringify(list.body));
    const byName = Object.fromEntries(list.body.data.projects.map((p: any) => [p.name, p]));
    assert.deepEqual(Object.keys(byName), ["blog", "ledger", "shop"]);
    assert.equal(byName.shop.role, "admin");
    assert.equal(byName.shop.health, "warning");
    assert.equal(byName.shop.processes[0].version, "1.2.3");
    assert.equal(byName.shop.processes[0].heapPct, 50);
    assert.equal(byName.ledger.role, "analytic");
    assert.equal(byName.ledger.health, "down");
    assert.equal(byName.blog.health, "unknown");
    assert.equal(byName.blog.monitor, false);

    calls.length = 0;
    const open = await call("open", { project: "shop" }, token);
    assert.equal(open.status, 200, JSON.stringify(open.body));
    assert.equal(open.body.data.url, "https://shop.example.com/api/sm/html#sso=TICKET");
    assert.deepEqual(calls.find(c => c.op === "sso")?.args, { login: "igor", role: "admin" });
    const down = await call("open", { project: "ledger" }, token);
    assert.equal(down.status, 400);
    assert.match(down.body.error.details, /isn't running/);
    assert.equal((await call("open", { project: "blog" }, token)).status, 400);
    assert.equal((await call("open", { project: "nope" }, token)).status, 404);

    // Face ID / Touch ID: added with a fresh code (a session alone is not enough).
    const me = await call("me", {}, token);
    assert.equal(me.body.data.passkeysAvailable, true);
    const opt = await call("passkey/options", {}, token);
    assert.equal(opt.body.data.rp.id, "localhost");
    assert.equal((await call("passkey/register", { credential: igorKey.create(opt.body.data.challenge, ORIGIN, "localhost"), name: "iPhone", totp: "000000" }, token)).status, 401);
    const opt2 = await call("passkey/options", {}, token);
    const reg = await call("passkey/register", { credential: igorKey.create(opt2.body.data.challenge, ORIGIN, "localhost"), name: "iPhone", totp: totpCode(igorSecret, 1) }, token);
    assert.equal(reg.status, 200, JSON.stringify(reg.body));
    assert.deepEqual(reg.body.data.map((p: any) => p.name), ["iPhone"]);
    assert.ok(fs.existsSync(path.join(dir, ".hub", "passkeys.json")));

    // Sign-out ends the monitor sessions opened from here.
    calls.length = 0;
    await call("logout", {}, token);
    assert.deepEqual(calls.filter(c => c.op === "sso-end").map(c => path.basename(path.dirname(c.socket))).sort(), ["blog", "ledger", "shop"]);
    assert.equal((await call("projects", {}, token)).status, 401);
});

test("hub: first sign-in enrolls 2FA; only the operator's own projects; removed from setup.json means signed out", async () => {
    await ready;
    const first = await call("login", { login: "ann", password });
    assert.equal(first.status, 200);
    assert.equal(first.body.data.enrollmentRequired, true);
    const secret = first.body.data.secret;
    const enrolled = await call("enroll2fa", { enrollmentToken: first.body.data.enrollmentToken, totp: totpCode(secret) });
    assert.equal(enrolled.status, 200, JSON.stringify(enrolled.body));
    // Shared with the review page.
    assert.equal(new DeployerTotp(path.join(dir, ".review")).secretFor("ann"), secret);
    const token = enrolled.body.data.token;

    const list = await call("projects", {}, token);
    assert.deepEqual(list.body.data.projects.map((p: any) => p.name), ["ledger"]);
    assert.equal((await call("open", { project: "shop" }, token)).status, 404);

    // The journal: only the operator's projects.
    DeployLog.current = new DeployLog(path.join(dir, ".audit"));
    DeployLog.current.add({ project: "shop", action: "deploy", result: "ok", user: "ci" });
    DeployLog.current.add({ project: "ledger", action: "switch", result: "ok", user: "igor", slot: "green" });
    const hist = await call("history", {}, token);
    assert.deepEqual(hist.body.data.events.map((e: any) => e.project), ["ledger"]);
    assert.equal((await call("history", { project: "shop" }, token)).status, 404);

    deployer.allow = false;
    assert.equal((await call("projects", {}, token)).status, 403);
    deployer.allow = true;

    const before = deployer.setup.operators;
    deployer.setup.operators = before.filter((o: any) => o.login !== "ann");
    assert.equal((await call("projects", {}, token)).status, 401);
    deployer.setup.operators = before;
});

test("hub: Face ID / Touch ID instead of the code — with the password, for its own operator only", async () => {
    await ready;
    const a = igorKey;
    const ch = await call("passkey/challenge");
    const ok = await call("login", { login: "igor", password, passkey: a.get(ch.body.data.challenge, ORIGIN, "localhost") });
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
    // Not without the password; not another operator's.
    const ch2 = await call("passkey/challenge");
    assert.equal((await call("login", { login: "igor", password: "wrong password!!", passkey: a.get(ch2.body.data.challenge, ORIGIN, "localhost") })).status, 401);
    const ch3 = await call("passkey/challenge");
    assert.equal((await call("login", { login: "ann", password, passkey: a.get(ch3.body.data.challenge, ORIGIN, "localhost") })).status, 401);
    // The monitor's own passkeys are a different store.
    assert.equal(fs.existsSync(path.join(dir, ".review", "passkeys.json")), false);

    // A new project: text to paste, nothing written on the deployer.
    const token = ok.body.data.token;
    const bad = await call("project/draft", { project: { name: "Shop!", destination: "/var" }, login: "a b" }, token);
    assert.deepEqual(Object.keys(bad.body.data.problems).sort(), ["destination", "login", "name"]);
    assert.match((await call("project/draft", { project: { name: "shop" }, login: "ci" }, token)).body.data.problems.name, /already exists/);
    const more = await call("project/draft", { project: { name: "blog3", review: { reviewers: ["nobody"] }, phones: ["call me"], emails: ["ops@example.com"],
        bluegreen: { blueKeys: ["PORT"], greenKeys: ["PORT"], onSwitch: "nginx -s reload" }, systemd: { memory_max: "lots" } }, login: "ci" }, token);
    assert.deepEqual(Object.keys(more.body.data.problems).sort(), ["bluegreen", "phones", "review", "systemd"]);
    const before = fs.readdirSync(dir).sort();
    const draft = await call("project/draft", { project: {
        name: "blog2", runner: "systemd", configKeys: ["DB_PASS", "API_KEY"], secrets: { mode: "default" },
        systemd: { memory_max: "1G", node_args: ["--max-old-space-size=768"], env: { TZ: "UTC" } },
        bluegreen: { blueKeys: ["PORT"], greenKeys: ["PORT"], onSwitch: "/usr/sbin/nginx -s reload" },
        nginx: { configDir: "/etc/nginx/node-projects", domain: "blog.example.com" },
        emails: ["ops@example.com", "lead@example.com"], phones: ["+37120000000"], liveness: "http://127.0.0.1:8055/api/liveness", chmod: "750",
        users: ["ci"], allowedIps: ["10.8.0.0/24", "203.0.113.7"],
    }, login: "ci" }, token);
    assert.equal(draft.status, 200, JSON.stringify(draft.body));
    const p = draft.body.data.project;
    assert.equal(draft.body.data.path, path.join(dir, "blog2.json"));
    assert.equal(p.runner, "systemd");
    assert.deepEqual(p.config, { DB_PASS: "", API_KEY: "" });   // keys only: the values never leave the browser
    assert.deepEqual(p.bluegreen.blue_config, { PORT: "" });
    assert.deepEqual(p.bluegreen.on_switch, ["/usr/sbin/nginx", "-s", "reload"]);
    assert.deepEqual(p.systemd, { node_args: ["--max-old-space-size=768"], env: { TZ: "UTC" }, memory_max: "1G" });
    assert.deepEqual(p.email, ["ops@example.com", "lead@example.com"]);
    assert.deepEqual(p.phone, ["+37120000000"]);
    assert.equal(p.chmod, 750);
    assert.deepEqual(p.secrets, {});
    assert.deepEqual(p.users, ["ci"]);
    assert.deepEqual(p.allowed_ips, ["10.8.0.0/24", "203.0.113.7"]);
    const refused = await call("project/draft", { project: { name: "blog4", users: ["igor"], allowedIps: ["10.8.0.0/99"] }, login: "ci" }, token);
    assert.deepEqual(Object.keys(refused.body.data.problems).sort(), ["allowedIps", "users"]);
    assert.equal(await Validator.validateStructure(PROJECT_CONFIG_MODEL, structuredClone(p)), undefined);
    assert.equal(await PasswordHash.verify(draft.body.data.deploy.token, p.token), true);
    assert.equal(draft.body.data.deploy.host, `${ORIGIN}/api/pckg/add`);
    assert.equal(draft.body.data.deploy.privateKey, "__PRIVATE_KEY__");
    assert.deepEqual(fs.readdirSync(dir).sort(), before);
    const hints = await call("project/hints", {}, token);
    assert.equal(hints.body.data.uploadUrl, `${ORIGIN}/api/pckg/add`);

    // Users and secrets: entries with hashes, nothing stored.
    const pw = "a long generated password";
    const mon = await call("credentials", { kind: "monitor", login: "ops", password: pw, role: "it" }, token);
    assert.equal(mon.body.data.entry.role, "it");
    assert.equal(await PasswordHash.verify(pw, mon.body.data.entry.password), true);
    const rev = await call("credentials", { kind: "reviewer", login: "lead", password: "short", email: "nope" }, token);
    assert.deepEqual(Object.keys(rev.body.data.problems).sort(), ["email", "password"]);
    const opr = await call("credentials", { kind: "operator", login: "ann", password: pw, projects: [["*", "analytic"], ["shop", "admin"]] }, token);
    assert.deepEqual(opr.body.data.entry.projects, { "*": "analytic", shop: "admin" });
    assert.deepEqual(operatorProblems([opr.body.data.entry]), []);
    const tok = await call("credentials", { kind: "token" }, token);
    assert.equal(await PasswordHash.verify(tok.body.data.token, tok.body.data.hash), true);
    assert.deepEqual(fs.readdirSync(dir).sort(), before);
});
