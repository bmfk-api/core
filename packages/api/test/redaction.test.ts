import { test } from "node:test";
import assert from "node:assert/strict";
import { LogService, LOG_LEVEL, getDefaultLogOptions, logLine } from "../src/apiServer/LogService";
import { isSensitive } from "../src/apiServer/helper/SensitiveKeys";
import { normalizeSql } from "../src/apiServer/helper/SqlText";
import { APIService } from "../src/apiServer/APIService";
import { Http } from "../src/apiServer/http/Http";

test("card fields are replaced whole", () => {
    const out = LogService.sanitizeDeep({ pan: "4111111111111111", cardNumber: "5555555555554444", amount: 100 });
    assert.equal(out.pan, "<REDACTED>");
    assert.equal(out.cardNumber, "<REDACTED>");
    assert.equal(out.amount, 100);
});

test("sensitive authentication data is redacted", () => {
    const out = LogService.sanitizeDeep({ cvv: "123", cvc: "456", pin: "1234" });
    for (const v of Object.values(out)) assert.equal(v, "<REDACTED>");
});

test("a PAN inside free text keeps only the last four digits", () => {
    const s = LogService.sanitize("card 5555555555554444 declined");
    assert.ok(!s.includes("5555555555554444"));
    assert.ok(s.includes("4444"));
});

test("a 16-digit number that fails Luhn is left alone", () => {
    // Order numbers and timestamps must stay readable.
    assert.ok(LogService.sanitize("order 1234567890123456").includes("1234567890123456"));
});

test("secrets are redacted", () => {
    const out = LogService.sanitizeDeep({ password: "p", token: "t", authorization: "Bearer x", apiKey: "k" });
    for (const v of Object.values(out)) assert.ok(String(v).includes("REDACTED"));
});

test("bearer tokens, JWTs and connection-string passwords in text are redacted", () => {
    const jwt = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U";
    const s = LogService.sanitize(`Bearer abc.def ${jwt} mysql://u:secret@db`);
    assert.ok(!s.includes("abc.def"));
    assert.ok(!s.includes(jwt));
    assert.ok(!s.includes("secret@"));
});

test("a JSON parse error doesn't quote the text it was about", () => {
    const messageOf = (text: string) => { try { JSON.parse(text); } catch (e: any) { return String(e.message); } return ""; };
    for (const text of ['{"password": hunter2, "x": 1}', "hunter2", '{\n  "db": "x",\n  "password": hunter2\n}']) {
        assert.match(messageOf(text), /hunter2|unter2/, "Node quotes it");
        assert.equal(LogService.sanitize(messageOf(text)), "Unexpected token in JSON");
    }
    // Where the mistake is stays readable, and so does the usual slip in code.
    assert.match(LogService.sanitize(messageOf('{"a": 1 "b": 2}')), /at position 8/);
    assert.equal(LogService.sanitize(messageOf("undefined")), '"undefined" is not valid JSON');
});

test("PEM blocks are redacted", () => {
    const s = LogService.sanitize("-----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBg\n-----END PRIVATE KEY-----");
    assert.ok(!s.includes("MIIEvQIBADANBg"));
});

test("the logged object itself is never modified", () => {
    const input = { pan: "4111111111111111", nested: { password: "p" } };
    LogService.sanitizeDeep(input);
    assert.equal(input.pan, "4111111111111111");
    assert.equal(input.nested.password, "p");
});

// A cut through a value used to leave half of it readable: the rules need the whole value, so redaction
// must come first. These bodies put the secret exactly where the 255 / 500 character cuts fall.
const PAN = "4111111111111111";
const atTotalCut = { a: "x".repeat(200), b: "x".repeat(200), c: "x".repeat(55), password: "SuperSecretPassw0rd" };
const panAtTotalCut = { a: "y".repeat(200), b: "y".repeat(200), c: "y".repeat(62), card: PAN };
const panAtStringCut = { note: "z".repeat(245) + " " + PAN + " rest" };

test("journals: a secret where the text is cut is still redacted", () => {
    for (const body of [atTotalCut, panAtTotalCut, panAtStringCut]) {
        const s = LogService.snapshot(body);
        assert.ok(!s.includes("SuperSecret"), s.slice(-60));
        assert.ok(!/4111111/.test(s), s.slice(-60));
    }
});

