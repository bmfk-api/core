import { test } from "node:test";
import assert from "node:assert/strict";
import { MysqlAdapter } from "../src/apiServer/db/MysqlAdapter";
import { DBService, REQ_DB, REQ_DB_TBEGIN, REQ_DB_TCOMMIT } from "../src/apiServer/DBService";

// A connection without a database: COMMIT and ROLLBACK take as long as the test says, releases are counted.
function fakeConn(o: { commitMs?: number, rollbackMs?: number, commitFails?: boolean } = {}) {
    const wait = (ms = 0) => new Promise(r => setTimeout(r, ms));
    return {
        threadId: 1, released: 0, destroyed: false, rolledBack: 0,
        query: async (sql: string) => [[{ sql }]],
        commit: async function () { await wait(o.commitMs); if (o.commitFails) throw Object.assign(new Error("Connection lost"), { code: "PROTOCOL_CONNECTION_LOST", errno: 2013, sql: "COMMIT", name: "Error" }); },
        rollback: async function (this: any) { await wait(o.rollbackMs); this.rolledBack++; },
        removeAllListeners() { }, release(this: any) { this.released++; }, destroy(this: any) { this.destroyed = true; },
    };
}
const pool = (conn: any) => ({ on() { return this; }, removeAllListeners() { }, end: () => Promise.resolve(), getConnection: () => Promise.resolve(conn), query: async () => [[]] });

function adapter(conn = fakeConn()) {
    const a = new MysqlAdapter({ host: "localhost", maxTransactionWaitTime: 1000 } as any);
    a.pool = pool(conn) as any;
    return a;
}
async function begin(a: MysqlAdapter): Promise<number> {
    const r = await a.tBegin();
    assert.equal(r.error ?? null, null);
    return r.data.transactionId;
}

test("throwable: a query that never reached the database throws, it doesn't come back as an error", async () => {
    const a = new MysqlAdapter({} as any);   // no pool
    const quiet = await a.query({ query: "UPDATE t SET a = 1" });
    assert.equal(quiet.error?.code, "NO_POOL");
    await assert.rejects(a.query({ query: "UPDATE t SET a = 1", throwable: true }), (e: any) => e.code === 11 && e.stack?.code === "NO_POOL");
    await assert.rejects(a.query({ query: "UPDATE t SET a = 1", throwable: true, onErrorText: "Payment not saved" }), (e: any) => e.message === "Payment not saved" && e.stack?.code === "NO_POOL");
    await assert.rejects(a.bulk({ queued: true, bulk: [{ query: "SELECT 1", fields: {} }, { query: "SELECT 2", fields: {}, throwable: true }] }), (e: any) => e.stack?.code === "NO_POOL");
});

test("a query in a transaction that is gone throws with throwable, and never runs outside it", async () => {
    const conn = fakeConn();
    const a = adapter(conn);
    const ran: string[] = [];
    conn.query = async (sql: string) => { ran.push(sql); return [[{ sql }]]; };
    const id = await begin(a);
    await a.rollbackExpired(Date.now() + 5000);   // the timer: open too long
    assert.equal(a.transactions.length, 0);
    const before = ran.length;
    await assert.rejects(a.query({ query: "UPDATE accounts SET b = 1", transactionID: id, throwable: true }), (e: any) => e.stack?.code === "NO_TRX");
    assert.equal((await a.query({ query: "UPDATE accounts SET b = 1", transactionID: id })).error?.code, "NO_TRX");
    assert.equal(ran.length, before, "nothing ran");
});

