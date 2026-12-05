import { test } from "node:test";
import assert from "node:assert/strict";
import crypto from "crypto";
import fs from "fs";
import os from "os";
import path from "path";
import { execFileSync } from "child_process";
import {
    buildProject, scryptHash, TScrypt, addUser, addMonitorUser, addDocumentationUser,
    parseDoc, shellWrite, MIN_PASSWORD_LENGTH, projectNameProblem, settingsProblems, monitorUrlProblem, pickLogins,
    userProblems, oldSetupFormat, oldProjectFormat, migrateSetup, migrateProject,
} from "../src/apiServer/deployment/ConfigRules";
import { runnerKind } from "../src/apiServer/deployment/ProcessRunner";
import { PasswordHash } from "../src/apiServer/helper/PasswordHash";
import { Validator } from "../src/apiServer/helper/Validator";
import { PROJECT_CONFIG_MODEL } from "../src/apiServer/deployment/ConfigService";
import { SETUP_MODEL } from "../src/apiServer/deployment/DeployerService";
import { AccessStore } from "../src/apiServer/monitor/AccessStore";
import { MonitorAuth } from "../src/apiServer/monitor/MonitorAuth";
import { validateConfig } from "../src/apiServer/deployment/resolveConfig";
import { InterceptorSignedAuth } from "../src/apiServer/interceptors/InterceptorSignedAuth";

// What the website's config generator builds must pass the server's own checks.

const nodeScrypt: TScrypt = (pw, salt, o) => new Promise((resolve, reject) =>
    crypto.scrypt(pw, salt, o.dkLen, { N: o.N, r: o.r, p: o.p, maxmem: 256 * o.N * o.r }, (e, k) => e ? reject(e) : resolve(new Uint8Array(k))));

test("scryptHash writes what PasswordHash verifies", async () => {
    const h = await scryptHash(nodeScrypt, "correct horse battery", crypto.randomBytes(16));
    assert.equal(await PasswordHash.verify("correct horse battery", h), true);
    assert.equal(await PasswordHash.verify("wrong", h), false);
});

test("the rules match the server's", () => {
    assert.equal(MIN_PASSWORD_LENGTH, MonitorAuth.MIN_PASSWORD_LENGTH);
    assert.equal(projectNameProblem("api.shop"), null);
    assert.ok(projectNameProblem("Shop"));
});

test("a built project config passes the deployer's schema; its deploy.json passes the client's check", async () => {
    const keys = InterceptorSignedAuth.generateKeyPair();
    const token = crypto.randomBytes(32).toString("hex");
    const tokenHash = await scryptHash(nodeScrypt, token, crypto.randomBytes(16));
    const base = { name: "shop", destination: "/var/node/shop", host: "https://deploy.example.com/api/pckg/add", login: "ci", deployers: ["ci"] };
    for (const a of [
        { ...base, kind: "service" as const },
        { ...base, kind: "static" as const },
        { ...base, kind: "service" as const, omitDev: true, migrate: true, configKeys: ["DB_PASS", "API_KEY"], secrets: true, email: ["ops@example.com"],
          liveness: "http://127.0.0.1:8055/api/liveness", pm2Attributes: ["--max-memory-restart", "300M"],
          bluegreen: { bluePort: "8055", greenPort: "8056", onSwitch: ["/usr/sbin/nginx", "-s", "reload"] },
          nginx: { configDir: "/etc/nginx/node-projects", domain: "shop.example.com" }, reviewers: ["lead"], review: { mode: "all" as const, ttl_hours: 48 },
          monitorUrl: "https://shop.example.com/api/sm/html", allowedIps: ["10.8.0.0/24"] },
        { ...base, kind: "service" as const, runner: "systemd" as const },
        { ...base, kind: "service" as const, runner: "systemd" as const, configKeys: ["DB_PASS"], secrets: true,
          systemd: { node_args: ["--max-old-space-size=512"], env: { TZ: "UTC" }, memory_high: "400M", memory_max: "512M", stop_timeout: 20, sandbox: false },
          bluegreen: { bluePort: "8055", greenPort: "8056", onSwitch: [] } },
    ]) {
        const { project, deploy } = buildProject(a, { token, tokenHash, privateKey: keys.privateKey });
        assert.equal(await Validator.validateStructure(PROJECT_CONFIG_MODEL, structuredClone(project)), undefined, a.kind);
        assert.equal(validateConfig(deploy), null);
        assert.equal(await PasswordHash.verify(token, String(project.token)), true);
        assert.equal(runnerKind(project as any), a.kind === "static" ? "none" : (a as any).runner ?? "pm2");
        assert.deepEqual(settingsProblems(project.systemd), []);
        if (runnerKind(project as any) !== "pm2") assert.equal(project.pm2_attributes, undefined);
        assert.deepEqual(project.deployers, ["ci"]);
        assert.equal(oldProjectFormat(project), null);
    }
    const reviewed = buildProject({ ...base, kind: "service", reviewers: ["lead"], review: { mode: "any", ttl_hours: 24 } }, { token, tokenHash, privateKey: keys.privateKey }).project;
    assert.deepEqual([reviewed.reviewers, reviewed.review], [["lead"], { mode: "any" }]);
    // Empty systemd fields are left out; pm2 flags don't go to a systemd project.
    const { project } = buildProject({ ...base, kind: "service", runner: "systemd", pm2Attributes: ["--kill-timeout", "12000"],
        systemd: { node_args: [], env: {}, memory_high: "", memory_max: "1G", sandbox: true } }, { token, tokenHash, privateKey: keys.privateKey });
    assert.deepEqual(project.systemd, { memory_max: "1G", sandbox: true });
    assert.equal("pm2" in project, false);
    assert.equal(project.pm2_attributes, undefined);
});

