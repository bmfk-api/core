# Migrating from the legacy API server (6.x) to @bmfk/api 1.0

@bmfk/api grew out of an earlier, unscoped API server package (6.x), called "legacy" below. This page is
for projects that still run on it. New projects can skip it.

## No mixing

1.0 does not talk to the legacy server in any way. Signatures use new labels (`bmfk-sig-v1`,
`bmfk-ms-answer-v1`) and the microservice protocol is `v: 1`, so a 6.x service and a 1.0 service can't call
each other, even with signed calls. A 1.0 project needs a 1.0 deployer (the 6.x deployer rejects its signed
deploys). Backups are marked `.bmfk-backup.json`: a 1.0 deployer does not list 6.x backups.

Move a group of services that call each other together, and set up a 1.0 deployer (new folders) next to
the old one.

## Quick start

```bash
npx bmfk migrate            # shows what it will change and what is left to you
npx bmfk migrate --write    # applies it
npm install && npx tsc --noEmit
```

It rewrites `package.json` (the legacy dependency and its signal package, the legacy CLI and
`node -e 'require(…).Deploy(…)'` scripts) and every import/require of the legacy package (root or `dist/…`)
and of its signal package into `@bmfk/api`. It lists by file and line what it can't do: names 1.0 does not
export, `securityKey`, `new Signal(name, …)` with more arguments. On real projects, after `--write` the only
compile errors left were the `securityKey` lines it listed.

## Imports: one entry point

`package.json` `exports` closes every path except the root: `@bmfk/api/dist/…` no longer resolves
(`ERR_PACKAGE_PATH_NOT_EXPORTED`). Everything projects took from `dist/…` is exported from `@bmfk/api`
(`BaseService`, `IInterceptor`, `REQ_DB`, `LOG_LEVEL`, `getDefaultLogOptions`, `REQ_MICROSERVICE_CALL`, …).
`DefaultErrors` is a named export: `import { DefaultErrors } from "@bmfk/api"`.

## Packages

The legacy server package becomes `@bmfk/api`. The separate signal package is gone: `Signal` and `Req`
come from `@bmfk/api`.

## Signals (`Signal`, `Req`)

`import Signal, { Req } from "<legacy signal package>"` → `import { Signal, Req } from "@bmfk/api"`.

Kept: `new Signal<T>(name?)`, `subscribe(cb, id?)`, `unsubscribe(id)`, `removeAll()`, `invoke(data)`, `name`;
`new Req<T, K>(worker?, name?)`, `listener = …`, `request(data)`, `name`.

Changed:
- A subscriber that throws no longer breaks the signal. Before, the signal stayed "busy" and every later
  `invoke` was silently dropped; now the error goes to `Signal.onError` (stderr) and the others still run.
- `unsubscribe` returns `true` when it removed something (it always returned `false` before).
- `Req.request()` without a worker returns a rejected promise instead of throwing synchronously.
- New: `Signal.size`, `Req.hasListener`.

Removed:
- React hooks: `use`, `useSignal`, `useValue`, `useRequest`, `setupReact`. Frontends keep their own.
- `Binder`, `DataProvider` (the one from the legacy signal package), `SignalHandler`, and the global functions
  `s_subscribe`, `s_subscribeOnce`, `s_unsubscribe`, `s_invoke`, `s_invokeOnce`, `s_removeAll`, `s_destroy`.
- `Signal` constructor arguments `onSubscribe` and `handler`, `Signal.onLog`, `getSubscribtions()`, `type`.

## Microservices: signed calls only

The shared-key mode (v1, `securityKey`) is gone, on both sides.

- `MicroserviceHost`: `clients` and `privateKey` are required. `securityKey` and `password` are removed.
- `MicroserviceClient`: `kid`, `privateKey` and `hostPublicKey` are required. `securityKey` and `password`
  are removed.
- A v1 call reaching a 1.0 host gets `401`.

## ExternalService: removed

`ExternalService`, `REQ_EXTERNAL_CALL`, `REQ_XT` and the endpoint `/external/call/:id` (it was mounted in
every app, without interceptors) are removed. Use `MicroserviceHost` / `MicroserviceClient`.

## MySQL credentials prefixed with "_": no longer decrypted

6.x decrypted `host`, `user`, `database` and `password` starting with `_` using a key built into the public
package, so anyone could decrypt them. 1.0 uses every value as written. Put the real values in the
deployer's secrets file (project config `"secrets": {}`) instead.

## resultModel

Unchanged: documentation only (the `returns` block of the API documentation). The response is not
validated or filtered.

## CLI

The legacy command name is gone; use `bmfk` (`"deploy": "bmfk deploy"`).