test("REQ_DB_TCOMMIT / REQ_DB_TBEGIN with throwable throw on failure; without it they return the error", async () => {
    const svc = new DBService({ id: "main", type: "postgres", connection: {} as any });
    await svc.init();
    const conn = fakeConn({ commitFails: true });
    svc.adapter = adapter(conn);
    const { data } = await REQ_DB_TBEGIN.request({ dbid: "main" });
    await assert.rejects(REQ_DB_TCOMMIT.request({ dbid: "main", trxid: data.transactionId, throwable: true }), (e: any) => e.code === 11 && e.stack?.code === "PROTOCOL_CONNECTION_LOST");
    assert.equal(conn.rolledBack, 1, "a failed commit is rolled back");
    assert.equal(conn.released, 1);
    assert.equal((await REQ_DB_TCOMMIT.request({ dbid: "main", trxid: data.transactionId })).error?.code, "NO_TRX");
    await assert.rejects(REQ_DB_TCOMMIT.request({ dbid: "main", trxid: 999, throwable: true }), (e: any) => e.stack?.code === "NO_TRX");

    svc.adapter = new MysqlAdapter({} as any);   // no pool: the transaction can't start
    assert.equal((await REQ_DB_TBEGIN.request({ dbid: "main" })).error?.code, "NO_POOL");
    await assert.rejects(REQ_DB_TBEGIN.request({ dbid: "main", throwable: true }), (e: any) => e.code === 11);
    // The example in the docs: every step throwable, so a lost commit can't pass for a written one.
    svc.adapter = adapter(fakeConn());
    const t = await REQ_DB_TBEGIN.request({ dbid: "main", throwable: true });
    await REQ_DB.request({ query: "UPDATE a SET b = 1", transactionID: t.data.transactionId, throwable: true });
    assert.equal((await REQ_DB_TCOMMIT.request({ dbid: "main", trxid: t.data.transactionId, throwable: true })).error ?? null, null);
});

test("the timer doesn't roll back a transaction being committed, and no other transaction is lost", async () => {
    const slow = fakeConn({ commitMs: 50 }), other = fakeConn();
    const a = adapter(slow);
    const id = await begin(a);
    a.pool = pool(other) as any;
    const otherId = await begin(a);

    const committing = a.tCommit(id);
    await a.rollbackExpired(Date.now() + 5000);   // both too old: the one being committed is left alone
    assert.equal((await committing).error ?? null, null);
    assert.equal(slow.released, 1, "released once");
    assert.equal(slow.rolledBack, 0);
    assert.equal(other.rolledBack, 1, "the other expired one is rolled back");
    assert.equal(a.transactions.find(t => t.id === otherId), undefined);
    assert.equal(a.transactions.length, 0);
});

test("a commit while the timer rolls the transaction back: refused, the connection released once", async () => {
    const conn = fakeConn({ rollbackMs: 50 });
    const a = adapter(conn);
    const keep = fakeConn();
    const id = await begin(a);
    a.pool = pool(keep) as any;
    const keepId = await begin(a);
    a.transactions.find(t => t.id === keepId)!.timestamp = Date.now() + 60_000;   // not expired

    const timer = a.rollbackExpired(Date.now() + 5000);
    const commit = await a.tCommit(id);
    assert.equal(commit.error?.code, "NO_TRX", "the caller learns it was not committed");
    await timer;
    assert.equal(conn.released, 1);
    assert.equal(conn.rolledBack, 1);
    assert.deepEqual(a.transactions.map(t => t.id), [keepId], "the other transaction is still there");
    assert.equal((await a.tCommit(keepId)).error ?? null, null);
    assert.equal(keep.released, 1);
});

test("bulk, queued: the connection goes back to the pool when a throwable item throws", async () => {
    const conn = fakeConn();
    conn.query = async (sql: string) => { if (sql.startsWith("BAD")) throw Object.assign(new Error("syntax"), { code: "ER_PARSE_ERROR", errno: 1064, sql }); return [[{ sql }]]; };
    const a = adapter(conn);
    await assert.rejects(a.bulk({ queued: true, bulk: [{ query: "UPDATE a SET b = 1", fields: {} }, { query: "BAD", fields: {}, throwable: true }] }), (e: any) => e.code === 11);
    assert.equal(conn.released, 1);
    const r = await a.bulk({ queued: true, bulk: [{ query: "BAD", fields: {} }, { query: "UPDATE a SET b = 1", fields: {} }] });
    assert.deepEqual(r.map(i => i.error?.code ?? null), ["ER_PARSE_ERROR", null]);
    assert.equal(conn.released, 2);
});

