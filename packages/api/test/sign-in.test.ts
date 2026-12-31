import { test } from "node:test";
import assert from "node:assert/strict";
import crypto from "crypto";
import fs from "fs";
import os from "os";
import path from "path";
import { startApi, exitWhenDone, waitFor } from "./helpers";
import { totpCode } from "./softAuthenticator";
import { FailureCounter, SignInLimiter } from "../src/apiServer/helper/FailureCounter";
import { PasswordHash } from "../src/apiServer/helper/PasswordHash";
import { checkPassword } from "../src/apiServer/helper/SignIn";
import { LOG_LEVEL } from "../src/apiServer/LogService";
import { MonitorAuth } from "../src/apiServer/monitor/MonitorAuth";
import { HubAuth, IOperator } from "../src/apiServer/hub/HubAuth";
import { ReviewStore } from "../src/apiServer/deployment/ReviewStore";
import { DeployerTotp } from "../src/apiServer/review/DeployerTotp";
import { IReviewer, ReviewAuth } from "../src/apiServer/review/ReviewAuth";

exitWhenDone();

const password = "a long and right password";
const hash = PasswordHash.hash(password);
const wrong = (i: number) => String(i).padStart(6, "0");
const newSecret = () => MonitorAuth.generateTotpSecret("x").secret;

// How often scrypt runs: every check of a password costs one.
let hashed = 0;
const scrypt = crypto.scrypt;
(crypto as any).scrypt = (...a: any[]) => { hashed++; return (scrypt as any)(...a); };

const later = async <T>(ms: number, f: () => T | Promise<T>): Promise<T> => {
    const real = Date.now;
    Date.now = () => real() + ms;
    try { return await f(); } finally { Date.now = real; }
};

test("attempts are counted before they are checked; a right one is taken back", () => {
    const l = new SignInLimiter(3, 1000, 5);
    assert.deepEqual([1, 2, 3, 4].map(() => l.take("ops", "10.0.0.1", 0) > 0), [false, false, false, true], "three at once, the fourth waits");
    l.succeeded("ops", "10.0.0.1");
    assert.equal(l.lockedFor("ops", "10.0.0.1", 1), 0, "one of them was right");
    // The address: two failures are left of the three, and one attempt that doesn't count changes nothing.
    assert.equal(l.take("a", "10.0.0.1", 2), 0);
    l.giveBack("a", "10.0.0.1");
    for (const login of ["b", "c", "d"]) assert.equal(l.take(login, "10.0.0.1", 3), 0);
    assert.ok(l.take("e", "10.0.0.1", 4) > 0, "five failures from one address");
    assert.equal(l.take("e", "10.0.0.2", 4), 0);
    // A lock starts and ends once.
    const c = new FailureCounter(2, 1000);
    c.fail("x", 0); c.fail("x", 0); c.fail("x", 900);
    assert.equal(c.lockedFor("x", 999), 1, "a failure during the lock doesn't prolong it");
    c.fail("x", 1000);
    assert.equal(c.lockedFor("x", 1001), 0, "after it the count starts from zero");
});

test("one IPv6 subscriber counts as one address; a login of any length takes little memory", () => {
    const n = SignInLimiter.network;
    assert.equal(n("2001:db8:1:2:aaaa::1"), n("2001:db8:1:2:ffff:1:2:3"));
    assert.notEqual(n("2001:db8:1:2::1"), n("2001:db8:1:3::1"));
    assert.equal(n("2001:db8::1"), "2001:db8:0:0::/64");
    assert.equal(n("::1"), "0:0:0:0::/64");
    assert.equal(n("fe80::1%eth0"), "fe80:0:0:0::/64");
    assert.equal(n("::ffff:10.0.0.1"), "10.0.0.1");
    assert.equal(n("10.0.0.1"), "10.0.0.1");
    const l = new SignInLimiter(3, 1000);
    for (let i = 0; i < 15; i++) l.fail("user" + i, "2001:db8::" + i.toString(16));
    assert.ok(l.lockedFor("other", "2001:db8::ffff") > 0);

    const c = new FailureCounter(2, 1000);
    const long = "x".repeat(1_000_000);
    c.fail(long, 0); c.fail(long, 0);
    assert.ok(c.lockedFor(long, 1) > 0);
    assert.equal(c.lockedFor(long + "y", 1), 0);
    for (const k of (c as any).entries.keys()) assert.ok(k.length < 100);
});

