import "./helpers";
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "fs";
import os from "os";
import path from "path";
import { EditProject, applyChanges, flagsLine, openValues } from "../src/apiServer/deployment/EditProject";
import { IServerContext, openProject, operatorName, saveProject, serverContext } from "../src/apiServer/deployment/ProjectFiles";
import { ConfigService } from "../src/apiServer/deployment/ConfigService";
import { DeployLog } from "../src/apiServer/deployment/DeployLog";
import { tokens } from "../src/apiServer/deployment/cliPrompt";
import { MonitApp, IMonitSource, readProjects } from "../src/apiServer/deployment/Monit";
import { Screen } from "../src/apiServer/deployment/tui/Screen";
import { CLASSIC } from "../src/apiServer/deployment/tui/Widgets";
import { TInputEvent } from "../src/apiServer/deployment/tui/Input";

const PEM = "-----BEGIN KEY-----\nabc\n-----END KEY-----\n";

/** A deployer's folders with "shop" in them, written as a person would: what the form doesn't know, can't show, or takes for a default. */
function server(over: Record<string, unknown> = {}) {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "edit-project-"))), projects = path.join(root, "projects"), setupPath = path.join(root, "setup"), node = path.join(root, "node");
    for (const d of [projects, setupPath, node]) fs.mkdirSync(d);
    fs.writeFileSync(path.join(setupPath, "setup.json"), JSON.stringify({
        deploy_roots: [node], nginx_dirs: ["/etc/nginx/node-projects"], switch_commands: ["/usr/bin/sudo -n /bin/systemctl reload nginx"],
        users: [{ login: "ci", can_deploy: true }, { login: "anna", can_deploy: true }, { login: "lead", can_review: true }],
    }));
    fs.writeFileSync(path.join(projects, "ledger.json"), JSON.stringify({ name: "ledger", destination: path.join(node, "ledger"), runner: "systemd", deployers: ["ci"], config: { PORT: "8090" } }));
    const shop = {
        "//": "ask the ops before touching this", name: "shop", destination: path.join(node, "shop"), description: "The shop", token: "scrypt$hash", unpack: true, ignoreDirectoryClean: false, backup: 1, install: true,
        runner: "systemd", systemd: { stop_timeout: 15, sandbox: true, memory_max: "1G", env: { TZ: "UTC" }, later: "a setting of a newer version" },
        chmod: 750, email: ["ops@example.com"], config: { DB_PASSWORD: "old-secret", TLS_KEY: PEM, LIMITS: { a: 1 }, WORKERS: 4, DEBUG: false, EMPTY: null },
        bluegreen: { blue_config: { port: 8055, NAME: "b" }, green_config: { port: 8056, NAME: "g" }, on_switch: ["/usr/bin/sudo", "-n", "/bin/systemctl", "reload", "nginx"] },
        nginx: { config_dir: "/etc/nginx/node-projects", domain: "shop.example.com" }, deployers: ["ci"], secrets: {}, ...over,
    };
    const file = path.join(projects, "shop.json");
    fs.writeFileSync(file, JSON.stringify(shop));
    const deployer = { projectsPath: projects, setupPath, baseEndPoint: "/api/" }, ctx = (): IServerContext => serverContext(deployer, root, "shop.json");
    const open = (busy: number[] = []) => {
        const p = new EditProject({ context: ctx, onSwitch: "", portFree: async (x) => !busy.includes(x), project: openProject(projects, "shop.json") }, () => { }), f = p.form;
        return { p, f, set: (v: Record<string, any>) => { Object.assign(f.values, v); f.recheck(); } };
    };
    const read = () => JSON.parse(fs.readFileSync(file, "utf-8"));
    return { root, projects, node, setupPath, deployer, file, shop: JSON.parse(JSON.stringify(shop)) as any, open, read };
}

