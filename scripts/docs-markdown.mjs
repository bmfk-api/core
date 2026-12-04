// The site's docs (website/src/docs/*.mdx) as plain Markdown, for AI assistants and offline reading:
//   node scripts/docs-markdown.mjs <folder>   → <folder>/<slug>.md + README.md (index), links between pages relative
// The website's prerender uses docsMarkdown() for /docs/<slug>.md, /llms.txt and /llms-full.txt.
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const docsDir = join(dirname(fileURLToPath(import.meta.url)), "..", "website", "src", "docs");

function siteConfig() {
  const src = readFileSync(join(docsDir, "..", "site.ts"), "utf-8");
  const get = key => src.match(new RegExp(`\\b${key}:\\s*"([^"]*)"`))[1];
  return { name: get("name"), fullName: get("fullName"), url: get("url"), pkg: get("pkg"), cli: get("cli") };
}

// The sidebar (nav.ts): groups with their pages, in order.
function nav() {
  const src = readFileSync(join(docsDir, "nav.ts"), "utf-8");
  const groups = [];
  for (const m of src.matchAll(/\{ title: "([^"]+)", items: \[|\{ slug: "([^"]+)", title: "([^"]+)", description: "([^"]+)" \}/g)) {
    if (m[1]) groups.push({ title: m[1], items: [] });
    else groups.at(-1).items.push({ slug: m[2], title: m[3], description: m[4] });
  }
  return groups;
}

const unescapeAttr = s => s.replace(/&quot;/g, '"').replace(/&amp;/g, "&");
const LABEL = { note: "Note", warn: "Warning", security: "Security", tip: "Tip" };

/** One page: tokens replaced, the site's components as Markdown, links through `link(slug, hash)`. */
export function toMarkdown(mdx, site, link) {
  const tokens = s => s.replace(/\{\{(pkg|cli|name)\}\}/g, (_, k) => site[k]);
  const links = s => s.replace(/\]\(\/docs\/([a-z0-9-]+)(#[^)]*)?\)/g, (_, slug, hash) => `](${link(slug, hash ?? "")})`)
    .replace(/\]\(\/configure\)/g, `](${site.url}/configure)`);
  const out = [];
  let code = false, callout = false;
  for (const line of tokens(mdx).split("\n")) {
    if (/^\s*```/.test(line)) { code = !code; out.push(callout ? "> " + line : line); continue; }
    if (code) { out.push(callout ? "> " + line : line); continue; }
    const open = line.match(/^<Callout kind="(\w+)"(?: title="([^"]*)")?>\s*$/);
    if (open) {
      callout = true;
      out.push(`> **${LABEL[open[1]] ?? open[1]}${open[2] ? " — " + unescapeAttr(open[2]) : ""}**`, ">");
      continue;
    }
    if (/^<\/Callout>\s*$/.test(line)) { callout = false; continue; }
    if (/^<\/?Cards>\s*$/.test(line)) continue;
    const card = line.match(/^\s*<Card title="([^"]*)" href="([^"]*)">(.*)<\/Card>\s*$/);
    if (card) { out.push(links(`- [${unescapeAttr(card[1])}](${card[2]}) — ${card[3]}`)); continue; }
    out.push(callout ? (line ? "> " + links(line) : ">") : links(line));
  }
  return out.join("\n").replace(/\n{3,}/g, "\n\n").trim() + "\n";
}

/** Every page in sidebar order, as Markdown. `link` makes the URL of a page (and its #anchor). */
export function docsMarkdown(link) {
  const site = siteConfig();
  return {
    site,
    groups: nav().map(g => ({
      title: g.title,
      items: g.items.map(p => ({ ...p, md: `# ${p.title}\n\n${p.description}\n\n` + toMarkdown(readFileSync(join(docsDir, `${p.slug}.mdx`), "utf-8"), site, link) })),
    })),
  };
}

/** The index: what the framework is and every page with one line about it. */
export function indexMarkdown(site, groups, link, intro) {
  return `# ${site.name} — ${site.fullName}\n\n${intro}\n\n` +
    groups.map(g => `## ${g.title}\n\n` + g.items.map(p => `- [${p.title}](${link(p.slug, "")}): ${p.description}`).join("\n")).join("\n\n") + "\n";
}

export const INTRO = site => `> ${site.pkg}: a Node.js (24+) TypeScript framework for HTTP APIs that a PCI DSS auditor accepts — endpoint classes with validation ` +
  `models, interceptors, MySQL, signed microservice calls, logs with card data masked, a monitor console behind 2FA, and a deployer ` +
  `with signed deploys, blue-green, backups, review and a hub. CLI: \`${site.cli}\` (npx ${site.cli}).`;

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const target = resolve(process.argv[2] ?? "docs");
  const link = (slug, hash) => `./${slug}.md${hash}`;
  const { site, groups } = docsMarkdown(link);
  rmSync(target, { recursive: true, force: true });
  mkdirSync(target, { recursive: true });
  for (const p of groups.flatMap(g => g.items)) writeFileSync(join(target, `${p.slug}.md`), p.md);
  writeFileSync(join(target, "README.md"), indexMarkdown(site, groups, link, INTRO(site)) + `\nThe same pages: ${site.url}/docs\n`);
  console.log(`docs-markdown: ${groups.flatMap(g => g.items).length} pages → ${target}`);
}
