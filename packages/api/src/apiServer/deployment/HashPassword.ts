import crypto from "crypto";
import { createInterface } from "readline/promises";
import { stdin as input, stdout as output } from "process";
import { PasswordHash } from "../helper/PasswordHash";
import { MonitorAuth } from "../monitor/MonitorAuth";
import { palette } from "./cliCommon";
import { askValid } from "./cliPrompt";
import { ENROLL_MINUTES_DEFAULT, ENROLL_MINUTES_MAX } from "../helper/EnrollWindow";

// Read a line with the terminal in raw mode and nothing echoed. Done by hand on purpose: muting
// readline's output relies on its internals, which differ between Node versions — in Node 21 the
// old trick silently stopped working and the password showed on screen. No readline interface may
// be open meanwhile, or it would echo the keystrokes itself.
export function askHidden(question: string): Promise<string> {
    return new Promise(resolve => {
        // Echo goes off BEFORE the prompt appears: input that arrives right after it (a paste,
        // a script) would otherwise be echoed by the terminal while it is still in cooked mode.
        const wasRaw = !!input.isRaw;
        input.setRawMode(true);
        output.write(question);
        input.setEncoding("utf8");
        input.resume();
        let value = "";
        const finish = () => {
            input.removeListener("data", onData);
            input.setRawMode(wasRaw);
            input.pause();
            output.write("\n");
        };
        const onData = (chunk: string) => {
            for (const ch of chunk) {
                if (ch === "\r" || ch === "\n" || ch === "\u0004") { finish(); resolve(value); return; }
                if (ch === "\u0003") { finish(); process.exit(130); }                 // Ctrl-C
                if (ch === "\u007f" || ch === "\b") { value = value.slice(0, -1); continue; } // Backspace
                if (ch >= " ") value += ch;
            }
        };
        input.on("data", onData);
    });
}

/**
 * Produces a salted scrypt hash to put in a config instead of a plain password: a monitor user in
 * access.json, or the password of a deployer setup.json user (review page and hub).
 * Interactive only: a password passed as an argument would end up in shell history and `ps`.
 */
export async function HashPassword(): Promise<void> {
    const { red, green, dim, bold } = palette();
    if (!input.isTTY) {
        console.error(red("✗ hash-password needs an interactive terminal — the password is never accepted as an argument."));
        process.exit(1);
    }

    console.log(bold("\nHash a password") + dim("  (access.json monitor users, setup.json users)"));
    // The login is fine to echo; the interface is closed before any password prompt.
    const rl = createInterface({ input, output });
    let login: string;
    try { login = (await rl.question("Login: ")).trim(); }
    finally { rl.close(); }
    if (!login) { console.error(red("✗ Login is required.")); process.exit(1); }

    {
        const pass1 = await askHidden("Password: ");
        const policy = MonitorAuth.passwordPolicyError(pass1);
        if (policy) { console.error(red(`✗ ${policy}.`)); process.exit(1); }
        const pass2 = await askHidden("Repeat password: ");
        if (pass1 !== pass2) { console.error(red("✗ Passwords do not match.")); process.exit(1); }

        const hash = await PasswordHash.hash(pass1);

        console.log("");
        console.log(green(bold("✓ Put this in the config instead of the plain password:")));
        console.log(`\n  { "login": ${JSON.stringify(login)}, "password": ${JSON.stringify(hash)} }\n`);
        console.log(dim("  The hash is salted — running this again for the same password gives a different, equally valid hash."));
        console.log(dim("  Send the hash (never the password) to the administrator who adds you; they confirm it came from you."));
    }
}

/**
 * A password for someone else's account, as a hash. Best (PCI DSS 8.3.3, 8.3.5): they run `npx bmfk hash-password`
 * and send the hash — the password never leaves them; the administrator confirms the hash came from that person.
 * Typing the password here is the fallback.
 */
export async function askPasswordHash(login: string, purpose: string): Promise<string> {
    const { red, dim } = palette();
    console.log(dim(`  ${login} makes the hash themselves: npx bmfk hash-password (the password never leaves them). Confirm it came from them.`));
    const pasted = await askValid(`  hash from ${login} for ${purpose} (scrypt$…; empty = type the password here)`, "",
        v => !v || PasswordHash.isHash(v) ? null : "not a hash from npx bmfk hash-password");
    if (pasted) return pasted;
    for (;;) {
        const p1 = await askHidden(`  password for ${login} (hidden, 12+ characters): `);
        const policy = MonitorAuth.passwordPolicyError(p1);
        if (policy) { console.log(red(`  ✗ ${policy}`)); continue; }
        if (p1 !== await askHidden("  repeat: ")) { console.log(red("  ✗ passwords do not match")); continue; }
        return PasswordHash.hash(p1);
    }
}

/** Minutes the first sign-in may set up 2FA (see EnrollWindow.ts). */
export async function askEnrollMinutes(who: string): Promise<number> {
    return Number(await askValid(`  minutes ${who} has to sign in and set up 2FA (1–${ENROLL_MINUTES_MAX})`, String(ENROLL_MINUTES_DEFAULT),
        v => /^\d+$/.test(v) && +v >= 1 && +v <= ENROLL_MINUTES_MAX ? null : `1 to ${ENROLL_MINUTES_MAX}`));
}

/**
 * `bmfk project-token` — the deploy token of one project on the deployer.
 *   (default) → generates a new random token and prints both halves:
 *               the token itself for the project's deploy.json, its hash for the deployer config
 *   --hash    → asks for an existing token and prints only its hash (switch a project without
 *               touching any deploy.json)
 * The deployer keeps only the hash; the client still sends the token itself (over HTTPS).
 */
export async function ProjectToken(mode: "generate" | "hash"): Promise<void> {
    const { red, green, yellow, dim, bold } = palette();
    if (!input.isTTY) {
        console.error(red("✗ project-token needs an interactive terminal — its output is a secret and must not land in CI logs."));
        process.exit(1);
    }

    let token: string;
    if (mode === "generate") {
        token = crypto.randomBytes(32).toString("hex");
    } else {
        console.log(bold("\nHash an existing project token") + dim("  (the project config on the deployer)"));
        token = (await askHidden("Token: ")).trim();
        if (!token) { console.error(red("✗ Token is required.")); process.exit(1); }
        if (token.length < 32)
            console.log(yellow(`  ⚠ This token is short (${token.length} chars). Consider generating a new one: npx bmfk project-token`));
    }
    const hash = await PasswordHash.hash(token);

    console.log("");
    if (mode === "generate") {
        console.log(green(bold("✓ New project token")));
        console.log(`\n  deploy.json (your project, keep out of git):   "token": ${JSON.stringify(token)}`);
        console.log(`  project config on the deployer:                 "token": ${JSON.stringify(hash)}\n`);
    } else {
        console.log(green(bold("✓ Put this in the project config on the deployer instead of the plain token:")));
        console.log(`\n  "token": ${JSON.stringify(hash)}\n`);
    }
    console.log(dim("  The hash is salted — running this again gives a different, equally valid hash."));
}
