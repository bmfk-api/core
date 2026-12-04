import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "fs";
import os from "os";
import path from "path";
import { spawn } from "child_process";
import { adminGroups, writableProblem, deployerGlobalFiles, deployerUnit, deployerInitFiles, findDeployer, nginxSnippet, normalizeBase, publicKeyProblem, publicUrlProblem, IDeployerInitAnswers } from "../src/apiServer/deployment/DeployerInit";
import { SETUP_MODEL } from "../src/apiServer/deployment/DeployerService";
import { Validator } from "../src/apiServer/helper/Validator";
import { PasswordHash } from "../src/apiServer/helper/PasswordHash";
import { userProblems } from "../src/apiServer/deployment/ConfigRules";
import { InterceptorSignedAuth } from "../src/apiServer/interceptors/InterceptorSignedAuth";
import { exitWhenDone, waitFor } from "./helpers";
import { deployerConfigProblem } from "../src/apiServer/deployment/deployerMain";

exitWhenDone();

const keys = InterceptorSignedAuth.generateKeyPair();

test("input checks: public keys and the base path", () => {
    assert.equal(publicKeyProblem(keys.publicKey), null);
    assert.match(String(publicKeyProblem("hello")), /not an Ed25519 public key.*deploy-key/);
    assert.equal(normalizeBase("deployer/v1"), "/deployer/v1/");
    assert.equal(normalizeBase(""), "/");
    assert.equal(publicUrlProblem(""), null);
    assert.equal(publicUrlProblem("https://deploy.example.com"), null);
    assert.equal(publicUrlProblem("https://deploy.example.com:8443/"), null);
    assert.ok(publicUrlProblem("http://deploy.example.com"));
    assert.ok(publicUrlProblem("https://deploy.example.com/api"));
    assert.deepEqual(adminGroups("bmfk\n"), []);
    assert.deepEqual(adminGroups("dev adm sudo docker\n"), ["sudo"]);
    assert.deepEqual(adminGroups("dev wheel"), ["wheel"]);
});

test("deployer-init: nginx proxies deploys, the review page and the hub; setup.json gets users with rights, hub addresses, review_url", async () => {
    const a: IDeployerInitAnswers = {
        name: "bmfk-deployer", port: 9915, baseEndPoint: "/api/", maxArchiveMb: 100,
        projectsPath: "/home/bmfk/.bmfk/bmfk-deployer/projects", setupPath: "/home/bmfk/.bmfk/bmfk-deployer/setup",
        users: [{ login: "ci", public_key: keys.publicKey, can_deploy: true },
            { login: "ops", password: await PasswordHash.hash("a long operator password"), hub_access: true }],
        allowedIps: ["203.0.113.7"], hubAllowedIps: ["10.8.0.0/24"],
        publicUrl: "https://deploy.example.com",
    };
    const nginx = nginxSnippet(a);
    for (const loc of ["location /api/pckg/ {", "location /api/review/ {", "location /api/hub/ {"]) assert.ok(nginx.includes(loc), loc);
    assert.equal(nginx.match(/proxy_set_header Host \$host;/g)?.length, 3);
    assert.equal(nginx.match(/client_max_body_size/g)?.length, 1);

    const setup = JSON.parse(deployerInitFiles(a, null)[path.join(a.setupPath, "setup.json")].content);
    assert.deepEqual(setup.hub_allowed_ips, ["10.8.0.0/24"]);
    assert.equal(setup.review_url, "https://deploy.example.com/api/review/html");
    assert.deepEqual(setup.users[0], { login: "ci", public_key: keys.publicKey, can_deploy: true, can_review: false, hub_access: false });
    assert.equal(setup.users[1].hub_access, true);
    assert.ok(PasswordHash.isHash(setup.users[1].password));
    assert.deepEqual(userProblems(setup.users), []);
    const errors = await Validator.validateStructure(SETUP_MODEL, setup);
    assert.ok(!errors?.length, String(errors));

    const bare = JSON.parse(deployerInitFiles({ ...a, hubAllowedIps: [], publicUrl: "" }, null)[path.join(a.setupPath, "setup.json")].content);
    for (const k of ["hub_allowed_ips", "review_url"]) assert.equal(bare[k], undefined, k);

    // No deploy user yet: the deployer still accepts the file (and refuses every deploy).
    const noUsers = JSON.parse(deployerInitFiles({ ...a, users: [] }, null)[path.join(a.setupPath, "setup.json")].content);
    assert.equal(noUsers.users, undefined);
    const e2 = await Validator.validateStructure(SETUP_MODEL, noUsers);
    assert.ok(!e2?.length, String(e2));
});

