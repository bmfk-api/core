// A screen of cells for the terminal UI: draw a whole frame into it, then `flush()` returns only what changed since
// the last frame, as escape sequences. No flicker, little output over a slow SSH link. 16 colours only: they are what
// every terminal (and a Linux console) shows the same.

export interface IStyle {
    fg?: number;        // SGR code: 30–37, 90–97
    bg?: number;        // SGR code: 40–47, 100–107
    bold?: boolean;
    dim?: boolean;
    underline?: boolean;
    inverse?: boolean;
}

export function sgrOf(s: IStyle): string {
    const p = ["0"];
    if (s.bold) p.push("1");
    if (s.dim) p.push("2");
    if (s.underline) p.push("4");
    if (s.inverse) p.push("7");
    if (s.fg !== undefined) p.push(String(s.fg));
    if (s.bg !== undefined) p.push(String(s.bg));
    return p.join(";");
}

/** Cells a code point takes: 0 (combining marks, zero-width), 2 (East Asian wide, most emoji) or 1. */
export function cellWidth(cp: number): number {
    if (cp >= 0x300 && cp <= 0x36f || cp >= 0x200b && cp <= 0x200f || cp >= 0xfe00 && cp <= 0xfe0f || cp === 0x20e3) return 0;
    if (cp >= 0x1100 && cp <= 0x115f || cp >= 0x2e80 && cp <= 0xa4cf && cp !== 0x303f || cp >= 0xac00 && cp <= 0xd7a3 ||
        cp >= 0xf900 && cp <= 0xfaff || cp >= 0xfe30 && cp <= 0xfe4f || cp >= 0xff00 && cp <= 0xff60 || cp >= 0xffe0 && cp <= 0xffe6 ||
        cp >= 0x1f300 && cp <= 0x1f64f || cp >= 0x1f900 && cp <= 0x1f9ff || cp >= 0x20000 && cp <= 0x3fffd) return 2;
    return 1;
}

