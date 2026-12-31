import fs from "fs";
import net from "net";
import path from "path";
import { LogService } from "../LogService";
import { BLUEGREEN_FILE } from "./BlueGreenState";
import type { IProjectState } from "./ConfigService";
import { IError } from "../structures/Interfaces";

// Which slot of a blue-green project is live: <projects folder>/<project>_state_.json, written by the deployer only.

const isSlot = (v: unknown) => v === "blue" || v === "green";

export class SlotState {

    static file(projectsPath: string, project: string): string {
        return path.resolve(projectsPath, project + "_state_.json");
    }

    /**
     * null: the project was never deployed. A file that is there but can't be used throws an IError instead: taken for
     * "never deployed", the next deploy would go over the slot that may be live and send the traffic to it.
     */
    static read(projectsPath: string, project: string): IProjectState | null {
        const file = SlotState.file(projectsPath, project);
        try {
            const s = JSON.parse(fs.readFileSync(file, "utf-8"));
            if (isSlot(s?.active) && isSlot(s?.lastDeployed)) return { ...s, history: Array.isArray(s.history) ? s.history : [] };
        } catch (e: any) {
            if (e?.code === "ENOENT") return null;
            throw SlotState.unusable(file, LogService.sanitize(String(e?.message ?? e)));
        }
        throw SlotState.unusable(file, `"active" and "lastDeployed" must be "blue" or "green"`);
    }

    /** The same before a deploy. The second slot is deployed only once there is a state: with it there, the file was lost. */
    static readForDeploy(projectsPath: string, project: string, destination: string): IProjectState | null {
        const state = SlotState.read(projectsPath, project);
        if (!state && fs.existsSync(path.join(destination, "green", BLUEGREEN_FILE)))
            throw SlotState.unusable(SlotState.file(projectsPath, project), "the file is gone, though both slots were deployed");
        return state;
    }

    private static unusable(file: string, why: string): IError {
        return {
            code: 45, message: "It isn't known which slot is live — nothing was changed.", httpStatus: 500,
            details: `${file}: ${why}. Write the file again with the slot that serves the traffic now, e.g. {"active":"green","lastDeployed":"green"}`,
        };
    }

    /** Whole or not at all, also after a power cut. Only for the deployer's user: it holds the apps' status token. */
    static write(projectsPath: string, project: string, state: IProjectState) {
        const file = SlotState.file(projectsPath, project), tmp = file + ".tmp";
        fs.rmSync(tmp, { force: true });
        const fd = fs.openSync(tmp, "wx", 0o600);
        try {
            fs.writeFileSync(fd, JSON.stringify(state, null, 4));
            fs.fsyncSync(fd);
        } finally { fs.closeSync(fd); }
        fs.renameSync(tmp, file);
    }

    /** Whether something accepts connections on 127.0.0.1:port; waits up to `waitMs`, a slot just deployed may be starting. */
    static async listening(port: number, waitMs: number): Promise<boolean> {
        for (const until = Date.now() + waitMs; ;) {
            const open = await new Promise<boolean>(resolve => {
                const c = net.connect({ host: "127.0.0.1", port });
                const done = (ok: boolean) => { c.destroy(); resolve(ok); };
                c.setTimeout(1000, () => done(false));
                c.once("connect", () => done(true)).once("error", () => done(false));
            });
            if (open || Date.now() >= until) return open;
            await new Promise(r => setTimeout(r, 250));
        }
    }
}
