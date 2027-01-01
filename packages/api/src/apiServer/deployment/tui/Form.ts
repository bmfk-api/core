// A form in the terminal: pages of fields with a hint under each, what is wrong said under the field as it is typed,
// keyboard, mouse and paste. It knows nothing of what it is for: the fields, and what is wrong with their values, come
// from whoever makes it (ProjectForm.ts).

import { IKeyEvent, IMouseEvent, IPasteEvent, TInputEvent } from "./Input";
import { Screen, cellWidth, textWidth } from "./Screen";
import { IRect, ITheme, inside } from "./Widgets";

type V<T> = T | (() => T);
const val = <T>(v: V<T>): T => typeof v === "function" ? (v as () => T)() : v;

export interface IField {
    key: string;
    /** pairs: NAME = value rows, the values hidden; picks: several of `options`; note: only text. */
    kind: "text" | "choice" | "check" | "picks" | "pairs" | "note";
    label: string;
    hint?: V<string>;
    /** What an empty field stands for. */
    placeholder?: V<string>;
    options?: V<[value: string, label: string][]>;
    show?: () => boolean;
}
export interface IFormPage { title: string; fields: IField[]; show?: () => boolean }
export type TPairs = [name: string, value: string][];
export type TFormValue = string | boolean | string[] | TPairs;

/**
 * What is wrong (the form can't be sent) and what to look at (it can), by field key; "" — the form as a whole. A problem
 * is shown once the field was touched or its page left, so an empty form isn't all red; `now`: shown at once.
 */
export interface IFormChecks { problems: Record<string, string>; warnings: Record<string, string>; now?: string[] }

// One thing the focus can be on. `row`: the option of picks, or the row of pairs; `col` 1: the value of a pair.
interface IItem { field: IField; row: number; col: number }
interface ICell { item: number; x: number; w: number; text: string; input?: boolean; option?: string }
interface ILine { label?: string; text?: string; cells: ICell[]; item?: number }

export const MAX_TEXT = 8192;
const CONTROL = /[\x00-\x1f\x7f-\x9f]/g;

/** Words of a text on lines of at most `w` cells. */
export function wrap(text: string, w: number): string[] {
    const out: string[] = [];
    let line = "";
    for (const word of text.split(" ")) {
        if (line && textWidth(line) + 1 + textWidth(word) > w) { out.push(line); line = word; }
        else line = line ? line + " " + word : word;
    }
    if (line) out.push(line);
    return out;
}

export class Form {
    values: Record<string, TFormValue> = {};
    page = 0;
    checks: IFormChecks = { problems: {}, warnings: {} };
    /** Said at the bottom until the next key. */
    message = "";
    private focus = 0;
    private cursor = 0;
    private top = 0;
    private reveal = false;
    private tried = false;
    private left = new Set<number>();   // pages gone through
    private touched = new Set<string>();
    private follow = true;      // bring the focused field into view at the next drawing
    private at: { tabs: { r: IRect, page: number }[], cells: { r: IRect, cell: ICell }[], body?: IRect } = { tabs: [], cells: [] };

    constructor(private pages: IFormPage[], values: Record<string, TFormValue>, private check: (f: Form) => IFormChecks) {
        for (const p of pages) for (const f of p.fields)
            this.values[f.key] = values[f.key] ?? (f.kind === "check" ? false : f.kind === "picks" || f.kind === "pairs" ? [] : "");
        this.recheck();
    }

    str(key: string) { return String(this.values[key] ?? "").trim(); }
    on(key: string) { return this.values[key] === true; }
    picked(key: string) { return this.values[key] as string[]; }
    /** The rows of a pairs field that hold anything. */
    pairs(key: string): TPairs { return (this.values[key] as TPairs).filter(([n, v]) => n.trim() || v).map(([n, v]) => [n.trim(), v]); }
    /** Whether anything was typed or chosen. */
    get changed() { return this.touched.size > 0; }

    recheck() { this.checks = this.check(this); }

    private problemOf(key: string, page: number): string | undefined {
        return this.tried || this.touched.has(key) || this.left.has(page) || this.checks.now?.includes(key) ? this.checks.problems[key] : undefined;
    }

