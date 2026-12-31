import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "fs";
import net from "net";
import os from "os";
import path from "path";
import { execFileSync } from "child_process";
import { exitWhenDone } from "./helpers";
import { controlSocketPath } from "../src/apiServer/control/Control";
import { REQ_DEPLOYMENT_CONFIG } from "../src/apiServer/deployment/ConfigService";
import { DeployerService } from "../src/apiServer/deployment/DeployerService";
import { DeployLog } from "../src/apiServer/deployment/DeployLog";
import { NginxHelper } from "../src/apiServer/deployment/NginxHelper";
import { ReviewStore } from "../src/apiServer/deployment/ReviewStore";
import { SlotReadiness } from "../src/apiServer/deployment/SlotReadiness";
import { PasswordHash } from "../src/apiServer/helper/PasswordHash";

exitWhenDone();

// Blue-green with real archives and folders. Nothing is started ("runner": "none"): the tests listen on the slots' ports.

const token = "a project token";

async function freePort(): Promise<number> {
    const s = net.createServer();
    await new Promise<void>(r => s.listen(0, "127.0.0.1", r));
    const { port } = s.address() as net.AddressInfo;
    await new Promise(r => s.close(r));
    return port;
}

async function listen(port: number): Promise<net.Server> {
    const s = net.createServer(c => c.on("error", () => { }));
    await new Promise<void>(r => s.listen(port, "127.0.0.1", r));
    return s;
}

async function deployer(project: Record<string, unknown> = {}) {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "blue-green-")));
    const projects = path.join(root, "projects"), destination = path.join(root, "apps", "shop"), nginx = path.join(root, "nginx");
    for (const d of [projects, destination, nginx]) fs.mkdirSync(d, { recursive: true });
    const ports = { blue: await freePort(), green: await freePort() };

    const svc = new DeployerService({ projects_path: projects, setup_path: projects }) as any;
    svc.setup = { deploy_roots: [path.join(root, "apps")], nginx_dirs: [nginx], users: [{ login: "ci", can_deploy: true }] };
    svc.reviews = new ReviewStore(projects);
    svc.deployLog = new DeployLog(path.join(projects, ".audit"));
    svc._checkUserAuth = async () => ({ user: { login: "ci" } });
    const config: any = {
        name: "shop", destination, unpack: true, runner: "none", deployers: ["ci"], token: await PasswordHash.hash(token),
        bluegreen: { blue_config: { PORT: ports.blue }, green_config: { PORT: ports.green } }, nginx: { config_dir: nginx, domain: "shop.example.com" }, ...project,
    };
    REQ_DEPLOYMENT_CONFIG.listener = async () => new Map([["shop", config]]);

    let n = 0;
    const archive = (content: string) => {
        const dir = path.join(root, `source-${++n}`);
        fs.mkdirSync(dir);
        fs.writeFileSync(path.join(dir, "index.js"), content);
        fs.writeFileSync(path.join(dir, "package.json"), "{}");
        execFileSync("tar", ["-czf", dir + ".tgz", "-C", dir, "."]);
        return dir + ".tgz";
    };
    const upload = (file: string) => svc.proceed({ name: "shop", token, files: { file: { name: "app.tgz", tempFilePath: file, mv: (to: string, done: (e?: any) => void) => fs.copyFile(file, to, done) } } })
        .catch((error: any) => ({ error }));
    const stateFile = path.join(projects, "shop_state_.json");
    return {
        svc, config, ports, stateFile, upload,
        deploy: (content: string) => upload(archive(content)),
        activate: (scheme?: "blue" | "green", force?: boolean) => svc.switchSlot({ name: "shop", token, scheme, force }),
        restore: (backup: string) => svc.restoreBackup({ name: "shop", token, backup }),
        backups: async (): Promise<any[]> => (await svc.listBackups({ name: "shop" })).data.backups,
        status: async () => (await svc.status({})).data.shop,
        installed: (slot: string) => { try { return fs.readFileSync(path.join(destination, slot, "index.js"), "utf-8"); } catch { return null; } },
        state: () => JSON.parse(fs.readFileSync(stateFile, "utf-8")),
        upstream: () => /127\.0\.0\.1:(\d+)/.exec(fs.readFileSync(path.join(nginx, "shop.upstream.conf"), "utf-8"))?.[1],
        destination, projects, upstreamFile: path.join(nginx, "shop.upstream.conf"),
    };
}

