import "./helpers";
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "fs";
import os from "os";
import path from "path";
import { runnerKind } from "../src/apiServer/deployment/ProcessRunner";
import { SystemdRunner } from "../src/apiServer/deployment/SystemdRunner";
import { allocateId, listUnits, renderUnit, settingsProblems, IUnitSpec } from "../src/apiServer/deployment/SystemdUnit";
import { AppData } from "../src/apiServer/helper/AppDataPath";

const spec = (over: Partial<IUnitSpec> = {}): IUnitSpec => ({
    id: 3, name: "shop-blue", project: "shop", slot: "blue", port: "8081",
    workingDirectory: "/var/node/shop/blue", node: "/usr/bin/node", entry: "/var/node/shop/blue/bin/Main.js",
    sourceMaps: true, dataDir: "/home/deploy/.bmfk/shop", settings: {}, ...over,
});

test("runner: only \"runner\" says what runs a project; missing or unknown is an error", () => {
    assert.equal(runnerKind({ runner: "pm2" }), "pm2");
    assert.equal(runnerKind({ runner: "systemd" }), "systemd");
    assert.equal(runnerKind({ runner: "none" }), "none");
    assert.match((runnerKind({ pm2: true } as any) as any).error, /missing/);
    assert.ok(typeof runnerKind({ runner: "docker" }) === "object");
});

test("systemd settings: anything that would need escaping in a unit file is refused", () => {
    assert.deepEqual(settingsProblems(undefined), []);
    assert.deepEqual(settingsProblems({ node_args: ["--max-old-space-size=512"], env: { TZ: "UTC", GREETING: "hello world" }, memory_max: "512M", stop_timeout: 20, sandbox: false }), []);
    const bad = [
        { node_args: ["--require /tmp/x.js"] },        // a space: two tokens in ExecStart
        { node_args: ["-r"] },
        { env: { "A-B": "1" } },
        { env: { A: 'x" Environment="LD_PRELOAD=/tmp/x' } },
        { env: { A: "line\nExecStart=/bin/sh" } },
        { env: { A: "100%" } },                           // systemd specifier
        { env: { BMFK_UNIT: "other" } },
        { memory_max: "1G; rm" },
        { stop_timeout: 0 },
        { memory_high: "2G", memory_max: "1G" },
        { memory_high: "1.5G" },
        { sandbox: "no" },
        { isolate: "yes" },
        { isolate: true, sandbox: false },
        { restart: "no" },
    ];
    for (const b of bad) assert.ok(settingsProblems(b).length > 0, JSON.stringify(b));
});

test("unit: ids, sandbox, restart and boot; paths that need quoting are refused", () => {
    assert.deepEqual(settingsProblems({ memory_high: "768M", memory_max: "1G" }), []);
    const { text } = renderUnit(spec({ settings: { env: { TZ: "UTC" }, memory_high: "768M", memory_max: "1G" } }));
    assert.ok(text);
    for (const line of [
        "X-Bmfk-Id=3", "X-Bmfk-Project=shop", "X-Bmfk-Slot=blue", "X-Bmfk-Port=8081",
        "WorkingDirectory=/var/node/shop/blue",
        "ExecStart=/usr/bin/node --enable-source-maps /var/node/shop/blue/bin/Main.js",
        "Environment=BMFK_UNIT=bmfk-shop-blue.service", 'Environment="TZ=UTC"',
        "Restart=always", "MemoryHigh=768M", "MemoryMax=1G", "IOAccounting=yes", "NoNewPrivileges=yes", "PrivateUsers=yes", "ProtectSystem=strict", "ProtectHome=read-only",
        "ReadWritePaths=-/var/node/shop/blue -/home/deploy/.bmfk/shop",
        "WantedBy=default.target",
    ]) assert.ok(text!.split("\n").includes(line), line);

    const open = renderUnit(spec({ settings: { sandbox: false }, sourceMaps: false })).text!;
    assert.ok(!open.includes("ProtectSystem"));
    assert.ok(!open.includes("PrivateUsers"));
    // The deployer's own unit: in a user namespace its sudo (nginx) wouldn't work.
    assert.ok(!renderUnit(spec({ deployer: true })).text!.includes("PrivateUsers"));
    assert.ok(open.includes("NoNewPrivileges=yes"));
    assert.ok(open.includes("ExecStart=/usr/bin/node /var/node/shop/blue/bin/Main.js"));

    assert.ok(renderUnit(spec({ workingDirectory: "/var/node/my shop" })).problems);
    assert.ok(renderUnit(spec({ entry: "/var/node/shop/%n.js" })).problems);
    assert.ok(renderUnit(spec({ workingDirectory: "relative/dir" })).problems);
});

const SANDBOX = /^(NoNewPrivileges|PrivateUsers|PrivateTmp|ProtectSystem|ProtectHome|TemporaryFileSystem|BindPaths|BindReadOnlyPaths|ReadWritePaths)=/;
const sandboxOf = (text: string) => text.split("\n").filter(l => SANDBOX.test(l));

