// How the review page shows text someone may have written to mislead the reader.

// Characters that show as nothing or reorder the text around them: control characters, a lone carriage return (a line
// end for JavaScript, not for the eye), zero-width and bidirectional ones ("Trojan Source"), blank letters that can
// name a variable, variation selectors and tags (they can carry hidden data).
const INVISIBLE = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f\u00ad\u034f\u061c\u115f\u1160\u17b4\u17b5\u180b-\u180f\u200b-\u200f\u2028-\u202e\u2060-\u206f\u3164\ufe00-\ufe0f\ufeff\uffa0\ufff9-\ufffb]|\r(?!\n)|[\u{1bca0}-\u{1bca3}\u{1d173}-\u{1d17a}\u{e0000}-\u{e0fff}]/gu;
const JOINER = /[\u200c\u200d]/, SELECTOR = /[\ufe0e\ufe0f]/;

// Where such a character belongs: a joiner between letters of a script that needs it or inside an emoji, a selector
// after an emoji, the mark at the beginning of a file.
function belongs(text: string, at: number, c: string): boolean {
    const before = text[at - 1] ?? "", after = text[at + 1] ?? "";
    if (JOINER.test(c)) return before > "\x7f" && after > "\x7f" && !JOINER.test(before) && !JOINER.test(after) && !SELECTOR.test(after);
    if (SELECTOR.test(c)) return (before > "\x7f" && !/[\ufe00-\ufe0f]/.test(before)) || (/[0-9#*]/.test(before) && after === "\u20e3");
    if (c === "\ufeff") return at === 0 || (/[+\- ]/.test(before) && (at === 1 || text[at - 2] === "\n"));
    return false;
}

const written = (c: string) => `⟦U+${c.codePointAt(0)!.toString(16).toUpperCase().padStart(4, "0")}⟧`;

/** The text with its invisible characters written out: ⟦U+202E⟧. */
export function visible(text: string): string {
    return text.replace(INVISIBLE, (c, at: number) => belongs(text, at, c) ? c : written(c));
}

/** Whether `visible` would write something out. */
export function hasInvisible(text: string): boolean {
    INVISIBLE.lastIndex = 0;
    for (let m; (m = INVISIBLE.exec(text));) if (!belongs(text, m.index, m[0])) return true;
    return false;
}

/** The same for a name, an address or a version: in them a line break or a tab is out of place too. */
export function visibleName(text: string): string {
    return visible(text).replace(/[\t\r\n]/g, written);
}

// Cyrillic and Greek letters that look like Latin ones.
const LOOKS_LATIN = new Set("асеорхуіјѕһԁԛԝӏАВЕКМНОРСТУХІЈЅԌԚԜӀαικνορυΑΒΕΖΗΙΚΜΝΟΡΤΥΧ");

/** Words among the added lines of a diff that mix Latin letters with others that look the same: "аdmin" isn't "admin". */
export function lookAlikes(diff: string, max = 5): string[] {
    const found = new Set<string>();
    const next = /[A-Za-z][\u0370-\u052f]|[\u0370-\u052f][A-Za-z]/g;
    for (let m, words = 0; found.size < max && (m = next.exec(diff));) {
        if (++words > 100_000) { found.add("… (too many to check)"); break; }
        const line = diff.lastIndexOf("\n", m.index) + 1;
        const head = /[\p{L}\p{N}_$]*$/u.exec(diff.slice(Math.max(line, m.index - 40), m.index))![0];
        const tail = /^[\p{L}\p{N}_$]*/u.exec(diff.slice(m.index, m.index + 40))![0];
        next.lastIndex = m.index + tail.length;
        const word = head + tail;
        if (diff[line] !== "+" || diff.startsWith("+++ ", line)) continue;
        if (Array.from(word).every(c => !/[\u0370-\u052f]/.test(c) || LOOKS_LATIN.has(c))) found.add(word);
    }
    return Array.from(found);
}

/** Lines of 2000 characters and more, broken after each statement (or where it ends up long all the same). */
export function brokenUp(text: string): string {
    const lines = text.split("\n");
    if (lines.every(l => l.length < 2000)) return text;
    return lines.map(l => l.length < 2000 ? l : l.replace(/[;{},](?=[^\r])/g, "$&\n").replace(/[^\n]{2000}(?=[^\r\n])/g, "$&\n")).join("\n");
}