test("blue-green: a state file that can't be used stops a deploy, a switch and a restore — it is not a first deploy", async () => {
    const d = await deployer({ backup: true });
    const green = await listen(d.ports.green);
    assert.equal((await d.deploy("// one")).data?.slot, "blue");
    assert.equal((await d.deploy("// two")).data?.slot, "green");
    assert.equal((await d.activate()).data?.active, "green");
    assert.equal((await d.deploy("// three")).data?.slot, "blue");      // backs up "one"
    const backup = (await d.backups()).find(b => b.slot === "blue");
    assert.ok(backup, "there is a backup of the blue slot");

    for (const broken of ["", '{"active":"gre', "null", '{"active":"purple","lastDeployed":"blue"}', '{"history":[]}']) {
        fs.writeFileSync(d.stateFile, broken);
        for (const r of [await d.deploy("// four"), await d.activate(), await d.activate("blue"), await d.restore(backup.name)]) {
            assert.equal(r.error?.code, 45, `${JSON.stringify(broken)}: ${JSON.stringify(r)}`);
            assert.match(r.error.details, /shop_state_\.json/);
        }
        assert.equal(fs.readFileSync(d.stateFile, "utf-8"), broken, "left as it was found");
        const s = await d.status();
        assert.equal(s.state, null);
        assert.equal(s.readyToSwitch, false);
        assert.match(s.stateError, /shop_state_\.json/);
    }
    assert.deepEqual([d.installed("blue"), d.installed("green"), d.upstream()], ["// three", "// two", String(d.ports.green)]);
    assert.equal(d.svc.deployLog.list({ limit: 1 }).events[0].result, "failed", "the refused deploys are in the journal");

    // Written again as the message says. The apps get a new token with the next switch.
    fs.writeFileSync(d.stateFile, '{"active":"green","lastDeployed":"blue"}');
    const blue = await listen(d.ports.blue);
    assert.equal((await d.activate()).data?.active, "blue");
    for (const slot of ["blue", "green"])
        assert.equal(JSON.parse(fs.readFileSync(path.join(d.destination, slot, ".bluegreen.json"), "utf-8")).token, d.state().statusToken);
    assert.equal((await d.deploy("// five")).data?.slot, "green");
    for (const s of [blue, green]) s.close();
});

test("blue-green: a state file that was lost isn't a first deploy once both slots were deployed", async () => {
    const d = await deployer();
    // A first deploy that failed is repeated from the beginning.
    d.config.migrate = true;
    assert.equal((await d.deploy("// one")).error?.code, 60);
    d.config.migrate = false;
    assert.equal((await d.deploy("// one")).data?.slot, "blue");
    assert.equal((await d.deploy("// two")).data?.slot, "green");
    fs.rmSync(d.stateFile);
    const r = await d.deploy("// three");
    assert.equal(r.error?.code, 45);
    assert.match(r.error.details, /the file is gone/);
    assert.deepEqual([d.installed("blue"), d.installed("green"), d.upstream()], ["// one", "// two", String(d.ports.blue)]);
});

test("blue-green: a slot goes live only when it runs", async () => {
    const d = await deployer();
    await d.deploy("// one");
    assert.equal(fs.statSync(d.stateFile).mode & 0o777, 0o600);
    assert.equal((await d.activate("green")).error?.code, 74, "never deployed");

    await d.deploy("// two");
    const before = d.state();
    DeployerService.SWITCH_WAIT_MS = 300;
    const refused = await d.activate();
    assert.equal(refused.error?.code, 75);
    assert.match(refused.error.message, new RegExp(`127\\.0\\.0\\.1:${d.ports.green}`));
    assert.deepEqual(d.state(), before);
    assert.equal(d.upstream(), String(d.ports.blue), "the traffic stays where it was");

    // It is still starting: the switch waits for it.
    DeployerService.SWITCH_WAIT_MS = 5000;
    const waiting = d.activate();
    await new Promise(r => setTimeout(r, 400));
    assert.equal(d.upstream(), String(d.ports.blue));
    const green = await listen(d.ports.green);
    assert.equal((await waiting).data?.active, "green");
    assert.equal(d.upstream(), String(d.ports.green));
    green.close();

    // Where the traffic goes is not the deployer's business without nginx.config_dir.
    d.config.nginx = undefined;
    DeployerService.SWITCH_WAIT_MS = 0;
    assert.equal((await d.activate("blue")).data?.active, "blue");

    d.config.nginx = { config_dir: path.dirname(d.destination) };
    d.config.bluegreen.green_config = {};
    d.svc.setup.nginx_dirs = [path.dirname(d.destination)];
    assert.equal((await d.activate("green")).error?.code, 52, "no port to send the traffic to");
    assert.equal(d.state().active, "blue");
});

