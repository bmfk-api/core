import { test } from "node:test";
import assert from "node:assert/strict";
import path from "path";
import { MysqlAdapter } from "../src/apiServer/db/MysqlAdapter";

// What only a real server can show: how it reads our SQL. CI starts one (.github/scripts/mysql-tls.sh); it accepts
// only TLS, as in mysql-tls.test.ts. The process is deliberately off UTC, or a wrong time zone would not show.
process.env.TZ = "Asia/Tokyo";
const real = process.env.BMFK_TEST_MYSQL_TLS;
const skip = real ? false : "BMFK_TEST_MYSQL_TLS is not set (CI starts a MySQL with TLS for this test)";

async function connect(o: Record<string, unknown> = {}): Promise<MysqlAdapter> {
    const a = new MysqlAdapter({
        host: "localhost", port: Number(process.env.BMFK_TEST_MYSQL_PORT ?? 3306), user: "root",
        password: process.env.BMFK_TEST_MYSQL_PASSWORD ?? "", database: "bmfk_test", connectionLimit: 4,
        ssl: { ca: path.join(real!, "ca.pem") }, ...o,
    } as any);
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
