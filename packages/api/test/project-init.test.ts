import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "fs";
import os from "os";
import path from "path";
import { execFileSync } from "child_process";
import { ProjectInit, mergePackageJson, projectFiles } from "../src/apiServer/deployment/ProjectInit";

const LIB = path.resolve(__dirname, "..", "..");   // packages/api (the test runs from build-test/test)

function quiet<T>(fn: () => T): T {
    const log = console.log, err = console.error;
    console.log = () => {}; console.error = () => {};
    try { return fn(); } finally { console.log = log; console.error = err; }
}

function tscBin(): string {
    for (let d = LIB; ; d = path.dirname(d)) {
        const bin = path.join(d, "node_modules", ".bin", "tsc");
        if (fs.existsSync(bin)) return bin;
        if (path.dirname(d) === d) throw new Error("tsc not found");
    }
}

/** Type-checks a generated project against the library's own sources, with the project's tsconfig. */
function typecheck(dir: string) {
    const typeRoots = [];
    for (let d = LIB; path.dirname(d) !== d; d = path.dirname(d))
        if (fs.existsSync(path.join(d, "node_modules", "@types"))) typeRoots.push(path.join(d, "node_modules", "@types"));
    fs.writeFileSync(path.join(dir, "tsconfig.check.json"), JSON.stringify({
        extends: "./tsconfig.json",
        compilerOptions: { noEmit: true, rootDir: "/", typeRoots, paths: { "@bmfk/api": [path.join(LIB, "src", "index.ts")] } },
        include: ["src"],
    }));
    try { execFileSync(tscBin(), ["-p", path.join(dir, "tsconfig.check.json")], { cwd: dir, encoding: "utf-8" }); }
    catch (e: any) { assert.fail(`the generated project does not compile:\n${e.stdout ?? ""}${e.stderr ?? ""}`); }
}

for (const db of [null, "mysql"] as const) {
    test(`bmfk project init${db ? " --db mysql" : ""}: a project that compiles, with the safe defaults`, () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bmfk-init-"));
        const code = quiet(() => ProjectInit([dir, "--name", "my-service", "--port", "8090", ...(db ? ["--db", db] : [])]));
        assert.equal(code, 0);

        const main = fs.readFileSync(path.join(dir, "src/Main.ts"), "utf-8");
        assert.match(main, /new LogService\(logs\)/);
        assert.match(main, /^logs\.output = item => console\.log\(logLine\(item\)\);$/m, "the log leaves the process");
        assert.match(main, /interceptor: new ApiKeyInterceptor/);
        assert.match(main, /corsHostWhiteList: \[\]/);
        assert.ok(!/isProductionEnvironment/.test(main), "production mode stays the default");
        assert.equal(/new DBService\(/.test(main), db === "mysql");

        const config = fs.readFileSync(path.join(dir, "src/Config.ts"), "utf-8");
        assert.match(config, /"_\{\{API_KEY\}\}_"/, "secrets are deployer placeholders");
        assert.equal(/"_\{\{DB_PASS\}\}_"/.test(config), db === "mysql");

        const env = fs.readFileSync(path.join(dir, ".env"), "utf-8");
        assert.match(env, /^NODE_ENV=development$/m);
        assert.match(env, /^API_KEY=[A-Za-z0-9_-]{43}$/m, "a random key of its own");
        if (process.platform !== "win32") assert.equal(fs.statSync(path.join(dir, ".env")).mode & 0o777, 0o600);
        const ignore = fs.readFileSync(path.join(dir, ".gitignore"), "utf-8").split("\n");
        for (const f of [".env", "deploy.json", "bin/", "node_modules/"]) assert.ok(ignore.includes(f), f);

        const pkg = JSON.parse(fs.readFileSync(path.join(dir, "package.json"), "utf-8"));
        assert.equal(pkg.name, "my-service");
        assert.equal(pkg.main, "bin/Main.js");
        assert.equal(pkg.scripts.build, "tsc -p .");
        assert.ok(pkg.dependencies["@bmfk/api"]);
        assert.ok(fs.readFileSync(path.join(dir, "AGENTS.md"), "utf-8").includes("node_modules/@bmfk/api/AGENTS.md"));
        assert.equal(fs.readFileSync(path.join(dir, "CLAUDE.md"), "utf-8"), "@AGENTS.md\n");

        typecheck(dir);
    });
}

test("bmfk project init: never overwrites a file; package.json gets only what it lacks", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bmfk-init-"));
    fs.mkdirSync(path.join(dir, "src"));
    fs.writeFileSync(path.join(dir, "src/Main.ts"), "// mine\n");
    fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name: "shop", scripts: { build: "make" }, dependencies: { "@bmfk/api": "^1.0.0" } }));
    assert.equal(quiet(() => ProjectInit([dir])), 0);
    assert.equal(fs.readFileSync(path.join(dir, "src/Main.ts"), "utf-8"), "// mine\n");
    const pkg = JSON.parse(fs.readFileSync(path.join(dir, "package.json"), "utf-8"));
    assert.equal(pkg.scripts.build, "make");
    assert.equal(pkg.dependencies["@bmfk/api"], "^1.0.0");
    assert.equal(pkg.scripts.dev.includes("--env-file-if-exists=.env"), true);
    assert.match(fs.readFileSync(path.join(dir, "src/Main.ts"), "utf-8"), /mine/);
    assert.match(fs.readFileSync(path.join(dir, "src/endpoints/Example.ts"), "utf-8"), /class Example/);

    const again = mergePackageJson(pkg, { name: "shop", port: 8080, db: null }, "1.7.0");
    assert.deepEqual(again.added, [], "run again: nothing to add");
});

test("bmfk project init: a name that can't be a project is refused, nothing written", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bmfk-init-"));
    assert.equal(quiet(() => ProjectInit([dir, "--name", "My Service"])), 1);
    assert.deepEqual(fs.readdirSync(dir), []);
    assert.equal(quiet(() => ProjectInit([dir, "--db", "oracle"])), 1);
    assert.equal(quiet(() => ProjectInit([dir, "--port", "70000"])), 1);
    assert.ok(Object.keys(projectFiles({ name: "x", port: 1, db: null })).every(f => !f.startsWith("/") && !f.includes("..")));
});
