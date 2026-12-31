import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "fs";
import os from "os";
import path from "path";
import { spawn, spawnSync } from "child_process";
import { INginxRoot, nginxDirProblem, nginxHelperScript, nginxInclude, nginxSudoers, nginxTakeover } from "../src/apiServer/deployment/NginxRoot";
import { NginxHelper } from "../src/apiServer/deployment/NginxHelper";
import { deployerSite, IDeployerInitAnswers } from "../src/apiServer/deployment/DeployerInit";
import { TPrepStep, runSteps } from "../src/apiServer/deployment/ServerPrep";

// Root's helper script for nginx, run by the shells of this machine with nginx and systemctl replaced: they write down
// how they were called, and fail when the test wants them to.

const SHELLS = ["/bin/sh", "/bin/dash", "/bin/bash"].filter(s => fs.existsSync(s));
const inEveryShell = async (check: (shell: string) => Promise<void>) => { await Promise.all(SHELLS.map(check)); };
const temp = (name: string) => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), name)));

// nginx and systemctl, one file for all servers of the test: macOS inspects every new program before its first run.
const STUB = path.join(temp("nginx-stub-"), "stub");
fs.writeFileSync(STUB, `#!/bin/sh
here=$(dirname "$0"); name=$(basename "$0")
echo "$name $*" >> "$here/calls"
if [ -e "$here/$name-slow" ]; then sleep 0.5; fi
if [ -e "$here/$name-fails" ]; then echo "$name: [emerg] no" >&2; exit 1; fi
`, { mode: 0o755 });

function server(shell = "/bin/sh") {
    const root = temp("nginx-root-"), dir = path.join(root, "node-projects");
    fs.mkdirSync(dir, { mode: 0o755 });
    const stub = (name: string) => { fs.symlinkSync(STUB, path.join(root, name)); return path.join(root, name); };
    const r: INginxRoot = { user: "bmfk", dir, nginx: stub("nginx"), systemctl: stub("systemctl") };
    const script = path.join(root, "bmfk-nginx");
    fs.writeFileSync(script, nginxHelperScript(r), { mode: 0o755 });
    return {
        root, dir, script,
        run: (...args: string[]) => new Promise<{ status: number | null, stderr: string }>(resolve => {
            const child = spawn(shell, [script, ...args], { stdio: ["ignore", "ignore", "pipe"] });
            let stderr = "";
            child.stderr.setEncoding("utf-8").on("data", d => { stderr += d; });
            child.once("close", status => resolve({ status, stderr }));
        }),
        fails: (name: "nginx" | "systemctl", on: boolean) => on ? fs.writeFileSync(path.join(root, name + "-fails"), "") : fs.rmSync(path.join(root, name + "-fails"), { force: true }),
        calls: () => { const f = path.join(root, "calls"); const c = fs.existsSync(f) ? fs.readFileSync(f, "utf-8").trim().split("\n") : []; fs.rmSync(f, { force: true }); return c; },
        // Everything in the folder but the lock: a temp file left behind would show here.
        files: () => Object.fromEntries(fs.readdirSync(dir).filter(f => f !== ".lock").sort().map(f => [f, fs.readFileSync(path.join(dir, f), "utf-8")])),
    };
}