test("incoming and outgoing journals use the same redact-then-cut", () => {
    const api = Object.create(APIService.prototype) as APIService;
    for (const body of [atTotalCut, panAtTotalCut, panAtStringCut]) {
        const incoming = api.checkDataLength(body);
        const outgoing = (Http as any)._truncate(body);
        for (const s of [incoming, outgoing]) {
            assert.ok(!s.includes("SuperSecret"));
            assert.ok(!/4111111/.test(s));
        }
    }
});

test("a long INFO log line is redacted before it is shortened", () => {
    const log = new LogService({ ...getDefaultLogOptions(), textLimit: 40 });
    const text = log.createText("x".repeat(30) + " card " + PAN, LOG_LEVEL.INFO);
    assert.ok(!/4111111/.test(text), text);
});

test("the rules are linear: inputs built to make them backtrack finish at once", () => {
    const hostile: Record<string, string> = {
        connectionString: "a.".repeat(500_000),
        jwt: "eyJ".repeat(340_000),
        pem: ("-----BEGIN X-----" + "a".repeat(100)).repeat(10_000),
        track1: ("%B1234567890123^ab^1234" + "x".repeat(10)).repeat(30_000),
        track2: (";1234567890123=1234" + "x".repeat(50)).repeat(15_000),
        pan: "1 ".repeat(500_000),
        quoted: ('"password"' + " ".repeat(100)).repeat(10_000),
    };
    const time = (run: () => void) => { const t = performance.now(); run(); return performance.now() - t; };
    // A million characters take a fraction of a second, on a slow and busy CI machine too; a rule that backtracks
    // takes minutes. The limit only has to tell the two apart.
    const LIMIT = 5000;
    const took: Record<string, number> = {};
    for (const [name, text] of Object.entries(hostile)) {
        took[name] = time(() => LogService.sanitize(text));
        assert.ok(took[name] < LIMIT, `${name}: ${Math.round(took[name])} ms for ${text.length} chars`);
    }
    // What a request body goes through: only the part that is kept. 10 MB of it cost less than masking 1 MB.
    const snapshot = time(() => LogService.snapshot({ body: "a.".repeat(5_000_000) }));
    assert.ok(snapshot < took.connectionString, `snapshot: ${Math.round(snapshot)} ms, 1 MB masked: ${Math.round(took.connectionString)} ms`);
    // SQL with a long word in a value: every query of a transaction is masked this way.
    const sql = time(() => LogService.sanitizeSql("INSERT INTO t (`id`,`note`) VALUES (1,'" + "a".repeat(200_000) + "')"));
    assert.ok(sql < LIMIT, `sanitizeSql: ${Math.round(sql)} ms`);
});

test("a PEM block without its END hides everything after it", () => {
    const out = LogService.sanitize("key: -----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBgkqhkiG9w0BAQEFAASC");
    assert.equal(out, "key: <REDACTED PEM>");
    assert.equal(LogService.sanitize("a -----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE----- b"), "a <REDACTED PEM> b");
});

test("a long text is cut before the rules with a margin: a value cut in two by that cut never shows", () => {
    const pan = "4111111111111111";
    // The first cut (max + 64 KB) goes through the PAN; masking earlier text makes the rest shorter.
    const pem = "-----BEGIN PRIVATE KEY-----\n" + "A".repeat(65_727) + "\n-----END PRIVATE KEY-----";
    const text = pem + " " + "x".repeat(255 + 65_536 - pem.length - 9 - 1) + pan + "y".repeat(100_000);
    const out = LogService.sanitizeClip(text, 255);
    assert.ok(!/411111|1111111/.test(out), out);
    assert.match(out, /\.\.\.\(total \d+\)$/);
});

// In each sample S is the secret: nothing of it may be left.
const S = "Hunter-2!x";
const json = JSON.stringify;
const NAMES = ["password", "newPassword", "oldPassword", "confirmPassword", "new_password", "passwordConfirm", "password_2", "db_password", "DB_PASS", "passphrase", "user[password]",
    "token", "authToken", "sessionToken", "csrfToken", "csrftoken", "resetToken", "refresh_token", "x-auth-token", "x-access-token", "bearer", "jwt", "PHPSESSID", "cookie",
    "otp", "totp", "totpSecret", "smsCode", "recoveryCode", "verificationCode", "backup_code", "webhookSecret", "clientSecret", "apiKey", "X-API-KEY", "hmacKey", "privateKeyPem", "keyPem",
    "encrypted_pin", "cvv2", "cardholderName", "iban", "ssn"];