test("passwords: a login that doesn't exist costs a hash too; two at a time, and a full queue refuses", async () => {
    const stored = await hash;
    hashed = 0;
    assert.equal(await checkPassword(password, stored), true);
    assert.equal(await checkPassword("wrong", stored), false);
    assert.equal(await checkPassword(password, null), false);
    assert.equal(await checkPassword("", undefined), false);
    assert.equal(await checkPassword(password, password), false, "a plain-text password in the config");
    assert.equal(await checkPassword("x".repeat(5000), stored), false);
    assert.equal(await checkPassword({ toString: () => password }, stored), false);
    assert.equal(hashed, 7);

    let running = 0, most = 0;
    const verify = PasswordHash.verify;
    PasswordHash.verify = async () => { most = Math.max(most, ++running); await new Promise(r => setTimeout(r, 2)); running--; return false; };
    try {
        const answers = await Promise.all(Array.from({ length: 60 }, () => checkPassword("x", stored)));
        assert.equal(most, 2);
        assert.equal(answers.filter(a => a === null).length, 8, "2 run, 50 wait, the rest are refused");
        assert.equal(await checkPassword("x", stored), false, "and it goes on afterwards");
    } finally { PasswordHash.verify = verify; }
});

test("monitor and documentation: sixty passwords at once are ten attempts", async () => {
    const users: any[] = [{ login: "many", password: await hash, totpSecret: newSecret(), role: "admin" }];
    const attempt = (p: string, i = 0) => MonitorAuth.authenticate(users, "many", p, "000000", undefined, `10.3.0.${i}`);
    hashed = 0;
    const r = await Promise.all(Array.from({ length: 60 }, (_, i) => attempt("guess " + i, i)));
    assert.equal(hashed, 10);
    assert.equal(r.filter(x => /locked/.test(x.error!)).length, 50);
    assert.match((await attempt(password)).error!, /locked/, "the right one too, until the lock ends");
    assert.equal((await later(31 * 60_000, () => attempt("wrong"))).error, MonitorAuth.SIGN_IN_FAILED);
});

test("monitor: right attempts at once don't lock anyone", async () => {
    const secret = newSecret();
    const users: any[] = [{ login: "team", password: await hash, totpSecret: secret, role: "admin" }];
    for (let i = 0; i < 9; i++) assert.ok((await MonitorAuth.authenticate(users, "team", "wrong", undefined, undefined, "10.4.0.1")).error);
    const last = await MonitorAuth.authenticate(users, "team", password, totpCode(secret), undefined, "10.4.0.1");
    assert.equal(last.user?.login, "team", "the tenth is right");
    assert.equal(MonitorAuth.lockoutRemainingMs("team", "10.4.0.1"), 0);
});

// ---- the monitor, over HTTP ----

const PORT = 18862, ORIGIN = `http://localhost:${PORT}`;
const secrets = { planter: newSecret(), restarter: newSecret(), chief: newSecret(), renewed: newSecret() };
const accessFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "sign-in-")), "access.json");
const writeAccess = async () => fs.writeFileSync(accessFile, JSON.stringify({
    monitor: await Promise.all(Object.entries(secrets).map(async ([login, totpSecret]) => ({ login, password: await hash, role: "admin", totpSecret }))),
}));
const api = (async () => { await writeAccess(); return startApi(PORT, [], { projectName: "sign-in", access: accessFile }); })();
const call = async (ep: string, body: unknown = {}, token?: string) => {
    const r = await fetch(`${ORIGIN}/api/sm/${ep}`, { method: "POST", headers: { "content-type": "application/json", origin: ORIGIN, ...(token ? { authorization: "Bearer " + token } : {}) }, body: JSON.stringify(body) });
    return { status: r.status, body: await r.json() as any };
};
const signIn = async (login: keyof typeof secrets, offset = 0) => {
    const r = await call("login", { login, password, totp: totpCode(secrets[login], offset) });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    return r.body.data.token as string;
};