    private shownPages() { return this.pages.map((p, i) => ({ p, i })).filter(({ p }) => !p.show || p.show()); }
    private fields(page = this.page) { return this.pages[page].fields.filter(f => !f.show || f.show()); }

    private itemsOf(f: IField): IItem[] {
        if (f.kind === "note") return [];
        if (f.kind === "picks") return val(f.options ?? []).map((_, row) => ({ field: f, row, col: 0 }));
        if (f.kind !== "pairs") return [{ field: f, row: 0, col: 0 }];
        const rows = this.values[f.key] as TPairs, last = rows.at(-1);
        // Always one empty row to go on with.
        const n = rows.length + (!last || last[0] || last[1] ? 1 : 0);
        return Array.from({ length: n }, (_, row) => [{ field: f, row, col: 0 }, { field: f, row, col: 1 }]).flat();
    }
    private items() { return this.fields().flatMap(f => this.itemsOf(f)); }
    private current(): IItem | undefined {
        const items = this.items();
        this.focus = Math.max(0, Math.min(this.focus, items.length - 1));
        return items[this.focus];
    }

    // ---- the text under the cursor ----

    private textOf(it: IItem): string | null {
        if (it.field.kind === "text") return String(this.values[it.field.key]);
        if (it.field.kind === "pairs") return (this.values[it.field.key] as TPairs)[it.row]?.[it.col] ?? "";
        return null;
    }
    private setText(it: IItem, text: string) {
        if (it.field.kind === "text") this.values[it.field.key] = text;
        else {
            const rows = (this.values[it.field.key] as TPairs).map(r => [...r] as [string, string]);
            while (rows.length <= it.row) rows.push(["", ""]);
            rows[it.row][it.col] = text;
            this.values[it.field.key] = rows;
        }
        this.edited(it.field.key);
    }
    private edited(key: string) { this.touched.add(key); this.recheck(); }

    private focusOn(i: number) {
        this.focus = i;
        this.follow = true;
        const it = this.current();
        this.cursor = it ? Array.from(this.textOf(it) ?? "").length : 0;
    }

    /** To the field, on whichever page it is. */
    goTo(key: string) {
        const page = this.pages.findIndex((p, i) => (!p.show || p.show()) && this.fields(i).some(f => f.key === key));
        if (page < 0) return;
        this.page = page;
        this.focusOn(Math.max(0, this.items().findIndex(it => it.field.key === key)));
    }

    private turn(by: number, last = false) {
        const pages = this.shownPages(), k = pages.findIndex(x => x.i === this.page) + by;
        if (!pages[k]) return false;
        this.left.add(this.page);
        this.page = pages[k].i;
        this.top = 0;
        this.focusOn(last ? this.items().length - 1 : 0);
        return true;
    }
    private step(by: number) {
        const n = this.items().length, i = this.focus + by;
        if (i >= 0 && i < n) this.focusOn(i);
        else this.turn(by, by < 0);
    }

    private insert(it: IItem, text: string) {
        const chars = Array.from(this.textOf(it)!), add = Array.from(text);
        if (chars.length + add.length > MAX_TEXT) { this.message = `too long: at most ${MAX_TEXT} characters`; return; }
        chars.splice(this.cursor, 0, ...add);
        this.cursor += add.length;
        this.setText(it, chars.join(""));
    }

    private choose(f: IField, option: string) {
        if (f.kind === "choice") this.values[f.key] = option;
        else if (f.kind === "picks") {
            const has = this.picked(f.key).includes(option);
            // In the order they are offered, not the order they were ticked.
            this.values[f.key] = val(f.options ?? []).map(o => o[0]).filter(o => o === option ? !has : this.picked(f.key).includes(o));
        } else if (f.kind === "check") this.values[f.key] = !this.on(f.key);
        this.edited(f.key);
    }

    /** Everything is right. If not, says what isn't and goes to the first field of it. */
    submit(): boolean {
        this.tried = true;
        this.recheck();
        const wrong = Object.keys(this.checks.problems);
        if (!wrong.length) return true;
        const order = this.shownPages().flatMap(({ i }) => this.fields(i).map(f => f.key));
        const first = order.find(k => wrong.includes(k));
        if (first) this.goTo(first);
        // About no field that is on the screen: said at the bottom, never silently refused.
        else this.message = this.checks.problems[wrong[0]];
        return false;
    }

