import "./helpers";
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "fs";
import os from "os";
import path from "path";
import { IDraftContext, IDraftInput, checkDraft, finishDraft, withValues } from "../src/apiServer/deployment/ProjectDraft";
import { addProject, cannotAddProjects, deployerDirs, operatorName, projectConfigs, serverContext } from "../src/apiServer/deployment/ProjectFiles";
import { NewProject } from "../src/apiServer/deployment/NewProject";
import { IProjectServer } from "../src/apiServer/deployment/ProjectForm";
import { ConfigService } from "../src/apiServer/deployment/ConfigService";
import { DeployLog } from "../src/apiServer/deployment/DeployLog";
import { asUserCommand } from "../src/apiServer/deployment/Update";
import { PasswordHash } from "../src/apiServer/helper/PasswordHash";
import { readProjects } from "../src/apiServer/deployment/Monit";

const tmp = (p: string) => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), p)));
const SECRET = "s3cret \"q\" $x";

/** A deployer's folders with one project in them. */
function server(setup: Record<string, unknown> = {}) {
    const root = tmp("new-project-"), projects = path.join(root, "projects"), setupPath = path.join(root, "setup"), node = path.join(root, "node");
    for (const d of [projects, setupPath, node]) fs.mkdirSync(d);
    fs.writeFileSync(path.join(setupPath, "setup.json"), JSON.stringify({
        deploy_roots: [node], nginx_dirs: ["/etc/nginx/node-projects"], switch_commands: ["/usr/bin/sudo -n /bin/systemctl reload nginx"], review_url: "https://deployer.example.com/x/review/html",
        users: [{ login: "ci", can_deploy: true, public_key: "k" }, { login: "igor", can_deploy: true }, { login: "lead", can_review: true }], ...setup,
    }));
    fs.writeFileSync(path.join(projects, "ledger.json"), JSON.stringify({ name: "ledger", destination: path.join(node, "ledger"), runner: "systemd", deployers: ["ci"], token: "hash", config: { port: "8090", db_password: "other-secret" },
        bluegreen: { blue_config: { PORT: 8091 }, green_config: { PORT: "8092" } } }));
    fs.writeFileSync(path.join(projects, "ledger_state_.json"), JSON.stringify({ active: "green" }));
    const deployer = { projectsPath: projects, setupPath, baseEndPoint: "/api/" };
    return { root, projects, node, deployer, ctx: () => serverContext(deployer, root) };
}

const context = (over: Partial<IDraftContext> = {}): IDraftContext => ({
    setup: { deploy_roots: ["/var/node"], users: [{ login: "ci", can_deploy: true }, { login: "lead", can_review: true }] },
    others: [{ name: "ledger", destination: "/var/node/ledger" }], deployerDirs: ["/home/deploy/.bmfk/deployer/projects"], uploadUrl: "https://deployer.example.com/api/pckg/add", ...over,
});
const problems = (a: IDraftInput, login = "ci", ctx = context()) => checkDraft({ name: "shop", deployers: ["ci"], ...a }, login, ctx).problems;

test("draft: what is wrong is said by field, all at once", () => {
    assert.deepEqual(problems({}), {});
    for (const [a, field, re] of [
        [{ name: "" }, "name", /required/], [{ name: "Shop!" }, "name", /./], [{ name: "ledger" }, "name", /already exists/],
        [{ destination: "/var" }, "destination", /folder of its own/], [{ destination: "/opt/shop" }, "destination", /deploy_roots/], [{ destination: "/var/node/ledger/x" }, "destination", /ledger/],
        [{ deployers: [] }, "deployers", /at least one/], [{ deployers: ["ci", "lead"] }, "deployers", /"lead" is not .* can_deploy/],
        [{ host: "ftp://x" }, "host", /./], [{ configKeys: ["a b"] }, "config", /letters, digits/], [{ configKeys: ["A", "A"] }, "config", /twice/],
        [{ systemd: { memory_max: "lots" } }, "systemd", /^memory_max/], [{ systemd: { memory_max: "1G", memory_high: "2G" } }, "systemd", /below memory_max/],
        [{ systemd: { isolate: true, sandbox: false } }, "systemd", /needs the sandbox/], [{ systemd: { stop_timeout: "soon" } }, "systemd", /stop_timeout/],
        [{ systemd: { env: { BMFK_UNIT: "x" } } }, "systemd", /set by the deployer/],
        [{ chmod: "4755" }, "chmod", /three octal/], [{ liveness: "localhost" }, "liveness", /http/], [{ emails: "ops" }, "emails", /not an email/], [{ phones: ["call me"] }, "phones", /digits/],
        [{ allowedIps: "10.8.0.0/99" }, "allowedIps", /./], [{ reviewers: ["ci"] }, "review", /can_review/], [{ reviewers: ["lead"], reviewHours: 500 }, "review", /168/],
        [{ nginx: { configDir: "nginx" } }, "nginx", /absolute/], [{ nginx: { configDir: "/etc/nginx/x", domain: "shop.example.com; include /etc/passwd" } }, "nginx", /./],
        [{ bluegreen: { onSwitch: "nginx -s reload" } }, "bluegreen", /absolute/], [{ bluegreen: { onSwitch: "/bin/rm -rf /x" } }, "bluegreen", /switch_commands/],
        [{ configKeys: ["A"], secrets: { mode: "dir", path: "here" } }, "secrets", /absolute/], [{ configKeys: ["A"], secrets: { mode: "dir", path: "/etc/node-secrets" } }, "secrets", /secrets_roots/],
    ] as [IDraftInput, string, RegExp][]) assert.match(problems(a)[field] ?? "(nothing)", re, JSON.stringify(a));
    assert.match(problems({}, "igor").deployers, /add "igor" too/);
    assert.match(problems({}, "a b").login, /./);
    assert.equal(Object.keys(problems({ name: "", deployers: [], chmod: "x", emails: "x" })).length, 4);
    // No setup.json here (project-config on another machine): nothing to hold it against, the rest is still checked.
    assert.deepEqual(problems({ destination: "/opt/shop", deployers: ["anyone"] }, "anyone", context({ setup: null })), {});
});

