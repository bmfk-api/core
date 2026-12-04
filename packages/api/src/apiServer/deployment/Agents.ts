import fs from "fs";
import path from "path";
import { palette } from "./cliCommon";

// `bmfk agents [folder]` — tells the AI assistants of a project (Copilot, Cursor, Codex, Claude Code…) that it uses
// @bmfk/api and where its notes are: a section in AGENTS.md, and CLAUDE.md importing it. Run again, it updates
// only its own section.

const START = "<!-- bmfk:start — written by `npx bmfk agents`; run it again to update -->";
const END = "<!-- bmfk:end -->";

export const AGENTS_SECTION = `${START}
## @bmfk/api

This project is built on **@bmfk/api** (HTTP API framework, deployer, monitor). Before writing code with it, read
\`node_modules/@bmfk/api/AGENTS.md\`; the full documentation is in \`node_modules/@bmfk/api/docs/\` (index:
\`README.md\`), online at https://bmfk.net/llms.txt.

- Import everything from \`@bmfk/api\`, never from its \`dist/\`.
- Endpoints extend \`BaseEndpoint\`; requests are checked with validation models (sample objects, limits in \`$__<field>\`).
- SQL only through \`REQ_DB\` with \`@field\` placeholders — never concatenate request data into a query.
- Errors: \`throw { ...DefaultErrors.X, details }\`; no stack traces, SQL or database messages to the client.
- Secrets as \`"_{{KEY}}_"\` placeholders filled by the deployer; none in the repository (\`deploy.json\` stays out of git).
- Keep the framework's safe defaults (CORS, production mode, interceptor on every endpoint) unless asked otherwise.
${END}
`;

/** `existing` with the section put in, in place of an older one, or appended. */
export function withSection(existing: string): string {
    const a = existing.indexOf(START.slice(0, 16)), b = existing.indexOf(END);
    if (a >= 0 && b > a) return existing.slice(0, a) + AGENTS_SECTION.trimEnd() + existing.slice(b + END.length);
    return existing ? existing.trimEnd() + "\n\n" + AGENTS_SECTION : "# Notes for AI assistants\n\n" + AGENTS_SECTION;
}

/** CLAUDE.md that imports AGENTS.md (Claude Code reads CLAUDE.md). */
export function withImport(existing: string): string {
    if (/^@AGENTS\.md\s*$/m.test(existing)) return existing;
    return existing ? existing.trimEnd() + "\n\n@AGENTS.md\n" : "@AGENTS.md\n";
}

export function Agents(args: string[]): number {
    const { green, dim } = palette();
    const dir = path.resolve(args[0] ?? ".");
    const write = (name: string, next: (s: string) => string) => {
        const file = path.join(dir, name);
        const before = fs.existsSync(file) ? fs.readFileSync(file, "utf-8") : "";
        const after = next(before);
        if (after === before) { console.log(dim(`  = ${file} (up to date)`)); return; }
        fs.writeFileSync(file, after);
        console.log(green(`  ✓ ${file}`) + dim(before ? " (updated)" : " (new)"));
    };
    write("AGENTS.md", withSection);
    write("CLAUDE.md", withImport);
    console.log(dim("  Copilot, Cursor and Codex read AGENTS.md; Claude Code reads CLAUDE.md, which imports it. Commit both."));
    return 0;
}
