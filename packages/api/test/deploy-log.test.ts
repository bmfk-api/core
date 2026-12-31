import { test } from "node:test";
import assert from "node:assert/strict";
import crypto from "crypto";
import fs from "fs";
import os from "os";
import path from "path";
import { DeployLog } from "../src/apiServer/deployment/DeployLog";
import { DeployerService } from "../src/apiServer/deployment/DeployerService";

const tmp = (p: string) => fs.mkdtempSync(path.join(os.tmpdir(), p));

test("deploy journal: newest first, by project, paged; old months gzipped and still read", () => {
    const dir = tmp("deploylog-");
    const log = new DeployLog(dir);
    const month = (m: number, d: number) => Date.UTC(2026, m, d, 12);
    log.add({ at: month(6, 1), project: "shop", action: "deploy", result: "ok", user: "ci" });
    log.add({ at: month(7, 1), project: "blog", action: "deploy", result: "failed", user: "ci", detail: "npm ci failed" });
    log.add({ at: month(10, 1), project: "shop", action: "switch", result: "ok", user: "igor", slot: "green" });
    log.add({ at: month(10, 2), project: "shop", action: "restore", result: "ok", user: "igor" });

    log.compact(month(10, 15));
    const files = fs.readdirSync(dir).sort();
    assert.deepEqual(files, ["deploys-2026-07.jsonl.gz", "deploys-2026-08.jsonl.gz", "deploys-2026-11.jsonl"]);
    assert.equal(fs.statSync(path.join(dir, "deploys-2026-11.jsonl")).mode & 0o777, 0o600);

    assert.deepEqual(log.list().events.map(e => e.action), ["restore", "switch", "deploy", "deploy"]);
    assert.deepEqual(log.list({ project: "shop" }).events.map(e => e.at), [month(10, 2), month(10, 1), month(6, 1)]);
    assert.deepEqual(log.list({ projects: new Set(["blog"]) }).events.map(e => e.project), ["blog"]);
    const page = log.list({ limit: 2 });
    assert.equal(page.more, true);
    const next = log.list({ limit: 2, before: page.events[1].at });
    assert.deepEqual(next.events.map(e => e.at), [month(7, 1), month(6, 1)]);
    assert.equal(next.more, false);
});

test("deploy journal: project configs — added, changed settings by name, removed; never values", () => {
    const log = new DeployLog(tmp("deploylog-cfg-"));
    const shop = { name: "shop", destination: "/var/node/shop", token: "scrypt$a", config: { DB_PASS: "hunter2", PORT: "8055" } };
    log.trackProjects(new Map<string, any>([["shop", shop]]));
    assert.equal(log.list().events.length, 0);   // the first look is the baseline
    log.trackProjects(new Map<string, any>([
        ["shop", { ...shop, destination: "/var/node/shop2", token: "scrypt$b", config: { DB_PASS: "hunter3", API_KEY: "k" } }],
        ["blog", { name: "blog", destination: "/var/www/blog", token: "scrypt$c", config: {} }],
    ]));
    log.trackProjects(new Map<string, any>([["blog", { name: "blog", destination: "/var/www/blog", token: "scrypt$c", config: {} }]]));
    const events = log.list().events.map(e => `${e.project}: ${e.detail}`);
    assert.deepEqual(events, [
        "shop: project removed",
        "blog: project added",
        "shop: changed: destination, token; config: API_KEY added, PORT removed, DB_PASS",
    ]);
    const onDisk = fs.readdirSync(log.dir).map(f => f.endsWith(".gz") ? "" : fs.readFileSync(path.join(log.dir, f), "utf-8")).join("");
    assert.ok(!onDisk.includes("hunter") && !onDisk.includes("/var/node/shop2"));
});

test("the hub's addresses: hub_allowed_ips when set, else allowed_ips", () => {
    const svc = Object.create(DeployerService.prototype) as any;
    svc.setup = { allowed_ips: ["203.0.113.7"] };
    assert.equal(svc.isHubIpAllowed("203.0.113.7"), true);
    assert.equal(svc.isHubIpAllowed("10.8.0.5"), false);
    svc.setup = { allowed_ips: ["203.0.113.7"], hub_allowed_ips: ["10.8.0.0/24"] };
    assert.equal(svc.isHubIpAllowed("10.8.0.5"), true);
    assert.equal(svc.isHubIpAllowed("203.0.113.7"), false);   // the CI address deploys, but gets no hub
    assert.equal(svc.isIpAllowed("203.0.113.7"), true);
    svc.setup = {};
    assert.equal(svc.isHubIpAllowed("198.51.100.1"), true);
});

