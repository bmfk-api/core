import { test } from "node:test";
import assert from "node:assert/strict";
import { startApi, exitWhenDone } from "./helpers";
import { PasswordHash } from "../src/apiServer/helper/PasswordHash";
import { MonitorAuth } from "../src/apiServer/monitor/MonitorAuth";
import { verifyAssertion, verifyRegistration, cborDecode } from "../src/apiServer/helper/WebAuthn";
import { ControlServer } from "../src/apiServer/control/ControlServer";
import { Authenticator, cbor, totpCode } from "./softAuthenticator";

exitWhenDone();

test("WebAuthn: a registration and a sign-in verify; tampering does not", () => {
    const a = new Authenticator(true);
    const e = { challenge: "c1", origin: "https://mon.example.com", rpId: "mon.example.com" };
    const cred = verifyRegistration(a.create("c1", e.origin, e.rpId), e);
    assert.equal(cred.alg, -7);
    assert.throws(() => verifyRegistration(a.create("c2", e.origin, e.rpId), e), /challenge/);
    assert.throws(() => verifyRegistration(a.create("c1", "https://evil.example", e.rpId), e), /origin/);
    assert.throws(() => verifyRegistration(a.create("c1", e.origin, "evil.example"), e), /rpIdHash/);
    assert.throws(() => verifyRegistration(a.create("c1", e.origin, e.rpId, 0x41), e), /not verified/);

    const g = { ...e, challenge: "c3" };
    const count = verifyAssertion(a.get("c3", e.origin, e.rpId), cred, g);
    assert.ok(count > cred.signCount);
    assert.throws(() => verifyAssertion(a.get("c3", e.origin, e.rpId), { ...cred, signCount: 999 }, g), /counter/);
    const forged = a.get("c3", e.origin, e.rpId);
    forged.signature = new Authenticator().get("c3", e.origin, e.rpId).signature;
    assert.throws(() => verifyAssertion(forged, cred, g), /signature/);
    assert.deepEqual(cborDecode(cbor(new Map<any, any>([[1, -7], ["a", Buffer.from([1])]]))).value, new Map<any, any>([[1, -7], ["a", Buffer.from([1])]]));
});

// ---- through the monitor ----

const PORT = 18961;
const ORIGIN = `http://localhost:${PORT}`;
const { secret } = MonitorAuth.generateTotpSecret("ops");
const password = "a long monitor password";

function totp(offset = 0): string {
    return totpCode(secret, offset);
}

const ready = (async () => startApi(PORT, [], {
    projectName: "shop",
    access: { monitor: [
        { login: "ops", password: await PasswordHash.hash(password), role: "admin", totpSecret: secret },
        { login: "lead", password: await PasswordHash.hash(password), role: "admin", totpSecret: secret },
        { login: "viewer", password: await PasswordHash.hash(password), role: "analytic", totpSecret: secret },
    ] },
} as any))();

const call = async (ep: string, body: unknown = {}, token?: string) => {
    const r = await fetch(`${ORIGIN}/api/sm/${ep}`, { method: "POST", headers: { "content-type": "application/json", origin: ORIGIN, ...(token ? { authorization: "Bearer " + token } : {}) }, body: JSON.stringify(body) });
    return { status: r.status, body: await r.json() as any };
};

test("passkeys: added with a fresh 2FA code, then used instead of the code", async () => {
    await ready;
    const s = await call("login", { login: "ops", password, totp: totp() });
    assert.equal(s.status, 200, JSON.stringify(s.body));
    const token = s.body.data.token;
    assert.equal(s.body.data.passkeys, 0);

    const opt = await call("passkey/options", {}, token);
    assert.equal(opt.body.data.rp.id, "localhost");
    assert.equal(opt.body.data.authenticatorSelection.userVerification, "required");
    const a = new Authenticator();
    const credential = a.create(opt.body.data.challenge, ORIGIN, "localhost");
    // A session alone can't add one.
    assert.equal((await call("passkey/register", { credential, name: "iPhone", totp: "000000" }, token)).status, 401);
    const opt2 = await call("passkey/options", {}, token);
    const reg = await call("passkey/register", { credential: a.create(opt2.body.data.challenge, ORIGIN, "localhost"), name: "iPhone", totp: totp(1) }, token);
    assert.equal(reg.status, 200, JSON.stringify(reg.body));
    assert.deepEqual(reg.body.data.map((p: any) => p.name), ["iPhone"]);
    assert.equal(reg.body.data[0].publicKey, undefined);

    // Sign-in: password + passkey.
    const ch = await call("passkey/challenge");
    const ok = await call("login", { login: "ops", password, passkey: a.get(ch.body.data.challenge, ORIGIN, "localhost") });
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
    assert.equal(ok.body.data.passkeys, 1);
    // The challenge is single use; the password still counts; another user's passkey doesn't.
    const reuse = a.get(ch.body.data.challenge, ORIGIN, "localhost");
    assert.equal((await call("login", { login: "ops", password, passkey: reuse })).status, 401);
    const ch2 = await call("passkey/challenge");
    assert.equal((await call("login", { login: "ops", password: "wrong password!!", passkey: a.get(ch2.body.data.challenge, ORIGIN, "localhost") })).status, 401);
    const ch3 = await call("passkey/challenge");
    assert.equal((await call("login", { login: "viewer", password, passkey: a.get(ch3.body.data.challenge, ORIGIN, "localhost") })).status, 401);
});