// An app as the deployer sees it: its port, and its control socket. `checks` are its readiness checks, true or why not;
// null: it accepts the connection and doesn't answer. No `checks` at all: an app without the control channel.
async function slotApp(port: number, slot: "blue" | "green", checks?: () => Record<string, true | string> | null) {
    const servers = [await listen(port)], open = new Set<net.Socket>();
    if (checks) {
        const file = controlSocketPath("shop", slot)!;
        fs.mkdirSync(path.dirname(file), { recursive: true });
        const control = net.createServer(c => {
            open.add(c);
            c.on("error", () => { }).on("data", line => {
                const { id, op } = JSON.parse(line.toString()), now = checks();
                if (op !== "ready") c.write(JSON.stringify({ v: 1, id, ok: false, error: "not here" }) + "\n");
                else if (now) c.write(JSON.stringify({ v: 1, id, ok: true, data: {
                    ready: Object.values(now).every(r => r === true),
                    checks: Object.entries(now).map(([name, r]) => r === true ? { name, ok: true, ms: 1 } : { name, ok: false, detail: r, ms: 1 }),
                } }) + "\n");
            });
        });
        await new Promise<void>(r => control.listen(file, r));
        servers.push(control);
    }
    return { stop: async () => { for (const c of open) c.destroy(); await Promise.all(servers.map(s => new Promise(r => s.close(r)))); } };
}

