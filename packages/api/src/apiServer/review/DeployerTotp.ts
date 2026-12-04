import crypto from "crypto";
import fs from "fs";
import path from "path";
import { MonitorAuth } from "../monitor/MonitorAuth";

// The deployer's 2FA secrets, one per login: <projects_path>/.review/reviewers-2fa.json (0600).
// Shared by the review page and the operators' hub — the same login is the same person, enrolled
// once. Read on every sign-in, so deleting an entry resets that login's 2FA at once.
export class DeployerTotp {
    // The key for MonitorAuth.verifyTotp: one used-code record per login across both pages.
    static replayKey(login: string) { return "review:" + login; }

    readonly file: string;
    private readonly usedDir: string;

    constructor(dir: string) {
        this.file = path.join(dir, "reviewers-2fa.json");
        this.usedDir = path.join(dir, "2fa-used");
    }

    /** Checks a code; each one works once across the deployer and `bmfk approve` (separate processes). */
    verify(login: string, secret: string, code: string): string | null {
        return MonitorAuth.verifyTotp(DeployerTotp.replayKey(login), secret, code, c => this.claim(login, c));
    }

    // One file per login and step, made with O_EXCL: of two processes, only one gets the step.
    private claim(login: string, counter: number): boolean {
        const id = crypto.createHash("sha256").update(login).digest("hex").slice(0, 32);
        fs.mkdirSync(this.usedDir, { recursive: true, mode: 0o700 });
        const mine = fs.readdirSync(this.usedDir).filter(n => n.startsWith(id + "-"));
        if (mine.some(n => Number(n.slice(id.length + 1)) >= counter)) return false;
        try { fs.writeFileSync(path.join(this.usedDir, `${id}-${counter}`), "", { flag: "wx", mode: 0o600 }); }
        catch (e: any) { if (e?.code === "EEXIST") return false; throw e; }
        for (const n of mine) fs.rmSync(path.join(this.usedDir, n), { force: true });
        return true;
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

    secretFor(login: string): string | null {
        const r = this.read()[login];
        return r && typeof r.secret === "string" && r.secret.length > 0 ? r.secret : null;
    }

    save(login: string, secret: string) {
        fs.mkdirSync(path.dirname(this.file), { recursive: true, mode: 0o700 });
        const users = this.read();
        users[login] = { secret, enrolledAt: Date.now() };
        const tmp = this.file + ".tmp";
        fs.writeFileSync(tmp, JSON.stringify({ version: 1, users }, null, 2), { encoding: "utf-8", mode: 0o600 });
        fs.renameSync(tmp, this.file);
    }
}
