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
- After changing code run \`npx bmfk check\`. The \`bmfk\` MCP server (\`.mcp.json\`) answers from the installed version:
  docs, this project's endpoints, what a validation model accepts, the standard errors.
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

/** The MCP server entry: `npx bmfk mcp`, run by the assistant in the project folder. */
export const MCP_SERVER = { command: "npx", args: ["bmfk", "mcp"] };

/**
 * .mcp.json (Claude Code's project servers; the same shape for Cursor's .cursor/mcp.json) with "bmfk" added. Other
 * servers and an existing "bmfk" entry stay as they are; a file that isn't JSON is left alone (null).
 */
export function withMcpServer(existing: string): string | null {
    let cfg: any = {};
    if (existing.trim()) {
        try { cfg = JSON.parse(existing); } catch { return null; }
        if (!cfg || typeof cfg !== "object" || Array.isArray(cfg)) return null;
    }
    if (cfg.mcpServers?.bmfk) return existing;
    const next = { ...cfg, mcpServers: { ...(cfg.mcpServers ?? {}), bmfk: MCP_SERVER } };
    return JSON.stringify(next, null, 2) + "\n";
}

export function Agents(args: string[]): number {
    const { green, dim, yellow } = palette();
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
    const mcpFile = path.join(dir, ".mcp.json");
    if (withMcpServer(fs.existsSync(mcpFile) ? fs.readFileSync(mcpFile, "utf-8") : "") === null)
        console.log(yellow(`  ! ${mcpFile} is not a JSON object — add "bmfk": ${JSON.stringify(MCP_SERVER)} to its mcpServers by hand`));
    else write(".mcp.json", s => withMcpServer(s) ?? s);
    console.log(dim("  Copilot, Cursor and Codex read AGENTS.md; Claude Code reads CLAUDE.md, which imports it, and starts"));
    console.log(dim("  `npx bmfk mcp` from .mcp.json (it asks you first). Commit all three."));
    return 0;
}