test("root's nginx helper makes the same files as a deployer that writes them itself, and nginx checks and loads them", () => inEveryShell(async shell => {
    const s = server(shell), direct = path.join(temp("nginx-direct-"), "made", "by-itself");
    const site = (port: string) => ({ project: "shop", upstream: "shop_backend", port, domain: "shop.example.com *.shop.example.com" });
    for (const port of ["3001", "3002"]) {
        const r = await s.run("site", s.dir, "shop", "shop_backend", port, site(port).domain);
        assert.deepEqual([r.status, r.stderr], [0, ""], shell);
        assert.equal(await NginxHelper.apply({ dir: direct, ...site(port) }), null);
        const own = Object.fromEntries(fs.readdirSync(direct).sort().map(f => [f, fs.readFileSync(path.join(direct, f), "utf-8")]));
        assert.deepEqual(s.files(), own, shell);
        assert.match(own["shop.upstream.conf"], new RegExp(`upstream shop_backend \\{\\n {4}server 127\\.0\\.0\\.1:${port};\\n\\}`));
        assert.match(own["shop.server.conf"], /server_name shop\.example\.com \*\.shop\.example\.com;[^]*proxy_pass http:\/\/shop_backend;[^]*Host \$host;/);
        assert.deepEqual(s.calls(), ["nginx -t", "systemctl reload nginx"], shell);
    }
    for (const f of fs.readdirSync(s.dir).filter(f => f.endsWith(".conf"))) assert.equal(fs.statSync(path.join(s.dir, f)).mode & 0o777, 0o644);

    // The site is the administrator's once it is there (certbot, their own locations): only the port changes.
    fs.appendFileSync(path.join(s.dir, "shop.server.conf"), "# by certbot\n");
    const edited = s.files()["shop.server.conf"];
    assert.equal((await s.run("site", s.dir, "shop", "shop_backend", "3003", "other.example.com")).status, 0);
    assert.equal((await s.run("site", s.dir, "shop", "shop_backend", "3004", "-")).status, 0, "no domain is needed for a site that is there");
    assert.equal(s.files()["shop.server.conf"], edited);
    assert.match(s.files()["shop.upstream.conf"], /:3004;/);
}));

test("root's nginx helper puts everything back when nginx refuses the config, can't be reloaded, or it is stopped", () => inEveryShell(async shell => {
    const s = server(shell);
    for (const what of ["nginx", "systemctl"] as const) {
        s.fails(what, true);
        const fresh = await s.run("site", s.dir, "shop", "shop_backend", "3001", "shop.example.com");
        assert.equal(fresh.status, 1);
        assert.equal(fresh.stderr, `bmfk-nginx: ${what}: [emerg] no\n`);
        assert.deepEqual(s.files(), {}, `${shell}: a new site is taken away when ${what} fails`);

        s.fails(what, false);
        assert.equal((await s.run("site", s.dir, "shop", "shop_backend", "3001", "shop.example.com")).status, 0);
        fs.chmodSync(path.join(s.dir, "shop.upstream.conf"), 0o600);
        const before = s.files();
        s.fails(what, true);
        assert.equal((await s.run("site", s.dir, "shop", "shop_backend", "3002", "shop.example.com")).status, 1);
        assert.deepEqual(s.files(), before, `${shell}: the traffic stays where it was when ${what} fails`);
        assert.equal(fs.statSync(path.join(s.dir, "shop.upstream.conf")).mode & 0o777, 0o600);
        s.fails(what, false);
        for (const f of Object.keys(before)) fs.rmSync(path.join(s.dir, f));
    }

    // Stopped (a timeout of the deployer's, a shutdown) while nginx is still looking at the files.
    s.calls();
    fs.writeFileSync(path.join(s.root, "nginx-slow"), "");
    const child = spawn(shell, [s.script, "site", s.dir, "shop", "shop_backend", "3001", "shop.example.com"], { stdio: "ignore" });
    const ended = new Promise(r => child.once("exit", r));
    while (!fs.existsSync(path.join(s.root, "calls"))) await new Promise(r => setTimeout(r, 10));
    assert.deepEqual(Object.keys(s.files()), ["shop.server.conf", "shop.upstream.conf"]);
    child.kill("SIGTERM");
    assert.equal(await ended, 1, shell);
    assert.deepEqual(s.files(), {}, shell);
    assert.deepEqual(s.calls(), ["nginx -t"], "not reloaded");
}));

