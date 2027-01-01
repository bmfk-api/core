import fs from "fs";
import path from "path";
import { stdin as input } from "process";
import { Validator } from "../helper/Validator";
import { MonitorAuth } from "../monitor/MonitorAuth";
import { DeployerTotp } from "../review/DeployerTotp";
import { SETUP_MODEL } from "./DeployerService";
import { PROJECT_CONFIG_MODEL } from "./ConfigService";
import { ISetupUser, oldSetupFormat, userProblems } from "./ConfigRules";
import { projectBoundsProblems } from "./DeployBounds";
import { DeployLog } from "./DeployLog";
import { IProposal, Proposals } from "./Proposals";
import { findDeployer } from "./DeployerInit";
import { deployerDirs } from "./ProjectFiles";
import { askHidden, askEnrollMinutes } from "./HashPassword";
import { enrollUntil } from "../helper/EnrollWindow";
import { palette, fmtDate } from "./cliCommon";
import { ask, askValid } from "./cliPrompt";

const readJson = (file: string): any => { try { return JSON.parse(fs.readFileSync(file, "utf-8")); } catch { return null; } };
const writeJson = (file: string, doc: unknown) => {
    const tmp = file + ".tmp";
    fs.writeFileSync(tmp, JSON.stringify(doc, null, 4) + "\n", { encoding: "utf-8", mode: 0o600 });
    fs.chmodSync(tmp, 0o600);
    fs.renameSync(tmp, file);
};

/** What keeps a proposal from being applied now, against the files as they are. */
export async function proposalProblems(p: IProposal, setup: any, projectsPath: string, deployerDirs: string[]): Promise<string[]> {
    const users: ISetupUser[] = Array.isArray(setup?.users) ? setup.users : [];
    if (p.kind === "user") {
        const u = p.user;
        if (!u?.login) return ["no user in the proposal"];
        const current = users.find(x => x.login === u.login);
        return userProblems([{ ...(current ?? {}), ...u }]);
    }
    const cfg = p.project;
    if (!cfg?.name) return ["no project in the proposal"];
    const out: string[] = [];
    if (fs.existsSync(path.join(projectsPath, `${cfg.name}.json`))) out.push(`"${cfg.name}" already exists on this deployer`);
    const errors = await Validator.validateStructure(PROJECT_CONFIG_MODEL, structuredClone(cfg));
    if (errors?.length) out.push(...errors);
    const others = fs.readdirSync(projectsPath).filter(n => n.endsWith(".json")).map(n => readJson(path.join(projectsPath, n))).filter(c => c?.name);
    out.push(...projectBoundsProblems(cfg, setup, others, deployerDirs));
    const can = (flag: keyof ISetupUser) => new Set(users.filter(u => u?.[flag]).map(u => u.login));
    const deployers = can("can_deploy"), reviewers = can("can_review");
    for (const d of cfg.deployers ?? []) if (!deployers.has(d)) out.push(`deployer "${d}" is not a setup.json user with can_deploy`);
    for (const r of cfg.reviewers ?? []) if (!reviewers.has(r)) out.push(`reviewer "${r}" is not a setup.json user with can_review`);
    return out;
}

/**
 * `bmfk approve [folder]` — the changes proposed in the deployer's hub, approved or declined on the
 * server by a setup.json user with can_approve, confirmed with their own 2FA code (the hub's and the
 * review page's). Nobody approves their own proposal. Every decision goes to the deploy journal.
 */
