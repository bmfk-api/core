import { test } from "node:test";
import assert from "node:assert/strict";
import { AlertEngine, CpuDetector, DbDetector, IAlert, IAlertFeed, ICondition, MemoryDetector, TrafficDetector, threatCondition } from "../src/apiServer/alerts/Alerts";
import { AlertRelay } from "../src/apiServer/deployment/AlertRelay";
import { Watchdog } from "../src/apiServer/deployment/Watchdog";
import { MysqlAdapter } from "../src/apiServer/db/MysqlAdapter";
import { telegramText } from "../src/apiServer/deployment/TelegramNotifier";
import { ControlError } from "../src/apiServer/control/Control";

const MIN = 60_000;
const cond = (active: boolean, o: Partial<ICondition> = {}): ICondition =>
    ({ id: "x", kind: "cpu", severity: "warning", active, value: active ? 1 : 0, threshold: 1, text: active ? "bad" : "good", ...o });

test("engine: one open and one resolved per incident, after forMs / clearMs", () => {
    const got: IAlert[] = [];
    const e = new AlertEngine(a => got.push(a));
    const o = { forMs: 30_000, clearMs: 60_000 };
    e.evaluate([cond(true, o)], 0);
    e.evaluate([cond(false, o)], 10_000);         // a blip: not 30 s long
    e.evaluate([cond(true, o)], 20_000);
    e.evaluate([cond(true, o)], 40_000);
    assert.equal(got.length, 0);
    e.evaluate([cond(true, o)], 50_000);
    assert.deepEqual(got.map(a => [a.state, a.since, a.seq]), [["open", 20_000, 1]]);
    for (let t = 60_000; t <= 200_000; t += 10_000) e.evaluate([cond(t < 100_000, o)], t);
    // Inactive from 100 s; resolved 60 s later, once.
    assert.deepEqual(got.map(a => [a.state, a.at]), [["open", 50_000], ["resolved", 160_000]]);
    assert.equal(e.isOpen("x"), false);

    // The feed: events after a cursor of the same process; everything for another boot.
    assert.deepEqual(e.feed(1, e.boot).events.map(a => a.state), ["resolved"]);
    assert.equal(e.feed(1, "other").events.length, 2);
    assert.equal(e.feed().seq, 2);

    // A condition nobody reports any more is resolved.
    e.evaluate([cond(true, { id: "y" })], 300_000);
    assert.equal(e.isOpen("y"), true);
    e.evaluate([], 310_000);
    assert.equal(got.at(-1)!.id, "y");
    assert.equal(got.at(-1)!.state, "resolved");
});

