import "./helpers";
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "fs";
import os from "os";
import path from "path";
import { Ps, IPsDeps, IProc, ISysInfo, bar, visibleLength, strays, packageOf, parseShow, resolveTargets, parseLogArgs, journalArgs, formatJournalLine, buildRows, stateText } from "../src/apiServer/deployment/Ps";
import { renderUnit, listUnits, IUnitSpec } from "../src/apiServer/deployment/SystemdUnit";
import { ControlError } from "../src/apiServer/control/Control";

const spec = (id: number, name: string, project: string, slot: "blue" | "green" | null, port: string | null): IUnitSpec => ({
    id, name, project, slot, port, workingDirectory: `/var/node/${name}`, node: "/usr/bin/node", entry: `/var/node/${name}/index.js`,
    sourceMaps: false, dataDir: `/home/deploy/.bmfk/${project}`, settings: {},
});

function unitDir() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ps-units-"));
    for (const s of [spec(1, "shop-blue", "shop", "blue", "8081"), spec(2, "shop-green", "shop", "green", "8082"), spec(3, "ledger", "ledger", null, "8090")])
        fs.writeFileSync(path.join(dir, `bmfk-${s.name}.service`), renderUnit(s).text!);
    return dir;
}

const SHOW = [
    "Id=bmfk-shop-blue.service\nActiveState=active\nSubState=running\nMainPID=4123\nNRestarts=0\nMemoryCurrent=190840832\nCPUUsageNSec=1000000000\nActiveEnterTimestampMonotonic=1000000000\nUnitFileState=enabled\nResult=success\nExecMainStatus=0",
    "Id=bmfk-shop-green.service\nActiveState=inactive\nSubState=dead\nMainPID=0\nNRestarts=0\nMemoryCurrent=[not set]\nCPUUsageNSec=[not set]\nActiveEnterTimestampMonotonic=0\nUnitFileState=disabled\nResult=success\nExecMainStatus=0",
    "Id=bmfk-ledger.service\nActiveState=failed\nSubState=failed\nMainPID=0\nNRestarts=10\nMemoryCurrent=18446744073709551615\nCPUUsageNSec=18446744073709551615\nActiveEnterTimestampMonotonic=0\nUnitFileState=enabled\nResult=start-limit-hit\nExecMainStatus=1",
].join("\n\n");

test("ps: systemctl show blocks → state per unit; UINT64_MAX and [not set] are unknown", () => {
    const st = parseShow(SHOW);
    assert.equal(st.size, 3);
    assert.deepEqual(stateText(st.get("bmfk-shop-blue.service")), { text: "online", bad: false });
    assert.deepEqual(stateText(st.get("bmfk-shop-green.service")), { text: "stopped", bad: false });
    assert.deepEqual(stateText(st.get("bmfk-ledger.service")), { text: "failed (loop)", bad: true });
    assert.equal(st.get("bmfk-ledger.service")!.memory, null);
    assert.equal(st.get("bmfk-shop-green.service")!.enabled, false);

    const rows = buildRows(listUnits(unitDir()), st, 1000 + 3 * 3600, new Map([["bmfk-shop-blue.service", 0.4]]));
    assert.deepEqual(rows.map(r => [r.id, r.name, r.slot, r.state, r.pid, r.uptime, r.mem, r.cpu, r.port, r.boot]), [
        ["1", "shop", "blue", "online", "4123", "3h 0m", "182 MB", "0.4%", "8081", "✓"],
        ["2", "shop", "green", "stopped", "—", "—", "—", "—", "8082", "—"],
        ["3", "ledger", "—", "failed (loop)", "—", "—", "—", "—", "8090", "✓"],
    ]);
});