test("monitor: guessing the code from inside a session locks the login and ends the session", async () => {
    const { logs } = await api;
    const token = await signIn("planter");
    const add = (totp: string) => call("passkey/register", { credential: { id: "x", attestationObject: "x", clientDataJSON: "x" }, totp }, token);
    for (let i = 0; i < 9; i++) assert.match((await add(wrong(i))).body.error.details, /invalid/);
    assert.equal((await call("passkey/list", {}, token)).status, 200, "nine wrong codes: still signed in");
    assert.match((await add(wrong(9))).body.error.details, /invalid/);
    assert.equal((await call("passkey/list", {}, token)).status, 401, "the tenth ends the session");
    assert.match((await call("login", { login: "planter", password, totp: totpCode(secrets.planter, 1) })).body.error.details, /locked/);
    assert.ok(logs.some(l => /SECURITY: monitor session of "planter"/.test(l.text)));
});

test("monitor: the same for the password asked before a restart", async () => {
    await api;
    const token = await signIn("restarter");
    const tries = await Promise.all(Array.from({ length: 12 }, () => call("restart", { password: "wrong", totp: "000000", confirm: "x" }, token)));
    assert.ok(tries.every(t => t.status === 401));
    assert.equal((await call("me", {}, token)).status === 200, false);
    assert.equal((await call("procinfo", {}, token)).status, 401);
});

test("monitor: the log level is set, and only to one that exists", async () => {
    await api;
    const token = await signIn("chief");
    assert.equal((await call("changeLogLevel", { level: "WARN" }, token)).body.data, LOG_LEVEL.WARN);
    for (const level of ["constructor", "__proto__", "LOUD"])
        assert.equal((await call("changeLogLevel", { level }, token)).status, 400, level);
    assert.equal((await call("changeLogLevel", { level: "ALL" }, token)).body.data, LOG_LEVEL.ALL);
    for (const role of ["constructor", "toString"]) assert.deepEqual(MonitorAuth.describeRole(role), { role: "none", capabilities: [] });
});

test("monitor: another password while 2FA is being set up ends that set-up", async () => {
    await api;
    const e = MonitorAuth.beginEnrollment("newcomer");
    MonitorAuth.revokeAllFor("newcomer");      // what a changed or removed user in access.json does
    assert.match(MonitorAuth.completeEnrollment(e.token, totpCode(e.secret)).error!, /expired/);
});

test("monitor: another 2FA secret in access.json ends the sessions opened with the old one, and only those", async () => {
    const { logs } = await api;
    const token = await signIn("renewed"), other = await signIn("chief", 1);
    secrets.renewed = newSecret();
    await writeAccess();
    await waitFor(async () => (await call("passkey/list", {}, token)).status === 401);
    assert.equal((await call("passkey/list", {}, other)).status, 200);
    assert.ok(logs.some(l => /sessions of "renewed" revoked \(password or 2FA changed\)/.test(l.text)));
});

// ---- the deployer's hub and the deploy review ----

test("hub: codes are counted with the sign-ins, and a lock holds for both", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hub-lock-"));
    const secret = newSecret();
    new DeployerTotp(path.join(dir, ".review")).save("lead", secret);
    const ops: IOperator[] = [{ login: "lead", password: await hash }];
    const auth = new HubAuth(path.join(dir, ".review"), path.join(dir, ".hub"), () => ops);
    for (let i = 0; i < 9; i++) assert.deepEqual(auth.stepUp("lead", wrong(i), "10.5.0.1"), { error: "TOTP code is invalid", lockedNow: false });
    assert.deepEqual(auth.stepUp("lead", totpCode(secret, -1), "10.5.0.1"), {}, "a right one isn't a failure");
    assert.equal(auth.stepUp("lead", "000000", "10.5.0.1").lockedNow, true);
    assert.match(auth.stepUp("lead", totpCode(secret), "10.5.0.1").error!, /locked/);
    assert.match((await auth.login("lead", password, { totp: totpCode(secret), ip: "10.5.0.2" })).error!, /locked/);
    hashed = 0;
    const many = await later(31 * 60_000, () => Promise.all(Array.from({ length: 40 }, (_, i) => auth.login("lead", "guess" + i, { ip: "10.5.0." + i }))));
    assert.equal(hashed, 10);
    assert.equal(many.filter(r => /locked/.test(r.error!)).length, 30);
    hashed = 0;
    assert.equal((await auth.login("nobody", password, {})).error, HubAuth.SIGN_IN_FAILED);
    assert.equal(hashed, 1);
});

