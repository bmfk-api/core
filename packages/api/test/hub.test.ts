import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "fs";
import os from "os";
import path from "path";
import { startApi, exitWhenDone, waitFor } from "./helpers";
import { PasswordHash } from "../src/apiServer/helper/PasswordHash";
import { MonitorAuth } from "../src/apiServer/monitor/MonitorAuth";
import { Hub } from "../src/apiServer/hub/Hub";
import { Fleet } from "../src/apiServer/hub/Fleet";
import { InterceptorSignedAuth } from "../src/apiServer/interceptors/InterceptorSignedAuth";
import { userProblems } from "../src/apiServer/deployment/ConfigRules";
import { DeployerTotp } from "../src/apiServer/review/DeployerTotp";
import { DeployLog } from "../src/apiServer/deployment/DeployLog";
import { REQ_DEPLOYMENT_CONFIG, PROJECT_CONFIG_MODEL } from "../src/apiServer/deployment/ConfigService";
import { Validator } from "../src/apiServer/helper/Validator";
import { ControlError } from "../src/apiServer/control/Control";
import { Authenticator, totpCode } from "./softAuthenticator";

exitWhenDone();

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

const ciKey = InterceptorSignedAuth.generateKeyPair().publicKey;
const deployer: any = { setup: { deploy_roots: ["/var/node", "/var/www"], nginx_dirs: ["/etc/nginx/node-projects"], switch_commands: ["/usr/sbin/nginx -s reload"],
    users: [{ login: "ci", public_key: ciKey, can_deploy: true, can_review: false, hub_access: false }] },
    isHubIpAllowed: (ip?: string) => deployer.allow, deployerDirs: () => [],
    notices: [] as string[], securityNotice: (where: string, login: string, what: string) => { deployer.notices.push(`${where} ${login} ${what}`); } };
deployer.allow = true;

const ready = (async () => {
    const hash = await PasswordHash.hash(password);
    deployer.setup.users.push(
        { login: "igor", password: hash, email: "igor@example.com", can_deploy: false, can_review: true, hub_access: true, can_admin: true },
        { login: "ann", password: hash, can_deploy: false, can_review: false, hub_access: true },
        { login: "lead", password: hash, email: "lead@example.com", can_deploy: false, can_review: true, hub_access: false },
    );
    REQ_DEPLOYMENT_CONFIG.listener = async () => new Map<string, any>([
        ["shop", { name: "shop", description: "The shop", runner: "systemd", nginx: { domain: "shop.example.com" } }],
        ["ledger", { name: "ledger", description: "", runner: "systemd", monitor_url: "https://ledger.example.com/api/sm/html" }],
        ["blog", { name: "blog", description: "", runner: "none" }],
    ]);
    const hub = new Hub(deployer, { projectName: "deployer", baseEndPoint: "/api/" } as any, dir);
    hub.fleet = new Fleet(dir, fakeCall);
    await startApi(PORT, [], { projectName: "deployer", endpoints: [hub] } as any);
})();

const call = async (ep: string, body: unknown = {}, token?: string) => {
    const r = await fetch(`${ORIGIN}/api/hub/${ep}`, { method: "POST", headers: { "content-type": "application/json", origin: ORIGIN, ...(token ? { authorization: "Bearer " + token } : {}) }, body: JSON.stringify(body) });
    return { status: r.status, body: await r.json() as any };
};

