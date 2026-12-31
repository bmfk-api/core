import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "fs";
import os from "os";
import path from "path";
import { MonitorService, REQ_STAT } from "../src/apiServer/MonitorService";
import { BaseEndpoint } from "../src/apiServer/BaseEndpoint";
import { AppData } from "../src/apiServer/helper/AppDataPath";
import { DeployerService } from "../src/apiServer/deployment/DeployerService";
import { exitWhenDone, startApi, waitFor } from "./helpers";

exitWhenDone();

const countEp = (m: MonitorService, ep: string) => {
    let n = 0;
    for (const day of m.slots.values()) for (const s of day.values()) n += s.successEp[ep] ?? 0;
    return n;
};

test("metrics survive a restart", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "metrics-"));
    const first = new MonitorService(dir);
    await first.init();
    await waitFor(() => (first as any)._live === true);
    first.onStatRegistrate({ endpoint: "pay" } as any);
    first.onStatRegistrate({ endpoint: "pay" } as any);
    await first.finishService();                       // what SIGINT/SIGTERM does
    assert.ok(fs.readdirSync(dir).some(f => f.endsWith(".jsonl")));

    const second = new MonitorService(dir);
    await second.init();
    assert.equal(countEp(second, "pay"), 2);
});

test("a process that is not live does not write", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "metrics-"));
    const m = new MonitorService(dir);
    await m.init();
    await waitFor(() => (m as any)._live === true);
    (m as any)._live = false;                          // standby slot
    m.onStatRegistrate({ endpoint: "x" } as any);
    await m.finishService();
    assert.equal(fs.readdirSync(dir).filter(f => f.endsWith(".jsonl")).length, 0);
});

test("default folder: <root>/<project>/<sub>, one per project", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "bmfk-"));
    const saved = process.env.BMFK_DATA_DIR;
    process.env.BMFK_DATA_DIR = root;
    try {
        assert.equal(AppData.projectDir("api.gateway.example.org"), path.join(root, "api.gateway.example.org"));
        assert.equal(AppData.projectDir("@scope/my api"), path.join(root, "my_api"));
        const dir = AppData.dir("metrics")!;
        assert.equal(dir, path.join(root, AppData.project(), "metrics"));   // package.json name of whatever runs the test
        assert.equal((fs.statSync(path.dirname(dir)).mode & 0o777), 0o700);
    } finally {
        process.env.BMFK_DATA_DIR = saved;
    }
});

test("the deployer writes its project name into the deployed package.json and lock", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "stamp-"));
    fs.writeFileSync(path.join(dir, "package.json"), '{\n\t"name": "gateway",\n\t"version": "1.0.0"\n}\n');
    fs.writeFileSync(path.join(dir, "package-lock.json"), JSON.stringify({ name: "gateway", lockfileVersion: 3, packages: { "": { name: "gateway" } } }, null, 2));
    DeployerService._stampProjectName(dir, "api.example.com");
    const pkg = fs.readFileSync(path.join(dir, "package.json"), "utf-8");
    assert.equal(JSON.parse(pkg).name, "api.example.com");
    assert.ok(pkg.startsWith('{\n\t"name"'));                        // indentation kept
    const lock = JSON.parse(fs.readFileSync(path.join(dir, "package-lock.json"), "utf-8"));
    assert.equal(lock.name, "api.example.com");
    assert.equal(lock.packages[""].name, "api.example.com");

    DeployerService._stampProjectName(dir, "Not Valid");               // left alone, no throw
    assert.equal(JSON.parse(fs.readFileSync(path.join(dir, "package.json"), "utf-8")).name, "api.example.com");
});

test("requests to paths that don't exist have one counter, whatever they ask for", async () => {
    class Shop extends BaseEndpoint {
        constructor() {
            super("shop");
            this.registerEndpoints([{ endpoint: "ok", handler: async () => ({ data: 1 }), ignoreInterceptor: true }]);
        }
    }
    const api = await startApi(18861, [], { endpoints: [new Shop()] });
    await fetch(`${api.url}/shop/ok`);
    for (let i = 0; i < 20; i++) {
        const r = await fetch(`${api.url}/none/${i}`);
        assert.equal(r.status, 404);
        assert.equal((await r.json() as any).endpoint, `/api/none/${i}`);      // the answer still names the path
    }
    const slots = (await REQ_STAT.request({ range: "hour" })).map(s => s.slot);
    const fail: Record<string, number> = {}, success: Record<string, number> = {};
    for (const s of slots) {
        for (const [k, n] of Object.entries(s.failEp)) fail[k] = (fail[k] ?? 0) + n;
        for (const [k, n] of Object.entries(s.successEp)) success[k] = (success[k] ?? 0) + n;
    }
    assert.deepEqual(fail, { [MonitorService.UNKNOWN_PATH]: 20 });
    assert.equal(success["/api/shop/ok"], 1);
});

test("a counter's name is only a name; there are at most 1000 of them a minute", () => {
    const m = new MonitorService(false);
    m.onStatRegistrate({ endpoint: "constructor" } as any);
    m.onStatRegistrate({ endpoint: "constructor" } as any);
    for (let i = 0; i < 1500; i++) m.onStatRegistrate({ endpoint: `e${i}` } as any);
    const slots = [...m.slots.values()].flatMap(d => [...d.values()]);
    assert.equal(countEp(m, "constructor"), 2);
    for (const s of slots) assert.ok(Object.keys(s.successEp).length <= 1001);
    assert.equal(slots.reduce((n, s) => n + Object.values(s.successEp).reduce((a, b) => a + b, 0), 0), 1502, "nothing is lost: the rest counts as __other__");
});

test("a metrics file of any size is read: oversized lines are skipped, names are limited", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "metrics-"));
    const m = new MonitorService(dir);
    const week = (m as any).weekKey(new Date());
    const d = new Date(), two = (n: number) => String(n).padStart(2, "0");
    const day = Number(`${d.getFullYear()}${two(d.getMonth() + 1)}${two(d.getDate())}`);
    const minute = (n: number, failEp: Record<string, number>) => JSON.stringify({ yyyymmddhhii: day * 10000 + n, cpu: 1, successEp: { pay: 1 }, failEp });
    const paths = (n: number, from = 0, pad = 10) => Object.fromEntries(Array.from({ length: n }, (_, i) => [`/x${from + i}/${"a".repeat(pad)}`, 1]));
    fs.writeFileSync(path.join(dir, `metrics_${week}.jsonl`), [
        minute(1, paths(4000)), "", "{broken", minute(2, paths(4000, 4000)),
        minute(3, paths(3000, 0, 1000)),                      // 3 MB: skipped
        minute(4, { "/é": 1 }),
    ].join("\n") + "\n" + minute(5, {}).slice(0, 30));        // cut by a crash
    const slots = await (m as any).readJsonl(path.join(dir, `metrics_${week}.jsonl`));
    assert.deepEqual(slots.map((s: any) => s.yyyymmddhhii % 10000), [1, 2, 4]);
    assert.equal(Object.keys(slots[0].failEp).length, 4000);
    assert.equal(slots[1].failEp["__other__"], 3000 + 1);     // 5000 names in all, "pay" is one of them
    assert.equal(slots[2].failEp["__other__"], 1);
});
