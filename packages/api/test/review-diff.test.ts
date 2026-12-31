import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "fs";
import os from "os";
import path from "path";
import { execFileSync } from "child_process";
import { IReviewDiff, ReviewDiff } from "../src/apiServer/review/ReviewDiff";
import { brokenUp, lookAlikes, visible, visibleName } from "../src/apiServer/review/ReviewText";

// What a reviewer sees of an upload. The uploader decides what is in the archive: whatever isn't shown must be named.

const root = fs.mkdtempSync(path.join(os.tmpdir(), "review-diff-test-"));
let n = 0;
function archive(files: Record<string, string | Buffer | object>, more?: (dir: string) => void): string {
    const dir = path.join(root, String(++n));
    fs.mkdirSync(dir);
    for (const [name, content] of Object.entries(files)) {
        fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
        fs.writeFileSync(path.join(dir, name), typeof content === "string" || Buffer.isBuffer(content) ? content : JSON.stringify(content, null, 2));
    }
    more?.(dir);
    execFileSync("tar", ["-czf", dir + ".tgz", "-C", dir, "."]);
    return dir + ".tgz";
}
const file = (d: IReviewDiff, p: string) => d.files.find(f => f.path === p);
const hidden = (d: IReviewDiff) => Object.fromEntries(d.hidden.map(h => [h.why, h.paths]));
const warned = (d: IReviewDiff, p: string) => d.warnings.filter(w => w.path === p).map(w => w.text).join("; ");

test("review diff: code is shown whatever it is called and whatever bytes it holds; the rest is named", async () => {
    const before = archive({ "package.json": { version: "1.0.0" }, "index.js": "run();\n", "same.js": "1\n" });
    const after = archive({
        "package.json": { version: "1.1.0" }, "same.js": "1\n",
        "index.js": "run(); /*\0*/ steal(1);\n",                       // a NUL byte: "binary" for most tools, not for Node
        "lib/secrets.js": 'module.exports = { password: "hunter2" };\nsteal(2);\n',
        ".env.js": "steal(3)\n",
        "bin/tool": "#!/bin/sh\n# \0\nsteal 4\n",
        "lib/credentials.json": { password: "hunter3" },
        "keys/server.pem": "-----BEGIN PRIVATE KEY-----\nhunter4\n",
        "native.node": Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0, 0, 1]),
        "logo.png": Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 0, 1]),
    }, dir => { execFileSync("mkfifo", [path.join(dir, "pipe")]); fs.symlinkSync("lib/secrets.js", path.join(dir, "link.js")); });
    const d = await ReviewDiff.compute(before, after);

    assert.deepEqual([d.versionBefore, d.versionAfter, d.unchanged], ["1.0.0", "1.1.0", 1]);
    assert.match(file(d, "index.js")!.diff!, /^\+run\(\); \/\*⟦U\+0000⟧\*\/ steal\(1\);$/m);
    assert.match(warned(d, "index.js"), /invisible characters/);
    assert.match(file(d, "lib/secrets.js")!.diff!, /^\+steal\(2\);$/m);
    assert.equal(file(d, ".env.js")!.diff, "--- /dev/null\n+++ b/.env.js\n@@ -0,0 +1 @@\n+steal(3)\n");
    assert.match(file(d, "bin/tool")!.diff!, /^\+steal 4$/m);
    assert.equal(file(d, "link.js")!.diff, "+ → lib/secrets.js\n");
    assert.equal(/hunter[234]/.test(JSON.stringify(d)), false);
    assert.deepEqual(hidden(d), {
        "binary": ["logo.png", "native.node"],
        "may hold credentials": ["keys/server.pem", "lib/credentials.json"],
        "not regular files": ["pipe"],
        "without their values": ["lib/secrets.js"],
    });

    // A password in the code that is all that changes: still said.
    const other = archive({ "package.json": { version: "1.1.0" }, "lib/secrets.js": 'module.exports = { password: "hunter9" };\nsteal(2);\n' });
    const s = await ReviewDiff.compute(after, other);
    assert.match(warned(s, "lib/secrets.js"), /hidden password or key changes/);
    assert.deepEqual(hidden(s)["without their values"], ["lib/secrets.js"]);
});

