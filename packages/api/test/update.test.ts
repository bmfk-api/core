import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "fs";
import os from "os";
import path from "path";
import { asUserCommand, globalDeployers } from "../src/apiServer/deployment/Update";

test("bmfk --as: the user's own bmfk, a clean environment and its systemd user manager", () => {
    const cmd = asUserCommand("bmfk", 999, "/home/bmfk", ["ps", "log", "bmfk-deployer", "-f"]);
    assert.deepEqual(cmd.slice(0, 5), ["sudo", "-u", "bmfk", "env", "-i"]);
    assert.ok(cmd.includes("HOME=/home/bmfk"));
    assert.ok(cmd.includes("PATH=/home/bmfk/.npm-global/bin:/usr/local/bin:/usr/bin:/bin"));
    assert.ok(cmd.includes("XDG_RUNTIME_DIR=/run/user/999"));
    assert.ok(cmd.includes("DBUS_SESSION_BUS_ADDRESS=unix:path=/run/user/999/bus"));
    assert.deepEqual(cmd.slice(cmd.indexOf("bash")), ["bash", "-c", 'cd ~ && exec bmfk "$@"', "bmfk", "ps", "log", "bmfk-deployer", "-f"]);
});

test("bmfk update: the deployers that run from the global install, from their deployer.json", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "update-"));
    fs.mkdirSync(path.join(root, "bmfk-deployer"));
    fs.writeFileSync(path.join(root, "bmfk-deployer", "deployer.json"), JSON.stringify({ name: "bmfk-deployer", port: 9915, baseEndPoint: "/api/", maxArchiveMb: 100, projects_path: "/p", setup_path: "/s" }));
    fs.mkdirSync(path.join(root, "shop"));
    fs.writeFileSync(path.join(root, "shop", "deployer.json"), "not json");
    assert.deepEqual(globalDeployers(root).map(c => c.name), ["bmfk-deployer"]);
    assert.deepEqual(globalDeployers(path.join(root, "missing")), []);
});
