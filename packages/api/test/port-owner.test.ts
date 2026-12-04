import { test } from "node:test";
import assert from "node:assert/strict";
import { IPortOwner, describeOwner, pidFromSs, stopCommands, unitFromCgroup } from "../src/apiServer/deployment/PortOwner";

test("port owner: how the process on the port is run, from its cgroup", () => {
    assert.deepEqual(unitFromCgroup("0::/user.slice/user-1001.slice/user@1001.service/app.slice/bmfk-deployer.service\n"),
        { kind: "user-unit", unit: "bmfk-deployer.service" });
    assert.deepEqual(unitFromCgroup("0::/system.slice/pm2-pm2.service\n"), { kind: "pm2", unit: "pm2-pm2.service" });
    assert.deepEqual(unitFromCgroup("0::/system.slice/deployer.service\n"), { kind: "system-unit", unit: "deployer.service" });
    assert.deepEqual(unitFromCgroup("0::/user.slice/user-1001.slice/session-4.scope\n"), { kind: "process", unit: null });
    assert.equal(pidFromSs('LISTEN 0 511 127.0.0.1:9915 0.0.0.0:* users:(("node-MainThread",pid=975987,fd=22))'), 975987);
    assert.equal(pidFromSs("LISTEN 0 511 127.0.0.1:9915 0.0.0.0:*"), null);
});

test("port owner: the commands that stop it for good, by its owner or by root", () => {
    const o: IPortOwner = { pid: 975987, uid: 1001, user: "pm2", home: "/home/pm2", cmd: "node bin/Main.js", cwd: "/var/node/deployer",
        kind: "user-unit", unit: "bmfk-deployer.service", pm2Id: null };
    assert.deepEqual(stopCommands(o, false), [
        ["systemctl", "--user", "disable", "--now", "bmfk-deployer.service"],
        ["rm", "-f", "/home/pm2/.config/systemd/user/bmfk-deployer.service"],
        ["systemctl", "--user", "daemon-reload"], ["systemctl", "--user", "reset-failed"],
    ]);
    assert.deepEqual(stopCommands(o, true)[0], ["systemctl", "--user", "-M", "pm2@", "disable", "--now", "bmfk-deployer.service"]);
    assert.deepEqual(stopCommands({ ...o, kind: "pm2", unit: "pm2-pm2.service", pm2Id: "3" }, true),
        [["runuser", "-u", "pm2", "--", "pm2", "delete", "3"], ["runuser", "-u", "pm2", "--", "pm2", "save"]]);
    assert.deepEqual(stopCommands({ ...o, kind: "system-unit", unit: "deployer.service" }, true), [["systemctl", "disable", "--now", "deployer.service"]]);
    assert.deepEqual(stopCommands({ ...o, kind: "process", unit: null }, true), [["kill", "975987"]]);
    assert.match(describeOwner(o), /pid 975987, systemd user unit bmfk-deployer\.service of pm2: node bin\/Main\.js \(in \/var\/node\/deployer\)/);
});
