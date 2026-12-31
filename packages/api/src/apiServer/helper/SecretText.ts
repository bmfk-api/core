// Secrets in a text of any origin, found by the name before them: JSON (also JSON inside a JSON string), dumps of
// objects, forms and URLs, headers, XML, "password: …" in a sentence. Request bodies come here, so it is one pass from
// left to right, and no input makes it look at the same characters over and over.

import { isSensitive, isSensitiveParam, sensitivity } from "./SensitiveKeys";

const MARK = "<REDACTED>";
const NAME = String.raw`[\w$.\-%[\]]`;
const NAMED = new RegExp([
    // "name": — in JSON inside a string its quotes are \" and one level deeper \\\"
    String.raw`(?<!\\)(\\*)(["'])([^"'\\\r\n]{1,128})\1\2\s{0,16}(?::|=>?)\s{0,64}`,
    // name: or name=
    String.raw`(?<!${NAME})(${NAME}{1,128})([ \t]{0,16}(?::(?!:)=?|=(?!=)>?)[ \t]{0,16})`,
    // <name attributes>
    String.raw`<([A-Za-z_][\w:.-]{0,127})((?:\s[^<>]{0,1024})?)>`,
].join("|"), "g");

// A value without quotes: after name= up to what ends it in a URL or a form, elsewhere also up to a comma or a bracket.
const FORM_VALUE = /(?:[^\s&"'<>;\\]|\\+(?!["'\\]))+/y;
const BARE_VALUE = /(?:[^\s&"'<>;,)}\]\\]|\\+(?!["'\\]))+/y;
const EMPTY = /^(?:true|false|null|undefined|NaN|\?|-)$/;
const CLOSING = /^\s*[,}\]][\s,}\]]*(?:\\*["'[{]|$)/;   // what follows a closing quote in JSON
const NUMBER = /^[-+]?\d[\d.]*$/;

// Headers whose value is more than one word.
const HEADER = /^(?:(?:proxy-|x-)?authorization|(?:set-)?cookie)$/i;
// What a sentence says about a secret: "password: required".
const REMARK = /^(?:required|missing|invalid|expired|empty|wrong|incorrect|mandatory|unknown|unset|none|yes|no|ok|valid|optional|denied|declined|approved|failed|revoked|disabled|enabled|hidden|set|not set|true|false|null|undefined)\W{0,3}$/i;
// Hidden in data, but in a sentence these are mostly about something else: "cache key: user:5", "expiration: 30 days".
const EVERYDAY = /^(?:key|auth|pass|exp|expiry|expiration|cid|sid)$/i;

/** Whether the word after "password: " in a sentence looks like a password rather than the next word. */
const looksSecret = (word: string) => word.length >= 20 || /\d|[a-z][A-Z]|[!@#$%^&*+=~|]/.test(word);

const match = (re: RegExp, text: string, at: number): string => { re.lastIndex = at; return re.exec(text)?.[0] ?? ""; };

// The backslashes just before `at`, not counting beyond `from`.
function slashesBefore(text: string, at: number, from = 0): number {
    let n = 0;
    while (at - n > from && text[at - n - 1] === "\\") n++;
    return n;
}

// Where the content of a string ends, or the text when it isn't closed. `level`: the backslashes before its opening quote.
// A quote with fewer of them closes the string around this one; in the content, `level + 1` of them make one escaped quote.
function stringEnd(text: string, from: number, quote: string, level: number): number {
    for (let q = text.indexOf(quote, from); q >= 0; q = text.indexOf(quote, q + 1)) {
        const n = slashesBefore(text, q, from);
        if (quote === "'" && n === 0 && q > from && text[q + 1] === "'") q++;   // 'it''s'
        else if (n < level || (n - level) % (2 * (level + 1)) === 0) return q - Math.min(n, level);
    }
    return text.length;
}

// After the array or object that begins at `at`.
function nestedEnd(text: string, at: number, level = -1): number {
    let depth = 0;
    for (let i = at; i < text.length; i++) {
        const c = text[i];
        if (c === "[" || c === "{") depth++;
        else if (c === "]" || c === "}") { if (--depth === 0) return i + 1; }
        else if (c === '"' || c === "'") {
            const n = slashesBefore(text, i, at);
            if (level < 0) level = n;
            if (n < level) return i - n;       // the end of the string all this is in
            i = stringEnd(text, i + 1, c, level) + level;
            if (text[i] !== c) return Math.min(i - level, text.length);
        }
    }
    return text.length;
}

/** The text with the values of sensitive names replaced by "<REDACTED>". */
export function hideNamed(text: string): string {
    let out = "", copied = 0, from = 0;
    let pair = false;   // { "name": "x-api-key", "value": … }
    const hide = (a: number, b: number, by = MARK) => {
        if (b <= copied || b <= a || text.startsWith(MARK, a)) return;
        if (a >= copied) out += text.slice(copied, a) + by;
        copied = b;
    };
    // A string, an array, an object or a buffer at `at`. The search goes on inside a hidden string: what was taken for
    // its opening quote may have been the closing one of the text before.
    const hideDelimited = (at: number, level: number, by: string): boolean => {
        let open = at;
        while (text[open] === "\\") open++;
        const c = text[open];
        if (c === '"' || c === "'" || c === "`") {
            // {"error":"Invalid token:","next":…: the quote after the colon ends the message.
            if (level >= 0 || !CLOSING.test(text.slice(open + 1, open + 40))) hide(open + 1, stringEnd(text, open + 1, c, open - at));
            from = open + 1;
        } else if (open === at && (c === "[" || c === "{")) hide(at, from = nestedEnd(text, at, level), by);
        else if (text.startsWith("<Buffer ", at)) hide(at, from = text.indexOf(">", at) + 1 || text.length, by);
        else return false;
        return true;
    };

    for (let m: RegExpExecArray | null; ;) {
        NAMED.lastIndex = from;
        if (!(m = NAMED.exec(text))) break;
        const at = from = m.index + m[0].length;

        if (m[3] !== undefined) {
            const quote = m[1] + m[2];
            let name = m[3];
            if (/^(?:name|key|field|header|param)$/i.test(name)) pair = isSensitive(/^\\*["']([\w.-]{1,64})\\*["']/.exec(text.slice(at, at + 80))?.[1] ?? "");
            else if (pair && /^value$/i.test(name)) { name = "secret"; pair = false; }
            if (!sensitivity(name)) continue;
            const word = match(BARE_VALUE, text, at);
            if (EMPTY.test(word)) continue;
            if (NUMBER.test(word)) { if (isSensitive(name, 0)) hide(at, from = at + word.length, quote + MARK + quote); }
            else if (isSensitive(name, "") && !hideDelimited(at, m[1].length, quote + MARK + quote) && looksSecret(word))
                hide(at, from = at + word.length);
        }

        else if (m[4] !== undefined) {
            const separator = m[5], equals = separator.includes("="), spaced = /[ \t]/.test(separator);
            let name = m[4], start = m.index;
            const escaped = text[start - 1] === "\\" && /^[nrt]./.test(name);   // …\nname: in a JSON string
            if (escaped && !sensitivity(name)) { name = name.slice(1); start++; }
            // "Verification code: 123456": the word before belongs to the name.
            if (!equals && /^(?:code|key|phrase)$/i.test(name)) {
                const before = /[A-Za-z]{2,20}[ -]$/.exec(text.slice(Math.max(0, start - 21), start))?.[0];
                if (before && sensitivity(before + name) === "any") name = before + name;
            }
            const first = start === 0 || /[\r\n"'`]/.test(text[start - 1]) || escaped;
            const param = equals && !spaced && (first || /[?&;]/.test(text[start - 1])) && isSensitiveParam(name);
            const kind = sensitivity(name);
            if (!kind && !param) continue;
            if ((param || isSensitive(name, "")) && hideDelimited(at, -1, MARK)) continue;

            if (!spaced) {
                const word = match(equals ? FORM_VALUE : BARE_VALUE, text, at);
                if (!EMPTY.test(word) && (param || isSensitive(name, NUMBER.test(word) ? 0 : ""))) hide(at, from = at + word.length);
                continue;
            }
            if (kind !== "any") continue;
            // A line of a config or a header: to its end.
            if (first || /(?:^|[\r\n])[ \t]*$/.test(text.slice(Math.max(0, start - 80), start))) {
                const line = text.slice(at, lineEnd(text, start, at, escaped)).trimEnd();
                if (!REMARK.test(line) && (/^\S+$/.test(line) || (HEADER.test(name) && (line.includes("=") || /^\S+[ \t]+\S+$/.test(line))))) {
                    hide(at, from = at + line.length);
                    continue;
                }
            }
            // A sentence: only a word that can't be a part of it.
            if (!EVERYDAY.test(name)) {
                const word = match(BARE_VALUE, text, at);
                if (looksSecret(word)) hide(at, from = at + word.length);
            }
        }

        else {
            // <password>…</password>
            const attributes = m[7], content = at;
            from = m.index + 1 + m[6].length;
            if (!sensitivity(m[6])) continue;
            let end = text.indexOf("<", content), a = content;
            if (text.startsWith("<![CDATA[", content)) { a = content + 9; end = text.indexOf("]]>", a); if (end < 0) end = text.length; }
            else if (end < 0 && /^[^\s"'`]+$/.test(text.slice(content))) end = text.length;   // the text is cut here
            else if (end < 0 || !/^<\\*\//.test(text.slice(end, end + 8))) continue;
            if (attributes) { const shown = hideNamed(attributes); if (shown !== attributes) hide(from, content - 1, shown); }
            const value = text.slice(a, end).trim();
            if (value && isSensitive(m[6], NUMBER.test(value) ? 0 : "")) hide(a, end);
            from = Math.max(a, end);
        }
    }
    return copied ? out + text.slice(copied) : text;
}

// The end of the line `at` is in: of a real one, or of one inside a JSON string (it ends with \r or \n, or with the string).
function lineEnd(text: string, start: number, at: number, escaped: boolean): number {
    const before = text[start - 1];
    let end = text.length;
    if (before === '"' || before === "'" || before === "`") end = stringEnd(text, at, before, slashesBefore(text, start - 1));
    else if (escaped) {
        const mark = /\\[rn]|\\*["']/g;
        mark.lastIndex = at;
        end = mark.exec(text)?.index ?? end;
    }
    const line = text.slice(at, end).search(/[\r\n]/);
    return line < 0 ? end : at + line;
}