test("ps: an id, a process, a project (both slots) or all — nothing else reaches systemctl", () => {
    const units = listUnits(unitDir());
    assert.deepEqual(resolveTargets("1", units, false).map(u => u.name), ["shop-blue"]);
    assert.deepEqual(resolveTargets("shop-green", units, false).map(u => u.name), ["shop-green"]);
    assert.deepEqual(resolveTargets("shop", units, false).map(u => u.name), ["shop-blue", "shop-green"]);
    assert.deepEqual(resolveTargets("all", units, true).length, 3);
    assert.deepEqual(resolveTargets("all", units, false), []);
    assert.deepEqual(resolveTargets("sshd", units, true), []);
    assert.deepEqual(resolveTargets("--user", units, true), []);
});

test("ps log: options, and the journalctl call they make", () => {
    assert.ok(parseLogArgs([]).error);
    assert.ok(parseLogArgs(["1", "2"]).error);
    assert.ok(parseLogArgs(["1", "--since", "--output=cat"]).error);
    assert.ok(parseLogArgs(["1", "-n", "abc"]).error);
    const p = parseLogArgs(["shop", "-f", "-n", "50", "--errors", "--since", "2h"]);
    assert.deepEqual(p, { target: "shop", opts: { follow: true, lines: 50, errors: true, since: "-2h" } });
    const units = listUnits(unitDir()).slice(0, 1);
    assert.deepEqual(journalArgs(units, p.opts!),
        ["-o", "json", "--no-pager", "-n", "50", "--user-unit=bmfk-shop-blue.service", "-p", "warning", "--since=-2h", "-f"]);
    assert.deepEqual(journalArgs("all", { follow: false, lines: 100, errors: false, since: null }),
        ["-o", "json", "--no-pager", "-n", "100", "--user-unit=bmfk-*"]);
});

test("ps log: journal JSON → time, process, message (bytes too)", () => {
    const plain = { red: (t: string) => `R(${t})`, yellow: (t: string) => `Y(${t})`, green: (t: string) => t, blue: (t: string) => t, dim: (t: string) => t, bold: (t: string) => t };
    const line = formatJournalLine(JSON.stringify({ __REALTIME_TIMESTAMP: "1795000000000000", MESSAGE: "listening on 8081", PRIORITY: "6", _SYSTEMD_USER_UNIT: "bmfk-shop-blue.service" }), true, plain)!;
    assert.match(line, /^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d shop-blue\s+ listening on 8081$/);
    const err = formatJournalLine(JSON.stringify({ MESSAGE: [104, 105], PRIORITY: "3", _SYSTEMD_USER_UNIT: "bmfk-ledger.service" }), false, plain)!;
    assert.ok(err.endsWith("R(hi)"), err);
    assert.equal(formatJournalLine("not json", false, plain), null);
});

function deps(over: Partial<IPsDeps> = {}): { d: IPsDeps; out: string[]; err: string[]; calls: string[][] } {
    const out: string[] = [], err: string[] = [], calls: string[][] = [];
    const d: IPsDeps = {
        systemctl: async (a) => { calls.push(a); return a[0] === "show" ? SHOW : ""; },
        unitDir: unitDir(), platform: "linux",
        out: (s) => out.push(s), err: (s) => err.push(s),
        pm2: async () => null,
        journal: async () => 0,
        user: "deploy", exists: () => true, read: (p) => { try { return fs.readFileSync(p, "utf-8"); } catch { return ""; } },
        ask: async () => { throw new Error("no control channel"); },
        list: () => [],
        ...over,
    };
    return { d, out, err, calls };
}

test("ps stop/start/restart: stop also disables (no start at boot), start enables", async () => {
    let t = deps();
    assert.equal(await Ps(["stop", "shop"], t.d), 0);
    assert.deepEqual(t.calls, [["stop", "bmfk-shop-blue.service"], ["disable", "bmfk-shop-blue.service"], ["stop", "bmfk-shop-green.service"], ["disable", "bmfk-shop-green.service"]]);
    t = deps();
    assert.equal(await Ps(["start", "3"], t.d), 0);
    assert.deepEqual(t.calls, [["reset-failed", "bmfk-ledger.service"], ["enable", "bmfk-ledger.service"], ["start", "bmfk-ledger.service"]]);
    t = deps();
    assert.equal(await Ps(["restart", "nginx"], t.d), 1);
    assert.deepEqual(t.calls, []);
    t = deps({ platform: "darwin" });
    assert.equal(await Ps(["restart", "all"], t.d), 1);
});

