// The pieces of the terminal UI, drawn on a Screen: framed panels, lists, a log, dialogs, the menu line with the
// screens and the bar of F keys at the bottom — the look of Midnight Commander. Each returns where it was drawn, so
// a mouse click can be matched to it.

import { IStyle, Screen, textWidth } from "./Screen";
import { IKeyEvent, IMouseEvent } from "./Input";

export interface IRect { x: number; y: number; w: number; h: number }
export const inside = (r: IRect | undefined, x: number, y: number) => !!r && x >= r.x && x < r.x + r.w && y >= r.y && y < r.y + r.h;

export interface ITheme {
    panel: IStyle; frame: IStyle; title: IStyle; titleActive: IStyle; header: IStyle;
    selected: IStyle; selectedIdle: IStyle;
    menu: IStyle; menuHot: IStyle; menuActive: IStyle;
    keyNum: IStyle; keyLabel: IStyle; status: IStyle;
    dialog: IStyle; dialogTitle: IStyle; danger: IStyle; dangerTitle: IStyle; button: IStyle; buttonActive: IStyle;
    input: IStyle; inputActive: IStyle; cursor: IStyle;
    // Colours inside text (the palette() of the CLI, mapped to what reads well on the panels).
    ink: { red: (t: string) => string; green: (t: string) => string; yellow: (t: string) => string; blue: (t: string) => string; dim: (t: string) => string; bold: (t: string) => string };
}

const sgr = (code: string) => (t: string) => `\x1b[${code}m${t}\x1b[0m`;
const same = (t: string) => t;

// mc's blue panels; bright colours for text on them.
export const CLASSIC: ITheme = {
    panel: { fg: 37, bg: 44 }, frame: { fg: 37, bg: 44 }, title: { fg: 37, bg: 44 }, titleActive: { fg: 30, bg: 46 },
    header: { fg: 93, bg: 44, bold: true },
    selected: { fg: 30, bg: 46 }, selectedIdle: { fg: 37, bg: 100 },
    menu: { fg: 30, bg: 46 }, menuHot: { fg: 93, bg: 46, bold: true }, menuActive: { fg: 97, bg: 40 },
    keyNum: { fg: 37, bg: 40 }, keyLabel: { fg: 30, bg: 46 }, status: { fg: 37, bg: 40 },
    dialog: { fg: 30, bg: 47 }, dialogTitle: { fg: 34, bg: 47, bold: true }, danger: { fg: 97, bg: 41 }, dangerTitle: { fg: 93, bg: 41, bold: true },
    button: { fg: 30, bg: 47 }, buttonActive: { fg: 30, bg: 46 },
    input: { fg: 37, bg: 40 }, inputActive: { fg: 97, bg: 40, bold: true }, cursor: { fg: 30, bg: 46 },
    ink: { red: sgr("91"), green: sgr("92"), yellow: sgr("93"), blue: sgr("96"), dim: sgr("2"), bold: sgr("1") },
};

// NO_COLOR: the terminal's own colours; selection and bars by inverse video.
export const MONO: ITheme = {
    panel: {}, frame: {}, title: {}, titleActive: { inverse: true }, header: { bold: true },
    selected: { inverse: true }, selectedIdle: { underline: true },
    menu: { inverse: true }, menuHot: { inverse: true, bold: true }, menuActive: {},
    keyNum: {}, keyLabel: { inverse: true }, status: {},
    dialog: { inverse: true }, dialogTitle: { inverse: true, bold: true }, danger: { inverse: true }, dangerTitle: { inverse: true, bold: true },
    button: { inverse: true }, buttonActive: {},
    input: { underline: true }, inputActive: { underline: true, bold: true }, cursor: { inverse: true },
    ink: { red: same, green: same, yellow: same, blue: same, dim: same, bold: same },
};

/** A double-line frame (mc's panels) with a title on its top edge; the active panel's title is highlighted. */
export function drawFrame(s: Screen, r: IRect, title: string, t: ITheme, active: boolean, style: IStyle = t.frame) {
    if (r.w < 2 || r.h < 2) return;
    s.fill(r.x, r.y, r.w, r.h, style);
    s.put(r.x, r.y, "╔" + "═".repeat(r.w - 2) + "╗", style);
    for (let y = r.y + 1; y < r.y + r.h - 1; y++) { s.put(r.x, y, "║", style); s.put(r.x + r.w - 1, y, "║", style); }
    s.put(r.x, r.y + r.h - 1, "╚" + "═".repeat(r.w - 2) + "╝", style);
    if (title && r.w > 6) {
        const label = ` ${title} `;
        const w = Math.min(textWidth(label), r.w - 4);
        s.put(r.x + Math.max(2, Math.floor((r.w - w) / 2)), r.y, label, active ? t.titleActive : style, w);
    }
}

/** The rectangle inside a frame. */
export const innerOf = (r: IRect): IRect => ({ x: r.x + 1, y: r.y + 1, w: Math.max(0, r.w - 2), h: Math.max(0, r.h - 2) });

