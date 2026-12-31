import { test } from "node:test";
import assert from "node:assert/strict";
import { mergeLines, prepSteps, prepared, showStep, sshKeyProblem, userNameProblem, IServerPrep } from "../src/apiServer/deployment/ServerPrep";
import { deployerSite, IDeployerInitAnswers } from "../src/apiServer/deployment/DeployerInit";
import { JOURNALD_DEFAULTS, JOURNALD_DROPIN, journaldDropIn, journaldSettings, sizeProblem, spanProblem } from "../src/apiServer/deployment/JournalConf";

const KEY = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIGx5bWZrZXhhbXBsZWtleWZvcnRlc3RzMTIzNDU2Nzg5 igor@mac";

const prep: IServerPrep = {
    user: "bmfk", home: "/home/bmfk", exists: false, deployRoots: ["/var/node"], sshKeys: [KEY],
    nginx: { dir: "/etc/nginx/node-projects", include: "/etc/nginx/conf.d/bmfk-node-projects.conf", sudo: "/usr/bin/sudo", systemctl: "/usr/bin/systemctl", nginx: "/usr/sbin/nginx" },
    journald: null,
    publicUrl: "https://deploy.example.com",
};

test("deployer-init with sudo: user without password or sudo, linger, roots, SSH keys, an nginx folder of root's and its helper", () => {
    const steps = prepSteps(prep, { authorizedKeys: "", npmrc: "", profile: "# profile\n" });
    const shown = steps.map(showStep);
    assert.equal(shown[0], "$ useradd --create-home --shell /bin/bash --user-group bmfk");
    assert.equal(shown[1], "$ usermod -p '*' bmfk");
    assert.ok(shown.includes("$ loginctl enable-linger bmfk"));
    assert.ok(shown.includes("$ install -d -m 755 -o bmfk -g bmfk /var/node"));
    assert.ok(shown.includes("$ install -d -m 700 -o bmfk -g bmfk /home/bmfk/.ssh"));
    const file = (f: string) => steps.find(s => "file" in s && s.file === f) as { content: string, mode: number };
    assert.deepEqual(file("/home/bmfk/.ssh/authorized_keys"), { file: "/home/bmfk/.ssh/authorized_keys", content: KEY + "\n", mode: 0o600 });
    assert.equal(file("/home/bmfk/.npmrc").content, "prefix=/home/bmfk/.npm-global\n");
    assert.equal(file("/home/bmfk/.profile").content, '# profile\nexport PATH="$HOME/.npm-global/bin:$PATH"\n');
    assert.equal(file("/etc/nginx/conf.d/bmfk-node-projects.conf").content.split("\n")[1], "include /etc/nginx/node-projects/*.conf;");
    assert.deepEqual(shown.slice(-7), [
        "$ install -d -m 755 -o root -g root /etc/nginx/node-projects",
        "$ chown -Rh root:root /etc/nginx/node-projects",
        "$ chmod -R go-w /etc/nginx/node-projects",
        "write /etc/nginx/conf.d/bmfk-node-projects.conf (644)",
        "$ /usr/sbin/nginx -t",
        "write /usr/local/sbin/bmfk-nginx-bmfk (755)",
        "write /etc/sudoers.d/bmfk-bmfk-nginx (440, once visudo -cf accepts it)",
    ]);
    assert.ok(!shown.some(s => /bmfk:bmfk.*nginx|-o bmfk.*nginx/.test(s)), "nothing of nginx is the deployer's");
    const rule = file("/etc/sudoers.d/bmfk-bmfk-nginx");
    assert.equal(rule.content.split("\n")[1], "bmfk ALL=(root) NOPASSWD: /usr/local/sbin/bmfk-nginx-bmfk, /usr/bin/systemctl reload nginx");
    assert.equal(rule.mode, 0o440);

    // Again on the same server: no new user, no duplicate lines.
    const again = prepSteps({ ...prep, exists: true, nginx: null }, { authorizedKeys: KEY + "\n", npmrc: "prefix=/home/bmfk/.npm-global\n", profile: "" });
    assert.ok(!again.map(showStep).some(s => s.includes("useradd") || s.includes("sudoers")));
    assert.equal((again.find(s => "file" in s && s.file.endsWith("authorized_keys")) as any).content, KEY + "\n");

    assert.deepEqual(prepared(prep), { deploy_roots: ["/var/node"], nginx_dirs: ["/etc/nginx/node-projects"],
        switch_commands: ["/usr/bin/sudo -n /usr/bin/systemctl reload nginx"], publicUrl: "https://deploy.example.com" });
});