test("the wizards find the deployer's folders in the generated bin/Main.js", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "deployer-find-"));
    const a: IDeployerInitAnswers = {
        name: "d", port: 9915, baseEndPoint: "/deploy/", maxArchiveMb: 10,
        projectsPath: "/srv/my \"deployer\"/projects", setupPath: "/srv/my \"deployer\"/setup",
        users: [{ login: "ci", public_key: keys.publicKey, can_deploy: true }], allowedIps: [],
    };
    fs.mkdirSync(path.join(dir, "bin"));
    fs.writeFileSync(path.join(dir, "bin", "Main.js"), deployerInitFiles(a, null)["bin/Main.js"].content);
    assert.deepEqual(findDeployer(dir), { projectsPath: a.projectsPath, setupPath: a.setupPath, baseEndPoint: "/deploy/" });

    const prev = process.env.BMFK_DATA_DIR;
    process.env.BMFK_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "deployer-root-"));
    try {
        const empty = fs.mkdtempSync(path.join(os.tmpdir(), "deployer-none-"));
        assert.equal(findDeployer(empty), null);
        fs.mkdirSync(path.join(process.env.BMFK_DATA_DIR, "bmfk-deployer", "projects"), { recursive: true });
        assert.equal(findDeployer(empty)?.projectsPath, path.join(process.env.BMFK_DATA_DIR, "bmfk-deployer", "projects"));
    } finally {
        if (prev === undefined) delete process.env.BMFK_DATA_DIR; else process.env.BMFK_DATA_DIR = prev;
    }
});

// Runs the generated file against the built package: `npm run build` first (CI does).
const built = fs.existsSync(path.resolve(__dirname, "..", "..", "dist", "index.js"));

test("the generated deployer starts, reads its setup.json and refuses unsigned deploys", { skip: built ? false : "build the package first (npm run build)" }, async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "deployer-init-"));
    const data = fs.mkdtempSync(path.join(os.tmpdir(), "deployer-data-"));
    const a: IDeployerInitAnswers = {
        name: "test-deployer", port: 18815, baseEndPoint: "/api/", maxArchiveMb: 50,
        projectsPath: path.join(data, "projects"), setupPath: path.join(data, "setup"),
        users: [{ login: "ci", public_key: keys.publicKey, can_deploy: true }], allowedIps: [], telegram: { bot: "1:x", chat: "-1001" },
        bounds: { deploy_roots: ["/var/node"] },
    };
    const files = deployerInitFiles(a, JSON.stringify({ name: "tmp", version: "1.0.0", scripts: { test: "echo" } }, null, 2));
    for (const [rel, f] of Object.entries(files)) {
        const target = path.resolve(dir, rel);
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.writeFileSync(target, f.content, { mode: f.mode ?? 0o644 });
    }
    fs.mkdirSync(a.projectsPath, { recursive: true });

    const pkg = JSON.parse(files["package.json"].content);
    assert.equal(pkg.name, "test-deployer");
    assert.equal(pkg.main, "bin/Main.js");
    assert.equal(pkg.scripts.test, undefined);
    assert.equal(fs.statSync(path.join(a.setupPath, "setup.json")).mode & 0o777, 0o600);
    assert.ok(!files["bin/Main.js"].content.includes("dist/"));          // public API only
    assert.match(nginxSnippet(a), /client_max_body_size 50m/);

    // @bmfk/api as a project would have it installed
    fs.mkdirSync(path.join(dir, "node_modules", "@bmfk"), { recursive: true });
    fs.symlinkSync(path.resolve(__dirname, "..", ".."), path.join(dir, "node_modules", "@bmfk", "api"));   // packages/api (built)

    const child = spawn(process.execPath, ["bin/Main.js"], { cwd: dir, env: { ...process.env, BMFK_DATA_DIR: data } });
    let out = "";
    child.stdout.on("data", d => out += d);
    child.stderr.on("data", d => out += d);
    try {
        await waitFor(async () => { try { return (await fetch("http://127.0.0.1:18815/api/liveness")).ok; } catch { return false; } }, 15000);
        const r = await fetch("http://127.0.0.1:18815/api/pckg/status", { method: "POST", headers: { "content-type": "application/json", "x-deployer-login": "ci", authorization: "Bearer x" }, body: "{}" });
        assert.equal(r.status, 401);
        await waitFor(() => /only signed requests|unsigned request/.test(out), 3000);
    } finally {
        child.kill();
    }
});