test("a deadlock ends the transaction: what follows gets NO_TRX instead of running on its own", async () => {
    const conn = fakeConn(), ran: string[] = [];
    let status = 0;
    (conn as any).connection = { get serverStatus() { return status; } };
    conn.query = async (sql: string) => {
        ran.push(sql);
        if (sql.startsWith("DEADLOCK")) throw Object.assign(new Error("Deadlock found"), { code: "ER_LOCK_DEADLOCK", errno: 1213, sql });
        if (sql.startsWith("WAIT")) throw Object.assign(new Error("Lock wait timeout exceeded"), { code: "ER_LOCK_WAIT_TIMEOUT", errno: 1205, sql });
        return [[{ sql }]];
    };
    const a = adapter(conn);
    let id = await begin(a);
    assert.equal((await a.query({ query: "DEADLOCK", transactionID: id })).error?.code, "ER_LOCK_DEADLOCK");
    assert.equal(a.transactions.length, 0);
    assert.equal(conn.released, 1);
    assert.equal((await a.query({ query: "UPDATE a SET b = 1", transactionID: id })).error?.code, "NO_TRX");
    assert.ok(!ran.includes("UPDATE a SET b = 1"));
    assert.equal((await a.tCommit(id)).error?.code, "NO_TRX", "the commit can't look like a success");

    // A lock wait timeout ends only the statement, unless the server is set up to roll back (it says so itself).
    status = 3;   // autocommit, in a transaction
    id = await begin(a);
    assert.equal((await a.query({ query: "WAIT", transactionID: id })).error?.code, "ER_LOCK_WAIT_TIMEOUT");
    assert.equal(a.transactions.length, 1);
    status = 2;
    assert.equal((await a.query({ query: "WAIT", transactionID: id })).error?.code, "ER_LOCK_WAIT_TIMEOUT");
    assert.equal(a.transactions.length, 0);
    assert.equal((await a.tCommit(id)).error?.code, "NO_TRX");
});

// A connection that keeps what it was sent, in order. A query is answered when `answer` is done, or fails with it.
function wire(answer: (sql: string) => unknown = () => null) {
    const conn = fakeConn(), sent: string[] = [];
    conn.query = async (sql: string) => { sent.push(sql); await answer(sql); return [[{ sql, count: 1 }]] as any; };
    conn.commit = async () => { sent.push("COMMIT"); };
    conn.rollback = async function (this: any) { sent.push("ROLLBACK"); this.rolledBack++; };
    return Object.assign(conn, { sent });
}
const soon = (ms = 20) => new Promise(r => setTimeout(r, ms));
const duplicate = (sql: string) => Object.assign(new Error("Duplicate entry '1' for key 'PRIMARY'"), { code: "ER_DUP_ENTRY", errno: 1062, sql });
const codeOf = (r: { error?: { code: string } | null }) => r.error?.code ?? "ok";

test("COMMIT and ROLLBACK are sent after the queries called before them, awaited or not", async () => {
    for (const end of ["tCommit", "tRollback"] as const) {
        const conn = wire(() => soon());
        const a = adapter(conn), id = await begin(a);
        conn.sent.length = 0;
        const insert = a.query({ query: "INSERT INTO t VALUES (1)", transactionID: id });
        const list = a.query({ query: "SELECT id FROM t", transactionID: id, calculateCount: true });     // two statements
        const ending = a[end](id);
        const late = a.query({ query: "INSERT INTO t VALUES (2)", transactionID: id });
        assert.deepEqual((await Promise.all([insert, list, ending, late])).map(codeOf), ["ok", "ok", "ok", "NO_TRX"]);
        assert.deepEqual(conn.sent.map(s => s.split(" ").slice(0, 2).join(" ")), ["INSERT INTO", "SELECT id", "SELECT COUNT(1)", end === "tCommit" ? "COMMIT" : "ROLLBACK"]);
        assert.equal(conn.released, 1);
        assert.equal(a.transactions.length, 0);
    }
});