test("blue-green: a slot that fails a readiness check the live one passes doesn't go live", async () => {
    const d = await deployer();
    await d.deploy("// one");
    await d.deploy("// two");
    let blueChecks: Record<string, true | string> = { db: true }, greenChecks: Record<string, true | string> | null = { db: "Access denied, password=hunter2", cache: true };
    let blue = await slotApp(d.ports.blue, "blue", () => blueChecks);
    const green = await slotApp(d.ports.green, "green", () => greenChecks);
    const before = d.state(), last = () => d.svc.deployLog.list({ limit: 1 }).events[0];
    const back = async () => { DeployerService.SWITCH_WAIT_MS = 5000; greenChecks = {}; blueChecks = { db: true }; assert.equal((await d.activate("blue")).data?.active, "blue"); };

    DeployerService.SWITCH_WAIT_MS = 300;
    const refused = await d.activate();
    assert.equal(refused.error?.code, 76);
    assert.equal(refused.error.message, "Slot 'green' is not ready (db) — nothing was switched.");
    assert.match(refused.error.details, /db "Access denied, .*bmfk activate green --force/);
    assert.ok(!refused.error.details.includes("hunter2"), refused.error.details);
    assert.deepEqual([d.state(), d.upstream()], [before, String(d.ports.blue)]);

    // Its pool is still connecting: the switch waits.
    DeployerService.SWITCH_WAIT_MS = 5000;
    const waiting = d.activate();
    await new Promise(r => setTimeout(r, 300));
    assert.equal(d.upstream(), String(d.ports.blue));
    greenChecks = { db: true };
    const switched = await waiting;
    assert.deepEqual([switched.data?.active, switched.data?.notReady], ["green", null]);
    await back();

    // A check the live slot doesn't have, or passes, holds the switch even when the live one has troubles of its own.
    DeployerService.SWITCH_WAIT_MS = 0;
    blueChecks = { db: "connection refused" };
    greenChecks = { db: "connection refused", queue: "no such queue" };
    assert.equal((await d.activate("green")).error?.code, 76);

    // The database is down for both: the traffic may go to either, and the answer says so.
    greenChecks = { db: "connection refused" };
    const same = await d.activate("green");
    assert.equal(same.data?.active, "green");
    assert.equal(same.data.notReady, 'green is not ready, and neither is blue: db "connection refused"');
    assert.match(last().detail, /; green is not ready, and neither is blue: db "connection refused"$/);
    await back();

    // --force: this check only, and the journal has it.
    greenChecks = { db: "connection refused" };
    const forced = await d.activate("green", true);
    assert.equal(forced.data?.notReady, 'green is not ready, switched with --force: db "connection refused"');
    assert.match(last().detail, /switched with --force/);
    await back();

    // It takes the connection and never answers.
    DeployerService.SWITCH_WAIT_MS = 0;
    greenChecks = null;
    SlotReadiness.ASK_MS = 1000;
    assert.match((await d.activate("green")).error?.message, /^Slot 'green' is not ready \(no answer\)/);
    SlotReadiness.ASK_MS = 5000;

    // The live slot can't be asked but runs (an app without the control channel): it counts as ready.
    greenChecks = { db: "connection refused" };
    await blue.stop();
    blue = await slotApp(d.ports.blue, "blue");
    assert.equal((await d.activate("green")).error?.code, 76);
    // It is down: nothing to lose.
    await blue.stop();
    assert.equal((await d.activate("green")).data?.active, "green");

    // Not even --force sends the traffic to a port where nothing listens.
    assert.equal((await d.activate("blue", true)).error?.code, 75);
    await green.stop();
});

test("blue-green: readiness is asked for without nginx.config_dir too; an app without the control channel goes live as before", async () => {
    const d = await deployer({ nginx: undefined });
    await d.deploy("// one");
    await d.deploy("// two");
    DeployerService.SWITCH_WAIT_MS = 0;
    const blue = await slotApp(d.ports.blue, "blue", () => ({ db: true }));
    let green = await slotApp(d.ports.green, "green", () => ({ db: "connection refused" }));
    assert.equal((await d.activate()).error?.code, 76);
    // Where the traffic goes isn't known here, so a live slot that doesn't answer isn't taken for one that is down.
    await blue.stop();
    assert.equal((await d.activate()).error?.code, 76);
    await green.stop();
    green = await slotApp(d.ports.green, "green");
    const r = await d.activate();
    assert.deepEqual([r.data?.active, r.data?.notReady], ["green", null]);
    await green.stop();
});

test("a project with systemd.isolate is started without the other projects, the deployer and foreign secrets", async () => {
    const secrets = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "secrets-")));
    const d = await deployer({ runner: "systemd", systemd: { isolate: true }, backup: true, config: { KEY: "value" }, secrets: { dir: secrets } });
    const started: any[] = [], apps = path.dirname(d.destination);
    d.svc.runners.systemd = { kind: "systemd", start: async (_found: any, target: any) => { started.push(target); return null; } };
    d.svc.setup.secrets_roots = [secrets];
    d.svc.setup.secrets_dir = "/etc";      // a folder the system needs is never hidden
    await d.deploy("// one");
    await d.deploy("// two");
    await d.deploy("// three");
    const backup = (await d.backups())[0];
    await d.restore(backup.name);
    assert.deepEqual(started.map(t => t.slot), ["blue", "green", "green", "green"]);
    for (const t of started) {
        assert.deepEqual(t.readable, [path.join(secrets, `shop-${t.slot}.json`)]);
        for (const dir of [apps, secrets, d.projects, os.homedir()]) assert.ok(t.hide.includes(dir), `${dir} in ${t.hide}`);
        assert.ok(!t.hide.includes("/etc"));
    }
});

test("blue-green: nginx and the state are switched together or not at all", async () => {
    const d = await deployer();
    const green = await listen(d.ports.green);
    await d.deploy("// one");
    await d.deploy("// two");
    const before = d.state();
    fs.rmSync(d.upstreamFile);
    fs.mkdirSync(d.upstreamFile);   // the new config can't take its place
    const refused = await d.activate();
    assert.equal(refused.error?.code, 48);
    assert.match(refused.error.message, /^Nothing was switched, blue is live\./);
    assert.deepEqual(d.state(), before);
    const event = d.svc.deployLog.list({ limit: 1 }).events[0];
    assert.deepEqual([event.action, event.result, event.slot, event.live], ["switch", "failed", "green", false]);
    fs.rmdirSync(d.upstreamFile);

    if (process.getuid?.() !== 0) {   // root writes into a read-only folder too
        fs.chmodSync(d.projects, 0o555);
        await assert.rejects(d.activate(), /EACCES/);
        fs.chmodSync(d.projects, 0o755);
        assert.equal(d.upstream(), String(d.ports.blue), "the traffic goes back with the state");
        assert.deepEqual(d.state(), before);
    }
    assert.equal((await d.activate()).data?.active, "green");
    assert.equal(d.upstream(), String(d.ports.green));
    green.close();
});