test("deployer-init with systemd: a unit without sandbox (it writes the projects), started at boot; no pm2 file", () => {
    const unitDir = fs.mkdtempSync(path.join(os.tmpdir(), "units-"));
    const a: IDeployerInitAnswers = {
        name: "bmfk-deployer", runner: "systemd", port: 9915, baseEndPoint: "/api/", maxArchiveMb: 100,
        projectsPath: "/home/deploy/.bmfk/bmfk-deployer/projects", setupPath: "/home/deploy/.bmfk/bmfk-deployer/setup",
        users: [{ login: "ci", public_key: keys.publicKey, can_deploy: true }], allowedIps: [],
    };
    const u = deployerUnit(a, "/home/deploy/deployer", "/usr/bin/node", unitDir);
    assert.equal(u.file, path.join(unitDir, "bmfk-bmfk-deployer.service"));
    const lines = u.text!.split("\n");
    for (const l of ["ExecStart=/usr/bin/node /home/deploy/deployer/bin/Main.js", "WorkingDirectory=/home/deploy/deployer",
        "X-Bmfk-Role=deployer", "X-Bmfk-Port=9915", 'Environment="NODE_ENV=production"', "Restart=always", "WantedBy=default.target"])
        assert.ok(lines.includes(l), l);
    assert.ok(!u.text!.includes("NoNewPrivileges"));     // its switch hook may use sudo
    assert.ok(!u.text!.includes("ProtectSystem"));
    const files = deployerInitFiles(a, null);
    assert.equal(files["ecosystem.config.cjs"], undefined);
    assert.match(files["bin/Main.js"].content, /runs under systemd \(bmfk-bmfk-deployer\.service/);
    assert.ok(deployerInitFiles({ ...a, runner: "pm2" }, null)["ecosystem.config.cjs"]);
});

test("deployer-init: says up front which file it couldn't write, and whose it is", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "deployer-init-perm-"));
    assert.equal(writableProblem(path.join(dir, "bin", "Main.js")), null, "a folder still to be made, inside a writable one");
    fs.mkdirSync(path.join(dir, "bin"));
    fs.writeFileSync(path.join(dir, "bin", "Main.js"), "");
    fs.chmodSync(path.join(dir, "bin", "Main.js"), 0o444);
    if (process.getuid?.() !== 0) assert.match(String(writableProblem(path.join(dir, "bin", "Main.js"))), /Main\.js belongs to /);
});

