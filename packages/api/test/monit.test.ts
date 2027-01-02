import "./helpers";
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "fs";
import os from "os";
import path from "path";
import { IMonitSource, MonitApp, detailLines, readBackups, sparkline } from "../src/apiServer/deployment/Monit";
import { formatJournalLine, parseShow, sanitizeTerminal, IPsRow } from "../src/apiServer/deployment/Ps";
import { renderUnit, listUnits, IUnitInfo } from "../src/apiServer/deployment/SystemdUnit";
import { BACKUP_META } from "../src/apiServer/deployment/BackupManager";
import { Screen, textWidth } from "../src/apiServer/deployment/tui/Screen";
import { CLASSIC, MONO } from "../src/apiServer/deployment/tui/Widgets";
import { TInputEvent } from "../src/apiServer/deployment/tui/Input";
import { serverContext } from "../src/apiServer/deployment/ProjectFiles";
import { ControlError } from "../src/apiServer/control/Control";

const plain = MONO.ink;

test("monit: charts", () => {
    assert.equal(sparkline([0, 50, 100], 3, 100), "▁▅█");
    assert.equal(sparkline([5], 4, 100), "   ▁");
    assert.equal(sparkline([], 3), "   ");
});

test("monit: details — app metrics, readiness, open alerts, the last deploys", () => {
    const r = { id: "2", name: "shop", slot: "blue", state: "online", pid: "4123", uptime: "3h 0m", restarts: "0", mem: "182 MB", cpu: "4.2%",
        port: "8081", boot: "✓", bad: false, rpm: "120", epm: "0", lag: "12ms", heap: "50 MB", hot: false, cpuPct: 4.2, memBytes: 1, threads: "11" } as IPsRow;
    const lines = detailLines(r, undefined, { cpu: [1, 2, 3], mem: [1, 2, 3] }, {
        version: "2.4.1", chartWidth: 10,
        metrics: { requestsPerMin: 120, errorsPerMin: 0, inFlight: 2, connections: 5, loopDelayP99Ms: 12, loopDelayMeanMs: 3, loopUtilizationPct: 5, heapUsed: 50 * 1024 * 1024, heapLimit: 2 * 1024 ** 3, rss: 1 } as any,
        ready: { ready: false, checks: [{ name: "db", ok: false, detail: "timeout\x1b]0;owned\x07", ms: 5 }] },
        alerts: [{ id: "cpu", kind: "cpu", state: "open", severity: "warning", text: "CPU 92% for 5 min", value: 92, threshold: 90, since: 0, at: 0 } as any],
        deploys: [{ at: Date.UTC(2026, 11, 4, 17, 25), project: "shop", action: "deploy", result: "ok", user: "ci", version: "2.4.1", slot: "blue" }],
    }, plain);
    const text = lines.join("\n");
    assert.match(text, /pid 4123 · ↺ 0 · 2\.4\.1 · port 8081/);
    assert.match(text, /req\/m 120 · 5xx\/m 0 · lag p99 12ms/);
    assert.match(text, /ready ✗ db: timeout$/m, "control sequences from the app are dropped");
    assert.match(text, /⚠ CPU 92% for 5 min/);
    assert.match(text, /deploy ok ci 2\.4\.1 blue/);
});

test("log lines can't drive the terminal: escape sequences and control characters are dropped", () => {
    assert.equal(sanitizeTerminal("ok\x1b[2J\x1b]0;title\x07\x1b[31mred\x1b[0m\r\nend\x07"), "okredend");
    assert.equal(sanitizeTerminal("a\tb"), "a  b");
    const line = formatJournalLine(JSON.stringify({ MESSAGE: "GET /x \x1b[2Jcleared", PRIORITY: "6" }), false, plain)!;
    assert.ok(line.endsWith("GET /x cleared"), line);
});

// ---- the application, on a fake server ----

function units(): IUnitInfo[] {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "monit-units-"));
    for (const [id, name, project, slot] of [[1, "shop-blue", "shop", "blue"], [2, "ledger", "ledger", null]] as const)
        fs.writeFileSync(path.join(dir, `bmfk-${name}.service`), renderUnit({ id, name, project, slot, port: String(8080 + id),
            workingDirectory: `/var/node/${name}`, node: "/usr/bin/node", entry: `/var/node/${name}/index.js`, sourceMaps: false,
            dataDir: `/tmp/${project}`, control: `/tmp/${project}/control.sock`, settings: {} } as any).text!);
    return listUnits(dir);
}

