import fs from "fs";
import path from "path";
import crypto from "crypto";
import { ISetupUser } from "./ConfigRules";

// Changes proposed in the hub, waiting in <projects_path>/.pending/<id>.json (0600) until someone with
// can_approve accepts them on the server (`bmfk approve`, with their own 2FA). The deployer never reads
// this folder: a proposal changes nothing until it is approved.

export interface IProposal {
    id: string;
    kind: "project" | "user";
    createdAt: number;
    by: string;                          // the hub user who proposed it
    ip: string | null;
    project?: Record<string, any>;       // a new project's config; config values are left empty
    user?: ISetupUser;                   // a new user, or new rights / key / password / email of one
}

export class Proposals {
    static MAX = 50;
    static TTL_MS = 14 * 24 * 3600_000;

    constructor(readonly dir: string) { }

    private file(id: string) { return path.join(this.dir, `${id}.json`); }

    /** Waiting proposals, oldest first; expired ones are removed. */
    list(now = Date.now()): IProposal[] {
        let names: string[];
        try { names = fs.readdirSync(this.dir).filter(n => /^[a-f0-9]{12}\.json$/.test(n)); } catch { return []; }
        const out: IProposal[] = [];
        for (const n of names) {
            try {
                const p = JSON.parse(fs.readFileSync(path.join(this.dir, n), "utf-8")) as IProposal;
                if (now - p.createdAt > Proposals.TTL_MS) { fs.rmSync(path.join(this.dir, n), { force: true }); continue; }
                out.push(p);
            } catch { /* a damaged file is left for the operator to look at */ }
        }
        return out.sort((a, b) => a.createdAt - b.createdAt);
    }

    get(id: string): IProposal | null {
        return /^[a-f0-9]{12}$/.test(id) ? this.list().find(p => p.id === id) ?? null : null;
    }

    /** The same project or login can't wait twice; the folder holds at most MAX. */
    add(p: Omit<IProposal, "id" | "createdAt">): { proposal?: IProposal, error?: string } {
        const waiting = this.list();
        if (waiting.length >= Proposals.MAX) return { error: `${Proposals.MAX} proposals are already waiting — approve or decline some on the server first` };
        const key = (x: Omit<IProposal, "id" | "createdAt">) => x.kind === "project" ? `project:${x.project?.name}` : `user:${x.user?.login}`;
        if (waiting.some(w => key(w) === key(p))) return { error: `a proposal for this ${p.kind} is already waiting for approval` };
        const proposal: IProposal = { id: crypto.randomBytes(6).toString("hex"), createdAt: Date.now(), ...p };
        fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 });
        const tmp = this.file(proposal.id) + ".tmp";
        fs.writeFileSync(tmp, JSON.stringify(proposal, null, 2), { encoding: "utf-8", mode: 0o600 });
        fs.renameSync(tmp, this.file(proposal.id));
        return { proposal };
    }

    remove(id: string) {
        if (/^[a-f0-9]{12}$/.test(id)) fs.rmSync(this.file(id), { force: true });
    }
}