export async function Approve(folder?: string): Promise<void> {
    const { red, green, yellow, dim, bold } = palette();
    if (!input.isTTY) {
        console.error(red("✗ approve is interactive — it asks for a 2FA code."));
        process.exit(1);
    }
    const deployer = findDeployer(path.resolve(folder ?? "."));
    if (!deployer) {
        console.error(red("✗ No deployer found: run it as the deployer's user (its ~/.bmfk/<name>/deployer.json), or in a deployer folder with bin/Main.js."));
        process.exit(1);
    }
    const setupFile = path.join(deployer.setupPath, "setup.json");
    const ownDirs = deployerDirs(deployer, path.resolve(folder ?? "."));
    const proposals = new Proposals(path.join(deployer.projectsPath, ".pending"));
    const journal = new DeployLog(path.join(deployer.projectsPath, ".audit"));

    let waiting = proposals.list();
    console.log(bold("\nProposals from the hub") + dim(`  (${path.join(deployer.projectsPath, ".pending")})`));
    if (!waiting.length) { console.log(green("  Nothing waits for approval.\n")); return; }

    // Who decides: a user with can_approve, with their 2FA.
    let setup = readJson(setupFile);
    if (!setup || oldSetupFormat(setup)) {
        console.error(red(`✗ ${setupFile} can't be read, or is in the format before 1.5 — npx bmfk migrate-configs first.`));
        process.exit(1);
    }
    const approvers = (setup.users ?? []).filter((u: ISetupUser) => u?.can_approve).map((u: ISetupUser) => u.login);
    if (!approvers.length) {
        console.error(red("✗ Nobody in setup.json has can_approve. Give it to the people who approve (npx bmfk setup-config → 2), then run this again."));
        process.exit(1);
    }
    const login = await askValid("Your login (can_approve)", "", v => approvers.includes(v) ? null : "not a setup.json user with can_approve");
    const totp = new DeployerTotp(path.join(deployer.projectsPath, ".review"));
    let secret: string | null;
    try { secret = totp.secretFor(login); } catch (e: any) { console.error(red(`✗ ${e?.message ?? e}`)); process.exit(1); }
    if (!secret) {
        console.error(red(`✗ "${login}" has no 2FA yet: sign in to the hub or the review page once to set it up.`));
        process.exit(1);
    }
    for (let i = 0; ; i++) {
        const err = totp.verify(login, secret!, (await askHidden("2FA code: ")).trim());
        if (!err) break;
        console.log(red(`  ✗ ${err}`));
        if (i === 2) process.exit(1);
    }

    for (;;) {
        waiting = proposals.list();
        if (!waiting.length) { console.log(green("\n✓ Nothing more waits for approval.\n")); return; }
        console.log("");
        waiting.forEach((p, i) => console.log(`  ${i + 1}) ${p.kind === "project" ? `new project ${bold(String(p.project?.name))}` : `user ${bold(String(p.user?.login))}`}`
            + dim(`  by ${p.by}${p.ip ? " from " + p.ip : ""}, ${fmtDate(p.createdAt)}`)));
        const pick = await askValid("Which (number, empty = quit)", "", v => !v || (/^\d+$/.test(v) && waiting[+v - 1]) ? null : "a number from the list");
        if (!pick) return;
        const p = waiting[+pick - 1];
        setup = readJson(setupFile);

        console.log("");
        if (p.kind === "project") {
            console.log(JSON.stringify({ ...p.project, token: "(hash)" }, null, 2).split("\n").map(l => "  " + l).join("\n"));
        } else {
            const current = (setup?.users ?? []).find((u: ISetupUser) => u.login === p.user!.login);
            console.log(current ? `  change of "${p.user!.login}":` : `  new user "${p.user!.login}":`);
            for (const [k, v] of Object.entries(p.user!)) {
                if (k === "login") continue;
                const shown = k === "password" ? "(a new password hash)" : JSON.stringify(v);
                const was = current && k in current ? (k === "password" ? "(hash)" : JSON.stringify((current as any)[k])) : "—";
                console.log(`    ${k.padEnd(12)} ${current ? `${was} → ` : ""}${shown}`);
            }
        }
        const problems = await proposalProblems(p, setup, deployer.projectsPath, ownDirs);
        for (const x of problems) console.log(red(`  ✗ ${x}`));
        const own = p.by === login;
        if (own) console.log(yellow("  ! your own proposal — someone else with can_approve has to decide on it"));
        const self = !own && p.kind === "user" && p.user!.login === login;
        if (self) console.log(yellow("  ! a change of your own user — someone else with can_approve has to decide on it"));
        if (p.kind === "user" && (p.user!.can_admin || p.user!.can_approve))
            console.log(yellow(`  ! gives ${[p.user!.can_admin && "can_admin (proposals in the hub)", p.user!.can_approve && "can_approve (approves here)"].filter(Boolean).join(" and ")}`));

        const choice = (await ask(own || self ? "d) decline (withdraw), s) skip" : problems.length ? "d) decline, s) skip" : "a) approve, d) decline, s) skip", "s")).toLowerCase();
        const what = p.kind === "project" ? `new project "${p.project!.name}"` : `user "${p.user!.login}"`;
        const record = (result: "accepted" | "declined") => journal.add({ project: p.kind === "project" ? String(p.project!.name) : "setup.json",
            action: "config", result, user: login, detail: `${what} proposed by ${p.by}${p.ip ? " from " + p.ip : ""} (${p.id})` });
        if (choice === "d") {
            proposals.remove(p.id);
            record("declined");
            console.log(green(`  ✓ declined: ${what}`));
            continue;
        }
        if (choice !== "a" || own || self || problems.length) continue;

        if (p.kind === "project") {
            const cfg = structuredClone(p.project!);
            const empty = Object.entries(cfg.config ?? {}).filter(([, v]) => v === "").map(([k]) => k);
            if (empty.length) console.log(dim("  Config values (hidden; empty = fill in the file later):"));
            for (const k of empty) cfg.config[k] = await askHidden(`    ${k}: `);
            const file = path.join(deployer.projectsPath, `${cfg.name}.json`);
            if (fs.existsSync(file)) { console.log(red(`  ✗ ${file} appeared meanwhile — not overwritten`)); continue; }
            writeJson(file, cfg);
            console.log(green(`  ✓ ${file}`) + dim(" (0600) — the deployer picks it up within a second"));
        } else {
            const doc = readJson(setupFile);
            const users: ISetupUser[] = Array.isArray(doc?.users) ? doc.users : [];
            const i = users.findIndex(u => u.login === p.user!.login);
            const { enroll_until: _proposed, ...proposed } = p.user!;
            const next: ISetupUser = { ...(i >= 0 ? users[i] : {}), ...proposed };
            for (const k of ["can_admin", "can_approve"] as const) if (!next[k]) delete next[k];
            // A new hub user, or a new password: the 2FA set-up window starts now (PCI DSS 8.3.3).
            if (next.hub_access && (i < 0 || proposed.password || !users[i].hub_access)) {
                next.enroll_until = enrollUntil(await askEnrollMinutes(next.login));
                console.log(dim(`  ${next.login} may set up 2FA in the hub until ${new Date(next.enroll_until).toLocaleTimeString()}`));
            }
            if (i >= 0) users[i] = next; else users.push(next);
            doc.users = users;
            const errors = await Validator.validateStructure(SETUP_MODEL, structuredClone(doc));
            if (errors?.length) { console.log(red(`  ✗ not applied — the deployer would refuse it: ${errors.join("; ")}`)); continue; }
            writeJson(setupFile, doc);
            console.log(green(`  ✓ ${setupFile}`) + dim(" — the deployer re-reads it on change"));
        }
        proposals.remove(p.id);
        record("accepted");
    }
}