test("setup.json: one user per person, what they may do as flags; passes the deployer's schema", async () => {
    const key = InterceptorSignedAuth.generateKeyPair().publicKey;
    const hash = await scryptHash(nodeScrypt, "reviewer password", crypto.randomBytes(16));
    let doc: any = parseDoc("").doc;
    doc = addUser(doc, { login: "ci", public_key: key, can_deploy: true }).doc;
    doc = addUser(doc, { login: "lead", password: hash, email: "lead@example.com", can_review: true, hub_access: true }).doc;
    assert.deepEqual(doc.users[0], { login: "ci", public_key: key, can_deploy: true, can_review: false, hub_access: false });
    assert.match(String(addUser(doc, { login: "ci", public_key: key, can_deploy: true }).error), /already/);
    assert.match(String(addUser(doc, { login: "x", can_deploy: true }).error), /public key/);
    assert.match(String(addUser(doc, { login: "x", public_key: "k", can_deploy: true }).error), /Ed25519/);
    assert.match(String(addUser(doc, { login: "x", password: hash, email: "nope", can_review: true }).error), /email/);
    assert.match(String(addUser(doc, { login: "x", hub_access: true }).error), /password/);
    assert.match(String(addUser(doc, { login: "x" }).error), /may do/);
    assert.equal(await Validator.validateStructure(SETUP_MODEL, structuredClone(doc)), undefined);
    assert.deepEqual(userProblems(doc.users), []);
    assert.equal(oldSetupFormat(doc), null);
    const problems = userProblems([
        { login: "a", can_deploy: true }, { login: "b", can_review: true, password: "plain" }, { login: "b", hub_access: true }, { login: "c" },
    ]);
    for (const p of [/"a" may deploy but has no public_key/, /"b": the password is stored as plain text/, /"b" reviews but has no valid email/,
        /"b" is listed twice/, /"b" needs a password for the hub/, /"c" may do nothing/])
        assert.ok(problems.some(x => p.test(x)), String(p));
    assert.equal(monitorUrlProblem("https://shop.example.com/api/sm/html"), null);
    assert.ok(monitorUrlProblem("http://shop.example.com/api/sm/html"));
    // An existing file keeps what it had.
    const existing = parseDoc(JSON.stringify({ users: [{ login: "old", public_key: key, can_deploy: true }], allowed_ips: ["10.0.0.0/8"] })).doc!;
    const next = addUser(existing, { login: "ci", public_key: key, can_deploy: true }).doc!;
    assert.deepEqual(next.users.map((u: any) => u.login), ["old", "ci"]);
    assert.deepEqual(next.allowed_ips, ["10.0.0.0/8"]);
});

