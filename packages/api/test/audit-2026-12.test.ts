import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "fs";
import os from "os";
import path from "path";
import { startApi, exitWhenDone } from "./helpers";
import { DeployerService } from "../src/apiServer/deployment/DeployerService";
import { ReviewStore } from "../src/apiServer/deployment/ReviewStore";
import { REQ_DEPLOYMENT_CONFIG } from "../src/apiServer/deployment/ConfigService";
import { Validator } from "../src/apiServer/helper/Validator";
import { SignInLimiter } from "../src/apiServer/helper/FailureCounter";
import { MonitorAuth } from "../src/apiServer/monitor/MonitorAuth";
import { PasswordHash } from "../src/apiServer/helper/PasswordHash";

// Fixes from the 2026-12 security review of 1.5.

exitWhenDone();

const projects = new Map<string, any>([
    ["shop", { name: "shop", deployers: ["ci"], reviewers: ["ci", "lead"] }],
    ["ledger", { name: "ledger", deployers: ["eve"] }],
]);
REQ_DEPLOYMENT_CONFIG.listener = async () => projects as any;

test("review: nobody accepts their own upload, and an uploader who is the only reviewer can't queue one", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "self-review-"));
    const reviews = new ReviewStore(dir);
    fs.mkdirSync(reviews.dir, { recursive: true });
    reviews.save({ project: "shop", state: "pending", sha256: "abc", size: 1, uploadedBy: "ci", uploadedFrom: null,
        uploadedAt: Date.now(), expiresAt: Date.now() + 3600_000, mode: "any",
        reviewers: { ci: { tokenHash: "x" }, lead: { tokenHash: "y" } } as any });
    const svc = Object.create(DeployerService.prototype) as any;
    svc.busy = new Map();
    svc.reviews = reviews;
    const r = await svc.reviewDecide("shop", "abc", "ci", "accept", "10.0.0.1");
    assert.match(String(r.error), /another reviewer/);
    assert.equal(reviews.get("shop")?.state, "pending");

    const hash = await PasswordHash.hash("a long password!");
    svc.setup = { review_url: "https://deploy.example.com/api/review/html",
        users: [{ login: "ci", can_review: true, password: hash, email: "ci@example.com" }] };
    svc.notifier = {};
    const q = await svc._queueForReview({ name: "shop", reviewers: ["ci"] }, { login: "ci" }, { tempFilePath: "/nonexistent" });
    assert.equal(q.error?.httpStatus, 403);
    assert.equal(reviews.get("shop")?.sha256, "abc", "nothing replaced the pending upload");
});

test("pckg/status, history and backups: only the user's own projects, never the status token", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "status-scope-"));
    for (const p of ["shop", "ledger"])
        fs.writeFileSync(path.join(dir, `${p}_state_.json`), JSON.stringify({ active: "blue", lastDeployed: "blue", statusToken: "secret-" + p, history: [] }));
    const svc = Object.create(DeployerService.prototype) as any;
    svc.options = { projects_path: dir };
    svc._checkUserAuth = async () => ({ user: { login: "ci" } });
    const listed: any[] = [];
    svc.deployLog = { list: (o: any) => { listed.push(o); return { events: [], more: false }; } };

    const st = await svc.status({ ip: "10.0.0.1" });
    assert.deepEqual(Object.keys(st.data), ["shop"]);
    assert.equal(JSON.stringify(st.data).includes("secret-"), false);

    await svc.history({ ip: "10.0.0.1" });
    assert.deepEqual([...listed[0].projects], ["shop"]);
    assert.equal((await svc.history({ ip: "10.0.0.1", name: "ledger" })).error?.httpStatus, 403);
    assert.equal((await svc.listBackups({ ip: "10.0.0.1", name: "ledger" })).error?.httpStatus, 403);
});

test("validator: an object where a string or a value goes is an invalid request, not a crash; email without DNS", async () => {
    const evil = { toString: 1 };
    for (const [model, data] of [
        [{ title: "" }, { title: evil }],
        [{ kind: "", $__kind_values: ["a", "b"] }, { kind: evil }],
        [{ tags: [""], $__tags_values: ["a"] }, { tags: [evil] }],
        [{ choice: "a,b" }, { choice: evil }],
        [{ email: "@" }, { email: evil }],
        [{ n: 0 }, { n: evil }],
    ] as [any, any][]) {
        const report = await Validator.validateStructure(model, data);
        assert.ok(Array.isArray(report) && report.length, JSON.stringify(model));
    }
    const t = Date.now();
    assert.equal(await Validator.validateStructure({ email: "@" }, { email: "someone@unresolvable-domain-for-tests.invalid" }), undefined);
    assert.ok(Date.now() - t < 200, "no DNS lookup");
    assert.ok(await Validator.validateStructure({ email: "@" }, { email: "a".repeat(250) + "@x.io" }));
});

