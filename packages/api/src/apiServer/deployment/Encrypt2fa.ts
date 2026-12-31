import fs from "fs";
import path from "path";
import { stdin as input } from "process";
import { AppData } from "../helper/AppDataPath";
import { convertTotpStore, TOTP_KEY_FILE_ENV, TotpVault } from "../helper/TotpVault";
import { DeployerTotp } from "../review/DeployerTotp";
import { palette } from "./cliCommon";
import { yes } from "./cliPrompt";
import { findDeployer } from "./DeployerInit";
import { globalDeployers } from "./Update";

/** The 2FA stores of this user: the monitor's of every app in the data folder, and the deployers'. */
export function totpStores(root = AppData.root()): string[] {
    let apps: string[] = [];
    try { apps = fs.readdirSync(root).map(n => path.join(root, n, "monitor-2fa.json")); } catch { }
    const projects = [...globalDeployers(root).map(d => d.projects_path), findDeployer(path.resolve("."))?.projectsPath];
    const deployers = projects.filter((p): p is string => !!p).map(p => new DeployerTotp(path.join(p, ".review")).file);
    return [...new Set([...apps, ...deployers].map(f => path.resolve(f)))].filter(f => fs.existsSync(f));
}

/**
 * `bmfk encrypt-2fa [file…] [--decrypt] [--yes]`: encrypts the 2FA secrets that were enrolled before they were stored
 * encrypted. Nobody enrolls again and running apps go on; --decrypt is the way back to an older version.
 */
export async function Encrypt2fa(args: string[]): Promise<number> {
    const { red, green, yellow, dim, bold } = palette();
    const flags = args.filter(a => a.startsWith("-"));
    if (flags.some(f => !["--decrypt", "--yes", "-y"].includes(f))) {
        console.error("Usage: bmfk encrypt-2fa [file…] [--decrypt] [--yes]");
        return 1;
    }
    const to = flags.includes("--decrypt") ? "plain" : "encrypted";
    const verb = to === "plain" ? "decrypt" : "encrypt";
    const named = args.filter(a => !a.startsWith("-")).map(f => path.resolve(f));
    const files = named.length ? named : totpStores();
    if (!files.length) {
        console.log(`No 2FA stores in ${AppData.root()}. Name the file if it is elsewhere (monitorAuthDir, monitorAuthFile): npx bmfk encrypt-2fa <file>`);
        return 0;
    }

    console.log(bold(`\nThe 2FA secrets on disk\n`));
    let failed = false;
    const todo: string[] = [];
    for (const file of files) {
        try {
            // Written by someone else, the file would no longer be readable for the app.
            const uid = fs.statSync(file).uid, me = process.getuid?.();
            if (me !== undefined && uid !== me) throw new Error(`it belongs to another user (uid ${uid}) — run this as that user: bmfk --as <user> encrypt-2fa`);
            const { total, changed } = convertTotpStore(file, to, false);
            console.log(`  ${file}`);
            console.log(dim(`      ${total} secret(s), ${changed ? `${changed} to ${verb}` : "nothing to do"}; key: ${new TotpVault(file).keyFile}`));
            if (changed) todo.push(file);
        } catch (e: any) {
            failed = true;
            console.error(red(`  ✗ ${file}: ${e?.message ?? e}`));
        }
    }
    if (!todo.length) return failed ? 1 : 0;

    console.log("");
    if (to === "encrypted")
        console.log(yellow("  ! Every app (both blue-green slots) and deployer that reads these files has to run this version of @bmfk/api or a later one:"
            + "\n    an older one can't read encrypted secrets and refuses the sign-in."));
    if (!process.env[TOTP_KEY_FILE_ENV])
        console.log(dim(`  An app that gets ${TOTP_KEY_FILE_ENV} (systemd.env in its project config) needs the same variable here.`));
    if (!flags.includes("--yes") && !flags.includes("-y")) {
        if (!input.isTTY) { console.error(red("✗ add --yes to do it without a terminal")); return 1; }
        if (!(await yes(`\n${to === "plain" ? "Decrypt" : "Encrypt"} them?`, false))) return 1;
    }
    for (const file of todo) {
        try {
            const { changed } = convertTotpStore(file, to, true);
            console.log(green(`  ✓ ${file}: ${changed} ${verb}ed`));
        } catch (e: any) {
            failed = true;
            console.error(red(`  ✗ ${file}: ${e?.message ?? e} — left as it was`));
        }
    }
    if (to === "encrypted") {
        console.log(dim(`\n  Without the key nobody can sign in with 2FA: back it up, but not together with the store — with both, the secrets are open.`));
        console.log(dim(`  Older backups of these files still hold the secrets as text.\n`));
    }
    return failed ? 1 : 0;
}
