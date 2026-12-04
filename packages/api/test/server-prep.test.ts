import { test } from "node:test";
import assert from "node:assert/strict";
import { mergeLines, prepSteps, prepared, showStep, sshKeyProblem, sudoersLine, userNameProblem, IServerPrep } from "../src/apiServer/deployment/ServerPrep";
import { deployerSite, IDeployerInitAnswers } from "../src/apiServer/deployment/DeployerInit";

const KEY = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIGx5bWZrZXhhbXBsZWtleWZvcnRlc3RzMTIzNDU2Nzg5 igor@mac";

const prep: IServerPrep = {
    user: "bmfk", home: "/home/bmfk", exists: false, folder: "/home/bmfk/deployer", deployRoots: ["/var/node"], sshKeys: [KEY],
    nginx: { dir: "/etc/nginx/node-projects", include: "/etc/nginx/conf.d/bmfk-node-projects.conf", sudo: "/usr/bin/sudo", systemctl: "/usr/bin/systemctl" },
    publicUrl: "https://deploy.example.com",
};

test("deployer-init with sudo: user without password or sudo, linger, roots, SSH keys, nginx folder and a reload-only rule", () => {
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
    const rule = file("/etc/sudoers.d/bmfk-bmfk-nginx");
    assert.equal(rule.content, "bmfk ALL=(root) NOPASSWD: /usr/bin/systemctl reload nginx\n");
    assert.equal(rule.mode, 0o440);
    assert.deepEqual(shown.slice(-2), ["$ visudo -cf /etc/sudoers.d/bmfk-bmfk-nginx", "$ nginx -t"]);

    // Again on the same server: no new user, no duplicate lines.
    const again = prepSteps({ ...prep, exists: true, nginx: null }, { authorizedKeys: KEY + "\n", npmrc: "prefix=/home/bmfk/.npm-global\n", profile: "" });
    assert.ok(!again.map(showStep).some(s => s.includes("useradd") || s.includes("sudoers")));
    assert.equal((again.find(s => "file" in s && s.file.endsWith("authorized_keys")) as any).content, KEY + "\n");

    assert.deepEqual(prepared(prep), { deploy_roots: ["/var/node"], nginx_dirs: ["/etc/nginx/node-projects"],
        switch_commands: ["/usr/bin/sudo -n /usr/bin/systemctl reload nginx"], publicUrl: "https://deploy.example.com" });
    assert.equal(sudoersLine("bmfk", "/bin/systemctl"), "bmfk ALL=(root) NOPASSWD: /bin/systemctl reload nginx\n");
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