    // ---- input ----

    /** What the keys mean to whoever shows the form; null — it was for the form itself. */
    handle(e: TInputEvent): "submit" | "cancel" | "help" | null {
        if (e.type === "mouse") { this.mouse(e); return null; }
        this.message = "";
        this.follow = true;
        if (e.type === "paste") { this.paste(e); return null; }
        if (e.name === "escape" || e.name === "f10" || e.ctrl && e.name === "c") return "cancel";
        if (e.name === "f1") return "help";
        if (e.name === "f2") return "submit";
        this.key(e);
        return null;
    }

    private paste(e: IPasteEvent) {
        const it = this.current();
        if (!it || this.textOf(it) === null) return;
        const lines = e.text.replace(/^[\r\n]+|[\r\n]+$/g, "").split(/\r\n|\r|\n/);
        if (!lines[0]) { this.message = "nothing was pasted: it was empty, or too long"; return; }
        // A key cut to its first line would be saved as if it were whole.
        if (lines.length > 1) { this.message = "not pasted: it has several lines, and a field holds one"; return; }
        this.insert(it, lines[0].replace(CONTROL, ""));
    }

    private key(e: IKeyEvent) {
        const it = this.current();
        switch (e.name) {
            case "f4": this.reveal = !this.reveal; return;
            case "pagedown": this.turn(1); return;
            case "pageup": this.turn(-1); return;
            case "tab": this.step(e.shift ? -1 : 1); return;
            case "enter": case "down": this.step(1); return;
            case "up": this.step(-1); return;
        }
        if (!it) return;
        if (e.name === "f8") {
            if (it.field.kind !== "pairs") { this.message = "F8 removes a line of NAME = value"; return; }
            if (!(this.values[it.field.key] as TPairs)[it.row]) return;
            this.values[it.field.key] = (this.values[it.field.key] as TPairs).filter((_, i) => i !== it.row);
            this.edited(it.field.key);
            // To the name of the line that took its place.
            this.focusOn(this.focus - it.col);
            return;
        }
        const text = this.textOf(it);
        if (text !== null) return this.edit(it, Array.from(text), e);
        const options = val(it.field.options ?? []).map(o => o[0]);
        if (it.field.kind === "choice") {
            const by = e.name === "left" ? -1 : e.name === "right" || e.name === "space" ? 1 : 0;
            if (by && options.length) this.choose(it.field, options[(Math.max(0, options.indexOf(this.str(it.field.key))) + by + options.length) % options.length]);
        } else if (e.name === "space") this.choose(it.field, options[it.row] ?? "");
        else if (e.name === "left" || e.name === "right") this.step(e.name === "left" ? -1 : 1);
    }

    private edit(it: IItem, chars: string[], e: IKeyEvent) {
        const at = this.cursor = Math.min(this.cursor, chars.length);
        const cut = (from: number, to: number) => { this.cursor = from; this.setText(it, [...chars.slice(0, from), ...chars.slice(to)].join("")); };
        if (e.ctrl) switch (e.name) {
            case "a": this.cursor = 0; return;
            case "e": this.cursor = chars.length; return;
            case "u": cut(0, at); return;
            case "k": cut(at, chars.length); return;
        }
        switch (e.name) {
            case "left": this.cursor = Math.max(0, at - 1); return;
            case "right": this.cursor = Math.min(chars.length, at + 1); return;
            case "home": this.cursor = 0; return;
            case "end": this.cursor = chars.length; return;
            case "backspace": if (at) cut(at - 1, at); return;
            case "delete": if (at < chars.length) cut(at, at + 1); return;
        }
        if (e.ch && !e.ctrl && !e.alt) this.insert(it, e.ch);
    }