test("ps show: a sandbox is what the process has, not what its unit asks for", async () => {
    const sandbox = async (ns: (pid?: number) => string | null, unit = (t: string) => t) => {
        const t = deps({ mountNs: ns, read: (p) => { try { return unit(fs.readFileSync(p, "utf-8")); } catch { return null; } } });
        await Ps(["show", "shop-blue"], t.d);
        return t.out.find(l => /^\s+sandbox/.test(l.replace(/\x1b\[\d+m/g, "")))!;
    };
    assert.match(await sandbox(pid => pid ? "mnt:[2]" : "mnt:[1]"), / yes$/);
    assert.match(await sandbox(() => null), / yes$/);                                   // unknown: what the unit says
    assert.match(await sandbox(() => "mnt:[1]"), /NOT in effect.*bmfk ps startup/);
    assert.match(await sandbox(() => "mnt:[1]", t => t.replace("PrivateUsers=yes\n", "")), /NOT in effect.*deploy it again/);
    assert.match(await sandbox(() => "mnt:[1]", t => t.replace("ProtectSystem=strict\n", "")), / no$/);
});

test("ps startup: names what's missing and prints the fix, never runs it", async () => {
    const t = deps({ exists: (p) => !p.includes("linger"), read: (p) => p.endsWith("journald.conf") ? "[Journal]\nStorage=volatile\n" : p === "/proc/sys/user/max_user_namespaces" ? "0\n" : null });
    assert.equal(await Ps(["startup"], t.d), 1);
    const text = t.out.join("\n");
    assert.match(text, /sudo loginctl enable-linger deploy/);
    assert.match(text, /Storage=persistent/);
    assert.match(text, /unprivileged_userns_clone=1/);
    assert.ok(t.calls.every(c => c[0] === "is-system-running" || c[0] === "show"));
});

import { cpuPercent } from "../src/apiServer/deployment/Ps";
import { UnitWatch, QUIET_MS } from "../src/apiServer/deployment/UnitWatch";

const st = (over: Record<string, unknown>) => ({
    activeState: "active", subState: "running", pid: 10, restarts: 0, memory: 1, memoryPeak: null, tasks: null, ioRead: null, ioWrite: null,
    cpuNs: 0, activeSinceUs: 1, enabled: true, result: "success", exitStatus: "0", ...over,
}) as any;

test("ps: cpu between two readings, as % of one core; a restarted process has none", () => {
    const a = new Map([["x", st({ cpuNs: 0 })], ["y", st({ cpuNs: 0, pid: 1 })]]);
    const b = new Map([["x", st({ cpuNs: 250_000_000 })], ["y", st({ cpuNs: 9e9, pid: 2 })]]);
    const cpu = cpuPercent(a, b, 1000);
    assert.equal(cpu.get("x"), 25);
    assert.equal(cpu.has("y"), false);
});

test("watch: crash → one alert per 5 minutes with the count; crash loop and recovery; a stop is not an alert", () => {
    const w = new UnitWatch();
    const t0 = 1_000_000;
    assert.deepEqual(w.next(new Map([["a", st({})], ["b", st({ activeState: "failed", subState: "failed", result: "exit-code" })]]), t0).map(e => [e.unit, e.kind]),
        [["b", "failed"]]);                                       // failed at startup: said once
    assert.deepEqual(w.next(new Map([["a", st({ restarts: 1, pid: 11 })], ["b", st({ activeState: "failed", subState: "failed" })]]), t0 + 10_000).map(e => [e.unit, e.kind]),
        [["a", "crashed"]]);
    assert.deepEqual(w.next(new Map([["a", st({ restarts: 3, pid: 13 })], ["b", st({ activeState: "failed", subState: "failed" })]]), t0 + 20_000), []);
    const later = w.next(new Map([["a", st({ restarts: 4, pid: 14 })], ["b", st({})]]), t0 + 10_000 + QUIET_MS);
    assert.deepEqual(later.map(e => [e.unit, e.kind]), [["a", "crashed"], ["b", "recovered"]]);
    assert.match(later[0].text, /3 times/);
    const loop = w.next(new Map([["a", st({ activeState: "failed", subState: "failed", result: "start-limit-hit", restarts: 10 })], ["b", st({ activeState: "inactive", subState: "dead" })]]), t0 + 2 * QUIET_MS);
    assert.deepEqual(loop.map(e => [e.unit, e.kind]), [["a", "failed"]]);
    assert.match(loop[0].text, /crash loop/);
    // A manual restart resets NRestarts: no alert.
    assert.deepEqual(w.next(new Map([["a", st({ restarts: 0 })], ["b", st({ activeState: "inactive", subState: "dead" })]]), t0 + 3 * QUIET_MS).map(e => e.kind), ["recovered"]);
});

test("ps loglevel: through the app's control socket; a unit without one is named", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ps-units-"));
    fs.writeFileSync(path.join(dir, "bmfk-shop-blue.service"), renderUnit({ ...spec(1, "shop-blue", "shop", "blue", "8081"), control: "/home/deploy/.bmfk/shop/control-blue.sock" }).text!);
    fs.writeFileSync(path.join(dir, "bmfk-ledger.service"), renderUnit(spec(2, "ledger", "ledger", null, null)).text!);
    const asked: unknown[][] = [];
    const t = deps({ unitDir: dir, ask: (async (sock: string, op: string, args?: unknown) => { asked.push([sock, op, args]); return { level: "debug", before: "all" }; }) as any });
    assert.equal(await Ps(["loglevel", "all", "warn"], t.d), 1);   // ledger has no channel
    assert.deepEqual(asked, [["/home/deploy/.bmfk/shop/control-blue.sock", "loglevel", { level: "warn" }]]);
    assert.match(t.err.join("\n"), /ledger: no control channel/);
    assert.equal(await Ps(["loglevel", "1", "verbose"], deps({ unitDir: dir }).d), 1);
});

