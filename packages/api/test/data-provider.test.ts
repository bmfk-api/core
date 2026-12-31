import { test } from "node:test";
import assert from "node:assert/strict";
import { DataProvider } from "../src/apiServer/helper/DataProvider";

const later = <T>(v: T, ms = 20) => new Promise<T>(r => setTimeout(() => r(v), ms));

test("everyone who asks while the value is fetched gets that one answer; then it comes from the cache", async () => {
    let calls = 0;
    const p = new DataProvider(async () => later({ data: ++calls }), 60_000);
    assert.deepEqual(await Promise.all([p.getData(), p.getData(), p.getData()]), [1, 1, 1]);
    assert.equal(await p.getData(), 1);
    await p.forceUpdate();
    assert.equal(await p.getData(), 2);
    p.localUpdate(10);
    assert.equal(await p.getData(), 10);
    assert.equal(calls, 2);
});

test("a source that throws: everyone waiting gets the error, and the next one who asks tries again", async () => {
    let calls = 0, down = true;
    const p = new DataProvider(async () => { calls++; await later(0); if (down) throw new Error("rates are down"); return { data: "ok" }; }, 60_000);
    const answers = await Promise.race([
        Promise.allSettled([p.getData(), p.getData(), p.getData()]),
        later("nobody was answered", 2000),
    ]);
    assert.ok(Array.isArray(answers), String(answers));
    for (const a of answers) assert.match(String((a as PromiseRejectedResult).reason), /rates are down/);
    assert.equal(calls, 1);
    await assert.rejects(p.getData(), /rates are down/);
    down = false;
    assert.equal(await p.getData(), "ok");
    assert.equal(calls, 3);
});

test("an answer marked as an error is given out, but not kept", async () => {
    let calls = 0;
    const p = new DataProvider<number>(async () => ({ data: ++calls, error: calls === 1 }), 60_000);
    assert.equal(await p.getData(), 1);
    assert.equal(await p.getData(), 2);
    assert.equal(await p.getData(), 2);
});

test("a cache time of 0 means every time", async () => {
    let calls = 0;
    const p = new DataProvider(async () => ({ data: ++calls }), 0);
    await p.getData();
    await later(0, 5);
    assert.equal(await p.getData(), 2);
});
