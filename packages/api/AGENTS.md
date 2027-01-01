# @bmfk/api — notes for AI coding assistants

A Node.js (24+) TypeScript framework for HTTP APIs, built so that a PCI DSS auditor accepts it. Everything is
imported from `@bmfk/api` — never from `@bmfk/api/dist/...` (the package exports only `.`).

**Read first:** `docs/README.md` (index of the full documentation, next to this file), then the page you need:
`docs/endpoints.md`, `docs/validation.md`, `docs/database.md`, `docs/interceptors.md`, `docs/options.md`,
`docs/deployer.md`. Online: https://bmfk.net/llms.txt.

## The shape of a service

```ts
import {
  APIService, Initializer, getDefaultOptions, LogService, getDefaultLogOptions, logLine,
  BaseEndpoint, IRequest, IResponse, DefaultErrors,
} from "@bmfk/api";
import { SessionInterceptor } from "./SessionInterceptor";   // who may call: docs/interceptors.md

class Users extends BaseEndpoint {
  constructor() {
    super("users");                                     // → <baseEndPoint>users/…
    this.registerEndpoints([
      { endpoint: "get", handler: this.get, title: "Get a user", validationModel: { id: 0 } },
    ]);
  }
  async get(req: IRequest): Promise<IResponse> {
    if (!req.data.id) throw { ...DefaultErrors.NOT_FOUND, details: "no such user" };
    return { data: { id: req.data.id } };
  }
}

const logs = getDefaultLogOptions();
logs.output = item => console.log(logLine(item));      // without an output the log stays in memory

Initializer([new LogService(logs), new APIService(getDefaultOptions({
  port: 8080, baseEndPoint: "/api/v1/", projectName: "my-service",
  interceptor: new SessionInterceptor(), endpoints: [new Users()],
}))]);
```

## Rules that keep the code right

- **Validation models are sample objects.** `amount: 0` means "a number", not a limit. Limits and options go in
  `$__<field>`: `{ amount: 0, $__amount: { min: 1, max: 100000 } }`, `$__note_optional: true`,
  `$__status_values: ["new", "paid"]`. Use `ValidationModel<typeof model>` for the type of `req.data`. Every element of
  an array is checked against its sample (`items: [{ id: 0, qty: 0 }]`); `null`, `{}` and `[]` as the sample take
  anything, so describe what is inside.
- **Errors:** `throw { ...DefaultErrors.X, details }` or `return { error: { code, message, httpStatus } }`. An exception
  (`Error`) is a `500` for the client unless it has an `httpStatus`. Never put
  a stack, SQL or a database message into a response: the client gets a general error, the cause goes to the log
  under the trace id.
- **Database:** `REQ_DB.request({ query: "… WHERE id = @id", fields: { id } })` — values are always escaped. Never
  build SQL with string concatenation or template literals from request data, and never put quotes around `@id`: the
  value brings its own (`LIKE CONCAT('%', @q, '%')`). Raw SQL only from your own code:
  `dbField("NOW()", { system: true })`. A `SELECT` without `LIMIT` gets `LIMIT 100`. One statement per query: don't turn
  `multipleStatements` on, use a transaction. In a transaction `await` every query and give each, the commit too,
  `throwable: true`.
- **Services talk through signals and requests** (`Signal`, `Req`, `REQ_DB`, `REQ_MICROSERVICE_CALL`), not by
  importing each other. A service extends `BaseService` and goes into `Initializer([...])`.
- **Authentication** is an interceptor (`getDefaultOptions({ interceptor })`); handlers read `req.interceptorResult`.
  Without one anyone may call everything (`check` reports it: `no-interceptor`). An endpoint that must be public sets
  `ignoreInterceptor: true` — say why in a comment.
- **Options of one HTTP method** go next to its `controller`: `GET: { controller: this.list, validationModel: null }`. What
  it sets wins over the endpoint's (`false` and `null` too), what it leaves out is the endpoint's: with a
  `validationModel` on the endpoint every method is checked against it.
- **Logging:** `logInfo`, `logWarn`, `logError` from `@bmfk/api`, not `console.log`. Card data and secrets are masked
  at write time; still, don't log whole requests or tokens.
- **Secrets stay out of the code.** Write `"_{{DB_PASS}}_"` where a secret goes; the deployer fills it from the
  project config on the server. No passwords, keys or tokens in the repository, `deploy.json` included (it is
  gitignored and holds a private key).
- **Keep the safe defaults.** Don't widen CORS (`corsHostWhiteList`), don't turn off production mode, don't set
  `trustedProxies` to anything but the real proxies, don't make an endpoint public, and don't relax `allowedIps`
  unless the user asks for exactly that.
- **Server-to-server calls:** `MicroserviceClient` / `MicroserviceHost` (Ed25519-signed), or `Http` for third
  parties (it never throws: check `result.ok`).

## Tools

- `npx bmfk wizards` — every interactive wizard (project config, access file, deployer setup).
- `npx bmfk deploy` — build and upload the project (reads `deploy.json`); `npx bmfk deploy-key deploy.json` makes
  its signing key.
- `bmfk ps monit` — the server's console for a person (a full-screen terminal UI, not for scripts: use `bmfk ps list`);
  its Projects screen has a form for a new project and for changing one. Don't ask for the config values or the token
  typed there.
- `npx bmfk project init [--db mysql]` — a new service: `src/Main.ts` wired up (logs, API, interceptor, database),
  `src/Config.ts` with deployer placeholders, an example endpoint, `.env`. Use it instead of writing the setup by hand;
  it never overwrites a file.
- `npx bmfk check [--strict]` — reads the sources and points at what goes against these rules (SQL from request data,
  secrets, open CORS, an API without an interceptor, public endpoints without a reason, `console.*`, checks the model
  already does). Run it after changing code; exit code 1 on errors.
- `npx bmfk mcp` — an MCP server (stdio, read-only) with the docs of the installed version, the project's endpoints,
  `check`, what a validation model accepts and `DefaultErrors`. `bmfk agents` puts it into `.mcp.json`.
- `npx bmfk agents` — writes an `AGENTS.md` (and `CLAUDE.md`, `.mcp.json`) for the project that points here.
- Built-in routes: `<base>doc/html` (API documentation), `<base>sm/html` (monitor), `<base>liveness`,
  `<base>readiness`.
