import fs from "fs";
import path from "path";
import { MonitorAuth } from "../monitor/MonitorAuth";
import { claimTotpStep } from "../helper/TotpClaim";
import { TotpVault } from "../helper/TotpVault";

// The deployer's 2FA secrets, one per login: <projects_path>/.review/reviewers-2fa.json (0600), encrypted
// (see TotpVault). Shared by the review page and the operators' hub — the same login is the same person, enrolled
// once. Read on every sign-in, so deleting an entry resets that login's 2FA at once.
export class DeployerTotp {
    // The key for MonitorAuth.verifyTotp: one used-code record per login across both pages.
    static replayKey(login: string) { return "review:" + login; }

    readonly file: string;
    private readonly usedDir: string;
    private readonly vault: TotpVault;

    constructor(dir: string) {
        this.file = path.join(dir, "reviewers-2fa.json");
        this.vault = new TotpVault(this.file);
        this.usedDir = path.join(dir, "2fa-used");
    }

    /** Checks a code; each one works once across the deployer and `bmfk approve` (separate processes). */
    verify(login: string, secret: string, code: string): string | null {
        return MonitorAuth.verifyTotp(DeployerTotp.replayKey(login), secret, code, c => this.claim(login, c));
    }

    private claim(login: string, counter: number): boolean {
        return claimTotpStep(this.usedDir, login, counter);
    }

    // Only a missing file means "nobody enrolled yet". An unreadable or damaged one throws: read as
    // empty, it would offer every login a fresh enrollment and then overwrite the real secrets.
    private read(): Record<string, { secret: string, enrolledAt: number }> {
        let text: string;
        try { text = fs.readFileSync(this.file, "utf-8"); }
        catch (e: any) {
            if (e?.code === "ENOENT") return {};
            throw new Error(`the deployer's 2FA store ${this.file} can't be read (${e?.code ?? e})`);
        }
        let doc: any;
        try { doc = JSON.parse(text); } catch { doc = null; }
        if (!doc || typeof doc.users !== "object" || !doc.users || Array.isArray(doc.users))
            throw new Error(`the deployer's 2FA store ${this.file} is damaged`);
        return doc.users;
    }

    /** Null: not enrolled. A secret that is there but can't be decrypted throws, like a damaged store. */
    secretFor(login: string): string | null {
        const stored = this.read()[login]?.secret;
        if (typeof stored !== "string" || !stored) return null;
        try { return this.vault.open(login, stored); }
        catch (e: any) { throw new Error(`the 2FA secret of "${login}" in ${this.file} can't be decrypted: ${e?.message ?? e}`); }
    }

    /** How many secrets are stored unencrypted. */
    plain(): number { return this.stored(this.read()).filter(s => !TotpVault.isSealed(s)).length; }

    private stored(users: Record<string, { secret: string }>): string[] {
        return Object.values(users).map(u => u?.secret).filter(s => typeof s === "string" && s.length > 0);
    }

    save(login: string, secret: string) {
        fs.mkdirSync(path.dirname(this.file), { recursive: true, mode: 0o700 });
        const users = this.read();
        users[login] = { secret: this.vault.forStore(login, secret, this.stored(users)), enrolledAt: Date.now() };
        const tmp = this.file + ".tmp";
        fs.writeFileSync(tmp, JSON.stringify({ version: 1, users }, null, 2), { encoding: "utf-8", mode: 0o600 });
        fs.renameSync(tmp, this.file);
    }
}
