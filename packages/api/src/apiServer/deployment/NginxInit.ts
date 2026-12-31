import { stdin as input } from "process";
import { palette } from "./cliCommon";
import { askValid, yes } from "./cliPrompt";
import { nginxDirProblem, nginxHelperPath, nginxInclude, nginxSteps, nginxTakeover } from "./NginxRoot";
import { findBin, passwd, runSteps, showStep, userNameProblem } from "./ServerPrep";

/**
 * `sudo npx @bmfk/api nginx-init`: for a server whose deployer writes the nginx configs itself (an older setup, or one
 * made by hand). The folder becomes root's and the deployer gets root's helper script, as deployer-init does it now.
 */
export async function NginxInit(): Promise<void> {
    const { red, green, yellow, dim, bold } = palette();
    const stop = (text: string): never => { console.error(red(`✗ ${text}`)); process.exit(1); };
    console.log(bold("\nbmfk nginx-init — the nginx configs of the projects become root's\n"));
    if (process.platform !== "linux" || process.getuid?.() !== 0) stop("run it on the deployer's Linux server, with sudo: sudo npx @bmfk/api nginx-init");
    if (!input.isTTY) stop("nginx-init is interactive — run it in a terminal.");
    const [nginx, systemctl, sudo, visudo] = ["nginx", "systemctl", "sudo", "visudo"].map(findBin);
    if (!nginx || !systemctl || !sudo || !visudo) return stop("nginx, systemctl, sudo and visudo are needed");

    console.log(dim("  nginx reads its configs as root. Whoever can write one and have it loaded can become root, and every project"));
    console.log(dim("  runs as the deployer's user. So the configs become root's, and the deployer changes them only through a script"));
    console.log(dim("  of root's: a site for a domain, the local port its traffic goes to, a reload. Nothing is moved or reworded.\n"));
    const user = await askValid("  the deployer's user", "bmfk", v => userNameProblem(v) ?? (passwd(v) ? null : "there is no such user here"));
    const dir = await askValid("  the folder of its nginx configs (nginx_dirs in setup.json)", "/etc/nginx/node-projects", v => nginxDirProblem(v));
    const root = { user, dir, nginx, systemctl };
    const steps = nginxSteps(root, nginxInclude(nginx, dir, s => console.log(yellow(`  ! ${s}`))));

    const notice = nginxTakeover(dir, user);
    notice.forEach(l => console.log(yellow(`  ! ${l}`)));
    console.log(bold("\nAs root"));
    steps.forEach(s => console.log("  " + showStep(s)));
    if (!(await yes("\nDo it?", !notice.length))) return;

    const failed = runSteps(steps, line => console.log(dim("  " + line))) ?? nginxDirProblem(dir);
    if (failed) stop(failed);
    console.log(green(`\n✓ Done. The deployer uses ${nginxHelperPath(user)} from the next deploy or switch on; no restart is needed.`));
    console.log(dim(`  A site is edited with sudo from now on: sudo nano ${dir}/<project>.server.conf && sudo nginx -t && sudo systemctl reload nginx`));
    console.log(dim(`  Look for older sudo rules of ${user} that are wider than needed: sudo -l -U ${user}\n`));
}