test("a secret is found by its name: JSON at any depth of quoting, dumps, forms, headers, XML, sentences", () => {
    const samples = [
        ...NAMES.map(name => json({ [name]: S, a: 1 })),
        // the whole value, whatever is in it
        json({ password: `${S}"${S}` }), json({ password: `${S}\\"${S}` }), json({ password: ["x", S] }), json({ password: { a: S } }), json({ tokens: [S, S] }), `{"password": "${S}`,
        // JSON in a JSON string, twice
        json({ body: json({ password: S, a: 1 }) }), json({ b: json({ body: json({ password: `${S}"${S}`, a: 1 }) }) }), json({ b: json({ tokens: [S, { a: S }] }) }),
        json({ b: json({ body: json({ password: S, x: "y" }) }) }).slice(0, 60),
        json([{ name: "x-api-key", value: S }]), json({ msg: "Invalid token:", password: S }), json({ msg: 'say "token:"', password: S }), json({ msg: "it's", password: S }), `{"password":"","token":"${S}"}`,
        `{ password: '${S}', a: 1 }`, `{'password': '${S}'}`, `Map(1) { 'password' => '${S}' }`, `[password] => ${S}`, `{password:${S},a:1}`,
        `token=${S}&a=1`, `a=1&password=${S}`, `https://x.example/?a=1&access_token=${S}#z`, `GET /x?token=${S} HTTP/1.1`, json({ msg: "bad", detail: `password=${S}` }),
        `password="${S}" x=1`, `password='${S}'`, `host=h password=${S} dbname=d`, `DB_PASSWORD=${S} node x`, `--password=${S} --user=x`, `password = ${S}`, `  password: ${S}\n  user: x`,
        `Cookie: a=${S}; b=${S}\nHost: x`, `x\r\nX-Api-Key: ${S}\r\nHost: x`, json({ raw: `GET / HTTP/1.1\r\nCookie: a=${S}; sid=${S}\r\nHost: x` }), `Authorization: ApiKey ${S}`,
        `Authorization: Digest username="u", response="${S}"`, `curl -H 'X-Api-Key: ${S}' https://x`, `curl -H "Cookie: a=${S}; b=${S}" https://x`,
        `<password>${S}</password>`, `<ns:Password a="b">${S}</ns:Password>`, `<password><![CDATA[${S}]]></password>`, `<user password="${S}">x</user>`, `<password>${S}`,
        `Your verification code: ${S}`, `API key: ${S}`, `password: ${S}`, `the password: ${S} is wrong`, `a, secret=${S}`,
        `mysql://u:${S}@h/db`, "mysql://u:a@Hunter-2@h/db", `redis://:${S}@h:6379`,
    ];
    for (const text of samples) {
        const out = LogService.sanitize(text);
        assert.ok(!out.includes("Hunter"), `${text}\n→ ${out}`);
        assert.equal(LogService.sanitize(out), out, "masked again, it stays the same");
        let valid = true;
        try { JSON.parse(text); } catch { valid = false; }
        if (valid) JSON.parse(out);
    }
});

test("what only speaks of a secret stays readable", () => {
    for (const text of [
        json({ hasPassword: true, passwordChangedAt: "2026-01-01", tokenType: "Bearer", tokenCount: 5, maxTokens: 4096, tokens: 100, publicKey: "abc", idempotencyKey: "k1", primaryKey: "id", keyId: "k-1", passwordless: true }),
        json({ password: null, token: true, code: "ER_DUP", errorCode: 5, status: "ok", keyboard: "qwerty", tokenExpiresAt: 123, secretary: "Ann", author: "Bob", authorId: 1, monkey: "x", compass: "n" }),
        "wrong value for field 'password', expected string", "password: required", "Invalid token: unexpected end of input", "Can't read the token: ENOENT: no such file", "key: user:5 not found",
        "exit code: 1", "error code: 4012", "(using password: YES)", "Payment authorization: declined by issuer, code 51", '{"error":"password: must be at least 12 characters"}', "at Token.parse (/x/y.js:12:5)",
        "max_tokens=4096", "Promise<Token> is not assignable", "http://localhost:3000/api/", "12:30:45 started", "{ code: 'ER_ACCESS', errno: 1045 }", "use <token> here, please",
    ]) assert.equal(LogService.sanitize(text), text);
});