test("migrate: setup.json and project configs from before 1.5 become the new format", async () => {
    const key = InterceptorSignedAuth.generateKeyPair().publicKey;
    const old = {
        users: [{ login: "ci", publicKey: key }, { login: "legacy", password: "scrypt$x" }],
        require_signature: false,
        reviewers: [{ login: "lead", password: "scrypt$rev", email: "lead@example.com" }],
        operators: [{ login: "lead", password: "scrypt$op", projects: { "*": "admin" } }, { login: "ops", password: "scrypt$ops", projects: { shop: "it" } }],
        allowed_ips: ["10.0.0.0/8"], review_url: "https://deploy.example.com/api/review/html",
    };
    assert.match(String(oldSetupFormat(old)), /reviewers/);
    assert.match(String(oldSetupFormat({ users: [{ login: "ci", publicKey: key }] })), /publicKey/);
    const { doc, notes } = migrateSetup(old);
    assert.deepEqual(doc.users, [
        { login: "ci", public_key: key, can_deploy: true, can_review: false, hub_access: false },
        { login: "legacy", can_deploy: true, can_review: false, hub_access: false },
        { login: "lead", password: "scrypt$rev", email: "lead@example.com", can_deploy: false, can_review: true, hub_access: true },
        { login: "ops", password: "scrypt$ops", can_deploy: false, can_review: false, hub_access: true },
    ]);
    for (const k of ["reviewers", "operators", "require_signature"]) assert.equal(k in doc, false, k);
    assert.deepEqual([doc.allowed_ips, doc.review_url], [old.allowed_ips, old.review_url]);
    assert.equal(oldSetupFormat(doc), null);
    assert.equal(await Validator.validateStructure(SETUP_MODEL, structuredClone(doc)), undefined);
    for (const n of [/"legacy" deployed with a password/, /"lead": the hub password differed/, /"ops" had shop: it/, /require_signature/])
        assert.ok(notes.some(x => n.test(x)), String(n));

    const listed = { name: "shop", token: "scrypt$t", users: ["ci"], review: { reviewers: ["lead"], mode: "all", ttlHours: 48 }, config: {} };
    assert.match(String(oldProjectFormat(listed)), /users/);
    const a = migrateProject(listed, ["ci", "legacy"]);
    assert.deepEqual(a.cfg, { name: "shop", token: "scrypt$t", reviewers: ["lead"], review: { mode: "all", ttl_hours: 48 }, config: {}, deployers: ["ci"], runner: "none" });
    assert.equal(oldProjectFormat(a.cfg), null);
    // No list meant every user: now they are named.
    const b = migrateProject({ name: "site", token: "scrypt$t", review: { reviewers: ["lead"], mode: "any" }, config: {} }, ["ci", "legacy"]);
    assert.deepEqual([b.cfg.deployers, b.cfg.reviewers, b.cfg.review], [["ci", "legacy"], ["lead"], { mode: "any" }]);
    assert.ok(b.notes.some(n => /every user/.test(n)));
    // "pm2" is gone: "runner" says what runs it.
    const p = { name: "api", token: "scrypt$t", deployers: ["ci"], pm2: true, config: {} };
    assert.match(String(oldProjectFormat(p)), /pm2/);
    assert.match(String(oldProjectFormat({ name: "api", token: "scrypt$t", deployers: ["ci"] })), /runner/);
    const c = migrateProject(p, ["ci"]);
    assert.deepEqual(c.cfg, { name: "api", token: "scrypt$t", deployers: ["ci"], config: {}, runner: "pm2" });
    assert.ok(!c.notes.some(n => /every user/.test(n)));
    assert.equal(migrateProject({ ...p, pm2: false }, []).cfg.runner, "none");
    const d = migrateProject({ ...p, runner: "systemd" }, []);
    assert.deepEqual([d.cfg.runner, "pm2" in d.cfg, oldProjectFormat(d.cfg)], ["systemd", false, null]);
});

test("access.json with monitor and documentation users passes the access file's check", async () => {
    const hash = await scryptHash(nodeScrypt, "a long password!", crypto.randomBytes(16));
    let doc: any = parseDoc("").doc;
    doc = addMonitorUser(doc, { login: "ops", passwordHash: hash, role: "admin" }).doc;
    doc = addDocumentationUser(doc, { login: "partner", passwordHash: hash, endpoints: ["/api/v1/payments"] }).doc;
    assert.match(String(addMonitorUser(doc, { login: "a:b", passwordHash: hash, role: "it" }).error), /":"/);
    assert.match(String(addMonitorUser(doc, { login: "x", passwordHash: hash, role: "root" as any }).error), /role/);
    assert.equal(AccessStore.validate(doc), null);
    assert.match(String(parseDoc("{ broken").error), /not valid JSON/);
});

test("shellWrite: one paste writes the file as is, mode 600", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "shellwrite-"));
    const file = path.join(dir, "sub", "a.json");
    const content = "{\n  \"x\": \"$HOME `id` 'q' BMFK_EOF\"\n}";
    execFileSync("sh", ["-c", shellWrite(file, content)]);
    assert.equal(fs.readFileSync(file, "utf-8"), content + "\n");
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    // ~/ is the home folder of whoever runs it.
    execFileSync("sh", ["-c", shellWrite("~/.bmfk/x y/a.json", content)], { env: { ...process.env, HOME: dir } });
    assert.equal(fs.readFileSync(path.join(dir, ".bmfk", "x y", "a.json"), "utf-8"), content + "\n");
});

test("pickLogins: numbers from the shown list or names; unknown names kept and reported", () => {
    const known = ["ci", "dev", "ops"];
    assert.deepEqual(pickLogins("1, 3", known), { logins: ["ci", "ops"], unknown: [] });
    assert.deepEqual(pickLogins("ops, new.user, 1, ops", known), { logins: ["ops", "new.user", "ci"], unknown: ["new.user"] });
    assert.deepEqual(pickLogins("", known), { logins: [], unknown: [] });
    assert.match(String(pickLogins("4", known).error), /no number 4/);
    assert.match(String(pickLogins("a b", known).error), /letters/);
});

import { defaultDestination } from "../src/apiServer/deployment/ConfigRules";

test("a new project's folder is offered inside the deploy roots of setup.json", () => {
    assert.equal(defaultDestination("site", "static", ["/var/node", "/var/www/"]), "/var/www/site");
    assert.equal(defaultDestination("api", "service", ["/var/www", "/var/node"]), "/var/node/api");
    assert.equal(defaultDestination("site", "static", ["/var/node"]), "/var/node/site");
    assert.equal(defaultDestination("site", "static", undefined), "/var/www/site");
    assert.equal(defaultDestination("", "service", ["/var/node"]), "");
});
