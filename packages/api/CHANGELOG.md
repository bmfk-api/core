# Changelog

## 1.8.1 — 2027-01-02

### Changed

- **The data folder is `BMFK_DATA_DIR`, otherwise `~/.bmfk`. `/var/bmfk`, the default of 1.0 and 1.1, is no longer looked
  at.** It was still used while it held any folder of a project, and with a deploy root of `/var/bmfk` a deployed project
  was taken for such a folder. So after the first deploy everything started later looked for its data in `/var/bmfk`:
  `bmfk ps monit`, `bmfk update` and `bmfk setup-config` didn't find the deployer, a restarted deployer and its projects
  didn't find their 2FA, metrics and blocked addresses, and a project's data could land in its deploy folder, which a
  deploy cleans. A user without a home folder has to set `BMFK_DATA_DIR`.
- **The deployer always passes its data root to the app (`BMFK_DATA_DIR`)**, under systemd and pm2. It did so only when the
  root wasn't the default one, and an app with an older `@bmfk/api` then kept its data in another folder (`/var/bmfk`).

### Fixed

- **The log says why MySQL can't be reached** (`ER_ACCESS_DENIED_ERROR`, `ETIMEDOUT`, an unknown database…), with the host and
  port. It said only "No connection created!", and a service that waits for its database at start repeated that forever.
- **`bmfk ps` tells an app that hasn't finished starting from one that runs:** its state is `starting`, not `online`, in `list`,
  `watch`, `show` and `monit` (Processes, Projects). It was `online` as soon as the process ran, with "no control socket" for
  a reason. Only for apps with `@bmfk/api` in their `package.json`.
- `bmfk data move` offered to move code deployed to `/var/bmfk` as if it were data. It leaves deployed code alone.

### On the server

- **Data still in `/var/bmfk` from 1.0 or 1.1:** stop the deployer and the apps, update, run `bmfk data move --yes`, and only
  then start them. Otherwise they start with an empty data folder: no 2FA enrollments, blocked addresses or `access.json`.
- **Projects deployed to `/var/bmfk`:** update, restart the deployer, and deploy each project again. What was written
  meanwhile to `/var/bmfk/bmfk-deployer` or into a project's folder is not moved back by itself.

## 1.8.0 — 2027-01-02

A form in the server's console to make and change projects, and a sandbox that works on older systemd. Read *On the
server* if you run projects under systemd.

### Added

- **`bmfk ps monit`: a Projects screen, and `F7` for a new project.** The form has the questions of the hub's *New
  project*, checks them as they are typed by the rules the deployer applies, and warns about a port that is taken. The
  config values are typed right there, hidden. The config is written for the deployer (`600`, never over a file that is
  there), then `deploy.json` with the project's token is shown once, as plain text outside the full screen.
- **`F4` on a project: change it in the same form.** Only what you change in the form is changed in the file; the token,
  settings the form doesn't know and values of several lines stay as they are. Before saving it lists what changes, without
  the values, and what the deployer won't do for you, such as stopping the process of the old runner. Who may deploy and
  review counts at once, the rest with the next deploy.
- The form takes the values of each blue-green slot, not only its port.
- The deploy journal names who made or changed a project with the console, or made one with `bmfk project-config`, also
  behind `sudo` and `bmfk --as <user>`. Before, it only said that a project was added, or what was changed in its file.
- `bmfk project-config` asks for the memory limits and the readiness URL.

### Security

- **On systemd older than 254, projects ran without their sandbox, and nothing said so.** This is about projects with
  `"runner": "systemd"` on, for example, Debian 12 (252) and Ubuntu 22.04 (249); `systemctl --version` prints yours. A
  user's systemd can set up a sandbox only inside a user namespace. From 254 on it makes one by itself; before, it has to
  be asked to, and without it starts the process with nothing read-only and no private `/tmp`. The units say
  `PrivateUsers=yes` now.
- With `"isolate": true` the same servers did not start the project at all: the deploy failed with code 67 and the journal
  had `226/NAMESPACE`. It starts now.

### Changed

- The hub, the console and `bmfk project-config` check a new project with the same code. So `project-config` now refuses
  emails, phones and a `chmod` the hub refused (three octal digits: no setuid bit), and needs the login `deploy.json`
  signs in with; the hub takes several names in the nginx domain, as the deployer does.
- Where the kernel doesn't allow user namespaces, a project with the sandbox (the default) doesn't start, on every version
  of systemd; before, it could run without the sandbox. `bmfk ps startup` says what to change.
- In the sandbox, files of other users, root's too, are shown as owned by `nobody`. What the project may read is the same.
  systemd 254 and newer did this before.
- `bmfk ps show` compares the running process with the unit: `sandbox` says "NOT in effect" when the process has none.
- A deploy that fails because systemd couldn't set up the sandbox says so, instead of pointing at the app's log only.

### Fixed

- A new project whose only config values were those of its blue-green slots got no secrets file, though the hub's form said
  it would: the values went into the deployed code. Its slots' ports alone still don't make one.
- The docs said that with `secrets` a value is still written into `.json` and `.env` files, unquoted placeholders and ES
  modules. It isn't: such a deploy stops, with code 68 or 67, and the app is not started.

### On the server

Update the deployer, then deploy each project with `"runner": "systemd"` again: a unit is written only by a deploy. On
systemd older than 254 the sandbox starts to work with that deploy, so a project that writes outside its deploy folder and
its data folder gets `EROFS` there. Find such places first, or try it on a test server.

## 1.7.1 — 2026-12-31

A review of the whole framework, a template for a new service (`bmfk project init`) and a check of your own sources
(`bmfk check`). Read *Changed* before you upgrade, and *On the server* if you run a deployer. 1.7.0 was never
published: its changes are here.

### Security

Advisory: [GHSA-gj5x-3jg7-86r4](https://github.com/bmfk-api/core/security/advisories/GHSA-gj5x-3jg7-86r4), every version before
1.7.1.

- **An object from a request could change an SQL query** in two places: in the `fields` nested in a
  `dbField("…", { system: true, fields })` fragment, and in `DBService.escape()`. mysql2 writes an object as
  `column = value` pairs, so `{ "password": 1 }` in place of a password made a condition that is true for every row. An
  object is its JSON, as a string, everywhere now. Plain `fields` were always safe, and so was a value whose
  validation model says it is a string.
- **A value could leave its quotes on a MySQL server with `NO_BACKSLASH_ESCAPES` in `sql_mode`**, where a backslash
  escapes nothing. The mode of every new connection is read and that one switched off for the session (said once in
  the log); a connection where this fails is dropped.
- **`'@name'` between quotes of the query was an injection.** A value brings its own quotes, so a text closed the ones
  around it: `WHERE id = '@id'` worked with numbers, and found every row with `" OR 1=1 -- "`. The same with `*/` in the
  value of a condition that is commented out. Such a query is refused now with an error that says what to write; a number
  between quotes still works. `bmfk check` finds them in the sources (`quoted-placeholder`): run it on your projects.
- **The options of one HTTP method were partly ignored** when the method is written as `{ controller, … }`. The endpoint's
  `validationModel` didn't apply to it, so any body reached the handler. `ignoreInterceptor: false` and
  `allowInterceptorError: false` didn't close a method of a public endpoint. Its `internalCallParams` never reached the
  interceptor. The API documentation showed the checks and the sign-in all the same. What a method sets wins over the
  endpoint now (`false` and `null` too), what it leaves out is the endpoint's, and the request, the documentation, the
  monitor and the warning at the start read it in one place.
- **`InterceptorPayAuth` took every key where an endpoint's own list was empty.** `internalCallParams: []`, from a filter
  that found no partner, meant the keys of the constructor. It takes nobody now.
- **One statement per query.** `multipleStatements` was always on, so an injection could add statements of its own.
- **Only the first element of an array was validated.** With the model `{ items: [{ id: 0, qty: 0 }] }` a handler could
  get anything in `items[1]`. Every element is checked and converted now, against the model's sample (with several
  samples, those past the end against the last one); so is a body that is itself an array, and the list of users in the
  deployer's `setup.json`.
- **A deploy review could be bypassed.** While an approved archive was being installed, another upload could take its
  place on the disk and be installed as the approved one. The project is busy from the decision to the end of the
  deploy now, and the archive's SHA-256 has to be the approved one right before it is unpacked (error 73, nothing is
  deployed). Two decisions at the same moment both count, and a reviewer taken off the project can't decide any more.
- **The review page could leave changes out without saying so.** Code is always shown now, whatever it is called
  (`secrets.ts`), however large its lines and whatever bytes it holds; `.env` and `.npmrc` show which settings change,
  not their values; `package-lock.json` is compared package by package, with a warning for the same version with other
  content, an address of another package or a registry none came from before. Invisible characters are written out,
  and words that mix Latin with look-alike letters are pointed out. What can't be shown — binaries, keys, what is over
  the limits — is listed right above the Accept button, which waits until the comparison has loaded.
- **The deployer's user could become root through nginx.** nginx reads its configs as root, and the deployer's user, as
  which every project runs too, could write anything there and reload it. The folder belongs to root now, and the
  deployer has a small script of root's for what it needs: a site for a domain that goes to a local port, another port
  for an upstream, `nginx -t`, a reload — and everything back as it was when nginx refuses.
- **2FA secrets are encrypted on the disk (PCI DSS 8.3.2)**: the monitor's, the API documentation's, the hub's and the
  review page's. AES-256-GCM, each bound to its login, with a key of its own file: `2fa.key` beside the store (0600), or
  the file named in `BMFK_2FA_KEY_FILE` — keep it apart from the backups of the store. A key that is missing or
  another one refuses the sign-in and says so in the log; it is never taken for "no 2FA yet".
- **Many sign-ins at once could try more passwords than the lock allows**, because an attempt was counted only after
  its password had been hashed. It is counted before now, in the monitor, the API documentation, the hub and the
  review. The 2FA code asked inside a session (a new passkey, a restart) counts too, and reaching the limit ends that
  session. A login that doesn't exist takes as long as one that does; an IPv6 /64 is one address; two passwords are
  hashed at a time and 50 wait, so a flood of sign-ins no longer holds up the service.