    private mouse(e: IMouseEvent) {
        if (e.action === "wheel-up" || e.action === "wheel-down") { this.follow = false; this.top += e.action === "wheel-down" ? 3 : -3; return; }
        if (e.action !== "down" || e.button !== 0) return;
        this.message = "";
        const tab = this.at.tabs.find(t => inside(t.r, e.x, e.y));
        if (tab) { this.left.add(this.page); this.page = tab.page; this.top = 0; this.focusOn(0); return; }
        const hit = this.at.cells.find(c => inside(c.r, e.x, e.y))?.cell;
        if (!hit) return;
        this.focusOn(hit.item);
        if (hit.option !== undefined) this.choose(this.current()!.field, hit.option);
    }

    // ---- drawing ----

    private lines(w: number): ILine[] {
        const out: ILine[] = [];
        const labelW = Math.min(20, Math.floor(w * 0.3)), boxW = Math.min(64, w - labelW);
        let item = 0;
        for (const f of this.fields()) {
            const own = this.itemsOf(f), first = item;
            item += own.length;
            const start = out.length;
            if (f.kind === "text") out.push({ label: f.label, cells: [{ item: first, x: labelW, w: boxW, text: this.textOf(own[0])!, input: true }] });
            else if (f.kind === "check") {
                // A long label goes on under itself: cut off, it would say something else.
                wrap(f.label, w - labelW - 4).forEach((l, i) => {
                    const text = i ? `    ${l}` : `[${this.on(f.key) ? "x" : " "}] ${l}`;
                    out.push({ cells: [{ item: first, x: labelW, w: Math.min(textWidth(text), w - labelW), text, option: "" }] });
                });
            } else if (f.kind === "pairs") {
                const nameW = Math.floor(boxW * 0.4);
                own.filter(i => i.col === 0).forEach((i, row) => out.push({ label: row ? undefined : f.label, text: undefined, cells: [
                    { item: first + row * 2, x: labelW, w: nameW, text: this.textOf(i)!, input: true },
                    { item: first + row * 2 + 1, x: labelW + nameW + 3, w: boxW - nameW - 3, text: this.textOf(own[row * 2 + 1])!, input: true },
                ] }));
            } else if (f.kind !== "note") {
                // The options side by side, on as many lines as they take.
                let line: ILine = { label: f.label, cells: [] }, x = labelW;
                val(f.options ?? []).forEach(([option, label], k) => {
                    const on = f.kind === "choice" ? this.str(f.key) === option : this.picked(f.key).includes(option);
                    const text = f.kind === "choice" ? `(${on ? "•" : " "}) ${label}` : `[${on ? "x" : " "}] ${label}`, tw = Math.min(textWidth(text), w - labelW);
                    if (line.cells.length && x + tw > w) { out.push(line); line = { cells: [] }; x = labelW; }
                    line.cells.push({ item: first + (f.kind === "picks" ? k : 0), x, w: tw, text, option });
                    x += tw + 2;
                });
                out.push(line);
            } else if (f.label) out.push({ label: f.label, cells: [] });
            const problem = this.problemOf(f.key, this.page);
            const say = (text: string, mark: string) => wrap(text, w - labelW - 2).forEach((l, i) => out.push({ text: `${mark[0]}${i ? "  " : mark.slice(1)}${l}`, cells: [] }));
            if (problem) say(problem, "r✗ ");
            else if (this.checks.warnings[f.key]) say(this.checks.warnings[f.key], "y⚠ ");
            else if (val(f.hint ?? "")) wrap(val(f.hint ?? ""), w - labelW).forEach(l => out.push({ text: "d" + l, cells: [] }));
            if (own.length) for (let i = start; i < out.length; i++) out[i].item = out[i].cells.length ? undefined : first + own.length - 1;
            out.push({ cells: [] });
        }
        out.pop();
        return out;
    }