test("root's nginx helper takes names, ports and domains only, and works in its own folder only", async () => {
    const name = "a".repeat(129), site = ["site", null, "shop", "shop_backend", "3001", "shop.example.com"], own = ["deployer", null, "deployer", "9915", "deploy.example.com", "/api/", "100"];
    const change = (list: (string | null)[], i: number, bad: string[]) => bad.map(b => list.map((v, n) => n === i ? b : v));
    const names = ["", "../x", "x/y", "x;y", "-x", ".x", "x y", "x\ny", "x$y", "x`id`", "$(id)", "x\\y", "ш", name];
    const ports = ["", "0", "03001", "65536", "100000", "80;", "80 81", "-1", "3001\n", "x", "$((1))"];
    const domains = ["", " ", "a;b", "a.com;", "a{", "a}", "$host", "`id`", "$(id)", "a\\b", "a\\", "a\nb", "a\tb", "*", "a.*", "*a.com", "a*.com", "**.a.com", "..", "a..b", ".a", "a.", "-a.com", "a.com-", "a.com -", "\"a\"", "'", "~^a$", "a/b", "a#b", "a".repeat(1001)];
    const refused = [
        ...change(site, 2, names), ...change(site, 3, names), ...change(site, 4, ports), ...change(site, 5, domains),
        ...change(own, 2, names), ...change(own, 3, ports), ...change(own, 4, domains),
        ...change(own, 5, ["", "api/", "/api", "//", "/a//b/", "/../", "/a b/", "/a;/", "/$x/", "/a\n/", "/{/", "/~/"]),
        ...change(own, 6, ["", "0", "x", "1m", "1;", "1000000000"]),
        site.slice(0, 5), [...site, "x"], own.slice(0, 6), [...own, "x"], ["sites", ...site.slice(1)], ["", null], [],
        ["site", null, "shop", "shop_backend", "3001", "-"],   // a new site without a domain
    ];
    await inEveryShell(async shell => {
        const s = server(shell);
        for (let i = 0; i < refused.length; i += 4) {
            const some = refused.slice(i, i + 4);
            await Promise.all(some.map(async args => {
                const r = await s.run(...args.map(a => a ?? s.dir));
                assert.equal(r.status, 1, `${shell} ${JSON.stringify(args)}: ${r.stderr}`);
                assert.match(r.stderr, /^bmfk-nginx: /, `${shell} ${JSON.stringify(args)}`);
            }));
            assert.deepEqual(s.files(), {}, `${shell} ${JSON.stringify(some)}`);
        }
        const other = path.join(s.root, "other"), link = path.join(s.root, "link");
        fs.mkdirSync(other);
        for (const dir of [other, s.dir + "/", s.dir + "/.", path.join(s.dir, "sub"), "", "/etc/nginx"])
            assert.match((await s.run("site", dir, "shop", "shop_backend", "3001", "shop.example.com")).stderr, /only for/, dir);
        assert.deepEqual(fs.readdirSync(other), []);
        fs.renameSync(s.dir, link + "-target");
        fs.symlinkSync(link + "-target", s.dir);
        assert.match((await s.run("site", s.dir, "shop", "shop_backend", "3001", "shop.example.com")).stderr, /must be a folder of root/);
        assert.deepEqual(s.calls(), [], `${shell}: nginx was not asked`);

        const ok = server(shell);
        for (const domain of ["example.com", "*.example.com", "a-b.example.com www.example.com", "_x.example.com", "localhost", "192.0.2.1"])
            assert.equal((await ok.run("site", ok.dir, "shop", "shop_backend", "65535", domain)).status, 0, domain);
    });
});

test("root's nginx helper makes the deployer's own site once", () => inEveryShell(async shell => {
    const a = { port: 9915, baseEndPoint: "/api/", maxArchiveMb: 100 } as IDeployerInitAnswers;
    const s = server(shell), helper = [shell, s.script], site = { dir: s.dir, name: "bmfk-deployer", port: 9915, domain: "deploy.example.com", base: "/api/", maxMb: 100 };
    assert.equal(await NginxHelper.makeDeployerSite(helper, site), null);
    assert.deepEqual(s.files(), { "bmfk-deployer.server.conf": deployerSite(a, "deploy.example.com") });
    assert.deepEqual(s.calls(), ["nginx -t", "systemctl reload nginx"]);
    assert.match(String(await NginxHelper.makeDeployerSite(helper, { ...site, port: 1 })), /is there already/);
    assert.deepEqual(s.files(), { "bmfk-deployer.server.conf": deployerSite(a, "deploy.example.com") });

    s.fails("nginx", true);
    assert.match(String(await NginxHelper.makeDeployerSite(helper, { ...site, name: "second", base: "/" })), /\[emerg\]/);
    assert.deepEqual(Object.keys(s.files()), ["bmfk-deployer.server.conf"]);
}));