test("edit: only what was changed in the form is changed in the file, in place", async () => {
    const s = server(), { p, f, set } = s.open([8055, 8056]);
    assert.deepEqual(f.checks.problems, {});
    await new Promise(r => setTimeout(r, 10));
    assert.deepEqual(f.checks.warnings, {}, "its own ports are its own, and its own file is not another project");
    assert.equal(p.ready(), false);
    assert.equal(f.message, "nothing is changed");

    set({ memory_max: "2G", config: (f.values.config as string[][]).map(([k, v]) => [k, k === "DB_PASSWORD" ? "new-secret" : k === "WORKERS" ? "8" : v]).concat([["API_KEY", ""]]) });
    assert.equal(p.ready(), true, JSON.stringify(f.checks.problems) + f.message);
    const said = p.summary().join("\n");
    assert.match(said, /~ systemd\.memory_max: 1G → 2G/);
    assert.match(said, /~ config\.DB_PASSWORD: another value/);
    assert.match(said, /\+ config\.API_KEY/);
    assert.match(said, /no value yet: EMPTY, API_KEY/);
    assert.ok(!/secret$|old-secret|new-secret/m.test(said), "values are not on the screen");
    await p.save();

    const want = structuredClone(s.shop);
    want.systemd.memory_max = "2G"; want.config.DB_PASSWORD = "new-secret"; want.config.WORKERS = 8; want.config.API_KEY = "";
    assert.deepEqual(s.read(), want, "a number stays a number; the comment, the key, the token and what a newer version knows are there");
    assert.deepEqual(Object.keys(s.read()), Object.keys(s.shop), "in the same order");
    assert.equal(fs.statSync(s.file).mode & 0o777, 0o600);
    assert.deepEqual(fs.readdirSync(s.projects).filter(x => x.includes("tmp")), []);
    const [e] = new DeployLog(path.join(s.projects, ".audit")).list({ limit: 5 }).events;
    assert.deepEqual([e.project, e.action, e.user, e.detail], ["shop", "config", operatorName(), "changed with bmfk ps monit: systemd.memory_max, config.DB_PASSWORD, config.WORKERS, config.API_KEY"]);

    const configs = new ConfigService(s.projects) as any;
    configs.getConfig();
    assert.equal(configs.configurations.get("shop").config.DB_PASSWORD, "new-secret");
});

test("edit: values that a line can't hold stay, are named, and can't be typed over", () => {
    const { f, set } = server().open();
    assert.ok(!JSON.stringify(f.values).includes("BEGIN KEY"));
    const s = new Screen(110, 30);
    f.goTo("config");
    f.draw(s, { x: 0, y: 0, w: 110, h: 30 }, CLASSIC);
    assert.match(s.text().join("\n"), /Kept as in the file, not shown.*TLS_KEY, LIMITS/);
    assert.ok(!s.text().join("\n").includes("old-secret"));
    set({ config: [...f.values.config as any, ["TLS_KEY", "x"]] });
    assert.match(f.checks.problems.config, /TLS_KEY is in the file already/);
});