test("objects: by the kind of the value too; Map, Set and name-value pairs", () => {
    const M = "<REDACTED>";
    assert.deepEqual(LogService.sanitizeDeep({ newPassword: "p", pin: 1234, maxTokens: 4096, tokens: ["a"], hasPassword: true, password: null, token: undefined }),
        { newPassword: M, pin: M, maxTokens: 4096, tokens: M, hasPassword: true, password: null, token: undefined });
    assert.deepEqual(LogService.sanitizeDeep(new Map<any, any>([["password", S], ["a", new Set([1])]])), { password: M, a: [1] });
    assert.deepEqual(LogService.sanitizeDeep([{ name: "x-api-key", value: S }, { name: "accept", value: "json" }]), [{ name: "x-api-key", value: M }, { name: "accept", value: "json" }]);
    assert.equal(isSensitive("exp"), true);
    // A key named __proto__ is a key: it can't add anything to the copy's prototype.
    const out = LogService.sanitizeDeep(JSON.parse('{"__proto__":{"a":1}}'));
    assert.equal((out as any).a, undefined);
    // In a log line a Map is printed as "name": value, so its values are masked by name.
    const text = new LogService(getDefaultLogOptions()).createText(new Map<any, any>([["password", S], ["n", { a: 1 }]]), LOG_LEVEL.WARN);
    assert.ok(!text.includes("Hunter") && text.includes('"n": {'), text);
});

const R = "'<REDACTED>'";
test("SQL: values of sensitive columns, wherever a value can stand", () => {
    for (const sql of [
        `UPDATE t SET password='${S}'`, `UPDATE t SET password = SHA2('${S}',256), a=1`, `UPDATE t SET password='a''b\\'${S}' WHERE id=1`, `SELECT * FROM t WHERE token = '${S}' '${S}'`, `UPDATE t SET @password := '${S}'`,
        `SELECT * FROM t WHERE token IN ('${S}','${S}')`, `SELECT * FROM t WHERE token NOT IN ('${S}')`, `SELECT 1 FROM t WHERE LOWER(token) = '${S}'`, `SELECT * FROM t WHERE \`t\`.\`token\` <=> "${S}"`,
        `SELECT * FROM t WHERE token COLLATE utf8mb4_bin = '${S}'`, `SELECT /* token */ 1 FROM t WHERE token = -- x\n '${S}'`, `SELECT * FROM t WHERE token::text = '${S}'`,
        `INSERT INTO t (a,password,b) VALUES (1,'${S}',2),(1,CONCAT('${S}','x'),2)`, `INSERT INTO t (a,password) VALUES ROW(1,'${S}'), ROW(2,'${S}')`, `INSERT INTO t (password) VALUES ('${S}`,
        `INSERT INTO t (\`a\`, \`new_password\`) VALUE ( 1 , '${S}' ) ON DUPLICATE KEY UPDATE new_password = '${S}'`, `INSERT INTO t (a, b) VALUES ('smtp_password', '${S}')`,
        `UPDATE t SET d = JSON_SET(d, '$.password', '${S}')`, `SELECT * FROM t WHERE d->>'$.token' = '${S}'`, `SELECT * FROM t WHERE JSON_EXTRACT(d, '$.token') = '${S}'`,
        `INSERT INTO c (n) VALUES (AES_ENCRYPT('4', '${S}'))`, `INSERT INTO c (n, pin) VALUES (AES_ENCRYPT('4', '${S}'), 5)`, `SELECT AES_DECRYPT(n, '${S}') FROM c`,
        `ALTER USER 'a'@'%' IDENTIFIED BY '${S}'`, `CREATE USER a IDENTIFIED WITH mysql_native_password AS '${S}'`, `SET PASSWORD FOR 'a'@'b' = '${S}'`,
        `INSERT INTO log (body) VALUES ('{"password":"${S}"}')`, `INSERT INTO log (body) VALUES ('{\\"password\\":\\"${S}\\"}')`,
    ]) assert.ok(!LogService.sanitizeSql(sql).includes("Hunter"), `${sql}\n→ ${LogService.sanitizeSql(sql)}`);

    for (const sql of [
        "SELECT id, token FROM t WHERE id = 5 AND name = 'x'", "SELECT * FROM t WHERE token = ? AND password IS NULL", "UPDATE t SET token = NULL, password = VALUES(password)",
        "SELECT * FROM t WHERE token = (SELECT token FROM x WHERE id = 5)", "UPDATE t SET token = UUID(), n = 'it''s (ok), yes' WHERE id IN (1,2)", "SELECT COUNT(*) FROM tokens WHERE created_at > '2026-01-01'",
    ]) assert.equal(LogService.sanitizeSql(sql), sql);
    assert.equal(LogService.sanitizeSql("SELECT * FROM t WHERE token IN ('a','b') AND n IN (1)"), `SELECT * FROM t WHERE token IN (${R}) AND n IN (1)`);
    assert.ok(LogService.sanitizeSql("SELECT '" + "x".repeat(300_000) + "'").length < 66_000, "a huge query is kept up to 64 KB");
});