test("ps: metrics from inside the app; 5xx, a stalled loop or a full heap are flagged", async () => {
    const { metricsCells } = await import("../src/apiServer/deployment/Ps");
    assert.deepEqual(metricsCells(undefined), { rpm: "—", epm: "—", lag: "—", heap: "—", hot: false });
    const m = { requestsPerMin: 120, errorsPerMin: 0, inFlight: 1, connections: 3, loopDelayP99Ms: 12.4, loopDelayMeanMs: 10, loopUtilizationPct: 5, heapUsed: 50 * 1024 * 1024, heapLimit: 2 * 1024 ** 3, rss: 1 };
    assert.deepEqual(metricsCells(m), { rpm: "120", epm: "0", lag: "12ms", heap: "50 MB", hot: false });
    assert.equal(metricsCells({ ...m, errorsPerMin: 3 }).hot, true);
    assert.equal(metricsCells({ ...m, loopDelayP99Ms: 450 }).hot, true);
    assert.match(metricsCells({ ...m, heapUsed: 1.8 * 1024 ** 3 }).heap, /\(90%\)/);
});

test("ps list: bmfk units it doesn't manage — another user's (an old deployer), or without a unit file", async () => {
    const units = listUnits(unitDir());
    const cg = (uid: number, unit: string) => `0::/user.slice/user-${uid}.slice/user@${uid}.service/app.slice/${unit}\n`;
    const procs: IProc[] = [
        { pid: 975987, uid: 999, cgroup: cg(999, "bmfk-bmfk-deployer.service"), cmd: "/home/pm2/.nvm/versions/node/v26.13.1/bin/node /var/node/deployer/bin/Main.js" },
        { pid: 975990, uid: 999, cgroup: cg(999, "bmfk-bmfk-deployer.service"), cmd: "npm ci" },
        { pid: 100, uid: 1000, cgroup: cg(1000, units[0].unit), cmd: "node bin/Main.js" },
        { pid: 101, uid: 1000, cgroup: cg(1000, "bmfk-gone.service"), cmd: "node old.js" },
        { pid: 102, uid: 1000, cgroup: cg(1000, "session-4.scope"), cmd: "bash" },
    ];
    const s = strays(procs, 1000, units, uid => uid === 999 ? "pm2" : "deploy");
    assert.deepEqual(s.map(x => [x.user, x.unit, x.pid, x.why]), [
        ["deploy", "bmfk-gone.service", 101, "its unit file is gone"],
        ["pm2", "bmfk-bmfk-deployer.service", 975987, "a unit of pm2"],
    ]);

    const t = deps({ procs: () => procs, uid: 1000, userOf: uid => uid === 999 ? "pm2" : "deploy" });
    assert.equal(await Ps(["list"], t.d), 0);
    const text = t.out.join("\n");
    assert.match(text, /Not managed here/);
    assert.match(text, /sudo systemctl --user -M pm2@ disable --now bmfk-bmfk-deployer\.service/);
    assert.match(text, /systemctl --user stop bmfk-gone\.service/);
});

