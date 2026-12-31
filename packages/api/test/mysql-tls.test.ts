import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "fs";
import os from "os";
import path from "path";
import { execFileSync } from "child_process";
import { MysqlAdapter } from "../src/apiServer/db/MysqlAdapter";

// Throwaway certificates for this run (openssl is on every CI runner and on macOS); none is committed.
function makeCerts(): { dir: string, cert: string, key: string, otherKey: string } | null {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bmfk-tls-"));
    const cert = path.join(dir, "cert.pem"), key = path.join(dir, "key.pem"), otherCert = path.join(dir, "other.pem"), otherKey = path.join(dir, "other-key.pem");
    try {
        for (const [c, k] of [[cert, key], [otherCert, otherKey]])
            execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", k, "-out", c, "-subj", "/CN=db.example.com", "-days", "2"], { stdio: "ignore" });
    } catch { return null; }
    return { dir, cert, key, otherKey };
}
const certs = makeCerts();
const noOpenssl = certs ? false : "openssl is not installed";

test("no ssl, or ssl: false — no TLS", () => {
    assert.equal(MysqlAdapter.tlsConfig({ host: "db.example.com" }), null);
    assert.equal(MysqlAdapter.tlsConfig({ host: "db.example.com", ssl: false }), null);
});

test("ssl: true — the server's certificate is checked, chain and name, TLS 1.2 or later", () => {
    const t = MysqlAdapter.tlsConfig({ host: "db.example.com", ssl: true })!;
    assert.deepEqual(t.ssl, { minVersion: "TLSv1.2", rejectUnauthorized: true, verifyIdentity: true });
    assert.match(t.summary, /name and chain; CA: Node's built-in CAs/);
    assert.equal(MysqlAdapter.tlsConfig({ host: "db.example.com", ssl: { minVersion: "TLSv1.3" } })!.ssl.minVersion, "TLSv1.3");
});

test("the check can't be turned off, an IP address can't be checked, and a bad setting is refused", () => {
    const refused = (ssl: any, re: RegExp, host = "db.example.com") => assert.throws(() => MysqlAdapter.tlsConfig({ host, ssl }), re);
    refused({ rejectUnauthorized: false }, /always checked/);
    refused({ verifyIdentity: false }, /always checked/);
    refused({ servername: "x" }, /unknown option/);
    refused({ minVersion: "TLSv1" }, /TLSv1\.2" or "TLSv1\.3/);
    refused("Amazon RDS", /true, or \{ ca/);
    refused(true, /not an IP address/, "10.0.0.5");
    refused(true, /not an IP address/, "::1");
    refused(true, /not an IP address/, "[2001:db8::1]");
    refused({ ca: "certs/ca.pem" }, /neither PEM nor an absolute path/);
    refused({ ca: "/nonexistent/ca.pem" }, /can't read \/nonexistent\/ca\.pem \(ENOENT\)/);
    refused({ ca: "-----BEGIN CERTIFICATE-----\nnot base64\n-----END CERTIFICATE-----" }, /not a certificate/);
});

test("ssl.ca: PEM text or a file; the log line names the file, never the content", { skip: noOpenssl }, () => {
    const pem = fs.readFileSync(certs!.cert, "utf-8");
    const fromFile = MysqlAdapter.tlsConfig({ host: "db.example.com", ssl: { ca: certs!.cert } })!;
    assert.deepEqual(fromFile.ssl.ca, [pem]);
    assert.match(fromFile.summary, new RegExp(`CA: ${certs!.cert.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`));
    const inline = MysqlAdapter.tlsConfig({ host: "db.example.com", ssl: { ca: [pem, certs!.cert] } })!;
    assert.deepEqual(inline.ssl.ca, [pem, pem]);
    assert.ok(!inline.summary.includes("BEGIN"));
    const noPem = path.join(certs!.dir, "empty.pem");
    fs.writeFileSync(noPem, "nothing here");
    assert.throws(() => MysqlAdapter.tlsConfig({ host: "db.example.com", ssl: { ca: noPem } }), /holds no PEM/);
});

test("a client certificate: cert and key together, the key must belong to it, and it never shows in an error", { skip: noOpenssl }, () => {
    const ok = MysqlAdapter.tlsConfig({ host: "db.example.com", ssl: { cert: certs!.cert, key: certs!.key } })!;
    assert.match(String(ok.ssl.key), /PRIVATE KEY/);
    assert.match(ok.summary, /client certificate/);
    assert.throws(() => MysqlAdapter.tlsConfig({ host: "db.example.com", ssl: { cert: certs!.cert } }), /go together/);
    const key = fs.readFileSync(certs!.otherKey, "utf-8");
    let message = "";
    try { MysqlAdapter.tlsConfig({ host: "db.example.com", ssl: { cert: certs!.cert, key } }); } catch (e: any) { message = e.message; }
    assert.match(message, /does not belong/);
    assert.ok(!message.includes("PRIVATE KEY"));
    assert.throws(() => MysqlAdapter.tlsConfig({ host: "db.example.com", ssl: { cert: certs!.cert, key: certs!.cert } }), /not an unencrypted private key/);
});

test("loopback: localhost, 127.x and ::1 — no warning about a connection without TLS", () => {
    for (const h of ["localhost", "127.0.0.1", "127.1.2.3", "::1", "[::1]"]) assert.ok(MysqlAdapter.isLoopback(h), h);
    for (const h of ["db.example.com", "10.0.0.5", "128.0.0.1", "", undefined]) assert.ok(!MysqlAdapter.isLoopback(h as any), String(h));
});

test("a TLS setting that can't work stops the start, before any connection", async () => {
    const a = new MysqlAdapter({ host: "10.0.0.5", ssl: true } as any);
    let created = 0;
    (a as any).createPool = async () => { created++; return true; };
    await assert.rejects(a.init(), /not an IP address/);
    assert.equal(created, 0);
});

// A pool without a database: SELECT 1 answers, SHOW SESSION STATUS answers what the test says.
function fakePool(status: Record<string, string>) {
    const conn = { threadId: 1, query: async () => [[{ ok: 1 }]], removeAllListeners() { }, release() { }, destroy() { } };
    return {
        on() { return this; }, removeAllListeners() { }, end: () => Promise.resolve(),
        getConnection: () => Promise.resolve(conn),
        query: async () => [Object.entries(status).map(([Variable_name, Value]) => ({ Variable_name, Value }))],
        pool: { _allConnections: { toArray: () => [conn] } },
    };
}

test("after connecting, the server must report the connection encrypted; mysql2 gets the checks on", async () => {
    const mysql = require("mysql2/promise");
    const create = mysql.createPool;
    let given: any = null;
    try {
        mysql.createPool = (opt: any) => { given = opt; return fakePool({ Ssl_version: "TLSv1.3", Ssl_cipher: "TLS_AES_256_GCM_SHA384" }); };
        const a = new MysqlAdapter({ host: "db.example.com", ssl: true } as any);
        assert.equal(await a.recreatePool(), true);
        assert.equal(given.ssl.verifyIdentity, true);
        assert.equal(given.ssl.rejectUnauthorized, true);
        assert.deepEqual(a.poolStatus().tls, { version: "TLSv1.3", cipher: "TLS_AES_256_GCM_SHA384" });
        await a.finish();

        mysql.createPool = () => fakePool({ Ssl_version: "", Ssl_cipher: "" });
        const b = new MysqlAdapter({ host: "db.example.com", ssl: true } as any);
        assert.equal(await b.recreatePool(), false);
        assert.equal(b.poolStatus().tls, null);
        await b.finish();

        mysql.createPool = (opt: any) => { given = opt; return fakePool({}); };
        const c = new MysqlAdapter({ host: "localhost" } as any);
        assert.equal(await c.recreatePool(), true);
        assert.equal(given.ssl, undefined);
        assert.equal(c.poolStatus().tls, null);
        await c.finish();
    } finally {
        mysql.createPool = create;
    }
});

// Against a real MySQL with TLS (CI: .github/scripts/mysql-tls.sh). BMFK_TEST_MYSQL_TLS is the folder with ca.pem
// (signed the server's certificate, for "localhost") and other-ca.pem (signed nothing of the server's);
// "db.wrong.test" resolves to the server too, but isn't in its certificate.
const real = process.env.BMFK_TEST_MYSQL_TLS;
const realSkip = real ? false : "BMFK_TEST_MYSQL_TLS is not set (CI starts a MySQL with TLS for this test)";
const conn = (o: Record<string, unknown>) => new MysqlAdapter({
    host: "localhost", port: Number(process.env.BMFK_TEST_MYSQL_PORT ?? 3306), user: "root",
    password: process.env.BMFK_TEST_MYSQL_PASSWORD ?? "", database: "bmfk_test", connectionLimit: 2, ...o,
} as any);

test("real MySQL: a connection over TLS, with the server's certificate checked", { skip: realSkip }, async () => {
    const a = conn({ ssl: { ca: path.join(real!, "ca.pem") } });
    try {
        assert.equal(await a.recreatePool(), true);
        assert.match(a.poolStatus().tls?.version ?? "", /^TLSv1\.[23]$/);
        const r = await a.query({ query: "SELECT 7 AS n @NOLIMIT" });
        assert.equal(r.data?.[0]?.n, 7);
    } finally { await a.finish(); }
});

test("real MySQL: a certificate from another CA, or for another name, is refused", { skip: realSkip }, async () => {
    for (const o of [{ ssl: { ca: path.join(real!, "other-ca.pem") } }, { host: "db.wrong.test", ssl: { ca: path.join(real!, "ca.pem") } }, { ssl: true }]) {
        const a = conn(o);
        try { assert.equal(await a.recreatePool(), false, JSON.stringify(o)); }
        finally { await a.finish(); }
    }
});
