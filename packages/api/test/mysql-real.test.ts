import { test } from "node:test";
import assert from "node:assert/strict";
import path from "path";
import { MysqlAdapter } from "../src/apiServer/db/MysqlAdapter";
import { DBService, REQ_DB } from "../src/apiServer/DBService";
import { IMicroserviceJob, IMicroserviceJobStore } from "../src/apiServer/external/MicroserviceHost";

// What only a real server can show: how it reads our SQL. CI starts one (.github/scripts/mysql-tls.sh); it accepts
// only TLS, as in mysql-tls.test.ts. The process is deliberately off UTC, or a wrong time zone would not show.
process.env.TZ = "Asia/Tokyo";
const real = process.env.BMFK_TEST_MYSQL_TLS;
const skip = real ? false : "BMFK_TEST_MYSQL_TLS is not set (CI starts a MySQL with TLS for this test)";

const options = () => ({
    host: "localhost", port: Number(process.env.BMFK_TEST_MYSQL_PORT ?? 3306), user: "root",
    password: process.env.BMFK_TEST_MYSQL_PASSWORD ?? "", database: "bmfk_test", connectionLimit: 4,
    ssl: { ca: path.join(real!, "ca.pem") },
});
async function connect(o: Record<string, unknown> = {}): Promise<MysqlAdapter> {
    const a = new MysqlAdapter({ ...options(), ...o } as any);
    assert.equal(await a.recreatePool(), true);
    return a;
}
const run = async (a: MysqlAdapter, query: string, fields?: any, more: any = {}) => {
    const r = await a.query({ query, fields, ...more });
    assert.equal(r.error ?? null, null, `${r.error?.message} — ${query}`);
    return r;
};
const nasty = ["\\' OR 1=1 -- ", "a\\", "it's", "%_\\%", "\u0000\n\r\u001a\"", "limit for update order by 1;", "привет 😀"];

test("real MySQL: values stay values, also when the server runs with NO_BACKSLASH_ESCAPES", { skip }, async () => {
    const admin = await connect();
    const [{ m }] = (await run(admin, "SELECT @@GLOBAL.sql_mode AS m")).data;
    try {
        await run(admin, "CREATE TABLE IF NOT EXISTS t_values (id INT PRIMARY KEY, v VARCHAR(200) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin, password VARCHAR(50))");
        await run(admin, "SET GLOBAL sql_mode = 'NO_BACKSLASH_ESCAPES,STRICT_TRANS_TABLES'");
        const a = await connect();
        try {
            assert.equal((await run(a, "SELECT @@SESSION.sql_mode AS m")).data[0].m.includes("NO_BACKSLASH_ESCAPES"), false);
            await run(a, "DELETE FROM t_values");
            for (const [id, v] of nasty.entries()) await run(a, "INSERT INTO t_values @insert", { id, v, password: "secret" });
            for (const [id, v] of nasty.entries()) {
                const r = await run(a, "SELECT id, v FROM t_values WHERE v = @v ORDER BY id", { v }, { calculateCount: true });
                assert.deepEqual(r.data.map((i: any) => ({ ...i })), [{ id, v }]);
                assert.equal(r.total, 1);
                assert.equal((await run(a, `SELECT id FROM t_values WHERE v = ${a.escape(v)} FOR UPDATE`)).data.length, 1);
            }
            // An object from a request is not `password` = 1, which MySQL finds true for every row.
            assert.equal((await run(a, `SELECT id FROM t_values WHERE password = ${a.escape({ password: 1 })}`)).data.length, 0);
            assert.equal((await run(a, `SELECT id FROM t_values WHERE id IN (${a.escape([1, 2, "3"])})`)).data.length, 3);
        } finally { await a.finish(); }
    } finally {
        await run(admin, "SET GLOBAL sql_mode = @m", { m });
        await admin.finish();
    }
});