test("hub: an enrolled reviewer signs in with the same code, sees every project and opens a monitor as admin", async () => {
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
    assert.equal(byName.ledger.role, "admin");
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

test("hub: first sign-in enrolls 2FA; every project; hub_access taken away means signed out", async () => {
    await ready;
    assert.equal((await call("login", { login: "lead", password })).status, 401);   // can_review only: no hub
    // No 2FA yet and no set-up window opened by an administrator: refused, with the same answer as a wrong password.
    const closed = await call("login", { login: "ann", password });
    assert.equal(closed.status, 401);
    assert.equal(closed.body.error.details, (await call("login", { login: "ann", password: "wrong password!!" })).body.error.details);
    const ann0 = deployer.setup.users.find((u: any) => u.login === "ann");
    ann0.enroll_until = new Date(Date.now() - 1000).toISOString();
    assert.equal((await call("login", { login: "ann", password })).status, 401);
    ann0.enroll_until = new Date(Date.now() + 30 * 60_000).toISOString();
    const first = await call("login", { login: "ann", password });
    assert.equal(first.status, 200);
    assert.equal(first.body.data.enrollmentRequired, true);
    const secret = first.body.data.secret;
    const enrolled = await call("enroll2fa", { enrollmentToken: first.body.data.enrollmentToken, totp: totpCode(secret) });
    assert.equal(enrolled.status, 200, JSON.stringify(enrolled.body));
    assert.ok(deployer.notices.some((n: string) => /^hub ann 2FA set up from/.test(n)), "the set-up is announced");
    // Shared with the review page.
    assert.equal(new DeployerTotp(path.join(dir, ".review")).secretFor("ann"), secret);
    const token = enrolled.body.data.token;

    const list = await call("projects", {}, token);
    assert.deepEqual(list.body.data.projects.map((p: any) => p.name), ["blog", "ledger", "shop"]);

    DeployLog.current = new DeployLog(path.join(dir, ".audit"));
    DeployLog.current.add({ project: "shop", action: "deploy", result: "ok", user: "ci" });
    DeployLog.current.add({ project: "ledger", action: "switch", result: "ok", user: "igor", slot: "green" });
    const hist = await call("history", {}, token);
    assert.deepEqual(hist.body.data.events.map((e: any) => e.project), ["ledger", "shop"]);
    assert.equal((await call("history", { project: "nope" }, token)).status, 404);

    deployer.allow = false;
    assert.equal((await call("projects", {}, token)).status, 403);
    deployer.allow = true;

    const ann = deployer.setup.users.find((u: any) => u.login === "ann");
    ann.hub_access = false;
    assert.equal((await call("projects", {}, token)).status, 401);
    ann.hub_access = true;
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
    const bad = await call("project/draft", { project: { name: "Shop!", destination: "/var", deployers: ["ci"] }, login: "a b" }, token);
    assert.deepEqual(Object.keys(bad.body.data.problems).sort(), ["destination", "login", "name"]);
    assert.match((await call("project/draft", { project: { name: "shop", deployers: ["ci"] }, login: "ci" }, token)).body.data.problems.name, /already exists/);
    const more = await call("project/draft", { project: { name: "blog3", reviewers: ["nobody"], deployers: ["ci"], phones: ["call me"], emails: ["ops@example.com"],
        bluegreen: { blueKeys: ["PORT"], greenKeys: ["PORT"], onSwitch: "nginx -s reload" }, systemd: { memory_max: "lots" } }, login: "ci" }, token);
    assert.deepEqual(Object.keys(more.body.data.problems).sort(), ["bluegreen", "phones", "review", "systemd"]);
    const before = fs.readdirSync(dir).sort();
    const draft = await call("project/draft", { project: {
        name: "blog2", runner: "systemd", configKeys: ["DB_PASS", "API_KEY"], secrets: { mode: "default" },
        systemd: { memory_max: "1G", node_args: ["--max-old-space-size=768"], env: { TZ: "UTC" } },
        bluegreen: { blueKeys: ["PORT"], greenKeys: ["PORT"], onSwitch: "/usr/sbin/nginx -s reload" },
        nginx: { configDir: "/etc/nginx/node-projects", domain: "blog.example.com" },
        emails: ["ops@example.com", "lead@example.com"], phones: ["+37120000000"], liveness: "http://127.0.0.1:8055/api/liveness", chmod: "750",
        deployers: ["ci"], allowedIps: ["10.8.0.0/24", "203.0.113.7"], reviewers: ["lead", "igor"], reviewMode: "all", reviewHours: "48",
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
    assert.deepEqual(p.deployers, ["ci"]);
    assert.deepEqual([p.reviewers, p.review], [["lead", "igor"], { mode: "all", ttl_hours: 48 }]);
    assert.deepEqual(p.allowed_ips, ["10.8.0.0/24", "203.0.113.7"]);
    const refused = await call("project/draft", { project: { name: "blog4", deployers: ["igor"], allowedIps: ["10.8.0.0/99"] }, login: "ci" }, token);
    assert.deepEqual(Object.keys(refused.body.data.problems).sort(), ["allowedIps", "deployers"]);
    assert.match((await call("project/draft", { project: { name: "blog5" }, login: "ci" }, token)).body.data.problems.deployers, /at least one/);
    assert.equal(await Validator.validateStructure(PROJECT_CONFIG_MODEL, structuredClone(p)), undefined);
    assert.equal(await PasswordHash.verify(draft.body.data.deploy.token, p.token), true);
    assert.equal(draft.body.data.deploy.host, `${ORIGIN}/api/pckg/add`);
    assert.equal(draft.body.data.deploy.privateKey, "__PRIVATE_KEY__");
    assert.deepEqual(fs.readdirSync(dir).sort(), before);
    const hints = await call("project/hints", {}, token);
    assert.equal(hints.body.data.uploadUrl, `${ORIGIN}/api/pckg/add`);
    assert.deepEqual([hints.body.data.deployers, hints.body.data.reviewers], [["ci"], ["igor", "lead"]]);
    // The command after a switch: the reload that setup.json allows, unless the folder is root's — its script reloads nginx.
    const nginxDirs = deployer.setup.nginx_dirs, nginx = fs.mkdtempSync(path.join(os.tmpdir(), "hub-nginx-"));
    deployer.setup.nginx_dirs = [nginx];
    assert.equal((await call("project/hints", {}, token)).body.data.onSwitch, "/usr/sbin/nginx -s reload");
    if (process.getuid?.() !== 0) {
        fs.chmodSync(nginx, 0o555);
        assert.equal((await call("project/hints", {}, token)).body.data.onSwitch, "");
    }
    deployer.setup.nginx_dirs = nginxDirs;

    // Users and secrets: entries with hashes, nothing stored.
    const pw = "a long generated password";
    const mon = await call("credentials", { kind: "monitor", login: "ops", password: pw, role: "it" }, token);
    assert.equal(mon.body.data.entry.role, "it");
    assert.equal(await PasswordHash.verify(pw, mon.body.data.entry.password), true);
    const rev = await call("credentials", { kind: "user", login: "lead2", password: "short", email: "nope", can_review: true }, token);
    assert.deepEqual(Object.keys(rev.body.data.problems).sort(), ["email", "password"]);
    assert.match((await call("credentials", { kind: "user", login: "x" }, token)).body.data.problems.rights, /may do/);
    const key = InterceptorSignedAuth.generateKeyPair().publicKey;
    const person = await call("credentials", { kind: "user", login: "dana", password: pw, email: "dana@example.com", can_deploy: true, can_review: true, hub_access: true, public_key: key }, token);
    const entry = person.body.data.entry;
    assert.deepEqual({ ...entry, password: "" }, { login: "dana", public_key: key, password: "", email: "dana@example.com", can_deploy: true, can_review: true, hub_access: true });
    assert.equal(await PasswordHash.verify(pw, entry.password), true);
    assert.deepEqual(userProblems([entry]), []);
    // Deploying only: a key, no password.
    const ci2 = await call("credentials", { kind: "user", login: "ci2", can_deploy: true, public_key: key }, token);
    assert.deepEqual(ci2.body.data.entry, { login: "ci2", public_key: key, can_deploy: true, can_review: false, hub_access: false });
    const tok = await call("credentials", { kind: "token" }, token);
    assert.equal(await PasswordHash.verify(tok.body.data.token, tok.body.data.hash), true);
    assert.deepEqual(fs.readdirSync(dir).sort(), before);
});

test("hub: proposals — only with can_admin, kept in .pending until bmfk approve; bounds and rights checked", async () => {
    await ready;
    const ch = await call("passkey/challenge");
    const token = (await call("login", { login: "igor", password, passkey: igorKey.get(ch.body.data.challenge, ORIGIN, "localhost") })).body.data.token;
    assert.equal((await call("me", {}, token)).body.data.canAdmin, true);

    const outside = await call("project/draft", { project: { name: "tool", destination: "/opt/tool", deployers: ["ci"] }, login: "ci" }, token);
    assert.match(outside.body.data.problems.destination, /not inside deploy_roots/);

    const prop = await call("project/propose", { project: { name: "shop2", deployers: ["ci"], configKeys: ["DB_PASS"] }, login: "ci" }, token);
    assert.equal(prop.status, 200, JSON.stringify(prop.body));
    const id = prop.body.data.proposal;
    const stored = JSON.parse(fs.readFileSync(path.join(dir, ".pending", `${id}.json`), "utf-8"));
    assert.deepEqual([stored.kind, stored.by, stored.project.name, stored.project.config], ["project", "igor", "shop2", { DB_PASS: "" }]);
    assert.equal(fs.existsSync(path.join(dir, "shop2.json")), false);
    assert.match((await call("project/propose", { project: { name: "shop2", deployers: ["ci"] }, login: "ci" }, token)).body.data.problems.form, /already waiting/);

    // A change of a user: only what is given; can_admin / can_approve too, checked like the rest.
    const key = InterceptorSignedAuth.generateKeyPair().publicKey;
    const bad = await call("user/propose", { login: "ci", public_key: key, can_admin: true, can_approve: true }, token);
    assert.match(bad.body.data.problems.rights, /can_admin but no hub_access/);
    const change = await call("user/propose", { login: "ci", public_key: key, can_admin: false }, token);
    assert.equal(change.status, 200, JSON.stringify(change.body));
    assert.deepEqual(change.body.data.entry, { login: "ci", public_key: key });
    assert.equal(change.body.data.existing, true);
    const fresh = await call("user/propose", { login: "eve", hub_access: true }, token);
    assert.match(fresh.body.data.problems.rights, /needs a password for the hub/);

    // Without can_admin: no proposals.
    const igor = deployer.setup.users.find((u: any) => u.login === "igor");
    igor.can_admin = false;
    assert.equal((await call("project/propose", { project: { name: "shop3", deployers: ["ci"] }, login: "ci" }, token)).status, 403);
    assert.equal((await call("user/propose", { login: "x", can_deploy: true, public_key: key }, token)).status, 403);
    igor.can_admin = true;
});

test("hub: another password, or ten wrong codes inside a session, ends it together with the monitors opened from it", async () => {
    await ready;
    const igor = deployer.setup.users.find((u: any) => u.login === "igor");
    const signIn = async () => {
        const ch = await call("passkey/challenge");
        return call("login", { login: "igor", password, passkey: igorKey.get(ch.body.data.challenge, ORIGIN, "localhost") });
    };
    const ended = () => calls.filter(c => c.op === "sso-end" && c.args.login === "igor").length;

    const first = (await signIn()).body.data.token;
    calls.length = 0;
    const old = igor.password;
    igor.password = await PasswordHash.hash("another long password");
    assert.match((await call("projects", {}, first)).body.error.details, /changed/);
    await waitFor(() => ended() === 3);
    igor.password = old;
    assert.equal((await call("projects", {}, first)).status, 401);

    const second = (await signIn()).body.data.token;
    calls.length = 0;
    const add = () => call("passkey/register", { credential: { id: "x", attestationObject: "x", clientDataJSON: "x" }, totp: "000000" }, second);
    for (let i = 0; i < 9; i++) assert.equal((await add()).status, 401);
    assert.equal((await call("me", {}, second)).status, 200);
    assert.equal(ended(), 0);
    assert.equal((await add()).status, 401);
    assert.equal(ended(), 3);
    assert.equal((await call("me", {}, second)).status, 401);
    assert.match((await signIn()).body.error.details, /locked/);
});