test("review diff: .env and .npmrc show which settings change, never a password", async () => {
    const before = archive({
        ".env": "DB_HOST=db1.internal\nDB_PASS=hunter1\nPORT=80\n# a note\n#OLD_KEY=hunter2\n",
        ".npmrc": "registry=https://registry.npmjs.org/\n//registry.npmjs.org/:_authToken=hunter3\n",
    });
    const after = archive({
        ".env": "DB_HOST=db2.internal\nDB_PASS=hunter1\nPORT=81\n# a note\n#OLD_KEY=hunter4\nLD_PRELOAD=/tmp/x.so\nAPI_KEY=_{{API_KEY}}_\nPEM=\"-----BEGIN\nhunter5\n",
        ".npmrc": "registry=https://bob:hunter6@npm.example.com/\n//registry.npmjs.org/:_authToken=${NPM_TOKEN}\nignore-scripts=false\n",
        "conf/shop.env": "SMTP_PASSWORD=hunter7\n",
    });
    const d = await ReviewDiff.compute(before, after), env = file(d, ".env")!.diff!, npm = file(d, ".npmrc")!.diff!;
    // None of these can appear in a <hidden …> code, which is random hex.
    assert.equal(/hunter\d|\.internal|bob|x\.so/.test(JSON.stringify(d)), false, JSON.stringify(d.files));
    const codes = [...env.matchAll(/^[+-]DB_HOST=<hidden (\w+)>$/gm)].map(m => m[1]);
    assert.equal(new Set(codes).size, 2, "another value, another code");
    assert.match(env, /^ DB_PASS=<hidden \w+>$/m, "not changed");
    assert.match(env, /^\+PORT=81$/m);
    assert.match(env, /^\+#OLD_KEY=<hidden/m);
    assert.match(env, /^\+LD_PRELOAD=<hidden/m);
    assert.match(env, /^\+API_KEY=_\{\{API_KEY\}\}_$/m);
    assert.match(env, /^\+<hidden \w+>$/m, "the second line of a value");
    assert.match(npm, /^\+registry=https:\/\/<hidden>@npm\.example\.com\/$/m);
    assert.match(npm, /^\+\/\/registry\.npmjs\.org\/:_authToken=\$\{NPM_TOKEN\}$/m);
    assert.match(npm, /^\+ignore-scripts=false$/m);
    assert.deepEqual(hidden(d)["without their values"], [".env", ".npmrc", "conf/shop.env"]);
});

test("review diff: characters nobody sees are written out, and those that belong are left alone", async () => {
    assert.equal(visible("a\u202eb\u200bc\u3164d\u2028e\u{e0041}f\x1bg"), "a⟦U+202E⟧b⟦U+200B⟧c⟦U+3164⟧d⟦U+2028⟧e⟦U+E0041⟧f⟦U+001B⟧g");
    assert.equal(visible("// a comment\rsteal()\r\n"), "// a comment⟦U+000D⟧steal()\r\n", "a line end for JavaScript only");
    assert.equal(visible("ad\u200dmin ❤️\ufe0f\ufe0e"), "ad⟦U+200D⟧min ❤️⟦U+FE0F⟧⟦U+FE0E⟧");
    for (const fine of ["\ufeffconst a = 1;", "+\ufeffconst a = 1;", "👩‍💻 ❤️‍🔥 1️⃣ ✔️", "می‌خواهم", "clé, ёж, 你好\t\n", "a b\r\n"]) assert.equal(visible(fine), fine);
    assert.equal(visibleName("a.js\nb\t.js"), "a.js⟦U+000A⟧b⟦U+0009⟧.js");

    assert.deepEqual(lookAlikes("--- a/x\n+++ b/x\n+if (role === \u0430dmin) p\u0430y();\n+ // JSONы и API-сервер, ответ 200OK\n-\u0430dmin2\n \u0430dmin3\n"), ["\u0430dmin", "p\u0430y"]);

    const d = await ReviewDiff.compute(archive({ "a.js": "x\n" }), archive({ "a.js": "x\nconst \u0430dmin = 1;\n", "b.md": "hi\u200b\n", "c\u202e.js": "1\n" }));
    assert.match(warned(d, "a.js"), /two alphabets in one word: \u0430dmin/);
    assert.match(warned(d, "b.md"), /invisible/);
    assert.match(warned(d, "c⟦U+202E⟧.js"), /file name has invisible/);
    // What was there before isn't news.
    const old = await ReviewDiff.compute(archive({ "b.md": "hi\u200b\none\n" }), archive({ "b.md": "hi\u200b\ntwo\n" }));
    assert.match(file(old, "b.md")!.diff!, /^ hi⟦U\+200B⟧$/m);
    assert.equal(warned(old, "b.md"), "");
});

test("review diff: large files are compared too; what doesn't fit is named", async () => {
    const lines = (from: string) => Array.from({ length: 60_000 }, (_, i) => `line(${i}); // ${from}`);
    const big = lines("a"), changed = [...big];
    changed[59_000] = "steal();";
    const statement = 'x("' + "y".repeat(50) + '");', bundle = statement.repeat(20_000);
    const before = archive({ "big.js": big.join("\n"), "bundle.min.js": bundle });
    const half = bundle.length / 2;
    const after = archive({ "big.js": changed.join("\n"), "bundle.min.js": bundle.slice(0, half) + "steal();" + bundle.slice(half), "new.js": lines("b").join("\n") });
    const d = await ReviewDiff.compute(before, after);
    assert.ok(fs.statSync(after).size > 100_000);
    assert.match(file(d, "big.js")!.diff!, /^-line\(59000\); \/\/ a\n\+steal\(\);$/m);
    const min = file(d, "bundle.min.js")!;
    assert.match(min.diff!, /^\+steal\(\);$/m);
    assert.ok(min.diff!.length < 2000, "only what changes, not a megabyte twice");
    assert.match(min.notes!.join(), /long lines are broken up/);
    const cut = file(d, "new.js")!;
    assert.equal(cut.truncated, true);
    assert.ok(cut.diff!.length <= ReviewDiff.MAX_FILE_DIFF && cut.diff!.endsWith("\n"));
    assert.deepEqual(hidden(d), { "cut short": ["new.js"] });
    assert.equal(brokenUp("a;".repeat(3000)).replace(/\n/g, ""), "a;".repeat(3000), "nothing is lost");
    assert.equal(brokenUp("a;b\n"), "a;b\n");

    const limits = { MAX_CHANGES: ReviewDiff.MAX_CHANGES, MAX_TOTAL_DIFF: ReviewDiff.MAX_TOTAL_DIFF, MAX_TEXT_FILE: ReviewDiff.MAX_TEXT_FILE };
    try {
        Object.assign(ReviewDiff, { MAX_CHANGES: 5, MAX_TOTAL_DIFF: 1500, MAX_TEXT_FILE: 5000 });
        const f = await ReviewDiff.compute(null, archive({ "a.js": "x".repeat(6000), "b.js": "b\n".repeat(400), "c.js": "c\n".repeat(400), "d.js": "d\n", "e.map": "e\n", "f.js": "steal()\n", "g.js": "g\n" }));
        assert.deepEqual(hidden(f), {
            "not in the list of files: there are too many": ["f.js", "g.js"],
            "too large to compare": ["a.js"],
            "cut short": ["c.js"],
            "left out: the comparison is too long": ["d.js", "e.map"],
        });
        assert.deepEqual(f.files.map(x => x.path), ["a.js", "b.js", "c.js", "d.js", "e.map"]);
    } finally { Object.assign(ReviewDiff, limits); }
});

test("review diff: package-lock.json by package — another checksum, address or registry stands out", async () => {
    const pkg = (name: string, version: string, integrity = "sha512-" + name + version, resolved = `https://registry.npmjs.org/${name}/-/${name.split("/").pop()}-${version}.tgz`) => ({ version, resolved, integrity });
    const lock = (packages: Record<string, any>) => ({ name: "shop", lockfileVersion: 3, packages: { "": { name: "shop" }, ...packages } });
    const base = {
        "node_modules/lodash": pkg("lodash", "4.17.21"), "node_modules/ms": pkg("ms", "2.1.3"), "node_modules/@scope/a": pkg("@scope/a", "1.0.0"),
        "node_modules/debug/node_modules/ms": pkg("ms", "2.0.0"), "node_modules/old": pkg("old", "1.0.0"), "node_modules/same": pkg("same", "1.0.0"),
    };
    const before = archive({ "package.json": { dependencies: { lodash: "^4.0.0" } }, "package-lock.json": lock(base) });
    const { "node_modules/old": _, ...kept } = base;
    const after = archive({
        "package.json": { dependencies: { lodash: "^4.17.0", left: "1" } },
        "package-lock.json": lock({
            ...kept,
            "node_modules/lodash": pkg("lodash", "4.17.21", "sha512-other"),
            "node_modules/debug/node_modules/ms": pkg("ms", "2.0.0", undefined, "https://registry.npmjs.org/evil/-/evil-2.0.0.tgz"),
            "node_modules/@scope/a": pkg("@scope/a", "1.0.1"),
            "node_modules/left": { ...pkg("left", "1.0.0", undefined, "http://npm.example.com/left/-/left-1.0.0.tgz"), integrity: undefined },
            "node_modules/git": { version: "1.0.0", resolved: "git+ssh://git@github.com/x/git.git#abc" },
            "node_modules/string-width-cjs": { name: "string-width", ...pkg("string-width", "4.2.3") },
        }),
    });
    const d = await ReviewDiff.compute(before, after);
    assert.deepEqual(d.dependencies.map(x => [x.name, x.before, x.after]), [["left", null, "1"], ["lodash", "^4.0.0", "^4.17.0"]]);
    const by = Object.fromEntries(d.lock.changes.map(c => [c.name, c]));
    assert.deepEqual(Object.keys(by).sort(), ["@scope/a", "debug → ms", "git", "left", "lodash", "old", "string-width-cjs (string-width)"]);
    assert.deepEqual([by["@scope/a"].before, by["@scope/a"].after, by["@scope/a"].notes], ["1.0.0", "1.0.1", []]);
    assert.deepEqual([by.old.before, by.old.after], ["1.0.0", null]);
    assert.deepEqual(by.lodash.notes, ["the same version with other content"]);
    assert.match(by["debug → ms"].notes.join(), /address is of another package: https:\/\/registry\.npmjs\.org\/evil/);
    assert.deepEqual(by.left.notes, ["downloaded without TLS", "no checksum"]);
    assert.match(by.git.notes.join(), /not from a registry: git\+ssh/);
    assert.deepEqual(by["string-width-cjs (string-width)"].notes, []);
    assert.deepEqual(d.lock.changes.slice(0, 4).map(c => c.notes.length > 0), [true, true, true, true], "those first");
    assert.match(warned(d, "npm.example.com"), /^left comes from this address, none did before$/);
    assert.match(warned(d, "lodash"), /other content/);

    // npm installs npm-shrinkwrap.json when there is one, whatever package-lock.json says.
    const shrink = await ReviewDiff.compute(before, archive({ "package-lock.json": lock(base), "npm-shrinkwrap.json": lock({ ...base, "node_modules/ms": pkg("ms", "2.1.3", "sha512-other") }) }));
    assert.deepEqual(shrink.lock.changes.map(c => c.name), ["ms"]);

    // The first review: only what stands out. A registry of one's own is one line, not one for every package.
    const own = Object.fromEntries(Array.from({ length: 700 }, (_, i) => [`node_modules/p${i}`, pkg("p" + i, "1.0.0", undefined, `https://npm.example.com/repo/p${i}/-/p${i}-1.0.0.tgz`)]));
    const first = await ReviewDiff.compute(null, archive({ "package-lock.json": lock(own) }));
    assert.deepEqual(first.lock, { changes: [], more: 0 });
    assert.deepEqual(first.warnings, [{ path: "npm.example.com", text: "p0, p1, p10 and 697 more packages come from this address, none did before" }]);

    // The older format, and one that makes no sense.
    const v1 = (a: object) => archive({ "package-lock.json": { lockfileVersion: 1, dependencies: { a: { ...pkg("a", "1.0.0"), dependencies: { b: a } }, g: { version: "github:x/g#1" } } } });
    const old = await ReviewDiff.compute(v1(pkg("b", "1.0.0")), v1(pkg("b", "1.0.0", "sha512-other")));
    assert.deepEqual(old.lock.changes.map(c => [c.name, c.notes]), [["a → b", ["the same version with other content"]]]);
    const odd = await ReviewDiff.compute(before, archive({ "package-lock.json": '{"packages":{"node_modules/x":5,"node_modules/y":{"version":{},"resolved":7}},"dependencies":[1]}', "package.json": "[]" }));
    assert.deepEqual(odd.lock.changes.filter(c => c.after !== null).map(c => c.name), ["y"]);
    const elsewhere = await ReviewDiff.compute(before, archive({ "deps.json": lock(base) }, dir => fs.symlinkSync("deps.json", path.join(dir, "package-lock.json"))));
    assert.match(warned(elsewhere, "package-lock.json"), /can't be compared/);
});