const SHOW = [
    "Id=bmfk-shop-blue.service\nActiveState=active\nSubState=running\nMainPID=4123\nNRestarts=0\nMemoryCurrent=190840832\nCPUUsageNSec=1000000000\nActiveEnterTimestampMonotonic=1000000000\nUnitFileState=enabled\nResult=success",
    "Id=bmfk-ledger.service\nActiveState=failed\nSubState=failed\nMainPID=0\nNRestarts=10\nUnitFileState=enabled\nResult=start-limit-hit",
].join("\n\n");

function fake() {
    const calls: string[] = [];
    const list = units();
    const src: IMonitSource = {
        units: () => list,
        states: async () => parseShow(SHOW),
        ask: async <T>(_sock: string, op: string, args?: Record<string, unknown>): Promise<T> => {
            calls.push(`ask ${op}${args?.level ? " " + args.level : ""}`);
            if (op === "ping") return { logLevel: "info" } as T;
            if (op === "loglevel") return { level: args!.level, before: "info" } as T;
            if (op === "alerts") return { boot: "b", seq: 2, open: [{ id: "cpu", kind: "cpu", state: "open", severity: "critical", text: "CPU 99%\x1b[2J", value: 99, threshold: 90, since: Date.UTC(2026, 11, 8, 10), at: 0, seq: 1 }],
                events: [{ id: "memory", kind: "memory", state: "resolved", severity: "warning", text: "memory back to 40%", value: 40, threshold: 85, since: 0, at: Date.UTC(2026, 11, 8, 9), seq: 2 }] } as T;
            if (op === "metrics") return { requestsPerMin: 7, errorsPerMin: 0, inFlight: 0, connections: 1, loopDelayP99Ms: 3, loopDelayMeanMs: 1, loopUtilizationPct: 1, heapUsed: 1, heapLimit: 100, rss: 1 } as T;
            if (op === "ready") return { ready: true, checks: [] } as T;
            throw new Error("no " + op);
        },
        version: (u) => u.name === "ledger" ? "1.1.0" : "2.4.1",
        bmfk: () => true,
        sys: () => ({ host: "srv1", uptimeSec: 86400, load: [0.1, 0.2, 0.3], cpus: 2, memTotal: 4 * 1024 ** 3, memFree: 2 * 1024 ** 3, disk: null }),
        uptime: () => 5000,
        follow: (u, errorsOnly, onLine) => {
            calls.push(`follow ${u.name}${errorsOnly ? " errors" : ""}`);
            for (let i = 0; i < 40; i++) onLine(JSON.stringify({ MESSAGE: `${u.name} line ${i}`, PRIORITY: "6", __REALTIME_TIMESTAMP: "1765000000000000" }));
            onLine(JSON.stringify({ MESSAGE: "evil \x1b]0;pwned\x07\x1b[2Jend", PRIORITY: "3" }));
            return () => calls.push(`unfollow ${u.name}`);
        },
        action: async (a, u) => { calls.push(`${a} ${u.name}`); },
        deploys: () => [
            { at: Date.UTC(2026, 11, 8, 12), project: "shop", action: "deploy", result: "ok", user: "ci\x1b]0;x\x07", version: "2.4.1", slot: "blue", ip: "10.0.0.5", durationMs: 42_000, sha256: "ab".repeat(32), size: 2_000_000 },
            { at: Date.UTC(2026, 11, 7, 12), project: "ledger", action: "restore", result: "failed", user: "igor", detail: "copy failed" },
        ],
        backups: async () => [{ project: "shop", bluegreen: true, active: "blue", root: "/var/node/shop", enabled: true,
            backups: [{ version: 1, project: "shop", slot: "green", createdAt: Date.UTC(2026, 11, 1), user: "ci", reason: "deploy", appVersion: "2.4.0", name: "2026-12-01_00-00-00-shop-green", sizeKb: null }] },
            { project: "ledger", bluegreen: false, active: null, root: "/var/node", enabled: false, backups: [] }],
        projects: () => [
            { file: "shop.json", project: "shop", description: "The shop\x1b[2J", destination: "/var/node/shop", runner: "systemd", bluegreen: true, active: "blue", domain: "shop.example.com", deployers: ["ci"], reviewers: ["lead"] },
            { file: "old.json", project: "old.json", description: "", destination: "", runner: "", bluegreen: false, active: null, domain: "", deployers: [], reviewers: [], problem: "it has no \"deployers\"" },
        ],
        newProject: () => "no deployer here",
        editProject: () => "no deployer here",
    };
    return { src, calls };
}

