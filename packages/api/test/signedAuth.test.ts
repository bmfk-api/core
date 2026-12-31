import { test } from "node:test";
import assert from "node:assert/strict";
import { InterceptorSignedAuth } from "../src/apiServer/interceptors/InterceptorSignedAuth";
import { NonceStore } from "../src/apiServer/helper/NonceStore";
import DefaultErrors from "../src/apiServer/structures/DefaultErrors";

const keys = InterceptorSignedAuth.generateKeyPair();
const other = InterceptorSignedAuth.generateKeyPair();
const URL_ = "https://api.example.com/api/v1/payments/refund";

// What the server sees for a JSON POST: Express's req, as InterceptorSignedAuth reads it.
function request(authorization: string, body: any, path = "/api/v1/payments/refund") {
    return { method: "POST", headers: { authorization }, data: body, raw: { originalUrl: path, body, query: {} } } as any;
}

const auth = () => new InterceptorSignedAuth(kid => (kid === "partner" ? keys.publicKey : null));

test("a correctly signed request is accepted with its key id", async () => {
    const body = { paymentId: 7, amount: 100 };
    const h = InterceptorSignedAuth.sign({ privateKey: keys.privateKey, kid: "partner", method: "POST", url: URL_, data: body });
    assert.deepEqual(await auth().verify(request(h, body)), { present: true, kid: "partner" });
});

test("a changed field breaks the signature", async () => {
    const h = InterceptorSignedAuth.sign({ privateKey: keys.privateKey, kid: "partner", method: "POST", url: URL_, data: { amount: 100 } });
    const v = await auth().verify(request(h, { amount: 100000 }));
    assert.equal(v.kid, undefined);
    assert.match(v.error!, /does not match/);
});

test("another path breaks the signature", async () => {
    const h = InterceptorSignedAuth.sign({ privateKey: keys.privateKey, kid: "partner", method: "POST", url: URL_, data: {} });
    const v = await auth().verify(request(h, {}, "/api/v1/payments/payout"));
    assert.equal(v.kid, undefined);
});

test("a key that isn't the kid's is refused", async () => {
    const h = InterceptorSignedAuth.sign({ privateKey: other.privateKey, kid: "partner", method: "POST", url: URL_, data: {} });
    assert.equal((await auth().verify(request(h, {}))).kid, undefined);
});

test("an unknown kid is refused", async () => {
    const h = InterceptorSignedAuth.sign({ privateKey: keys.privateKey, kid: "stranger", method: "POST", url: URL_, data: {} });
    const v = await auth().verify(request(h, {}));
    assert.match(v.error!, /unknown key id/);
});

test("the same signed request is accepted once", async () => {
    const a = auth();
    const h = InterceptorSignedAuth.sign({ privateKey: keys.privateKey, kid: "partner", method: "POST", url: URL_, data: {} });
    assert.equal((await a.verify(request(h, {}))).kid, "partner");
    const again = await a.verify(request(h, {}));
    assert.equal(again.kid, undefined);
    assert.match(again.error!, /replayed/);
});

test("used nonces are kept until their requests expire, however many come after them; a client at its limit waits", () => {
    const t = Date.UTC(2026, 11, 30, 12, 0, 0), MIN = 60_000;
    const s = new NonceStore("test", 200_000, 250_000);
    s.add("a", "first", t + 5 * MIN);
    for (let i = 0; i < 150_000; i++) s.add("a", "n" + i, t + 5 * MIN);
    assert.ok(s.has("a", "first", t), "the oldest is still there");
    assert.ok(!s.has("b", "first", t), "a nonce belongs to its client");
    assert.equal(s.full("a", t), false);
    for (let i = 0; i < 50_000; i++) s.add("a", "m" + i, t + 6 * MIN);
    assert.equal(s.full("a", t), true, "its share is used up");
    assert.equal(s.full("b", t), false, "another client's isn't");
    assert.ok(s.has("a", "first", t + 5 * MIN - 1));
    assert.ok(!s.has("a", "first", t + 6 * MIN), "expired");
    assert.equal(s.full("a", t + 6 * MIN), false, "room again");

    const long = "x".repeat(100);
    s.add("b", long, t + 8 * MIN);
    assert.ok(s.has("b", long, t) && !s.has("b", long + "y", t), "a long one is told apart by its hash");

    const all = new NonceStore("test", 10, 15);
    for (const c of ["a", "b"]) for (let i = 0; i < 8; i++) if (!all.full(c, t)) all.add(c, "n" + i, t + MIN);
    assert.equal(all.full("c", t), true, "all clients together have a limit too");
    assert.equal(all.full("c", t + 3 * MIN), false);
});

test("a client that sends more than can be remembered gets 429; what it sent before still can't be replayed", async () => {
    const real = (InterceptorSignedAuth as any).nonces, realNow = Date.now;
    (InterceptorSignedAuth as any).nonces = new NonceStore("test", 3, 10);
    try {
        const a = new InterceptorSignedAuth(kid => (["partner", "second"].includes(kid) ? keys.publicKey : null));
        const signed = (kid = "partner") => InterceptorSignedAuth.sign({ privateKey: keys.privateKey, kid, method: "POST", url: URL_, data: {} });
        const first = signed();
        for (const h of [first, signed(), signed()]) assert.equal((await a.intercept(request(h, {}))).kid, "partner");
        await assert.rejects(a.intercept(request(signed(), {})), (e: any) => e.httpStatus === 429 && e.code === DefaultErrors.TOO_MANY_REQUESTS.code);
        assert.match((await a.verify(request(first, {}))).error!, /replayed/);
        assert.equal((await a.verify(request(signed("second"), {}))).kid, "second", "another key is not affected");
        Date.now = () => realNow() + 7 * 60_000;
        assert.equal((await a.verify(request(signed(), {}))).kid, "partner", "once the old ones expired");
    } finally { (InterceptorSignedAuth as any).nonces = real; Date.now = realNow; }
});

test("a nonce isn't burnt by a request with a bad signature", async () => {
    const a = auth();
    const good = InterceptorSignedAuth.sign({ privateKey: keys.privateKey, kid: "partner", method: "POST", url: URL_, data: { x: 1 } });
    // Same header, different body: rejected, and must not spend the client's nonce.
    assert.equal((await a.verify(request(good, { x: 2 }))).kid, undefined);
    assert.equal((await a.verify(request(good, { x: 1 }))).kid, "partner");
});

test("a request signed too long ago is refused", async () => {
    const realNow = Date.now;
    try {
        Date.now = () => realNow() - 10 * 60 * 1000;
        const h = InterceptorSignedAuth.sign({ privateKey: keys.privateKey, kid: "partner", method: "POST", url: URL_, data: {} });
        Date.now = realNow;
        const v = await auth().verify(request(h, {}));
        assert.match(v.error!, /out of window/);
    } finally { Date.now = realNow; }
});

test("no Signature header is reported as absent, a broken one as present", async () => {
    assert.deepEqual(await auth().verify(request("Bearer abc", {})), { present: false });
    const v = await auth().verify(request('Signature kid="partner"', {}));
    assert.equal(v.present, true);
    assert.equal(v.kid, undefined);
});

test("publicKeyOf matches the generated pair", () => {
    assert.equal(InterceptorSignedAuth.publicKeyOf(keys.privateKey), keys.publicKey);
});