test("edit: removed and turned off is gone from the file; the rest of a block is not", async () => {
    const s = server(), { p, f, set } = s.open();
    // The last settings the form knows in "systemd": what it doesn't know stays.
    set({ memory_max: "", env: [], config: [], bluegreen: false, nginx: false, emails: "", chmod: "" });
    assert.match(f.checks.warnings.bluegreen, /doesn't stop the slots.*npx bmfk ps stop shop/);
    assert.match(f.checks.warnings.nginx, /stay/);
    assert.equal(p.ready(), true, JSON.stringify(f.checks.problems));
    await p.save();
    const now = s.read();
    assert.deepEqual(now.config, { TLS_KEY: PEM, LIMITS: { a: 1 } });
    assert.deepEqual(now.systemd, { stop_timeout: 15, sandbox: true, later: "a setting of a newer version" });
    for (const k of ["bluegreen", "nginx", "email", "chmod"]) assert.equal(k in now, false, k);
    assert.deepEqual(now.secrets, {});
    assert.equal(now.token, s.shop.token);
});

test("edit: a slot's own values and port, the review, the secrets, another runner", async () => {
    const s = server(), a = s.open();
    a.set({ blueValues: [["port", "1"]] });
    assert.match(a.f.checks.problems.blueValues, /field of its own/);
    a.set({ blueValues: [["NAME", "b2"]], bluePort: "8090", review: true, reviewers: ["lead"], mode: "all", deployers: ["ci", "anna"], secrets: "off" });
    assert.match(a.f.checks.warnings.bluePort, /"ledger"/);
    assert.equal(a.p.ready(), true, JSON.stringify(a.f.checks.problems));
    await a.p.save();
    let now = s.read();
    assert.deepEqual(now.bluegreen, { ...s.shop.bluegreen, blue_config: { port: 8090, NAME: "b2" } }, "the port is spelled as it was, and is a number as it was");
    assert.deepEqual([now.reviewers, now.review, now.deployers, "secrets" in now], [["lead"], { mode: "all" }, ["anna", "ci"], false]);

    const b = s.open();
    assert.deepEqual([b.f.on("review"), b.f.str("mode"), b.f.str("secrets")], [true, "all", "off"]);
    b.set({ runner: "pm2", review: false, deployers: ["anna", "ci"] });
    assert.match(b.f.checks.warnings.runner, /two copies run/);
    assert.equal(b.p.ready(), true, JSON.stringify(b.f.checks.problems));
    await b.p.save();
    now = s.read();
    assert.deepEqual([now.runner, now.pm2_attributes, "reviewers" in now, "review" in now], ["pm2", ["--kill-timeout", "12000"], false, false]);
    assert.deepEqual(now.systemd, { stop_timeout: 15, sandbox: true, later: "a setting of a newer version" });
});

test("edit: what was wrong before is said and doesn't stand in the way; what is made wrong does", async () => {
    // "gone" left setup.json, the folder is outside the roots: neither is this change's business.
    const s = server({ deployers: ["ci", "gone"], destination: "/opt/shop", unpack: undefined }), { p, f, set } = s.open();
    assert.deepEqual(f.checks.problems, {});
    assert.match(f.checks.warnings.deployers, /"gone" is not a setup\.json user/);
    assert.match(f.checks.warnings.destination, /deploy_roots/);
    set({ description: "Another" });
    assert.equal(p.ready(), true);
    await p.save();
    assert.deepEqual(s.read(), { ...JSON.parse(JSON.stringify(s.shop)), description: "Another" }, "\"unpack\" was left out, and still is");

    const again = s.open();
    again.set({ destination: "/srv/shop" });
    assert.match(again.f.checks.problems.destination, /deploy_roots/);
    again.set({ destination: "" });
    assert.match(again.f.checks.problems.destination, /required/);
    assert.equal(again.p.ready(), false);
    again.set({ destination: path.join(s.node, "ledger") });
    assert.match(again.f.checks.problems.destination, /"ledger"/);
    again.set({ destination: "/opt/shop", deployers: [] });
    assert.match(again.f.checks.problems.deployers, /at least one/);
});

test("edit: nginx files are made once — a new domain or upstream name says what to change there", () => {
    const { f, set } = server().open();
    set({ domain: "www.example.com", upstream: "shop_app" });
    assert.match(f.checks.warnings.domain, /server_name in \/etc\/nginx\/node-projects\/shop\.server\.conf/);
    assert.match(f.checks.warnings.upstream, /proxy_pass/);
});

test("edit: a file that changed meanwhile is not written over; a link stays a link; what can't be opened says why", async () => {
    const s = server(), a = s.open(), b = s.open();
    a.set({ description: "A" }); b.set({ description: "B" });
    assert.equal(b.p.ready(), true);
    assert.equal(a.p.ready(), true);
    await a.p.save();
    await assert.rejects(b.p.save(), /was changed while the form was open/);
    assert.equal(b.p.ready(), false);
    assert.match(b.f.message, /open it again/);
    assert.equal(s.read().description, "A");

    const real = path.join(s.root, "real.json");
    fs.renameSync(s.file, real); fs.symlinkSync(real, s.file);
    const c = s.open();
    c.set({ description: "C" });
    await c.p.save();
    assert.ok(fs.lstatSync(s.file).isSymbolicLink());
    assert.equal(JSON.parse(fs.readFileSync(real, "utf-8")).description, "C");

    const opened = openProject(s.projects, "shop.json");
    fs.rmSync(s.file);
    assert.throws(() => saveProject(opened, { name: "shop" }, "a test", []), /was removed/);
    assert.equal(fs.existsSync(s.file), false);

    for (const [name, text, re] of [["broken", "{\"token\": \"s3cret", /^(?!.*s3cret).*not valid JSON/], ["old", "{\"name\":\"old\",\"users\":[]}", /migrate-configs/], ["bad", "{\"name\":\"../x\"}", /not allowed/], ["list", "[]", /not a project/]] as const) {
        fs.writeFileSync(path.join(s.projects, `${name}.json`), text);
        assert.throws(() => openProject(s.projects, `${name}.json`), re, name);
    }
});

test("edit: a static site and the smallest config open and save without getting what they don't have", async () => {
    const s = server();
    for (const cfg of [
        { name: "shop", destination: path.join(s.node, "shop"), runner: "none", install: true, deployers: ["ci"], config: {} },
        { name: "shop", destination: path.join(s.node, "shop"), runner: "pm2", deployers: ["ci"], pm2_attributes: ["--cron-restart", "10 0 * * *"] },
    ]) {
        fs.writeFileSync(s.file, JSON.stringify(cfg));
        const { p, f, set } = s.open();
        assert.deepEqual(f.checks.problems, {});
        set({ emails: "ops@example.com" });
        assert.equal(p.ready(), true);
        await p.save();
        assert.deepEqual(s.read(), { ...cfg, email: ["ops@example.com"] });
    }
    // The first value of a project that keeps none outside the code.
    const { f, set } = s.open();
    set({ config: [["API_KEY", "x"]] });
    assert.match(f.checks.warnings.secrets, /into the deployed code/);
});

test("edit: flags come back as they were; the difference is put in place", () => {
    for (const list of [["--cron-restart", "10 0 * * *"], ["-i", "2"], ["--x=\"a b\""], ["it's"], []]) assert.deepEqual(tokens(flagsLine(list)!), list);
    assert.equal(flagsLine([`a 'b' "c"`]), null);
    assert.ok(openValues({ name: "x", runner: "pm2", pm2_attributes: [`a 'b' "c"`] }).locked.has("pm2"));
    const doc: any = { a: { x: 1, mine: 1 }, b: 2 };
    const changes = applyChanges(doc, { a: { x: 1 }, b: 2, c: 3 }, { a: { x: 2, y: 3 }, b: 2, c: 3, d: { e: 1 } });
    assert.deepEqual(doc, { a: { x: 2, mine: 1, y: 3 }, b: 2, d: { e: 1 } });
    assert.deepEqual(changes.map(c => c.name), ["a.x", "a.y", "d"]);
});

test("monit app: F4 opens the chosen project, F8 removes a line, F2 says what changes and saves", async () => {
    const s = server();
    const src = {
        units: () => [], states: async () => new Map(), sys: () => ({ host: "h", cpus: 1, load: [0, 0, 0], memTotal: 1, memAvailable: 1 }), uptime: () => null, deploys: () => [], backups: async () => [],
        projects: () => readProjects(s.projects), newProject: () => "no",
        editProject: (file: string) => ({ context: () => serverContext(s.deployer, s.root, file), portFree: async () => true, onSwitch: "", project: openProject(s.projects, file) }),
    } as unknown as IMonitSource;
    const app = new MonitApp(src, CLASSIC, () => { }), scr = new Screen(100, 34);
    const key = (name: string, extra: object = {}): TInputEvent => ({ type: "key", name, ...extra });
    const show = () => { app.draw(scr); return scr.text().join("\n"); }, press = (...names: string[]) => { for (const n of names) app.handle(key(n)); };
    fs.writeFileSync(path.join(s.projects, "broken.json"), "{");
    await app.refresh();
    app.handle(key("5", { ch: "5" }));
    await app.refresh();
    assert.match(show(), /4Edit/);
    press("f4");
    assert.equal(app.form, null);
    assert.match(show(), /not valid JSON/);

    press("end", "enter");
    assert.match(show(), /Project shop/);
    assert.match(show(), /shop — a Node service/);
    assert.match(show(), /2Save.*8DelRow/);
    press("f10");
    assert.equal(app.form, null, "nothing was typed: it just closes");

    press("f4", "pagedown", "pagedown");
    assert.match(show(), /DB_PASSWORD/);
    assert.ok(!show().includes("old-secret"));
    press("f8", "f10");
    assert.match(show(), /Leave without saving/);
    press("enter", "f2");
    assert.match(show(), /− config\.DB_PASSWORD/);
    assert.match(show(), /rest with the next deploy/);
    press("escape");
    // More to say than there is room for: the buttons are still there.
    const small = new Screen(70, 18), form = app.form!.form, config = form.values.config;
    form.values.config = [...config as any, ...Array.from({ length: 30 }, (_, i) => [`KEY_${i}`, "x"])];
    app.draw(small);
    press("f2");
    app.draw(small);
    assert.match(small.text().join("\n"), /and \d+ more lines[^]*\[< Save >\]/);
    press("escape");
    form.values.config = config;
    press("f2");
    assert.ok("DB_PASSWORD" in s.read().config, "nothing is written before the confirmation");
    press("enter");
    for (let i = 0; i < 200 && app.form; i++) await new Promise(r => setTimeout(r, 10));
    await new Promise(r => setTimeout(r, 20));
    assert.match(show(), /✓ shop is changed/);
    const { DB_PASSWORD, ...rest } = s.shop.config;
    assert.deepEqual(s.read(), { ...s.shop, config: rest });
});