test("a deployer that can't write the nginx folder goes through root's helper", { skip: process.getuid?.() === 0 && "root can write everywhere" }, async () => {
    const s = server(), site = { dir: s.dir, project: "shop", upstream: "shop_backend", port: "3001", domain: "shop.example.com" };
    // What sudo is on a server: the folder is writable for the script only.
    const sudo = path.join(s.root, "sudo");
    fs.writeFileSync(sudo, `#!/bin/sh\nchmod 755 '${s.dir}'\n/bin/sh '${s.script}' "$@"; code=$?\nchmod 555 '${s.dir}'\nexit $code\n`, { mode: 0o755 });
    fs.chmodSync(s.dir, 0o555);
    const original = NginxHelper.rootHelper;
    try {
        NginxHelper.rootHelper = () => null;
        assert.equal(NginxHelper.writable(s.dir), false);
        assert.match(String((await NginxHelper.apply(site))?.message), /nginx-init/);

        NginxHelper.rootHelper = () => [sudo];
        assert.equal(await NginxHelper.apply(site), null);
        assert.match(s.files()["shop.upstream.conf"], /:3001;/);
        s.fails("nginx", true);
        const refused = await NginxHelper.apply({ ...site, port: "3002" });
        assert.equal(refused?.code, 48);
        assert.match(String(refused?.details), /\[emerg\]/);
        assert.match(s.files()["shop.upstream.conf"], /:3001;/);
        s.fails("nginx", false);

        // A domain nginx wouldn't take matters only when the site has to be made.
        assert.equal(await NginxHelper.apply({ ...site, port: "3003", domain: "a;b" }), null);
        assert.match(String((await NginxHelper.apply({ ...site, project: "ledger", domain: "a;b" }))?.details), /no domain/);
        // The same limits before the helper is asked at all.
        s.calls();
        for (const bad of [{ project: "../x" }, { upstream: "a;b" }, { port: "80;" }, { port: "0" }]) assert.equal((await NginxHelper.apply({ ...site, ...bad }))?.code, 52);
        assert.deepEqual(s.calls(), []);
    } finally {
        NginxHelper.rootHelper = original;
        fs.chmodSync(s.dir, 0o755);
    }
});

test("nginx-init: a folder that others can swap or that holds links is not taken over", () => {
    const me = process.getuid?.() ?? 0, root = temp("nginx-dir-"), dir = path.join(root, "nginx", "node-projects");
    assert.equal(nginxDirProblem(dir, me), null, "it may still have to be made");
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "shop.server.conf"), "server { }\n");
    assert.equal(nginxDirProblem(dir, me), null);
    if (me !== 0) assert.match(String(nginxDirProblem(dir)), /can be changed by others than root/);

    fs.symlinkSync("/etc/hosts", path.join(dir, "linked.conf"));
    assert.match(String(nginxDirProblem(dir, me)), /linked\.conf is not a plain file/);
    fs.rmSync(path.join(dir, "linked.conf"));

    fs.chmodSync(path.dirname(dir), 0o777);
    assert.match(String(nginxDirProblem(dir, me)), /can be changed by others than root/);
    fs.chmodSync(path.dirname(dir), 0o755);
    fs.symlinkSync(path.dirname(dir), path.join(root, "link"));
    assert.match(String(nginxDirProblem(path.join(root, "link", "node-projects"), me)), /link is not a folder/);
    assert.match(String(nginxDirProblem(path.join(root, "link"), me)), /link is not a folder/);
    for (const bad of ["", "nginx", "/", "/etc/nginx/", "/etc/../x", "/etc//nginx", "/etc/ngi nx", "/etc/nginx;", "/etc/'x", "/etc/x\n"]) assert.match(String(nginxDirProblem(bad, me)), /a full path/, bad);
});

test("before a folder becomes root's: the files others wrote are named, and whose deployer can't change them any more", { skip: process.getuid?.() === 0 && "root's own files" }, () => {
    const me = os.userInfo().username, dir = temp("nginx-takeover-"), shop = path.join(dir, "shop.server.conf");
    assert.deepEqual(nginxTakeover(path.join(dir, "none"), me), []);
    assert.deepEqual(nginxTakeover(dir, me), []);
    fs.writeFileSync(shop, "server { }\n");
    const own = nginxTakeover(dir, me);
    assert.equal(own.length, 2);
    assert.match(own[0], /look through them first/);
    assert.equal(own[1].trim(), shop);
    // Files of another user than the deployer being set up: an older deployer beside it.
    const others = nginxTakeover(dir, "bmfk-new");
    assert.deepEqual(others.slice(0, 2), own);
    assert.match(others[2], new RegExp(`^A deployer that runs as ${me} can't change them afterwards`));
    assert.equal(others.length, 3);
});