test("blue-green: a switch says when nobody reloaded nginx", async () => {
    const d = await deployer(), nginx = path.dirname(d.upstreamFile);
    const servers = [await listen(d.ports.blue), await listen(d.ports.green)];
    await d.deploy("// one");
    await d.deploy("// two");
    const next = async () => (await d.activate(d.state().active === "blue" ? "green" : "blue")).data;

    // The deployer writes the file itself, and there is no command after a switch.
    assert.match((await next()).hookError, /^nobody reloaded nginx/);
    assert.match(d.svc.deployLog.list({ limit: 1 }).events[0].detail, /live switched, but nobody reloaded nginx/);

    const program = (name: string) => ["/usr/bin/", "/bin/"].map(p => p + name).find(f => fs.existsSync(f))!;
    d.svc.setup.switch_commands = [program("true"), program("false")];
    d.config.bluegreen.on_switch = [program("true")];
    assert.equal((await next()).hookError, null);
    d.config.bluegreen.on_switch = [program("false")];
    assert.match((await next()).hookError, /^on_switch failed: /);
    delete d.config.bluegreen.on_switch;

    // Root's helper reloads nginx itself.
    if (process.getuid?.() !== 0) {
        const helper = path.join(d.projects, "helper.sh"), original = NginxHelper.rootHelper;
        fs.writeFileSync(helper, `#!/bin/sh\necho "$*" > '${helper}.log'\n`, { mode: 0o755 });
        fs.chmodSync(nginx, 0o555);
        NginxHelper.rootHelper = () => [helper];
        try {
            const r = await next();
            assert.equal(r.hookError, null);
            assert.equal(fs.readFileSync(helper + ".log", "utf-8"), `site ${nginx} shop shop_backend ${d.ports[r.active as "blue" | "green"]} shop.example.com\n`);
        } finally {
            NginxHelper.rootHelper = original;
            fs.chmodSync(nginx, 0o755);
        }
    }
    for (const s of servers) s.close();
});

test("blue-green: a slot whose deploy failed halfway can't go live until it is deployed or restored", async () => {
    const d = await deployer({ backup: true });
    const servers = [await listen(d.ports.blue), await listen(d.ports.green)];
    await d.deploy("// one");
    await d.deploy("// two");
    assert.equal((await d.status()).readyToSwitch, true);

    // Refused before the slot was touched: what is in it is still the version deployed before.
    const notAnArchive = path.join(path.dirname(d.stateFile), "not-an-archive");
    fs.writeFileSync(notAnArchive, "text");
    assert.ok((await d.upload(notAnArchive)).error);
    assert.equal((await d.status()).readyToSwitch, true);

    // Failed after its files were replaced (no "migrate" script in package.json).
    d.config.migrate = true;
    assert.equal((await d.deploy("// three")).error?.code, 60);
    assert.equal(d.installed("green"), "// three");
    let s = await d.status();
    assert.deepEqual([s.state.active, s.state.lastDeployed, s.state.unfinished, s.readyToSwitch], ["blue", "green", "green", false]);
    assert.equal((await d.activate()).error?.code, 74);
    assert.equal((await d.activate("green")).error?.code, 74);
    assert.equal(d.upstream(), String(d.ports.blue));

    // The version before it, from its backup.
    const backup = (await d.backups()).find(b => b.slot === "green");
    assert.equal((await d.restore(backup.name)).data?.slot, "green");
    assert.equal(d.installed("green"), "// two");
    s = await d.status();
    assert.deepEqual([s.state.unfinished, s.readyToSwitch], [undefined, true]);

    // Or the next deploy that succeeds.
    assert.equal((await d.deploy("// four")).error?.code, 60);
    d.config.migrate = false;
    assert.equal((await d.deploy("// five")).data?.slot, "green");
    assert.equal(d.state().unfinished, undefined);
    assert.equal((await d.activate()).data?.active, "green");
    for (const x of servers) x.close();
});