const key = (name: string, extra: object = {}): TInputEvent => ({ type: "key", name, ...extra });

async function setup(cols = 120, rows = 32) {
    const { src, calls } = fake();
    const app = new MonitApp(src, CLASSIC, () => { });
    const s = new Screen(cols, rows);
    await app.refresh();
    app.draw(s);
    const show = () => { app.draw(s); return s.text().join("\n"); };
    return { app, s, calls, show };
}

test("monit app: the processes screen — menu, the list, the chosen one, its log, the F keys; every size", async () => {
    const { app, s, show } = await setup();
    const text = show();
    assert.match(s.text()[0], /Processes +Deploys +Alerts +Backups +Projects/);
    assert.match(text, /srv1/);
    assert.match(text, /● shop blue +2\.4\.1/);
    assert.match(text, /✖ ledger +1\.1\.0/);
    assert.match(text, /req\/m 7/);
    assert.match(text, /shop-blue line 39/);
    assert.match(text, /evil end/, "a log line can't retitle or clear the terminal");
    assert.match(s.text().at(-1)!, /^ 1Help .* 5Restrt .* 6Stop .*10Quit/);
    const out = s.flush();
    assert.ok(!out.includes("\x1b]") && !out.includes("\x1b[2J"));
    for (const [c, r] of [[80, 24], [200, 50], [40, 12]]) {
        const small = new Screen(c, r);
        app.draw(small);
        assert.equal(small.text().length, r);
        for (const l of small.text()) assert.equal(textWidth(l), c);
    }
});

