import { IControlReady, controlCall, controlSocketPath } from "../control/Control";
import { shown } from "../helper/Shown";
import { LogService } from "../LogService";
import { IError } from "../structures/Interfaces";
import { SlotState } from "./SlotState";

// Can the slot that is about to go live serve requests? Both slots are asked for their readiness checks
// (APIService.addReadinessCheck) over their control sockets.

type Slot = "blue" | "green";

// Stands where a check's name does: the app holds the connection and doesn't answer, its event loop is stuck.
const SILENT = "no answer";

export class SlotReadiness {
    // How long a slot has to answer. Each of its checks is given 2 seconds.
    static ASK_MS = 5000;

    /** The checks that fail in a slot now, each with its reason. null: it can't be asked, it has no control socket. */
    static async failing(project: string, slot: Slot): Promise<Map<string, string> | null> {
        const socket = controlSocketPath(project, slot);
        if (!socket) return null;
        for (let again = true; ; again = false) {
            try {
                const { checks } = await controlCall<IControlReady>(socket, "ready", undefined, SlotReadiness.ASK_MS);
                return new Map(checks.filter(c => c.ok !== true).map(c => [String(c.name).replace(/[^\w.-]/g, ""), String(c.detail ?? "not ready")]));
            } catch (e: any) {
                if (e?.code === "timeout") return new Map([[SILENT, String(e.message)]]);
                // An app opens the socket right after its port, so a slot that has just started is asked twice.
                if (e?.code !== "unreachable" || !again) return null;
                await new Promise(r => setTimeout(r, 300));
            }
        }
    }

    /**
     * `error`: the slot fails a check that the live one passes, so the traffic stays where it is; a slot that is starting has
     * until `until` to get ready. What fails in both, or a live slot that is down, doesn't hold the switch: a rollback has to
     * work in an outage. `note`: the slot goes live though it isn't ready, and why.
     * `livePort`: where the traffic goes now, null when that isn't known; a live slot that can't be asked counts as ready then.
     */
    static async compare(project: string, slot: Slot, live: Slot, opt: { livePort: number | null; until: number; force: boolean }): Promise<{ error?: IError; note?: string }> {
        for (; ;) {
            const failing = await SlotReadiness.failing(project, slot);
            if (!failing?.size) return {};
            const names = [...failing.keys()];
            const why = [...failing].slice(0, 10).map(([name, reason]) => `${name} ${shown(LogService.sanitize(reason), 200)}`).join(", ");
            if (opt.force) return { note: `${slot} is not ready, switched with --force: ${why}` };

            const liveFailing = await SlotReadiness.failing(project, live);
            const liveDown = liveFailing ? liveFailing.has(SILENT) : opt.livePort !== null && !await SlotState.listening(opt.livePort, 0);
            if (liveDown || names.every(name => liveFailing?.has(name))) return { note: `${slot} is not ready, and neither is ${live}: ${why}` };

            if (Date.now() >= opt.until) return {
                error: {
                    code: 76, httpStatus: 409,
                    message: `Slot '${slot}' is not ready (${names.slice(0, 10).join(", ")}) — nothing was switched.`,
                    details: `${why}. Look at the log of "${project}-${slot}". To switch all the same: bmfk activate ${slot} --force`,
                }
            };
            await new Promise(r => setTimeout(r, 500));
        }
    }
}