test("ps list, show: a bmfk app without its control socket is starting; another app, or one slow to answer, is online", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ps-units-"));
    fs.writeFileSync(path.join(dir, "bmfk-shop-blue.service"), renderUnit({ ...spec(1, "shop-blue", "shop", "blue", "8081"), control: "/home/deploy/.bmfk/shop/control-blue.sock" }).text!);
    const run = async (sub: string[], code: string, pkg: object, over: Partial<IPsDeps> = {}) => {
        const t = deps({ unitDir: dir, width: 200, sys: () => ({ host: "srv1", uptimeSec: 1, load: [0, 0, 0], cpus: 1, memTotal: 1, memFree: 1, disk: null }),
            ask: async () => { throw new ControlError("ping: no", code as any); },
            read: p => p === "/var/node/shop-blue/package.json" ? JSON.stringify(pkg) : p.startsWith(dir) ? fs.readFileSync(p, "utf-8") : null, ...over });
        assert.equal(await Ps(sub, t.d), 0);
        return t.out.join("\n");
    };
    const bmfk = { name: "shop", dependencies: { "@bmfk/api": "^1.8.0" } };
    const text = await run(["list"], "unreachable", bmfk);
    assert.match(text, /● 0 online .*◐ 1 starting/);
    assert.match(text, /│ blue +│ ◐ starting +│ +4123/);
    assert.match(await run(["list"], "timeout", bmfk), /● online/);
    assert.match(await run(["list"], "unreachable", { name: "shop", version: "1.0.0" }), /● online/);
    const shown = await run(["show", "1"], "unreachable", bmfk);
    assert.match(shown, /1 {2}shop-blue {2}starting/);
    assert.match(shown, /inside the app +the app hasn't finished starting: see its log/);

    const pm2 = async () => [{ id: 0, name: "ledger", status: "online", pid: 7, restarts: 0, memory: 1, cpu: 0, uptimeMs: 1, control: "/x.sock", entry: "/var/node/shop-blue/index.js", cwd: "/var/node/shop-blue" }];
    assert.match(await run(["list"], "unreachable", bmfk, { pm2 }), /│ ledger +│ starting/);
});