- **Hub and review sessions end when the password or the 2FA secret changes** — before, they went on for up to eight
  hours — and with a hub session the monitors opened from it. So does a monitor or documentation session when the
  `totpSecret` in `access.json` changes.
- **A captured signed request could work a second time.** Used nonces were kept in a list of limited size: enough valid
  requests within the time window pushed an earlier one out. A nonce is kept now until its request is too old
  (`InterceptorSignedAuth`, `InterceptorPayAuth`): a million for one key, two million in all. A key over its limit gets
  `429` until its oldest nonces expire.
- **Logs and journals hide more.** A name is read by its words: `newPassword`, `x-auth-token`, `webhook_secret` and
  `dbpassword` count like `password`, `token` and `secret` — in JSON (also inside a JSON string), object dumps, `Map`s,
  forms, URLs, headers, XML and SQL. Names that only describe a secret stay readable (`passwordChangedAt`,
  `maxTokens`). Hidden now as well: sensitive values in a validation report, what `JSON.parse` quotes from a broken
  body or config, a URL's password with an `@` in it. The monitor's SQL statistics hold no values at all.
- **A line break in a request could pass for a log entry of its own.** `logLine()` starts the further lines of an entry
  with `  | ` and writes control characters out (`\x1b`, `\u202e`). Where your `output` prints `item.text`, print
  `logLine(item)`.
- **An exception with a numeric `code` went to the client as an answer**, with status `200` and every field it had: for a
  failed command that is its command line and its output. It is an unexpected error like any other now: `500`, the
  cause in the log.
- **An empty entry in an address list meant "everyone"**: `allowedIps: [process.env.OFFICE_IP ?? ""]` opened the
  endpoint. It is an error now, in `allowedIps`, `access.json`, `setup.json` and the project configs.
- **A scanner could fill the monitor's statistics**, in memory and on the disk: every path that doesn't exist got a
  counter of its own. They share one now, `(unknown path)`, and a history file of any size is read within limits.
- **`ws` 8.23.4, `mysql2` 3.27 and, in the built-in pages, `axios` 1.23.** The versions before have published
  advisories: a WebSocket client could end the process or use up its memory (`ws`), and the `NO_BACKSLASH_ESCAPES`
  above (`mysql2`).
- **`UID` takes its random digits from `crypto`**, not from `Math.random`. It is still a short id, not a secret: for a token
  or a link that gives access use `crypto.randomUUID()`.
- **How a release is made**: the job that builds and tests it can't publish; the one that publishes installs nothing and
  takes the tested file, checked by its SHA-256.

### Changed

- **Several statements in one query need `multipleStatements: true`** on the `DBService`; without it MySQL answers
  with a syntax error. Better: one query each, or `REQ_DBX`.
- **`REQ_DB` throws, `throwable` or not,** for a text in `'@name'` (see above) and for an object in `fields` that can't be
  JSON.
- **Validation is stricter.** Every element of an array has to fit. A number given as text is a decimal number and
  nothing else: `"12abc"`, `"0x10"` and `"1e999"` are refused, and so is a whole number too long to be kept exactly. An
  optional field given as `[]` or `{}` where the model has another type counts as missing. A default of `0`, `false` or
  `""` works. An email may have a `+`. At most 100 problems are listed.
- **An endpoint's `validationModel` checks every method of it**, a `{ controller }` method without a model of its own too
  (see above): requests that went through unchecked may get `400` now, and the log says which field. `validationModel: null`
  on the method checks nothing, as before; `uploads: null` takes no files.
- **`allowedIps: []` and an empty entry stop the start.** Leave `allowedIps` out where every address may call.
- **An exception thrown for the client needs an `httpStatus`** beside its `code`. Errors that aren't exceptions
  (`throw { ...DefaultErrors.BAD_REQUEST, details }`) go out as before.
- **`DBService.escape()` of an object is its JSON**, and with `type: "postgres"` a value is quoted as Postgres reads it.
- **`bmfk activate` checks the slot first**: one that was never deployed or whose last deploy failed is refused (74), and
  so is one nobody listens for on its port (75; only when the deployer writes the nginx config), and one that fails a
  readiness check (`APIService.addReadinessCheck`) which the live slot passes (76, with the reason). A slot that is starting
  has up to 20 s. What fails in both slots doesn't hold the switch, so a rollback works in an outage; `--force` switches to
  a slot that isn't ready, and the journal says so. A check of something that runs only in the live slot has to pass in
  standby now: `() => !APIService.isLive || consumer.running`. nginx is switched before the state: when it refuses, nothing
  is switched.
- **A blue-green state file that is damaged or gone stops deploys, switches and restores (45)** and says how to write it
  again. Before, it counted as a first deploy, which could go over the live slot.
- **A service without an `interceptor` says at the start what anyone may call**: in the log, and on stderr when the log
  has no `output`. Set `ignoreInterceptor: true` on the endpoints that are meant to be public and the warning is gone.
  `bmfk check` has the rule `no-interceptor` for it.

### On the server

- **`sudo npx @bmfk/api nginx-init`** where the deployer writes the nginx configs itself (every deployer set up before):
  it makes the folder root's and installs the script. Until then everything works as before, with a warning at the
  deployer's start. Afterwards a site is edited with sudo. Two deployers with one folder: once for the user of each.
  `sudo … deployer-init` does the same for a new deployer, and asks first when the folder has files of another user.
- **`npx bmfk encrypt-2fa`** encrypts the 2FA secrets enrolled before, once every app and the deployer run this version:
  an older one can't read them. Nobody enrolls again, nobody is signed out; `--decrypt` is the way back. Until then a
  store with plain secrets stays plain, with a warning at the start. A new store is encrypted from the first
  enrollment.
- **`"systemd": { "isolate": true }`** in a project config, see below.

### Added

- **`systemd.isolate`: a project that can't see the others.** All projects of a deployer run as one user, so any of them
  could read the code, the data and the secrets of the rest. With `"isolate": true` the process sees the system, its own
  code and its own data; the deploy roots, the secrets, the deployer's configs and the home folder are empty for it.
  Off by default: try it with each project. What it doesn't cover: signals to the other processes of that user, their
  journal, and ports on localhost. In `project-config`, the hub and the generator on the site.
- **`claim()` for a `jobStore` that several processes share** (`MicroserviceHost`; blue-green slots, pm2 instances, servers):
  it takes an operation in one step, so only one of them runs it. A store without it gets a warning at the start. The docs
  have [a store on MySQL](https://bmfk.net/docs/microservices#one-store-for-several-processes) to copy.
- **The `timezone` option of `DBService`**: `"Z"`, `"+03:00"` or `"local"` — a `Date` in `fields` is written in it, dates are
  read in it, and `NOW()` agrees. Without it a `Date` is written in UTC but read back in the process's zone; there is a
  warning at the start when the two differ.
- **TLS to MySQL: the `ssl` option of `DBService`.** `ssl: { ca: "/etc/ssl/db-ca.pem" }` (or `true` for Node's
  built-in CAs); `cert` + `key` for a server that requires a client certificate; `minVersion` `"TLSv1.2"` by
  default. The server's certificate is always checked, its chain and its name: mysql2 checks the name only with
  `verifyIdentity`, which is now always on, and never for an IP address, so `ssl` with an IP `host` stops the start
  (checking after the handshake would be too late — the password is already sent). No option turns the check off.
  After connecting, the server's own `Ssl_version` / `Ssl_cipher` must show the connection encrypted; they are
  logged and in `poolStatus().tls`. PEM values are text or an absolute path, read again with every new pool (a
  renewed certificate needs no restart), checked at start (a certificate, a key that belongs to it), and never
  logged. A database on another host without `ssl` gets a warning at start. CI runs a MySQL that accepts only TLS:
  a connection with the right CA works, another CA, another name and the built-in CAs are refused.
- **`bmfk project init [folder] [--name n] [--port p] [--db mysql]`: a new service from a template.** After
  `npm install @bmfk/api`, one command writes a project that runs (`npm run dev`) and deploys (`bmfk deploy`) as it
  is: `src/Main.ts` with `LogService` (to stdout, where the journal or pm2 keeps it), `APIService` and (with
  `--db mysql`) `DBService` wired up; `src/Config.ts` that reads `.env` locally and holds `_{{KEY}}_` placeholders for
  the deployer on the server; an interceptor on every endpoint (`src/auth/ApiKeyInterceptor.ts`: one key,
  constant-time comparison, refuses everything while the key is shorter than 32 characters); an example endpoint with
  a validation model; `.env` with a random key (mode `600`), `tsconfig.json` (`src` → `bin`), `.gitignore` (`.env`,
  `deploy.json`, `bin/`), and `AGENTS.md` / `CLAUDE.md` as `bmfk agents` writes them. The safe defaults stay as they
  are: production mode unless `NODE_ENV=development`, CORS same-origin only, monitor and documentation closed until
  `bmfk access-config`. It never overwrites a file — what exists is kept and listed — and adds to `package.json` only
  what it lacks. The test type-checks both variants against the library.
- **`bmfk mcp`: an MCP server for the AI assistant in a project.** On stdio, no dependencies, read-only: it writes
  no file, runs no project code, opens no port, and never reads deploy keys, `access.json` or secrets — only the
  project folder and the package's own docs. Tools: `docs_list` / `docs_get` / `docs_search` (the documentation of
  the installed version), `project_describe` (services, every endpoint with its route, public or not, validated or
  not — read from the sources), `check`, `validation_model` (what a model accepts, and whether a given request
  passes, so a handler doesn't repeat the checks) and `errors_list` (`DefaultErrors`).
- **`bmfk check [folder] [--json] [--strict]`: the sources checked against the framework's rules.** Errors: SQL built
  from request data (`${…}` or `+`), `dbField(req.data…, { system: true })`, `'@name'` between quotes, passwords and keys
  in the code, a PEM private key, CORS `"*"`, `isProductionEnvironment: false`, `trustedProxies` open to everyone, imports
  from `@bmfk/api/…`, `deploy.json` or `.env` outside `.gitignore`. Warnings: an `APIService` without an `interceptor`, a
  public endpoint without a comment saying why, `console.*`, an exception's message sent to the client, checks the
  validation model already does. Exit code 1 on an error (`--strict`: on a warning too), for CI.
  `// bmfk-check-ignore <rule> — why` skips a rule on its line. A project from `bmfk project init` passes clean (tested).
- **`bmfk agents` and `bmfk project init` add the server to `.mcp.json`** (Claude Code; the same entry works for
  Cursor and VS Code). Other servers in the file, and a `bmfk` entry of your own, stay as they are. The `AGENTS.md`
  section now says to run `bmfk check` after changing code.

### Documentation

- **A page of its own: [AI assistants](https://bmfk.net/docs/ai-assistants)** — `AGENTS.md`, the MCP server and how to
  connect it (Claude Code, Cursor, VS Code), `bmfk check` and its rules, and what an assessor will ask about these
  tools under PCI DSS: not in the cardholder data environment, no new component, no access to data, keys or
  production, and what stays with you (which assistants your secure development policy allows). The PCI DSS mapping
  gains 6.2.3 (`bmfk check` in CI as evidence for review) and the check in 6.2.4.

### Fixed

- **A query called without `await` could run after the `COMMIT` or `ROLLBACK` of its transaction**, on its own: after a
  rollback the row stayed for good, and every call reported success. A commit and a rollback wait for the queries called
  before them now. When one of those fails with `throwable` or `rollbackOnFail`, the queries behind it and the commit get
  `NO_TRX`, and nothing of the transaction is written.
- **A `throwable` query that can't even be written** (a text in `'@name'`, a value that can't be JSON) rolls its transaction
  back like any other that failed. And a query without an answer, in a transaction that has timed out, ends with `NO_TRX`:
  its caller waited forever.
- **A microservice operation could run twice.** Two calls with one `op` at the same moment both found nothing in a
  `jobStore` that answers asynchronously, or that two processes share: within one process they take turns now, between
  processes `claim()` does it (see *Added*). And an operation that ran longer than five minutes was forgotten while it ran,
  so a repeat started it again: its place in the store is renewed until the handler is done.
- **`/liveness` answered after 4 seconds.** A Kubernetes probe waits for one, so the pod was restarted over and over. It
  answers at once now; its `request` field, which was always `{}`, is gone (`/readiness` has the count).
- **A new install couldn't sign in to MySQL 8 without TLS** (`PUBLIC_KEY_RETRIEVAL_NOT_ALLOWED`), 1.6.0 included since `mysql2`
  3.27 came out: the driver asks the server for its key only when allowed. The library allows it where there is no `ssl`;
  with `ssl` it isn't needed.
- **`throwable: true` now throws whenever a query didn't run.** With no connection (`NO_CONN`, `NO_POOL`,
  `POOL_CLOSED`) or a transaction that is gone, the query came back with `error` instead of throwing, so code
  relying on `throwable` went on as if it had been written. A query in a transaction that no longer exists (rolled
  back by the `maxTransactionWaitTime` timer or after a failed query) now gets `NO_TRX` and never runs; before, it
  got a misleading `NO_CONN`. A queued `REQ_DBX` with a throwable item throws when it can't get a connection.