test("hub: a changed password, a reset 2FA or access taken away ends the session, and a set-up of 2FA under way", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hub-session-"));
    const totp = new DeployerTotp(path.join(dir, ".review"));
    const other = await PasswordHash.hash("another long password");
    const ops: IOperator[] = [];
    const auth = new HubAuth(path.join(dir, ".review"), path.join(dir, ".hub"), () => ops);
    const open = async (login: string) => {
        const secret = newSecret();
        totp.save(login, secret);
        ops.push({ login, password: await hash });
        const r = await auth.login(login, password, { totp: totpCode(secret) });
        assert.ok(r.session, String(r.error));
        assert.equal(auth.touch(r.session!.token).operator?.login, login);
        return { token: r.session!.token, op: ops[ops.length - 1] };
    };
    const a = await open("a");
    a.op.can_admin = true;
    assert.ok(auth.touch(a.token).session, "other rights don't matter");
    a.op.password = other;
    assert.match(auth.touch(a.token).error!, /changed/);
    a.op.password = await hash;
    assert.match(auth.touch(a.token).error!, /expired/, "it is gone, not paused");

    const b = await open("b");
    totp.save("b", newSecret());
    assert.deepEqual([auth.touch(b.token).session, auth.touch(b.token).ended], [undefined, undefined]);

    const c = await open("c");
    ops.splice(ops.indexOf(c.op), 1);
    assert.equal(auth.touch(c.token).ended, "c");

    // A damaged 2FA store: nobody in, and the sessions are there again once it is repaired.
    const d = await open("d");
    const good = fs.readFileSync(totp.file, "utf-8");
    fs.writeFileSync(totp.file, "{ damaged");
    assert.match(auth.touch(d.token).error!, /unavailable/);
    fs.writeFileSync(totp.file, good);
    assert.ok(auth.touch(d.token).session);

    const e: IOperator = { login: "e", password: await hash, enroll_until: new Date(Date.now() + 60_000).toISOString() };
    ops.push(e);
    const started = (await auth.login("e", password, {})).enrollment!;
    e.password = other;
    assert.match(auth.enroll(started.enrollmentToken, totpCode(started.secret)).error!, /expired/);
    assert.equal(totp.secretFor("e"), null);
});

test("review: the same rules for the reviewers", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "review-sign-in-"));
    const store = new ReviewStore(dir);
    const file: any = { mv: (to: string, done: (e?: any) => void) => { fs.writeFileSync(to, "archive"); done(); } };
    const { tokens } = await store.create("shop", file, { uploadedBy: "ci", uploadedFrom: null, mode: "any", reviewers: ["lead", "second"], ttlMs: 3600_000 });
    const secret = newSecret();
    new DeployerTotp(store.dir).save("lead", secret);
    new DeployerTotp(store.dir).save("second", newSecret());
    const reviewers: IReviewer[] = ["lead", "second"].map(login => ({ login, password: "", email: login + "@example.com" }));
    for (const r of reviewers) r.password = await hash;
    const auth = new ReviewAuth(store, () => reviewers);

    const { session, error } = await auth.login(tokens.lead, "lead", password, totpCode(secret), "10.6.0.1");
    assert.ok(session, String(error));
    assert.equal(auth.touch(session!.token).pending?.project, "shop");
    reviewers[0].password = await PasswordHash.hash("another long password");
    assert.match(auth.touch(session!.token).error!, /changed/);

    hashed = 0;
    const many = await Promise.all(Array.from({ length: 30 }, (_, i) => auth.login(tokens.second, "second", "guess" + i, "000000", "10.6.1." + i)));
    assert.equal(hashed, 10);
    assert.equal(many.filter(r => /locked/.test(r.error!)).length, 20);
});