    private drawInput(s: Screen, x: number, y: number, c: ICell, it: IItem, focused: boolean, t: ITheme) {
        const style = focused ? t.inputActive : t.input;
        s.fill(x, y, c.w, 1, style);
        const secret = it.field.kind === "pairs" && it.col === 1 && !this.reveal;
        // What was typed is drawn without control characters (they can't be typed, and a paste drops them).
        const chars = secret ? Array.from(c.text, () => "•") : Array.from(c.text);
        if (!chars.length && !focused) { s.put(x, y, t.ink.dim(val(it.field.placeholder ?? "")), style, c.w); return; }
        if (!focused) { s.put(x, y, chars.join(""), style, c.w); return; }
        // The part around the cursor, which takes a cell of its own after the last character.
        const at = Math.min(this.cursor, chars.length);
        let from = at, used = 1;
        while (from > 0 && used + cellWidth(chars[from - 1].codePointAt(0)!) <= c.w) used += cellWidth(chars[--from].codePointAt(0)!);
        const before = chars.slice(from, at).join("");
        if (chars.length) s.put(x, y, chars.slice(from).join(""), style, c.w);
        else s.put(x + 1, y, t.ink.dim(val(it.field.placeholder ?? "")), style, c.w - 1);
        s.put(x + textWidth(before), y, chars[at] ?? " ", t.cursor, Math.max(1, cellWidth((chars[at] ?? " ").codePointAt(0)!)));
    }

    /** Draws the form inside `r`: the pages on the first line, the fields, and what is wrong with it as a whole on the last. */
    draw(s: Screen, r: IRect, t: ITheme) {
        const ink = t.ink;
        this.at = { tabs: [], cells: [] };
        let x = r.x + 1;
        const pages = this.shownPages();
        pages.forEach(({ p, i }, k) => {
            const wrong = this.fields(i).some(f => this.problemOf(f.key, i));
            const label = ` ${k + 1} ${p.title}${wrong ? " ✗" : ""} `, w = textWidth(label);
            if (x + w > r.x + r.w) return;
            s.put(x, r.y, label, i === this.page ? t.titleActive : t.panel);
            this.at.tabs.push({ r: { x, y: r.y, w, h: 1 }, page: i });
            x += w + 1;
        });
        const body = { x: r.x + 1, y: r.y + 2, w: r.w - 2, h: Math.max(1, r.h - 4) };
        const lines = this.lines(body.w), items = this.items();
        this.current();
        if (this.follow) {
            const mine = lines.map((l, i) => l.cells.some(c => c.item === this.focus) || l.item === this.focus ? i : -1).filter(i => i >= 0);
            if (mine.length) {
                if (mine.at(-1)! >= this.top + body.h) this.top = mine.at(-1)! - body.h + 1;
                if (mine[0] < this.top) this.top = mine[0];
            }
        }
        this.top = Math.max(0, Math.min(this.top, lines.length - body.h));
        const labelW = Math.min(20, Math.floor(body.w * 0.3));
        lines.slice(this.top, this.top + body.h).forEach((l, i) => {
            const y = body.y + i;
            if (l.label) s.put(body.x, y, l.label, t.panel, l.cells.length ? labelW - 1 : body.w);
            if (l.text) s.put(body.x + labelW, y, (l.text[0] === "r" ? ink.red : l.text[0] === "y" ? ink.yellow : ink.dim)(l.text.slice(1)), t.panel, body.w - labelW);
            for (const c of l.cells) {
                const cx = body.x + c.x, focused = c.item === this.focus, it = items[c.item];
                if (c.input) this.drawInput(s, cx, y, c, it, focused, t);
                // One choice is one field: the mark is on what is chosen in it.
                else s.put(cx, y, c.text, focused && (it.field.kind !== "choice" || this.str(it.field.key) === c.option) ? t.selected : t.panel, c.w);
                this.at.cells.push({ r: { x: cx, y, w: c.w, h: 1 }, cell: c });
            }
            if (l.cells.length === 2 && l.cells[1].input) s.put(body.x + l.cells[1].x - 2, y, "=", t.panel);
        });
        const more = `${this.top > 0 ? "↑" : " "}${this.top + body.h < lines.length ? "↓" : " "}`;
        s.put(r.x + r.w - 3, r.y + r.h - 1, more, t.panel);
        const whole = this.tried && this.checks.problems[""] ? ink.red(`✗ ${this.checks.problems[""]}`) : "";
        s.put(r.x + 1, r.y + r.h - 1, this.message ? ink.yellow(this.message) : whole, t.panel, r.w - 5);
    }
}