- **`REQ_DB_TBEGIN` and `REQ_DB_TCOMMIT` take `throwable`.** A failed commit (it is rolled back) or one of a
  transaction that is gone throws `DB_ERROR`; a begin that can't start throws instead of leaving `data` empty.
  Without it they still return the error, as before — the docs' transaction example didn't check it, so a commit
  lost to a dropped connection looked written. The example now passes `throwable` at every step.
- **The timeout timer and a commit could both end one transaction.** If the timer rolled a transaction back while it
  was committing, `commit()` removed another transaction from the list (`splice(-1, 1)`), which then was never ended,
  and released the connection a second time — the pool could hand one connection to two callers. Now a transaction
  is ended once: the timer leaves one that is committing, a commit of one being rolled back gets `NO_TRX`, and its
  connection goes back once.
- **`SELECT … FOR UPDATE` without `LIMIT` failed:** the default `LIMIT 100` was appended after `FOR UPDATE`. It now
  goes before a locking clause (`FOR UPDATE`, `FOR SHARE`, `LOCK IN SHARE MODE`, with `OF`, `NOWAIT`, `SKIP LOCKED`)
  and a final `;`. Which queries get the default limit is unchanged.
- **After a deadlock a transaction went on without being one.** MySQL rolls the whole transaction back, but the next
  queries ran on the same connection, each written at once, and the commit succeeded. The transaction ends there now:
  its other queries and the commit get `NO_TRX`. That goes for the queries called together with it as well
  (`Promise.all`): they were already on their way, and a row written by one of them stayed although the transaction had
  failed, so repeating the transaction wrote it twice. The queries of a transaction are now sent one by one, each after the
  answer to the one before. The same after a lock wait timeout that rolls back (`innodb_rollback_on_timeout`), and when
  `maxQueryTimeout` gave up on a query that the server then ended with a deadlock.
- **A transaction given up on because a query got no answer kept its locks** until the server had finished that query. The
  query is ended with `KILL QUERY` now.
- **Words in a value were read as SQL**: "limit" in a text took away the default `LIMIT 100`, "order by" cut the query
  that counts the rows, "ECONNREFUSED" in an error's text made a new pool.
- **`calculateCount`**: the count query had no time limit, whatever `maxQueryTimeout` said, and it is the slower of the
  two. And a count of 0 came back as no `total` at all.
- **An object in `fields` that can't be JSON** (a `BigInt` in it, a cycle) was written as `{}`. The query fails now.
- **After `Http.closeSharedAgent()` every request failed**: the closed connections stayed in use. The next request opens
  new ones.
- **A connection was lost for good** when a `throwable` query of a queued `REQ_DBX` failed.
- **A repeating task ended for good when it failed once**, or more often than its `maxRetries`: a night without a
  database, and it never ran again. It waits for its next planned run now, and neither a retry nor a long run moves
  the schedule. Stopping waits for the tasks that are running.