test("draft: the config never has a value in it until withValues; the token only as a hash; the deployer's schema takes it", async () => {
    const d = checkDraft({ name: "shop", deployers: ["ci"], configKeys: ["DB_PASSWORD"], secrets: { mode: "default" }, systemd: { memory_max: "1G", stop_timeout: "15", isolate: true, sandbox: true },
        bluegreen: { blueKeys: ["PORT"], greenKeys: ["PORT"] }, reviewers: ["lead"], reviewHours: "24" }, "ci", context());
    assert.deepEqual(d.problems, {});
    assert.deepEqual(d.project.config, { DB_PASSWORD: "" });
    assert.deepEqual(d.project.secrets, {});
    assert.deepEqual(d.project.systemd, { memory_max: "1G", isolate: true }, "defaults are left out");
    assert.equal(d.project.destination, "/var/node/shop");
    assert.match(d.notes.join("\n"), /review_url.*\n.*notifier.*\n.*linger/);

    const { project, deploy, errors } = await finishDraft(d);
    assert.deepEqual(errors, []);
    assert.match(deploy.token, /^[0-9a-f]{64}$/);
    assert.ok(!JSON.stringify(project).includes(deploy.token));
    assert.equal(await PasswordHash.verify(deploy.token, project.token), true);
    assert.deepEqual([deploy.name, deploy.username, deploy.host], ["shop", "ci", "https://deployer.example.com/api/pckg/add"]);
    assert.equal((await finishDraft(d, "an existing token of this project")).deploy.token, "an existing token of this project");

    const full = withValues(project, { config: { DB_PASSWORD: SECRET }, blue: { PORT: "8055" }, green: { PORT: "8056" } });
    assert.deepEqual([full.config.DB_PASSWORD, full.bluegreen.blue_config.PORT, full.bluegreen.green_config.PORT], [SECRET, "8055", "8056"]);
    assert.equal(project.config.DB_PASSWORD, "", "the checked config is not changed");

    // A slot's own values are kept out of the code like the shared ones; its port needs no file.
    const slots = (blueKeys: string[]) => checkDraft({ name: "shop", deployers: ["ci"], secrets: { mode: "default" }, bluegreen: { blueKeys, greenKeys: ["PORT"] } }, "ci", context()).project.secrets;
    assert.deepEqual([slots(["PORT", "API_KEY"]), slots(["port"])], [{}, undefined]);

    // Files only: nothing of a service gets in, whatever the form still holds.
    const site = checkDraft({ name: "site", kind: "static", deployers: ["ci"], runner: "pm2", install: true, migrate: true, systemd: { memory_max: "x" }, bluegreen: {}, configKeys: ["A"], secrets: { mode: "default" } }, "ci", context());
    assert.deepEqual(site.problems, {});
    assert.deepEqual([site.project.runner, site.project.install, site.project.migrate, site.project.systemd, site.project.bluegreen, site.project.secrets], ["none", false, false, undefined, undefined, undefined]);
});

