// Keyboard and mouse input of a terminal in raw mode → events. Understands the sequences of xterm-like terminals,
// the Linux console and macOS Terminal: arrows, Home/End, PgUp/PgDn, F1–F12 (and Esc then a digit, as in mc, for
// terminals that keep the F keys for themselves), Ctrl and Alt combinations, and SGR mouse reports (clicks, drags,
// the wheel).

export interface IKeyEvent { type: "key"; name: string; ch?: string; ctrl?: boolean; alt?: boolean; shift?: boolean }
export interface IMouseEvent {
    type: "mouse";
    action: "down" | "up" | "drag" | "wheel-up" | "wheel-down";
    button: number;     // 0 left, 1 middle, 2 right
    x: number;          // 0-based cell
    y: number;
    ctrl?: boolean; alt?: boolean; shift?: boolean;
}
/** Text from the clipboard, as one piece: a terminal with bracketed paste. */
export interface IPasteEvent { type: "paste"; text: string }
export type TInputEvent = IKeyEvent | IMouseEvent | IPasteEvent;

export const PASTE_START = "\x1b[200~";
const PASTE_END = "\x1b[201~";
// Longer than anything pasted into a form on purpose.
const MAX_PASTE = 64 * 1024;

const CSI_LETTER: Record<string, string> = { A: "up", B: "down", C: "right", D: "left", H: "home", F: "end", P: "f1", Q: "f2", R: "f3", S: "f4" };
const CSI_TILDE: Record<number, string> = {
    1: "home", 2: "insert", 3: "delete", 4: "end", 5: "pageup", 6: "pagedown", 7: "home", 8: "end",
    11: "f1", 12: "f2", 13: "f3", 14: "f4", 15: "f5", 17: "f6", 18: "f7", 19: "f8", 20: "f9", 21: "f10", 23: "f11", 24: "f12",
};
const SS3: Record<string, string> = { ...CSI_LETTER, M: "enter" };

// xterm's modifier parameter: 1 + shift(1) + alt(2) + ctrl(4).
function mods(m: number | undefined): { shift?: boolean; alt?: boolean; ctrl?: boolean } {
    if (!m || m < 2) return {};
    const b = m - 1, r: { shift?: boolean; alt?: boolean; ctrl?: boolean } = {};
    if (b & 1) r.shift = true;
    if (b & 2) r.alt = true;
    if (b & 4) r.ctrl = true;
    return r;
}

function plainKey(ch: string): IKeyEvent {
    const code = ch.codePointAt(0)!;
    if (ch === "\r" || ch === "\n") return { type: "key", name: "enter" };
    if (ch === "\t") return { type: "key", name: "tab" };
    if (ch === "\x7f" || ch === "\b") return { type: "key", name: "backspace" };
    if (ch === " ") return { type: "key", name: "space", ch };
    if (code === 0) return { type: "key", name: "space", ctrl: true };
    if (code < 27) return { type: "key", name: String.fromCharCode(code + 96), ctrl: true };
    if (code < 32) return { type: "key", name: "unknown" };
    if (/^[A-Z]$/.test(ch)) return { type: "key", name: ch.toLowerCase(), ch, shift: true };
    return { type: "key", name: ch, ch };
}

/**
 * The events in `data`, and what is left over: the start of a sequence that the next chunk completes. A lone Esc is
 * left over too — the caller decides after a moment whether it was Esc or the first half of Esc+digit.
 */
export function parseInput(data: string): { events: TInputEvent[]; rest: string } {
    const events: TInputEvent[] = [];
    let i = 0;
    while (i < data.length) {
        const s = data.slice(i);
        if (s[0] !== "\x1b") {
            const ch = String.fromCodePoint(s.codePointAt(0)!);
            events.push(plainKey(ch));
            i += ch.length;
            continue;
        }
        if (s.length === 1) return { events, rest: s };
        if (s.startsWith(PASTE_START)) {
            const end = s.indexOf(PASTE_END);
            // Not here in full yet. None of it may come out as keys: an "r" in it would be a command.
            // Too long: the \0 in place of what came makes the whole paste empty — never a part of it.
            if (end < 0) return { events, rest: s.length > MAX_PASTE ? PASTE_START + "\0" : s };
            const text = s.slice(PASTE_START.length, end);
            events.push({ type: "paste", text: text[0] === "\0" ? "" : text });
            i += end + PASTE_END.length;
            continue;
        }
        const second = s[1];
        if (second === "[") {
            // Linux console F1–F5: Esc [ [ A … E.
            if (s[2] === "[") {
                if (s.length < 4) return { events, rest: s };
                const n = "ABCDE".indexOf(s[3]);
                if (n >= 0) events.push({ type: "key", name: `f${n + 1}` });
                i += 4;
                continue;
            }
            const m = /^\x1b\[([<?]?)([0-9;]*)([ -\/]*)([@-~])/.exec(s);
            if (!m) {
                // Not complete yet — or garbage: a sequence longer than any real one is dropped.
                if (s.length < 32 && /^\x1b\[[<?]?[0-9;]*[ -\/]*$/.test(s)) return { events, rest: s };
                i += 2;
                continue;
            }
            i += m[0].length;
            const [, lead, params, , final] = m;
            const nums = params.split(";").map(p => p === "" ? undefined : Number(p));
            if (lead === "<" && (final === "M" || final === "m")) {
                const [b = 0, x = 1, y = 1] = nums as number[];
                const flags = { ...(b & 4 ? { shift: true } : {}), ...(b & 8 ? { alt: true } : {}), ...(b & 16 ? { ctrl: true } : {}) };
                const pos = { x: x - 1, y: y - 1 };
                if (b & 64) events.push({ type: "mouse", action: (b & 1) ? "wheel-down" : "wheel-up", button: 0, ...pos, ...flags });
                else if (b & 32) events.push({ type: "mouse", action: "drag", button: b & 3, ...pos, ...flags });
                else events.push({ type: "mouse", action: final === "M" ? "down" : "up", button: b & 3, ...pos, ...flags });
                continue;
            }
            if (lead) continue;
            if (final === "~") {
                const name = CSI_TILDE[nums[0] ?? 0];
                if (name) events.push({ type: "key", name, ...mods(nums[1]) });
                continue;
            }
            if (final === "Z") { events.push({ type: "key", name: "tab", shift: true }); continue; }
            const name = CSI_LETTER[final];
            if (name) events.push({ type: "key", name, ...mods(nums[1]) });
            continue;
        }
        if (second === "O") {
            if (s.length < 3) return { events, rest: s };
            const name = SS3[s[2]];
            if (name) events.push({ type: "key", name });
            i += 3;
            continue;
        }
        if (second === "\x1b") { events.push({ type: "key", name: "escape" }); i += 1; continue; }
        // Esc then a digit is F1…F10 (0 = F10), as in mc; Esc then anything else is Alt+it.
        if (second >= "0" && second <= "9") {
            events.push({ type: "key", name: `f${second === "0" ? 10 : Number(second)}` });
            i += 2;
            continue;
        }
        const ch = String.fromCodePoint(s.codePointAt(1)!);
        events.push({ ...plainKey(ch), alt: true });
        i += 1 + ch.length;
    }
    return { events, rest: "" };
}
