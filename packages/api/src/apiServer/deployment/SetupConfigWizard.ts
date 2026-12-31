import fs from "fs";
import path from "path";
import { stdin as input } from "process";
import { PasswordHash } from "../helper/PasswordHash";
import { IpAllowList } from "../helper/IpAllowList";
import { Validator } from "../helper/Validator";
import { MonitorAuth } from "../monitor/MonitorAuth";
import { SETUP_MODEL } from "./DeployerService";
import { askHidden, askEnrollMinutes, askPasswordHash } from "./HashPassword";
import { enrollUntil, enrollWindowShown } from "../helper/EnrollWindow";
import { palette } from "./cliCommon";
import { ask, askValid, yes, list } from "./cliPrompt";
import { findDeployer } from "./DeployerInit";
import { ED25519_PUBLIC_KEY, ISetupUser, oldSetupFormat, userProblems } from "./ConfigRules";
import { boundsProblems } from "./DeployBounds";

/**
 * `bmfk setup-config [file|folder]` — edits the deployer's setup.json from a menu: one user per person
 * and what they may do (deploy with a public key; review and open the hub with a password and 2FA),
 * allowed_ips, hub_allowed_ips and review_url. The deployer re-reads the file on change. Nothing is
 * written until "save", and the result is checked against the deployer's own schema.
 */
