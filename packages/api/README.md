# @bmfk/api

A batteries-included TypeScript framework for HTTP API services on Node.js: endpoints with validation, an
operations console (metrics, logs, restart) behind 2FA, a deployer with zero-downtime blue-green releases and
backups, an outgoing HTTP client with latency metrics, log redaction for payment data, and a WebSocket server
on the same port.

Documentation: **[bmfk.net](https://bmfk.net)** · config generator: [bmfk.net/configure](https://bmfk.net/configure)

```bash
npm install @bmfk/api
```

Node.js 24+ is required (the supported LTS lines). Everything is imported from `@bmfk/api` itself; the
package has no other entry points.

---

## Contents

1. [Quick start](#quick-start)
2. [Endpoints](#endpoints)
3. [Validation models](#validation-models)
4. [Interceptors (authentication)](#interceptors-authentication)
5. [API documentation](#api-documentation)
6. [Database](#database)
7. [Outgoing HTTP client](#outgoing-http-client)
8. [Microservice calls](#microservice-calls)
9. [Logging and redaction](#logging-and-redaction)
10. [Signals and requests between services](#signals-and-requests-between-services)
11. [Monitor console (`sm/*`)](#monitor-console-sm)
12. [Health alerts](#health-alerts)
13. [IP blocking](#ip-blocking)
14. [Authentication](#authentication)
15. [WebSocket server](#websocket-server)
16. [Deployer and CLI](#deployer-and-cli)
17. [Processes: systemd or pm2](#processes-systemd-or-pm2)
18. [Blue-green deployments](#blue-green-deployments)
19. [Backups and restore](#backups-and-restore)
20. [Deploy review](#deploy-review)
21. [Deployer hub](#deployer-hub)
22. [Options reference](#options-reference)
23. [Security](#security)

---

## Quick start

From the template — `src/Main.ts` with logs, the API, an interceptor and an example endpoint wired up (`--db mysql`
adds the database), `.env`, `tsconfig.json`, `AGENTS.md`; it never overwrites a file:

```bash
npm install @bmfk/api
npx bmfk project init        # --name, --port, --db mysql
npm install && npm run dev
```

By hand:

```ts
import { APIService, Initializer, LogService, getDefaultLogOptions, getDefaultOptions, logLine } from "@bmfk/api";
import { SessionInterceptor } from "./SessionInterceptor";
import { Users } from "./endpoints/Users";

const logs = getDefaultLogOptions();
logs.output = item => console.log(logLine(item));   // to stdout: without an output the log stays in memory

const api = new APIService(getDefaultOptions({
  port: 8080,
  baseEndPoint: "/api/v1/",
  projectName: "my-service",
  isProductionEnvironment: true,
  corsHostWhiteList: ["https://app.example.com"],
  interceptor: new SessionInterceptor(),   // who may call: see "Interceptors"
  endpoints: [new Users()],
}));

Initializer([new LogService(logs), api]);
```

Without an `interceptor` anyone may call every endpoint; the log says which ones at the start.

Every response has the same envelope:

```jsonc
// success
{ "data": { … }, "responseTime": 4, "endpoint": "/api/v1/users/get", "version": "1.2.0", "traceId": "…" }
// error
{ "error": { "code": 401, "message": "Unauthorized", "httpStatus": 401, "details": "…" } }
```

Built-in routes: `liveness` and `readiness` (for load balancers and orchestrators; readiness answers `503`
while the app stops or one of [its checks](#readiness) fails), `doc/*` (API documentation),
`sm/*` (monitor console) and, if configured, `pckg/*` (deployer).

**With an AI assistant.** The package carries notes for it — `AGENTS.md` and the whole documentation as Markdown in
`docs/` — and `npx bmfk agents` points your project's `AGENTS.md` (and `CLAUDE.md`) at them. It also adds the
`bmfk` MCP server to `.mcp.json` (`npx bmfk mcp`, read-only): the docs of the installed version, the project's
endpoints, what a validation model accepts, and `npx bmfk check` — the sources checked for SQL built from request
data, secrets in code, open CORS, public endpoints without a reason and the like. Both are development tools: they
run on your machine or in CI, never in production, add no dependency, write nothing, make no network request and
can't reach keys, access files or the deployer — nothing new in PCI DSS scope (details:
https://bmfk.net/docs/ai-assistants#pci-dss). Online: https://bmfk.net/llms.txt and `llms-full.txt`.

---

## Endpoints

An endpoint class groups handlers under one path segment:

```ts
import { BaseEndpoint, IRequest, IResponse } from "@bmfk/api";

export class Users extends BaseEndpoint {
  constructor() {
    super("users");                       // → /api/v1/users/…
    this.registerEndpoints([
      {
        endpoint: "get",                  // → /api/v1/users/get
        handler: this.get,
        title: "Get a user",
        description: "Returns one user by id",
        validationModel: { id: 0 },
      },
      {
        endpoint: "profile",
        handler: {                        // different handlers per HTTP method
          GET:  this.profile,
          POST: { controller: this.updateProfile, validationModel: { name: "" } },
        },
      },
    ]);
  }

  async get(req: IRequest): Promise<IResponse> {
    return { data: { id: req.data.id } };
  }
}
```

`req.data` merges the JSON body, form body and query string. Other useful fields: `req.headers`,
`req.params`, `req.files` (uploads), `req.ip` (the real client address, see
[`trustedProxies`](#options-reference)) and `req.interceptorResult` (whatever your interceptor returned).

Per-endpoint flags:

| Flag | Effect |
|---|---|
| `ignoreInterceptor` | skip authentication for this endpoint |
| `allowInterceptorError` | run the handler even if the interceptor rejected the request |
| `validationModel` | validate the request |
| `validationDetails` | send the validator's report to the client when the request is invalid (forms); without it the client gets only "invalid request" |
| `resultModel` | describe the response in the API documentation (not checked at runtime) |
| `asStream` | stream the response |
| `ignoreInDocumentation` | hide from `doc/*` |
| `ignoreHttpLogging` | keep out of the request log (polling endpoints, secrets) |
| `independed` | register the path as is, without `baseEndPoint` |
| `allowedIps` | only these client addresses may call it (on the endpoint, or on one method): IPs and CIDR subnets, IPv4 and IPv6 |
| `uploads` | it receives files (on the endpoint, or on one method), within limits; see below |
| `internalCallParams` | what the interceptor gets as its second argument here: a role, a scope |

**For one HTTP method** all of them except `independed` can be set next to its `controller`. What the method sets wins over
the endpoint, `false` and `null` too; what it leaves out is the endpoint's. (`allowedIps` adds up instead: both lists.)

```ts
{ endpoint: "orders", validationModel: { amount: 0 }, handler: {
    GET:  { controller: this.list, ignoreInterceptor: true, validationModel: null },   // public, checks nothing
    POST: this.create,                                                                  // sign-in, { amount }
    PUT:  { controller: this.update, validationModel: { id: 0, amount: 0 } },           // sign-in, its own model
} }
```

`allowedIps: ["203.0.113.7", "10.8.0.0/24", "2001:db8::/48"]` checks `req.ip` — `X-Real-IP` from a proxy in
`trustedProxies`, the connection's address otherwise, so a client can't fake it. Others get `403` before the
interceptor and the handler, logged with the address. With a list on the endpoint and on a method
(`POST: { controller, allowedIps }`), both must allow the address. An invalid or empty entry and an empty list stop
the start: an address nobody filled in must not mean "everyone".

**Files** reach only an endpoint (or a method) with `uploads`:
`uploads: { maxFiles: 3, maxSize: "20mb", types: ["image/*", "application/pdf"], fields: ["doc"] }`. Elsewhere a
multipart request gets `415` before anything is read. They are read after the interceptor (a refused caller writes
nothing), into `<data folder>/uploads` (700, random names), and removed after the response: `await req.files.doc.mv(to)`
to keep one. Over a limit: `413`; a type or field not accepted: `415`. A file has `name` (the client's, never a
path), `size`, `mimetype` (as declared), `tempFilePath`, `md5`, `sha256`, `mv(to)`. `uploads.before(req)` runs after the
interceptor and before a byte is read: an `IError` it returns refuses the request. The form around the files may have
200 fields of 1 MB; more is `413`, never cut. An upload that breaks off leaves nothing behind, and what a killed process
left is removed at the start.

A handler can return an error with `throw { ...DefaultErrors.NOT_FOUND, details: "…" }` or
`return { error: { code, message, httpStatus } }`. An exception (`Error`) reaches the client only with an `httpStatus`
of its own; any other is `500` with a general message, and what happened is in the log under the trace id. So is a
handler that returns nothing, or data that can't be sent as JSON.

---

## Validation models

A validation model is a sample object. The type of each value is the type of the field:

```ts
validationModel: {
  email: "",                          // string, required
  age: 0,                             // number
  agree: false,                       // boolean
  tags: [""],                         // array of strings
  address: { city: "", zip: "" },     // nested object

  status: "",
  $__status_values: ["new", "paid", "refunded"],   // allowed values (shown in documentation too)

  comment: "",
  $__comment_optional: true,

  amount: 0,
  $__amount: { min: 1, max: 100000, details: "Amount in cents" },

  phone: "",
  $__phone: { regex: "^\\+[0-9]{8,15}$" },
}
```

A sample value is only the type: `amount: 100` means "a number", not "at most 100". Limits are always
written as `min` / `max`.

For a field `X`, options live in `$__X` (an object, or a string used as the description) or in
`$__X_optional`, `$__X_values`, `$__X_ignore_in_documentation` and similar keys. Supported options:
`optional`, `default`, `values`, `min`, `max`, `regex`, `type` (`email`, `phone`, `date`…) and `details`.

- **Arrays:** every element is checked against the sample, `[{ id: 0, qty: 1 }]`. With several samples each place has
  its own, and the elements past the last one follow it.
- **Numbers and booleans may come as text** (a query string, a form) and reach the handler converted. A number is a
  decimal number, `"12"`, `"-0.5"`, `"1e-7"`; `"12abc"`, `"0x10"` and a whole number too long to be kept exactly are
  refused.
- **`null`, `{}` or `[]` as the sample** takes anything: check it yourself.

The `ValidationModel<typeof model>` type turns a model into a TypeScript type, optional and enum fields
included. `Validator.validateStructure(model, object)` can be used on its own, outside endpoints.

**What the client sees.** An invalid request gets `400 Wrong params` with `details: "invalid request"`
and nothing else. The validator's report (missing fields, wrong types, the allowed values) would show a
stranger how to build a valid request, so it goes to the log, with the request's trace id, and outside
production also into the response's `error.stack`. A form that shows the user what to fix sets
`validationDetails: true` on its endpoint, or on one method of it; then `details` is the report:
`["no field 'email'"]`. Authorized partners see the models in the API documentation.

---

## Interceptors (authentication)

An interceptor runs before every endpoint that doesn't set `ignoreInterceptor`. It returns the caller's
identity, or an error:

```ts
import { IInterceptor, IRequest, DefaultErrors } from "@bmfk/api";

class SessionInterceptor implements IInterceptor<{ userId: number }> {
  async intercept(req: IRequest) {
    const user = await sessions.find(req.headers.authorization);
    return user ?? { ...DefaultErrors.UNAUTHORIZED };
  }
}

getDefaultOptions({ interceptor: new SessionInterceptor(), … });
// handlers then read req.interceptorResult.userId
```

`intercept` gets `internalCallParams` of the endpoint, or of the method called, as its second argument:
`internalCallParams: { role: "accountant" }`.

Two ready-made interceptors handle signed server-to-server requests. Both use a timestamp window and
nonce replay protection: a used nonce is remembered until its request is too old to pass. Up to a million of them for
one key and two million in all; a key that sends more within the window gets `429` until its oldest ones expire.

- **`InterceptorPayAuth`** uses an HMAC-SHA256 signature with a shared key. A key is hex, at least
  16 bytes (`crypto.randomBytes(32).toString("hex")`); anything else fails at startup. Version 2
  (`PayAuth v=2, …`) signs, one per line, `bmfk-payauth-v2`, the method, the path, the key id, `ts`
  (epoch milliseconds), the nonce and `b64`; `InterceptorPayAuth.sign()` builds the header and the
  `b64` field for a client. Version 1 (`b64 + ts + nonce`) is still accepted for existing clients and
  logs a warning; turn it off per key once a client has moved: `{ kid, key, v1: false }`. Nonces and
  signatures are remembered across all endpoints for the whole window, so an accepted request can't
  be sent again, to any endpoint. If a proxy rewrites the path, sign the path the server sees. The
  result is the key entry without `key`: give each entry the attributes your handlers need.
  `internalCallParams: [{ kid, key }]` on an endpoint or a method replaces the constructor's keys there; an empty
  list takes nobody.
- **`InterceptorSignedAuth`** uses Ed25519 key pairs. The caller keeps the private key, and the
  server stores only public keys, so nothing on the server can be stolen and reused. The signature
  covers the method, path, timestamp, nonce, every field and the sha256 of every uploaded file (one
  file per field; file names and MIME types are not signed). The header carries the signed `digest` of the fields
  and files, so with files the signature is checked before the body is read — a wrong key or signature writes
  nothing — and the fields and files received must then match the digest, before the handler.

```ts
import { InterceptorSignedAuth } from "@bmfk/api";

// server: public keys by key id
const interceptor = new InterceptorSignedAuth(kid => partners[kid]?.publicKey);
// handlers then read req.interceptorResult.kid

// client
const { publicKey, privateKey } = InterceptorSignedAuth.generateKeyPair();
const authorization = InterceptorSignedAuth.sign({ privateKey, kid: "partner-1", method: "POST", url, data: body });
```

---

## API documentation

`GET <baseEndPoint>doc/html` is an interactive page, and `<baseEndPoint>doc/json` is the same data as JSON.
Both are built from your endpoints: titles, descriptions, request models, allowed `values` and result models.

Access is restricted to users listed in `access.documentation`. A user can be limited to some endpoints:

```ts
access: {
  documentation: [{ login: "partner", password: "…", endpoints: ["/api/v1/orders"] }],
}
```

The page signs in only to the API that serves it: a `?host=` parameter, which could send the password and
code elsewhere, is ignored. It is sent with a Content-Security-Policy (`connect-src 'self'`).

Hide an endpoint with `ignoreInDocumentation`. The built-in `sm/*` and `pckg/*` endpoints are always hidden.

---

## Database

`DBService` connects the app to MySQL through a connection pool; every service then queries it with the
`REQ_DB` request.

```ts
import { DBService, REQ_DB, dbField, Initializer } from "@bmfk/api";

const db = new DBService({
  id: "main", type: "mysql",
  connection: { host: "…", port: 3306, database: "shop", user: "…", password: "…", connectionLimit: 20, maxQueryTimeout: 30_000 },
});
Initializer([logs, db, api, orders]);   // the database before the services that use it

const r = await REQ_DB.request({ query: "SELECT id, email FROM users WHERE id = @id", fields: { id: req.data.id } });
```

| Option | Default | Description |
|---|---|---|
| `connectionLimit` | — | connections in the pool |
| `queueLimit` | `50` | queries waiting for a connection; more are refused at once |
| `acquireTimeout` | 30 s | how long a query waits for a free connection, then gets `NO_CONN`; `0` = no limit |
| `maxQueryTimeout` | none | how long a query may run; then `TIME_OUT`, `KILL QUERY` on the server, the connection dropped |
| `maxTransactionWaitTime` | 2 min | a transaction left open longer is rolled back |
| `transactionFailReportDir` | — | a folder for reports of failed transactions |
| `ssl` | none | TLS to the server: `true` (Node's built-in CAs) or `{ ca, cert, key, minVersion }` |
| `timezone` | — | the zone of dates in the database: `"Z"` (UTC), `"+03:00"` or `"local"` |
| `multipleStatements` | `false` | several statements separated by `;` in one query |
| `debug` | `false` | log every query (masked) |

**Set `maxQueryTimeout`** (30–60 s for most APIs): without it, a query on a connection whose network is gone
waits until the OS gives up on the socket — about 15 minutes on Linux — and holds its connection.

**TLS:** `ssl: { ca: "/etc/ssl/db-ca.pem" }` for a database on another host. The server's certificate is always
checked, its chain and its name (`host` must be the name in the certificate, not an IP address); there is no
option to turn that off. `ca`, `cert`, `key` take PEM text or an absolute file path (read again with every new
pool, so a renewed certificate needs no restart); `cert` + `key` for a server that requires a client certificate;
`minVersion` `"TLSv1.2"` by default. A server without TLS is refused, the server's own `Ssl_version` /
`Ssl_cipher` must show the connection encrypted (logged, and in `poolStatus().tls`), and a setting that can't work
stops the start. A database on another host without `ssl` gets a warning at start.

**Dates:** set `timezone: "Z"` for a new database. A `Date` in `fields` is then written in UTC, read back in UTC, and
`NOW()` agrees. Without it a `Date` is written in UTC but read back in the process's zone — the same only when the process
runs in UTC (`TZ=UTC`); there is a warning at the start when it doesn't.

- **Values are always escaped.** `@name` becomes `fields.name` quoted for MySQL, in one pass; an object or array
  is stored as JSON. Raw SQL only from code: `dbField("NOW()", { system: true })`; a plain
  `{ value, system: true }` from request data is refused. For SQL built by hand, `DBService.escape("main", value)` gives
  a quoted literal (an array as the list for `IN (…)`).
- **No quotes around `@name`:** a value brings its own, so a text in `'@id'` is refused with an error — it would close
  your quotes. For `LIKE`: `name LIKE CONCAT('%', @q, '%')`.
- **One statement per query:** an injection, should there ever be one, can't add statements of its own.
  `multipleStatements: true` allows several — better on a `DBService` of its own, for migrations.
- **Macros:** `@insert` → `(col, …) VALUES (val, …)`, `@fields` / `@values`, `@onupdate` → `col = val , …`
  (fields without `ignoreInUpdate`), `@onduplicate` (fields with `useInReplace`). Column names are always quoted.
- **`SELECT` without `LIMIT` gets `LIMIT 100`**; `@NOLIMIT` reads everything.
- **`throwable: true`** throws `DB_ERROR` / `DB_DUPLICATE_ERROR`; the database's message goes to the log, never to
  the client. `calculateCount: true` adds `total`; `dbid` picks one of several databases.
- **Transactions:** `REQ_DB_TBEGIN` (`data.transactionId`), then queries with `transactionID`, then
  `REQ_DB_TCOMMIT` or `REQ_DB_TROLLBACK` with `trxid`. Give every step `throwable: true`, the begin and the
  commit too: then a lost commit throws, and reaching the next line means the changes are written (without it
  `REQ_DB_TCOMMIT` returns the failure in `error`). A query with `throwable` throws whenever it didn't run — the
  database refused it, no connection, or its transaction is gone — and a failing one with `throwable` or
  `rollbackOnFail` rolls the transaction back; a commit after it fails with `NO_TRX`. A commit or a rollback waits for the
  queries already called, awaited or not. The queries of one transaction go to the database one by one, in the order they
  were called (`Promise.all` too): one that ends the transaction ends it for all behind it, they get `NO_TRX` and aren't
  sent. A transaction open longer than `maxTransactionWaitTime` is rolled
  back by a timer: its later queries and commit fail with `NO_TRX`; one already committing is left to finish.
  After a deadlock MySQL has rolled everything back: the transaction is over, and its other queries get `NO_TRX` too.
  `SELECT … FOR UPDATE` gets the default `LIMIT 100` before `FOR UPDATE`.
- **When the database goes away,** broken connections are replaced on the next query and queries work again
  when it is back, without a restart. A connection failure makes a new pool at most once per 5 s; it serves at
  once while the old one closes in the background (connections still hanging after 5 s are destroyed).
  Stopping the service closes the pool after the services started later have finished.
- **In the monitor** the database panel shows each pool and per minute the queries, failures, times and the five
  slowest queries — kept **without their values** (`WHERE email = ? AND id = ?`). Logs with `debug` and reports
  of failed transactions keep values, with sensitive columns and card data masked.
- `type: "postgres"` (`PostgresAdapter`) is experimental: the timeouts, statistics and alerts above are MySQL's.

---

## Outgoing HTTP client

```ts
import { Http } from "@bmfk/api";

const res = await Http.post("https://api.example.com/charge", { amount: 100 }, {
  headers: { authorization: `Bearer ${token}` },
  timeoutMs: 15_000,
  retry: { enabled: true },
});

if (!res.ok) {
  // res.status is undefined on network errors; res.error holds the details
} else {
  use(res.data);
}
```

`Http` never throws for HTTP or network errors: you always get `{ ok, status, data, error }`.

Requests are **not retried** unless you ask for it: a `504` or a dropped connection doesn't mean the other side
did nothing, and a retried payment is a double charge. `retry: { enabled: true }` retries once on network
errors and on `429`, `502`, `503`, `504`; tune it with `maxAttempts` and `retryOnStatuses`. Multipart uploads
are never retried. The default timeout is 5 seconds.

It uses connection pooling (undici), and every call is recorded for the monitor: an outgoing request log (redacted),
active connections per host and latency percentiles (p50, p95, p99) per host.

A URL that carries a secret (a bot token in the path, a key the provider wants in the query) is recorded
only as its origin with `skipLogging: true`: the call is still in the outgoing log, the slowest calls and
the stats — so you see that it was made, when, how long it took and its status — but as
`https://api.telegram.org`, marked `skipLogging` (“not logged” in the monitor), without path, query, bodies
or error text.

```ts
await Http.post(`https://api.telegram.org/bot${token}/sendMessage`, body, { skipLogging: true });
```

---

## Microservice calls

One service (the host) exposes `Req` handlers; others (callers) call them by name. Every service has its own
Ed25519 key pair — `npx bmfk ms-key` prints one. There is no shared secret: the caller signs each request,
the host signs each answer, and each side holds only the other's public key.

```ts
// host
new MicroserviceHost({
  id: "crm",
  requests: [REQ_FEES_ACTUAL, REQ_MERCHANT_ACTUAL],
  privateKey: secrets.CRM_MS_KEY,                    // the host's private key: signs its answers
  clients: {
    shop: { publicKey: "MCowBQYDK2VwAyEA…", allowedIps: ["127.0.0.1", "::1"] },  // everything in `requests`, from this server only
    reports: { publicKey: "MCowBQYDK2VwAyEA…", requests: ["REQ_FEES_ACTUAL"], allowedIps: ["10.8.0.0/24"] },
  },
});

// caller
new MicroserviceClient({
  id: "crm",
  host: "https://crm.example.com/api",               // https; plain http only to localhost
  kid: "shop",                                       // this caller's name in the host's `clients`
  privateKey: secrets.GATE_MS_KEY,
  hostPublicKey: "MCowBQYDK2VwAyEA…",                // every answer is checked against it
});

const fees = await REQ_MICROSERVICE_CALL.request({ id: "crm", requestName: "REQ_FEES_ACTUAL", requestData: { mid } });
```

- **Who may call what.** The host knows each caller by its key id and refuses requests outside that caller's
  `requests` list. A request can't be replayed, changed on the way, or redirected to another host.
- **From where.** `allowedIps` (IPs and subnets, IPv4/IPv6) limits where a caller's key works, so a leaked key
  is useless anywhere else. A call from another address gets `403` before its signature is even checked, and
  the host logs the key id and address. The address is the real client's: behind nginx it is `X-Real-IP`
  (`proxy_set_header X-Real-IP $remote_addr;`), believed only from `trustedProxies` (loopback by default);
  otherwise the TCP peer. List both `127.0.0.1` and `::1` for a caller on the same server — `localhost` can
  resolve to either. Without `allowedIps` any address is accepted; a malformed or empty list stops the host.
- **Operations run once.** Each call carries an operation id (`op`) that stays the same across retries: the
  host runs it once and answers repeats from its job store, until five minutes after it finished. Pass your own `op`
  (a payment or transfer id) to make it stable beyond this process. The default store is memory, so a restart forgets
  it: a handler that moves money must also record `op` in its own database, in the same transaction as the effect —
  `MicroserviceHost.currentCall()` gives the handler the caller and the `op`. An `op` reused for a different
  request is refused (`CONFLICT`).
- **Several processes** (blue-green slots, pm2 instances, servers) need one `jobStore` in a database they share. It must
  have `claim(key, job)`: store the job and return `null`, or return the one that is there, in one step. With `get` and
  `set` alone two processes may run the same operation, and the host warns about it. A store on MySQL to copy:
  https://bmfk.net/docs/microservices#one-store-for-several-processes
- **Errors.** A handler's `IError` goes back without its `stack`; an unexpected exception is logged on the host
  and the caller gets a bare `INTERNAL_ERROR`.
- **Confidentiality is TLS.** Signatures prove who sent what; they don't hide it.

---

## Logging and redaction

```ts
import { logInfo, logWarn, logError, logCrit } from "@bmfk/api";

logInfo("Order created", { orderId, amount });
```

Every message is **redacted when it is written**. The objects you pass are never modified. What gets masked:

- **Card data.** PANs in any text are masked to the last 4 digits, checked with Luhn and known card
  prefixes. Fields such as `pan`, `cardNumber`, `primaryAccountNumber` (DPAN) and `track2`, and those of CVV/CVC, PIN,
  expiry and the cardholder's name are replaced with `<REDACTED>`.
- **Secrets, by the name before them.** `password`, `token`, `authorization`, `cookie`, `apiKey`, `clientSecret` — and
  any name with such a word in it: `newPassword`, `x-auth-token`, `webhook_secret`. In objects and `Map`s, JSON (also
  inside a JSON string), forms and URLs (`?token=…`), headers and XML. A name that only describes a secret stays
  readable: `passwordChangedAt`, `maxTokens`.
- **Secrets by their form**: PEM blocks, JWTs, `Bearer …`, passwords inside connection strings
  (`mysql://user:***@host`), and what `JSON.parse` quotes from a broken text.

The incoming and outgoing request logs shown in the monitor go through the same redaction.
SQL in transaction failure reports and `debug` query logs is masked too: values of columns with a sensitive name
(`password`, `token`, `cvv`, `pan`, `card_number`, `exp`, …) in `col = value`, `col IN (…)` and `(cols) VALUES (…)`, and
card numbers anywhere. The monitor's database panel keeps queries without any values.
`LogService.sanitize(text)`, `LogService.sanitizeDeep(value)`, `LogService.sanitizeSql(sql)` and
`LogService.sanitizeClip(text, max)` (masked, then at most `max` characters) are available for your own output.
The rules take time in proportion to the text, so a request body built to make them backtrack costs nothing extra;
a text much longer than what is kept is cut first, with a 64 KB margin dropped again after masking. INFO lines are
kept up to `textLimit`, other levels up to 64 KB.

The log needs a `LogService` with an `output`: without one only the last 100 entries are kept, in memory. Under systemd,
`logLine(item)` gives a log line with its level for the journal, so `journalctl -p warning` and `bmfk ps log --errors`
find warnings and errors:

```ts
import { getDefaultLogOptions, logLine } from "@bmfk/api";

const logOpt = getDefaultLogOptions();
logOpt.output = item => console.log(logLine(item));   // "<4>2026-11-27 10:00:00 WARN …" under systemd
```

It also puts `  | ` before the further lines of an entry and writes control characters out (`\x1b`), so text from a
request can't pass for an entry of its own. `item.text` is the text as it came: print `logLine(item)` instead.

> Redaction is a safety net, not a policy. Don't log card data on purpose: masking patterns can't
> recognize every format.

### Request tracing

Every request gets a trace id. It is returned in the `X-Request-Id` response header and as `traceId` in the
response body, and it follows everything the request causes:

- `req.traceId` in the handler, and `Trace.current()` anywhere in code the request runs, across `await`s;
- `traceId` on every log item written while handling it (pass it on in your `output`);
- the incoming request log and the outgoing HTTP log in the monitor;
- signed microservice calls: the host takes over the caller's id, so one operation has one id across services.

Behind nginx, `proxy_set_header X-Request-Id $request_id;` makes the service use nginx's id, so the nginx access
log and the service logs share it. The header is accepted only from `trustedProxies`; from anyone else it is
ignored, so a client can't plant an id that collides with someone else's records.

---

## Signals and requests between services

Services talk to each other through signals and requests instead of importing each other.

```ts
import { Signal, Req } from "@bmfk/api";

export const S_ORDER_PAID = new Signal<Order>("S_ORDER_PAID");          // one-to-many notification
export const REQ_RATE = new Req<string, number>(undefined, "REQ_RATE");  // one worker answers

S_ORDER_PAID.subscribe(order => notify(order));     // returns an id for unsubscribe(id)
REQ_RATE.listener = async currency => rates.get(currency);

S_ORDER_PAID.invoke(order);
const rate = await REQ_RATE.request("EUR");
```

- **Order.** Subscribers run synchronously, in the order they subscribed. An `invoke` from inside a
  subscriber runs after the current one.
- **Errors.** A subscriber that throws does not stop the others or break the signal; the error goes to
  `Signal.onError` (stderr by default).
- **Changes while running** apply from the next `invoke`: a new subscriber is not called in the current
  one, a removed one still is.
- **Requests.** `request()` returns a promise that rejects when the worker throws or no worker is set.
  The library's own requests (`REQ_DB`, `REQ_MICROSERVICE_CALL`, `REQ_HTTP_SERVER`, …) work the same way.

---

## Monitor console (`sm/*`)

A web console for operations: `<baseEndPoint>sm/html`, plus a JSON API used by the page.

**What it shows:**

- Process: memory, event-loop delay, open file descriptors and sockets with history (to catch leaks),
  and pm2 identity.
- System: CPU, RAM, disks, network and load.
- Metrics: request rate, errors and latency, by hour, day or week; 10 weeks of history kept on disk
  (see [Data folder](#data-folder)). Requests to paths that don't exist are one line, `(unknown path)`.
- Outgoing HTTP: per-host p50/p95/p99 and active connections.
- Logs: the application log, incoming and outgoing request logs, the process's own output (its systemd
  journal, or pm2's log files) and nginx log files.
- Threats: clients that look like they are probing (scanners, `/wp-login.php`, `../`, bursts of 404s).
  This is observation only; nothing is ever blocked.
- Actions: change the log level, or restart the process under systemd or pm2, with a graceful stop (the
  password and 2FA code are asked again, then the process name to confirm).

**Access** is configured in `access.monitor`:

```ts
access: {
  monitor: [
    { login: "ops",     password: "scrypt$16384$8$1$…", role: "admin" },
    { login: "support", password: "scrypt$16384$8$1$…", role: "it" },
    { login: "finance", password: "scrypt$16384$8$1$…", role: "analytic" },
  ],
},
monitorAuthDir: "/var/lib/my-service",   // where 2FA enrollments are kept
```

- **Every user needs a role.** A user without `role` (or with an unknown one) can sign in but reaches
  nothing; the service warns about such users when it loads the access file.
- **Passwords must be stored as hashes.** Generate one with `npx bmfk hash-password`. The command
  asks for the password interactively and prints the config entry. A plain-text password in the config
  is refused.
- **2FA (TOTP) is mandatory.** At first login the console shows a QR code to scan with any
  authenticator app — only within the set-up window an administrator opens for the user (`enroll_until`, written
  by `npx bmfk access-config`: 30 minutes by default, at most a day; PCI DSS 8.3.3). The person makes their
  password hash themselves (`npx bmfk hash-password`) and sends only the hash. Re-enrolling through the API is
  deliberately impossible: to reset 2FA, remove the user's record from the 2FA file on the server. The secrets in that
  file are encrypted (see [2FA secrets on the disk](#4-2fa-secrets-on-the-disk)).
- **Roles:**

  | Role | Can do |
  |---|---|
  | `admin` | everything |
  | `it` | dashboard and logs |
  | `analytic` | dashboard only |

- **Sessions** expire after 15 minutes idle and 8 hours at most. 10 failed attempts lock the login
  for 30 minutes.
- **Change access without a restart.** By default (`access: ""`) the service reads
  `~/.bmfk/<project>/access.json` (see [Data folder](#data-folder)); while the file doesn't exist, the monitor and the documentation are
  closed. `access` can also be another path (`access: "/etc/my-service/access.json"`) or an inline object
  of the same shape. `npx bmfk access-config` creates and edits the file from a menu. Run in the project
  folder, it finds the path the code assigns to `access` (a string literal in `src/` or the compiled
  `bin/`/`dist/`), proposes the data-folder file otherwise, or takes the path as an argument. Passwords are typed hidden and stored as hashes, and the result is
  checked with the service's own validator. The file is watched, and changes apply
  within a second, without a restart or a redeploy:

  ```jsonc
  { "monitor": [ { "login": "ops", "password": "scrypt$…", "role": "admin" } ],
    "documentation": [ { "login": "partner", "password": "…" } ] }
  ```

  - **Revocation.** Removing a user or changing their password or `totpSecret` ends their open sessions
    immediately. A role change applies to the next request.
  - **Bad edits are ignored.** If the file is invalid (broken JSON, unknown role, duplicate login, an empty address in
    `monitorAllowedIps`), the change is ignored and the previous access stays in force. The reason is logged.
  - **Location and permissions.** Keep the file outside the deploy folders and `chmod 600` it. A warning
    is logged if other users can read it.
- **Restrict by address.** `monitorAllowedIps` in `access` (inline or in `access.json`) limits every
  `sm/*` request to the given IPs and CIDR subnets, the page and sign-in included. A session token
  taken elsewhere is therefore useless outside those addresses too:

  ```jsonc
  { "monitor": [ … ], "monitorAllowedIps": ["10.8.0.0/24", "203.0.113.7"] }
  ```

  Other addresses get `403`. Changes in `access.json` apply without a restart, and an invalid entry
  rejects the change. Behind nginx, pass `X-Real-IP` (see [`trustedProxies`](#options-reference)),
  otherwise every request appears to come from `127.0.0.1`.
- **Block addresses.** Admins can block an address or a subnet from the threats page, permanently or
  for a number of hours. See [IP blocking](#ip-blocking).
- **If you set `monitorAuthDir`, keep it outside the deploy folders.** Otherwise a deploy wipes the
  enrollments and everyone has to enroll again. By default they are in `~/.bmfk/<project>/`.

**On a phone.** The monitor installs as an app (PWA): *Add to Home Screen* in Safari, *Install app* in
Chrome; on a computer too. On a narrow screen, or with `?view=mobile`, it shows the essentials without
logs: version, uptime and slot, open [health alerts](#health-alerts), requests and server errors per minute,
latency p95, CPU, memory, event loop delay, database pools, and the last hour of each. `?view=full` opens
the whole console. Only the page itself is cached for an offline start; API answers never are.

**On a TV.** `<baseEndPoint>sm/html?view=tv` shows the alerts at all times and turns through *Now*,
*Traffic* and *Resources* every 15 s. The TV is paired instead of signing in: it shows a code and a QR code;
an admin scans the QR with a signed-in phone, or enters the code under *Settings → Devices*. The TV then
holds a token of its own:

- dashboard only (what the `analytic` role sees), for 30 days; revoked at once under *Settings → Devices*,
  and invalid as soon as the admin who approved it loses the `admin` role;
- kept on the server as a hash in `monitor-devices.json` (data folder); a code is valid for 10 minutes and
  works once; `monitorAllowedIps` applies.

**Face ID and Touch ID.** A passkey (Face ID, Touch ID, Windows Hello, a phone's screen lock) can replace the
2FA code at sign-in; the login and password are still asked. Add one under *Settings → Face ID / passkeys*
while signed in, with a fresh 2FA code (an open session alone can't add a second factor). The authenticator
app keeps working. Passkeys need the monitor on https (or `localhost`) and the page's address to match the
`Host` header (behind nginx: `proxy_set_header Host $host;`). The server keeps public keys only, in
`monitor-passkeys.json`; remove a lost device's passkey there or in Settings.

**Other services.** *Settings → Hosts* (and *Other services* on the sign-in screen) keeps a list of other
services' monitors in this browser. Opening one goes to that service's own monitor page, with its own users
and 2FA.

**From the deployer's hub.** Users of the [deployer hub](#deployer-hub) open the monitor without signing in
again: a one-time ticket from the app's control socket gives a session `deployer:<login>` as admin, for at
most 1 hour, even when the app has no monitor users. Such a session can't
add passkeys, pair a TV or restart the process.

---

## Health alerts

The service watches its own health and raises an alert when something goes wrong: once when the problem
starts, once when it is over. The app gets every alert as a signal, and the deployer sends them to Telegram
and the project's emails.

| Alert | Opens when | Resolves when |
|---|---|---|
| `cpu` | the process uses 90 % of a core or more, averaged over 5 min | the 5-min average is below that again, for 5 min |
| `memory` | 90 % or more, averaged over 2 min, of: the V8 heap limit, the process's memory limit (systemd `memory_max`, a container), the server's memory | below again, for 2 min |
| `traffic` | the last 10 min had half the requests of the 10 min before, or fewer (and those had at least 100) | the last 10 min are back above half of the traffic before the drop |
| `db-down:<id>` | the newest attempt to reach the database failed, and no query has succeeded for 30 s | a query succeeds, and none fails to connect for 60 s |
| `db-pool:<id>` | every connection of the pool is busy for 30 s | a connection is free, for 60 s |
| `db-slow:<id>` | 5 queries took 1000 ms or more within 5 min | no such query within 5 min |
| `threats` | a client probes the API at the threat monitor's high level | no client at that level, for 10 min |

- **Traffic** is counted after two whole windows since the start, only in the live slot: a blue-green
  standby gets no traffic on purpose, and a switch starts the count again. Health checks are not counted.
- **Databases** are those of `DBService` (MySQL), each by its `id`.
- **Nothing is blocked or restarted.** An alert only tells; what to do is the app's choice.

```ts
import { S_ALERT, Alerts } from "@bmfk/api";

S_ALERT.subscribe(a => {
  if (a.kind === "db-down") a.state === "open" ? queue.pause() : queue.resume();
  if (a.kind === "memory" && a.state === "open") cache.clear();
});

Alerts.list();   // the alerts open now
```

Every event has `id`, `kind`, `subject` (the database id), `state` (`"open"` or `"resolved"`), `severity`
(`"warning"`, or `"critical"` for `memory` and `db-down`), a one-line `text`, the measured `value` and its
`threshold`, `since` (when the problem started) and `at`. The log gets a line per event: `ALERT open cpu: …`.

**Settings**, every field optional; `false` turns one check off (`traffic: false` for a service that is
quiet at night), `alerts: false` all of them. A value out of range stops the start with the reason. A
service with little traffic swings by half on its own: set `minRequests` to what a normal 10 minutes has at
the quietest hour you still care about.

```ts
getDefaultOptions({
  alerts: {
    cpu: { percent: 90, minutes: 5 },
    memory: { percent: 90, minutes: 2 },
    traffic: { windowMinutes: 10, dropPercent: 50, minRequests: 100 },
    db: { slowQueryMs: 1000, slowQueries: 5, minutes: 5, busySeconds: 30 },
    threats: true,
  },
});
```

**Notifications.** The deployer reads the alerts of each project it runs (under systemd or pm2) over the
[control channel](#control-channel) every 15 seconds, so the app needs no address, token or outgoing
connection for them. It needs `"watchdog": true` in `setup.json`, which `bmfk deployer-init` writes.

- **Where:** the Telegram chat of `setup.json` and the project's `email` list (through `notifier`).
- **What:** `⚠️ shop — alert: CPU 97% of a core for 5 min (threshold 90%)`, and later
  `✅ shop — resolved: CPU back to 35%`. A blue-green slot is named: `shop-blue`.
- **No floods.** One message when an alert opens and one when it resolves. An alert that opens again within
  15 minutes of the last message about it waits; if it is still open after the 15 minutes, one
  `alert again` is sent, and if it resolved meanwhile, nothing.
- **Restarts.** When the app restarts, the alerts its old process had open are reported resolved with
  "the process restarted"; a crash itself is reported by the [crash reports](#bmfk-ps).

---

## IP blocking

Blocked addresses get a `403` on every request, whether HTTP, WebSocket, the monitor or the
documentation:

```json
{ "error": { "code": 403, "message": "Access from your address is blocked", "httpStatus": 403 } }
```

The check runs first, before body parsing, CORS and the interceptor, so a blocked client costs almost
nothing. The list is `~/.bmfk/<project>/blocked-ips.json` (see [Data folder](#data-folder)), outside
the code, so deploys and restores never touch it, and shared by both blue-green slots. It is re-read
on change.

The format:

```jsonc
[
  { "ip": "203.0.113.7", "reason": "credential stuffing", "until": "2026-12-01T00:00:00Z" },
  { "ip": "198.51.100.0/24", "reason": "scanner" }        // no "until" → permanent
]
```

- **How to edit.** Edit the file by hand, or block and unblock from the monitor (`sm/block`,
  `sm/unblock`; `admin` role). The monitor records who blocked and when. The threats page marks
  addresses that are already blocked.
- **Expiry.** Entries past `until` stop applying by themselves.
- **Invalid edits.** An invalid file is ignored, and the previous list stays in force.
- **Reasons stay private.** `reason` is shown only in the monitor, never to the client.
- **Safety rules.** Loopback is never blocked, so a proxy without `X-Real-IP` can't take the service
  down. An admin can't block their own address from the monitor.
- **Options.** `blockedIps: { file, message }` sets another location or the text of the error;
  `blockedIps: false` turns blocking off.

Blocking in the service suits targeted cases: a particular attacker or a scanner subnet. To stop a
flood, block at nginx or with fail2ban, where requests are dropped before they reach Node.

---

## Authentication

The library protects four things, each in its own way:

| What | Who uses it | How they sign in |
|---|---|---|
| Your API endpoints | your users and clients | your [interceptor](#interceptors-authentication) |
| Monitor (`sm/*`) | your operations team | password + mandatory TOTP 2FA (or a passkey in its place), then a session token; a paired TV gets a dashboard-only token |
| Documentation (`doc/*`) | developers and partners | password + mandatory TOTP 2FA, then a session token |
| Deployer (`pckg/*`) | CI and developers | Ed25519 signature of a `setup.json` user with `can_deploy` + project token |
| Deploy review (`review/*`) | `setup.json` users with `can_review` | personal emailed link + login, password and TOTP 2FA |
| Deployer hub (`hub/*`) | `setup.json` users with `hub_access` | login, password and TOTP 2FA (the same enrollment as the review page) or a passkey |

The library doesn't manage the users of your application. That's the job of your interceptor and
database. The rest of this section is about the built-in consoles.

### 1. Generate a password hash

Monitor and deployer configs store a salted scrypt hash, never the password itself. Run the
command on any machine with the package installed:

```text
$ npx bmfk hash-password

Hash a password  (access.json monitor users, setup.json users)
Login: ops
Password:                      ← typed input is not shown
Repeat password:

✓ Put this in the config instead of the plain password:

  { "login": "ops", "password": "scrypt$16384$8$1$Rkps…$zrwU…" }
```

- **The same hash** goes into a monitor user in `access.json` and a deployer `setup.json` user (the review
  page and the hub). Deploys never use a password: they are signed with a key.
- **Interactive only.** The password is never accepted as an argument, so it doesn't end up in shell
  history or `ps`. Without a terminal (in CI, for example), the command refuses to run.
- **Password policy.** The minimum length is 12 characters, checked by the command.
- **Salting.** Every run gives a different hash for the same password. All of them are valid.
- **Plain text is refused.** A password stored in plain text is rejected at login with the same answer
  as a wrong password. The server log says why, and a startup error names the affected logins.

Put the result into `access.monitor` (inline or in an `access.json` file) and add a role:

```ts
access: {
  monitor: [{ login: "ops", password: "scrypt$16384$8$1$…", role: "admin" }],
},
projectName: "my-service",              // shown in the authenticator app
monitorAuthDir: "/var/lib/my-service",  // where 2FA enrollments are stored; outside deploy folders
```

### 2. Sign in to the monitor

Open `<baseEndPoint>sm/html` in a browser. The page runs this flow for you. The same flow over the API:

**Step 1. Log in.**

```http
POST /api/sm/login
{ "login": "ops", "password": "…" }
```

**On the first login,** 2FA isn't set up yet, so the response contains an enrollment instead of a
session:

```jsonc
{ "data": {
    "enrollmentRequired": true,
    "enrollmentToken": "…",              // valid for 10 minutes
    "secret": "JBSWY3DPEHPK3PXP",        // for manual entry
    "otpauthUri": "otpauth://totp/my-service:ops?secret=…&issuer=my-service",
    "expiresInMs": 600000 } }
```

**Step 2. Enroll the authenticator (first login only).** Scan `otpauthUri` as a QR code with Google
Authenticator, 1Password, Authy or a similar app, then confirm with the current code:

```http
POST /api/sm/enroll2fa
{ "enrollmentToken": "…", "totp": "123456" }
```

The secret is saved only after a correct code, and the response is already a session (see step 3).

**On later logins,** send the code from the app with the password:

```http
POST /api/sm/login
{ "login": "ops", "password": "…", "totp": "123456" }
```

```jsonc
{ "data": { "token": "…", "login": "ops", "role": "admin",
            "capabilities": ["dashboard", "logs", "admin"],
            "idleTimeoutMs": 900000, "maxLifetimeMs": 28800000, "twoFactor": true } }
```

**Step 3. Call the monitor with the session token.**

```http
POST /api/sm/procinfo
Authorization: Bearer <token>
```

**How sessions behave:**

- **Lifetime.** A session ends after 15 minutes without requests, or after 8 hours in any case.
  `POST sm/logout` ends it at once.
- **Lockout.** 10 failed attempts lock the login for 30 minutes, from any address (PCI DSS 8.3.4), and 50 from one
  address (an IPv6 /64) lock that address. An attempt counts before its password is checked, so many at once get no
  more tries than one after another. Anyone who reaches the sign-in can lock a login, so keep it behind
  `monitorAllowedIps`. A failed sign-in gets one answer, after the same time, whatever was wrong and whether the login
  exists; the log says what.
- **Codes inside a session** (a new passkey, a restart) count the same way, and the last wrong one ends the session.
- **A flood of sign-ins** can't hold up the service: two passwords are checked at a time and 50 wait; the rest are told
  to try again in a few seconds, and that attempt doesn't count.
- **Revocation.** Removing a user from `access`, or changing their password or 2FA secret, ends their sessions
  immediately.
- **Restart.** `sm/restart` asks for the password and the TOTP code again, even within a valid session.
- **Errors.** `401` means sign in again; `403` means the role doesn't allow this section.

### 3. Reset a user's 2FA (lost phone)

Re-enrolling through the API is impossible on purpose. Otherwise anyone who learned the password
could attach their own authenticator. To reset:

1. Open `~/.bmfk/<project>/monitor-2fa.json` on the server (with `monitorAuthDir` set:
   `<monitorAuthDir>/monitor-2fa.<projectName>.json`).
2. Delete the user's entry under `projects.<projectName>.users.<login>`.
3. Open a new set-up window: `npx bmfk access-config` → `o`.

No restart is needed. The file is watched like `access.json`: within a second the user's sessions
end, and their next login within the window shows a new QR code. Deleting the whole file resets 2FA for every user of
the project in the same way. A broken file (invalid JSON) is ignored, and the current enrollments
stay in force.

> A deleted enrollment means the next person who knows the password enrolls their own
> authenticator. Reset 2FA only after confirming who is asking, and preferably change the password
> at the same time.

Alternatively, set a known base32 secret directly in the config with `totpSecret`. It takes
precedence over the stored enrollment, but it is plain text in that file: better leave it out.

### 4. 2FA secrets on the disk

The server needs each TOTP secret itself, not a hash of it, so the stores hold them encrypted (PCI DSS 8.3.2):
AES-256-GCM, each bound to its login. This covers the monitor, the documentation, the hub and the review page.

- **The key** is `2fa.key` next to the store (`~/.bmfk/<project>/` for an app, `.review/` in the projects folder for the
  deployer), made at the first enrollment with `0600`. To keep it elsewhere, name a file in `BMFK_2FA_KEY_FILE` (for a
  project: `systemd.env` in its config): 32 random bytes in base64, `openssl rand -base64 32`.
- **Back it up, but not together with the store:** whoever has both has the secrets. Without the key nobody signs in with
  2FA. That is said in the log and never taken for "no 2FA yet", so losing it doesn't let anyone enroll.
- **Secrets from before 1.7.1** stay as they are, with a warning at every start, because an older version in the other slot
  can't read encrypted ones. Once every app and the deployer run 1.7.1 or later: `npx bmfk encrypt-2fa`. Nobody enrolls
  again and nobody is signed out; `--decrypt` is the way back.

### 5. Documentation

Users in `access.documentation` sign in on `<baseEndPoint>doc/html` the way monitor users do: the
password is stored as a hash (`npx bmfk access-config` or `hash-password`), a second factor is set up at
the first sign-in, a session ends after 15 minutes idle and 8 hours at most, and 10 failed sign-ins lock
the account for 30 minutes. `doc/json` answers only with a session token (`Authorization: Bearer
<token>` from `doc/login`). Use `endpoints` to limit what a user sees.

Documentation sessions and monitor sessions are separate: one never opens the other. 2FA enrollments of
documentation users are kept in the same file as the monitor's, under `doc:<login>` — to reset a
partner's 2FA, remove `doc:<login>` from it (see above).

### 6. Deployer

- **Server.** `setup.json` has one entry per person: `public_key` and `can_deploy` to deploy, a password hash
  for the review page and the hub. It holds no secret that deploys. Each project's `deployers` names who may
  deploy it; nobody else can.
- **Addresses.** `allowed_ips` in `setup.json` limits which addresses can use the deployer at all.
- **Client.** The deploying machine keeps the login and the private key in `deploy.json`
  (`npx bmfk deploy-key deploy.json`). The file can deploy on its own: never share it or commit it.
- **What goes over the wire.** `Authorization: Signature kid=…, ts=…, nonce=…, digest=…, sig=…`. The
  signature is good for one request and five minutes, and covers the project, the fields and the
  archive. Unsigned requests are refused.
- **Project token.** Deploying, switching and restoring also require the project's own `token`. The
  project config on the server holds only its hash. Run `npx bmfk project-token`: it prints a new
  random token for `deploy.json` and its hash for the project config. To keep an existing token, run
  `npx bmfk project-token --hash`. A token stored in plain text is refused like a wrong token. The
  server log says why, and a startup error names the affected projects.

---

## WebSocket server

The WebSocket server shares the HTTP port. It listens on `baseEndPoint + endpoint`, for example
`wss://api.example.com/api/v1/ws`:

```ts
getDefaultOptions({
  websocketServer: {
    endpoint: "ws",                 // default "ws"
    authTimeoutMs: 10_000,          // the client must authorize within this time
    onAuthorize: async (connection, message) => {
      // `message` is the client's FIRST message, parsed JSON
      const user = await sessions.find(message?.token);
      return user ?? false;         // false / null → close 4401; an object → connection.auth
    },
    maxPayload: 256 * 1024,         // bytes per message → close 1009
    maxMessagesPerSecond: 20,       // per connection   → close 1008
    maxConnections: 1000,           // total           → HTTP 503
    maxConnectionsPerIp: 50,        // per client IP   → HTTP 429
  },
});
```

```ts
import { S_WS_ON_CONNECTED, S_WS_ON_MESSAGE, S_WS_ON_CLOSE, REQ_WS_SERVER } from "@bmfk/api";

S_WS_ON_CONNECTED.subscribe(conn => conn.send({ hello: conn.auth.name }));
S_WS_ON_MESSAGE.subscribe(({ connection, message }) => { /* … */ });
S_WS_ON_CLOSE.subscribe(conn => { /* … */ });

const ws = await REQ_WS_SERVER.request();
ws?.broadcast({ event: "price" }, c => c.auth.plan === "pro");
```

The client sends credentials as its **first message**, not in the URL, so tokens don't end up in proxy
access logs:

```js
const socket = new WebSocket("wss://api.example.com/api/v1/ws");
socket.onopen = () => socket.send(JSON.stringify({ token }));
```

How connections are handled:

- **Authorization.** Messages sent while authorization is being checked are dropped. A connection that
  doesn't authorize within `authTimeoutMs` is closed with code 4408. This also applies when
  `onAuthorize` itself is too slow.
- **Origin check.** The browser `Origin` is checked as for HTTP (same-origin or `corsHostWhiteList`). This
  prevents cross-site WebSocket hijacking.
- **`onAuthorize` is required.** A server without it does not start, unless `public: true` says on purpose
  that every connection is accepted (a warning is logged at startup).

---

## Deployer and CLI

The deployer is an `APIService` running on the target server with the `deployer` option. It receives a
build, unpacks it, installs dependencies, writes the configuration and starts the process — as a systemd
user unit or in pm2, see [Processes](#processes-systemd-or-pm2).

The CLI is `bmfk` (`npx bmfk <command>`, or just `bmfk` after `npm i -g @bmfk/api`, like pm2).

**Step by step** — installing, where the files are, working as the deployer's user, updating, stopping and
starting, and what to do when something goes wrong: https://bmfk.net/docs/deployer-guide.

**On the server**, like pm2: install it globally as the user it will run as, and set it up. It runs as that user.

```bash
npm i -g @bmfk/api        # no write access to npm's global folder? npm config set prefix ~/.npm-global
bmfk deployer-init
```

The deployer has no folder of its own: its settings (`deployer.json`) and `setup.json` live in
`~/.bmfk/bmfk-deployer`, and its systemd unit runs the installed package. To update it and restart the deployer onto
the new version: `bmfk update`. An admin works with a deployer of another user through `bmfk --as <user> …`
(sudo): `bmfk --as bmfk ps list`, `bmfk --as bmfk setup-config`, `bmfk --as bmfk update`.

**On a fresh server**, as an admin (Node.js 24+ installed for the whole system, not with nvm), one command makes
a user of its own for it first:

```bash
sudo npx @bmfk/api deployer-init
```

With sudo it does first what only root can, shows it as commands and asks before running them:

- **the deployer's user** (`bmfk` by default): no password, no sudo, `loginctl enable-linger`;
- **the deploy roots** (`/var/node`), owned by it;
- **its SSH keys:** copied from the admin's `authorized_keys` or pasted. The key pair is made on your
  computer (`ssh-keygen -t ed25519`), never on the server;
- **npm's global folder in its home** (`~/.npm-global`), so it installs and updates without sudo;
- **nginx**, when installed: a folder of root's for the projects' configs (`/etc/nginx/node-projects`, included from
  `conf.d`), the script the deployer changes it with, and a sudoers rule for that script and `systemctl reload nginx`
  (checked with `visudo`). Blue-green switches need it; see [nginx and root](#nginx-and-root);
- **the journal's rotation**: kept on disk, a file at most 100 MB and one a day, 2 GB and 90 days in all (asked;
  `/etc/systemd/journald.conf.d/50-bmfk.conf`). Shipping the logs off the server: [the deployer guide](https://bmfk.net/docs/deployer-guide).

Then, as that user (`runuser`, not ssh), it runs `npm i -g @bmfk/api` and `bmfk deployer-init`, with the roots,
the nginx folder and the reload command already filled in. It writes the deployer's nginx site, reloads nginx,
and at the end runs `certbot --nginx` for its domain. Run again, it adds only what is missing. Root writes into
the user's home only through real folders (no symlinks).

A deployer with a folder of its own (`bin/Main.js`, from before 1.5.2) keeps working: `deployer-init` run in that
folder, or given one, sets it up there as before.

It checks Node, systemd's user manager, pm2 and the data folder (`~/.bmfk`), warns
when the user is in `sudo` or `wheel`, asks how to run
the deployer, the port, the folders, the first users and what each may do (deploy with a public key, review,
open the [hub](#deployer-hub) — all optional, they can wait; `npx bmfk deploy-key deploy.json` on the machine
that deploys keeps the private key in `deploy.json` and prints the public one; later `bmfk setup-config` → `1`
adds a user), the addresses allowed to deploy and to open the hub, the deployer's public `https://` address (for `review_url`) and an optional
Telegram chat. It writes `deployer.json` and `setup.json` (mode `600`), and prints the nginx block — `pckg/`
with `client_max_body_size` matching the archive limit, `review/` and `hub/` — and the next commands. It
asks before replacing anything. A busy port is explained — the process, its user and folder, how it runs — and an old
deployer can be stopped for good from there (its unit disabled and removed, or `pm2 delete`); its data stays.

- **On Linux the deployer runs as a systemd user unit** by default, `bmfk-deployer.service`: the wizard
  writes, enables and starts it, then runs `bmfk ps startup` to check the start at boot. pm2 is not needed
  then.
- **With pm2** (on request, or where systemd's user manager isn't reachable) it writes
  `ecosystem.config.cjs` instead.

What it writes is an ordinary service:

```ts
getDefaultOptions({
  port: 9915,
  host: "127.0.0.1",                              // nginx on this machine proxies to it
  fileLimit: 100 * 1024 * 1024,                   // the largest deploy archive
  deployer: {
    projects_path: "/home/deploy/.bmfk/bmfk-deployer/projects",   // one JSON config per project
    setup_path: "/home/deploy/.bmfk/bmfk-deployer/setup",         // the folder that holds setup.json
  },
});
```

`setup.json` has **one entry per person**; what they may do is a flag, and what each right needs sits next to it:

| Flag | Needs | Gives |
|---|---|---|
| `can_deploy` | `public_key` | deploy, switch, restore, status and history — of the projects that list the user in `deployers` |
| `can_review` | `password`, `email` | approve or decline uploads — of the projects that list the user in `reviewers` |
| `hub_access` | `password` | the [hub](#deployer-hub): every project, its monitor as admin |

**Deploys are signed, only.** `npx bmfk deploy-key deploy.json` in the project writes an Ed25519 private key
into `deploy.json` and prints the public key for the user's `public_key`. A captured request can't be replayed
or changed, the signature covers the archive's sha256, and the deployer stores no secret that deploys; unsigned
requests are refused. The project token is still required on top, so a deploy always proves which project it is
meant for. The password (a hash from `npx bmfk hash-password`) signs the person in to the review page and the
hub, with one 2FA for both. The easiest way to manage users is `npx bmfk setup-config <folder>`, a menu that
hashes passwords for you. When sign-in fails, the deployer logs why (unknown login, no `can_deploy`, unsigned
request, a bad signature), while the client only gets `Unauthorized`. A `setup.json` from before 1.5
(`reviewers`, `operators`, `publicKey`, `require_signature`) stops the deployer with the command that converts
it: `npx bmfk migrate-configs <folder>`.

```jsonc
{
  "users": [
    { "login": "ci", "public_key": "MCowBQYDK2VwAyEA…",                 // from npx bmfk deploy-key
      "can_deploy": true, "can_review": false, "hub_access": false },
    { "login": "igor", "public_key": "MCowBQYDK2VwAyEA…", "password": "scrypt$16384$8$1$…", "email": "igor@example.com",
      "can_deploy": true, "can_review": true, "hub_access": true }
  ],
  "allowed_ips": ["203.0.113.7", "10.8.0.0/24"],  // who may deploy; IPs and CIDR subnets, IPv4/IPv6
  "hub_allowed_ips": ["10.8.0.0/24"],             // optional: who may open the hub
  "deploy_roots": ["/var/node", "/var/www"],      // where projects may go; required — the deployer doesn't start without it
  "nginx_dirs": ["/etc/nginx/node-projects"],     // the folder of the projects' nginx files: root's, see below
  "secrets_roots": ["/etc/node-secrets"],         // where secrets files may go besides the data folder
  "switch_commands": ["/usr/bin/sudo -n /usr/bin/systemctl reload nginx"],  // what may run after a blue-green switch
  "watchdog": true,                               // crash, readiness and health alerts of the projects
  "review_url": "https://deployer.example.com/api/review/html"  // optional, for deploy review: https only
}
```

`allowed_ips` is checked before the signature, for deploy, activate, status, backups and restore.

**Bounds.** A project's `destination` must be inside one of `deploy_roots` (not the root itself),
`nginx.config_dir` one of `nginx_dirs`, `secrets.dir`/`secrets.file` inside `secrets_roots`, and
`bluegreen.on_switch` one of `switch_commands` word for word. Paths are compared after resolving symlinks;
projects can't overlap each other or the deployer's folders; system folders can't be roots. Checked at start,
on every deploy, switch and restore (`403`), in the hub, `project-config` and `approve`. `setup-config` → `b`
sets them; `migrate-configs` takes them from your projects for you to check.

**Two more rights:** `can_admin` (needs `hub_access`) proposes new projects
and users in the hub; `can_approve` approves them on the server: `npx bmfk approve` in the deployer's folder asks
your login and 2FA code, shows each proposal with what the deployer would refuse, asks for the config values
(never sent from the browser) and applies or declines it. Nobody approves their own proposal or a change of their own user;
`can_admin`/`can_approve` can be proposed like other rights (the first approver is set in the file). Proposals wait in `<projects_path>/.pending/` (`600`, never
read by the deployer) for at most 14 days; every decision goes to the deploy journal.

**Telegram.** With `telegram` in `setup.json` the deployer posts one message per event to a chat: deploy
done, a failed step (backup, unpack, migrate, start, nginx, liveness), switch and rollback, restore, a deploy
waiting for review and the review's outcome, readiness lost and back, crashes of processes under systemd
and the apps' [health alerts](#health-alerts). Readiness, crashes and alerts need `"watchdog": true` in
`setup.json` (`deployer-init` writes it). The message names the project, the
status, the user and the server — never a review link (those are personal) and never config values.

```jsonc
"telegram": { "bot": "<token from @BotFather>", "chat": "-100…", "topic": 12 }   // topic: optional, a forum topic
```

The bot must be a member of the chat. The token is a secret: keep `setup.json` at `600`, and if the token
leaks, revoke it in @BotFather. It is sent only to `api.telegram.org` and never written to logs or the
monitor's journal. Changes apply without a restart; a failed send is logged and never stops a deploy.

Other addresses get `403`. Without the list the deployer accepts any address, and a warning is logged.
`setup.json` is reloaded on change, so the list can be edited without a restart. An invalid entry
rejects the whole change, and the previous setup stays in force.

> **Behind nginx,** pass the real client address: `proxy_set_header X-Real-IP $remote_addr;`. Without
> it, every request appears to come from `127.0.0.1`. Never add `127.0.0.1` to `allowed_ips` on a
> deployer behind a proxy on the same host: that would let every request through.

A project config (`projects_path/<name>.json`). The easiest way to make one is `npx bmfk project-config`
in the deployer's folder: it asks for everything below, generates the token, takes config values as
hidden input, checks the result against the deployer's schema, and saves the project config into the
deployer's projects folder and a matching `deploy.json`, both with permissions `600`. It lists the users of
the deployer's `setup.json` who may deploy and review, to pick by number. The config generator
on the site, [bmfk.net/configure](https://bmfk.net/configure), makes the same files in the browser. On the server the
same questions are also a form: `bmfk ps monit` → `5` → `F7`; `F4` there changes the chosen project: only what you
change in the form is changed in its file.

```jsonc
{
  "name": "my-service",
  "destination": "/var/node/my-service",
  "token": "scrypt$16384$8$1$…",   // hash of the project token: npx bmfk project-token
  "unpack": true, "install": true,
  "runner": "systemd",  // or "pm2", or "none" for files only: see Processes
  "backup": true,     // copy the current version aside before each deploy (see Backups)
  "migrate": false,   // run `npm run migrate` before the process starts
  "omitDev": false,   // true: install without devDependencies (npm ci --omit=dev)
  "config": { "DB_HOST": "…" },  // substituted into the shipped config placeholders _{{DB_HOST}}_
  "deployers": ["ci", "igor"],     // who may deploy, switch and restore it: setup.json users with can_deploy; nobody else
  "allowed_ips": ["10.8.0.0/24"]  // optional: only from these addresses, on top of setup.json allowed_ips
}
```

Requests for the project from other users or addresses get `403`, with the reason in the log; `status`, `history` and
`backups` show only the projects the user may deploy (without their status tokens); a project without
`deployers` can't be deployed by anyone. Logins that aren't users with `can_deploy` and address lists that don't
parse are reported at start; a broken address list refuses everything. `reviewers` (and `review`) make uploads
wait for approval, see [Deploy review](#deploy-review). A config from before 1.5 (`users`, `review.reviewers`)
is ignored, with the command that converts it in the log: `npx bmfk migrate-configs <folder>`.

The `name` becomes the deployed `package.json` name, the data folder `~/.bmfk/<name>` and part of the
state, backup, unit and secrets file names. So it is restricted: lowercase letters, digits, `.`, `_` and `-`,
starting with a letter or digit, up to 100 characters — for example `api.gateway.example.com`. A
project config with any other name is ignored, with an error in the deployer's log;
`bmfk migrate-configs` lists such configs too.

The deployer reads every `*.json` in the folder that has a `name`; not `shop.json.bak`, nor files that start with a dot. A
file that can't be read (a typo, a half-written save) leaves its project with the config it had and doesn't touch the
others. When two files have the same `name`, `<name>.json` counts, or neither. All of it is in the log.

#### nginx and root

nginx reads its configs as root: whoever can write one and have it loaded can become root, and every project runs as the
deployer's user. So the folder in `nginx_dirs` is root's, and the deployer changes it only through a script of root's,
`/usr/local/sbin/bmfk-nginx-<user>`: a site for a domain, the local port its traffic goes to, `nginx -t`, a reload. When
nginx refuses, everything is put back as it was. A site that is there is never changed: edit it with sudo, then
`sudo nginx -t && sudo systemctl reload nginx`.

On a server set up before 1.7.1 the folder still belongs to the deployer's user. Run **`sudo npx @bmfk/api nginx-init`**
there once: it lists the files root didn't write, shows every command and asks first. Until then the deployer works as
before and warns about it at its start. Do two deployers share the folder? Run it for the user of each: once the folder is
root's, a deployer without the script can't switch its projects.

#### Deploy journal

Every deploy, upload for review, review decision, switch, rollback and restore is written down — who, from
which address, when, the outcome or the error, the slot, the deployed version, the archive's SHA-256 and the
duration — and every project config change: added, removed, and the names of the changed settings and config
keys (never values). One JSON line per event in `<projects_path>/.audit/deploys-YYYY-MM.jsonl` (mode `600`),
append-only; months older than the last three are gzipped and kept. Read it with `bmfk history` (`--all`: every project you may deploy;
`-n 100`), on the **Deploys** page of the deployer's monitor (roles `it`, `admin`) or in the
[hub](#deployer-hub). Ship `.audit/` to a central log store as well (PCI DSS 10.3.3).

#### Keeping secrets out of the deployed code

By default, `config` values are written into the shipped files in place of `_{{KEY}}_`. That puts
passwords into the code, into both blue-green slots and into every backup. Add `secrets` to the project
config to avoid this:

```jsonc
"secrets": {}                                   // "secrets_dir" from setup.json, else ~/.bmfk/<project>/secrets[-<slot>].json
"secrets": { "dir": "/etc/node-secrets" }       // → /etc/node-secrets/<project>[-<slot>].json
"secrets": { "file": "/etc/node-secrets/my.json" }
```

The deployer writes the values (merged for the slot) into that file, with permissions `600` and
outside the deploy folder, and rewrites each quoted placeholder in `.js` files as a read of the file:

```js
DB_PASSWORD: "_{{db_password}}_"            // in the archive
DB_PASSWORD: (function(k){ … reads /etc/node-secrets/my-blue.json … })("db_password")   // on the server
```

- **No code changes.** The application gets exactly the strings it got before, so `parseInt("_{{port}}_")`
  still works. The file is read once per process.
- **Restarts.** Restarts, `migrate` and pm2 cluster workers keep working, because the file stays in place.
- **Backups and restore.** Backups and archives contain only the file path. A restored version reads
  the current values instead of the ones from its deploy.
- **Missing key.** If a key is missing from the file, the start fails with a clear error instead of
  running with a placeholder.
- **Same user.** The secrets file belongs to the deployer's user and is readable only by it. The app runs
  as that same user, as a systemd user unit or through pm2 started by the deployer. A project whose pm2
  attributes switch the
  user (`--uid`, `--gid`) is refused before anything changes, since the app couldn't read the file.
  The file is also read back before the app is started.
- **Start with a blue-green project.** If the new version fails to start, the inactive slot fails and
  traffic stays on the old one until you `activate`.
- **What can't read the file stops the deploy.** A value is never written into the code instead: a placeholder in a
  `.json` or `.env` file, without quotes, or in a template with `${…}` ends the deploy with code 68 and the file's name;
  an ES-module project (`"type": "module"`) with code 67. The app is not started then.

**In your project**, create `deploy.json` or a `deploy/` folder with one or more configs. Keep it out of
git: it holds credentials.

```jsonc
{
  "name": "my-service",
  "host": "https://deployer.example.com/api/pckg/add",
  "token": "<project token, printed by npx bmfk project-token>",
  "username": "ci",
  "privateKey": "<from npx bmfk deploy-key>",   // or "password": "<your password>"
  "includes": ["certs", { "src": "assets/logo.png", "dest": "bin/logo.png" }],
  "excludes": ["*.map"],
  "bundle": true,         // optional, see below
  "versionBump": false    // optional: keep package.json "version" (default: patch + 1 on every deploy)
}
```

**`"bundle": true`** ships the app's own code as one file instead of the tsc tree in `./bin`. It needs the
bundler in the project: `npm i -D esbuild @babel/parser` (they are optional, so servers don't install them). esbuild
bundles `src/` into the file package.json `"main"` points to (the one the deployer starts, e.g. `bin/Main.js`).
Every package stays a plain `require()`, and the server still runs `npm ci` as usual. Everything else in
`./bin` (html, json, workers) ships as it is, so the slot keeps the same layout and `__dirname` in the
entry file is still `bin/`. `./bin` itself is not changed.

- The entry is derived from `"main"`: `bin/Main.js` → `src/Main.ts`. Override with
  `"bundle": { "entry": "src/Main.ts" }`.
- A `bin/Main.js.map` ships alongside (line mappings only, no source code). The deployer then starts the
  process with `--enable-source-maps` automatically, so stack traces point at the original `src/` lines
  even when the code is one minified file. (If the project ships its own `ecosystem.config.js`, the
  deployer can't edit it and instead logs a reminder to add `node_args: "--enable-source-maps"` yourself.)
  Turn the map off with `"sourcemap": false`; an `excludes` pattern like `*.map` drops it too, and then
  the flag isn't added.
- `"bundle": { "minify": true }` strips comments, renames local variables and collapses whitespace. It
  costs nothing at runtime and makes the shipped file hard to read, so a casual `cat` over `./bin` no
  longer reveals the source. It is **not** a secret-hiding measure: string literals (so any value baked
  into the code) stay in clear text, and anyone running as the process user can still read them from the
  runtime. The real fix for credentials in code is a [secrets file](#keeping-secrets-out-of-the-deployed-code);
  protect the files themselves with `"chmod": 700` and a dedicated OS user.
- The deploy warns, but doesn't stop, about code that behaves differently once it's in one file:
  `__dirname` / `__filename` outside the entry (it becomes `bin/`), a value exported by the entry (such
  as `export const __root = __dirname`) read while modules load rather than inside a function (it's not
  set yet), and `.js` files left in `./bin` that are not part of the bundle.

```json
"scripts": {
  "deploy":   "bmfk deploy",
  "activate": "bmfk activate",
  "status":   "bmfk status",
  "backups":  "bmfk backups",
  "restore":  "bmfk restore"
}
```

| Command | What it does |
|---|---|
| `bmfk wizards` | list every interactive wizard below with what it does, and run one |
| `bmfk deployer-init [folder]` | set up a deployer on this server: service, systemd unit or pm2 file, `setup.json`, nginx block; with sudo also its user, roots, SSH keys, nginx folder and reload rule |
| `sudo npx @bmfk/api nginx-init` | a deployer set up before 1.7.1: its nginx configs become root's, see [nginx and root](#nginx-and-root) |
| `bmfk ps …` | the processes under systemd: list, logs, restart, start at boot — see [`bmfk ps`](#bmfk-ps) |
| `bmfk data move [--yes]` | move the data folders from `/var/bmfk` (1.0/1.1) to `~/.bmfk`, see [Data folder](#data-folder) |
| `bmfk encrypt-2fa [file…] [--decrypt] [--yes]` | encrypt the 2FA secrets enrolled before 1.7.1, see [2FA secrets on the disk](#4-2fa-secrets-on-the-disk) |
| `bmfk deploy [config]` | build and upload the project |
| `bmfk activate [config] [blue\|green] [--force]` | switch traffic to a slot (blue-green); `--force`: even if it isn't ready |
| `bmfk status [config]` | active and last deployed slot, recent history |
| `bmfk history [config] [--all] [-n N]` | the deploy journal: who deployed, switched, restored what and when |
| `bmfk backups [config]` | list backups |
| `bmfk restore [config] [backup] [--yes]` | restore a backup |
| `bmfk hash-password` | hash a password for the monitor or a `setup.json` user |
| `bmfk project-token [--hash]` | generate a project token and its hash, or hash an existing token |
| `bmfk project-config` | build a project config for the deployer step by step (plus a `deploy.json` skeleton) |
| `bmfk access-config [file]` | create or edit `access.json`: monitor and documentation users, roles, passwords, allowed addresses |
| `bmfk migrate-configs [folder] [--yes]` | convert `setup.json` and project configs to the 1.5 format; hash plain secrets in them and in `access.json` files |
| `bmfk setup-config [file\|folder]` | edit the deployer's `setup.json`: users and what they may do, keys, passwords, bounds, allowed IPs, the hub's addresses |
| `bmfk approve [folder]` | approve or decline projects and users proposed in the hub (`can_approve` + 2FA) |
| `bmfk deploy-key [deploy.json]` | generate a signing key: private key into `deploy.json`, public key for `setup.json` |
| `bmfk project init [folder] [--name n] [--port p] [--db mysql]` | a new service from the template: `src/Main.ts` wired up, `Config.ts`, an interceptor, an endpoint, `.env`, `tsconfig.json`, `AGENTS.md`; never overwrites a file |
| `bmfk check [folder] [--json] [--strict]` | what goes against the framework in the sources: SQL from request data, secrets, open CORS, an API without an interceptor, public endpoints without a reason; exit code 1 on errors |
| `bmfk mcp [folder]` | an MCP server on stdio for AI assistants: docs of the installed version, the project's endpoints, `check`, validation models; read-only |
| `bmfk agents [folder]` | `AGENTS.md`, `CLAUDE.md` and `.mcp.json` telling AI assistants how to use `@bmfk/api` in the project |
| `bmfk --version` | this `bmfk`'s version, where it is installed (global, project, npx cache), and Node's |
| `bmfk update [--version x.y.z] [--no-restart]` | update the global install and restart this user's deployer onto it (checked by its liveness) |
| `bmfk --as <user> <command> …` | any command as the deployer's user, through sudo, with its own `bmfk` and systemd |

To pass a config path through npm, use `--`: `npm run deploy -- deploy/prod.json`.

`host` and `switch_host` in `deploy.json` must be https. Plain http is accepted only to `localhost` /
`127.0.0.1`, for an SSH tunnel: the request carries the archive and the credentials.

**Safety of the deploy pipeline:**

- Archives are checked before unpacking: absolute paths, `..`, and symlinks that point outside the
  destination are rejected.
- Unsafe destinations are refused: relative paths, the filesystem root, top-level system folders
  (`/var`, `/etc`…), the deployer's own folders, and a folder whose wipe would delete another project.
- Dependencies are installed with `npm ci --ignore-scripts`. `migrate` is the only script the deployer
  runs. With `"omitDev": true` in the project config, devDependencies (TypeScript, test tools, the
  bundler) are not installed on the server at all. Check first that `npm start` and `npm run migrate`
  need nothing from devDependencies — `ts-node` in a migrate script, for example.
- Every deploy, switch and restore needs a deployer user and the project token. Both are stored on
  the server only as hashes.
- `allowed_ips` limits which addresses can reach the deployer at all.
- The deployer's user can't write nginx configs: a script of root's does, see [nginx and root](#nginx-and-root).
- With [deploy review](#deploy-review), uploads wait for approval by reviewers who sign in with a
  password and 2FA.
- With [`systemd.isolate`](#processes-systemd-or-pm2), a project can't read the other projects.

---

## Processes: systemd or pm2

The deployer starts each project after a deploy or a restore. A project config says what runs it:

| `"runner"` | What it does |
|---|---|
| `"systemd"` | a systemd user unit of the deployer's user: starts at boot, restarted when it exits, kept in a filesystem sandbox, logs in the journal |
| `"pm2"` | pm2 |
| `"none"` | nothing is started: a static site |

`"runner"` is required. The choice is per project: one deployer can run both. A config from before 1.5.4 with
`"pm2": true/false` is ignored until `npx bmfk migrate-configs` turns it into `"runner"`.

### systemd

```jsonc
{
  "name": "shop",
  "runner": "systemd",
  "systemd": {                                   // optional, every field too
    "memory_max": "1G",                          // killed and started again above it (MemoryMax)
    "memory_high": "800M",                       // slowed down and pushed to free memory above it; below memory_max
    "stop_timeout": 15,                          // seconds from SIGTERM to SIGKILL, 1–600; default 15
    "node_args": ["--max-old-space-size=768"],   // one "--flag" or "--flag=value" per entry
    "env": { "TZ": "UTC" },                      // extra environment; secrets go to config values, not here
    "sandbox": true,                             // default true, see below
    "isolate": true                              // default false: it can't see the other projects, see below
  }
}
```

The deployer writes `bmfk-<project>.service` (`bmfk-<project>-blue.service` and `-green` for blue-green)
into `~/.config/systemd/user`, enables it and restarts it. A process that is not still running 3 seconds
later fails the deploy. The unit is written again on every deploy and restore, so a change of the
`systemd` block applies with the next deploy.

- **Values are never escaped into the unit.** Anything that would need it — spaces, quotes, `%`, `$`,
  control characters — is refused before anything is written, with the reason in the deploy's answer.
- **The sandbox:** system and home folders read-only, a private `/tmp`, writable only the deploy folder and
  the project's data folder, `NoNewPrivileges`. It needs user namespaces; `bmfk ps startup` checks them and
  warns when AppArmor restricts them. Turn it off (`"sandbox": false`) only where the kernel forbids them. Files of other
  users, root's too, are shown as owned by `nobody`. `bmfk ps show <name>` says whether the running process has the
  sandbox: on systemd older than 254, a unit written before 1.8.0 runs without it until the next deploy.
- **Same user.** The unit runs as the deployer's user, so it reads the
  [secrets file](#keeping-secrets-out-of-the-deployed-code) the deployer wrote. No sudo is involved.
- **Isolation (`"isolate": true`).** The sandbox stops writing outside the project's folders, not reading. All projects run as that one user, so any of them could read the code, the data and
  the secrets of the others. An isolated one can't: the deploy roots, the secrets, the deployer's configs and the home
  folder are empty for it, except its own code, its own data and its own secrets file. It still shares the network
  (ports on localhost), the journal and the right to send signals to the other processes of the user; for a boundary there too, use
  another user or another server. Try it with each project: one that reads a file of another place in those folders
  won't find it. `bmfk ps show` says whether a process is isolated.
- **Data root.** The deployer passes its own data root to the app as `BMFK_DATA_DIR`, so both use one folder
  whatever version of the library the app has.
- **Source maps.** A bundled project with a map is started with `--enable-source-maps`, as under pm2.

**Start at boot.** User units start at boot only when the user has *linger*. Once per server, as an
administrator: `sudo loginctl enable-linger <deployer user>`. `bmfk ps startup` checks everything a start
at boot needs — linger, a journal kept on disk (and its limits), the user's systemd reachable, user namespaces — and prints
the commands that fix what is missing; it never runs sudo itself. `bmfk ps boot-check` lists what starts
after a reboot. `systemctl --user` and `bmfk ps` need the user's manager: with linger it runs from boot;
connect as that user over SSH, or, for a user without a login, `sudo machinectl shell <user>@ /bin/bash`.

### bmfk ps

`bmfk ps` shows and controls these processes the way `pm2` does. It talks to systemd directly, so it works
while the deployer is down, and touches only `bmfk-*` units.

| Command | What it does |
|---|---|
| `bmfk ps [list]` | the machine on top (load, memory, disk); then a table: id, project, slot, state, pid, uptime, restarts, cpu and memory with bars, threads, port, start at boot; requests and 5xx per minute, event loop delay, heap; then pm2's processes, if any, and "not managed here": bmfk units of other users (an old deployer) or without a unit file, with the command that stops each |
| `bmfk ps watch [-i 2]` | the list, redrawn until Ctrl+C |
| `bmfk ps monit` | the server's console in the manner of Midnight Commander, keyboard and mouse: screens Processes (the list; the chosen one live — charts, app metrics, alerts, last deploys, its log; F2 log level, F5 restart, F6 stop/start, confirmed), Deploys (the journal), Alerts (every running app), Backups (to look at), Projects (`F7`: a new one, in a form that checks what you type against `setup.json`, takes the config values hidden and shows its `deploy.json` once; `F4`: the chosen one in the same form); `1`–`5` or a click switch screens, `Tab` list ⇄ log, `F10` quits; `Esc` then a digit where the terminal keeps the F keys |
| `bmfk ps log <id\|name\|all> [-n 100] [--no-follow] [--errors] [--since 1h]` | the journal of a process, like `tail -f`: the last 100 lines, then new ones (`--no-follow` to just print them) |
| `bmfk ps show <id\|name>` | unit, paths, state, last exit, peak memory, disk I/O, version, live or standby, log level, readiness checks with reasons, recent log |
| `bmfk ps start\|stop\|restart <id\|name\|all>` | `stop` also keeps it from starting at boot; `start` undoes that |
| `bmfk ps loglevel <id\|name\|all> [level]` | show or change the log level, until the next restart |
| `bmfk ps startup` / `boot-check` | what a start at boot needs / what starts after a reboot |

The state `starting` means that the process runs but its app hasn't finished starting: its `APIService` doesn't
take requests yet. An app that stays there is waiting for something, and its log says for what. A process whose
`package.json` has no `@bmfk/api` is `online` as soon as it runs; one that has it but never starts an
`APIService` stays `starting`.

Ids are kept in the units and don't change between deploys. A project name means both of its slots
(`shop`), a process name one slot (`shop-blue`).

**Crash reports.** The deployer checks its systemd processes every 10 seconds (with `"watchdog": true` in
`setup.json`). A crash that systemd
restarted, a crash loop (systemd gave up) and a recovery go to Telegram and the project's `email`.
Restarts are reported at most once per process per 5 minutes, with the count; `bmfk ps stop` is not
reported.

### pm2

```jsonc
{ "name": "shop", "runner": "pm2", "pm2_attributes": ["--kill-timeout", "12000"] }
```

pm2 must be installed on the server (`npm i -g pm2`, then `pm2 startup` once, for the start at boot). Give
the app time to stop gracefully: pm2 kills a process 1.6 seconds after SIGTERM by default,
`--kill-timeout 12000` waits 12. `bmfk ps list` shows pm2's processes too, but use `pm2 logs` and
`pm2 restart` for them.

**Moving a project from pm2 to systemd:** set `"runner": "systemd"`, deploy, then remove the old process
(`pm2 delete <name>`, `pm2 save`), or two copies run.

### Stopping gracefully

On SIGTERM or SIGINT — a deploy, `bmfk ps restart`, `systemctl stop`, `pm2 restart` — the service stops
taking connections, closes idle ones and lets requests in progress finish for up to `shutdownTimeoutMs`
(default 10 s). Then the rest are cut and the services' `finishService` run one by one, the last started
first: a service that uses the database saves its state before the pool closes, and a database pool never
closes under a running request. Each gets up to 5 s. A closed pool is not reopened. A request on a kept-alive connection during the stop gets `503` with
`Connection: close`. A second signal exits at once. Keep `shutdownTimeoutMs` below the time the runner
waits: `stop_timeout` (15 s) under systemd, `--kill-timeout` under pm2.

### Readiness

`GET <baseEndPoint>readiness` answers `200`, or `503` while the app is stopping or one of its checks fails.
Add checks for what the app can't serve without:

```ts
const remove = APIService.addReadinessCheck("db", async () => { await db.query("SELECT 1"); return true; });
```

The answer never says why — the endpoint is public. The reasons go to the log, once per change, and to
`bmfk ps show`. The deployer reports readiness lost and back to Telegram, and a blue-green switch refuses a slot that fails a
check the live one passes. Without checks nothing changes.

`GET <baseEndPoint>liveness` answers `200` at once for as long as the process works, ready or not.

### Control channel

When the deployer starts an app (under systemd or pm2) it passes a unix socket path in
`BMFK_CONTROL_SOCKET`: `~/.bmfk/<project>/control[-<slot>].sock`. The app listens on it with mode `600`, so
only the same user can connect, and no port is opened. The operations are fixed: `ping`, `metrics`,
`ready`, `refresh-live`, `loglevel` and `alerts`. `bmfk ps` reads its columns from there, the deployer
reads the [health alerts](#health-alerts), and a blue-green switch
tells both slots at once, so `onLiveChange` follows within a second. An app started any other way has no
socket.

Under systemd the app's output goes to the journal: `bmfk ps log`, `journalctl --user -u bmfk-shop.service`,
and the `journal` source in the monitor. Write log lines with [`logLine`](#logging-and-redaction) so the
journal knows their levels.

---

## Blue-green deployments

Blue-green gives you releases without downtime and rollbacks in seconds.

### The idea

A project has **two slots**, `blue` and `green`. Each slot is its own folder and its own process (a
systemd unit or a pm2 process) on its own port. nginx sends traffic to **one** slot at a time.

```
                ┌──────────── nginx ────────────┐
   clients ───▶ │  upstream → active slot port  │
                └───────┬───────────────┬───────┘
                        ▼               ┆ (no traffic)
               my-service-blue    my-service-green
                 :8055 (live)       :8056 (standby)
```

1. **`deploy`** puts the new version into the **inactive** slot and starts it. Production is not touched,
   and you can test the new slot directly on its port.
2. **`activate`** checks that the slot is ready, points nginx to it and reloads nginx. The switch is instant.
3. **Rollback** is `activate` back to the other slot. The previous version is still running, so a
   rollback takes seconds.

The very first deploy creates `blue` and makes it active right away.

**What `activate` checks.** A slot that was never deployed, or whose last deploy failed half-way, can't be made live
(error 74): deploy it again or restore a backup of it. Neither can a slot nobody listens for on its port (75), nor one that
fails a [readiness check](#readiness) which the live slot passes (76, with the reason); one that is still starting gets up to
20 seconds. What fails in both, or a live slot that is down, doesn't hold the switch: a rollback has to work in an outage, and
the answer and the journal say that the slot isn't ready. `bmfk activate green --force` skips the readiness check, and only
that. A check of something that runs only in the live slot has to pass in standby:
`() => !APIService.isLive || consumer.running`.

nginx is switched first and the state is written after it, so when nginx refuses, nothing is switched. The port is
checked only when the deployer writes the nginx config (`nginx.config_dir`), readiness when the deployer started the app.

### Configuring a project

Add `bluegreen` and `nginx` blocks to the project config on the deployer:

```jsonc
{
  "name": "my-service",
  "destination": "/var/node/my-service",      // slots go to …/blue and …/green
  "token": "scrypt$…", "unpack": true, "install": true, "runner": "systemd", "backup": true,

  "config": { "DB_HOST": "…" },               // shared by both slots

  "bluegreen": {
    "blue_config":  { "port": "8055" },        // per-slot values; the ports must differ
    "green_config": { "port": "8056" }
  },

  "nginx": {
    "config_dir": "/etc/nginx/node-projects",  // nginx must include <config_dir>/*.conf
    "domain": "api.example.com"
  }
}
```

The deployer manages two nginx files per project:

- **`<name>.upstream.conf`** holds only the active port. The deployer rewrites it on every switch.
- **`<name>.server.conf`** is the server block. The deployer creates it once, and after that it belongs
  to you: add SSL with `sudo certbot --nginx -d <domain>`, extra locations and so on. The deployer never
  overwrites it. The generated block already passes `X-Real-IP` and the WebSocket upgrade headers.

The folder is root's; the deployer writes there through a script of root's, which also reloads nginx, see
[nginx and root](#nginx-and-root).

`bluegreen.on_switch` (optional) is a command to run after each switch: the program as an absolute path and its arguments,
without a shell, one of `switch_commands` in `setup.json`. A deployer that writes the nginx files itself (set up before
1.7.1, no `nginx-init` yet) has to reload nginx with it: `["/usr/bin/sudo", "-n", "/usr/bin/systemctl", "reload", "nginx"]`.
When nobody reloaded nginx, or the command failed, `activate` says so.

**Which slot is live** is kept in `<projects_path>/<name>_state_.json`. When that file is damaged or gone, deploys,
switches and restores stop with error 45 instead of guessing, and nothing changes. See in `<name>.upstream.conf` which port
gets the traffic and write the file again with that slot: `{"active":"green","lastDeployed":"green"}`.

### Workflow

```bash
npm run deploy                 # new version → inactive slot (e.g. green), production unchanged
npm run status                 # "green is deployed but NOT switched"
npm run activate               # traffic → green
npx bmfk activate blue      # rollback → blue
```

### Is my process live? (in the application)

Both slots run at the same time. Work that must happen once, such as cron jobs, queue consumers and
mailings, should run **only in the live slot**:

```ts
APIService.onLiveChange(live => {
  if (live) startCrons();
  else      stopCrons();      // this slot was switched to standby
});

if (APIService.isLive) { … }  // synchronous: true / false / null (not known yet)
```

| Situation | `live` |
|---|---|
| Project not on blue-green | `true`, always |
| Blue-green, my slot is active | `true` |
| Blue-green, my slot is standby | `false` |
| Not known yet | `null`; the callback isn't called until the answer is known |

The same code works before and after a project moves to blue-green. Without blue-green, the callback is
called once with `true`.

**How it works.** On deploy, each slot gets a `.bluegreen.json` file (mode `600`) with the project name,
the slot and a **read-only status token**. The app asks the deployer over loopback every
`blueGreenWatchMs` (default 5 s) which slot is active, so a switch is seen within seconds without a
restart.

**If the deployer is unreachable,** the last known value is kept (`stale: true`), and the app is never
switched to standby because of an error. The status token only allows reading the active slot. Deploy
credentials never reach the application.

### Two things to keep in mind

- **The database is shared by both slots.** The new version starts before the switch, and after a
  rollback the old version works with the database again. Schema migrations must be
  **backward-compatible**: add first, remove in a later release. Neither `activate` nor `restore` rolls
  back the schema.
- **Moving an existing project to blue-green.** Use ports different from the current one. After the
  first blue-green deploy, stop the old process (`bmfk ps stop <id>` with the old unit's id from
  `bmfk ps list` under systemd — a project name would mean the new slots too; `pm2 delete <name>`, then
  `pm2 save`). The old process
  has no `.bluegreen.json`, so it would consider itself live, and singleton work would run twice.

---

## Backups and restore

With `"backup": true`, the deployer copies the destination aside before every deploy, for example to
`/var/node/my-service/2026-10-14_18-45-09-my-service-blue`. It works for blue-green and regular projects.

- **Complete copies.** A backup includes `node_modules`, permissions and symlinks, so a restore needs no
  network and no `npm ci`.
- **Retention.** The last 10 backups per project are kept.
- **Fail-closed.** If the backup fails (disk full, no permissions), the deploy stops without changing
  anything.

```bash
npm run backups                                         # list: version, slot, who, when, size
npm run restore                                         # pick one interactively, confirm
npx bmfk restore 2026-10-13_10-00-00-my-service-blue --yes   # non-interactive (CI)
```

How a restore works:

- It first backs up the current state, so a bad restore can be undone.
- It swaps the folders atomically and restarts the process (its systemd unit or pm2 process).
- Restoring the active slot (or a regular project) goes live immediately, and the CLI warns about it.
  Restoring a standby slot changes nothing until you `activate` it.

Configuration values are baked in at deploy time. A restored version comes back with the secrets it was
deployed with, unless the project uses a [secrets file](#keeping-secrets-out-of-the-deployed-code).

---

## Deploy review

A project can require approval before anything reaches the server. The upload is held, each reviewer
gets a personal link by email, and the deploy runs only after approval. That way stolen deploy
credentials alone can't change production.

### Setup

Reviewers are `setup.json` users with `can_review`, a password hash made with
`npx bmfk hash-password` and an email; they set up 2FA at the first sign-in. `review_url` is the address of
the review page, as reviewers reach it:

```jsonc
{
  "users": [
    { "login": "lead", "password": "scrypt$16384$8$1$…", "email": "lead@example.com",
      "can_deploy": false, "can_review": true, "hub_access": true },
    { "login": "cto",  "password": "scrypt$16384$8$1$…", "email": "cto@example.com",
      "can_deploy": false, "can_review": true, "hub_access": false }
  ],
  "review_url": "https://deployer.example.com/api/review/html",
  "notifier": { "URL": "…", "KEY": "…" },      // sends the emails
  "allowed_ips": ["10.8.0.0/24"]              // the review page is behind it too, e.g. the VPN range
}
```

A project opts in by listing its reviewers — `setup.json` users with `can_review`:

```jsonc
"reviewers": ["lead", "cto"],
"review": { "mode": "all", "ttl_hours": 24 }     // optional
```

- **`mode`.** With `"any"` (default), one accept is enough; with `"all"`, every reviewer must accept. Either
  way, a single decline rejects the upload.
- **`ttl_hours`.** How long the links stay valid: 1 to 168 hours, 24 by default.

If a project's review can't work (a reviewer who isn't a user with `can_review`, no `review_url`, no
notifier), the deployer says so at startup and refuses that project's uploads until it is fixed.

### How it works

1. **`bmfk deploy`** uploads as usual. The archive goes through all the usual checks and is then
   held. The CLI prints `WAITING FOR REVIEW`, and production is untouched.
2. **Each reviewer gets an email** with a personal link. The link alone is not enough: it opens a
   sign-in with login, password and a 2FA code.
3. **The page shows the changes** compared with the last deployed version: version before and
   after, dependency changes in `package.json` and `package-lock.json`, and added, removed and changed files with a
   line-by-line diff.
4. **Accept** runs the normal deploy (backup, migrations, start, nginx) from the stored archive. The project is busy from
   the decision to the end of the deploy, and right before unpacking the archive's SHA-256 has to be the one the
   reviewers accepted (error 73 otherwise, nothing is deployed). For blue-green, the new version
   lands in the inactive slot, and `bmfk activate` still switches traffic. **Decline** deletes the
   archive.
5. **A new upload** replaces the pending one. Every old link and every open review session stop
   working, and reviewers get new links.

Undecided uploads expire after `ttl_hours`, and their archive is removed.

### What the diff shows and hides

The comparison uses the **raw archives**: the stored archive of the last successful deploy and the
new one. Deployed folders are never read, because config values (passwords) are substituted there. The first reviewed
deploy of a project has nothing to compare with, so every file is shown as added.

- **Code is shown** whatever its file is called and whatever bytes are in it. A minified file is broken up into lines, so
  its diff is the statements that change.
- **`package-lock.json`** is compared package by package. Pointed out: the same version with other content, an address of
  another package, a registry none came from before, a download without TLS or without a checksum.
- **Tricks with characters** are visible: invisible ones are written as `⟦U+200B⟧`, and words that mix Latin with
  look-alike letters are listed.
- **Settings without values.** `.env` and `.npmrc` show which names change; a value is `<hidden 3fa9c1>`, and another code
  means another value.
- **Keys and credentials** (`*.pem`, `*.key`, `.netrc`, `credentials.json`…) are only listed; so are binary files and what
  is over the limits: 8 MB for a file, 500 KB for its diff, 8 MB for all diffs, 3000 files, 500 packages.
- **What isn't shown is listed** right above the Accept button, and the button waits until the comparison has loaded. An
  archive over 200 MB or with more than 100 000 files can't be compared; then that is what stands there.

### Security notes

- **Personal links.** A link works only for the reviewer it was sent to. The token is in the URL
  fragment (`#…`), which never reaches the server logs, and the page removes it from the address bar.
- **Sessions.** A session lasts 15 minutes without activity and 1 hour at most. It is bound to one
  upload: a new upload ends it. So does a new password or another 2FA, and taking the reviewer off the project.
- **Lockout.** 10 failed attempts lock the reviewer for 30 minutes, 50 from one address that address.
- **Mail scanners.** Opening the link changes nothing. Accept and decline need a signed-in click, so
  a mail scanner that "visits" links can't approve anything.
- **Separation of duties.** Give the review to someone other than the person who deploys. That's
  what change control (for example PCI DSS 6.5) expects. The uploader never reviews their own upload: they get
  no link and can't accept it, and an upload whose only reviewer is its uploader is refused.

### Audit trail and maintenance

All review data lives in `<projects_path>/.review/`, with permissions `600`:

| File | Content |
|---|---|
| `<project>.history.jsonl` | every upload, decision and result, with IP addresses and the archive SHA-256 |
| `<project>.pending.*` | the archive waiting for review and its state |
| `<project>.last.tgz` | the raw archive of the last successful deploy, the "before" of the next diff |
| `reviewers-2fa.json` | the 2FA enrollments of the deployer's users, shared by the review page and the hub; the secrets are encrypted |
| `2fa.key` | the key of those secrets, see [2FA secrets on the disk](#4-2fa-secrets-on-the-disk) |

To reset a reviewer's 2FA, delete their entry from `reviewers-2fa.json`. It is read at every sign-in,
so no restart is needed.

---

## Deployer hub

A page on the deployer, `<baseEndPoint>hub/html` (behind `hub_allowed_ips` from `setup.json` when set — e.g.
the VPN — else `allowed_ips`): every project it runs, with
status (OK, warning, critical, down), each process or blue-green slot — version, uptime, requests and 5xx per
minute, event loop p99, heap, memory — and open health alerts, refreshed every 15 s, trouble first. The
figures come over the apps' control sockets; no network connection to the apps.

Who may use it: `setup.json` users with `hub_access` and a password — they see **every project** and open each
monitor **as admin**, so give it only to people who may manage every project.

```jsonc
"users": [
  { "login": "igor", "password": "scrypt$16384$8$1$…", "can_deploy": false, "can_review": true, "hub_access": true }
]
```

- **Sign-in:** login, password (a hash) and a TOTP code, enrolled at the first sign-in within the window an
  administrator opens (`enroll_until`: `bmfk setup-config` → `1` or `t`, `bmfk approve`), or from a review link;
  each set-up goes to Telegram and the person's email. The review page uses the
  same password and the same 2FA (`.review/reviewers-2fa.json`). Lockout after 10 failures; sessions end after
  15 min idle or 8 h. A user who loses `hub_access`, or whose password or 2FA changes, is signed out at once.
- **Face ID / Touch ID:** add a passkey in the hub with a fresh code; then login + password + passkey instead of
  the code. Needs https (or localhost). Kept in `<projects_path>/.hub/passkeys.json`.
- **Open monitor:** the deployer asks the app over its control socket for a one-time ticket (60 s) and opens
  `<monitor>#sso=<ticket>`. The fragment never reaches a server log; the monitor takes it out of the address
  bar and opens a session `deployer:<login>` as admin, for at most 1 hour. Signing out of the hub ends these
  sessions; so does a hub session that ends because of lost access, a new password or another 2FA.
- **Where the monitor is:** `monitor_url` in the project config (https only), else `https://<nginx.domain>`
  with the app's monitor path.

`bmfk setup-config` adds users and changes what they may do. **History** (in the header, or on a project's card)
shows the [deploy journal](#deploy-journal).

- **New project (+):** every setting of a project config, step by step with hints — process (systemd or
  pm2), config as key/value pairs and the secrets file, deploy steps, blue-green slots, nginx, health checks,
  monitor URL, reviewers, emails and phones, deployers and their addresses. Checked as the deployer checks it;
  given as a command to paste over SSH, the deploy user's `setup.json` entry and `deploy.json`. Config values and
  the signing key stay in the browser; the hub writes nothing on the server.
  With `can_admin`, **Send to the server for approval** puts it (and the deploy user's new key) into the
  proposals for `bmfk approve` instead.
- **Users and secrets (key button):** a deployer user with what they may do (an Ed25519 pair made in the browser
  to deploy, a strong password to review and open the hub), a monitor or documentation user (`access.json`), a
  project token or a microservice key. Passwords are hashed on the deployer; nothing is stored or logged. With
  `can_admin`, a deployer user (new, or a change of one) can be sent for approval too.

---


### Data folder

What has to survive restarts and deploys lives in one folder per project, outside the deployed code:

```
~/.bmfk/<project>/
  metrics/            metrics history: the current week per minute, 10 weeks in all
  threats.json        what the threat monitor has seen (addresses, user agents, URLs — never bodies)
  blocked-ips.json
  access.json         monitor and documentation users (option `access: ""`, the default)
  monitor-2fa.json    monitor 2FA enrollments, the secrets encrypted
  2fa.key             the key of those secrets (or the file named in BMFK_2FA_KEY_FILE); back it up apart from them
  monitor-2fa-used/   the TOTP steps already used, so a code works once in every process
  monitor-passkeys.json  monitor passkeys (public keys)
  monitor-devices.json   paired displays (token hashes)
  uploads/            uploaded files while their request runs
  secrets[-<slot>].json  config values the deployer keeps out of the code (`"secrets": {}`)
  control[-<slot>].sock  the deployer's control channel to the app
```

- **Where.** `~/.bmfk` of the user the service runs as, so nothing needs sudo and each user's projects
  stay in that user's home. `BMFK_DATA_DIR` sets another folder; a user without a home folder needs it.
- **Moving from `/var/bmfk`.** 1.0 and 1.1 kept the data there; since 1.8.1 it is not looked at. Stop the
  deployer and the apps, run `bmfk data move --yes`, then start them: it moves the folders to `~/.bmfk` and
  leaves a link in place of each, so paths already written into deployed code keep working. Deploy each
  project once afterwards.

- **The project name is the deployer's.** On every deploy the deployer writes its project name into
  the deployed `package.json` (and `package-lock.json`) `"name"`, and the app takes it from there. One
  source tree deployed as several projects gets a folder per project; the two blue-green slots of one
  project share theirs. Your repository's `package.json` is not changed. Off the deployer, the
  `package.json` name is used as is. (`projectName` stays what the authenticator app shows.)
- **One writer.** Only the live process writes metrics and threats: a blue-green standby and pm2 cluster workers
  other than instance 0 count in memory only. A slot that becomes live loads what the other slot wrote,
  so charts continue across deploys.
- **Rights.** The app creates its folders with mode `0700`. If it can't create the root, it says so at
  startup and falls back to a folder beside the code; set `BMFK_DATA_DIR` to a folder the app's user owns.
- `BMFK_DATA_DIR` moves the root. Each file can still be set on its own: `metricsDir` (`false` keeps
  metrics in memory), `blockedIps.file`, `monitorAuthDir` / `monitorAuthFile`.

## Options reference

| Option | Default | Description |
|---|---|---|
| `port` | `8080` | HTTP port |
| `host` | every interface | address to listen on: `"127.0.0.1"` when nginx on the same machine proxies to it; without it a warning is logged at startup |
| `baseEndPoint` | `"/api/"` | prefix for all endpoints |
| `projectName` | `"Application project"` | shown in the monitor and as the 2FA issuer, so set it |
| `endpoints` | `[]` | your `BaseEndpoint` instances |
| `corsHostWhiteList` | `[]` | browser origins allowed besides the API's own; `"*"` allows any, without credentials |
| `isProductionEnvironment` | `true` unless `NODE_ENV=development` | production mode |
| `interceptor` | — | authentication for your endpoints; without it anyone may call them, with a warning at the start |
| `preproducer` / `postproducer` | — | hooks before the handler / before the response is sent |
| `access` | `""` → `~/.bmfk/<project>/access.json` | a path to a JSON file reloaded on change, or `{ monitor, documentation, monitorAllowedIps }` |
| `monitorAuthDir` / `monitorAuthFile` | `~/.bmfk/<project>/monitor-2fa.json` | where 2FA enrollments are stored |
| `metricsDir` | `~/.bmfk/<project>/metrics` | metrics history, 10 weeks; `false` → in memory only |
| `logFiles` | auto-detected: the systemd journal or pm2's files | log files the monitor may tail (for example nginx) |
| `threatMonitoring` | `true` | probe and scan detection; observation only |
| `trustedProxies` | loopback | proxies whose `X-Real-IP` / `X-Forwarded-For` are trusted |
| `blockedIps` | `~/.bmfk/<project>/blocked-ips.json` | `{ file, message }` for the blocked-address list; `false` turns it off |
| `alerts` | on | [health alerts](#health-alerts): thresholds per check; `false` turns them off |
| `websocketServer` | — | enables the WebSocket server, see above |
| `deployer` | — | turns this service into a deployer |
| `blueGreenWatchMs` | `5000` | how often to check the active slot; `0` disables |
| `jsonLimit` | `"10mb"` | maximum JSON / form body |
| `fileTempDir` / `fileLimit` | `<data folder>/uploads` (mode 700) / 10 MB | uploads: their folder, and the default `maxSize` of an endpoint's `uploads` |
| `keepAliveTimeout` / `headersTimeout` | 25 s / 26 s | HTTP server timeouts |
| `shutdownTimeoutMs` | 10 s | on SIGTERM, how long requests in progress may finish, see [Stopping gracefully](#stopping-gracefully) |
| `appVersion` | — | returned in every response as `version` |

---

## Security

### What you get by default

- **Credentials.** Monitor and deployer passwords are stored as salted scrypt hashes, and plain text in
  configs is refused; 2FA secrets are encrypted with AES-256-GCM. Comparisons run in constant time. Deploys are signed
  with Ed25519 only: the deployer keeps public keys, no secret that deploys.
- **Monitor access.** Mandatory TOTP 2FA (a passkey can stand in for the code), short-lived sessions,
  account lockout, roles, and the password asked again before a restart. A TV gets a dashboard-only token
  that an admin approves and revokes.
- **Deployer hub.** Users with `hub_access` sign in with a password and 2FA or a passkey, behind `hub_allowed_ips`.
  Opening a project's monitor uses a one-time ticket over the app's control socket (60 s, never in a server
  log). The hub writes nothing that runs: new projects and users are text to paste over SSH, or proposals that
  someone else with `can_approve` approves on the server with their 2FA (`bmfk approve`).
- **Bounds.** `setup.json` lists where projects may go (`deploy_roots`), where nginx and secrets files may be
  written, and which commands may run after a switch; `deploy_roots` is required. The nginx configs are root's, and the
  deployer changes them only through a small script of root's.
- **Deploy journal.** Every deploy, switch, rollback, restore, review decision and project config change is
  recorded with user, address, outcome and archive hash (append-only, `600`). A project names who may
  deploy it (`deployers`; nobody when it names no one) and from where (`allowed_ips`).
- **Requests.** What a validation model describes is checked to the last element of an array, SQL values are always
  escaped and a query is one statement, and an unexpected error tells the client nothing but `500`.
- **Data in logs.** Card data and secrets are redacted when logs are written and when they are viewed
  through the monitor. Logged objects are never modified, and text from a request can't pass for another entry.
- **Client IP.** Proxy headers are trusted only from `trustedProxies`, so clients can't spoof their
  address.
- **Deploys.** Archives are checked for path traversal and escaping symlinks, package install scripts
  are disabled, and every deploy needs a user and the project token. Requests are signed with Ed25519
  (the deployer keeps only public keys), so they can't be replayed or altered.
- **Blue-green.** Applications get a read-only status token; deploy credentials never reach them.
- **Database connections.** With `ssl`, MySQL over TLS 1.2+ with the server's certificate checked (chain and
  name, no option to skip it); a remote database without it is reported at start.
- **WebSocket.** Origin checks, authorization within a time limit, and limits on message size, message
  rate and connections. A malformed frame can't crash the process.
- **Built-in endpoints.** The monitor, hub and deployer endpoints are hidden from the API documentation.

### What you must configure before going to production

For an assessment: https://bmfk.net/docs/pci-dss maps each PCI DSS requirement to how it works and where to
look in the code, the configs and the logs, with the procedure for adding a person to the monitor or the hub.

1. Set an `interceptor`: without one anyone may call every endpoint. The log and `npx bmfk check` name what is open.
2. List your other front-end origins in `corsHostWhiteList` (the API's own origin is always allowed;
   behind nginx pass the host: `proxy_set_header Host $host;`).
3. Store all monitor and deployer passwords as hashes (`npx bmfk hash-password`).
4. If you set `monitorAuthDir`, point it to a persistent directory outside the deploy folders, readable only by the
   service user. Back up `2fa.key` apart from the 2FA stores.
5. Run behind nginx (or another proxy) on loopback with TLS, and keep `trustedProxies` at its default
   unless the proxy runs on another host.
6. If you use WebSockets, set `onAuthorize` (required unless `public: true`).
7. Keep `deploy.json` / `deploy/` out of version control, and restrict permissions on `setup.json` and
   the project configs on the server.
8. Set a meaningful `projectName`, which is shown in authenticator apps.
9. A database on another host: set `ssl` with its CA (see [Database](#database)).
10. On the deployer, set `allowed_ips` to the CI runners and `hub_allowed_ips` to the office or VPN, and
    ship `.audit/` (the deploy journal) to your central log store. Where projects shouldn't see each other, turn on
    [`systemd.isolate`](#systemd).
11. A server set up before 1.7.1: `sudo npx @bmfk/api nginx-init`, and `npx bmfk encrypt-2fa` once everything runs 1.7.1.

### What this library does not do

- **It is not a WAF.** Threat monitoring records suspicious clients but never blocks them. Use nginx
  rate limiting, fail2ban or a WAF for blocking.
- **It doesn't make your system PCI DSS compliant on its own.** It helps with some requirements
  (redaction, MFA, access roles, audit logs), but compliance is assessed for your whole environment.
- **Redaction is pattern-based.** Treat it as a safety net, not a substitute for not logging sensitive
  data.

---
---

## License

MIT