test("deployer users: only signed requests, by a user with can_deploy and a public_key; an old setup.json stops the deployer", async () => {
    const svc = Object.create(DeployerService.prototype) as any;
    svc.setup = { users: [
        { login: "ci", public_key: "MCow-ci", can_deploy: true },
        { login: "lead", public_key: "MCow-lead", password: "scrypt$x", can_deploy: false, can_review: true },
    ] };
    const sig = (kid: string) => ({ present: true, kid });
    assert.equal((await svc._checkUserAuth("10.0.0.1", sig("ci"))).user?.login, "ci");
    assert.equal((await svc._checkUserAuth("10.0.0.1", sig("lead"))).user, undefined);
    assert.equal((await svc._checkUserAuth("10.0.0.1", sig("nobody"))).user, undefined);
    assert.equal((await svc._checkUserAuth("10.0.0.1", undefined)).user, undefined);
    assert.equal((await svc._checkUserAuth("10.0.0.1", { present: true, kid: "ci", error: "bad signature" })).user, undefined);

    const dir = tmp("setup-old-");
    svc.options = { setup_path: dir };
    fs.writeFileSync(path.join(dir, "setup.json"), JSON.stringify({ users: [{ login: "ci", publicKey: "k" }], reviewers: [] }));
    assert.equal(await svc._loadSetup(), null);
    fs.writeFileSync(path.join(dir, "setup.json"), JSON.stringify({ deploy_roots: ["/var/node"], users: [{ login: "ci", public_key: "k", can_deploy: true }] }));
    assert.equal((await svc._loadSetup())?.users[0].login, "ci");
});

test("project access: its own deployers and addresses, on top of setup.json; no list means nobody; a broken list refuses everything", () => {
    const p = (extra: any) => ({ name: "shop", ...extra }) as any;
    const check = DeployerService.projectAccessProblem;
    assert.match(String(check(p({}), "ci", "198.51.100.1")), /has no deployers/);
    assert.match(String(check(p({ deployers: [""] }), "ci", "198.51.100.1")), /has no deployers/);
    assert.equal(check(p({ deployers: ["ci"] }), "ci", "198.51.100.1"), null);
    assert.equal(check(p({ deployers: ["ci"], allowed_ips: ["10.8.0.0/24"] }), "ci", "10.8.0.9"), null);
    assert.match(String(check(p({ deployers: ["ci"] }), "igor", "10.8.0.9")), /not in the deployers/);
    assert.match(String(check(p({ deployers: ["ci"], allowed_ips: ["10.8.0.0/24"] }), "ci", "198.51.100.1")), /not in the allowed_ips/);
    assert.match(String(check(p({ deployers: ["ci"], allowed_ips: ["10.8.0.0/24"] }), "ci", undefined)), /not in the allowed_ips/);
    assert.match(String(check(p({ deployers: ["ci"], allowed_ips: ["not an ip"] }), "ci", "10.8.0.9")), /not valid/);
    assert.equal(check(p({ deployers: ["ci"], allowed_ips: [] }), "ci", "198.51.100.1"), null);
    assert.match(String(check(p({ deployers: ["ci"], allowed_ips: [""] }), "ci", "198.51.100.1")), /not valid/, "an empty entry is not \"everyone\"");
});

test("deploy journal: a deploy is recorded with who, from where, the archive hash and the outcome", async () => {
    const dir = tmp("deploylog-svc-");
    const svc = Object.create(DeployerService.prototype) as any;
    svc.deployLog = new DeployLog(path.join(dir, ".audit"));
    const archive = path.join(dir, "a.tgz");
    fs.writeFileSync(archive, "archive bytes");
    const dest = path.join(dir, "shop");
    fs.mkdirSync(path.join(dest, "green"), { recursive: true });
    fs.writeFileSync(path.join(dest, "green", "package.json"), JSON.stringify({ version: "2.4.1" }));
    const found = { name: "shop", destination: dest } as any;

    svc._deployRun = async () => ({ data: { ok: true, slot: "green", activeThisDeploy: false } });
    await svc._deploy(found, { login: "ci" }, new Map(), "shop", { archivePath: archive }, "203.0.113.7");
    svc._deployRun = async () => ({ error: { code: 66, message: "The secrets file can't be read back", details: '{"password":"hunter2"}' } });
    await svc._deploy(found, { login: "ci" }, new Map(), "shop", { archivePath: archive }, "203.0.113.7");
    svc._deployRun = async () => { throw { code: 54, message: "Backup failed" }; };
    await assert.rejects(svc._deploy(found, { login: "ci" }, new Map(), "shop", { archivePath: archive }, null));

    const [thrown, refused, ok] = svc.deployLog.list().events;
    assert.equal(ok.result, "ok");
    assert.equal(ok.slot, "green");
    assert.equal(ok.live, false);
    assert.equal(ok.version, "2.4.1");
    assert.equal(ok.ip, "203.0.113.7");
    assert.equal(ok.sha256, crypto.createHash("sha256").update("archive bytes").digest("hex"));
    assert.equal(ok.size, 13);
    assert.equal(refused.result, "failed");
    assert.match(refused.detail, /secrets file/);
    assert.ok(!refused.detail.includes("hunter2"));
    assert.equal(thrown.result, "failed");
    assert.match(thrown.detail, /Backup failed/);
});
