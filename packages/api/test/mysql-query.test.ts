import { test } from "node:test";
import assert from "node:assert/strict";
import { MysqlAdapter } from "../src/apiServer/db/MysqlAdapter";
import { dbField, DBService, REQ_DB } from "../src/apiServer/DBService";

// prepareQuery only builds the SQL text: no connection is opened.
const adapter = () => new MysqlAdapter({} as any);

test("a plain { value, system } object never becomes raw SQL: it is refused, with a pointer to dbField()", () => {
    const fields = JSON.parse(`{"name":"bob","note":{"value":"1); DROP TABLE users; -- ","system":true}}`);
    assert.throws(() => adapter().prepareQuery({ query: "INSERT INTO users @insert", fields }), /"note".*dbField\(/);
    // What old code wrote by hand fails the same way, instead of storing {"value":"NOW()",…} as JSON.
    assert.throws(() => adapter().prepareQuery({ query: "UPDATE t SET @onupdate", fields: { updated: { value: "NOW()", system: true } } }), /dbField/);
    assert.throws(() => adapter().prepareQuery({ query: "UPDATE t SET @onupdate", fields: { id: { value: 7 } } }), /dbField/);
});

test("any other object or array is a value, stored as escaped JSON", () => {
    const fields = JSON.parse(`{"meta":{"value":"x","system":true,"other":"') OR 1=1 --"},"tags":["a","b'"]}`);
    const sql = adapter().prepareQuery({ query: "INSERT INTO t @insert", fields });
    assert.equal(sql, "INSERT INTO t (`meta`,`tags`) VALUES ('{\\\"value\\\":\\\"x\\\",\\\"system\\\":true,\\\"other\\\":\\\"\\') OR 1=1 --\\\"}','[\\\"a\\\",\\\"b\\'\\\"]')");
});

test("dbField() marks a field descriptor: raw SQL and macro options work only through it", () => {
    const sql = adapter().prepareQuery({
        query: "INSERT INTO t @insert ON DUPLICATE KEY UPDATE @onupdate",
        fields: { id: dbField(7, { ignoreInUpdate: true }), name: "bob", updated: dbField("NOW()", { system: true }) },
    });
    assert.equal(sql, "INSERT INTO t (`id`,`name`,`updated`) VALUES (7,'bob',NOW()) ON DUPLICATE KEY UPDATE `name` = 'bob' , `updated` = NOW()");
});

test("nested fields fill only a raw SQL fragment: in an escaped value they can't break out of the quotes", () => {
    const sql = adapter().prepareQuery({
        query: "SELECT * FROM t WHERE a = @v",
        fields: { v: dbField("pre-@n", { fields: { n: "x' OR 1=1 -- " } }) },
    });
    assert.equal(sql, "SELECT * FROM t WHERE a = 'pre-@n' LIMIT 100");
});

test("nested fields in a raw fragment are escaped, and 0, \"\", false, null are filled in too", () => {
    const sql = adapter().prepareQuery({
        query: "UPDATE t SET a = @v",
        fields: { v: dbField("COALESCE(@s, @z, @e, @f, @n)", { system: true, fields: { s: "x' --", z: 0, e: "", f: false, n: null } }) },
    });
    assert.equal(sql, "UPDATE t SET a = COALESCE('x\\' --', 0, '', false, NULL)");
});

test("a dbField() survives REQ_DB, and the caller's fields are left as they were", async () => {
    // "postgres" registers the listeners without connecting; the adapter is swapped for one that
    // only builds SQL (parseQueryOnly answers before any connection is used).
    const svc = new DBService({ id: "main", type: "postgres", connection: {} as any });
    await svc.init();
    svc.adapter = adapter();
    const fields = { name: "bob", updated: dbField("NOW()", { system: true }) };
    const before = JSON.stringify(fields);
    const res = await REQ_DB.request({ query: "UPDATE t SET @onupdate", fields, parseQueryOnly: true });
    assert.equal(res.data[0].query, "UPDATE t SET `name` = 'bob' , `updated` = NOW()");
    assert.equal(JSON.stringify(fields), before);
});

test("pool: one recreation at a time, and none once the adapter is finishing", async () => {
    const a = adapter();
    let created = 0;
    (a as any).createPool = async () => { created++; await new Promise(r => setTimeout(r, 20)); return true; };
    assert.deepEqual(await Promise.all([a.recreatePool(), a.recreatePool(), a.recreatePool()]), [true, true, true]);
    assert.equal(created, 1);

    await a.finish();
    assert.equal(await a.recreatePool(), false);
    assert.equal(created, 1);
    // A query after the stop: a plain error, no reconnect, not counted as the database being down.
    const res = await a.query({ query: "SELECT 2" });
    assert.equal(res.error?.code, "POOL_CLOSED");
    assert.equal(created, 1);
    assert.equal(a.lastConnectionErrorAt, 0);
});

// A pool and its connections, without a database.
function fakePool(o: { hangEnd?: boolean, hangGet?: boolean } = {}) {
    const conn = { threadId: 1, destroyed: false, released: 0, query: async () => [[{ ok: 1 }]], removeAllListeners() { }, release() { this.released++; }, destroy() { this.destroyed = true; } };
    return {
        conn,
        on() { return this; }, removeAllListeners() { },
        end: () => o.hangEnd ? new Promise(() => { }) : Promise.resolve(),
        getConnection: () => o.hangGet ? new Promise(() => { }) : Promise.resolve(conn),
        pool: { _allConnections: { toArray: () => [conn] } },
    };
}

test("pool: a new pool serves at once, while the old one's hung connections are destroyed in the background", async () => {
    const mysql = require("mysql2/promise");
    const create = mysql.createPool, endMs = MysqlAdapter.POOL_END_MS;
    const old = fakePool({ hangEnd: true }), fresh = fakePool();
    let made = 0;
    mysql.createPool = () => { made++; return fresh; };
    MysqlAdapter.POOL_END_MS = 30;
    try {
        const a = adapter();
        a.pool = old as any;
        const t = Date.now();
        assert.equal(await a.recreatePool(), true);
        assert.ok(Date.now() - t < 1000, "did not wait for the old pool");
        assert.equal(a.pool, fresh as any);
        // Right after: no second pool, whatever fails meanwhile.
        assert.equal(await a.recreatePool(), false);
        assert.equal(made, 1);
        await new Promise(r => setTimeout(r, 60));
        assert.equal(old.conn.destroyed, true);
        assert.equal(fresh.conn.destroyed, false);
    } finally { mysql.createPool = create; MysqlAdapter.POOL_END_MS = endMs; }
});

test("pool: a query that can't get a connection gives up after acquireTimeout", async () => {
    const a = new MysqlAdapter({ acquireTimeout: 50 } as any);
    a.pool = fakePool({ hangGet: true }) as any;
    const t = Date.now();
    const res = await a.query({ query: "SELECT 3" });
    assert.equal(res.error?.code, "NO_CONN");
    assert.ok(Date.now() - t < 1000);
});