test("a query that fails while the commit waits for it: what it says about the transaction still holds", async () => {
    for (const how of [{ throwable: true }, { rollbackOnFail: true }, {}]) {
        const conn = wire(async sql => { await soon(); if (sql.startsWith("INSERT")) throw duplicate(sql); });
        const a = adapter(conn), id = await begin(a);
        const [failed, other, commit] = await Promise.allSettled([
            a.query({ query: "INSERT INTO t VALUES (1)", transactionID: id, ...how }),
            a.query({ query: "UPDATE t SET a = 1", transactionID: id }),
            a.tCommit(id),
        ]);
        const ends = Object.keys(how).length > 0;
        assert.equal(failed.status === "rejected" ? failed.reason.stack.code : codeOf(failed.value), "ER_DUP_ENTRY");
        assert.equal(failed.status, how.throwable ? "rejected" : "fulfilled");
        assert.equal(codeOf((other as PromiseFulfilledResult<any>).value), ends ? "NO_TRX" : "ok");
        assert.equal(conn.sent.includes("UPDATE t SET a = 1"), !ends);
        const committed = (commit as PromiseFulfilledResult<any>).value;
        assert.equal(codeOf(committed), ends ? "NO_TRX" : "ok", JSON.stringify(how));
        if (ends) assert.match(committed.error.message, /rolled back, not committed.*ER_DUP_ENTRY/);
        assert.deepEqual(conn.sent.slice(-1), [ends ? "ROLLBACK" : "COMMIT"]);
        assert.equal(conn.sent.filter(s => s === "ROLLBACK" || s === "COMMIT").length, 1);
        assert.equal(conn.released, 1);
    }
});

test("a deadlock while the commit waits: the commit of nothing isn't a success", async () => {
    const conn = wire(async sql => { await soon(); if (sql.startsWith("UPDATE")) throw Object.assign(new Error("Deadlock found"), { code: "ER_LOCK_DEADLOCK", errno: 1213, sql }); });
    const a = adapter(conn), id = await begin(a);
    const [update, commit] = await Promise.all([a.query({ query: "UPDATE t SET a = 1", transactionID: id }), a.tCommit(id)]);
    assert.deepEqual([codeOf(update), codeOf(commit)], ["ER_LOCK_DEADLOCK", "NO_TRX"]);
    assert.ok(!conn.sent.includes("COMMIT"));
    assert.equal(conn.released, 1);
});

test("several queries at once, one of them failing: those behind it aren't sent, one rollback, every caller is answered", async () => {
    const conn = wire(async sql => { await soon(10); if (sql.startsWith("INSERT")) throw duplicate(sql); });
    const a = adapter(conn), id = await begin(a);
    conn.sent.length = 0;
    const all = await Promise.allSettled(["UPDATE a", "INSERT b", "INSERT c", "UPDATE d"].map(query => a.query({ query, transactionID: id, throwable: true })));
    assert.deepEqual(all.map(r => r.status === "rejected" ? r.reason.stack.code : codeOf(r.value)), ["ok", "ER_DUP_ENTRY", "NO_TRX", "NO_TRX"]);
    assert.match((all[3] as PromiseRejectedResult).reason.stack.message, /rolled back before this query was sent.*ER_DUP_ENTRY/);
    assert.deepEqual(conn.sent, ["UPDATE a", "INSERT b", "ROLLBACK"]);
    assert.deepEqual([conn.rolledBack, conn.released, a.transactions.length], [1, 1, 0]);
    assert.equal(codeOf(await a.tCommit(id)), "NO_TRX");
});