test("deployer-init with sudo: the journal kept on disk, rotated by size and day, bounded in total and age", () => {
    const steps = prepSteps({ ...prep, journald: JOURNALD_DEFAULTS }, { authorizedKeys: "", npmrc: "", profile: "" });
    const shown = steps.map(showStep);
    assert.deepEqual(shown.slice(-2), ["write /etc/systemd/journald.conf.d/50-bmfk.conf (644)", "$ systemctl restart systemd-journald"]);
    const conf = (steps.find(s => "file" in s && s.file === JOURNALD_DROPIN) as { content: string }).content;
    const lines = conf.split("\n").filter(l => l && !l.startsWith("#"));
    assert.deepEqual(lines, ["[Journal]", "Storage=persistent", "SystemMaxFileSize=100M", "MaxFileSec=1day", "SystemMaxUse=2G", "MaxRetentionSec=90day"]);
    assert.ok(!journaldDropIn({ ...JOURNALD_DEFAULTS, retention: "" }).includes("\nMaxRetentionSec="));

    // What `bmfk ps startup` reads back: journald.conf, then the drop-ins in name order (/etc over /usr/lib).
    const files: Record<string, string> = {
        "/etc/systemd/journald.conf": "[Journal]\nStorage=volatile\n#SystemMaxUse=\n",
        "/usr/lib/systemd/journald.conf.d/10-vendor.conf": "[Journal]\nSystemMaxUse=8G\n",
        "/usr/lib/systemd/journald.conf.d/50-bmfk.conf": "[Journal]\nSystemMaxUse=1G\n",
        [JOURNALD_DROPIN]: conf,
    };
    const dirs: Record<string, string[]> = { "/usr/lib/systemd/journald.conf.d": ["10-vendor.conf", "50-bmfk.conf"], "/etc/systemd/journald.conf.d": ["50-bmfk.conf", "x.txt"] };
    const s = journaldSettings(f => files[f] ?? null, d => dirs[d] ?? []);
    assert.equal(s.Storage, "persistent");
    assert.equal(s.SystemMaxUse, "2G");
    assert.equal(s.MaxRetentionSec, "90day");

    assert.equal(sizeProblem("100M"), null);
    assert.ok(sizeProblem("100"));
    assert.ok(sizeProblem("1G\nStorage=none"));
    assert.equal(spanProblem(""), null);
    assert.equal(spanProblem("90day"), null);
    assert.ok(spanProblem("90 days; rm"));
});

test("deployer-init with sudo: what it accepts", () => {
    assert.equal(sshKeyProblem(KEY), null);
    assert.ok(sshKeyProblem("-----BEGIN OPENSSH PRIVATE KEY-----"));
    assert.ok(sshKeyProblem("ssh-ed25519 AAAA\ncommand=\"sh\" ssh-rsa AAAA"));
    assert.equal(userNameProblem("bmfk"), null);
    assert.ok(userNameProblem("root"));
    assert.ok(userNameProblem("Bmfk"));
    assert.ok(userNameProblem("a;b"));
    assert.equal(mergeLines("a", ["a", "b"]), "a\nb\n");
    assert.equal(mergeLines("a\n", ["a"]), "a\n");
});

test("deployer-init: the deployer's own nginx site proxies deploys, review and hub, nothing else", () => {
    const a = { port: 9915, baseEndPoint: "/api/", maxArchiveMb: 100 } as IDeployerInitAnswers;
    const site = deployerSite(a, "deploy.example.com");
    assert.match(site, /server_name deploy\.example\.com;/);
    assert.match(site, /location \/api\/pckg\/ \{/);
    assert.match(site, /location \/api\/hub\/ \{/);
    assert.match(site, /location \/ \{ return 404; \}/);
});