## IRequest / IResponse

`HTTPRequestVO` is now `IRequest`, `TransferPacketVO` is `IResponse`. The old names still compile (they
extend the new ones) and are marked `@deprecated`, so editors strike them through; rename when convenient.

## Safer defaults

| Setting | legacy 6.x | 1.0 |
|---|---|---|
| `corsHostWhiteList` | `["http://localhost:3000"]` + `http://localhost:<port>` added | `[]`; the API's own origin (Origin host = `Host`) is always allowed |
| `"*"` in `corsHostWhiteList` | any origin, **with** credentials | any origin, without credentials |
| `isProductionEnvironment` | `false` | `true` unless `NODE_ENV=development` |
| WebSocket without `onAuthorize` | public, a warning | does not start; `public: true` to allow |
| API without an `interceptor` | open to everyone, without a word | open too, but the log names the endpoints at every start; `ignoreInterceptor: true` on those meant to be public (1.7.1) |
| several statements in one MySQL query | always allowed | a syntax error; `multipleStatements: true` on the `DBService` allows them, one query each is better (1.7.1) |
| `monitorAllowedIps: [""]` | no limit | an error: the monitor and the documentation stay closed until it is fixed (1.7.1) |
| deployer password users | accepted | none: every deploy is signed with a key (`npx bmfk deploy-key`) |
| deployer address (`host` in `deploy.json`, `review_url`) | any | https; http only to localhost (SSH tunnel) |
| `fileTempDir` | `/tmp` | `~/.bmfk/<project>/uploads` (0700) |
| file uploads | any endpoint, files kept in the temp folder | only endpoints with `uploads: { maxFiles, maxSize, types }` (else `415`); temporary files removed after the response — `mv()` to keep; `bmfk migrate` lists the places that use `req.files` |

Behind nginx, pass the host so same-origin calls (the monitor, your own front end on the API's domain)
are recognised: `proxy_set_header Host $host;`. Otherwise list the front-end origin in
`corsHostWhiteList`.

## Errors the client sees

6.x sent the cause of a failure to the client: the exception text, the database's message (table names,
parts of the query), and an error's `stack`. In production (the default) 1.0 sends only the code and a
generic message: `INTERNAL_SERVER_ERROR` (code 14, was 10002) or `DB_ERROR`; the cause is logged under the
same trace id. An `IError` you throw or return goes out as it is, minus `stack`. With
`NODE_ENV=development` the details come back as before.

An exception (an `Error`, also of a class of your own) counts as an `IError` only when it has an `httpStatus` beside
its `code` (1.7.1). A `code` alone isn't enough: a failed command or a lost connection has one too.

Logging: a thrown `IError` below 500 (bad input, refused) is no longer logged as ERROR + CRIT — the request
journal has it. An unexpected exception is one CRIT line with its stack.

Validation (1.3): an invalid request gets `details: "invalid request"`, not the validator's list of missing
fields and allowed values; the list is in the log. A form that shows it to the user needs
`validationDetails: true` on its endpoint. A request with `validationModel=1` no longer returns the model:
front ends that built forms from it read the API documentation (`doc/json`) instead.

## access: a file in the data folder by default

The default of `access` is now `""`: the service reads `~/.bmfk/<project>/access.json` (the data folder, see
below) and re-reads it on
change. Without the file the monitor and the documentation are closed (6.x: an empty inline object, also
closed). Projects that set `access` keep what they set.

## Data folder

