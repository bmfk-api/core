import "./helpers";
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "fs";
import os from "os";
import path from "path";
import { AppData, homeRoot } from "../src/apiServer/helper/AppDataPath";
import { planMove, moveOne } from "../src/apiServer/deployment/DataMove";

const tmp = (p: string) => fs.mkdtempSync(path.join(os.tmpdir(), p));

test("data root: BMFK_DATA_DIR, otherwise ~/.bmfk; /var/bmfk is never looked at", t => {
    const { BMFK_DATA_DIR, HOME } = process.env, home = tmp("home-");
    try {
        assert.equal(AppData.root(), path.resolve(BMFK_DATA_DIR!));
        delete process.env.BMFK_DATA_DIR;
        process.env.HOME = home;
        const looked: string[] = [];
        for (const f of ["readdirSync", "accessSync", "existsSync", "statSync"] as const) {
            const real = fs[f] as any;
            t.mock.method(fs, f, (p: any, ...rest: any[]) => { looked.push(String(p)); return real.call(fs, p, ...rest); });
        }
        assert.equal(AppData.root(), path.join(home, ".bmfk"));
        assert.equal(AppData.projectDir("shop"), path.join(home, ".bmfk", "shop"));
        assert.deepEqual(looked.filter(p => p.startsWith("/var/bmfk")), []);
        process.env.HOME = "/";   // a container user without a home
        assert.equal(homeRoot(), "/.bmfk");
    } finally { Object.assign(process.env, { BMFK_DATA_DIR, HOME }); }
});

test("data move: code deployed to /var/bmfk is not data and stays", () => {
    const legacy = tmp("legacy-"), to = path.join(tmp("home-"), ".bmfk");
    for (const [name, inside] of [["service", "package.json"], ["bundle", "node_modules"], ["slots", "blue"], ["site", "index.html"]]) {
        fs.mkdirSync(path.join(legacy, name));
        fs.mkdirSync(path.join(legacy, name, "metrics"));   // an app that took its deploy folder for its data folder
        if (/\./.test(inside)) fs.writeFileSync(path.join(legacy, name, inside), "{}"); else fs.mkdirSync(path.join(legacy, name, inside));
    }
    assert.deepEqual(planMove(legacy, to).items.map(i => [i.action, i.why]), Array(4).fill(["skip", "deployed code, not data"]));
    // Data of 1.0/1.1 beside it still moves.
    fs.mkdirSync(path.join(legacy, "ledger", "metrics"), { recursive: true });
    assert.deepEqual(planMove(legacy, to).items.filter(i => i.action === "move").map(i => i.name), ["ledger"]);
});

test("data move: each project folder moves and leaves a link; existing data and links are left alone", () => {
    const from = tmp("legacy-"), to = path.join(tmp("home-"), ".bmfk");
    fs.mkdirSync(path.join(from, "shop", "metrics"), { recursive: true });
    fs.writeFileSync(path.join(from, "shop", "secrets-blue.json"), '{"a":1}');
    fs.writeFileSync(path.join(from, "shop", "metrics", "w1.json"), "[]");
    fs.mkdirSync(path.join(from, "ledger"));
    fs.mkdirSync(path.join(to, "ledger"), { recursive: true });
    fs.writeFileSync(path.join(to, "ledger", "access.json"), "{}");
    fs.symlinkSync(tmp("x-"), path.join(from, "old"), "dir");

    const plan = planMove(from, to);
    const by = Object.fromEntries(plan.items.map(i => [i.name, i]));
    assert.equal(by.shop.action, "move");
    assert.equal(by.ledger.action, "skip");
    assert.match(by.ledger.why!, /already has files/);
    assert.equal(by.old.action, "skip");

    moveOne(by.shop);
    assert.equal(fs.readFileSync(path.join(to, "shop", "secrets-blue.json"), "utf-8"), '{"a":1}');
    assert.ok(fs.lstatSync(path.join(from, "shop")).isSymbolicLink());
    // The old absolute path still reads the moved file.
    assert.equal(fs.readFileSync(path.join(from, "shop", "secrets-blue.json"), "utf-8"), '{"a":1}');
    assert.equal(fs.statSync(path.join(to, "shop")).mode & 0o777, 0o700);
    assert.equal(planMove(from, to).items.find(i => i.name === "shop")!.action, "skip");
});