- **`DataProvider`: when its source failed, everyone else who was waiting waited forever.** They get the error.
- **A handler's `headers` are no longer sent in the response body.** `return { data, headers: { "Cache-Control":
  "no-store" } }` set the HTTP headers and also put `"headers": {…}` into the JSON — a `Set-Cookie` there showed
  the client, and the request journal, the cookie as data. Now the body (and the journal) carry only the envelope:
  `headers`, `rawResponse`, `file`, `redirect`, `blockResponse` and `ignoreHttpLogging` are instructions to the
  server and stay out of it.
- **`headers` now go on a redirect and a file too.** Before, only a JSON or `rawResponse` answer got them: a
  `Set-Cookie` on a sign-in that redirects, or a `Content-Disposition` on a file, was dropped. A redirect takes the
  status from `httpStatus` when it is 301, 302, 303, 307 or 308 (default 302). `rawResponse` is unchanged: `data`
  exactly as it is, without the envelope. A file answer with `ignoreHttpLogging` no longer reaches the request journal.
- **A request could hang without an answer**: data that can't be JSON (a `BigInt`, a cycle), a header with a line break.
  It is `500` now, the cause in the log. A handler that returned nothing and a broken path (`/api/item/%zz`) get JSON
  (`500`, `400`) instead of an HTML page; a body over the limit gets `413` instead of `400 Unknown request`.
- **Uploads**: a connection that broke off, or a disk that failed late, left its temporary files behind and could leave
  the request hanging; files left by a killed process are removed at the start (after a day). Form fields over the
  limits (200 fields, 1 MB each) are refused instead of cut, and a file of exactly `maxSize` is accepted.
- **Choosing a log level in the monitor switched the filter off**: from then on everything was logged.
- **A service written after the quick start logged nothing**: the example had no `LogService` with an `output`, so its
  entries, errors included, reached neither the journal nor pm2. The examples print to stdout now. If yours has none:
  `const logs = getDefaultLogOptions(); logs.output = item => console.log(logLine(item));`, and `new LogService(logs)`
  first in `Initializer`.
- **Project configs: one broken file held up every project.** The deployer goes on with the config the project had, says
  what is wrong, and serves the others. Of two configs with one name `<name>.json` is used, or none; `shop.json.bak` and
  other leftovers of an editor aren't read. A config that is broken when the deployer starts is no longer a removed
  project in the journal.
- **An app kept its data in the wrong folder under systemd** when its deployer has a `BMFK_DATA_DIR` of its own: the app
  gets it too.
- **A slot whose deploy failed halfway** could be made live. `bmfk status` shows it now, see `activate` above.
- **`bmfk activate` reported success when nobody had reloaded nginx**, and the traffic stayed with the old slot: a deployer
  that writes the nginx configs itself, a project without `bluegreen.on_switch`. It warns now. Root's script reloads nginx
  itself, so the command is optional, and the examples, the hub's form and the generator on the site no longer suggest
  `/usr/sbin/nginx -s reload`, which works only for root.
- **The next review compares with the last deploy** also for a project without a `review` block.

## 1.6.0 — 2026-12-09

### Deployer

- **`bmfk ps monit` is a console in the manner of Midnight Commander**: a menu line with four screens, framed
  panels, the F keys at the bottom, keyboard and mouse (clicks, the wheel). **Processes** — as before, the list and
  the chosen one live with its log, now with `F2` for the log level, a log you can scroll back in (`Tab` to it, `End`
  follows again), and restart/stop/start in a dialog where `No` is the default. **Deploys** — the deployer's journal
  with the chosen entry in full. **Alerts** — open and recent alerts of every running app. **Backups** — each
  project's backups, read-only (`F3` counts the sizes; a restore stays with `bmfk restore`: signed and logged).
  `1`–`4`, `Alt`+letter, `F9` or a click switch screens; `Esc` then a digit is an F key, for terminals that keep
  them. Still no dependencies and no port: a renderer of its own that redraws only the cells that changed, so it is
  light over SSH. Text from logs, apps and the journal is cleaned of escape sequences before it is drawn.

## 1.5.4 — 2026-12-05

### Changed

- **`"pm2"` is gone from the project config; `"runner"` is required**: `"systemd"`, `"pm2"` or `"none"` (files only,
  e.g. a static site). The two said the same thing and could disagree: `"runner": "systemd", "pm2": true` passed
  silently. A config with `"pm2"`, or without `"runner"`, is ignored with the command that converts it in the log:
  `npx bmfk migrate-configs <folder>` (`"pm2": true` → `"runner": "pm2"`, `false` → `"none"`; with `"runner"` it
  only drops `"pm2"`). The hub, `project-config` and the site no longer write it.
- **2FA is set up only within a window an administrator opens (PCI DSS 8.3.3).** Before, whoever first signed in
  with a monitor or hub user's password attached their own authenticator. Now `enroll_until` in the user's entry
  (`access.json`, `setup.json`) says until when the first sign-in may set up 2FA; after it the sign-in is refused (the
  usual answer; the log says why). `access-config` (`1`, and `o` for a lost phone), `setup-config` (`1`, `2`, and `t`),
  `deployer-init` and `approve` open it: 30 minutes by default, at most a day. A monitor or hub user without 2FA
  and without the field can't enroll until it is opened — `bmfk access-config` → `o`, `bmfk setup-config` → `t`.
  The wizards ask first for a hash the person made with `npx bmfk hash-password`, so the password never leaves them
  (8.3.5). The API documentation keeps setting up 2FA at the first sign-in; review sets it up from the emailed link.
  Every set-up is logged (`SECURITY: … 2FA set up`, with the address); the hub's and review's also go to Telegram and
  the person's email. The PCI DSS page lists, per requirement, how it works and where to look, and the procedure
  for adding a person.

### Deployer

- **`bmfk update`** updates the global install (`npm i -g @bmfk/api@latest`, or `--version x.y.z`) and restarts this
  user's deployers onto it — systemd or pm2 — checking that each answers again. Run from a project's copy it says how
  to update that instead. Deployed projects keep their own `@bmfk/api` until their next deploy.
- **`bmfk --as <user> <command> …`** runs any command as the deployer's user through sudo, with that user's `bmfk`, a
  clean environment and its systemd user manager: `bmfk --as bmfk ps list`, `bmfk --as bmfk setup-config`,
  `bmfk --as bmfk update`. `ps list` suggests it for a deployer of another user.
- **`bmfk ps monit`**, like `pm2 monit`: the processes on the left (↑↓ to choose), the chosen one live on the right —
  state, CPU and memory charts, requests, 5xx, event loop, heap, readiness and open alerts from the app, its last
  deploys, and its log as it comes. `r` restart, `s` stop or start (each confirmed), `l` the log alone, `e` errors
  only, `q` quit. No dependencies: a small renderer of its own. (`ps monit` was `ps watch` before; `watch` stays.)
- **The hints and docs said `sudo npx bmfk deployer-init`**, which a server without the package answers with 404:
  it is `sudo npx @bmfk/api deployer-init`.
- **`bmfk --version`** (`-v`): the version, where it is installed (global, a project, npx's cache), and Node's.
- **`bmfk ps list` shows the version** of what each process runs: its project's `package.json`, or `@bmfk/api` for a
  deployer from the global install. `↻` marks a version on disk newer than the running process (updated or deployed,
  not restarted). `ps` also takes a unit's name without `.service` (`bmfk-deployer`).
- **A step-by-step guide to the deployer** on the site (`/docs/deployer-guide`): install, where every file is, working
  as its user, updating, stopping and starting, people and projects, logs, and a table of what goes wrong and why.
- **The journal's rotation.** `sudo npx @bmfk/api deployer-init` asks for the journal's limits and writes
  `/etc/systemd/journald.conf.d/50-bmfk.conf` (kept on disk, a file at most 100 MB and a new one each day, 2 GB and
  90 days in all), then restarts journald. `bmfk ps startup` shows the limits in force (`journald.conf` and its
  drop-ins), how much the journal takes, and says when no limits are set. The guide shows how to ship the logs to a
  central store over TLS: rsyslog, `systemd-journal-upload` or a SIEM agent.
- **New projects: a service or a static site first.** `bmfk project-config` asks it before anything else and, for a
  site, skips dependencies, migrations, the runner and blue-green. The folder offered is inside a deploy root of
  `setup.json` (a `…/www` one for a site), in `project-config` and the hub; before, the hub offered `/var/www/<name>`
  even where the deployer would refuse it. The site's generator offers systemd first.

### Fixed

- **A monitor TOTP code could be used again in another process** of the same app — the other blue-green slot or
  another pm2 cluster worker — within its 90 seconds: each process remembered only its own used codes. The used
  steps are kept next to the 2FA store now (`monitor-2fa-used/`, files made with O_EXCL), as the deployer already
  did for the hub, review and `bmfk approve`.
- **An uploader could accept their own deploy.** A user in both `deployers` and `reviewers` got a review link for
  their own upload and, with `"mode": "any"`, deployed it alone. The uploader is now left out of the reviewers of
  that upload (no link), can't accept it, and an upload whose only reviewer is its uploader is refused (`403`).
- **`pckg/status`, `history` and `backups` showed every project** to any user with `can_deploy` — with each
  project's status token (the apps' credential for the slot query) and the deploy journal's addresses. They show
  only the projects the user may deploy (`deployers`, the project's `allowed_ips`) now, and never the token.
- **A failed sign-in said whether the password was right.** The monitor, the API documentation, the hub and the
  review page answered a wrong password with "Invalid user" and a right one without a code with "TOTP code must
  be 6 digits" — a password could be tested without the second factor. Every failure gets one answer now; the log
  says what failed. 50 failures from one address also lock that address, over all logins.
- **A request could make the validator throw:** an object in place of a string or a value (`{"toString": 1}`)
  answered `500` and wrote a CRIT line, without signing in. It is an invalid request now (`400`), and anything the
  validator can't handle is too.
- **Email fields looked up the domain's MX record on every request** — a DNS query for a domain the client chose.
  The check is syntax only now (at most 254 characters).
- **The monitor page had no security headers.** `sm/html` is sent with a Content-Security-Policy (`connect-src
  'self'`, no framing), `X-Frame-Options: DENY`, `nosniff` and `no-referrer`, like the hub, review and documentation
  pages. `X-Powered-By` is no longer sent.

- **Signed uploads were refused, and their signature didn't cover what was sent.** Since 1.5.2 multipart bodies are
  read by the framework, after the interceptor, into `req.data`/`req.files`; the signature check still read the
  request's raw body and files, which stayed empty. So every `bmfk deploy` to a 1.5.2 or 1.5.3 deployer got `401`, and
  a signature over an empty body would have been accepted with any fields and file. Now the Signature header also
  carries the signed `digest` (sha256 of the fields and files), so a request with files is checked before its body is
  read — key, time, nonce and the signature itself: a wrong one writes nothing — and the fields and the sha256 of the
  files as received must match the digest before the handler runs. The deployer also refuses an unknown user or an
  address outside `allowed_ips` before the archive is read. A client from before 1.5.4 (no `digest`) can't send
  files: update `@bmfk/api` in the project that deploys. Tested end to end over HTTP with real multipart.
  New: `uploads.before(req)`, a check of an endpoint's own before its files are read.
- **One request could stall any service for minutes, without signing in.** Every request body goes through log
  redaction, and three of its rules (connection strings, JWTs, magstripe tracks) backtracked over their input: a
  60 KB body blocked the event loop for 3 s, a 10 MB one for minutes — the deployer included. All rules are linear
  now (bounded parts; PEM blocks found in one pass, and a BEGIN without END hides the rest); a body of 10 MB is cut
  before the rules with a 64 KB margin that is dropped after them, so a value cut in two never shows. Logged in
  5 ms instead of minutes. Log lines other than INFO are kept up to 64 KB (they had no limit). Should the regex
  engine still give up on a huge text, the text is hidden, not logged unchecked. New: `LogService.sanitizeClip(text,
  max)`. `sanitizeSql` (every query of a transaction, and every query with `debug`) had the same flaw: a 32 KB word in a
  value took 4 s. A column name is now looked for only where a word starts.
- **`bmfk ps log` works like `tail -f`**: in a terminal it shows the last 100 lines (`-n`) and then follows;
  `--no-follow` prints and returns, as does a script. A bmfk app's lines, which carry their own time, no longer get
  the journal's time in front of it too.
- **Log lines could drive the terminal.** A request's text in the log (a path, a header) can carry escape sequences;
  `bmfk ps log` printed them as they were, so a client could clear or retitle the operator's terminal. Escape
  sequences and control characters are dropped now, in `ps log` and `ps monit`, and from the apps' readiness details
  and alerts.
- **The hub's new project offered `ci` as its deploy user** — a login that need not exist. It now offers the signed-in
  operator when they may deploy (else the first user who may), and refuses a deploy user that isn't among "Who may
  deploy this project": the deployer would refuse every upload signed as it.

## 1.5.3 — 2026-12-05

1.5.2 was tagged but never published: its release stopped on this.

### Fixed

- **A refused upload broke the connection instead of answering.** A multipart request to an endpoint without
  `uploads`, or over a limit, was answered and the connection closed while the client was still sending, so the
  client saw a broken connection (EPIPE) instead of `415` / `413`. The rest of the body is now read and dropped, up
  to the size limit, and the answer arrives; past the limit the connection is closed. The same for a request the
  interceptor refuses on an endpoint that takes files.

## 1.5.2 — 2026-12-05

### Breaking: files only where an endpoint takes them

- **`uploads` on an endpoint (or one method)** lets it receive `multipart/form-data`: `{ maxFiles, maxSize, types,
  fields }` (defaults 1 file, `fileLimit`, any type, any field). **Everywhere else a multipart request gets `415`**
  before anything is read or written; before, any route took files, ahead of the interceptor.
- **Read after the interceptor**: a caller it refuses never gets a file onto the disk. Form fields join `req.data`
  and are validated. Over a limit `413`, a type or field not accepted `415`.
- **Temporary files are removed after the response** (they stayed in `uploads/` for good): `mv()` a file to keep it.
  They have random names (600) in the data folder's `uploads/` (700).
- **`req.files` keeps its shape** (`name`, `size`, `mimetype`, `tempFilePath`, `md5`, `mv()` with a promise or a
  callback) and adds `sha256`; its type is `IUploadedFile` from `@bmfk/api`. `express-fileupload` is gone, `busboy`
  reads the uploads. The deployer's `pckg/add` declares its one archive. `bmfk migrate` lists the uses of `req.files`.

### Deployer setup

- **The deployer installs like pm2:** `npm i -g @bmfk/api && bmfk deployer-init`, as the user it will run as. It
  has no folder of its own any more: its settings go to `~/.bmfk/<name>/deployer.json` (with `setup.json` next to
  them), and its systemd unit (or pm2 file) runs the deployer that ships in the package. Update:
  `npm i -g @bmfk/api@latest && bmfk ps restart bmfk-deployer`. Run from npx's cache it refuses, as npm may clear it.
  `approve`, `project-config` and `setup-config` find it from any folder. With sudo, the new user gets npm's
  global folder in its home and the same install. A deployer with `bin/Main.js` keeps working as it is:
  `deployer-init` in its folder, or given a folder, sets one up there as before.
- **`deployer-init` checks it may write its files before the first question.** Run by a user who doesn't own the
  deployer's folder (an admin over another user's deployer), it stopped at the very end with `EACCES`. Now it
  says at once which file is whose and how to go on: as that user (`sudo machinectl shell <owner>@`), or with
  `sudo npx bmfk deployer-init`. The data folders are checked as they are asked, and a write that fails anyway
  names the file and its owner.
- **`bmfk ps list` looks better and says more:** a line about the machine on top (host, uptime, load per CPU,
  memory and disk with bars), the count of online, stopped and failing processes, a table with rounded borders,
  CPU and memory with bars, threads, and a totals row. Colours mark what needs a look (failing, restarts, 5xx,
  high CPU); a narrow terminal drops the least needed columns first. `watch` shows the same.

### AI assistants

- **Notes for them in the package:** `AGENTS.md` (the shape of a service and the rules that keep code right:
  validation models, errors, `REQ_DB` placeholders, secrets, safe defaults) and the whole documentation as
  Markdown in `docs/`.
- **`bmfk agents [folder]`** adds a section to the project's `AGENTS.md` pointing at them, and makes `CLAUDE.md`
  import it. Run again, it updates only its own section.
- **The site** serves `/llms.txt`, `/llms-full.txt` and every page as `/docs/<page>.md`.
- **JSDoc on the public API**, shown by editors on hover and read by assistants from the `.d.ts`: every option of
  `getDefaultOptions` with its default, `IEndpointHandler` and per-method `IHandler`, `BaseEndpoint`, `IRequest`,
  `IResponse`, `IError`, `DefaultErrors`, `IInterceptor`, `Initializer`, `BaseService`, `ValidationModel`,
  `REQ_DB` / `IDBQuery` / `dbField` options, `Http`, the log functions, the microservice and WebSocket options.
  The build keeps comments now (`removeComments: false`), so they reach the `.d.ts`.
- **`context7.json`** in the repository: what Context7 indexes, and the rules it gives assistants.
- **npm keywords** for search: typescript, validation, microservices, mysql, systemd, monitoring, 2fa, ed25519,
  security, rest.

### Fixed

- **A refused deploy answered HTTP 200**, with the error inside `data`. `pckg/add` now answers with the error's
  status (401 unsigned or unknown user, 403 out of bounds or not a deployer, 400 a wrong token…); a deploy that
  goes through keeps its answer as before. `bmfk deploy` shows such an answer as the server refusing the deploy,
  not as a network failure, from old deployers and new ones alike.

## 1.5.1 — 2026-12-04

### Deployer setup

- **`deployer-init` says who holds a busy port** — the process, its user, its folder and how it runs (a systemd
  user unit, a system unit, pm2) — and offers to stop it for good with the commands it shows (an old deployer:
  disable and remove its unit, or `pm2 delete` + `pm2 save`). Its data stays. With sudo it checks the deployer's
  port before the plan and can stop a process of another user; without, only the user's own.
- **`bmfk ps list` shows what it doesn't manage:** processes in `bmfk-*` units of other users (an old deployer
  left running under another account, and its projects) or of this user without a unit file, with the command
  that stops each. Found through `/proc`, so no sudo is needed to see them.

## 1.5.0 — 2026-12-04

### Breaking: deployer users

- **One user per person in `setup.json`, with what they may do as flags.** `users`, `reviewers` and `operators`
  become one list: `{ login, public_key, password, email, can_deploy, can_review, hub_access }`. `can_deploy`
  needs `public_key`; `can_review` a password hash and an email; `hub_access` a password hash. One password and
  one 2FA for the review page and the hub. What keeps a user from doing what their flags say is logged at start.
- **Deploys are signed only.** Deploy passwords, `require_signature` and `hash-password --deployer` are gone:
  a `deploy.json` with a `password` instead of a `privateKey` is refused with `npx bmfk deploy-key deploy.json`
  as the fix. The deployer keeps no secret that deploys.
- **Each project names its `deployers`** (users with `can_deploy`); a project without them can't be deployed by
  anyone — before, no list meant every user. **`reviewers`** moves to the top of the project config, and a
  non-empty list turns review on; `review` keeps `mode` and `ttl_hours` (was `ttlHours`).
- **The hub is for users with `hub_access`:** every project, each monitor opened as admin. Roles per project
  (`operators[].projects`) are gone.
- **Converting:** `npx bmfk migrate-configs <folder>` turns a `setup.json` and project configs from before 1.5
  into the new format (a project without `users` gets every deploy user by name), hashes plain passwords left
  in them, copies the originals aside and verifies the result. A deployer with an old `setup.json` refuses to
  start, and an old project config is ignored — both with that command in the log. `setup-config` refuses an old
  file with the same advice.
- **`IDeployerUser`** (exported type) is the new user shape.
- **Tools follow:** `bmfk setup-config` (add a user and choose what they may do; set a key, a password, an
  email), `deployer-init` (the first users with their rights), `project-config` (deployers and reviewers picked
  from the users who may), the hub's new project and Users and secrets (one kind, "Deployer user", with
  checkboxes), the site's config generator.

### Breaking: bounds — where projects may go

- **`setup.json` says where projects may go:** `deploy_roots` (a project's `destination` must be inside one),
  `nginx_dirs` (`nginx.config_dir`), `secrets_roots` (`secrets.dir`, `secrets.file`) and `switch_commands`
  (`bluegreen.on_switch`, word for word). **`deploy_roots` is required:** without it the deployer doesn't start
  (a reload without it keeps the previous setup). Paths are compared after
  resolving symlinks; projects can't overlap each other or the deployer's own folders; system folders can't be
  roots, and a setup with one is refused as a whole.
- **Checked** at start (in the log), on every deploy, switch and restore (`403`, code 72), in the hub's new
  project, in `project-config` and in `approve`. `setup-config` → `b` sets them, `deployer-init` asks for them,
  and `migrate-configs` takes them from the existing projects (and adds `deployers` to projects that had none).

### Deployer hub: proposals, approved on the server

- **`can_admin`** (with `hub_access`): the hub's new project and Users and secrets can **send to the server for
  approval** — a new project (with its deploy user's new key) or a user (new, or new rights, key, password or
  email; only what is given changes). Proposals wait in `<projects_path>/.pending/` (`600`), which the deployer
  never reads, for at most 14 days; a project or login waits once at a time.
- **`bmfk approve`** (with **`can_approve`**): in the deployer's folder, asks the approver's login and 2FA code (the
  hub's and the review page's), shows each proposal with what the deployer would refuse, asks for the project's
  config values (never sent from the browser), and applies or declines it. Nobody approves their own proposal.
  Proposals, approvals and declines go to the deploy journal.
- **A 2FA code works once** across the hub, the review page and `bmfk approve`, though they run in different
  processes: the used step is recorded in `<projects_path>/.review/2fa-used/` (`600`).
- **`can_admin` and `can_approve` can be proposed too**, like any right: the approver sees them called out. Nobody
  approves a change of their own user; the first approver is set in `setup.json` (by hand or `setup-config`).

### Deployer setup: one command on a fresh server

- **`sudo npx bmfk deployer-init`** prepares the server first, showing the commands and asking before them: the
  deployer's user (no password, no sudo, linger), the deploy roots, its SSH keys (copied from the admin's or
  pasted; never made on the server), `bmfk` without npx for it (`~/.npm-global`), and, with nginx, a folder for
  the deployer's configs (included from `conf.d`, `nginx -t`) with a sudoers rule only for
  `systemctl reload nginx` (`visudo`-checked). Then it continues as that user (`runuser`): installs
  `@bmfk/api`, asks the usual questions with these filled in, writes the deployer's own nginx site and reloads
  nginx; at the end `certbot --nginx` for its domain. Run again, it adds only what is missing; root writes into the
  user's home only through real folders. Before, deployer-init refused to run as root.
- **`project-config`** offers the nginx folder and the switch command of `setup.json`.

### Endpoints

- **`allowedIps`** on an endpoint or on one method: only these client addresses may call it — IPs and CIDR
  subnets, IPv4 and IPv6. The address is `req.ip` (`X-Real-IP` from a trusted proxy, the connection's address
  otherwise), so a client can't fake it. Others get `403` before the interceptor and the handler, logged with the
  address; with lists on both the endpoint and the method, both must allow it. An invalid entry stops the start.
  The monitor's inventory shows `ipRestricted`.

### Fixed

- **`deployer-init` fell back to pm2 silently** when systemd's user manager was out of reach on Linux. It now
  says why, how to fix it (linger, SSH as that user, `machinectl shell`) and asks before using pm2; the pm2
  next steps repeat how to move to systemd.

### Deployer

- **`bmfk project-config` lists the deployer's users** who may deploy and review, with numbers — pick by number
  or login; a login not there is kept with a warning. The deploy user of `deploy.json` is picked the same way,
  and the upload address comes from `review_url`.
- **`bmfk project-config` asks what runs the project** — systemd (the default), pm2 or none — and the monitor
  page the hub opens (`monitor_url`); before, it offered pm2 only.

## 1.4.2 — 2026-12-02

### Fixed

- **`bmfk deploy-key` refused an empty or missing `deploy.json`** as "not valid JSON". It now starts it from
  scratch, says what is wrong with a file that doesn't parse, and lists what the file still needs (`name`,
  `token`, `host`).

### Deployer

- **`bmfk deployer-init` says how and where to make a deploy key** (`npx bmfk deploy-key deploy.json` on the
  machine that deploys, or the hub's key button) and what a public key looks like; so does the error for a
  wrong one.
- **Deploy users can wait:** `deployer-init` no longer needs a public key before anything exists. `users` in
  `setup.json` is optional now: without it the deployer starts, says so in the log and refuses every deploy;
  the wizard's next steps say how to add one. `setup-config` can save a file with no users left.
- **`bmfk setup-config` → `k` adds a user with a public key** in one step; before, a user had to be added with
  a password first.

## 1.4.1 — 2026-12-02

### Fixed

- **`bmfk deployer-init` proxied only deploys.** The nginx block it prints now has `review/` (the reviewers'
  page) and `hub/` (the operators' hub) too; before, both answered 404 from outside.

### Deployer

- **`bmfk deployer-init` knows the hub:** it asks for operators (password hashed, 2FA at the first sign-in),
  the addresses allowed to open the hub (`hub_allowed_ips`) and the deployer's public `https://` address,
  which sets `review_url`; the next steps print the hub's address and `bmfk history`.