// The server ends the transaction by itself: whatever reached it after that would be written at once, for good.
test("a deadlock: the queries called with it, without an await in between, are never sent", async () => {
    for (const end of [null, "tCommit", "tRollback"] as const) for (const how of [{}, { throwable: true }, { rollbackOnFail: true }]) {
        const conn = wire(async sql => { await soon(5); if (sql.startsWith("UPDATE")) throw Object.assign(new Error("Deadlock found"), { code: "ER_LOCK_DEADLOCK", errno: 1213, sql }); });
        const a = adapter(conn), id = await begin(a);
        conn.sent.length = 0;
        const queries = ["SELECT 0 LIMIT 1", "UPDATE t SET a = 1", "INSERT INTO t VALUES (1)", "INSERT INTO t VALUES (2)"].map(query => a.query({ query, transactionID: id, ...how }));
        const ending = end ? a[end](id) : null;
        const codes = (await Promise.allSettled(queries)).map(r => r.status === "rejected" ? r.reason.stack.code : codeOf(r.value));
        assert.deepEqual(codes, ["ok", "ER_LOCK_DEADLOCK", "NO_TRX", "NO_TRX"], `${end} ${JSON.stringify(how)}`);
        if (ending) assert.equal(codeOf(await ending), end === "tCommit" ? "NO_TRX" : "ok");
        assert.deepEqual(conn.sent, ["SELECT 0 LIMIT 1", "UPDATE t SET a = 1", "ROLLBACK"]);
        assert.deepEqual([conn.released, a.transactions.length], [1, 0]);
    }
});

test("a query given up on after maxQueryTimeout: the next one waits for what the server made of it", async () => {
    const limit = MysqlAdapter.ROLLBACK_MS;
    MysqlAdapter.ROLLBACK_MS = 80;
    try {
        // The server's own answer, after our timeout (20 ms): none at all, a deadlock, or "interrupted" by our KILL.
        for (const [late, next, sent] of [
            [null, "NO_TRX", []],
            [{ code: "ER_LOCK_DEADLOCK", errno: 1213 }, "NO_TRX", ["ROLLBACK"]],
            [{ code: "ER_QUERY_INTERRUPTED", errno: 1317 }, "ok", ["DO 0", "INSERT INTO t VALUES (1)", "COMMIT"]],
        ] as const) {
            const conn = wire(sql => sql.startsWith("UPDATE") ? new Promise((_, fail) => { if (late) setTimeout(() => fail(Object.assign(new Error("late"), late, { sql })), 50); }) : null);
            if (!late) conn.rollback = async () => { throw new Error("Can't add new command when connection is in closed state"); };
            const a = adapter(conn), id = await begin(a);
            a.options.maxQueryTimeout = 20;
            conn.sent.length = 0;
            const all = await Promise.all([a.query({ query: "UPDATE t SET a = 1", transactionID: id }), a.query({ query: "INSERT INTO t VALUES (1)", transactionID: id }), a.tCommit(id)]);
            assert.deepEqual(all.map(codeOf), ["TIME_OUT", next, next], late?.code ?? "no answer");
            assert.deepEqual(conn.sent, ["UPDATE t SET a = 1", ...sent]);
            assert.deepEqual([conn.destroyed, conn.released, a.transactions.length], late ? [false, 1, 0] : [true, 0, 0]);
        }
    } finally { MysqlAdapter.ROLLBACK_MS = limit; }
});

test("maxQueryTimeout counts from when a query is sent, not while it waits for those before it", async () => {
    const conn = wire(() => soon(30)), a = adapter(conn), id = await begin(a);
    a.options.maxQueryTimeout = 1000;
    const real = a.withTimeout, armed: number[] = [];
    a.withTimeout = function (this: MysqlAdapter, ...args: any[]) { armed.push(conn.sent.length); return (real as any).apply(this, args); } as any;
    conn.sent.length = 0;
    await Promise.all(["UPDATE a", "UPDATE b", "UPDATE c"].map(query => a.query({ query, transactionID: id })));
    assert.deepEqual(armed, [1, 2, 3], "one at a time, each when it is sent");
    a.withTimeout = real;
    await a.tRollback(id);
});