test("unit with isolate: the process has its own code and data, everything else of the user's is empty", () => {
    assert.deepEqual(settingsProblems({ isolate: true, sandbox: true }), []);
    const hide = ["/var/node", "/var/node/private", "/etc/node-secrets", "/home/deploy/.bmfk/deployer/projects", "/home/deploy", "/", "/var/node/shop/blue"];
    const readable = ["/etc/node-secrets/shop-blue.json", "/home/deploy/.bmfk/shop/secrets-blue.json", "/srv/public.json"];
    assert.deepEqual(sandboxOf(renderUnit(spec({ settings: { isolate: true }, hide, readable })).text!), [
        "NoNewPrivileges=yes", "PrivateUsers=yes", "PrivateTmp=yes", "ProtectSystem=strict",
        "ProtectHome=tmpfs",                       // /home, /root and /run/user, with the user's systemd and D-Bus sockets
        "TemporaryFileSystem=/var/node:ro",
        "TemporaryFileSystem=/etc/node-secrets:ro",
        "BindPaths=-/var/node/shop/blue -/home/deploy/.bmfk/shop",
        "BindReadOnlyPaths=-/etc/node-secrets/shop-blue.json",
    ]);

    // A home folder that isn't in /home, and a node installed in it.
    const node = "/var/lib/deploy/.nvm/versions/node/v24.1.0/bin/node";
    assert.deepEqual(sandboxOf(renderUnit(spec({ settings: { isolate: true }, node, dataDir: "/var/lib/deploy/.bmfk/shop", hide: ["/var/node", "/var/lib/deploy/.bmfk", "/var/lib/deploy"] })).text!).slice(4), [
        "ProtectHome=tmpfs", "TemporaryFileSystem=/var/node:ro", "TemporaryFileSystem=/var/lib/deploy:ro",
        "BindPaths=-/var/node/shop/blue -/var/lib/deploy/.bmfk/shop", `BindReadOnlyPaths=-${node}`,
    ]);

    // Without it nothing changes, whatever the deployer says it would hide.
    assert.equal(renderUnit(spec({ hide, readable })).text, renderUnit(spec()).text);
    assert.equal(renderUnit(spec({ hide: ["/var/my projects"] })).problems, undefined);
    assert.match(String(renderUnit(spec({ settings: { isolate: true }, hide: ["/var/my projects"] })).problems), /hidden folder path "\/var\/my projects"/);
    assert.match(String(renderUnit(spec({ settings: { isolate: true }, readable: ["/etc/x:/etc/shadow"] })).problems), /readable file path/);
});

test("ids: kept by the unit, new ones take the next number", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "units-"));
    fs.writeFileSync(path.join(dir, "bmfk-shop-blue.service"), renderUnit(spec({ id: 1 })).text!);
    fs.writeFileSync(path.join(dir, "bmfk-ledger.service"), renderUnit(spec({ id: 4, name: "ledger", project: "ledger", slot: null, port: null })).text!);
    fs.writeFileSync(path.join(dir, "other.service"), "[Unit]\nX-Bmfk-Id=99\n");
    const units = listUnits(dir);
    assert.deepEqual(units.map(u => [u.id, u.name, u.slot]), [[1, "shop-blue", "blue"], [4, "ledger", null]]);
    assert.equal(allocateId("shop-blue", units), 1);
    assert.equal(allocateId("shop-green", units), 5);
    assert.equal(allocateId("x", []), 1);
});

function fakeProject() {
    const dest = fs.mkdtempSync(path.join(os.tmpdir(), "proj-"));
    fs.mkdirSync(path.join(dest, "bin"));
    fs.writeFileSync(path.join(dest, "package.json"), JSON.stringify({ name: "shop", main: "bin/Main.js" }));
    fs.writeFileSync(path.join(dest, "bin", "Main.js"), "");
    return dest;
}

test("SystemdRunner: writes the unit, enables it for boot, restarts it", async () => {
    const unitDir = fs.mkdtempSync(path.join(os.tmpdir(), "units-"));
    const dest = fakeProject();
    const calls: string[][] = [];
    const runner = new SystemdRunner({ unitDir, node: "/usr/bin/node", settleMs: 0, platform: "linux",
        systemctl: async (args) => { calls.push(args); return ""; } });
    const err = await runner.start({ name: "shop", systemd: { memory_max: "256M" } } as any,
        { name: "shop", project: "shop", slot: null, destination: dest, config: { PORT: 8090 } });
    assert.equal(err, null);
    assert.deepEqual(calls, [["daemon-reload"], ["enable", "bmfk-shop.service"], ["reset-failed", "bmfk-shop.service"], ["restart", "bmfk-shop.service"]]);
    const text = fs.readFileSync(path.join(unitDir, "bmfk-shop.service"), "utf-8");
    assert.ok(text.includes(`ExecStart=/usr/bin/node ${dest}/bin/Main.js`));
    assert.ok(text.includes("X-Bmfk-Port=8090"));
    assert.ok(text.includes("MemoryMax=256M"));
    assert.ok(fs.statSync(AppData.projectDir("shop")).isDirectory());
    // The app keeps its data where the deployer expects it, also when that is not ~/.bmfk.
    assert.ok(text.split("\n").includes(`Environment=BMFK_DATA_DIR=${AppData.root()}`));
});

