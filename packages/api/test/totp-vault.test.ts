import { test } from "node:test";
import assert from "node:assert/strict";
import crypto from "crypto";
import { execFile } from "child_process";
import fs from "fs";
import os from "os";
import path from "path";
import { promisify } from "util";
import { startApi, exitWhenDone, waitFor } from "./helpers";
import { totpCode } from "./softAuthenticator";
import { PasswordHash } from "../src/apiServer/helper/PasswordHash";
import { convertTotpStore, TotpVault } from "../src/apiServer/helper/TotpVault";
import { ReviewStore } from "../src/apiServer/deployment/ReviewStore";
import { Encrypt2fa, totpStores } from "../src/apiServer/deployment/Encrypt2fa";
import { HubAuth } from "../src/apiServer/hub/HubAuth";
import { MonitorAuth } from "../src/apiServer/monitor/MonitorAuth";
import { DeployerTotp } from "../src/apiServer/review/DeployerTotp";
import { ReviewAuth } from "../src/apiServer/review/ReviewAuth";

exitWhenDone();

const password = "a long and right password";
const hash = PasswordHash.hash(password);
const api = startApi(18871);
const newDir = () => fs.mkdtempSync(path.join(os.tmpdir(), "totp-vault-"));
const read = (file: string) => fs.readFileSync(file, "utf-8");
const mode = (file: string) => fs.statSync(file).mode & 0o777;
const newSecret = () => MonitorAuth.generateTotpSecret("x").secret;
const secretsIn = (file: string): string[] => [...read(file).matchAll(/"secret": "([^"]+)"/g)].map(m => m[1]);
const logged = async (what: RegExp, from: number) => (await api).logs.slice(from).filter(l => what.test(l.text));
// Another process that has used this code already is not what these tests are about.
const forgetCodes = (dir: string) => {
    (MonitorAuth as any).usedTotpCounter.clear();
    for (const n of fs.readdirSync(dir)) if (/2fa-used/.test(n)) fs.rmSync(path.join(dir, n), { recursive: true });
};

/** The monitor of a project whose 2FA store is `file`. */
async function monitor(file: string, project = "shop") {
    await api;
    MonitorAuth.configure({ authFile: file, projectName: project });
    const users = [{ login: "ops", password: await hash, role: "admin" }, { login: "ann", password: await hash, role: "it" }] as any[];
    const signIn = (login: string, totp?: string) => { forgetCodes(path.dirname(file)); return MonitorAuth.authenticate(users, login, password, totp, undefined, "10.0.0.1"); };
    const enroll = async (login: string) => {
        assert.equal((await signIn(login)).enrollmentRequired, true);
        const { token, secret } = MonitorAuth.beginEnrollment(login);
        return { secret, ...MonitorAuth.completeEnrollment(token, totpCode(secret)) };
    };
    return { users, signIn, enroll };
}

test("a new 2FA secret is stored encrypted, and opened only to check a code", async () => {
    const dir = newDir(), file = path.join(dir, "monitor-2fa.json"), key = path.join(dir, "2fa.key");
    const m = await monitor(file);
    const { secret, login } = await m.enroll("ops");
    assert.equal(login, "ops");
    assert.ok(!read(file).includes(secret));
    assert.match(secretsIn(file)[0], /^enc:v1:[0-9a-f]{8}:/);
    assert.equal(mode(key), 0o600);
    assert.equal(mode(file), 0o600);
    assert.ok(!JSON.stringify([...(MonitorAuth as any).enrolled]).includes(secret), "not kept in memory");
    assert.ok((await m.signIn("ops", totpCode(secret))).user);
    assert.equal((await m.signIn("ops", "000000")).error, MonitorAuth.SIGN_IN_FAILED);

    // The second one uses the same key; after a restart both still work.
    const ann = await m.enroll("ann");
    const restarted = await monitor(file);
    assert.ok((await restarted.signIn("ann", totpCode(ann.secret))).user);
    assert.ok((await restarted.signIn("ops", totpCode(secret))).user);
    assert.deepEqual(fs.readdirSync(dir).filter(n => /tmp/.test(n)), []);
});