- **It explains the public key** it asks for: each deploy user's own, made by `npx bmfk deploy-key deploy.json`
  on the machine that deploys.
- **Warnings before writing anything:** the user is in `sudo`, `wheel` or `admin` (a broken app would get full
  sudo — use a user of its own, e.g. `bmfk`), and the data folder is `/var/bmfk` from 1.0/1.1 (run
  `bmfk data move` first to keep it in `~/.bmfk`).
- **A systemd user manager out of reach** (`deployer-init`, `bmfk ps`, `bmfk ps startup`) now says what helps:
  linger, SSH as that user, or `sudo machinectl shell <user>@ /bin/bash` for a user without a login.

## 1.4.0 — 2026-12-01

### Fixed

- **`"true"` in a boolean field answered `500`.** The validator turned the string into `true`, then called
  `.trim()` on it for the `"false"` check and threw. `"true"` and `"false"` (as in `?paused=true`) are
  accepted again; other strings get `400`.

### Monitor

- **Installable (PWA)** on a phone or a computer: `sm/manifest.webmanifest`, a service worker (`sm/sw.js`)
  that keeps only the page for an offline start and never caches API answers, and icons.
- **Phone view** (a narrow screen or `?view=mobile`): version, uptime and slot, open health alerts, requests
  and server errors per minute, latency p95, CPU, memory, event loop delay, database pools, and the last hour
  of each — no logs. `?view=full` opens the whole console. A new dashboard endpoint `sm/summary` gives all of
  it in one answer; requests, 5xx and latency are counted per minute for the last hour.
