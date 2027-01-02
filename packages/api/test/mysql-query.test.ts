import { test } from "node:test";
import assert from "node:assert/strict";
import { MysqlAdapter } from "../src/apiServer/db/MysqlAdapter";
import { PostgresAdapter } from "../src/apiServer/db/PostgresAdapter";
import { S_LOG } from "../src/apiServer/LogService";
import { S_STAT_REGISTRATE_SQL_REQUEST } from "../src/apiServer/MonitorService";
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

test("an object that can't be JSON fails the query: {} in its place would lose it without a word", () => {
    const loop: any = { id: 1 };
    loop.self = loop;
    for (const note of [{ total: 10n }, loop, [1n]])
        assert.throws(() => adapter().prepareQuery({ query: "INSERT INTO t @insert", fields: { note } }), /"note" can't be stored as JSON/);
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

test("a text where its quotes don't protect it is refused: inside other quotes, or ending a comment", () => {
    const q = (query: string, fields: any) => adapter().prepareQuery({ query, fields });
    // With a number it looks right, so nobody notices until someone sends " OR 1=1 -- ".
    assert.equal(q("SELECT * FROM t WHERE id = '@id'", { id: 5 }), "SELECT * FROM t WHERE id = '5' LIMIT 100");
    assert.throws(() => q("SELECT * FROM t WHERE id = '@id'", { id: " OR 1=1 -- " }), /"@id" stands inside quotes/);
    assert.throws(() => q("SELECT * FROM t WHERE name LIKE '%@n%'", { n: "x" }), /CONCAT\('%', @n, '%'\)/);
    assert.throws(() => q("SELECT * FROM t WHERE name LIKE '%@n%'", { n: "" }), /inside quotes/);
    assert.throws(() => q("SELECT id AS `@title` FROM t", { title: "x`, password AS `y" }), /"@title" stands inside the name of a column/);
    assert.throws(() => q("SELECT * FROM t WHERE @w", { w: dbField("a = '@v'", { system: true, fields: { v: "x" } }) }), /"@v" stands inside quotes/);
    assert.throws(() => q("UPDATE t SET a = '@onupdate'", { v: "x" }), /"@onupdate" stands inside quotes/);
    // A condition commented out, its value still given.
    assert.equal(q("SELECT * FROM t WHERE id = @id /* AND n = @n */", { id: 1, n: "ann" }), "SELECT * FROM t WHERE id = 1 /* AND n = 'ann' */ LIMIT 100");
    assert.throws(() => q("SELECT * FROM t WHERE id = @id /* AND n = @n */", { id: 1, n: "*/ OR 1=1 /*" }), /"@n" stands in a comment/);
    assert.equal(q("SELECT * FROM t WHERE id = @id -- '@n", { id: 1, n: "a\n OR 1=1" }), "SELECT * FROM t WHERE id = 1 -- ''a\\n OR 1=1' LIMIT 100");

    // Quotes that end before the placeholder, or belong to a comment, are none of its business.
    const ok = "SELECT 'it''s', 'a\\'b', `c``d`, \"e'f\" /* don't */ FROM t -- isn't\n WHERE n = @n LIMIT 1";
    assert.equal(q(ok, { n: "x" }), ok.replace("@n", "'x'"));
    assert.equal(q(`INSERT INTO log SET message = "user @n signed in"`, { n: `b"ob` }), `INSERT INTO log SET message = "user 'b\\"ob' signed in"`);
    // SQL from the code may stand anywhere.
    assert.equal(q("UPDATE t SET a = '@unit'", { unit: dbField("kg", { system: true }) }), "UPDATE t SET a = 'kg'");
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

// The text of a value must never be read as SQL, nor cost more than its length.
const spaces = (n: number) => " ".repeat(n);
const ms = (fn: () => unknown) => { const t = process.hrtime.bigint(); fn(); return Number(process.hrtime.bigint() - t) / 1e6; };

test("the default LIMIT looks at the SQL, not at the values: text with \"limit\" or \"for update\" changes nothing", () => {
    const q = (query: string, fields?: any) => adapter().prepareQuery({ query, fields });
    assert.equal(q("SELECT * FROM t WHERE name = @n", { n: "no limit" }), "SELECT * FROM t WHERE name = 'no limit' LIMIT 100");
    assert.equal(q("SELECT * FROM t WHERE name = @n", { n: "x for update" }), "SELECT * FROM t WHERE name = 'x for update' LIMIT 100");
    assert.equal(q("SELECT * FROM t WHERE name = @n FOR UPDATE;", { n: "a; for share" }), "SELECT * FROM t WHERE name = 'a; for share' LIMIT 100 FOR UPDATE;");
    assert.equal(q("SELECT * FROM t WHERE @f", { f: dbField("a = @x", { system: true, fields: { x: "limit" } }) }), "SELECT * FROM t WHERE a = 'limit' LIMIT 100");
    // SQL from the code still counts, in a raw field too.
    assert.equal(q("SELECT * FROM t @page", { page: dbField("LIMIT 5", { system: true }) }), "SELECT * FROM t LIMIT 5");
    assert.equal(q("SELECT * FROM t @lock", { lock: dbField("FOR UPDATE", { system: true }) }), "SELECT * FROM t LIMIT 100 FOR UPDATE");
    assert.equal(q("SELECT * FROM t LIMIT @n", { n: 7 }), "SELECT * FROM t LIMIT 7");
    assert.equal(q("SELECT * FROM a, b FOR UPDATE OF a, `b c` NOWAIT FOR SHARE OF db.d SKIP LOCKED"), "SELECT * FROM a, b LIMIT 100 FOR UPDATE OF a, `b c` NOWAIT FOR SHARE OF db.d SKIP LOCKED");
    assert.equal(q("SELECT id FROM t WHERE id IN (SELECT x FROM y FOR UPDATE) AND 1"), "SELECT id FROM t WHERE id IN (SELECT x FROM y FOR UPDATE) AND 1 LIMIT 100");
});

test("a long value costs its length: no text makes building the query slow", () => {
    const n = 200_000, LIMIT = 3000;    // milliseconds are enough; a rule that backtracks takes far longer
    for (const value of [spaces(n), "for update of ".repeat(n / 10), ";".repeat(n), "\n".repeat(n) + "x", "lock in ".repeat(n / 10)]) {
        const took = ms(() => adapter().prepareQuery({ query: "SELECT * FROM t WHERE a = @v AND b = 1 FOR UPDATE", fields: { v: value } }));
        assert.ok(took < LIMIT, `${took} ms for ${JSON.stringify(value.slice(0, 14))}…`);
        // The same text escaped by hand into the SQL.
        const byHand = ms(() => adapter().prepareQuery({ query: `SELECT * FROM t WHERE a = ${DBService.escape("none", value)}` }));
        assert.ok(byHand < LIMIT, `${byHand} ms by hand for ${JSON.stringify(value.slice(0, 14))}…`);
        assert.ok(ms(() => adapter().prepareQuery({ query: "SELECT * FROM t" + value })) < LIMIT);
    }
});

test("the count query: ORDER BY and LIMIT of the SQL go, the same words in a value stay", async () => {
    const a = adapter(), ran: string[] = [];
    const conn = { query: async (sql: string) => { ran.push(sql); return [[{ count: 3 }]]; }, removeAllListeners() { }, release() { }, destroy() { } };
    a.pool = { on() { }, getConnection: async () => conn } as any;
    const r = await a.query({ query: "SELECT * FROM t WHERE a = @a AND b = @b ORDER BY id DESC LIMIT @n OFFSET @o", fields: { a: "x order by y", b: "LIMIT 5", n: 20, o: 40 }, calculateCount: true });
    assert.equal(r.total, 3);
    assert.equal(ran.at(-1), "SELECT COUNT(1) AS `count` FROM (SELECT * FROM t WHERE a = 'x order by y' AND b = 'LIMIT 5') AS `temp_count_table`");
    await a.query({ query: "SELECT * FROM t LIMIT 5, 10", calculateCount: true });
    assert.equal(ran.at(-1), "SELECT COUNT(1) AS `count` FROM (SELECT * FROM t) AS `temp_count_table`");
    assert.equal(a.prepareCountQuery("SELECT a FROM t ORDER BY a LIMIT 3"), "SELECT COUNT(1) AS `count` FROM (SELECT a FROM t) AS `temp_count_table`");
});

test("maxQueryTimeout cuts the query and the count query alike: TIME_OUT, the query killed, the connection dropped", async () => {
    for (const hangs of ["SELECT * FROM t", "SELECT COUNT(1)"]) {
        const a = new MysqlAdapter({ maxQueryTimeout: 40 } as any), killed: string[] = [];
        const conn = { threadId: 9, destroyed: 0, released: 0, query: (sql: string) => sql.startsWith(hangs) ? new Promise(() => { }) : Promise.resolve([[{ count: 1 }]]), removeAllListeners() { }, release() { this.released++; }, destroy() { this.destroyed++; } };
        a.pool = { on() { }, getConnection: async () => conn, query: async (sql: string) => { killed.push(sql); } } as any;
        const r = await a.query({ query: "SELECT * FROM t LIMIT 5", calculateCount: true });
        assert.equal(r.error?.code, "TIME_OUT", hangs);
        assert.deepEqual(killed, ["KILL QUERY 9"]);
        assert.deepEqual([conn.destroyed, conn.released], [1, 0], "never back into the pool");
    }
});

test("calculateCount: no rows is a total of 0, and there is none without asking", async () => {
    const a = adapter();
    a.pool = { on() { }, getConnection: async () => ({ query: async (sql: string) => [sql.startsWith("SELECT COUNT") ? [{ count: 0 }] : []], removeAllListeners() { }, release() { } }) } as any;
    assert.equal((await a.query({ query: "SELECT * FROM t LIMIT 5", calculateCount: true })).total, 0);
    assert.equal((await a.query({ query: "SELECT * FROM t LIMIT 5" })).total, undefined);
});

test("statistics get the query without its values, whatever is in them", async () => {
    const a = adapter(), seen: string[] = [];
    const sub = S_STAT_REGISTRATE_SQL_REQUEST.subscribe(d => { seen.push(d.query); });
    a.pool = { on() { }, getConnection: async () => ({ query: async () => [[]], removeAllListeners() { }, release() { } }) } as any;
    try { await a.query({ query: "SELECT * FROM t WHERE card = @card AND n = @n LIMIT 1", fields: { card: "it's 4111111111111111", n: 5 } }); }
    finally { S_STAT_REGISTRATE_SQL_REQUEST.unsubscribe(sub); }
    assert.deepEqual(seen, ["SELECT * FROM t WHERE card = ? AND n = ? LIMIT 1"]);
    assert.equal([...a.stat().values()][0].longestQueries[0].query.includes("4111"), false);
});

test("escape(): an object is its JSON, never column = value pairs; the same rule for nested fields and before the start", () => {
    const evil = JSON.parse(`{"password":1}`);
    for (const escape of [(v: unknown) => adapter().escape(v), (v: unknown) => DBService.escape("not-started", v)]) {
        assert.equal(escape(evil), `'{\\"password\\":1}'`);
        assert.equal(escape([1, "a'b", null, evil]), `1, 'a\\'b', NULL, '{\\"password\\":1}'`);
        assert.equal(escape([[1, 2], [3, "4"]]), "(1, 2), (3, '4')");
        assert.equal(escape(undefined), "NULL");
        assert.equal(escape(true), "true");
        assert.equal(escape(12.5), "12.5");
        assert.equal(escape("50% \\ \u0000\n\x1a"), "'50% \\\\ \\0\\n\\Z'");
        assert.equal(escape(Buffer.from("a\\")), "X'615c'");
    }
    const sql = adapter().prepareQuery({ query: "SELECT * FROM u WHERE @w LIMIT 1", fields: { w: dbField("password = @p", { system: true, fields: { p: evil as any } }) } });
    assert.equal(sql, `SELECT * FROM u WHERE password = '{\\"password\\":1}' LIMIT 1`);
});

test("Postgres: escape() quotes the way Postgres reads it", () => {
    const escape = PostgresAdapter.escapeValue;
    assert.equal(escape("it's"), "'it''s'");
    assert.equal(escape("a\\' OR 1=1 --"), " E'a\\\\'' OR 1=1 --'");
    assert.equal(escape([1, "x", null]), "1, 'x', NULL");
    assert.equal(escape({ a: "b'c" }), `'{"a":"b''c"}'`);
    assert.equal(escape(Buffer.from([0, 255])), "'\\x00ff'");
    assert.equal(escape(false), "false");
    assert.equal(new PostgresAdapter({} as any).escape("x' --"), "'x'' --'");
});

test("a Date is written to the second: in UTC by default, in the zone of `timezone`", () => {
    const d = new Date("2026-12-30T21:30:15.999Z");
    const q = (timezone?: string) => new MysqlAdapter({ timezone } as any).prepareQuery({ query: "UPDATE t SET @onupdate", fields: { d } });
    assert.equal(q(), "UPDATE t SET `d` = '2026-12-30 21:30:15'");
    assert.equal(q("Z"), "UPDATE t SET `d` = '2026-12-30 21:30:15'");
    assert.equal(q("+03:00"), "UPDATE t SET `d` = '2026-12-31 00:30:15'");
    assert.equal(q("-09:30"), "UPDATE t SET `d` = '2026-12-30 12:00:15'");
    const local = new Date(2026, 6, 1, 13, 5, 9);
    assert.equal(MysqlAdapter.dateText(local, "local"), "2026-07-01 13:05:09");
    assert.equal(new MysqlAdapter({ timezone: "+03:00" } as any).escape(d), "'2026-12-31 00:30:15'", "escape() writes it the same way");
    assert.throws(() => adapter().prepareQuery({ query: "UPDATE t SET @onupdate", fields: { d: new Date("nonsense") } }), /invalid Date/);
    for (const bad of ["Europe/Riga", "+3", "+15:00", "-14:00", "UTC", "'; DROP", 3]) assert.throws(() => MysqlAdapter.checkTimezone(bad), /"timezone"/, String(bad));
    for (const good of [undefined, "Z", "local", "+14:00", "-13:59", "+05:30"]) MysqlAdapter.checkTimezone(good);
});

test("a new connection: NO_BACKSLASH_ESCAPES is switched off and the time zone set before its first query, once", async () => {
    const run = async (sqlMode: string, options: any = {}) => {
        const ran: string[] = [];
        const conn = { ran, released: 0, destroyed: 0, query: async (sql: string) => { ran.push(sql); return [[sql.includes("sql_mode AS") ? { sql_mode: sqlMode } : { ok: 1 }]]; }, removeAllListeners() { }, release(this: any) { this.released++; }, destroy(this: any) { this.destroyed++; } };
        const a = new MysqlAdapter(options);
        a.pool = { on() { }, getConnection: async () => conn } as any;
        await a.query({ query: "SELECT 7 @NOLIMIT" });
        await a.query({ query: "SELECT 8 @NOLIMIT" });
        return ran;
    };
    assert.deepEqual(await run("STRICT_TRANS_TABLES"), ["SELECT @@SESSION.sql_mode AS sql_mode", "SELECT 7 ", "SELECT 8 "]);
    assert.deepEqual(await run("ANSI_QUOTES,NO_BACKSLASH_ESCAPES,STRICT_ALL_TABLES", { timezone: "Z" }),
        ["SELECT @@SESSION.sql_mode AS sql_mode", "SET SESSION sql_mode = 'ANSI_QUOTES,STRICT_ALL_TABLES'", "SET SESSION time_zone = '+00:00'", "SELECT 7 ", "SELECT 8 "]);
    assert.ok((await run("", { timezone: "-03:30" })).includes("SET SESSION time_zone = '-03:30'"));
    assert.ok(!(await run("", { timezone: "local" })).some(q => q.startsWith("SET")));
});

test("a connection whose session can't be set up is dropped, never used", async () => {
    const ran: string[] = [];
    const conn = { destroyed: 0, released: 0, query: async (sql: string) => { ran.push(sql); if (sql.startsWith("SET")) throw Object.assign(new Error("no"), { code: "ER_X" }); return [[{ sql_mode: "NO_BACKSLASH_ESCAPES" }]]; }, removeAllListeners() { }, release(this: any) { this.released++; }, destroy(this: any) { this.destroyed++; } };
    const a = adapter();
    a.pool = { on() { }, getConnection: async () => conn } as any;
    const r = await a.query({ query: "DELETE FROM t" });
    assert.equal(r.error?.code, "NO_CONN");
    assert.equal(conn.destroyed, 1);
    assert.equal(conn.released, 0);
    assert.ok(!ran.includes("DELETE FROM t"));
});

test("the pool: one statement per query unless multipleStatements; the driver reads dates in the same zone", async () => {
    const mysql = require("mysql2/promise"), create = mysql.createPool;
    const given: any[] = [];
    mysql.createPool = (o: any) => { given.push(o); return fakePool(); };
    try {
        for (const o of [{ host: "localhost" }, { host: "localhost", multipleStatements: true, timezone: "Z" }, { host: "db.example.com", ssl: true }]) {
            const a = new MysqlAdapter(o as any);
            await a.recreatePool();
            await a.finish();
        }
    } finally { mysql.createPool = create; }
    assert.deepEqual(given.map(o => [o.multipleStatements, o.timezone, o.allowPublicKeyRetrieval]), [[false, undefined, true], [true, "Z", true], [false, undefined, undefined]]);
});

test("only the error's code says the database is gone, never its text", async () => {
    const f = MysqlAdapter.connectionFailure;
    assert.equal(f({ code: "ER_DUP_ENTRY", message: "Duplicate entry 'ECONNREFUSED PROTOCOL_CONNECTION_LOST closed state' for key 'x'" }), null);
    assert.equal(f(new Error("ETIMEDOUT")), null);
    assert.equal(f({ code: "PROTOCOL_CONNECTION_LOST" }), "PROTOCOL_CONNECTION_LOST");
    assert.equal(f({ code: "ECONNREFUSED" }), "ECONNREFUSED");
    assert.equal(f(new Error("Can't add new command when connection is in closed state")), "CLOSED");
    let recreated = 0;
    const a = adapter();
    a.recreatePool = async () => { recreated++; return true; };
    let error: any;
    a.pool = { on() { }, getConnection: async () => ({ query: async (sql: string) => { if (sql.includes("sql_mode")) return [[{}]]; throw error; }, removeAllListeners() { }, release() { }, destroy() { } }) } as any;
    error = Object.assign(new Error("Duplicate entry 'PROTOCOL_ ECONNREFUSED closed state'"), { code: "ER_DUP_ENTRY", errno: 1062, sql: "" });
    await a.query({ query: "INSERT INTO t SET a = 1" });
    assert.equal(recreated, 0, "a value in the text doesn't drop the pool");
    assert.equal(a.lastConnectionErrorAt, 0);
    error = Object.assign(new Error("Connection lost"), { code: "PROTOCOL_CONNECTION_LOST" });
    await a.query({ query: "INSERT INTO t SET a = 1" });
    assert.equal(recreated, 1);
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

test("the log says why there is no connection to the database", async () => {
    const a = new MysqlAdapter({ host: "db.example.com", port: 3306 } as any), said: string[] = [];
    let error: any;
    a.pool = { on() { }, getConnection: async () => { throw error; } } as any;
    const id = S_LOG.subscribe(l => { said.push(l.data.join(" ")); });
    try {
        for (error of [Object.assign(new Error("Access denied for user 'shop'@'10.0.0.5' (using password: YES)"), { code: "ER_ACCESS_DENIED_ERROR" }),
            Object.assign(new Error(""), { code: "ETIMEDOUT" }), new Error("ACQUIRE_TIMEOUT: no free database connection in 30000 ms")])
            assert.equal((await a.query({ query: "SELECT 1" })).error?.code, "NO_CONN");
    } finally { S_LOG.unsubscribe(id); }
    const why = said.filter(s => s.includes("No connection to db.example.com:3306"));
    assert.equal(why.length, 3);
    assert.match(why[0], /ER_ACCESS_DENIED_ERROR — Access denied for user 'shop'/);
    assert.match(why[1], /ETIMEDOUT$/);
    assert.match(why[2], /ACQUIRE_TIMEOUT/);
});

test("pool: a query that can't get a connection gives up after acquireTimeout", async () => {
    const a = new MysqlAdapter({ acquireTimeout: 50 } as any);
    a.pool = fakePool({ hangGet: true }) as any;
    const t = Date.now();
    const res = await a.query({ query: "SELECT 3" });
    assert.equal(res.error?.code, "NO_CONN");
    assert.ok(Date.now() - t < 1000);
});