test("files: a new config is private, never over another one, and the journal says who made it", () => {
    const { projects, deployer, root, ctx } = server();
    const file = addProject(projects, { name: "shop", token: "hash", config: { DB_PASSWORD: SECRET } }, "a test");
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    assert.equal(JSON.parse(fs.readFileSync(file, "utf-8")).config.DB_PASSWORD, SECRET);
    assert.throws(() => addProject(projects, { name: "shop", other: 1 }, "a test"), /already there — not overwritten/);
    assert.equal(JSON.parse(fs.readFileSync(file, "utf-8")).other, undefined);
    const [e, ...more] = new DeployLog(path.join(projects, ".audit")).list({ limit: 10 }).events;
    assert.equal(more.length, 0, "a refused one is not in the journal");
    assert.deepEqual([e.project, e.action, e.result, e.user, e.detail], ["shop", "config", "ok", operatorName(), "new project made with a test"]);

    fs.writeFileSync(path.join(projects, "broken.json"), "{");
    fs.writeFileSync(path.join(projects, ".#shop.json"), "{}");
    assert.deepEqual(projectConfigs(projects).map(c => [c.file, !!c.cfg]), [["broken.json", false], ["ledger.json", true], ["shop.json", true]]);
    assert.deepEqual([...ctx().ports], [["8090", "ledger"], ["8091", "ledger blue"], ["8092", "ledger green"]]);
    assert.equal(ctx().uploadUrl, "https://deployer.example.com/api/pckg/add");
    // The folder a command was started in is the deployer's only when one is there.
    assert.deepEqual(deployerDirs(deployer, root), [projects, deployer.setupPath]);
    fs.mkdirSync(path.join(root, "bin")); fs.writeFileSync(path.join(root, "bin", "Main.js"), "");
    assert.ok(deployerDirs(deployer, root).includes(root));

    assert.equal(cannotAddProjects(projects), null);
    assert.match(String(cannotAddProjects(path.join(root, "none"))), /can't write to .*ENOENT/);
    if (process.getuid?.() !== 0) assert.match(String(cannotAddProjects("/etc")), /belongs to another user.*bmfk --as <user> ps monit/);
});

test("who did it: the user behind sudo or bmfk --as, and nothing that isn't a login", () => {
    const before = { as: process.env.BMFK_AS_BY, sudo: process.env.SUDO_USER };
    const me = os.userInfo().username;
    try {
        delete process.env.BMFK_AS_BY; delete process.env.SUDO_USER;
        assert.equal(operatorName(), me);
        process.env.SUDO_USER = "anna";
        assert.equal(operatorName(), `anna (as ${me})`);
        process.env.BMFK_AS_BY = "igor";
        assert.equal(operatorName(), `igor (as ${me})`);
        process.env.BMFK_AS_BY = "x\n{\"user\":\"root\"}";
        assert.equal(operatorName(), me);
    } finally {
        for (const [k, v] of [["BMFK_AS_BY", before.as], ["SUDO_USER", before.sudo]] as const) if (v === undefined) delete process.env[k]; else process.env[k] = v;
    }
    assert.ok(asUserCommand("bmfk", 999, "/home/bmfk", ["ps"], "igor").includes("BMFK_AS_BY=igor"));
    assert.ok(!asUserCommand("bmfk", 999, "/home/bmfk", ["ps"]).some(a => a.startsWith("BMFK_AS_BY")));
});

test("projects as the console lists them: no values, no tokens, and why a file isn't used", () => {
    const { projects } = server();
    fs.writeFileSync(path.join(projects, "broken.json"), "{");
    fs.writeFileSync(path.join(projects, "old.json"), JSON.stringify({ name: "old", users: ["ci"] }));
    const list = readProjects(projects);
    assert.ok(Array.isArray(list));
    assert.deepEqual(list.map(p => [p.project, p.active, !!p.problem]), [["broken.json", null, true], ["ledger", "green", false], ["old", null, true]]);
    assert.ok(!/other-secret|hash/.test(JSON.stringify(list)));
    assert.match(String(readProjects(path.join(projects, "none"))), /Can't read .*ENOENT/);
});

// ---- the form ----

function form(s: ReturnType<typeof server>, busy: number[] = [], onSwitch = "") {
    let changed = 0;
    const source: IProjectServer = { context: s.ctx, onSwitch, portFree: async (p) => !busy.includes(p) };
    const p = new NewProject(source, () => { changed++; }), f = p.form;
    const set = (v: Record<string, any>) => { Object.assign(f.values, v); f.recheck(); };
    return { p, f, set, changes: () => changed };
}

test("form: says what is wrong at its field; nobody else's port, folder or name; numbers that aren't", async () => {
    const s = server(), { p, f, set, changes } = form(s, [8100]);
    assert.equal(p.ready(), false);
    assert.match(f.checks.problems.name, /required/);
    assert.match(f.checks.problems.deployers, /at least one/, "two may deploy: none is chosen for you");
    set({ name: "ledger", deployers: ["igor"] });
    assert.match(f.checks.problems.name, /already exists/);
    set({ name: "shop" });
    assert.deepEqual(f.checks.problems, {});
    assert.equal(f.str("login"), "igor", "deploy.json signs as one of the deployers");

    set({ review: true });
    assert.match(f.checks.problems.reviewers, /at least one/);
    for (const hours of ["", "abc", "0", "169", "1.5"]) { set({ reviewers: ["lead"], hours }); assert.equal(f.checks.problems.hours, "1 to 168", hours); }
    set({ hours: "24" });
    set({ env: [["TZ", "UTC"], ["TZ", "CET"]] });
    assert.match(f.checks.problems.env, /twice/);
    set({ env: [["TZ", "$HOME"]] });
    assert.match(f.checks.problems.env, /without quotes/);
    set({ env: [], config: [["", "a value"]] });
    assert.match(f.checks.problems.config, /without a name/);
    set({ config: [], memory_max: "1G", memory_high: "2G" });
    assert.match(f.checks.problems.memory_high, /below memory_max/);
    set({ memory_high: "", bluegreen: true, bluePort: "8091", greenPort: "8091" });
    assert.match(f.checks.warnings.bluePort, /"ledger blue"/);
    assert.match(f.checks.problems.greenPort, /differ/);
    set({ bluePort: "99999" });
    assert.match(f.checks.problems.bluePort, /a port number/);
    set({ bluePort: "8100", greenPort: "8101" });
    await new Promise(r => setTimeout(r, 10));
    assert.match(f.checks.warnings.bluePort, /something listens on port 8100/);
    assert.equal(f.checks.warnings.greenPort, undefined);
    assert.ok(changes() > 0, "the answer about a port comes later, and is drawn then");
    assert.deepEqual(f.checks.problems, {}, "a busy port is said, not refused");

    // The server as it is at the end, not as it was when the form was opened.
    fs.writeFileSync(path.join(s.projects, "shop.json"), JSON.stringify({ name: "shop", destination: path.join(s.node, "shop") }));
    assert.equal(p.ready(), false);
    assert.match(f.checks.problems.name, /already exists/);
});

test("form: makes a config the deployer takes, with the values in it and the token only in what is shown", async () => {
    const s = server(), { p, set } = form(s, [], "/usr/bin/sudo -n /bin/systemctl reload nginx");
    set({ name: "shop", deployers: ["ci"], isolate: true, memory_max: "1G", config: [["DB_PASSWORD", SECRET], ["API_KEY", ""]], env: [["TZ", "UTC"]],
        bluegreen: true, bluePort: "8055", greenPort: "8056", greenValues: [["NAME", "g"]], nginx: true, domain: "shop.example.com" });
    assert.equal(p.ready(), true, JSON.stringify(p.form.checks.problems));
    const summary = p.summary().join("\n");
    assert.match(summary, /shop → .*\/node\/shop/);
    assert.match(summary, /blue 8055 \/ green 8056, shop\.example\.com/);
    assert.match(summary, /no value yet: API_KEY/);
    assert.ok(!summary.includes(SECRET));

    const shown = await p.create();
    const file = path.join(s.projects, "shop.json"), cfg = JSON.parse(fs.readFileSync(file, "utf-8"));
    const deploy = JSON.parse(shown.slice(shown.indexOf("{"), shown.lastIndexOf("}") + 1));
    assert.equal(await PasswordHash.verify(deploy.token, cfg.token), true);
    assert.ok(!fs.readFileSync(file, "utf-8").includes(deploy.token));
    assert.ok(!shown.includes("s3cret"), "the values are not printed");
    assert.match(shown, /"ci" has one already/);
    assert.match(shown, /Fill in the empty config values .*API_KEY/);
    assert.deepEqual(cfg.config, { DB_PASSWORD: SECRET, API_KEY: "" });
    assert.deepEqual(cfg.bluegreen, { blue_config: { PORT: "8055" }, green_config: { PORT: "8056", NAME: "g" }, on_switch: ["/usr/bin/sudo", "-n", "/bin/systemctl", "reload", "nginx"] });
    assert.deepEqual(cfg.nginx, { config_dir: "/etc/nginx/node-projects", domain: "shop.example.com" });
    assert.deepEqual(cfg.systemd, { env: { TZ: "UTC" }, memory_max: "1G", isolate: true });
    assert.deepEqual(cfg.secrets, {});
    await assert.rejects(p.create(), /already there/);

    // The deployer's own reader takes it.
    const configs = new ConfigService(s.projects) as any;
    configs.getConfig();
    assert.equal(configs.configurations.get("shop")?.config.DB_PASSWORD, SECRET);
    assert.equal((readProjects(s.projects) as any[]).find(x => x.project === "shop").problem, undefined);
});
