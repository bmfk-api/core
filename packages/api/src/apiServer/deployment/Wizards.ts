import { stdin as input } from "process";
import { palette } from "./cliCommon";
import { ask, yes } from "./cliPrompt";
import { HashPassword, ProjectToken } from "./HashPassword";
import { ProjectConfigWizard } from "./ProjectConfigWizard";
import { AccessConfigWizard } from "./AccessConfigWizard";
import { SetupConfigWizard } from "./SetupConfigWizard";
import { MigrateConfigsWizard } from "./MigrateConfigsWizard";
import { DeployKeyWizard } from "./DeployKeyWizard";
import { DeployerInit } from "./DeployerInit";
import { NginxInit } from "./NginxInit";
import { Approve } from "./Approve";
import { Encrypt2fa } from "./Encrypt2fa";

interface IWizard {
    command: string;     // the direct way to run it, shown for later
    title: string;
    what: string;
    where: string;
    run: () => Promise<void>;
}

const WIZARDS: IWizard[] = [
    { command: "bmfk deployer-init [folder]", title: "New deployer on this server",
      what: "Checks Node, systemd or pm2, the data folder and the user (warns about sudo), asks for port, folders, where projects may go (deploy roots, nginx folders, switch commands), the first users and what each may do, allowed addresses and the hub's addresses, the public https address and Telegram, then writes its settings and setup.json into ~/.bmfk/<name>, its systemd unit (started at boot, running the globally installed package, like pm2) or pm2 file, and prints the nginx block (deploys, review page, hub) and the next steps. With a folder (or one with bin/Main.js) it sets up a deployer of its own code there instead. With sudo on a fresh server it first makes the deployer's user (no sudo, linger), the deploy roots, its SSH keys, the nginx folder (root's, changed through a small script with sudo), installs @bmfk/api globally for that user and continues as it; certbot at the end.",
      where: "on the server, after npm i -g @bmfk/api, as the user it will run as (with sudo on a fresh server)",
      run: () => DeployerInit([]) },
    { command: "bmfk nginx-init", title: "nginx configs become root's",
      what: "For a server where the deployer writes the nginx configs itself (an older setup): nginx reads them as root, so whoever gets the deployer's user could become root. Makes the folder root's and gives the deployer a script that only makes a site for a domain, moves its traffic to another local port and reloads nginx.",
      where: "on the deployer server, with sudo",
      run: () => NginxInit() },
    { command: "bmfk project-config", title: "New project config for the deployer",
      what: "Asks for everything a project needs (folder, token, deploy steps, config values, blue-green, nginx, secrets file, review) and writes the deployer's project config plus a matching deploy.json. On the server the same is a form in bmfk ps monit: Projects, F7.",
      where: "anywhere; copy the config to the deployer's projects folder",
      run: () => ProjectConfigWizard() },
    { command: "bmfk setup-config [file|folder]", title: "Deployer users, rights and bounds",
      what: "Edits the deployer's setup.json from a menu: users and what each may do (deploy with a public key, review and open the hub with a password, propose and approve changes), where projects may go, allowed addresses, the hub's addresses and the review page URL.",
      where: "on the deployer server",
      run: () => SetupConfigWizard() },
    { command: "bmfk approve [folder]", title: "Approve proposals from the hub",
      what: "Shows the projects and users proposed in the hub, checks them against setup.json, and applies or declines each one; you confirm with your login (can_approve) and 2FA code. Nobody approves their own proposal.",
      where: "on the deployer server, as the deployer's user",
      run: () => Approve() },
    { command: "bmfk deploy-key [deploy.json]", title: "Signing key for deploys",
      what: "Generates an Ed25519 key pair: writes the private key into deploy.json and prints the public key for the user's public_key in the deployer's setup.json. Signed requests can't be replayed or altered.",
      where: "in the project folder you deploy from",
      run: () => DeployKeyWizard() },
    { command: "bmfk access-config [file]", title: "Monitor and documentation access",
      what: "Creates or edits an app's access.json: monitor users with roles and passwords, documentation users, the monitor's allowed addresses. Finds the file named in the project's code.",
      where: "on the app server, or in the project folder",
      run: () => AccessConfigWizard() },
    { command: "bmfk encrypt-2fa", title: "Encrypt older 2FA secrets",
      what: "New 2FA secrets are stored encrypted; those enrolled before stay as text until this. Finds the stores of this user's monitors and deployer, shows how many are left, and encrypts them: nobody enrolls again, running apps go on.",
      where: "on the server, as the user the apps run as, once all of them run this version",
      run: async () => { await Encrypt2fa([]); } },
    { command: "bmfk migrate-configs [folder] [--yes]", title: "Convert older deployer configs",
      what: "Converts setup.json and project configs to the 1.5 format (one user per person with can_deploy, can_review, hub_access; deployers and reviewers in each project) and hashes plain passwords and tokens left in them or in access.json files.",
      where: "on the deployer server, after upgrading",
      run: () => MigrateConfigsWizard() },
    { command: "bmfk project-token", title: "New project token",
      what: "Generates a random project token: the token itself for deploy.json and its hash for the project config.",
      where: "anywhere",
      run: () => ProjectToken("generate") },
    { command: "bmfk project-token --hash", title: "Hash an existing project token",
      what: "Asks for a token you already use and prints its hash for the project config.",
      where: "anywhere",
      run: () => ProjectToken("hash") },
    { command: "bmfk hash-password", title: "Hash a password",
      what: "Prints an entry with a hashed password: a monitor user for access.json, or the password of a setup.json user (review page and hub).",
      where: "anywhere",
      run: () => HashPassword() },
];

/** `bmfk wizards` — every interactive tool of the package in one list, each runnable from here. */
export async function Wizards(): Promise<void> {
    const { red, dim, bold, green } = palette();
    if (!input.isTTY) {
        console.error(red("✗ wizards is interactive — run it in a terminal. To script, call a command directly (see `bmfk` for the list)."));
        process.exit(1);
    }
    for (;;) {
        console.log(bold("\nbmfk wizards\n"));
        WIZARDS.forEach((w, i) => {
            console.log(`  ${bold(String(i + 1).padStart(2) + ")")} ${bold(w.title)}`);
            console.log(`      ${w.what}`);
            console.log(dim(`      where: ${w.where}  ·  directly: npx ${w.command}`));
        });
        console.log(`\n   ${bold("q)")} quit`);
        const choice = (await ask("\nChoose", "")).toLowerCase();
        if (choice === "q" || choice === "") return;
        const w = WIZARDS[Number(choice) - 1];
        if (!/^\d+$/.test(choice) || !w) { console.log(red("  ✗ choose a number or q")); continue; }
        console.log(green(`\n→ ${w.title}`) + dim(`  (next time: npx ${w.command})`));
        await w.run();
        if (!(await yes("\nBack to the list of wizards?", false))) return;
    }
}
