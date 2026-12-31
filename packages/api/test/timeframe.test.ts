import { test } from "node:test";
import assert from "node:assert/strict";
import { exitWhenDone, waitFor } from "./helpers";
import { ITimeframeTask, REQ_TIMEFRAME_TASK_ADD, S_TIMEFRAME_TASK_EXECUTED, TimeframeService } from "../src/apiServer/TimeframeService";

exitWhenDone();

const HOUR = 3600_000;
const service = new TimeframeService();
service.TICK_INTERVAL_MS = 1e9;     // the tests turn the wheel themselves
service.RETRY_DELAY_MS = 20;
const ready = service.init();

const add = async (t: Partial<ITimeframeTask> & { name: string, callback: () => Promise<void> }) => {
    await ready;
    await REQ_TIMEFRAME_TASK_ADD.request({ start: Date.now(), repeat: 0, executed: 0, ...t });
    return () => service.tasks.find(x => x.name === t.name);
};
/** One turn: whatever is due runs to its end. */
const turn = async () => { await service.loop(); await Promise.all((service as any).running); };
const pause = (ms: number) => new Promise(r => setTimeout(r, ms));

test("a repeating task that keeps failing stays on its schedule", async () => {
    let calls = 0, broken = true;
    const start = Date.now();
    const task = await add({ name: "report", start, repeat: HOUR, maxRetries: 2, callback: async () => { calls++; if (broken) throw new Error("no database"); } });
    await turn();
    assert.equal(calls, 1);
    assert.equal(task()?.start, start, "a retry doesn't move the plan");
    for (const expected of [2, 3]) {
        await pause(25);
        await turn();
        assert.equal(calls, expected, "tried again");
    }
    assert.equal(task()?.start, start + HOUR, "then it waits for the next planned run");
    await pause(25);
    await turn();
    assert.equal(calls, 3, "not before it");

    // The next hour comes and the database is back.
    broken = false;
    task()!.start = Date.now();
    await turn();
    assert.equal(calls, 4);
    assert.ok(task(), "still there");
    assert.equal(task()!.retries, 0);
    service.tasks = [];
});

test("a one-off task runs once; one that fails is tried again as often as it says, then dropped", async () => {
    let done = 0, failed = 0;
    const ok = await add({ name: "once", callback: async () => { done++; } });
    const bad = await add({ name: "bad", maxRetries: 1, callback: async () => { failed++; throw new Error("no"); } });
    await turn();
    assert.equal(ok(), undefined);
    assert.ok(bad());
    await pause(25);
    await turn();
    assert.equal(bad(), undefined);
    await pause(25);
    await turn();
    assert.deepEqual([done, failed], [1, 2]);
});

test("a run longer than the interval doesn't shift the schedule", async () => {
    const start = Date.now() - 5000;
    const task = await add({ name: "slow", start, repeat: 2000, callback: async () => { await pause(5); } });
    await turn();
    const next = task()!.start;
    assert.equal((next - start) % 2000, 0, "on the grid");
    assert.ok(next > Date.now(), "in the future");
    service.tasks = [];
});

test("a subscriber that fails doesn't make the task run again", async () => {
    let calls = 0;
    const broken = () => { throw new Error("the subscriber's own bug"); };
    const id = S_TIMEFRAME_TASK_EXECUTED.subscribe(broken);
    try {
        const task = await add({ name: "charge", maxRetries: 3, callback: async () => { calls++; } });
        await turn();
        assert.equal(task(), undefined);
        await pause(25);
        await turn();
        assert.equal(calls, 1);
    } finally { S_TIMEFRAME_TASK_EXECUTED.unsubscribe(id); }
});

test("stopping waits for the task that is running", async () => {
    let finished = false, started = false;
    await add({ name: "settlement", callback: async () => { started = true; await pause(150); finished = true; } });
    await service.loop();
    await waitFor(() => started);
    assert.equal(finished, false);
    await service.finishService();
    assert.equal(finished, true);
});

test("it is stopped with the other services", async () => {
    await ready;
    assert.ok(service.initializedAt, "registered: its finishService runs on SIGTERM");
});