test("monit app: an app that hasn't finished starting is `starting` in the list, its details, the summary and the projects", async () => {
    const { src } = fake(), ask = src.ask;
    let open = false;
    src.ask = async (sock, op, args) => { if (!open) throw new ControlError(`${op}: the app has no control socket open`, "unreachable"); return ask(sock, op, args) as any; };
    const app = new MonitApp(src, CLASSIC, () => { }), s = new Screen(120, 32);
    const show = () => { app.draw(s); return s.text().join("\n"); };
    await app.refresh();
    assert.match(show(), /◐ shop blue +2\.4\.1/);
    assert.match(show(), /◐ starting .*pid 4123/);
    assert.match(show(), /the app hasn't finished starting: see its log/);
    assert.match(show(), /● 0 online +◐ 1 starting/);
    app.handle(key("5", { ch: "5" }));
    await app.refresh();
    assert.match(show(), /shop +starting +systemd/);
    open = true;
    await app.refresh();
    assert.match(show(), /shop +online +systemd/);
});

test("monit app: choosing another process follows its log; restart and stop ask first; F2 sets the log level", async () => {
    const { app, calls, show } = await setup();
    app.handle(key("down"));
    await app.refresh();
    assert.deepEqual(calls.filter(c => c.includes("follow")), ["follow shop-blue", "unfollow shop-blue", "follow ledger"]);
    assert.match(show(), /ledger line 39/);

    app.handle(key("f5"));
    assert.match(show(), /Restart ledger\?/);
    app.handle(key("enter"));
    assert.ok(!calls.includes("restart ledger"), "No is the default");
    app.handle(key("r", { ch: "r" }));
    app.handle(key("y", { ch: "y" }));
    await new Promise(r => setTimeout(r, 10));
    assert.ok(calls.includes("restart ledger"));
    assert.match(show(), /✓ restart ledger/);

    app.handle(key("up"));
    await app.refresh();
    app.handle(key("f6"));
    assert.match(show(), /Stop shop blue\?/);
    app.handle(key("escape"));
    assert.ok(!calls.includes("stop shop-blue"));

    app.handle(key("f2"));
    await new Promise(r => setTimeout(r, 10));
    assert.match(show(), /\(•\) info/);
    app.handle(key("down"));
    app.handle(key("enter"));
    await new Promise(r => setTimeout(r, 10));
    assert.ok(calls.includes("ask loglevel db"), calls.join(","));
    assert.match(show(), /✓ shop blue: info → db/);

    app.handle(key("f4"));
    assert.ok(calls.includes("follow shop-blue errors"));
    app.handle(key("f3"));
    assert.ok(!show().includes("║ ● shop blue"), "log only: no list");
    app.handle(key("f10"));
    assert.equal(app.quit, true);
});

test("monit app: the mouse — the menu, the list, the wheel on the log, the F key bar", async () => {
    const { app, s, calls, show } = await setup();
    const rows = s.text();
    const ledgerRow = rows.findIndex(l => l.includes("✖ ledger"));
    app.handle({ type: "mouse", action: "down", button: 0, x: 5, y: ledgerRow });
    await app.refresh();
    assert.ok(calls.includes("follow ledger"));
    const logRow = rows.length - 5;
    app.handle({ type: "mouse", action: "wheel-up", button: 0, x: 80, y: logRow });
    assert.equal(app.log.back, 3);
    assert.match(show(), /↑3 \(End: follow\)/);
    app.handle({ type: "mouse", action: "down", button: 0, x: 1, y: rows.length - 1 });
    assert.match(show(), /Help/);
    app.handle(key("enter"));
    const alertsX = rows[0].indexOf("Alerts");
    app.handle({ type: "mouse", action: "down", button: 0, x: alertsX, y: 0 });
    assert.equal(app.screen, 2);
});

test("monit app: deploys, alerts and backups — from the journal, every app, the projects folder; nothing from them drives the terminal", async () => {
    const { app, s, show } = await setup(140, 32);
    app.handle(key("2", { ch: "2" }));
    await app.refresh();
    let text = show();
    assert.match(text, /when +project +action +result +user/);
    assert.match(text, /shop +deploy +ok +ci +2\.4\.1 +blue +42\.0s +10\.0\.0\.5/);
    assert.match(text, /ledger +restore +failed +igor/);
    assert.match(text, /archive sha256 abab/);
    const narrow = new Screen(78, 22);
    app.draw(narrow);
    assert.match(narrow.text().join("\n"), /when +project +action +result +user +version +║/, "narrow: the last columns go, the rest keep their width");
    assert.ok(!s.flush().includes("\x1b]"));
    app.handle(key("down"));
    assert.match(show(), /copy failed/);

    app.handle(key("a", { alt: true }));
    await app.refresh();
    text = show();
    assert.match(text, /⚠ shop blue +critical +open .*CPU 99%/);
    assert.match(text, /· shop blue +warning +resolved .*memory back to 40%/);
    assert.ok(!s.flush().includes("\x1b[2J"));

    app.handle(key("f9"));
    await app.refresh();
    text = show();
    assert.match(text, /shop +2026-12-01_00-00-00-shop-green +2\.4\.0 +green +deploy +ci/);
    assert.match(text, /ledger +backups off/);
    assert.match(text, /blue-green, live: blue/);
    assert.match(text, /bmfk restore \[config\.json\] 2026-12-01_00-00-00-shop-green/);
});

test("monit backups: read from the deployer's projects folder — only names, folders and slots", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "monit-backups-"));
    const projects = path.join(root, "projects"), node = path.join(root, "node");
    fs.mkdirSync(projects); fs.mkdirSync(path.join(node, "shop"), { recursive: true });
    fs.writeFileSync(path.join(projects, "shop.json"), JSON.stringify({ name: "shop", destination: path.join(node, "shop"), backup: true, token: "x", config: { db_password: "secret" } }));
    fs.writeFileSync(path.join(projects, "shop_state_.json"), JSON.stringify({ active: "blue" }));
    fs.writeFileSync(path.join(projects, "bad.json"), JSON.stringify({ name: "../etc", destination: "/etc" }));
    fs.writeFileSync(path.join(projects, "broken.json"), "{");
    const b = path.join(node, "2026-12-01_10-00-00-shop");
    fs.mkdirSync(b);
    fs.writeFileSync(path.join(b, BACKUP_META), JSON.stringify({ version: 1, project: "shop", slot: null, createdAt: 1, user: "ci", reason: "deploy", appVersion: "1.0.0" }));
    const list = await readBackups(projects);
    assert.ok(Array.isArray(list));
    assert.deepEqual(list.map(p => [p.project, p.root, p.bluegreen, p.backups.map(x => x.name)]), [["shop", node, false, ["2026-12-01_10-00-00-shop"]]]);
    assert.ok(!JSON.stringify(list).includes("secret"));
    assert.match(String(await readBackups(path.join(root, "missing"))), /Can't read .*missing/);
});