- **TV view** (`?view=tv`): alerts at all times, the *Now*, *Traffic* and *Resources* screens in turn every
  15 s. The TV is **paired** instead of signing in: it shows a code and a QR code, an admin approves it
  (`sm/device/approve`, Settings → Devices), and the TV gets a token of its own — dashboard only, 30 days,
  stored as a hash in `monitor-devices.json`, revoked in the monitor, and invalid once its approver is no
  longer an admin. A code is valid for 10 minutes and works once; at most 5 pending codes per address.
- **Passkeys** (Face ID, Touch ID, Windows Hello) can replace the TOTP code at sign-in: login + password +
  passkey. Adding one needs a fresh TOTP code. WebAuthn is verified on `node:crypto` (ES256, EdDSA, RS256;
  user verification required; single-use challenges; the signature counter checked), with no new
  dependency; the public keys are kept in `monitor-passkeys.json`. Passkeys need https (or localhost) and
  the page's address to match the `Host` header.
- **Other services:** a list of other services' monitors kept in the browser (Settings → Hosts, and on the
  sign-in screen); opening one goes to that service's own monitor.
- Alerts and the summary: the server's memory in use is measured on Linux only. macOS reports only free
  pages, so it always looked full and opened a `memory` alert.

### Deployer

- **Who may deploy a project, and from where.** A project config can list `users` (deployer logins from
  `setup.json`) and `allowed_ips` (IPs and CIDR subnets). Deploys, switches and restores of that project from
  anyone else get `403`, checked after the deployer's sign-in and its own `allowed_ips`. Unknown logins and
  address lists that don't parse are reported at start; a broken list refuses every request for the project.
  `bmfk project-config`, the website's generator and the hub's new-project form ask for both.

### Deploy journal

- The deployer writes down every deploy, upload for review, review decision, switch, rollback and restore:
  who, from which address, when, the outcome or the error (redacted), the slot and whether it took the
  traffic, the deployed version, the archive's SHA-256 and size, and the duration. Before, only blue-green
  projects kept a short history (200 entries, without addresses or outcomes) in their state file.
- Project config changes too: a project added or removed, and the names of the changed settings and config
  keys — never values.
- `<projects_path>/.audit/deploys-YYYY-MM.jsonl`, mode `600`, append-only; months older than the last three
  are gzipped and kept, nothing is deleted.
- Read it with **`bmfk history [config] [--all] [-n N]`** (new endpoint `pckg/history`, deployer user auth
  like `status`), on the new **Deploys** page of the deployer's monitor (`sm/deploys`, roles `it` and
  `admin`), and in the hub (`hub/history`, the operator's projects only).

### Deployer hub

- **One page for every project** (`<baseEndPoint>hub/html` on the deployer, behind `allowed_ips`): up or
  down, blue-green slot, version, uptime, requests and 5xx per minute, event loop p99, heap and memory, and
  open health alerts of each process — read over the control channel, refreshed every 15 s, trouble first.
- **Operators**: a new `operators` list in `setup.json` — `login`, `password` (a hash), and `projects`:
  project name (or `"*"`) → monitor role `admin`, `it` or `analytic`. Sign-in: password and a TOTP code,
  enrolled at the first sign-in. The 2FA store is the reviewers' one (`.review/reviewers-2fa.json`): a
  reviewer with the same login uses the same code, with no second enrollment. Lockout after 10 failures,
  sessions end after 15 min idle or 8 h; an operator removed from `setup.json` is signed out at once.
  Wrong passwords stored as plain text, unknown roles and duplicate logins are logged at start and reload.
- **Face ID / Touch ID** in the hub as in the monitor: a passkey replaces the code (login + password +
  passkey), added with a fresh code; kept in `<projects_path>/.hub/passkeys.json`.
- **New project** (**+** in the hub, `hub/project/draft`, `hub/project/hints`): every setting of a project
  config, with hints — process (systemd or pm2), config as key/value pairs, secrets file, deploy steps,
  blue-green slots, nginx, health checks, monitor URL, review with reviewers from `setup.json`, emails and
  phones — checked as the deployer checks it, given as a command to paste over SSH, the deployer user's public
  key and `deploy.json`. Config values and the signing key stay in the browser; the token and its hash are
  made on the deployer; nothing is written on the server.
- **Who may open the hub:** `hub_allowed_ips` in `setup.json` (IPs and CIDR subnets). Set, the hub answers only
  these addresses, whatever `allowed_ips` says; absent, `allowed_ips` decides. `bmfk setup-config` (h) and the
  website's generator set it.
- **Users and secrets** (the key button in the hub, `hub/credentials`): a login, a strong password generated in
  the browser and the entry to paste for a deployer user (Ed25519 pair made in the browser), a deploy reviewer,
  a hub operator, a monitor or documentation user (`access.json`), a project token, a microservice key.
  Passwords are hashed on the deployer in the format each place checks; nothing is stored or logged.
- **Open monitor** signs the operator in to the project's monitor without its own sign-in: the deployer
  asks the app over the control socket (new operations `sso` and `sso-end`) for a ticket — single use, valid
  for 60 s — and opens `<monitor>#sso=<ticket>`; the fragment never reaches a server log, and the page
  takes it out of the address bar. The monitor (new endpoint `sm/sso`) opens a session `deployer:<login>`
  with the role the deployer gave, for at most 1 h, even if the app has no monitor users of its own.
  Signing out of the hub ends these sessions. Such a session can't add passkeys, pair displays or restart
  the process. Where the monitor is: the project config's new `monitor_url`, or `https://<nginx.domain>`
  with the app's monitor path.
- Passkeys: `PasskeyStore` holds one store (the monitor's or the hub's); the reviewers' 2FA file is read
  and written by `DeployerTotp`, shared by the review page and the hub, with one used-code record per
  login across both.

## 1.3.0 — 2026-11-29

### Breaking

- An invalid request gets `400 Wrong params` with `details: "invalid request"` only. The validator's report
  (missing fields, types, allowed values) showed anyone how to build a valid request; it now goes to the
  log with the trace id, and outside production to `error.stack`. `validationDetails: true` on an endpoint,
  or on one method of it, sends the report as before — for forms that show the user what to fix.
- A request with `validationModel=1` no longer gets the endpoint's validation model (with every `$__`
  option) instead of running the handler; the field is now an ordinary one. Partners see the models in the
  API documentation, behind its sign-in.

### Server

- **Health alerts.** The service watches CPU (90 % of a core over 5 min), memory (90 % of the V8 heap
  limit, of the process's memory limit or of the server's memory, over 2 min), a traffic drop (the last
  10 min at half the 10 min before or less, from 100 requests; the live slot only), the database (no
  connection for 30 s, every pool connection busy for 30 s, 5 queries of 1000 ms or more in 5 min) and
  clients at the threat monitor's high level. Each problem is one `open` event and one `resolved` event,
  with a debounce per check, on the new signal `S_ALERT`; `Alerts.list()` gives the open ones and the log
  gets an `ALERT` line per event. Thresholds in the new option `alerts`; `false` turns a check, or all of
  them, off; a value out of range stops the start.
- Control channel: a new operation `alerts` gives the events after a cursor, for the deployer.
- Stopping: the services' `finishService` run one by one, the last started first (they ran all at once), each
  for up to 5 s. A service started after the database finishes while the pool is still open.