test("a query that can't even be written ends its transaction with `throwable`, like one the database refused", async () => {
    const conn = wire(), a = adapter(conn);
    let id = await begin(a);
    const bad = { query: "UPDATE t SET at = @at", fields: { at: new Date("no date") }, transactionID: id };
    const [failed, commit] = await Promise.allSettled([a.query({ ...bad, throwable: true }), a.tCommit(id)]);      // no await in between
    assert.equal(failed.status, "rejected");
    assert.equal(codeOf((commit as PromiseFulfilledResult<any>).value), "NO_TRX");
    assert.deepEqual([conn.sent.at(-1), conn.released], ["ROLLBACK", 1]);
    // Without it the transaction is the caller's to end, as after any failed query.
    id = await begin(a);
    await assert.rejects(a.query({ ...bad, transactionID: id }), /invalid Date/);
    assert.equal(codeOf(await a.tCommit(id)), "ok");
});

test("a query the database never answers: after the timeout it, the commit behind it and the connection are given up", async () => {
    const limit = MysqlAdapter.ROLLBACK_MS;
    MysqlAdapter.ROLLBACK_MS = 50;
    try {
        const conn = wire(sql => sql.startsWith("UPDATE") ? new Promise(() => { }) : null);
        const a = adapter(conn), id = await begin(a);
        const update = a.query({ query: "UPDATE t SET a = 1", transactionID: id }), commit = a.tCommit(id);
        await a.rollbackExpired(Date.now() + 5000);
        assert.deepEqual((await Promise.all([update, commit])).map(codeOf), ["NO_TRX", "NO_TRX"]);
        assert.ok(!conn.sent.includes("COMMIT"));
        assert.deepEqual([conn.destroyed, conn.released, a.transactions.length], [true, 0, 0]);
    } finally { MysqlAdapter.ROLLBACK_MS = limit; }
});

test("stopping the service carries out a commit already called, and rolls back what is only open", async () => {
    const conn = wire(() => soon()), idle = wire();
    const a = adapter(conn), id = await begin(a);
    a.pool = pool(idle) as any;
    await begin(a);
    const work = [a.query({ query: "UPDATE t SET a = 1", transactionID: id }), a.tCommit(id)];
    await a.finish();
    assert.deepEqual((await Promise.all(work)).map(codeOf), ["ok", "ok"]);
    assert.deepEqual([conn.sent.at(-1), idle.sent.at(-1)], ["COMMIT", "ROLLBACK"]);
});

test("LIMIT 100 goes before FOR UPDATE / FOR SHARE / LOCK IN SHARE MODE and a final ;", () => {
    const q = (query: string) => new MysqlAdapter({} as any).prepareQuery({ query });
    assert.equal(q("SELECT * FROM t WHERE id = 1 FOR UPDATE"), "SELECT * FROM t WHERE id = 1 LIMIT 100 FOR UPDATE");
    assert.equal(q("SELECT * FROM t WHERE id = 1\n  for update skip locked"), "SELECT * FROM t WHERE id = 1 LIMIT 100\n  for update skip locked");
    assert.equal(q("SELECT * FROM t FOR SHARE OF t NOWAIT"), "SELECT * FROM t LIMIT 100 FOR SHARE OF t NOWAIT");
    assert.equal(q("SELECT * FROM t LOCK IN SHARE MODE"), "SELECT * FROM t LIMIT 100 LOCK IN SHARE MODE");
    assert.equal(q("SELECT * FROM t;"), "SELECT * FROM t LIMIT 100;");
    assert.equal(q("SELECT * FROM t"), "SELECT * FROM t LIMIT 100");
    // Unchanged: a query with LIMIT, @NOLIMIT, or "limit" anywhere keeps its own.
    assert.equal(q("SELECT * FROM t LIMIT 1 FOR UPDATE"), "SELECT * FROM t LIMIT 1 FOR UPDATE");
    assert.equal(q("SELECT * FROM t FOR UPDATE @NOLIMIT"), "SELECT * FROM t FOR UPDATE ");
    assert.equal(q("SELECT credit_limit FROM t FOR UPDATE"), "SELECT credit_limit FROM t FOR UPDATE");
    assert.equal(q("UPDATE t SET a = 1"), "UPDATE t SET a = 1");
});