test("monit app: projects — what runs, what isn't used and why; without a deployer F7 says so", async () => {
    const { app, s, show } = await setup(140, 32);
    app.handle(key("5", { ch: "5" }));
    await app.refresh();
    const text = show();
    assert.match(text, /shop +online +systemd +blue +ci +\/var\/node\/shop/);
    assert.match(text, /old\.json +✗ not used/);
    assert.match(text, /approved by lead/);
    assert.match(s.text().at(-1)!, /7New/);
    assert.ok(!s.flush().includes("\x1b[2J"));
    app.handle(key("down"));
    assert.match(show(), /it has no "deployers"/);
    app.handle(key("f7"));
    assert.equal(app.form, null);
    assert.match(show(), /no deployer here/);
});

test("monit app: a new project from F7 to its deploy.json, which is shown once, outside the screen", async () => {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "monit-new-"))), projects = path.join(root, "projects"), setupPath = path.join(root, "setup");
    for (const d of [projects, setupPath]) fs.mkdirSync(d);
    fs.writeFileSync(path.join(setupPath, "setup.json"), JSON.stringify({ deploy_roots: [path.join(root, "node")], review_url: "https://deployer.example.com/", users: [{ login: "ci", can_deploy: true }] }));
    const { src } = fake(), shown: string[] = [];
    src.newProject = () => ({ context: () => serverContext({ projectsPath: projects, setupPath, baseEndPoint: "/api/" }, root), portFree: async () => true, onSwitch: "" });
    let fail = false;
    const app = new MonitApp(src, CLASSIC, () => { }, async (text) => { shown.push(text); if (fail) throw new Error("gone"); });
    const s = new Screen(100, 30), show = () => { app.draw(s); return s.text().join("\n"); };
    const type = (text: string) => { for (const ch of text) app.handle(key(ch, { ch })); };
    const settled = async () => { for (let i = 0; i < 200 && app.form; i++) await new Promise(r => setTimeout(r, 10)); };
    await app.refresh();
    app.handle(key("5", { ch: "5" }));
    app.handle(key("f7"));
    assert.match(show(), /New project/);

    // The console's own keys are letters here.
    type("q1shop?");
    assert.equal(app.quit, false);
    assert.equal(app.screen, 4);
    assert.match(show(), /q1shop\?/);
    app.handle(key("f2"));
    assert.equal(fs.readdirSync(projects).length, 0);
    assert.match(show(), /✗ /);
    app.handle(key("u", { ctrl: true }));
    type("shop");

    app.handle(key("escape"));
    assert.match(show(), /Leave without creating/);
    app.handle(key("enter"));
    assert.ok(app.form, "Stay is the default");

    app.handle(key("f2"));
    assert.match(show(), /shop → .*node\/shop/);
    app.handle(key("escape"));
    assert.equal(fs.readdirSync(projects).length, 0, "nothing is written before the confirmation");
    app.handle(key("f2"));
    app.handle(key("enter"));
    await settled();
    assert.equal(app.form, null);
    assert.equal(shown.length, 1);
    const token = /"token": "([0-9a-f]{64})"/.exec(shown[0])![1];
    assert.ok(!fs.readFileSync(path.join(projects, "shop.json"), "utf-8").includes(token));
    await new Promise(r => setTimeout(r, 20));
    assert.match(show(), /✓ shop is made/);
    assert.ok(!show().includes(token));

    // The terminal went away while it was shown: the project is there, and how to get a token is said.
    fail = true;
    app.handle(key("f7"));
    type("blog");
    app.handle(key("f2"));
    app.handle(key("enter"));
    await settled();
    await new Promise(r => setTimeout(r, 20));
    assert.ok(fs.existsSync(path.join(projects, "blog.json")));
    assert.match(show(), /blog is made, but its deploy\.json couldn't be shown/);

    app.handle(key("f7"));
    app.handle(key("f10"));
    assert.equal(app.form, null, "nothing typed: it just closes");
    assert.equal(app.quit, false);
});