test("SQL for statistics: no values, lists and rows as one", () => {
    assert.equal(normalizeSql("SELECT * FROM t WHERE id IN (1, 2,3) AND n='a\\'b' LIMIT 5, 10"), "SELECT * FROM t WHERE id IN (?) AND n=? LIMIT ?");
    assert.equal(normalizeSql("INSERT INTO t (a,b) VALUES (1,'x'),(2,'y''z'), (3,'w')"), "INSERT INTO t (a,b) VALUES (?)");
    assert.equal(normalizeSql("SELECT\n\t1 /* c 5 */ + 2 -- x\n FROM t2 WHERE `a 5` = X'41' OR h = 0xFF"), "SELECT ? + ? FROM t2 WHERE `a 5` = ? OR h = ?");
    assert.equal(normalizeSql("SELECT " + "a,".repeat(500)).length, 300);
});

test("masking and statistics take time in proportion to the text, whatever is in it", () => {
    const N = 128 * 1024;
    const texts = ['pin:"', "pin:'", "pin:\"pin:'pin:`", "pin:[", "pin=", "pin= ", "pin: ", '"pin: ', '"pin":[', '"pin":\\"', "<pin>", "<pin a='", "<pin><![CDATA[", "\\", '\\"', "\\npin: ", "Cookie: a=b ", '"Cookie: a=b ', "a.", "pin:\t", "a://b:", "sms code: "];
    const sqls = ["'", "\\'", "()VALUES(", "(password)VALUES(" + ",".repeat(50), "token=f(", "token=(select(", "token in(", "/*", "'ab',", "(", "aes_encrypt('a',", "1,"];
    // The processor's time, not the clock's: other tests run beside this one, and a rule that costs the square of the
    // length needs only a few seconds here.
    const check = (name: string, run: () => void) => {
        const before = process.cpuUsage();
        run();
        const { user, system } = process.cpuUsage(before);
        const took = Math.round((user + system) / 1000);
        assert.ok(took < 1000, `${name}: ${took} ms`);
    };
    for (const part of texts) for (const start of ["", '{"password":', "password: '"])
        check(start + part, () => LogService.sanitize(start + part.repeat(N / part.length)));
    for (const part of sqls) for (const start of ["", "INSERT INTO t (password,b) VALUES (", "SELECT '"]) {
        const sql = start + part.repeat(N / part.length);
        check(start + part, () => LogService.sanitizeSql(sql));
        check(start + part, () => normalizeSql(sql));
    }
    // The queries that used to hang the process: a row of empty values, and an odd apostrophe after many escaped ones.
    check("empty values", () => LogService.sanitizeSql("INSERT INTO t (" + "a,".repeat(40) + "b) VALUES (" + "'',".repeat(40) + "'"));
    check("escaped quotes", () => normalizeSql("SELECT '" + "\\'".repeat(60) + "x"));
});

test("a log item's text can't pass for other items, nor act on the terminal", () => {
    const item = { level: LOG_LEVEL.WARN, date: "2026-12-30 10:00:00", text: 'login failed for "x\n2026-12-30 10:00:01 INFO Monitor login: \"admin\"\r\n<2>\x1b[2J\u202e"' } as any;
    assert.equal(logLine(item, {}), '2026-12-30 10:00:00 WARN login failed for "x\n  | 2026-12-30 10:00:01 INFO Monitor login: "admin"\n  | <2>\\x1b[2J\\u202e"');
    // journald reads the level of each line: every line of an item gets the item's own.
    const lines = logLine(item, { JOURNAL_STREAM: "8:1" }).split("\n");
    assert.equal(lines.length, 3);
    for (const line of lines) assert.ok(line.startsWith("<4>"), line);
    assert.ok(lines[2].startsWith("<4>  | <2>"));
});