/** Cells of a row laid out in columns: `widths` per column, `right` the right-aligned ones. Text is cut to fit. */
export function columns(cells: string[], widths: number[], right: number[] = []): string {
    return cells.map((c, i) => {
        const w = widths[i] ?? 0;
        let text = c;
        if (textWidth(text) > w) {
            let out = "", n = 0;
            for (const ch of text.replace(/\x1b\[[0-9;]*m/g, "")) { if (n + 1 > w - (w > 1 ? 1 : 0)) break; out += ch; n++; }
            text = w > 1 ? out + "…" : out;
        }
        const gap = " ".repeat(Math.max(0, w - textWidth(text)));
        return right.includes(i) ? gap + text : text + gap;
    }).join(" ");
}

/** Which row is chosen and which is at the top of a list `height` rows tall. */
export class ListState {
    selected = 0;
    top = 0;

    clamp(count: number, height: number) {
        this.selected = Math.max(0, Math.min(this.selected, count - 1));
        if (height <= 0) return;
        if (this.selected < this.top) this.top = this.selected;
        if (this.selected >= this.top + height) this.top = this.selected - height + 1;
        this.top = Math.max(0, Math.min(this.top, Math.max(0, count - height)));
    }

    /** Arrows, Home/End, PgUp/PgDn (and j/k). False when the key isn't one of them. */
    key(e: IKeyEvent, count: number, height: number): boolean {
        const page = Math.max(1, height - 1);
        switch (e.name) {
            case "up": case "k": this.selected--; break;
            case "down": case "j": this.selected++; break;
            case "home": this.selected = 0; break;
            case "end": this.selected = count - 1; break;
            case "pageup": this.selected -= page; break;
            case "pagedown": this.selected += page; break;
            default: return false;
        }
        this.clamp(count, height);
        return true;
    }

    wheel(down: boolean, count: number, height: number) {
        this.selected += down ? 3 : -3;
        this.clamp(count, height);
    }

    /** A click on the `row`-th visible row; false when there is no item there. */
    click(row: number, count: number, height: number): boolean {
        if (this.top + row >= count) return false;
        this.selected = this.top + row;
        this.clamp(count, height);
        return true;
    }
}

/** Rows of a list inside `r`; the chosen one highlighted (dimmer when the panel isn't the active one). */
export function drawList(s: Screen, r: IRect, rows: string[], st: ListState, t: ITheme, active: boolean, empty = "") {
    st.clamp(rows.length, r.h);
    if (!rows.length && empty) s.put(r.x + 1, r.y, t.ink.dim(empty), t.panel, r.w - 1);
    for (let i = 0; i < r.h && st.top + i < rows.length; i++) {
        const k = st.top + i;
        const style = k === st.selected ? (active ? t.selected : t.selectedIdle) : t.panel;
        s.fill(r.x, r.y + i, r.w, 1, style);
        s.put(r.x, r.y + i, rows[k], style, r.w);
    }
}

/** The lines of a log; `back` lines scrolled up from the newest (0: it follows new lines). */
export class LogState {
    lines: string[] = [];
    back = 0;
    constructor(readonly max = 2000) { }

    push(line: string) {
        this.lines.push(line);
        if (this.back > 0) this.back++;   // what is on the screen stays put while reading back
        if (this.lines.length > this.max) {
            this.lines.splice(0, this.lines.length - this.max);
            this.back = Math.min(this.back, this.lines.length);
        }
    }

    clear() { this.lines = []; this.back = 0; }

    scroll(delta: number, height: number) {
        this.back = Math.max(0, Math.min(this.back + delta, Math.max(0, this.lines.length - height)));
    }

    key(e: IKeyEvent, height: number): boolean {
        const page = Math.max(1, height - 1);
        switch (e.name) {
            case "up": case "k": this.scroll(1, height); break;
            case "down": case "j": this.scroll(-1, height); break;
            case "pageup": this.scroll(page, height); break;
            case "pagedown": this.scroll(-page, height); break;
            case "home": this.scroll(this.lines.length, height); break;
            case "end": this.back = 0; break;
            default: return false;
        }
        return true;
    }

    view(height: number): string[] {
        const end = this.lines.length - this.back;
        return this.lines.slice(Math.max(0, end - height), end);
    }
}

export interface IDialog {
    title: string;
    lines: string[];
    buttons: string[];
    focus: number;
    danger?: boolean;
    options?: string[];          // a list to choose from (↑↓), above the buttons
    option?: number;
    done: (button: number | null, option?: number) => void;
    // Where it was drawn last.
    at?: { box: IRect; buttons: IRect[]; options: IRect[] };
}

export function drawDialog(s: Screen, d: IDialog, t: ITheme) {
    const style = d.danger ? t.danger : t.dialog;
    const opts = d.options ?? [];
    const btnText = d.buttons.map((b, i) => i === d.focus ? `[< ${b} >]` : `[ ${b} ]`);
    const contentW = Math.max(textWidth(d.title) + 4, ...d.lines.map(textWidth), ...opts.map(o => textWidth(o) + 4), btnText.join(" ").length);
    const w = Math.min(s.cols - 2, contentW + 6);
    const h = Math.min(s.rows - 2, d.lines.length + (opts.length ? opts.length + 1 : 0) + 5);
    const box = { x: Math.floor((s.cols - w) / 2), y: Math.floor((s.rows - h) / 2), w, h };
    s.fill(box.x, box.y, box.w, box.h, style);
    const frame = { x: box.x + 1, y: box.y, w: box.w - 2, h: box.h };
    drawFrame(s, frame, "", t, false, style);
    const title = ` ${d.title} `;
    s.put(box.x + Math.floor((w - textWidth(title)) / 2), box.y, title, d.danger ? t.dangerTitle : t.dialogTitle);
    let y = box.y + 1;
    for (const l of d.lines) s.put(box.x + 3, y++, l, style, w - 6);
    const options: IRect[] = [];
    if (opts.length) {
        y++;
        opts.forEach((o, i) => {
            const r = { x: box.x + 3, y: y++, w: w - 6, h: 1 };
            const chosen = i === d.option;
            s.fill(r.x, r.y, r.w, 1, chosen ? t.buttonActive : style);
            s.put(r.x, r.y, `${chosen ? "(•)" : "( )"} ${o}`, chosen ? t.buttonActive : style, r.w);
            options.push(r);
        });
    }
    const buttons: IRect[] = [];
    const total = btnText.join(" ").length;
    let x = box.x + Math.floor((w - total) / 2);
    const by = box.y + box.h - 2;
    btnText.forEach((b, i) => {
        s.put(x, by, b, i === d.focus ? t.buttonActive : t.button);
        buttons.push({ x, y: by, w: b.length, h: 1 });
        x += b.length + 1;
    });
    d.at = { box, buttons, options };
}

/** Keys in a dialog: Tab/←→ between buttons, ↑↓ in the list, Enter, Esc, or a button's first letter. */
export function dialogKey(d: IDialog, e: IKeyEvent) {
    const n = d.buttons.length;
    if (e.name === "escape" || e.name === "f10" || e.ctrl && e.name === "c") return d.done(null);
    if (e.name === "enter" || e.name === "space") return d.done(d.focus, d.option);
    if (e.name === "tab" || e.name === "right") { d.focus = (d.focus + (e.shift ? n - 1 : 1)) % n; return; }
    if (e.name === "left") { d.focus = (d.focus + n - 1) % n; return; }
    if (d.options && (e.name === "up" || e.name === "down")) {
        d.option = Math.max(0, Math.min(d.options.length - 1, (d.option ?? 0) + (e.name === "up" ? -1 : 1)));
        return;
    }
    const hot = d.buttons.findIndex(b => b[0]?.toLowerCase() === e.ch?.toLowerCase());
    if (hot >= 0) d.done(hot, d.option);
}

/** A click in a dialog: a button presses it, an option picks it (twice: picks and presses the first button). */
export function dialogMouse(d: IDialog, e: IMouseEvent) {
    if (e.action !== "down" || !d.at) return;
    const b = d.at.buttons.findIndex(r => inside(r, e.x, e.y));
    if (b >= 0) return d.done(b, d.option);
    const o = d.at.options.findIndex(r => inside(r, e.x, e.y));
    if (o >= 0) {
        if (d.option === o) return d.done(0, o);
        d.option = o;
    }
}

/** The bar of F keys at the bottom: " 1Help  2Level …"; "" leaves a slot empty. Returns each slot's place. */
export function drawKeyBar(s: Screen, y: number, labels: string[], t: ITheme): IRect[] {
    const n = labels.length, slot = Math.max(3, Math.floor(s.cols / n));
    const rects: IRect[] = [];
    s.fill(0, y, s.cols, 1, t.keyNum);
    for (let i = 0; i < n; i++) {
        const x = i * slot;
        if (x >= s.cols) break;
        const w = i === n - 1 ? s.cols - x : slot;
        const num = String(i + 1).padStart(2, " ");
        s.put(x, y, num, t.keyNum, w);
        s.fill(x + 2, y, Math.max(0, w - 2), 1, t.keyLabel);
        s.put(x + 2, y, labels[i], t.keyLabel, Math.max(0, w - 2));
        rects.push({ x, y, w, h: 1 });
    }
    return rects;
}

/** The menu line: the screens, the current one highlighted, `~x~` marks the hot letter; `right` at the right end. */
export function drawMenu(s: Screen, y: number, items: string[], current: number, right: string, t: ITheme): IRect[] {
    s.fill(0, y, s.cols, 1, t.menu);
    const rects: IRect[] = [];
    let x = 1;
    items.forEach((item, i) => {
        const plain = item.replace(/~/g, "");
        const w = plain.length + 2;
        const base = i === current ? t.menuActive : t.menu;
        s.fill(x, y, w, 1, base);
        let cx = x + 1;
        for (const part of item.split(/(~[^~]~)/)) {
            if (!part) continue;
            const hot = /^~.~$/.test(part);
            cx += s.put(cx, y, hot ? part[1] : part, hot && i !== current ? t.menuHot : base);
        }
        rects.push({ x, y, w, h: 1 });
        x += w + 1;
    });
    const rw = textWidth(right);
    if (right && x + rw + 1 < s.cols) s.put(s.cols - rw - 1, y, right, t.menu);
    return rects;
}