test("nginx-init: an include is added only when nginx doesn't read the folder yet", () => {
    const root = temp("nginx-include-"), nginx = path.join(root, "nginx"), confD = path.join(root, "conf.d"), dir = "/etc/nginx/node-projects";
    const config = (text: string) => fs.writeFileSync(nginx, `#!/bin/sh\n[ "$1" = -T ] || exit 1\ncat <<'END'\n${text}\nEND\n`, { mode: 0o755 });
    const warnings: string[] = [], include = () => nginxInclude(nginx, dir, w => { warnings.push(w); }, confD);
    for (const text of ["http {\n    include /etc/nginx/node-projects/*.conf;\n}", "http { include \"/etc/nginx/node-projects/*.conf\"; }", "include\t/etc/nginx/node-projects/*;"]) {
        config(text);
        assert.equal(include(), null, text);
    }
    assert.deepEqual(warnings, []);
    config("http {\n    # include /etc/nginx/node-projects/*.conf;\n    include /etc/nginx/node-projects-old/*.conf;\n}");
    assert.equal(include(), null);
    assert.match(warnings.join(), /include \/etc\/nginx\/node-projects\/\*\.conf;/, "no conf.d: said what to add by hand");
    fs.mkdirSync(confD);
    assert.equal(include(), path.join(confD, "bmfk-node-projects.conf"));
});

test("what root does is checked before it takes its place, and undone when nginx refuses it", () => {
    const root = temp("prep-steps-"), file = path.join(root, "conf.d", "x.conf"), said: string[] = [];
    const run = (...steps: TPrepStep[]) => runSteps(steps, l => { said.push(l); });
    const write = (content: string, more = {}): TPrepStep => ({ file, content, mode: 0o640, ...more });

    assert.equal(run(write("one"), { cmd: ["true"], undo: file }), null);
    assert.equal(fs.readFileSync(file, "utf-8"), "one");
    assert.equal(fs.statSync(file).mode & 0o777, 0o640);
    assert.deepEqual(said, [`write ${file} (640)`, "$ true"]);
    // It was there before this run, so it stays.
    assert.match(String(run(write("one"), { cmd: ["false"], undo: file })), /^failed: false$/);
    assert.equal(fs.existsSync(file), true);
    fs.rmSync(file);
    assert.match(String(run(write("one"), { cmd: ["false"], undo: file }, write("two"))), /removed again/);
    assert.equal(fs.existsSync(file), false);

    // The check gets the new file, and only what it accepts replaces the old one.
    assert.equal(run(write("good", { check: ["grep", "-q", "good"] })), null);
    assert.match(String(run(write("bad", { check: ["grep", "-q", "good"] }))), /grep -q good didn't accept it — not written/);
    assert.equal(fs.readFileSync(file, "utf-8"), "good");
    assert.deepEqual(fs.readdirSync(path.dirname(file)), ["x.conf"]);

    fs.renameSync(file, path.join(root, "real"));
    fs.symlinkSync(path.join(root, "real"), file);
    assert.match(String(run(write("through a link"))), /a symlink on the way/);
    assert.equal(fs.readFileSync(path.join(root, "real"), "utf-8"), "good");
    fs.rmSync(file);
    fs.symlinkSync(path.join(root, "nowhere"), file);
    assert.match(String(run(write("through a broken link"))), /a symlink on the way/);
});

test("the sudo rule allows the helper and a reload, and visudo accepts it", t => {
    const rule = nginxSudoers({ user: "bmfk", dir: "/etc/nginx/node-projects", nginx: "/usr/sbin/nginx", systemctl: "/usr/bin/systemctl" });
    assert.deepEqual(rule.split("\n").filter(l => l && !l.startsWith("#")), ["bmfk ALL=(root) NOPASSWD: /usr/local/sbin/bmfk-nginx-bmfk, /usr/bin/systemctl reload nginx"]);
    const file = path.join(temp("sudoers-"), "rule");
    fs.writeFileSync(file, rule, { mode: 0o440 });
    const r = spawnSync("/usr/sbin/visudo", ["-cf", file], { encoding: "utf-8" });
    if (r.error) return t.skip("no visudo here");
    assert.equal(r.status, 0, r.stdout + r.stderr);
});
