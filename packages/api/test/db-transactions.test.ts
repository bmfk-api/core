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