test("real MySQL: a value between quotes of the query, or in a comment, finds no other rows", { skip }, async () => {
    const a = await connect();
    try {
        await run(a, "CREATE TABLE IF NOT EXISTS t_places (id INT, n VARCHAR(50))");
        await run(a, "DELETE FROM t_places");
        await run(a, "INSERT INTO t_places VALUES (1, 'ann'), (2, 'bob')");
        const ids = async (query: string, fields: any) => (await run(a, query, fields)).data.map((r: any) => r.id);
        assert.deepEqual(await ids("SELECT id FROM t_places WHERE id = '@id'", { id: 1 }), [1]);
        assert.deepEqual(await ids("SELECT id FROM t_places WHERE id = @id /* AND n = @n */", { id: 1, n: "bob" }), [1]);
        assert.deepEqual(await ids("SELECT id FROM t_places WHERE n LIKE CONCAT('%', @n, '%')", { n: "nn" }), [1]);
        assert.deepEqual(await ids("SELECT id FROM t_places WHERE id = @id -- AND n = @n", { id: 1, n: "\n OR 1=1" }), [1]);
        assert.deepEqual(await ids(`SELECT id FROM t_places WHERE n = "@n"`, { n: `" OR 1=1 -- ` }), []);
        // Each of these returned every row.
        for (const [query, fields] of [
            ["SELECT id FROM t_places WHERE id = '@id'", { id: " OR 1=1 -- " }],
            ["SELECT id FROM t_places WHERE n LIKE '%@n%'", { n: " OR 1=1 -- " }],
            ["SELECT id FROM t_places WHERE id = @id /* AND n = @n */", { id: 1, n: "*/ OR 1=1 /*" }],
        ] as const) await assert.rejects(a.query({ query, fields }), /^Error: REQ_DB: "@/);
        await run(a, "DROP TABLE t_places");
    } finally { await a.finish(); }
});

test("real MySQL: one statement per query, unless multipleStatements", { skip }, async () => {
    const a = await connect(), b = await connect({ multipleStatements: true });
    try {
        assert.equal((await a.query({ query: "SELECT 1; SELECT 2 @NOLIMIT" })).error?.code, "ER_PARSE_ERROR");
        assert.equal((await run(b, "SELECT 1 AS n; SELECT 2 AS n @NOLIMIT")).data[1][0].n, 2);
    } finally { await a.finish(); await b.finish(); }
});

test("real MySQL: with `timezone` a date comes back as it was written, and NOW() is the same clock", { skip }, async () => {
    for (const timezone of ["Z", "+05:30"]) {
        const a = await connect({ timezone });
        try {
            const table = `t_dates_${timezone === "Z" ? "z" : "in"}`;
            await run(a, `CREATE TABLE IF NOT EXISTS ${table} (id INT, d DATETIME, ts TIMESTAMP NULL, made TIMESTAMP DEFAULT CURRENT_TIMESTAMP)`);
            await run(a, `DELETE FROM ${table}`);
            const d = new Date("2026-07-01T22:15:30.750Z");
            await run(a, `INSERT INTO ${table} (id, d, ts) VALUES (1, @d, @d)`, { d });
            const [row] = (await run(a, `SELECT d, ts, made, NOW() AS now, UNIX_TIMESTAMP(ts) AS epoch FROM ${table} WHERE d = @d`, { d })).data;
            assert.equal(row.d.toISOString(), "2026-07-01T22:15:30.000Z");
            assert.equal(row.ts.toISOString(), "2026-07-01T22:15:30.000Z");
            assert.equal(Number(row.epoch), Date.parse("2026-07-01T22:15:30Z") / 1000, "the server stores the same moment");
            for (const k of ["made", "now"]) assert.ok(Math.abs(row[k].getTime() - Date.now()) < 60_000, `${k}: ${row[k].toISOString()}`);
            await run(a, `DROP TABLE ${table}`);
        } finally { await a.finish(); }
    }
});

test("real MySQL: after a deadlock nothing of the transaction runs on its own", { skip }, async () => {
    const a = await connect();
    try {
        await run(a, "CREATE TABLE IF NOT EXISTS t_accounts (id INT PRIMARY KEY, amount INT NOT NULL)");
        await run(a, "DELETE FROM t_accounts");
        await run(a, "INSERT INTO t_accounts VALUES (1, 100), (2, 100), (3, 100)");
        const begin = async () => (await a.tBegin()).data.transactionId as number;
        const [one, two] = [await begin(), await begin()];
        const add = (id: number, transactionID: number) => a.query({ query: "UPDATE t_accounts SET amount = amount + 1 WHERE id = @id", fields: { id }, transactionID });
        await add(1, one); await add(2, two);
        const results = await Promise.all([add(2, one), add(1, two)]);
        const lost = results[0].error ? one : two, kept = lost === one ? two : one;
        assert.deepEqual(results.map(r => r.error?.code ?? "ok").sort(), ["ER_LOCK_DEADLOCK", "ok"]);

        assert.equal((await add(3, lost)).error?.code, "NO_TRX", "it would have been committed on its own");
        assert.equal((await a.tCommit(lost)).error?.code, "NO_TRX");
        assert.equal((await a.tCommit(kept)).error ?? null, null);
        assert.deepEqual((await run(a, "SELECT amount FROM t_accounts ORDER BY id")).data.map((r: any) => r.amount), [101, 101, 100]);

        // A lock wait timeout ends only its statement (the server's default): the transaction goes on.
        const holder = await begin(), waiter = await begin();
        await add(1, holder);
        await run(a, "SET SESSION innodb_lock_wait_timeout = 1", undefined, { transactionID: waiter });
        await add(3, waiter);
        assert.equal((await add(1, waiter)).error?.code, "ER_LOCK_WAIT_TIMEOUT");
        const open = (await run(a, "SELECT @@innodb_rollback_on_timeout AS r")).data[0].r === 0;
        assert.equal((await add(3, waiter)).error?.code ?? "ok", open ? "ok" : "NO_TRX");
        assert.equal((await a.tCommit(waiter)).error?.code ?? "ok", open ? "ok" : "NO_TRX");
        await a.tRollback(holder);
        assert.equal((await run(a, "SELECT amount FROM t_accounts WHERE id = 3")).data[0].amount, open ? 102 : 100);
    } finally { await a.finish(); }
});

test("real MySQL: a query called without await belongs to its transaction, whatever ends it", { skip }, async () => {
    const a = await connect();
    try {
        await run(a, "CREATE TABLE IF NOT EXISTS t_entries (id INT PRIMARY KEY, note VARCHAR(50))");
        await run(a, "DELETE FROM t_entries");
        const begin = async () => (await a.tBegin()).data.transactionId as number;
        const add = (id: number, transactionID: number, more: object = {}) => a.query({ query: "INSERT INTO t_entries @insert", fields: { id, note: "entry" }, transactionID, ...more });
        const rows = async () => (await run(a, "SELECT id FROM t_entries ORDER BY id")).data.map((r: any) => r.id);
        const codes = async (...p: Promise<any>[]) => (await Promise.allSettled(p)).map(r => r.status === "rejected" ? "threw " + r.reason.stack?.code : r.value.error?.code ?? "ok");

        let trx = await begin();
        assert.deepEqual(await codes(add(1, trx), add(2, trx), a.tRollback(trx)), ["ok", "ok", "ok"]);
        assert.deepEqual(await rows(), [], "rolled back: nothing of it stays");
        trx = await begin();
        assert.deepEqual(await codes(add(1, trx), add(2, trx), a.tCommit(trx)), ["ok", "ok", "ok"]);
        assert.deepEqual(await rows(), [1, 2]);
        // The second of three fails: with `throwable` none of them is written, although the commit was called already.
        trx = await begin();
        assert.deepEqual(await codes(add(3, trx), add(1, trx, { throwable: true }), add(4, trx), a.tCommit(trx)), ["ok", "threw ER_DUP_ENTRY", "NO_TRX", "NO_TRX"]);
        assert.deepEqual(await rows(), [1, 2]);
    } finally { await a.finish(); }
});

test("real MySQL: a deadlock takes the queries called with it along, none is written on its own", { skip }, async () => {
    const a = await connect();
    try {
        await run(a, "CREATE TABLE IF NOT EXISTS t_queue (id INT PRIMARY KEY, amount INT NOT NULL)");
        await run(a, "CREATE TABLE IF NOT EXISTS t_queue_log (trx INT NOT NULL)");
        await run(a, "DELETE FROM t_queue");
        await run(a, "INSERT INTO t_queue VALUES (1, 0), (2, 0)");
        for (const end of ["tCommit", "tRollback"] as const) for (const how of [{}, { throwable: true }, { rollbackOnFail: true }]) {
            const what = `${end} ${JSON.stringify(how)}`;
            await run(a, "DELETE FROM t_queue_log");
            const trx = [(await a.tBegin()).data.transactionId as number, (await a.tBegin()).data.transactionId as number];
            const add = (id: number, transactionID: number) => a.query({ query: "UPDATE t_queue SET amount = amount + 1 WHERE id = @id", fields: { id }, transactionID, ...how });
            const log = (transactionID: number) => a.query({ query: "INSERT INTO t_queue_log VALUES (@id)", fields: { id: transactionID }, transactionID, ...how });
            await add(1, trx[0]); await add(2, trx[1]);
            // Each now waits for the other's row, with two more queries and the end behind it.
            const sides = await Promise.all(trx.map((id, i) => Promise.allSettled([add(2 - i, id), log(id), log(id), a[end](id)])));
            const codes = sides.map(s => s.map(r => r.status === "rejected" ? r.reason.stack?.code : r.value.error?.code ?? "ok"));
            const lost = codes.findIndex(c => c[0] === "ER_LOCK_DEADLOCK"), kept = 1 - lost;
            assert.deepEqual(codes[lost], ["ER_LOCK_DEADLOCK", "NO_TRX", "NO_TRX", end === "tCommit" ? "NO_TRX" : "ok"], what);
            assert.deepEqual(codes[kept], ["ok", "ok", "ok", "ok"], what);
            assert.deepEqual((await run(a, "SELECT trx FROM t_queue_log")).data.map((r: any) => r.trx), end === "tCommit" ? [trx[kept], trx[kept]] : [], what);
        }
    } finally { await a.finish(); }
});

test("real MySQL: after maxQueryTimeout the transaction goes on, once the server has let go of the query", { skip }, async () => {
    const a = await connect({ maxQueryTimeout: 300 });
    try {
        await run(a, "CREATE TABLE IF NOT EXISTS t_entries (id INT PRIMARY KEY, note VARCHAR(50))");
        await run(a, "DELETE FROM t_entries");
        const trx = (await a.tBegin()).data.transactionId as number, add = (id: number) => a.query({ query: "INSERT INTO t_entries @insert", fields: { id, note: "x" }, transactionID: trx });
        const started = Date.now();
        const all = await Promise.all([add(1), a.query({ query: "SELECT id, SLEEP(20) FROM t_entries @NOLIMIT", transactionID: trx }), add(2), a.tCommit(trx)]);
        assert.deepEqual(all.map(r => r.error?.code ?? "ok"), ["ok", "TIME_OUT", "ok", "ok"]);
        assert.ok(Date.now() - started < 10_000, "the KILL ended it, not the 20 s");
        assert.deepEqual((await run(a, "SELECT id FROM t_entries ORDER BY id")).data.map((r: any) => r.id), [1, 2]);
    } finally { await a.finish(); }
});

// The example in the docs (microservices.mdx, "One store for several processes"), word for word.
class DbJobStore implements IMicroserviceJobStore {
  // Processes writing one row at once may meet in a deadlock. MySQL has written nothing then: the same query again.
  private async sql(query: string, fields: Record<string, any>) {
    for (let left = 20; ; left--) {
      const r = await REQ_DB.request({ query, fields });
      if (!r.error || r.error.isDuplicateError) return r;
      if (r.error.code !== "ER_LOCK_DEADLOCK" || !left) throw new Error(`ms_jobs: ${r.error.code}`);
    }
  }
  async claim(k: string, job: IMicroserviceJob): Promise<IMicroserviceJob | null> {
    const fields = { k, job: JSON.stringify(job), expires: job.expires };
    // Ours if it is new: the primary key lets in one process only.
    if (!(await this.sql("INSERT INTO ms_jobs @insert", fields)).error) return null;
    // Or if the one there has expired: only one process still finds it so.
    const taken = await this.sql("UPDATE ms_jobs SET job = @job, expires = @expires WHERE k = @k AND expires < @now", { ...fields, now: Date.now() });
    if (taken.data.affectedRows) return null;
    // Somebody else's. If it is gone again, one more try.
    return await this.get(k) ?? this.claim(k, job);
  }
  async get(k: string): Promise<IMicroserviceJob | null> {
    return (await this.sql("SELECT job FROM ms_jobs WHERE k = @k", { k })).data[0]?.job ?? null;
  }
  async set(k: string, job: IMicroserviceJob) {
    await this.sql("INSERT INTO ms_jobs @insert ON DUPLICATE KEY UPDATE @onupdate", { k, job: JSON.stringify(job), expires: job.expires });
  }
  async purge(now: number) {
    await this.sql("DELETE FROM ms_jobs WHERE expires < @now", { now });
  }
}

test("real MySQL: the job store of the docs lets one of many through, for a new operation and for an expired one", { skip }, async () => {
    const db = new DBService({ id: "main", type: "mysql", connection: { ...options(), connectionLimit: 10 } as any });
    await db.init();
    try {
        const sql = (query: string) => REQ_DB.request({ query, throwable: true });
        await sql("DROP TABLE IF EXISTS ms_jobs");
        await sql(`CREATE TABLE ms_jobs (
          k VARCHAR(255) COLLATE utf8mb4_bin PRIMARY KEY, job JSON NOT NULL, expires BIGINT NOT NULL, KEY (expires)
        )`);
        const stores = Array.from({ length: 5 }, () => new DbJobStore());
        const job = (more: Partial<IMicroserviceJob> = {}): IMicroserviceJob => ({ status: "processing", hash: "h", expires: Date.now() + 60_000, ...more });
        for (let i = 0; i < 20; i++) {
            const k = `shop|payment-${i}`;
            if (i % 2) await stores[0].set(k, job({ status: "completed", result: "old", expires: Date.now() - 1000 }));
            const got = await Promise.all([...stores, ...stores].map(s => s.claim(k, job())));
            assert.equal(got.filter(g => g === null).length, 1, k);
            assert.ok(got.every(g => g === null || g.status === "processing"), k);
        }
        // Several operations at once, new and expired, while old ones are removed: here the processes' queries meet in deadlocks.
        for (let round = 0; round < 25; round++) {
            const keys = [0, 1, 2, 3].map(n => `shop|refund-${round}-${n}`);
            for (const k of keys.slice(2)) await stores[0].set(k, job({ status: "completed", result: "old", expires: Date.now() - 1000 }));
            const [, ...got] = await Promise.all([stores[0].purge(Date.now()), ...keys.map(k => Promise.all([...stores, ...stores].map(s => s.claim(k, job()))))]);
            assert.deepEqual(got.map(g => g.filter(j => j === null).length), [1, 1, 1, 1], `round ${round}`);
        }
        // They meet by chance. Here every query of the store is refused with a deadlock the first time.
        const adapter = db.adapter as MysqlAdapter, query = adapter.query;
        let asked = 0;
        adapter.query = async function (this: MysqlAdapter, request: any, conn?: any) {
            if (asked++ % 2) return query.call(this, request, conn);
            const error = { code: "ER_LOCK_DEADLOCK", errno: 1213, fatal: false, sql: request.query, name: "Error", message: "Deadlock found", isDuplicateError: false };
            if (request.throwable) throw { code: 11, message: "Database error", stack: error };
            return { data: null, error, execution: { started_at: 0, finished_at: 0 } };
        };
        try {
            await stores[0].set("shop|void-1", job({ status: "completed", result: "old", expires: Date.now() - 1000 }));
            assert.deepEqual([await stores[0].claim("shop|void-1", job()), await stores[1].claim("shop|void-2", job())], [null, null]);
            assert.equal((await stores[1].claim("shop|void-1", job()))?.status, "processing");
            await stores[0].purge(Date.now());
            assert.equal((await stores[0].get("shop|void-1"))?.status, "processing");
        } finally { adapter.query = query; }
        await stores[0].set("shop|payment-0", job({ status: "completed", result: { id: 7, note: "it's \\ done" } }));
        assert.deepEqual((await stores[1].claim("shop|payment-0", job()))?.result, { id: 7, note: "it's \\ done" });
        assert.equal(await stores[1].claim("shop|PAYMENT-0", job()), null, "another operation: ids differ by case");
        await stores[0].purge(Date.now() + 120_000);
        assert.equal(await stores[0].get("shop|payment-0"), null);
    } finally { await db.finishService(); }
});

test("real MySQL: a transaction stuck on a query ends with the timeout, and so do its callers", { skip }, async () => {
    const a = await connect(), limit = MysqlAdapter.ROLLBACK_MS;
    MysqlAdapter.ROLLBACK_MS = 500;
    try {
        await run(a, "CREATE TABLE IF NOT EXISTS t_entries (id INT PRIMARY KEY, note VARCHAR(50))");
        await run(a, "DELETE FROM t_entries");
        const trx = (await a.tBegin()).data.transactionId as number;
        await run(a, "INSERT INTO t_entries VALUES (1, 'x')", undefined, { transactionID: trx });
        const started = Date.now();
        const stuck = a.query({ query: "SELECT SLEEP(50) @NOLIMIT", transactionID: trx }), commit = a.tCommit(trx);
        await a.rollbackExpired(Date.now() + a.maxTransactionWaitTime + 1000);
        assert.deepEqual([(await stuck).error?.code, (await commit).error?.code], ["NO_TRX", "NO_TRX"]);
        assert.ok(Date.now() - started < 20_000, "not after the 50 s of the query");
        assert.deepEqual((await run(a, "SELECT id FROM t_entries")).data, []);
        // Its locks are gone with it, not after the 50 s: the same row can be written.
        await run(a, "INSERT INTO t_entries VALUES (1, 'y')");
        assert.ok(Date.now() - started < 20_000, "the server still held the row");
    } finally { MysqlAdapter.ROLLBACK_MS = limit; await a.finish(); }
});