export async function SetupConfigWizard(target?: string): Promise<void> {
    const { red, green, yellow, dim, bold } = palette();
    if (!input.isTTY) {
        console.error(red("✗ setup-config needs an interactive terminal — it asks for passwords."));
        process.exit(1);
    }

    let file = target ?? (["setup.json", "projects/setup.json"].find(f => fs.existsSync(f)) ?? "");
    if (target && fs.existsSync(target) && fs.statSync(target).isDirectory()) file = path.join(target, "setup.json");
    const deployer = !file ? findDeployer(process.cwd()) : null;
    console.log(bold("\nDeployer setup.json") + dim("  (the deployer re-reads it on change)"));
    file = path.resolve(file || await ask("File", deployer ? path.join(deployer.setupPath, "setup.json") : "setup.json"));

    let doc: any = { users: [] };
    if (fs.existsSync(file)) {
        try { doc = JSON.parse(fs.readFileSync(file, "utf-8") || "{}"); }
        catch (e: any) { console.error(red(`✗ ${file} is not valid JSON (${e?.message ?? e}).`)); process.exit(1); }
        console.log(dim(`  Loaded ${file}`));
    } else {
        console.log(dim(`  New file: ${file}`));
    }
    const old = oldSetupFormat(doc);
    if (old) {
        console.error(red(`✗ ${file} is in the format before 1.5 (${old}).`));
        console.error(`  Convert it together with the project configs: ${bold(`npx bmfk migrate-configs ${path.dirname(file)}`)}`);
        process.exit(1);
    }
    doc.users = Array.isArray(doc.users) ? doc.users : [];
    let changed = false;

    const yesNo = (v: unknown) => v ? green("yes") : dim("—");
    const show = () => {
        console.log("\n" + bold("Users") + dim("  (deploy: public_key, deploy.json signs with the private one; review and hub: password + 2FA)"));
        if (!doc.users.length) console.log(red("  none — nobody can deploy, review or open the hub"));
        else console.log(dim(`  ${"login".padEnd(20)} ${"deploy".padEnd(8)} ${"review".padEnd(8)} ${"hub".padEnd(6)} password  email`));
        for (const u of doc.users as ISetupUser[]) {
            const pw = !u.password ? dim("—       ") : PasswordHash.isHash(u.password) ? dim("hashed  ") : red("PLAIN   ");
            const extra = [u.can_admin && "admin", u.can_approve && "approve"].filter(Boolean).join(", ");
            const window = u.hub_access ? enrollWindowShown(u.enroll_until) : null;
            console.log(`  ${String(u.login).padEnd(20)} ${(u.can_deploy ? (u.public_key ? green("yes") : red("no key")) : dim("—")).padEnd(17)} ${yesNo(u.can_review).padEnd(17)} ${yesNo(u.hub_access).padEnd(15)} ${pw}  ${u.email ?? ""}${extra ? "  " + yellow(extra) : ""}${window ? "  " + yellow(window) : ""}`);
        }
        for (const p of userProblems(doc.users)) console.log(yellow(`  ⚠ ${p}`));
        const shown = (v: unknown, none: string) => Array.isArray(v) && v.length ? v.join(", ") : none;
        console.log(bold("Deploy roots") + "       " + shown(doc.deploy_roots, red("not set — required, the deployer doesn't start without them")));
        console.log(bold("nginx folders") + "      " + shown(doc.nginx_dirs, dim("none")));
        console.log(bold("Secrets roots") + "      " + shown(doc.secrets_roots, dim("none — the data folder only")));
        console.log(bold("Switch commands") + "    " + shown(doc.switch_commands, dim("none")));
        for (const p of boundsProblems(doc)) console.log(red(`  ✗ ${p}`));
        console.log(bold("Allowed addresses") + "  " + (doc.allowed_ips?.length ? doc.allowed_ips.join(", ") : dim("any address")));
        console.log(bold("Hub addresses") + "      " + (doc.hub_allowed_ips?.length ? doc.hub_allowed_ips.join(", ") : dim("as allowed addresses")));
        console.log(bold("Review page URL") + "    " + (doc.review_url || dim("not set")));
    };

    const user = (login: string): ISetupUser | undefined => doc.users.find((u: any) => u.login === login);

    async function password(question: string): Promise<string> {
        for (;;) {
            const p1 = await askHidden(`  ${question} (hidden, 12+ characters): `);
            const policy = MonitorAuth.passwordPolicyError(p1);
            if (policy) { console.log(red(`  ✗ ${policy}`)); continue; }
            const p2 = await askHidden("  repeat: ");
            if (p1 !== p2) { console.log(red("  ✗ passwords do not match")); continue; }
            return p1;
        }
    }
    const validLogin = (v: string) => /^[A-Za-z0-9._@-]{1,64}$/.test(v) ? null : "letters, digits, '.', '_', '-', '@' only";
    const validEmail = (v: string) => /^[^\s@]+@[^\s@]+$/.test(v) ? null : "an email address";
    const publicKey = () => {
        console.log(dim("  The key is made on the machine that deploys: npx bmfk deploy-key deploy.json — it prints the public key."));
        return askValid("  public key (base64, MCowBQYDK2VwAyEA…)", "", v => ED25519_PUBLIC_KEY.test(v) ? null : "not an Ed25519 public key — paste what deploy-key printed");
    };
    // Asks for what the user's rights need and they don't have yet: a key, an email, a password.
    const complete = async (u: ISetupUser) => {
        if (u.can_deploy && !u.public_key) u.public_key = await publicKey();
        if (u.can_review && !u.email) u.email = await askValid("  email (gets the review links)", "", validEmail);
        if ((u.can_review || u.hub_access || u.can_approve) && !u.password)
            u.password = await askPasswordHash(u.login, u.can_review ? "the review page and the hub" : "the hub");
        if (u.can_review || u.hub_access || u.can_approve) console.log(dim("  2FA is set up at the first sign-in (a review link, or the hub within its window); the same code works for both and for bmfk approve."));
    };
    const rights = async (u: ISetupUser) => {
        u.can_deploy = await yes("  may deploy (projects that list them in \"deployers\")?", !!u.can_deploy);
        u.can_review = await yes("  may review deploys (projects that list them in \"reviewers\")?", !!u.can_review);
        u.hub_access = await yes("  may open the hub (every project, its monitor as admin)?", !!u.hub_access);
        if (u.hub_access) u.can_admin = await yes("  may propose projects and users in the hub (can_admin)?", !!u.can_admin) || undefined;
        u.can_approve = await yes("  may approve proposals on this server (can_approve: bmfk approve with 2FA)?", !!u.can_approve) || undefined;
        if (!u.hub_access) delete u.can_admin;
    };

    const actions: Record<string, { title: string, run: () => Promise<void> }> = {
        "1": { title: "add a user", run: async () => {
            const login = await askValid("  login", "", v => !v ? "required" : user(v) ? "already exists" : validLogin(v));
            const u: ISetupUser = { login };
            await rights(u);
            if (!u.can_deploy && !u.can_review && !u.hub_access && !u.can_approve) { console.log(yellow("  nothing to do for them — not added")); return; }
            await complete(u);
            const enroll_until = u.hub_access ? enrollUntil(await askEnrollMinutes(login)) : undefined;
            doc.users.push({ login: u.login, ...(u.public_key ? { public_key: u.public_key } : {}), ...(u.password ? { password: u.password } : {}),
                ...(u.email ? { email: u.email } : {}), can_deploy: !!u.can_deploy, can_review: !!u.can_review, hub_access: !!u.hub_access,
                ...(u.can_admin ? { can_admin: true } : {}), ...(u.can_approve ? { can_approve: true } : {}), ...(enroll_until ? { enroll_until } : {}) });
            console.log(green(`  ✓ ${login} added`) + (u.can_deploy ? dim(` — list them in "deployers" of their projects (npx bmfk project-config)`) : ""));
            changed = true;
        }},
        "2": { title: "change what a user may do", run: async () => {
            const u = user(await askValid("  login", "", v => user(v) ? null : "no such user"))!;
            const hadHub = !!u.hub_access;
            await rights(u);
            await complete(u);
            if (u.hub_access && !hadHub) u.enroll_until = enrollUntil(await askEnrollMinutes(u.login));
            console.log(green(`  ✓ ${u.login} updated`));
            changed = true;
        }},
        "k": { title: "set a user's public key (a new deploy key)", run: async () => {
            const u = user(await askValid("  login", "", v => user(v) ? null : "no such user — add them with 1"))!;
            u.public_key = await publicKey();
            if (!u.can_deploy && await yes(`  ${u.login} may not deploy yet — allow it?`, true)) u.can_deploy = true;
            console.log(green(`  ✓ ${u.login} signs deploys with the new key`) + dim(" — the old private key stops working"));
            changed = true;
        }},
        "p": { title: "set a user's password (review page and hub)", run: async () => {
            const u = user(await askValid("  login", "", v => user(v) ? null : "no such user"))!;
            u.password = await askPasswordHash(u.login, "the review page and the hub");
            console.log(green(`  ✓ password of ${u.login} changed`));
            changed = true;
        }},
        "t": { title: "open 2FA set-up in the hub for a user (new user, lost phone)", run: async () => {
            const u = user(await askValid("  login", "", v => !user(v) ? "no such user" : !user(v)!.hub_access ? "they may not open the hub" : null))!;
            console.log(dim(`  Confirm who is asking first. If ${u.login} already has 2FA, remove their entry from .review/reviewers-2fa.json too (that resets it).`));
            u.enroll_until = enrollUntil(await askEnrollMinutes(u.login));
            console.log(green(`  ✓ ${u.login} may set up 2FA in the hub until ${new Date(u.enroll_until).toLocaleTimeString()}`));
            changed = true;
        }},
        "e": { title: "set a user's email (review links)", run: async () => {
            const u = user(await askValid("  login", "", v => user(v) ? null : "no such user"))!;
            u.email = await askValid("  email", u.email ?? "", validEmail);
            changed = true;
        }},
        "3": { title: "rename a user", run: async () => {
            const u = user(await askValid("  current login", "", v => user(v) ? null : "no such user"))!;
            const login = await askValid("  new login", "", v => !v ? "required" : user(v) ? "already exists" : validLogin(v));
            console.log(yellow(`  ⚠ Change "${u.login}" to "${login}" in the projects' deployers and reviewers, and "username" in their deploy.json.`));
            if (u.password) console.log(yellow("  ⚠ 2FA and passkeys are kept per login: they are set up again at the next sign-in."));
            u.login = login;
            console.log(green(`  ✓ renamed to ${login}`));
            changed = true;
        }},
        "4": { title: "remove a user", run: async () => {
            const login = await askValid("  login", "", v => user(v) ? null : "no such user");
            if (!(await yes(`  remove ${login}? They can no longer deploy, review or open the hub`, false))) return;
            doc.users = doc.users.filter((u: any) => u.login !== login);
            console.log(green(`  ✓ ${login} removed`));
            changed = true;
        }},
        "8": { title: "set allowed addresses", run: async () => {
            const v = await askValid("  IPs and subnets, comma-separated (empty = any address)", (doc.allowed_ips ?? []).join(", "),
                x => IpAllowList.build(list(x)).error ?? null);
            const ips = list(v);
            if (ips.length) doc.allowed_ips = ips; else delete doc.allowed_ips;
            if (ips.includes("127.0.0.1") || ips.includes("::1"))
                console.log(yellow("  ⚠ Behind a proxy on this host, loopback lets every request through — use the clients' real addresses."));
            changed = true;
        }},
        "h": { title: "set the hub's addresses (who may open the hub)", run: async () => {
            const v = await askValid("  IPs and subnets, comma-separated (empty = the allowed addresses)", (doc.hub_allowed_ips ?? []).join(", "),
                x => IpAllowList.build(list(x)).error ?? null);
            const ips = list(v);
            if (ips.length) doc.hub_allowed_ips = ips; else delete doc.hub_allowed_ips;
            changed = true;
        }},
        "9": { title: "set the review page URL", run: async () => {
            const v = await askValid("  URL (empty = none)", doc.review_url ?? "", x => !x || /^https?:\/\/\S+$/.test(x) ? null : "an http(s) URL");
            if (v) doc.review_url = v; else delete doc.review_url;
            changed = true;
        }},
        "b": { title: "set where projects may go (deploy roots, nginx folders, secrets roots, switch commands)", run: async () => {
            const setList = async (key: string, question: string, sep: RegExp) => {
                const v = await askValid(question, (doc[key] ?? []).join(key === "switch_commands" ? "; " : ", "), x => {
                    const items = x.split(sep).map(s => s.trim()).filter(Boolean);
                    if (key === "deploy_roots" && !items.length) return "required — the deployer doesn't start without them";
                    return boundsProblems({ [key]: items } as any)[0] ?? null;
                });
                const items = v.split(sep).map(s => s.trim()).filter(Boolean);
                if (items.length) doc[key] = items; else delete doc[key];
            };
            await setList("deploy_roots", "  deploy roots — project folders go inside these (comma-separated, e.g. /var/node, /var/www)", /,/);
            await setList("nginx_dirs", "  nginx folders the deployer may write to (empty = none)", /,/);
            await setList("secrets_roots", "  folders for secrets files outside the data folder (empty = none)", /,/);
            await setList("switch_commands", "  commands allowed after a blue-green switch, separated by ';' (e.g. /usr/bin/sudo -n /usr/bin/systemctl reload nginx)", /;/);
            changed = true;
        }},
    };

    for (;;) {
        show();
        console.log("\n" + Object.entries(actions).map(([k, a]) => `  ${k}) ${a.title}`).join("\n") + `\n  s) save and exit\n  q) quit without saving`);
        const choice = (await ask("Choose", "")).toLowerCase();
        if (choice === "q") {
            if (changed && !(await yes("Discard the changes?", false))) continue;
            return;
        }
        if (choice === "s") {
            const out = { ...doc };
            if (!out.users.length) delete out.users;
            const errors = await Validator.validateStructure(SETUP_MODEL, out);
            if (errors && errors.length) { console.log(red(`  ✗ Not saved — the deployer would refuse it: ${errors.join("; ")}`)); continue; }
            fs.mkdirSync(path.dirname(file), { recursive: true });
            const tmp = file + ".tmp";
            fs.writeFileSync(tmp, JSON.stringify(out, null, 4) + "\n", { encoding: "utf-8", mode: 0o600 });
            fs.chmodSync(tmp, 0o600);
            fs.renameSync(tmp, file);
            console.log(green(`✓ Saved ${file}`) + dim(" (0600) — a running deployer picks it up within a second"));
            return;
        }
        const action = actions[choice];
        if (!action) { console.log(red("  ✗ choose a number, s or q")); continue; }
        await action.run();
    }
}