test("a secret that can't be decrypted refuses the sign-in and never offers a new enrollment", async () => {
    const dir = newDir(), file = path.join(dir, "monitor-2fa.json"), key = path.join(dir, "2fa.key");
    const m = await monitor(file);
    const { secret } = await m.enroll("ops");
    const goodKey = read(key), goodStore = read(file);
    const refused = async (why: RegExp) => {
        const from = (await api).logs.length;
        for (let i = 0; i < MonitorAuth.MAX_FAILED_ATTEMPTS + 2; i++) {
            const r = await m.signIn("ops", totpCode(secret));
            assert.equal(r.error, MonitorAuth.STORE_BROKEN, "nobody is locked out for it");
            assert.ok(!r.user && !r.enrollmentRequired);
        }
        assert.ok((await logged(why, from)).length > 0, `the log says why: ${why}`);
        assert.equal(MonitorAuth.stepUp(m.users[0], totpCode(secret)).error, MonitorAuth.STORE_BROKEN);
        // A wrong password learns nothing about it.
        assert.equal((await MonitorAuth.authenticate(m.users, "ops", "wrong", undefined, undefined, "10.0.0.2")).error, MonitorAuth.SIGN_IN_FAILED);
    };

    fs.rmSync(key);
    await refused(/2fa\.key is missing/);
    // A new key made now would be in the way when the old one is restored.
    const ann = await m.enroll("ann");
    assert.match(String(ann.error), /cannot save/);
    assert.ok(!fs.existsSync(key));
    assert.equal(read(file), goodStore);

    fs.writeFileSync(key, crypto.randomBytes(32).toString("base64"));
    await refused(/encrypted with the key [0-9a-f]{8}, but .* holds [0-9a-f]{8}/);
    fs.writeFileSync(key, "not a key");
    await refused(/32 bytes in base64/);

    // Restored: works at once, without a restart.
    fs.writeFileSync(key, goodKey);
    assert.ok((await m.signIn("ops", totpCode(secret))).user);
});

