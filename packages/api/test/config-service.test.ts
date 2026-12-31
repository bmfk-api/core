import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "fs";
import os from "os";
import path from "path";
import "./helpers";
import { ConfigService } from "../src/apiServer/deployment/ConfigService";
import { DeployLog } from "../src/apiServer/deployment/DeployLog";
import { LOG_LEVEL, S_LOG } from "../src/apiServer/LogService";
import { IpAllowList } from "../src/apiServer/helper/IpAllowList";

// The projects folder of a deployer: what is wrong with one file must not touch the other projects.

function folder(dir = fs.mkdtempSync(path.join(os.tmpdir(), "projects-"))) {
    const errors: string[] = [];
    S_LOG.subscribe((l: any) => { if (l.level === LOG_LEVEL.ERROR) errors.push(String(l.data[0])); });
    const cs = new ConfigService(dir) as any;
    return {
        dir, errors,
        write: (file: string, content: unknown) => fs.writeFileSync(path.join(dir, file), typeof content === "string" ? content : JSON.stringify(content)),
        remove: (file: string) => fs.rmSync(path.join(dir, file)),
        /** The projects after a scan: name → description. */
        scan: (): Record<string, string> => { cs.getConfig(); return Object.fromEntries([...cs.configurations].map(([n, c]: [string, any]) => [n, c.description])); },
    };
}
const project = (name: string, description = "1", more: Record<string, unknown> = {}) =>
    ({ name, description, token: "scrypt$1", destination: "/var/node/" + name, deployers: ["ci"], runner: "none", ...more });

test("project configs: a file that can't be read keeps its project as it was and holds up nobody else", () => {
    const f = folder();
    f.write("shop.json", project("shop"));
    f.write("ledger.json", project("ledger"));
    assert.deepEqual(f.scan(), { ledger: "1", shop: "1" });

    f.write("shop.json", '{"name":"shop","password": hunter2');
    f.write("ledger.json", project("ledger", "2"));
    f.write("blog.json", project("blog"));
    f.write("new.json", "{");
    assert.deepEqual(f.scan(), { blog: "1", ledger: "2", shop: "1" }, "the others are up to date");
    f.scan();                                                   // the rescan of every minute
    assert.equal(f.errors.length, 2, f.errors.join("\n"));      // each said once
    assert.ok(f.errors.some(e => /new\.json can't be read .* ignored/.test(e)));
    assert.ok(f.errors.some(e => /shop\.json can't be read .*"shop" goes on with the config it had/.test(e)));

    f.write("shop.json", project("shop", "3"));
    assert.equal(f.scan().shop, "3");
    f.write("shop.json", "");
    assert.equal(f.scan().shop, "3");
    assert.equal(f.errors.length, 3, "broken again, said again");
    f.remove("shop.json");
    assert.deepEqual(Object.keys(f.scan()), ["blog", "ledger"], "a removed file is a removed project");
});

test("project configs: a file that is broken when the deployer starts is not a removed project in the journal", () => {
    const log = DeployLog.current = new DeployLog(fs.mkdtempSync(path.join(os.tmpdir(), "journal-")));
    const events = () => log.list().events.map(e => `${e.project}: ${e.detail}`);
    try {
        const f = folder();
        for (const name of ["shop", "ledger", "blog"]) f.write(name + ".json", project(name));
        f.scan();                                                                   // what the journal compares with
        f.write("shop.json", '{"name":');
        f.write("ledger.json", project("ledger", "1", { deployers: "ci" }));        // read, but can't be used
        f.remove("blog.json");

        const restarted = folder(f.dir);
        assert.deepEqual(restarted.scan(), {});
        assert.deepEqual(events(), ["blog: project removed"]);
        f.write("shop.json", project("shop", "2"));
        f.write("ledger.json", project("ledger"));
        assert.deepEqual(restarted.scan(), { ledger: "1", shop: "2" });
        assert.deepEqual(events(), ["shop: changed: description", "blog: project removed"], "compared with what it was before");
    } finally { DeployLog.current = null; }
});

test("project configs: backups of an editor and the deployer's own files are not configs", () => {
    const f = folder();
    f.write("shop.json", project("shop", "the config"));
    for (const other of ["shop.json.bak", "shop.json~", ".#shop.json", ".shop.json.swp", "shop.json.tmp"]) f.write(other, project("shop", "an old copy"));
    f.write("shop_state_.json", '{"active":');
    assert.deepEqual(f.scan(), { shop: "the config" });
    assert.deepEqual(f.errors, []);
});

test("project configs: of two files with one name the project's own is used, or none", () => {
    const f = folder();
    f.write("shop.json", project("shop", "the config"));
    f.write("shop-copy.json", project("shop", "a copy", { destination: "/var/node/other" }));
    f.write("a.json", project("ledger", "a"));
    assert.deepEqual(f.scan(), { shop: "the config", ledger: "a" });
    f.write("b.json", project("ledger", "b"));
    assert.deepEqual(f.scan(), { shop: "the config" });
    assert.equal(f.errors.length, 2, f.errors.join("\n"));
    assert.ok(f.errors.some(e => e.includes('shop-copy.json and shop.json have the same name "shop" — only shop.json is used')));
    assert.ok(f.errors.some(e => e.includes('a.json and b.json have the same name "ledger" — none of them is used')));
    f.write("b.json", project("blog", "b"));
    assert.deepEqual(f.scan(), { shop: "the config", ledger: "a", blog: "b" });
});

test("project configs: a text where a list goes is refused at once, not met while another project is served", () => {
    const f = folder();
    f.write("shop.json", project("shop"));
    f.write("a.json", project("a", "", { deployers: "ci" }));
    f.write("b.json", project("b", "", { allowed_ips: "10.0.0.1" }));
    f.write("c.json", project("c", "", { reviewers: { lead: true } }));
    f.write("d.json", project("d", "", { destination: 5 }));
    f.write("e.json", project("e", "no lists at all", { reviewers: null }));
    assert.deepEqual(f.scan(), { e: "no lists at all", shop: "1" });
    assert.equal(f.errors.filter(e => /must be a (list|path)/.test(e)).length, 4, f.errors.join("\n"));
    assert.match(String(IpAllowList.build("10.0.0.1" as any).error), /must be a list/);
});