What a service keeps between restarts and deploys (access, 2FA, metrics, threats, blocked addresses, the
deployer's secrets file, uploads) lives in a data folder per project, never beside the deployed code:
`~/.bmfk/<project>/` of the user the service runs as (1.2.0; 1.0 and 1.1 used `/var/bmfk/<project>/`,
which is still used while it has project folders). `BMFK_DATA_DIR` sets another root. 6.x kept these
files next to the code; a 1.x service reads the old blocked-addresses file once and moves on.

## Running the processes: systemd or pm2

The 6.x deployer ran every project with pm2. A 1.2 deployer can do the same, or run each project as a
systemd user unit (`"runner": "systemd"` in the project config): started at boot without pm2, restarted
when it exits, kept in a filesystem sandbox, with its log in the journal. `bmfk ps` lists and controls
these processes (`list`, `watch`, `log`, `show`, `restart`, `loglevel`, `startup`). `"runner"` is required:
`"pm2"` keeps the 6.x behaviour, `"none"` starts nothing (a static site); the 6.x `"pm2": true/false` is gone and
`npx bmfk migrate-configs` converts it. `bmfk deployer-init` sets the deployer itself up as a
systemd unit on Linux.

## Deployer users: one per person, signed deploys only

Since 1.5 `setup.json` has one entry per person with what they may do — `can_deploy` (with a `public_key`),
`can_review` (password hash and email), `hub_access` (password hash) — instead of `users`, `reviewers` and
`operators`. A project names its `deployers` (nobody else may deploy it) and its `reviewers`. Deploys are signed
only: a deploy password in `deploy.json` is refused. After copying the 6.x `setup.json` and project configs to a
1.5 deployer:

```bash
npx bmfk migrate-configs <folder>   # converts setup.json and the project configs, hashes plain secrets
npx bmfk deploy-key deploy.json     # on each machine that deploys; then setup-config → k on the deployer
```

A deployer with the old format refuses to start and says the same.

`setup.json` also lists where projects may go (`deploy_roots`, `nginx_dirs`, `secrets_roots`,
`switch_commands`): `deploy_roots` is required, the deployer doesn't start without it. `migrate-configs` takes them from the projects
you copied; check them before the first deploy (`npx bmfk setup-config` → `b`).

## Stopping and readiness

6.x exited on SIGTERM/SIGINT at once, cutting requests in progress. 1.x stops taking new ones and lets
those in progress finish (up to `shutdownTimeoutMs`, 10 s) before the services close. Under pm2 add
`--kill-timeout 12000` to the project's pm2 flags, or pm2 kills the process after its default 1.6 s.

`GET /readiness` answered 200 always. It still does, unless the app adds checks
(`APIService.addReadinessCheck`) — then 503 while one fails — and it answers 503 while the app is stopping.
`GET /liveness` answers at once (1.7.1); 6.x took 4 seconds, longer than a Kubernetes probe waits.

## nginx: the configs are root's

The 6.x deployer wrote the projects' nginx configs itself. Since 1.7.1 their folder belongs to root, and the deployer
changes it through a script of root's, which `sudo npx @bmfk/api deployer-init` installs. So while both deployers run on
one server, **give the new one a folder of its own**, for example `/etc/nginx/bmfk-projects`: a 6.x deployer can't switch
its projects any more once the folder is root's. `deployer-init` warns when it finds files of another user there.

When a project moves, move its two files too, so that its site and TLS certificate stay as they are. Don't copy them:
nginx refuses two upstreams with one name.

```bash
sudo mv /etc/nginx/node-projects/shop.server.conf /etc/nginx/node-projects/shop.upstream.conf /etc/nginx/bmfk-projects/
sudo chown root:root /etc/nginx/bmfk-projects/shop.*.conf
sudo nginx -t && sudo systemctl reload nginx
```

Then set `nginx.config_dir` in the project's config to the new folder, and take the reload of nginx out of
`bluegreen.on_switch`: the script reloads it. `/usr/sbin/nginx -s reload` works only for root, so with a deployer that runs
as another user every switch would warn that it failed.

## Blue-green: which slot is live

A blue-green project that keeps its slot folders needs its `<project>_state_.json` in the new projects folder: with
both slots there and no state the deployer refuses to deploy (error 45, since 1.7.1) and says what to write. 6.x took it
for a first deploy and could overwrite the live slot. `bmfk activate` checks the slot now: its last deploy has to have
succeeded (74), something has to listen on its port (75), and it has to pass the readiness checks that the live slot passes
(76; `--force` switches all the same).

## Endpoints: the options of one HTTP method

6.x ignored part of them when the method is written as `{ controller, … }`: the endpoint's `validationModel` didn't check
such a method, `ignoreInterceptor: false` and `allowInterceptorError: false` on it did nothing, and its
`internalCallParams` never reached the interceptor. Since 1.7.1 they all count: what the method sets wins over the
endpoint, what it leaves out is the endpoint's. After the move look at the endpoints with an object in `handler`:

- **With `validationModel` on the endpoint**, a method without a model of its own is checked against it, and a request that
  doesn't fit gets `400`. `validationModel: null` on the method checks nothing, as 6.x did.
- **`ignoreInterceptor: false` on a method** of a public endpoint: it needs the sign-in now.
- **`internalCallParams` on a method**: the interceptor gets these instead of the endpoint's. For `InterceptorPayAuth` they
  are the keys accepted there, and an empty list accepts none.

## Validation: every element of an array, strict numbers

Since 1.7.1 (6.x in brackets):

- Every element of an array is checked and converted (only as many as the model has samples, usually the first one).
- A number given as text has to be a decimal number: `"12abc"` and `"0x10"` are refused (read as 12 and 16).
- A whole number too long to be kept exactly is refused.

A client that sent such requests gets `400` now; the log says which field.

## Validation: a number sample is no longer a bound

6.x took a non-zero number in a model as a bound: `amount: 100` meant "at most 100", `amount: -5` "at least
5". This was nowhere documented. 1.0 takes the sample only as the type; bounds are `min` / `max`.

`bmfk migrate` rewrites such fields to keep the old behaviour: `amount: 100` → `amount: 0, $__amount_max: 100`
(and `-5` → `0, $__x_min: 5`), in every object literal that is a model — the value of `validationModel`, a
constant it names in the same file, any literal with `$__` keys. It needs TypeScript 5 in the project as
the parser (`npm i -D typescript@5` if it says so). A field that also has `min`/`max` is listed instead:
6.x applied both, so the stricter one was in force — check it by hand. At startup the service also lists
every number sample without `min`/`max`, per endpoint.

For example, `priority: 100, $__priority_max: 1000` is listed: 6.x allowed at most 100, 1.0 as written
allows at most 1000. Decide which one you meant.

## Database fields: options only through `dbField()`

6.x read any object in `REQ_DB` `fields` shaped like `{ value, system: true, … }` as field options, and
`system: true` put `value` into the SQL as is. Request data can be shaped like that, so a handler that
passed `req.data` into `fields` let the client write SQL. In 1.0 options come only from `dbField()`:

```ts
import { REQ_DB, dbField } from "@bmfk/api";

await REQ_DB.request({
  query: "UPDATE users SET @onupdate WHERE id = @id",
  fields: { id: dbField(id, { ignoreInUpdate: true }), name, updated: dbField("NOW()", { system: true }) },
});
```

Any other object or array is a value, stored as escaped JSON. A plain object with `value` and only option
keys (`system`, `ignoreInInsert`, `ignoreInUpdate`, `useInReplace`, `fields`, `name`) fails with an error
that names the field, so old code stops loudly instead of writing `{"value":"NOW()",…}` into the column.
To store such an object as JSON on purpose, pass `JSON.stringify(it)`.

`bmfk migrate` rewrites these literals: `{ value: X, system: true, … }` → `dbField(X, { system: true, … })`
anywhere, and `{ value: X }` inside `REQ_DB.request({ query, fields: { … } })`, and adds `dbField` to the
`@bmfk/api` import. Options built at run time (`f[name] = { value, system }` from a variable, a spread) need
`dbField()` by hand; the error at the first query names the field. Nested `fields` (`@name` inside a value)
now fill only a raw fragment (`system: true`) and take `0`, `""`, `false` and `null` too.

`DBService.escape()` of an object is its JSON as a string (1.7.1). 6.x wrote `column = value` pairs, so an object in place
of a password in a query made a condition that is true for every row.

A placeholder between quotes (`WHERE id = '@id'`) is refused when the value is a text (1.7.1): the value closed the quotes,
and the rest of it was SQL. Take the quotes away; for `LIKE` write `CONCAT('%', @q, '%')`. `npx bmfk check` lists them.

A `Date` in `fields` is written in UTC and read back in the time zone of the process, as in 6.x. The new `timezone` option
of `DBService` makes both one zone; a warning at the start says when they differ.

## Transactions: over when a query ends them

6.x went on after a deadlock: MySQL had rolled everything back, and the transaction's next queries were written one by
one, outside it. Now the transaction is over (1.7.1): its other queries and its commit get `NO_TRX`, those called together
in a `Promise.all` too. Code that ignores the error of a query and goes on finds it at the commit: check that one, best
with `throwable: true` at every step, and begin the transaction again from its first query.

## Logs: print entries with logLine()

Where the `output` of your `logOpt` prints `item.text`, print `logLine(item)` (`import { logLine } from "@bmfk/api"`): it
adds the levels the systemd journal reads, and a line break in a request can't pass for another entry.

## API documentation: real sign-in

6.x documentation users had plain-text passwords in `access.json` and the page sent a never-expiring
`Bearer sha256(login:password)`. 1.0 signs them in like monitor users: password hash, 2FA at the first
sign-in, sessions (15 min idle, 8 h max), lockout after 10 failures; `doc/json` needs a session token.

- Hash the passwords in place: `npx bmfk migrate-configs <folder with access.json>` (now covers
  `documentation[]` too). A plain-text documentation password is refused at sign-in and named in the log.
- Partners enroll an authenticator at their next sign-in; tell them before the switch.
- A script that fetched `doc/json` with `sha256(login:password)` stops working: it has to sign in (with TOTP)
  or read the documentation another way.
- Logins can no longer contain `:` (monitor and documentation).