/** Visible cells of a text; colour codes (`\x1b[…m`) take none. */
export function textWidth(s: string): number {
    let n = 0;
    for (const ch of s.replace(/\x1b\[[0-9;]*m/g, "")) n += cellWidth(ch.codePointAt(0)!);
    return n;
}

// A colour code inside drawn text changes the style on top of the base one; a reset goes back to the base.
function applySgr(params: string, base: IStyle, cur: IStyle): IStyle {
    let s = { ...cur };
    for (const v of (params === "" ? "0" : params).split(";").map(Number)) {
        if (v === 0) s = { ...base };
        else if (v === 1) s.bold = true;
        else if (v === 2) s.dim = true;
        else if (v === 22) { s.bold = base.bold; s.dim = base.dim; }
        else if (v === 4) s.underline = true;
        else if (v === 24) s.underline = base.underline;
        else if (v === 7) s.inverse = true;
        else if (v === 27) s.inverse = base.inverse;
        else if (v >= 30 && v <= 37 || v >= 90 && v <= 97) s.fg = v;
        else if (v === 39) s.fg = base.fg;
        else if (v >= 40 && v <= 47 || v >= 100 && v <= 107) s.bg = v;
        else if (v === 49) s.bg = base.bg;
    }
    return s;
}

export class Screen {
    cols = 0;
    rows = 0;
    // "" marks the right half of a wide character.
    private ch: string[] = [];
    private st: string[] = [];
    private shownCh: (string | null)[] = [];
    private shownSt: (string | null)[] = [];

    constructor(cols: number, rows: number) { this.resize(cols, rows); }

    /** A new size: the next flush draws everything. */
    resize(cols: number, rows: number) {
        this.cols = Math.max(1, cols);
        this.rows = Math.max(1, rows);
        const n = this.cols * this.rows;
        this.ch = new Array(n).fill(" ");
        this.st = new Array(n).fill("0");
        this.shownCh = new Array(n).fill(null);
        this.shownSt = new Array(n).fill(null);
    }

    /** The next flush draws everything (after something else wrote to the terminal). */
    invalidate() { this.shownCh.fill(null); this.shownSt.fill(null); }

    // Overwriting half of a wide character blanks the other half: the terminal does the same.
    private set(k: number, ch: string, sgr: string) {
        const x = k % this.cols;
        if (ch !== "" && this.ch[k] === "" && x > 0) this.ch[k - 1] = " ";
        if (ch !== "" && x + 1 < this.cols && this.ch[k + 1] === "") this.ch[k + 1] = " ";
        this.ch[k] = ch; this.st[k] = sgr;
    }

    fill(x: number, y: number, w: number, h: number, style: IStyle, ch = " ") {
        const sgr = sgrOf(style);
        for (let r = Math.max(0, y); r < Math.min(this.rows, y + h); r++)
            for (let c = Math.max(0, x); c < Math.min(this.cols, x + w); c++) this.set(r * this.cols + c, ch, sgr);
    }

    /**
     * Text at (x, y) in `style`, cut at `max` cells (default: the right edge). Colour codes in the text apply on top
     * of the style; any other control character is dropped. Returns the cells written.
     */
    put(x: number, y: number, text: string, style: IStyle = {}, max = this.cols - x): number {
        if (y < 0 || y >= this.rows || max <= 0) return 0;
        const end = Math.min(this.cols, x + max);
        let cur = { ...style }, sgr = sgrOf(cur), col = x, i = 0;
        while (i < text.length) {
            if (text[i] === "\x1b") {
                const m = /^\x1b\[([0-9;]*)m/.exec(text.slice(i, i + 32));
                if (m) { cur = applySgr(m[1], style, cur); sgr = sgrOf(cur); i += m[0].length; } else i++;
                continue;
            }
            const cp = text.codePointAt(i)!;
            const ch = String.fromCodePoint(cp);
            i += ch.length;
            if (cp < 0x20 || cp >= 0x7f && cp < 0xa0) continue;
            const w = cellWidth(cp);
            if (w === 0) continue;
            if (col + w > end) {
                // A wide character that doesn't fit: a blank instead of half of it.
                if (col < end && col >= 0) { this.set(y * this.cols + col, " ", sgr); col++; }
                break;
            }
            if (col >= 0) {
                this.set(y * this.cols + col, ch, sgr);
                if (w === 2) {
                    const r = y * this.cols + col + 1;
                    if (col + 2 < this.cols && this.ch[r + 1] === "") this.ch[r + 1] = " ";
                    this.ch[r] = ""; this.st[r] = sgr;
                }
            }
            col += w;
        }
        return col - x;
    }

    /** The escape sequences that turn the last flushed frame into this one. */
    flush(): string {
        let out = "", cx = -1, cy = -1, sgr: string | null = null;
        for (let y = 0; y < this.rows; y++) {
            for (let x = 0; x < this.cols; x++) {
                const k = y * this.cols + x;
                if (this.ch[k] === this.shownCh[k] && this.st[k] === this.shownSt[k]) continue;
                let ch = this.ch[k];
                if (ch === "") {
                    // The right half of a wide character is drawn with its left half.
                    if (x > 0 && cellWidth(this.ch[k - 1].codePointAt(0) ?? 32) === 2) {
                        this.shownCh[k] = ch; this.shownSt[k] = this.st[k];
                        continue;
                    }
                    ch = " ";
                }
                if (cx !== x || cy !== y) out += `\x1b[${y + 1};${x + 1}H`;
                if (sgr !== this.st[k]) { sgr = this.st[k]; out += `\x1b[${sgr}m`; }
                const w = ch === " " ? 1 : cellWidth(ch.codePointAt(0)!);
                if (w === 2 && x + 1 < this.cols) {
                    out += ch;
                    this.shownCh[k + 1] = this.ch[k + 1]; this.shownSt[k + 1] = this.st[k + 1];
                    cx = x + 2;
                } else { out += w === 2 ? " " : ch; cx = x + 1; }
                cy = y;
                this.shownCh[k] = this.ch[k]; this.shownSt[k] = this.st[k];
                // The last column leaves the cursor waiting to wrap: position it again before the next write.
                if (cx >= this.cols) cx = -1;
            }
        }
        return out ? out + "\x1b[0m" : "";
    }

    /** The frame as plain text, one string per row (for tests and for checks). */
    text(): string[] {
        const lines: string[] = [];
        for (let y = 0; y < this.rows; y++) lines.push(this.ch.slice(y * this.cols, (y + 1) * this.cols).join(""));
        return lines;
    }

    /** The SGR parameters of a cell (for tests). */
    styleAt(x: number, y: number): string { return this.st[y * this.cols + x]; }
}