- `MysqlAdapter`: a query failing while the service stops recreated the pool ("Connection looks dead,
  recreating pool", "Connecting to mysql", then "Can't close MYSQL pool!"). Once `finish()` starts, the pool is
  never recreated, its timers stop, and a new query gets `POOL_CLOSED` (queries of an open transaction still
  run). Failures at the same time recreate the pool once, not once each.
- `MysqlAdapter`, after a loss of the database: recreating the pool first waited for the old pool to close,
  and a connection stuck behind a query that never answers (the network gone, not refused) keeps that wait
  until the OS gives up on the socket — about 15 minutes on Linux — while every query met the closed old
  pool. The new pool now serves at once; the old one closes in the background and its connections still
  hanging after 5 s are destroyed. At most one recreation per 5 s (mysql2 replaces broken connections on
  its own). A query waits for a free connection at most `acquireTimeout` ms (default 30000, `0` = no limit),
  then gets `NO_CONN`; a rollback of an abandoned transaction gives up after 10 s and drops the connection.
- `MysqlAdapter`: the five slowest queries per minute (the monitor's database panel) are kept without their
  values — strings, numbers and hex literals become `?` — instead of the full query with only sensitive
  columns masked: a value can be an email, a name or an id.
- `MysqlAdapter`: the `maxTransactionWaitTime` option is honoured; it was always 2 min.
- Monitor: a long endpoint description (or a structured one) is one line with an ellipsis; the whole text
  shows when the endpoint is opened. A non-text description no longer breaks the filter.
- Documentation: a "Database" page and README section (options, queries and macros, transactions, timeouts,
  what happens when the database goes away).
- `MysqlAdapter`: `poolStatus()` adds the time of the last successful query and of the last failure to
  reach the database (with its code); `S_STAT_REGISTRATE_SQL_REQUEST` carries the database id and the
  query's duration.

### Deployer

- Watchdog reads the alerts of every project it runs (systemd or pm2) over the control channel every
  15 s and sends them to Telegram and the project's emails: one message when an alert opens, one when it
  resolves. An alert that opens again within 15 min of the last message waits out the 15 min and is
  sent ("alert again") only if it is still open; alerts of a process that restarted are reported
  resolved. Telegram marks alerts with ⚠️.
- `bmfk deployer-init` writes `"watchdog": true` into `setup.json`: crash reports, readiness and alerts
  were off until it was added by hand. The config generator's setup.json has it too.
- The rules of the `systemd` block (`settingsProblems`, `memoryBytes`) moved to `ConfigRules`, which
  has no Node imports, so the config generator on the website checks the block the same way the
  deployer does. `SystemdUnit` re-exports them; nothing changes for the deployer.
- `buildProject` (the generator's project config) takes `runner: "pm2" | "systemd"` and a `systemd`
  block; it writes `"runner"` explicitly (`"none"` for a static site), `"pm2"` only for pm2 and leaves
  out empty systemd fields and pm2 flags of a systemd project.
- `shellWrite` writes a path starting with `~/` into the home folder of whoever pastes the command
  (`"$HOME"/'…'`): the generator's default paths are now under `~/.bmfk`, like the data folder.

### Package

- `homepage` is the site, https://bmfk.net; the README links to it.
- README brought up to 1.2: a "Processes: systemd or pm2" section (`runner`, the `systemd` block, start at
  boot, `bmfk ps`, crash reports, graceful stop, readiness checks, the control channel), the data folder in
  `~/.bmfk` and `bmfk data move`, `deployer-init` on systemd, `shutdownTimeoutMs`, https deploy hosts,
  SQL masking and `logLine`, the API documentation page's own-origin sign-in.

## 1.2.0 — 2026-11-28

### Server

- **Data folder: `~/.bmfk/<project>` by default** (was `/var/bmfk/<project>`), so nothing needs sudo and
  each user's projects stay in that user's home (folders 0700). `/var/bmfk` is still used while it
  holds a project folder this user can write to — said once at start — and `BMFK_DATA_DIR` still wins.
  `bmfk data move [--yes]` moves the folders to `~/.bmfk` and leaves a link in place of each, so paths
  already written into deployed code keep working; deploy each project once afterwards. A user without
  a home folder keeps `/var/bmfk`.
- `logLine(item)`: a log item as a stdout line. Under systemd (when stdout goes to the journal) it
  starts with the level for journald, so `journalctl -p warning` and `bmfk ps log --errors` find
  warnings and errors. The deployer made by `deployer-init` uses it.
- Monitor: restart works for an app the deployer runs as a systemd unit, too (it was pm2 only); the
  confirmation is the process name. The restart now goes through the graceful stop. A new log source
  `journal` reads the unit's systemd journal.
- Graceful stop. On SIGTERM or SIGINT (a deploy, `systemctl stop`, `pm2 restart`) the server stops taking
  connections, closes idle ones, and lets requests in progress finish for up to `shutdownTimeoutMs`
  (default 10 s); then the rest are cut and the services' `finishService` run, so a database pool is
  never closed under a running request. A request on a kept-alive connection during the stop gets 503
  with `Connection: close`. A second signal exits at once. Under pm2 give it time to finish:
  `--kill-timeout 12000` in the pm2 flags (pm2's own default is 1.6 s).
- `APIService.addReadinessCheck(name, check)`: what must work for the app to serve (a database, a
  queue). `GET /readiness` answers 503 while a check fails or the app is stopping, without saying why
  (it is public); the reasons go to the log, once per change, and to `bmfk ps show`. With no checks
  nothing changes.
- Control channel. When the deployer starts an app (systemd or pm2) it passes a unix socket path in
  `BMFK_CONTROL_SOCKET` (`<data folder>/<project>/control[-<slot>].sock`); the app listens on it, mode
  0600, so only the same user can connect, and no port is opened. A fixed set of operations: `ping`,
  `metrics` (requests and 5xx per minute, requests in progress, connections, event loop delay and load,
  heap), `ready` (the readiness checks with reasons), `refresh-live`, `loglevel`. A change of log level
  is logged by the app. An app started any other way has no socket.

### Deployer

- `"runner": "systemd"` in a project config runs the app as a systemd user unit,
  `bmfk-<project>[-<slot>].service` in `~/.config/systemd/user`, instead of pm2. The unit is written
  on every deploy and restore, enabled (it starts at boot once `loginctl enable-linger` is set for the
  deployer's user) and restarted; a process that is not still running 3 seconds later fails the
  deploy. The unit restarts the app whenever it exits, stops it with SIGTERM, and by default keeps it
  in a sandbox: read-only system and home, private `/tmp`, writable deploy and data folders only.
  Settings go in a `"systemd"` block (`node_args`, `env`, `memory_max`, `stop_timeout`, `sandbox`); values
  that would need escaping in a unit file are refused before anything is written.
- `bmfk ps`: the processes under systemd, pm2-style, straight from systemd (works while the deployer
  is down). `bmfk ps list` shows id, project, slot, state, pid, uptime, restarts, memory, cpu, port and
  whether it starts at boot, then pm2's processes if pm2 is there. `bmfk ps log <id|name|all>` with
  `-f`, `-n`, `--errors`, `--since`; `show`, `start`, `stop` (also keeps it from starting at boot),
  `restart`. `bmfk ps startup` checks what a start at boot needs (linger, a journal kept on disk, the
  user's systemd) and prints the commands to fix it; it never runs sudo. Ids are kept in the units and
  don't change between deploys; a project name means both its slots. `bmfk ps watch [-i 2]` redraws the
  list until Ctrl+C. `bmfk ps show` adds peak memory, threads and disk read/write (the unit turns on
  `IOAccounting`; shown where the io controller is delegated to the user).
- `bmfk ps list` and `watch` add what the apps say over the control channel: requests and 5xx per
  minute, event loop delay (p99) and heap, in yellow when there are 5xx, the loop stalls (≥ 200 ms) or
  the heap is over 80 % of its limit; pm2 processes started by the deployer too. `bmfk ps show` adds the
  version, live or standby, log level, requests in progress, connections and each readiness check with
  its reason. `bmfk ps loglevel <id|name|all> [level]` shows or changes the log level until the next
  restart.
- A switch of blue-green slots tells both slots over their control sockets at once; each asks the
  deployer for its state, so `APIService.onLiveChange` (crons, queue consumers) follows within a
  second instead of at the next poll. Slots without the channel catch up as before.
- `systemd.memory_high`: above it the app is slowed down and pushed to free memory (`MemoryHigh`), before
  `memory_max` kills it; it must be below `memory_max`.
- Watchdog: processes under systemd are checked every 10 seconds. A crash that systemd restarted, a
  crash loop (systemd gave up) and a recovery go to Telegram and the project's emails. Restarts are
  reported at most once per process per 5 minutes, with the count. `bmfk ps stop` is not reported.
- `bmfk deployer-init` on Linux runs the deployer as a systemd user unit by default (pm2 on request, or
  where systemd's user manager isn't reachable): it writes `bmfk-<name>.service`, starts and enables it,
  and runs `bmfk ps startup`. The deployer's own unit has no sandbox and no `NoNewPrivileges`, since it
  writes the projects' folders and nginx files and its switch hook may use sudo. pm2 is no longer
  needed with systemd.
- `bmfk ps startup` also checks user namespaces, which the units' sandbox needs, and warns when
  AppArmor restricts them.
- pm2 stays: without `"runner"`, `"pm2": true` still means pm2 and `"pm2": false` starts nothing.
  `"runner": "none"` is the same as `"pm2": false`.

## 1.1.1 — 2026-11-27

Fixes from a security review of 1.1.0.

### Breaking

- Monitor: a user without a role (or with an unknown one) gets no access. It used to get `admin`. Set
  `role` (`admin`, `it`, `analytic`) on every monitor user; the service names the users without one at
  startup, and `npx bmfk access-config` shows them as "no role — no access".

### Security

- SQL kept for diagnostics — the longest queries in the monitor's database panel, transaction failure
  reports, `debug` query logs — is masked: values of columns with a sensitive name (password, token,
  cvv, pan, card_number, exp, …) in `col = value` and `(cols) VALUES (…)`, and card numbers anywhere
  (Luhn). `LogService.sanitizeSql()` does it.
- Failed sign-ins (monitor, documentation, deploy review): the counters are bounded (10 000 logins) and
  forget failures older than the lockout time, so sign-ins with random logins can't grow memory. A
  locked login stays locked.
- `host` option: the address to listen on (`"127.0.0.1"` behind nginx on the same machine). Without it
  the service listens on every interface, as before, and says so at startup. `bmfk deployer-init` writes
  `host: "127.0.0.1"` for the deployer.
- Deploy review: a journal entry that can't be written goes to the log in full, instead of being dropped.

- `InterceptorPayAuth`: the result (`req.interceptorResult`, which the request log records) no longer
  contains the shared key — everything of the key entry but `key`. The log masks fields named `key`,
  `secretKey`, `hmacKey`, `sharedKey`, `signingKey` too. If PayAuth ran with real keys and the request log
  was on, replace those keys: they could be read in the monitor's log by the `it` and `admin` roles.
- `InterceptorSignedAuth`: two copies of one request checked at the same time could both pass (the nonce
  was recorded after the asynchronous checks). A nonce is now held while its check runs, and used nonces
  are shared by every instance in the process.
- `InterceptorSignedAuth`: a form field with several files is refused — only one file's hash per field was
  signed, while the handler got them all. File names and MIME types are not signed: don't trust them.
- Deploy review: an upload in the moment between the approval and the start of the deploy could replace
  the approved archive, and the new one was deployed. The project now stays busy from the approval on,
  and only the archive with the approved hash is deployed.
- Deploy review: an unreadable or damaged reviewers' 2FA file refuses sign-in (and says so in the log)
  instead of offering a new enrollment that would overwrite it.
- API documentation page: served by the API, it signs in only to its own origin; `?host=` (which could send
  the password and code to another server) is ignored there. The page is sent with a Content-Security-Policy
  (`connect-src 'self'`).
- `REQ_DB` with `throwable`: the database's message (tables, constraints, values) no longer goes into the
  error's `details`, which the client gets; it is logged and kept in the stack (dropped in production).
- Deploy: `host`, `switch_host` in `deploy.json` and `review_url` in `setup.json` must be https; http only to
  localhost (an SSH tunnel).
- Deploy with `secrets`: a config value that would be written into the code (an ES module project, a
  placeholder outside a quoted string in a CommonJS `.js`/`.cjs`) stops the deploy instead of a warning —
  it would also land in every backup.

### Deployer

- `bmfk project-config`: the description defaults to the project name. Left empty, the config failed the
  deployer's own validation.
- The project name rule lives in `ConfigRules`, with the other rules the config generator on the website
  shares with the CLI (password length, logins, scrypt hash format, the project config it builds).

## 1.1.0 — 2026-11-24

Security fixes reported by @sorokin-vladimir in #2–#5, reworked so existing PayAuth clients keep working.

### Security

- `InterceptorPayAuth` **v2** (`PayAuth v=2`): the signed message is `bmfk-payauth-v2`, method, path, key id,
  `ts` (epoch milliseconds only), nonce and `b64`, one per line, so a request is bound to its endpoint and key.
  `InterceptorPayAuth.sign()` builds the header and `b64` for a client.
- `InterceptorPayAuth` **v1** stays as it was for clients (`b64 + ts + nonce`, `ts` in seconds or
  milliseconds), with the replay fixed on the server: digits moved from the end of `ts` to the start of the
  nonce gave a new nonce with the same signature. Signatures are now remembered with nonces, for the whole
  window, across every endpoint. A key that signs with v1 is logged once; `{ kid, key, v1: false }` turns
  v1 off for that key.
- `InterceptorPayAuth`: a key that isn't hex, or is shorter than 16 bytes, fails at startup (a per-call
  key refuses the request). A non-hex key used to be decoded to a few bytes or to an empty key, and with an
  empty key anyone could sign.
- `REQ_DB` fields: options (raw SQL with `system: true`, `ignoreInUpdate`, …) come only from the new
  `dbField(value, options)`. A plain `{ value, system: true }` from request data was put into the SQL as is.
  **Breaking:** a plain object with `value` and only option keys now fails with an error naming the field;
  any other object or array is stored as escaped JSON. `bmfk migrate` rewrites such literals to `dbField()`.
- `REQ_DB` nested `fields` (`@name` inside a value) fill only a raw fragment (`system: true`): inside an
  escaped value they could close its quotes. `0`, `""`, `false` and `null` are filled in too; they were
  skipped and left `@name` in the SQL.
- Validation: only the model's own keys are fields. `constructor`, `toString` and other `Object.prototype`
  names passed into the request data unchecked.

### Deployer

- `bmfk project-config` and `bmfk setup-config` find the deployer made by `bmfk deployer-init` (its
  `bin/Main.js` in the current folder, else `/var/bmfk/bmfk-deployer`). The project config is saved into
  the deployer's projects folder by default, not the current folder, and `setup-config` opens its
  `setup.json`.
- `bmfk project-config`: when a project requires review, the wizard checks the deployer's `setup.json`.
  It names reviewers that are not there, asks for `review_url` if it is missing (the review page,
  `<deployer address><baseEndPoint>review/html`) and warns when no notifier is set. Uploads are refused
  until all three are in place.
- `bmfk project-config`: the `deploy.json` it writes has no password placeholder; the wizard points to
  `bmfk deploy-key`, which adds the signing key.

## 1.0.1 — 2026-11-24

### Release process

- Published from CI through an npm Trusted Publisher (OIDC): no npm token exists anywhere. The release
  workflow checks that npm supports it (11.5.1+) and waits for approval on the `npm` environment.

## 1.0.0 — 2026-11-23

First release of `@bmfk/api`: a TypeScript framework for HTTP API services on Node.js, built so that a
service written with it holds up in a PCI DSS assessment without extra plumbing. One `npm install` brings
the HTTP server, the database adapters, an operations console, API documentation and a deployer.

### Requirements

- Node.js 24 or later (the supported LTS lines; tested on 24 and 26).
- One entry point: everything is imported from `@bmfk/api`. Paths inside the package (`@bmfk/api/dist/…`)
  are closed by `exports`.
- On servers, a data folder `/var/bmfk/<project>/` owned by the service user (override: `BMFK_DATA_DIR`).
  Without it the service falls back to a folder beside the code and says so at startup.

### What is in it

- **Endpoints.** Express 5 under the hood, endpoints declared as classes, request and response types
  `IRequest` / `IResponse`, file uploads, raw responses, interceptors for authentication, and a trace id
  on every response (`X-Request-Id` and `traceId`).
- **Validation models.** A model is a sample object with typed fields, `min` / `max`, allowed values,
  optional fields and nested objects. A number sample is only the type; bounds are always explicit.
- **Databases.** `MysqlAdapter` and `PostgresAdapter`, both drivers included; queries go through `REQ_DB`.
- **Signed microservice calls.** Each service has an Ed25519 key pair (`bmfk ms-key`). The caller signs
  every request, and the host signs every answer, bound to that request. Hosts list their callers and what
  each may call, optionally limited by address. An operation id runs an operation once across retries.
  Signed calls go over https only (plain http only to localhost).
- **Signals.** `Signal` and `Req` for messages and requests inside a service. A subscriber that throws does
  not stop the others.
- **Outgoing HTTP client.** `Http` with timeouts and latency metrics per host. Requests are not retried
  unless a call asks for it, so a payment is never sent twice by accident. `skipLogging` records a call
  with its origin only, for requests whose URL or body must not reach the journal.
- **Logging and redaction.** Card numbers, CVVs, passwords, tokens and keys are redacted before anything is
  written or shortened, in the log, the request journal and the outgoing request journal. Logged objects
  are never modified.
- **Operations console** (`sm/html`). Metrics that survive restarts and deploys, logs, request journals
  searchable by trace id, threats, blocked IPs, and restart. Sign-in with a password hash and mandatory
  TOTP, roles, short sessions and lockout. Users live in `access.json`, re-read on change.
- **API documentation** (`doc/html`) for partners, generated from the endpoints and their models. Same
  sign-in as the console: password hash, TOTP enrolled at the first sign-in, 15-minute idle and 8-hour
  sessions, lockout.
- **WebSocket server** on the same port, with origin checks, authorization within a time limit, and limits
  on message size, rate and connections.
- **IP blocking** and threat monitoring that records probing clients.
- **Deployer.** Deploys signed with Ed25519 (the server keeps only public keys), blue-green releases with
  liveness checks and rollback, backups and restore, optional deploy review by a second person, secrets
  injected on the server so they never live in the repository, `npm ci --omit=dev`, Telegram
  notifications and an audit trail. `bmfk deployer-init` sets up a deployer on a server in one
  interactive run.
- **CLI** `bmfk`: deploy, activate, status, backups, restore, key and token generation, password hashing,
  config wizards (`bmfk wizards`), `deployer-init`, and `migrate` for projects on the legacy server.

### Secure by default

- CORS allows only the API's own origin until you list others. `"*"` means any origin, never with
  credentials.
- Production mode unless `NODE_ENV=development`.
- A failure returns only a code and a generic message to the client; the cause and the stack stay in the
  log under the same trace id.
- Passwords and tokens in configs must be hashes (salted scrypt); plain text is refused. Comparisons run in
  constant time.
- The deployer accepts signed requests only.
- A WebSocket server does not start without `onAuthorize`, unless it is declared `public: true`.
- Proxy headers are trusted only from `trustedProxies` (loopback by default).
- Uploads go to `/var/bmfk/<project>/uploads` with mode 0700, not to `/tmp`.
- The console and the documentation are closed until `access.json` exists; by default it is read from
  `/var/bmfk/<project>/access.json`.

### Supply chain

- Published only from CI, from a release tag, with npm provenance. Each GitHub release carries a CycloneDX
  SBOM.
- `npm audit`: 0 vulnerabilities. `esbuild` and `@babel/parser` are optional peer dependencies, loaded only
  by `bundle`.

### Coming from the legacy server (6.x)

1.0 is a new product, not an upgrade: it does not talk to 6.x services or deployers, and it does not read
their files. `npx bmfk migrate` rewrites a project's imports, scripts and validation models and lists what
is left to do by hand. Read the
[migration guide](https://github.com/bmfk-api/core/blob/main/docs/migration-from-legacy.md) before
moving a service.
