import { test } from "node:test";
import assert from "node:assert/strict";
import { AGENTS_SECTION, withImport, withSection } from "../src/apiServer/deployment/Agents";

test("bmfk agents: its own section in AGENTS.md, added once and updated in place; CLAUDE.md imports it", () => {
    const fresh = withSection("");
    assert.ok(fresh.startsWith("# Notes for AI assistants\n\n"));
    assert.ok(fresh.includes("node_modules/@bmfk/api/AGENTS.md"));

    const theirs = "# My project\n\nUse pnpm.\n";
    const once = withSection(theirs);
    assert.ok(once.startsWith(theirs.trimEnd()));
    assert.equal(withSection(once), once, "run again: nothing changes");

    const old = once.replace("## @bmfk/api", "## @bmfk/api (old text)") + "\n## After\n";
    const updated = withSection(old);
    assert.ok(!updated.includes("(old text)"));
    assert.ok(updated.includes("## After"));
    assert.equal(updated.split("bmfk:start").length, 2, "one section");
    assert.ok(updated.includes(AGENTS_SECTION.trimEnd()));

    assert.equal(withImport(""), "@AGENTS.md\n");
    assert.equal(withImport("# Claude\n"), "# Claude\n\n@AGENTS.md\n");
    assert.equal(withImport("x\n@AGENTS.md\n"), "x\n@AGENTS.md\n");
});