test("display devices: a code approved by an admin gives a dashboard-only token, revocable", async () => {
    await ready;
    const pair = await call("device/pair");
    assert.equal(pair.status, 200);
    const { pairingId, secret: pollSecret, code } = pair.body.data;
    assert.match(code, /^[A-Z2-9]{4}-[A-Z2-9]{4}$/);
    assert.equal((await call("device/poll", { pairingId, secret: pollSecret })).body.data.status, "pending");
    assert.equal((await call("device/poll", { pairingId, secret: "0".repeat(64) })).status, 401);

    const admin = (await call("login", { login: "lead", password, totp: totp() })).body.data.token;
    const viewer = (await call("login", { login: "viewer", password, totp: totp() })).body.data.token;
    assert.equal((await call("device/approve", { code, name: "Office TV" }, viewer)).status, 403);
    const approved = await call("device/approve", { code: code.toLowerCase().replace("-", ""), name: "Office TV" }, admin);
    assert.equal(approved.status, 200, JSON.stringify(approved.body));

    const got = await call("device/poll", { pairingId, secret: pollSecret });
    assert.equal(got.body.data.status, "approved");
    const tv = got.body.data.token;
    assert.equal((await call("device/poll", { pairingId, secret: pollSecret })).status, 401);   // once

    const glance = await call("summary", {}, tv);
    assert.equal(glance.status, 200);
    assert.equal(glance.body.data.series.length, 60);
    assert.equal(typeof glance.body.data.now.rssMb, "number");
    assert.equal((await call("log", {}, tv)).status, 403);
    assert.equal((await call("passkey/options", {}, tv)).status, 403);

    const list = await call("devices", {}, admin);
    assert.deepEqual(list.body.data.map((d: any) => d.name), ["Office TV"]);
    assert.equal(list.body.data[0].tokenHash, undefined);
    await call("device/revoke", { id: list.body.data[0].id }, admin);
    assert.equal((await call("summary", {}, tv)).status, 401);
});

test("installable: manifest, service worker and icons", async () => {
    await ready;
    const m = await fetch(`${ORIGIN}/api/sm/manifest.webmanifest`);
    assert.match(m.headers.get("content-type") ?? "", /manifest\+json/);
    const man = await m.json() as any;
    assert.equal(man.start_url, "html");
    assert.equal(man.display, "standalone");
    const sw = await fetch(`${ORIGIN}/api/sm/sw.js`);
    assert.match(sw.headers.get("content-type") ?? "", /javascript/);
    assert.match(await sw.text(), /mode !== "navigate"/);
    const png = Buffer.from(await (await fetch(`${ORIGIN}/api/sm/icon-192.png`)).arrayBuffer());
    assert.equal(png.subarray(1, 4).toString(), "PNG");
    assert.equal(png.readUInt32BE(16), 192);
});

test("from the deployer's hub: a one-time ticket over the control channel opens the monitor with the deployer's role", async () => {
    await ready;
    const control = new ControlServer({ version: "1", inFlight: () => 0, connections: async () => null, monitorPath: "/api/sm/html" });
    const op = async (op: string, args?: any) => control.handle(JSON.stringify({ v: 1, id: 1, op, args })) as Promise<any>;
    assert.equal((await op("sso", { login: "igor", role: "root" })).ok, false);
    assert.equal((await op("sso", { login: "bad login", role: "it" })).ok, false);
    const issued = await op("sso", { login: "igor", role: "analytic" });
    assert.equal(issued.ok, true, JSON.stringify(issued));
    assert.equal(issued.data.path, "/api/sm/html");

    const s = await call("sso", { ticket: issued.data.ticket });
    assert.equal(s.status, 200, JSON.stringify(s.body));
    assert.equal(s.body.data.login, "deployer:igor");
    assert.equal(s.body.data.role, "analytic");
    assert.equal(s.body.data.via, "deployer");
    const token = s.body.data.token;
    assert.equal((await call("sso", { ticket: issued.data.ticket })).status, 401);   // once
    assert.equal((await call("summary", {}, token)).status, 200);
    assert.equal((await call("log", {}, token)).status, 403);                       // analytic: no logs
    assert.equal((await call("passkey/options", {}, token)).status, 403);           // passkeys are the hub's

    const admin = (await call("sso", { ticket: (await op("sso", { login: "igor", role: "admin" })).data.ticket })).body.data.token;
    assert.equal((await call("devices", {}, admin)).status, 200);
    assert.equal((await call("device/approve", { code: "ABCD-EFGH", name: "TV" }, admin)).status, 403);
    assert.equal((await call("restart", { confirm: "x", password: "x" }, admin)).status, 403);

    // Signed out of the hub: both sessions end.
    assert.equal((await op("sso-end", { login: "igor" })).data.ended, 2);
    assert.equal((await call("summary", {}, token)).status, 401);
    assert.equal((await call("summary", {}, admin)).status, 401);
});
