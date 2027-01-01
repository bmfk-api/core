import fs from "fs";
import path from "path";
import { stdin as input } from "process";
import { askHidden } from "./HashPassword";
import { palette } from "./cliCommon";
import { ask, askValid, yes, list, tokens } from "./cliPrompt";
import { findDeployer } from "./DeployerInit";
import { defaultDestination, deployUrlProblem, monitorUrlProblem, pickLogins, projectNameProblem, settingsProblems } from "./ConfigRules";
import { IDraftContext, IDraftInput, checkDraft, chmodProblem, destinationProblem, emailsProblem, finishDraft, phonesProblem, withValues } from "./ProjectDraft";
import { journalNewProject, serverContext } from "./ProjectFiles";
import { IpAllowList } from "../helper/IpAllowList";

/**
 * `bmfk project-config` — asks for a project's deploy settings and produces:
 *   - the project config for the deployer (<projects_path>/<name>.json), token stored as a hash;
 *   - a deploy.json skeleton for the project itself, with the token in plain text (shown once).
 * Config values are typed hidden. Interactive only: the output holds secrets.
 */
export async function ProjectConfigWizard(): Promise<void> {
    const { red, green, yellow, dim, bold } = palette();
    if (!input.isTTY) {
        console.error(red("✗ project-config needs an interactive terminal — it asks for secrets."));
        process.exit(1);
    }

    const section = (title: string) => console.log("\n" + bold(title));

    console.log(bold("\nNew project config for the deployer") + dim("  (Enter keeps the value in brackets)"));
    const deployer = findDeployer(process.cwd());
    if (deployer) console.log(dim(`  Deployer: project configs in ${deployer.projectsPath}, setup.json in ${deployer.setupPath}`));
    else console.log(yellow("  No deployer found (run as the deployer's user, or in a deployer folder with bin/Main.js) — copy the result there."));
    const setupFile = deployer ? path.join(deployer.setupPath, "setup.json") : null;
    let setupDoc: any = null;
    if (setupFile && fs.existsSync(setupFile)) {
        try { setupDoc = JSON.parse(fs.readFileSync(setupFile, "utf-8") || "{}"); }
        catch { console.log(yellow(`  ⚠ ${setupFile} is not valid JSON — fix it with npx bmfk setup-config`)); }
    }
    let reviewUrl: string | null = null;
    const setupList: any[] = Array.isArray(setupDoc?.users) ? setupDoc.users : [];
    const withRight = (flag: string): string[] => setupList.filter(u => u?.[flag]).map(u => String(u?.login ?? "")).filter(Boolean);
    const setupDeployers = withRight("can_deploy"), setupReviewers = withRight("can_review");
    // Shows the logins of setup.json and takes numbers or names; unknown names are kept with a warning.
    const choose = async (question: string, known: string[], what: string, flag: string): Promise<string[]> => {
        if (known.length) console.log(dim(`  ${what} in setup.json:  `) + known.map((l, i) => `${i + 1}) ${l}`).join("   "));
        else if (setupDoc) console.log(yellow(`  ⚠ No users with ${flag} in setup.json yet — add them with npx bmfk setup-config`));
        const picked = pickLogins(await askValid(question, "", v => pickLogins(v, known).error ?? (!list(v).length ? "at least one" : null)), known);
        if (setupDoc && picked.unknown.length) console.log(yellow(`  ⚠ Not users with ${flag} in setup.json: ${picked.unknown.join(", ")} — add them with npx bmfk setup-config`));
        return picked.logins;
    };

    section("Project");
    const name = await askValid("Name (e.g. api.gateway.example.com)", "", v => projectNameProblem(v));
    const description = await ask("Description", name);
    const kind = await askValid("What is deployed: service (a Node app) or static (files only, e.g. a site's dist/)", "service",
        v => v === "service" || v === "static" ? null : "service or static") as "service" | "static";
    const service = kind === "service";
    const destination = await askValid("Destination folder on the server", defaultDestination(name, kind, setupDoc?.deploy_roots),
        destinationProblem);

    section("Project token");
    let existingToken: string | null = null;
    if (!(await yes("Generate a new random token?", true))) {
        existingToken = (await askHidden("Existing token (hidden): ")).trim();
        if (!existingToken) { console.error(red("✗ A token is required.")); process.exit(1); }
        if (existingToken.length < 32) console.log(yellow(`  ⚠ Short token (${existingToken.length} chars) — a generated one is safer.`));
    }

    section("Deploy steps");
    const unpack = await yes("Unpack the uploaded archive", true);
    const install = service && unpack ? await yes("Install dependencies (npm ci)", true) : false;
    const omitDev = install ? await yes("Skip devDependencies on the server (npm ci --omit=dev)", false) : false;
    const ignoreDirectoryClean = unpack ? !(await yes("Clean the destination before unpacking", true)) : false;
    const backup = await yes("Back up the current version before each deploy", true);
    const migrate = service ? await yes("Run `npm run migrate` before starting", false) : false;
    const runner = !service ? "none"
        : await askValid("Run it with systemd (recommended) or pm2", "systemd", v => ["systemd", "pm2"].includes(v) ? null : "systemd or pm2");
    const isolate = runner === "systemd" && await yes("Isolate it (it can't read the other projects, the deployer or the home folder)", false);
    const size = (k: "memory_max" | "memory_high", more = {}) => (v: string) => !v ? null : settingsProblems({ ...more, [k]: v })[0]?.replace(/^systemd\./, "") ?? null;
    const memoryMax = runner === "systemd" ? await askValid("Memory limit, e.g. 1G: killed and restarted above it (empty = none)", "", size("memory_max")) : "";
    const memoryHigh = runner === "systemd" ? await askValid("Soft memory limit, e.g. 800M: slowed down above it (empty = none)", "", size("memory_high", memoryMax ? { memory_max: memoryMax } : {})) : "";
    const pm2 = runner === "pm2";
    const pm2Attributes = pm2 ? tokens(await ask(`pm2 flags (quote values with spaces: --cron-restart "10 0 * * *")`, "")) : [];
    const chmod = await askValid("chmod for deployed files (empty = leave as unpacked)", "", chmodProblem);
    if (chmod && Number(chmod.slice(-1)) & 4) console.log(yellow(`  ⚠ ${chmod} lets every user on the server read the files.`));

    section("Notifications");
    const email = list(await askValid("Emails, comma-separated", "", v => emailsProblem(list(v))));
    const phone = list(await askValid("Phones for SMS, comma-separated", "", v => phonesProblem(list(v))));
    const url = (v: string) => !v || /^https?:\/\/\S+$/.test(v) ? null : "must be an http(s) URL";
    const liveness = await askValid("Liveness URL checked after deploy (empty = none)", "", url);
    const readiness = runner === "none" ? "" : await askValid("Readiness URL (empty = none)", "", url);
    const monitorUrl = runner === "none" ? "" : await askValid("Monitor page the hub opens (e.g. https://api.example.com/api/sm/html; empty = none)", "", v => !v ? null : monitorUrlProblem(v));

    section("Config values — replace _{{key}}_ in the shipped files");
    console.log(dim("  Values are typed hidden. Empty key finishes."));
    const config: Record<string, string> = {};
    for (;;) {
        const key = await askValid("  key", "", v => !v || /^[A-Za-z0-9_]+$/.test(v) ? (v && v in config ? `"${v}" is already set` : null) : "letters, digits and '_' only");
        if (!key) break;
        config[key] = await askHidden(`  value of ${key} (hidden): `);
    }

    let bluegreen: IDraftInput["bluegreen"] = null, nginx: IDraftInput["nginx"] = null, secrets: IDraftInput["secrets"] = { mode: "off" };
    const slots = { blue: {} as Record<string, string>, green: {} as Record<string, string> };
    if (service) section("Blue-green");
    if (service && await yes("Deploy as two slots (blue/green) with zero-downtime switching?", false)) {
        const bluePort = await askValid("  blue slot port", "", v => /^\d{2,5}$/.test(v) ? null : "a port number");
        const greenPort = await askValid("  green slot port", "", v => !/^\d{2,5}$/.test(v) ? "a port number" : v === bluePort ? "must differ from the blue port" : null);
        // Root's nginx script reloads nginx by itself; the command is for a deployer that writes the configs on its own.
        const onSwitch = tokens(await ask("  command after each switch, one of switch_commands in the deployer's setup.json (empty = none)", setupDoc?.switch_commands?.[0] ?? ""));
        if (onSwitch.length && !path.isAbsolute(onSwitch[0])) console.log(yellow("  ⚠ Use an absolute path to the binary — the deployer runs it without a shell."));
        bluegreen = { blueKeys: ["port"], greenKeys: ["port"], onSwitch };
        slots.blue.port = bluePort; slots.green.port = greenPort;
    }

    section("nginx");
    if (await yes("Let the deployer manage the nginx config of this project?", !!bluegreen)) {
        const configDir = await askValid("  nginx config folder (nginx includes <folder>/*.conf)", setupDoc?.nginx_dirs?.[0] ?? "/etc/nginx/node-projects", v => path.isAbsolute(v) ? null : "must be an absolute path");
        const domain = await ask("  domain", "");
        nginx = { configDir, domain };
    }

    section("Secrets file — keeps config values out of the deployed code");
    if (Object.keys(config).length && await yes("Store config values in a secrets file outside the deploy folder?", true)) {
        const where = await ask("  folder (empty = secrets_dir from the deployer's setup.json, else the project's data folder, ~/.bmfk/<project>)", "");
        if (where && (!path.isAbsolute(where) || path.resolve(where).startsWith(path.resolve(destination) + path.sep)))
            console.log(yellow("  ⚠ The folder must be absolute and outside the deploy folder — the deployer will refuse this project as is."));
        secrets = where ? { mode: "dir", path: where } : { mode: "default" };
        if (pm2Attributes.some(a => /^--(uid|gid|user)(=|$)/.test(a)))
            console.log(yellow("  ⚠ The pm2 flags switch the user — the app couldn't read the secrets file; the deployer will refuse this project."));
    }

    section("Review — deploys wait for approval");
    let reviewers: string[] = [], reviewMode = "any", reviewHours = 24;
    if (await yes("Require reviewers to approve each deploy?", false)) {
        reviewers = await choose("  reviewers (numbers or logins, comma-separated)", setupReviewers, "reviewers", "can_review");
        reviewMode = (await askValid("  approval: any (one accept) / all (everyone)", "any", v => v === "any" || v === "all" ? null : "any or all"));
        reviewHours = Number(await askValid("  hours to decide", "24", v => /^\d+$/.test(v) && +v >= 1 && +v <= 168 ? null : "1–168"));
        if (setupDoc) {
            if (!/^https?:\/\/[^\s#]+$/.test(String(setupDoc.review_url ?? ""))) {
                console.log(dim(`  The review page is <deployer address>${deployer!.baseEndPoint}review/html, as reviewers open it.`));
                reviewUrl = await askValid("  review_url for setup.json (empty = set it later)", "",
                    v => !v || /^https?:\/\/[^\s#]+$/.test(v) ? null : "an http(s) URL without #") || null;
            }
            if (!setupDoc.notifier?.URL || !setupDoc.notifier?.KEY)
                console.log(yellow("  ⚠ No notifier in setup.json: reviewers can't be emailed their links — npx bmfk setup-config."));
            console.log(yellow("  Until reviewers, review_url and the notifier are in setup.json, the deployer refuses this project's uploads."));
        } else {
            console.log(yellow("  ⚠ The deployer's setup.json must also have these users with can_review, review_url (the review page, e.g.\n" +
                "    https://deployer.example.com/api/review/html) and a notifier for the emails — npx bmfk setup-config.\n" +
                "    Until then the deployer refuses this project's uploads."));
        }
    }

    // Who and from where may deploy this project, on top of setup.json.
    section("Who may deploy it");
    const users = await choose("Deployers — nobody else may deploy it (numbers or logins, comma-separated)", setupDeployers, "deployers", "can_deploy");
    const allowedIps = list(await askValid("Addresses that may deploy it, on top of setup.json allowed_ips (empty = those only)", "",
        v => list(v).length ? IpAllowList.build(list(v)).error ?? null : null));

    section("Deploy client (deploy.json for the project)");
    const ctx: IDraftContext = deployer ? { ...serverContext(deployer), setup: setupDoc } : { setup: null, others: [], deployerDirs: [], uploadUrl: "" };
    const host = await askValid("  deployer upload URL", ctx.uploadUrl || `https://deployer.example.com${deployer?.baseEndPoint ?? "/api/"}pckg/add`, v => deployUrlProblem(v));
    if (users.length > 1) console.log(dim("  ") + users.map((l, i) => `${i + 1}) ${l}`).join("   "));
    const one = (v: string) => { const p = pickLogins(v, users); return p.error ?? (p.logins.length !== 1 ? "one login" : p.unknown.length ? "one of those who may deploy it" : null); };
    const login = pickLogins(await askValid("  deploy user login (number or login)", users.length === 1 ? users[0] : "", one), users).logins[0];

    // Checked as the hub's form is, and as the deployer will: where it may go, who may deploy it.
    const draft = checkDraft({
        name, description, kind, runner, destination, unpack, ignoreDirectoryClean, backup, install, omitDev, migrate, chmod,
        configKeys: Object.keys(config), secrets, systemd: { isolate, memory_max: memoryMax, memory_high: memoryHigh }, pm2Attributes, bluegreen, nginx,
        liveness, readiness, monitorUrl, emails: email, phones: phone, reviewers, reviewMode, reviewHours, deployers: users, allowedIps, host,
    }, login, ctx);
    for (const p of Object.values(draft.problems)) console.log(red(`  ✗ ${p}`));
    if (Object.keys(draft.problems).length && !(await yes("The deployer will refuse to deploy it as it is. Save anyway?", false))) process.exit(1);

    const made = await finishDraft(draft, existingToken ?? undefined);
    if (made.errors.length) {
        console.error(red("\n✗ The config doesn't pass the deployer's validation:"));
        for (const e of made.errors) console.error("  " + e);
        process.exit(1);
    }
    const projectJson = JSON.stringify(withValues(made.project, { config, ...slots }), null, 4);
    // No credentials: `bmfk deploy-key` adds the signing key (only signed requests are accepted by default).
    const deployJson = JSON.stringify({ ...made.deploy, ...(existingToken ? { token: "<the existing token>" } : {}) }, null, 4);

    console.log("");
    const save = async (what: string, content: string, def: string): Promise<string | null> => {
        const target = await ask(`Save ${what} to (empty = print here)`, def);
        if (!target) { console.log("\n" + content + "\n"); return null; }
        if (fs.existsSync(target) && !(await yes(`  ${target} exists — overwrite?`, false))) { console.log("\n" + content + "\n"); return null; }
        fs.mkdirSync(path.dirname(path.resolve(target)), { recursive: true, mode: 0o700 });
        fs.writeFileSync(target, content + "\n", { encoding: "utf-8", mode: 0o600 });
        console.log(green(`  ✓ ${path.resolve(target)}`) + dim(" (0600)"));
        return path.resolve(target);
    };
    const saved = await save("the project config for the deployer", projectJson,
        deployer ? path.join(deployer.projectsPath, `${name}.json`) : `${name}.json`);
    if (!saved || !deployer || path.dirname(saved) !== path.resolve(deployer.projectsPath))
        console.log(dim(`  → copy it to <projects_path>/${name}.json on the deployer; it is picked up without a restart.`));
    else journalNewProject(deployer.projectsPath, name, "bmfk project-config");
    if (reviewUrl && setupFile) {
        const tmp = setupFile + ".tmp";
        fs.writeFileSync(tmp, JSON.stringify({ ...setupDoc, review_url: reviewUrl }, null, 4) + "\n", { encoding: "utf-8", mode: 0o600 });
        fs.chmodSync(tmp, 0o600);
        fs.renameSync(tmp, setupFile);
        console.log(green(`  ✓ review_url set in ${setupFile}`));
    }
    await save("deploy.json for the project", deployJson, "");
    if (!existingToken) console.log(yellow("  The token is shown only here and in deploy.json — the deployer keeps its hash. Keep deploy.json out of git."));
    console.log(dim("  Then, on the machine you deploy from: npx bmfk deploy-key deploy.json — and on the deployer: npx bmfk setup-config → k (login + the printed public key)."));
    if (reviewers.length) console.log(dim("  Reviewers must be setup.json users with can_review; the deployer says at startup if anything is missing."));
}