test("deployer-init like pm2: settings in the data folder, the unit runs the installed package; bmfk finds it from anywhere", () => {
    const data = fs.mkdtempSync(path.join(os.tmpdir(), "deployer-global-"));
    const before = process.env.BMFK_DATA_DIR;
    process.env.BMFK_DATA_DIR = data;
    try {
        const entry = "/home/bmfk/.npm-global/lib/node_modules/@bmfk/api/dist/apiServer/deployment/deployerMain.js";
        const a: IDeployerInitAnswers = {
            name: "bmfk-deployer", runner: "systemd", port: 9915, baseEndPoint: "/api/", maxArchiveMb: 100,
            projectsPath: path.join(data, "bmfk-deployer", "projects"), setupPath: path.join(data, "bmfk-deployer", "setup"),
            users: [], allowedIps: [], bounds: { deploy_roots: ["/var/node"] },
        };
        const files = deployerGlobalFiles(a, entry);
        const configFile = path.join(data, "bmfk-deployer", "deployer.json");
        assert.deepEqual(Object.keys(files).sort(), [configFile, path.join(a.setupPath, "setup.json")].sort());
        const config = JSON.parse(files[configFile].content);
        assert.equal(deployerConfigProblem(config), null);
        assert.equal(files[configFile].mode, 0o600);
        assert.ok(deployerGlobalFiles({ ...a, runner: "pm2" }, entry)[path.join(data, "bmfk-deployer", "ecosystem.config.cjs")].content.includes(entry));

        const unit = deployerUnit(a, "/unused", "/usr/bin/node", fs.mkdtempSync(path.join(os.tmpdir(), "units-")), { entry, config: configFile });
        assert.match(unit.text!, new RegExp(`ExecStart=/usr/bin/node ${entry.replace(/[./]/g, "\\$&")}`));
        assert.match(unit.text!, /BMFK_DEPLOYER_CONFIG=/);
        assert.match(unit.text!, new RegExp(`WorkingDirectory=${path.join(data, "bmfk-deployer").replace(/[./]/g, "\\$&")}`));

        fs.mkdirSync(path.dirname(configFile), { recursive: true });
        fs.writeFileSync(configFile, files[configFile].content);
        assert.deepEqual(findDeployer(fs.mkdtempSync(path.join(os.tmpdir(), "anywhere-"))), { projectsPath: a.projectsPath, setupPath: a.setupPath, baseEndPoint: "/api/" });
        assert.match(String(deployerConfigProblem({ ...config, projects_path: "relative" })), /absolute/);
    } finally {
        if (before === undefined) delete process.env.BMFK_DATA_DIR; else process.env.BMFK_DATA_DIR = before;
    }
});

test("the deployer shipped in the package starts from its settings file", { skip: built ? false : "build the package first (npm run build)" }, async () => {
    const data = fs.mkdtempSync(path.join(os.tmpdir(), "deployer-main-"));
    const setupPath = path.join(data, "setup"), projectsPath = path.join(data, "projects");
    fs.mkdirSync(setupPath, { recursive: true }); fs.mkdirSync(projectsPath, { recursive: true });
    fs.writeFileSync(path.join(setupPath, "setup.json"), JSON.stringify({ deploy_roots: ["/var/node"], users: [{ login: "ci", public_key: keys.publicKey, can_deploy: true }] }));
    const config = path.join(data, "deployer.json");
    fs.writeFileSync(config, JSON.stringify({ name: "test-global-deployer", port: 18851, baseEndPoint: "/api/", maxArchiveMb: 10, projects_path: projectsPath, setup_path: setupPath }));
    const main = path.resolve(__dirname, "..", "..", "dist", "apiServer", "deployment", "deployerMain.js");
    const child = spawn(process.execPath, [main], { cwd: data, env: { ...process.env, BMFK_DATA_DIR: data, BMFK_DEPLOYER_CONFIG: config } });
    let out = "";
    child.stdout.on("data", d => out += d);
    child.stderr.on("data", d => out += d);
    try {
        await waitFor(async () => { try { return (await fetch("http://127.0.0.1:18851/api/liveness")).ok; } catch { return false; } }, 15000);
        const r = await fetch("http://127.0.0.1:18851/api/pckg/status", { method: "POST", headers: { "content-type": "application/json", "x-deployer-login": "ci" }, body: "{}" });
        assert.equal(r.status, 401);
        // The archive is taken (uploads on pckg/add), then refused unsigned — not a 415.
        const form = new FormData();
        form.set("token", "x"); form.set("name", "shop"); form.set("file", new Blob([Buffer.alloc(16)]), "shop.tgz");
        const add = await fetch("http://127.0.0.1:18851/api/pckg/add", { method: "POST", body: form });
        const body: any = await add.json();
        assert.equal(add.status, 401);
        assert.equal(body.error?.code, 20);
    } finally {
        child.kill();
    }
});