test("an encrypted secret is bound to its login and can't be altered", () => {
    const vault = new TotpVault(path.join(newDir(), "store.json"));
    const secret = newSecret(), sealed = vault.seal("ops", secret);
    assert.equal(vault.open("ops", sealed), secret);
    assert.notEqual(vault.seal("ops", secret), sealed, "a new nonce each time");
    assert.throws(() => vault.open("ann", sealed), /another login/);
    assert.throws(() => vault.open("doc:ops", sealed), /another login/);
    const last = sealed.slice(-1) === "A" ? "B" : "A";
    for (const bad of [sealed.slice(0, 20) + (sealed[20] === "A" ? "B" : "A") + sealed.slice(21), sealed.slice(0, -4) + last.repeat(4)])
        assert.throws(() => vault.open("ops", bad), /damaged/);
    for (const bad of ["enc:v2:" + sealed.slice(7), sealed.slice(0, 30), "enc:"]) assert.throws(() => vault.open("ops", bad), /doesn't know/);
});

test("a store with plain secrets works as before until it is converted; nobody is signed out by it", async () => {
    const dir = newDir(), file = path.join(dir, "monitor-2fa.json");
    const ops = newSecret(), other = newSecret();
    fs.writeFileSync(file, JSON.stringify({ version: 1, projects: {
        shop: { users: { ops: { secret: ops, enrolledAt: 1, lastCounter: 0 } } }, ledger: { users: { bob: { secret: other, enrolledAt: 1 } } } } }, null, 2), { mode: 0o600 });
    const from = (await api).logs.length;
    const m = await monitor(file);
    assert.equal((await logged(/1 secret\(s\).*unencrypted.*bmfk encrypt-2fa/, from)).length, 1);
    assert.ok((await m.signIn("ops", totpCode(ops))).user);

    // An older version in the other slot could not read an encrypted one.
    const ann = await m.enroll("ann");
    assert.deepEqual(secretsIn(file).sort(), [ops, other, ann.secret].sort());

    const session = MonitorAuth.createSession("ops");
    const reloaded = async (f: () => void) => {
        const n = (await api).logs.length;
        f();
        await waitFor(async () => (await logged(/reloaded/, n)).length > 0);
    };
    await reloaded(() => assert.deepEqual(convertTotpStore(file, "encrypted", true), { total: 3, changed: 3 }));
    assert.ok(secretsIn(file).every(s => TotpVault.isSealed(s)));
    assert.equal(mode(file), 0o600);
    assert.ok(MonitorAuth.touchSession(session.token), "the same secret, stored another way");
    assert.ok((await m.signIn("ops", totpCode(ops))).user);
    assert.ok((await m.signIn("ann", totpCode(ann.secret))).user);
    assert.deepEqual(convertTotpStore(file, "encrypted", true), { total: 3, changed: 0 });

    await reloaded(() => assert.deepEqual(convertTotpStore(file, "plain", true), { total: 3, changed: 3 }));
    assert.deepEqual(secretsIn(file).sort(), [ops, other, ann.secret].sort());
    assert.ok(MonitorAuth.touchSession(session.token));

    // Another secret is still another enrollment.
    await reloaded(() => fs.writeFileSync(file, read(file).replace(ops, newSecret())));
    assert.equal(MonitorAuth.touchSession(session.token), null);
});

test("the deployer's store: the hub and the review page refuse when the key is gone, and keep what is stored", async () => {
    const dir = newDir(), review = path.join(dir, ".review"), key = path.join(review, "2fa.key");
    const totp = new DeployerTotp(review), secret = newSecret();
    totp.save("ops", secret);
    assert.ok(!read(totp.file).includes(secret));
    assert.equal(new DeployerTotp(review).secretFor("ops"), secret);
    assert.equal(totp.plain(), 0);
    assert.equal(mode(key), 0o600);

    const user = async (login: string) => ({ login, password: await hash, email: "x@example.com", enroll_until: new Date(Date.now() + 60_000).toISOString() });
    const users = [await user("ops"), await user("ann")];
    const hub = new HubAuth(review, path.join(dir, ".hub"), () => users);
    const started = await hub.login("ann", password, {});
    assert.ok(started.enrollment);
    const stored = read(totp.file), goodKey = read(key);
    fs.rmSync(key);
    assert.throws(() => totp.secretFor("ops"), /"ops".*can't be decrypted.*2fa\.key is missing/);
    const r = await hub.login("ops", password, { totp: totpCode(secret) });
    assert.match(String(r.error), /unavailable/);
    assert.equal(r.enrollment, undefined);
    const fresh = started.enrollment!;
    assert.match(String(hub.enroll(fresh.enrollmentToken, totpCode(fresh.secret)).error), /unavailable/);
    const reviewAuth = new ReviewAuth(new ReviewStore(dir), () => users) as any;
    reviewAuth.enrollments.set("t", { login: "ann", password: await hash, secret: fresh.secret, link: {}, createdAt: Date.now() });
    forgetCodes(review);
    assert.match(reviewAuth.enroll("t", totpCode(fresh.secret)).error, /unavailable/);
    assert.equal(read(totp.file), stored);
    assert.ok(!fs.existsSync(key));

    // The key is back: the same enrollment goes through.
    fs.writeFileSync(key, goodKey);
    forgetCodes(review);
    assert.ok(hub.enroll(fresh.enrollmentToken, totpCode(fresh.secret)).session);
    assert.equal(totp.secretFor("ann"), fresh.secret);
});

test("processes that start together make one key", async () => {
    const dir = newDir(), store = path.join(dir, "store.json");
    const script = `const { TotpVault } = require(process.argv[1]); process.stdout.write(new TotpVault(process.argv[2]).seal("ops", "SECRET"))`;
    const sealed = await Promise.all(Array.from({ length: 6 }, () => promisify(execFile)(process.execPath,
        ["-e", script, path.join(__dirname, "..", "src", "apiServer", "helper", "TotpVault.js"), store]).then(r => r.stdout)));
    for (const s of sealed) assert.equal(new TotpVault(store).open("ops", s), "SECRET");
    assert.deepEqual(fs.readdirSync(dir), ["2fa.key"]);
});

test("BMFK_2FA_KEY_FILE keeps the key elsewhere", async () => {
    const dir = newDir(), elsewhere = path.join(newDir(), "keys", "shop.key"), file = path.join(dir, "monitor-2fa.json");
    process.env.BMFK_2FA_KEY_FILE = elsewhere;
    try {
        const m = await monitor(file);
        const { secret } = await m.enroll("ops");
        assert.ok(TotpVault.isSealed(secretsIn(file)[0]));
        assert.equal(Buffer.from(read(elsewhere), "base64").length, 32);
        assert.deepEqual(fs.readdirSync(dir).filter(n => /key/.test(n)), []);
        assert.ok((await m.signIn("ops", totpCode(secret))).user);
    } finally { delete process.env.BMFK_2FA_KEY_FILE; }
});

test("bmfk encrypt-2fa finds the stores of the apps and the deployer, and converts them both ways", async () => {
    const root = newDir(), projects = path.join(newDir(), "projects");
    const app = path.join(root, "shop", "monitor-2fa.json"), deployer = new DeployerTotp(path.join(projects, ".review")).file;
    const a = newSecret(), b = newSecret();
    const put = (file: string, doc: unknown) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, JSON.stringify(doc), { mode: 0o600 }); };
    put(app, { version: 1, projects: { shop: { users: { ops: { secret: a } } } } });
    put(deployer, { version: 1, users: { ops: { secret: b } } });
    put(path.join(root, "ledger", "monitor-passkeys.json"), {});
    put(path.join(root, "deploy", "deployer.json"), { name: "deploy", port: 9000, baseEndPoint: "/api/", maxArchiveMb: 100, projects_path: projects, setup_path: projects });
    assert.deepEqual(totpStores(root).sort(), [app, deployer].sort());

    const out: string[] = [];
    const { log, error } = console, env = process.env.BMFK_DATA_DIR;
    console.log = console.error = (...x: any[]) => { out.push(x.join(" ")); };
    process.env.BMFK_DATA_DIR = root;
    const run = async (...args: string[]) => { out.length = 0; return { code: await Encrypt2fa(args), text: out.join("\n") }; };
    try {
        const done = await run("--yes");
        assert.equal(done.code, 0, done.text);
        assert.match(done.text, /later one/);
        assert.ok(!done.text.includes(a) && !done.text.includes(b));
        assert.ok([app, deployer].every(f => secretsIn(f).every(s => TotpVault.isSealed(s))));
        assert.equal(new DeployerTotp(path.join(projects, ".review")).secretFor("ops"), b);
        assert.match((await run("--yes")).text, /nothing to do/);
        assert.equal((await run("--yes", "--force")).code, 1);

        assert.equal((await run("--decrypt", "--yes", app)).code, 0);
        assert.deepEqual(secretsIn(app), [a]);
        assert.ok(secretsIn(deployer).every(s => TotpVault.isSealed(s)), "only the named file");

        // One that can't be converted doesn't stop the others, and stays as it was.
        fs.rmSync(path.join(path.dirname(deployer), "2fa.key"));
        const before = read(deployer);
        put(path.join(root, "broken", "monitor-2fa.json"), "x");
        fs.writeFileSync(path.join(root, "broken", "monitor-2fa.json"), "{ not json");
        const half = await run("--decrypt", "--yes");
        assert.equal(half.code, 1);
        assert.match(half.text, /2fa\.key is missing — left as it was/);
        assert.equal(read(deployer), before);
    } finally { Object.assign(console, { log, error }); process.env.BMFK_DATA_DIR = env; }
});