test("ps list: a box with bars, a summary of the machine and totals; narrow terminals lose the least needed columns", async () => {
    const sys: ISysInfo = { host: "srv1", uptimeSec: 12 * 86400 + 3 * 3600, load: [0.42, 0.38, 0.3], cpus: 4, memTotal: 8 * 1024 ** 3, memFree: 5 * 1024 ** 3,
        disk: { path: "/home/deploy", total: 80 * 1024 ** 3, free: 46 * 1024 ** 3 } };
    const t = deps({ sys: () => sys, width: 200 });
    assert.equal(await Ps(["list"], t.d), 0);
    const text = t.out.join("\n");
    assert.match(text, /srv1 .*up 12d 3h .*load 0\.42 0\.38 0\.30 .*mem .*3.0 GB \/ 8.0 GB .*disk .*43% of 80.0 GB/);
    assert.match(text, /● 1 online .*○ 1 stopped .*✖ 1 failing/);
    assert.match(text, /^╭─/m);
    assert.match(text, /│ +1 │ shop +│ blue +│ ● online/);
    assert.match(text, /│ total/);
    const widths = new Set(text.split("\n").filter(l => /^[╭│├╰]/.test(l)).map(l => [...l].length));
    assert.equal(widths.size, 1, "every line of the box is as wide");

    const narrow = deps({ sys: () => sys, width: 90 });
    await Ps(["list"], narrow.d);
    const box = narrow.out.join("\n").split("\n").filter(l => /^[╭│├╰]/.test(l));
    assert.ok(box.every(l => [...l].length <= 90), "fits in 90 columns");
    assert.ok(!box[1].includes("heap") && box[1].includes("state"));

    assert.equal(bar(0.5, 6), "███░░░");
    assert.equal(bar(2, 4), "████");
    assert.equal(visibleLength("\x1b[32m● online\x1b[0m"), 8);
});

test("ps list: the version of what each unit runs — the slot's package.json, or @bmfk/api for a global deployer", () => {
    const files: Record<string, string> = {
        "/var/node/shop/blue/package.json": JSON.stringify({ name: "shop", version: "2.4.1" }),
        "/home/bmfk/.npm-global/lib/node_modules/@bmfk/api/package.json": JSON.stringify({ name: "@bmfk/api", version: "1.5.4" }),
        "/home/bmfk/package.json": JSON.stringify({ version: "9.9.9" }),
    };
    const read = (p: string) => files[p] ?? null;
    const unit = (workingDirectory: string, entry: string) => ({ unit: "bmfk-x.service", file: "", id: 1, name: "x", project: "x", slot: null, port: null, control: null, workingDirectory, entry });
    assert.equal(packageOf(unit("/var/node/shop/blue", "/var/node/shop/blue/bin/Main.js"), read)?.version, "2.4.1");
    assert.equal(packageOf(unit("/home/bmfk/.bmfk/deployer", "/home/bmfk/.npm-global/lib/node_modules/@bmfk/api/dist/apiServer/deployment/deployerMain.js"), read)?.version, "1.5.4");
    assert.equal(packageOf(unit("/home/bmfk/.bmfk/site", "/home/bmfk/.bmfk/site/index.js"), read), null, "never the home folder's package.json");
    const parsed = listUnits(unitDir())[0];
    assert.equal(parsed.workingDirectory, "/var/node/shop-blue");
    assert.equal(parsed.entry, "/var/node/shop-blue/index.js");
});

test("ps log: like tail -f in a terminal (the last 100 lines, then new ones); a bmfk app's own time isn't shown twice", () => {
    assert.deepEqual(parseLogArgs(["shop"], true).opts, { follow: true, lines: 100, errors: false, since: null });
    assert.equal(parseLogArgs(["shop", "--no-follow"], true).opts!.follow, false);
    assert.equal(parseLogArgs(["shop"], false).opts!.follow, false, "a script gets the lines and returns");
    const plain = { red: (t: string) => t, yellow: (t: string) => t, green: (t: string) => t, blue: (t: string) => t, dim: (t: string) => t, bold: (t: string) => t };
    const own = formatJournalLine(JSON.stringify({ __REALTIME_TIMESTAMP: "1795000000000000", MESSAGE: "2026-12-04 23:29:42 INFO started", PRIORITY: "6" }), false, plain)!;
    assert.equal(own, "2026-12-04 23:29:42 INFO started");
    const other = formatJournalLine(JSON.stringify({ __REALTIME_TIMESTAMP: "1795000000000000", MESSAGE: "listening", PRIORITY: "6" }), false, plain)!;
    assert.match(other, /^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d listening$/);
});