test("SystemdRunner: the app is told the data folder also when it is the default one (its library may have another default)", async () => {
    const unitDir = fs.mkdtempSync(path.join(os.tmpdir(), "units-")), home = fs.mkdtempSync(path.join(os.tmpdir(), "home-"));
    const { BMFK_DATA_DIR, HOME } = process.env;
    try {
        delete process.env.BMFK_DATA_DIR;
        process.env.HOME = home;
        const runner = new SystemdRunner({ unitDir, node: "/usr/bin/node", settleMs: 0, platform: "linux", systemctl: async () => "" });
        assert.equal(await runner.start({ name: "shop" } as any,
            { name: "shop", project: "shop", slot: null, destination: fakeProject(), config: {} }), null);
        const lines = fs.readFileSync(path.join(unitDir, "bmfk-shop.service"), "utf-8").split("\n");
        assert.ok(lines.includes(`Environment=BMFK_DATA_DIR=${path.join(home, ".bmfk")}`));
    } finally { Object.assign(process.env, { BMFK_DATA_DIR, HOME }); }
});

test("SystemdRunner: isolate hides the real folders, and only those that are there", async () => {
    const unitDir = fs.mkdtempSync(path.join(os.tmpdir(), "units-")), root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "roots-")));
    fs.mkdirSync(path.join(root, "node"));
    fs.symlinkSync(path.join(root, "node"), path.join(root, "link"));
    const runner = new SystemdRunner({ unitDir, node: "/usr/bin/node", settleMs: 0, platform: "linux", systemctl: async () => "" });
    assert.equal(await runner.start({ name: "shop", systemd: { isolate: true } } as any,
        { name: "shop", project: "shop", slot: null, destination: fakeProject(), hide: [path.join(root, "link"), path.join(root, "gone")] }), null);
    const text = fs.readFileSync(path.join(unitDir, "bmfk-shop.service"), "utf-8");
    assert.deepEqual(text.split("\n").filter(l => l.startsWith("TemporaryFileSystem=")), [`TemporaryFileSystem=${root}/node:ro`]);
});

test("SystemdRunner: a process that crashes right after the restart fails the deploy", async () => {
    const unitDir = fs.mkdtempSync(path.join(os.tmpdir(), "units-"));
    let pid = 100;
    const runner = new SystemdRunner({ unitDir, node: "/usr/bin/node", settleMs: 5, platform: "linux",
        systemctl: async (args) => args[0] === "show" ? `ActiveState=active\nSubState=running\nMainPID=${pid++}\n` : "" });
    const err = await runner.start({ name: "shop" } as any, { name: "shop", project: "shop", slot: null, destination: fakeProject() });
    assert.ok(err && /doesn't stay up/.test(err.message), JSON.stringify(err));

    const steady = new SystemdRunner({ unitDir, node: "/usr/bin/node", settleMs: 5, platform: "linux",
        systemctl: async (args) => args[0] === "show" ? "ActiveState=active\nSubState=running\nMainPID=42\n" : "" });
    assert.equal(await steady.start({ name: "shop" } as any, { name: "shop", project: "shop", slot: null, destination: fakeProject() }), null);
});

test("SystemdRunner: a sandbox that systemd can't set up is named in the deploy's answer", async () => {
    const start = async (status: number) => (await new SystemdRunner({ unitDir: fs.mkdtempSync(path.join(os.tmpdir(), "units-")), node: "/usr/bin/node", settleMs: 5, platform: "linux",
        systemctl: async (args) => args[0] === "show" ? `ActiveState=activating\nSubState=auto-restart\nMainPID=0\nExecMainStatus=${status}\n` : "" })
        .start({ name: "shop" } as any, { name: "shop", project: "shop", slot: null, destination: fakeProject() }))!.details!;
    assert.match(String(await start(226)), /226\/NAMESPACE: systemd couldn't set up the sandbox.*bmfk ps startup.*bmfk ps log shop/);
    assert.match(String(await start(217)), /217\/USER/);
    assert.doesNotMatch(String(await start(1)), /sandbox/);
});

test("SystemdRunner: refused off Linux and with bad settings, before anything is written", async () => {
    const unitDir = fs.mkdtempSync(path.join(os.tmpdir(), "units-"));
    const never = async () => { throw new Error("systemctl must not run"); };
    const mac = new SystemdRunner({ unitDir, settleMs: 0, platform: "darwin", systemctl: never });
    assert.match((await mac.start({ name: "shop" } as any, { name: "shop", project: "shop", slot: null, destination: fakeProject() }))!.message, /only on Linux/);
    const linux = new SystemdRunner({ unitDir, node: "/usr/bin/node", settleMs: 0, platform: "linux", systemctl: never });
    const err = await linux.start({ name: "shop", systemd: { env: { A: "x\ny" } } } as any, { name: "shop", project: "shop", slot: null, destination: fakeProject() });
    assert.equal(err?.code, 68);
    assert.deepEqual(fs.readdirSync(unitDir), []);
});