test("cpu and memory: averaged over their window", () => {
    const cpu = new CpuDetector(90, 5 * MIN);
    for (let t = 0; t < 4 * MIN; t += 10_000) assert.deepEqual(cpu.conditions(t, 99), []);   // window not covered yet
    const c = cpu.conditions(5 * MIN, 99)[0];
    assert.equal(c.active, true);
    assert.match(c.text, /CPU 99% of a core for 5 min/);
    assert.equal(cpu.conditions(5 * MIN + 10_000, 10)[0].active, true);   // one low sample doesn't change the mean much

    const mem = new MemoryDetector(90, 2 * MIN);
    let last: ICondition[] = [];
    for (let t = 0; t <= 2 * MIN; t += 10_000) last = mem.conditions(t, { heap: 40, process: 95, server: 50 });
    assert.equal(last[0].active, true);
    assert.match(last[0].text, /95% of the process's memory limit/);
    for (let t = 2 * MIN + 10_000; t <= 4 * MIN + 10_000; t += 10_000) last = mem.conditions(t, { heap: 40, process: 60, server: 50 });
    assert.equal(last[0].active, false);
    assert.match(last[0].text, /memory back to 60%/);
});

test("traffic: a drop of half against the window before opens; recovery against that baseline resolves", () => {
    const t = new TrafficDetector(10, 50, 100);
    const at = (min: number) => min * MIN;
    const fill = (fromMin: number, toMin: number, perMin: number) => {
        for (let m = fromMin; m < toMin; m++) for (let i = 0; i < perMin; i++) t.add(at(m) + i);
    };
    fill(0, 20, 30);                                                    // 300 per 10 min
    assert.deepEqual(t.conditions(at(20), false, true, at(5)), []);     // started 15 min ago: not two whole windows
    assert.equal(t.conditions(at(20), false, true, at(-1))[0].active, false);
    fill(20, 30, 10);                                                    // 100 in the last 10 min: down 67 %
    const c = t.conditions(at(30), false, true, at(-1))[0];
    assert.equal(c.active, true);
    assert.match(c.text, /traffic down 67%: 100 requests in the last 10 min, 300 in the 10 min before/);
    // Open: the low window is now "the window before", but the baseline stays 300.
    fill(30, 40, 12);
    assert.equal(t.conditions(at(40), true, true, at(-1))[0].active, true);
    fill(40, 50, 20);
    const back = t.conditions(at(50), true, true, at(-1))[0];
    assert.equal(back.active, false);
    assert.match(back.text, /traffic back: 200 requests/);
    // A standby slot and a quiet service are never alerted.
    assert.deepEqual(t.conditions(at(50), false, false, at(-1)), []);
    const quiet = new TrafficDetector(10, 50, 100);
    for (let m = 0; m < 10; m++) for (let i = 0; i < 5; i++) quiet.add(at(m));
    assert.equal(quiet.conditions(at(20), false, true, at(-1))[0].active, false);
});

test("database: no connection, no free connection, slow queries", () => {
    const d = new DbDetector(1000, 3, 5 * MIN, 30_000);
    const open = new Set<string>();
    const run = (now: number, s: Partial<{ busy: number, lastSuccessAt: number, lastConnectionErrorAt: number }>) =>
        Object.fromEntries(d.conditions(now, [{ id: "main", connectionLimit: 10, busy: 0, lastSuccessAt: 1, lastConnectionErrorAt: 0, lastConnectionError: "ECONNREFUSED", ...s }], id => open.has(id)).map(c => [c.id, c]));
    let c = run(1000, { lastSuccessAt: 500, lastConnectionErrorAt: 900 });
    assert.equal(c["db-down:main"].active, true);
    assert.equal(c["db-down:main"].forMs, 30_000);
    assert.match(c["db-down:main"].text, /database main: no connection \(ECONNREFUSED\)/);
    c = run(1000, { busy: 10 });
    assert.equal(c["db-pool:main"].active, true);
    assert.match(c["db-pool:main"].text, /all 10 connections busy for 30 s/);

    d.query("main", 999, 0);
    d.query("main", 1500, 0); d.query("main", 2000, 1000);
    assert.equal(run(2000, {})["db-slow:main"].active, false);   // 2 of 3
    d.query("main", 5000, 2000);
    assert.equal(run(2000, {})["db-slow:main"].active, true);
    open.add("db-slow:main");
    assert.equal(run(4 * MIN, {})["db-slow:main"].active, true);   // still slow ones in the window
    assert.equal(run(6 * MIN, {})["db-slow:main"].active, false);
});

test("threats and connection failures", () => {
    assert.equal(threatCondition({ count: 0, top: null }).active, false);
    assert.match(threatCondition({ count: 2, top: "203.0.113.7" }).text, /2 client\(s\).*top: 203\.0\.113\.7/);
    assert.equal(MysqlAdapter.connectionFailure({ code: "ECONNREFUSED" }), "ECONNREFUSED");
    assert.equal(MysqlAdapter.connectionFailure({ code: "PROTOCOL_CONNECTION_LOST" }), "PROTOCOL_CONNECTION_LOST");
    assert.equal(MysqlAdapter.connectionFailure(new Error("Can't add new command when connection is in closed state")), "CLOSED");
    assert.equal(MysqlAdapter.connectionFailure({ code: "ER_DUP_ENTRY", message: "Duplicate entry" }), null);
    assert.equal(MysqlAdapter.connectionFailure({ code: "TIME_OUT", message: "Query timeout reached 1000" }), null);
});

const alert = (seq: number, state: "open" | "resolved", at: number, id = "cpu"): IAlert =>
    ({ id, kind: "cpu", state, severity: "warning", text: state === "open" ? "CPU high" : "CPU back", value: 0, threshold: 90, since: 0, at, seq });
const feed = (boot: string, events: IAlert[], open: IAlert[] = []): IAlertFeed => ({ boot, seq: events.at(-1)?.seq ?? 0, events, open });

test("relay: a message per open and per resolve; flapping waits out the cooldown", () => {
    let now = 1000;
    const r = new AlertRelay(15 * MIN, () => now);
    // First look at a process: only what happened since the deployer started.
    assert.deepEqual(r.take("shop", feed("b1", [alert(1, "open", 10)], [alert(1, "open", 10)])), []);
    const e1 = alert(2, "resolved", 2000);
    assert.deepEqual(r.take("shop", feed("b1", [alert(1, "open", 10), e1])), []);   // never told it opened: nothing to resolve

    now = 5000;
    let m = r.take("shop", feed("b1", [alert(3, "open", 5000)], [alert(3, "open", 5000)]));
    assert.deepEqual(m.map(x => x.status), ["alert: CPU high"]);
    assert.deepEqual(r.cursor("shop"), { since: 3, boot: "b1" });
    now += MIN;
    m = r.take("shop", feed("b1", [alert(4, "resolved", now)]));
    assert.deepEqual(m.map(x => x.status), ["resolved: CPU back"]);

    // Opens again 2 min later and resolves: within the cooldown, so nothing at all.
    now += 2 * MIN;
    assert.deepEqual(r.take("shop", feed("b1", [alert(5, "open", now)], [alert(5, "open", now)])), []);
    assert.deepEqual(r.take("shop", feed("b1", [alert(6, "resolved", now)])), []);
    // Opens again and stays open past the cooldown: one "again".
    assert.deepEqual(r.take("shop", feed("b1", [alert(7, "open", now)], [alert(7, "open", now)])), []);
    now += 15 * MIN;
    m = r.take("shop", feed("b1", [], [alert(7, "open", now)]));
    assert.deepEqual(m.map(x => x.status), ["alert again: CPU high"]);

    // The app restarted: what the old process had open is closed.
    m = r.take("shop", feed("b2", []));
    assert.deepEqual(m.map(x => x.status), ["resolved: cpu — the process restarted"]);
});

test("watchdog: polls each process's socket and sends what the relay says", async () => {
    const sent: [string, string][] = [], mails: string[] = [];
    const wd = new Watchdog({ notifyEmailStatus: async (email: string, status: string) => { mails.push(email + " " + status); } } as any, (p, s) => sent.push([p, s]));
    wd.config = new Map([
        ["shop", { name: "shop", runner: "systemd", email: ["ops@example.com"] } as any],
        ["site", { name: "site", runner: "none" } as any],
        ["pay", { name: "pay", runner: "pm2", bluegreen: { blue_config: { port: "1" }, green_config: { port: "2" } } } as any],
    ]);
    const asked: string[] = [];
    const call = (async (socket: string) => {
        asked.push(socket.split("/").slice(-2).join("/"));
        if (socket.includes("pay") && socket.endsWith("green.sock")) throw new ControlError("no", "unreachable");
        return feed("b", [alert(1, "open", Date.now() + 1)], [alert(1, "open", Date.now() + 1)]);
    }) as any;
    await wd.pollAlerts(call);
    assert.deepEqual(asked.sort(), ["pay/control-blue.sock", "pay/control-green.sock", "shop/control.sock"]);
    assert.deepEqual(sent.sort(), [["pay-blue", "alert: CPU high"], ["shop", "alert: CPU high"]]);
    assert.deepEqual(mails, ["ops@example.com alert: CPU high"]);
    await wd.pollAlerts(call);
    assert.equal(sent.length, 2);
});

test("telegram: alerts get a warning sign", () => {
    assert.match(telegramText("shop", "alert: CPU high", "watchdog"), /^⚠️/);
    assert.match(telegramText("shop", "resolved: CPU back", "watchdog"), /^✅/);
});