test("sign-in lockout: per login (PCI DSS 8.3.4), and per address over all logins", () => {
    const l = new SignInLimiter(3, 1000);
    for (let i = 0; i < 3; i++) l.fail("admin", "203.0.113.9", i);
    assert.ok(l.lockedFor("admin", "10.0.0.5", 10) > 0, "the user ID is locked, wherever it comes from");
    assert.equal(l.lockedFor("ops", "10.0.0.5", 10), 0);
    // One address going through many logins is stopped too (5 × max).
    for (let i = 0; i < 15; i++) l.fail("user" + i, "198.51.100.7", 20);
    assert.ok(l.lockedFor("someone-else", "198.51.100.7", 21) > 0);
    assert.equal(l.lockedFor("someone-else", "10.0.0.5", 21), 0);
});

test("monitor sign-in: a wrong password and a missing code get the same answer", async () => {
    const users: any[] = [{ login: "ops", password: await PasswordHash.hash("the right password"), totpSecret: "JBSWY3DPEHPK3PXP", role: "admin" }];
    const wrong = await MonitorAuth.authenticate(users, "ops", "a wrong password", undefined, undefined, "10.1.1.1");
    const noCode = await MonitorAuth.authenticate(users, "ops", "the right password", undefined, undefined, "10.1.1.2");
    const unknown = await MonitorAuth.authenticate(users, "nobody", "x", undefined, undefined, "10.1.1.3");
    assert.equal(wrong.error, MonitorAuth.SIGN_IN_FAILED);
    assert.equal(noCode.error, MonitorAuth.SIGN_IN_FAILED);
    assert.equal(unknown.error, MonitorAuth.SIGN_IN_FAILED);
    assert.notEqual(wrong.reason, noCode.reason, "the log still says which");
});

test("no X-Powered-By header", async () => {
    const api = await startApi(18854);
    const r = await fetch(api.url + "/liveness");
    assert.equal(r.headers.get("x-powered-by"), null);
});

import { enrollUntil, enrollWindowProblem } from "../src/apiServer/helper/EnrollWindow";
import { AccessStore } from "../src/apiServer/monitor/AccessStore";

test("2FA set-up window (PCI DSS 8.3.3): the monitor enrolls only within it, the API documentation at the first sign-in", async () => {
    const now = Date.now();
    assert.equal(enrollWindowProblem(enrollUntil(30, now), now + 29 * 60_000), null);
    assert.match(String(enrollWindowProblem(enrollUntil(30, now), now + 31 * 60_000)), /closed/);
    assert.match(String(enrollWindowProblem(undefined)), /no 2FA enrollment window/);
    assert.equal(Date.parse(enrollUntil(10 * 24 * 60, now)) - now, 24 * 60 * 60_000, "at most a day");

    const hash = await PasswordHash.hash("the right password");
    const user = (enroll_until?: string): any[] => [{ login: "new", password: hash, role: "it", ...(enroll_until ? { enroll_until } : {}) }];
    const none = await MonitorAuth.authenticate(user(), "new", "the right password", undefined, undefined, "10.2.0.1", { enrollWindow: true });
    assert.equal(none.error, MonitorAuth.SIGN_IN_FAILED);
    assert.match(String(none.reason), /window/);
    const past = await MonitorAuth.authenticate(user(new Date(now - 1000).toISOString()), "new", "the right password", undefined, undefined, "10.2.0.1", { enrollWindow: true });
    assert.match(String(past.reason), /closed/);
    const open = await MonitorAuth.authenticate(user(enrollUntil(30)), "new", "the right password", undefined, undefined, "10.2.0.1", { enrollWindow: true });
    assert.equal(open.enrollmentRequired, true);
    const docs = await MonitorAuth.authenticate(user(), "new", "the right password", undefined, undefined, "10.2.0.1");
    assert.equal(docs.enrollmentRequired, true);

    assert.match(String(AccessStore.validate({ monitor: [{ login: "a", password: hash, role: "it", enroll_until: "soon" }] })), /enroll_until/);
    assert.equal(AccessStore.validate({ monitor: [{ login: "a", password: hash, role: "it", enroll_until: enrollUntil() }] }), null);
});

import { totpCode } from "./softAuthenticator";

test("monitor: a TOTP code is accepted once across the processes that share the 2FA store (blue-green, pm2 cluster)", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "monitor-replay-"));
    MonitorAuth.configure({ authFile: path.join(dir, "monitor-2fa.json"), projectName: "shop" });
    const secret = "JBSWY3DPEHPK3PXP";
    const users: any[] = [{ login: "ops", password: await PasswordHash.hash("the right password"), totpSecret: secret, role: "admin" }];
    const code = totpCode(secret);
    assert.ok((await MonitorAuth.authenticate(users, "ops", "the right password", code, undefined, "10.3.0.1")).user);
    // Another process: its own memory, the same store.
    (MonitorAuth as any).usedTotpCounter.clear();
    const again = await MonitorAuth.authenticate(users, "ops", "the right password", code, undefined, "10.3.0.1");
    assert.equal(again.error, MonitorAuth.SIGN_IN_FAILED);
    assert.match(String(again.reason), /already used/);
    assert.ok(fs.readdirSync(dir).includes("monitor-2fa-used.shop"), "next to the store, per project");
});
