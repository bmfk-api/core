// The terminal for a full-screen UI: raw keys, the alternate screen, mouse reports on; all of it put back on every
// way out (quit, an exception, SIGTERM, SIGHUP when the SSH link drops).

import { PASTE_START, parseInput, TInputEvent } from "./Input";

// Mouse: button presses and releases (1000), drags (1002), coordinates as numbers (1006, SGR). A paste comes marked as
// one (2004), not as keys.
const ENTER = "\x1b[?1049h\x1b[?25l\x1b[?1000h\x1b[?1002h\x1b[?1006h\x1b[?2004h\x1b[2J";
const LEAVE = "\x1b[?2004l\x1b[?1006l\x1b[?1002l\x1b[?1000l\x1b[0m\x1b[?25h\x1b[?1049l";
// How long a lone Esc waits for a digit (Esc 1 = F1, as in mc) before it counts as Esc.
const ESC_WAIT_MS = 300;
// How long the next part of a paste may take to come (a slow link) before what came is dropped.
const PASTE_WAIT_MS = 5000;

export class Terminal {
    private pending = "";
    private escTimer: NodeJS.Timeout | null = null;
    private active = false;
    private onData = (chunk: string) => this.feed(chunk);
    private onResize = () => this.resized();
    private onSignal = () => { this.stop(); process.exit(130); };
    private onExit = () => this.stop();

    constructor(private out: NodeJS.WriteStream, private input: NodeJS.ReadStream,
        private handlers: { event: (e: TInputEvent) => void; resize: () => void }) { }

    get cols() { return this.out.columns || 80; }
    get rows() { return this.out.rows || 24; }

    start() {
        if (this.active) return;
        this.active = true;
        this.input.setRawMode(true);
        this.input.setEncoding("utf-8");
        this.input.on("data", this.onData);
        this.input.resume();
        this.out.on("resize", this.onResize);
        process.on("SIGTERM", this.onSignal);
        process.on("SIGHUP", this.onSignal);
        process.on("exit", this.onExit);
        this.out.write(ENTER);
    }

    stop() {
        if (!this.active) return;
        this.active = false;
        if (this.escTimer) clearTimeout(this.escTimer);
        this.input.off("data", this.onData);
        this.out.off("resize", this.onResize);
        process.off("SIGTERM", this.onSignal);
        process.off("SIGHUP", this.onSignal);
        process.off("exit", this.onExit);
        try { this.input.setRawMode(false); } catch { }
        this.input.pause();
        this.out.write(LEAVE);
    }

    write(s: string) { if (this.active && s) this.out.write(s); }

    private feed(chunk: string) {
        if (this.escTimer) { clearTimeout(this.escTimer); this.escTimer = null; }
        const { events, rest } = parseInput(this.pending + chunk);
        this.pending = rest;
        for (const e of events) this.handlers.event(e);
        if (rest) this.escTimer = setTimeout(() => {
            this.escTimer = null;
            const lone = this.pending === "\x1b";
            this.pending = "";
            if (lone) this.handlers.event({ type: "key", name: "escape" });
        }, rest.startsWith(PASTE_START) ? PASTE_WAIT_MS : ESC_WAIT_MS);
    }

    private resized() { this.handlers.resize(); }
}
