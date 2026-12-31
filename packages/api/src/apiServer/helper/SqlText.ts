// Reading SQL text: for logs and statistics, and to see where a value goes into a query. The values in it come from
// requests, so everything here goes over the text once: a regular expression that looks for the end of a quoted string
// can be made to look for it again and again.

const isSpace = (c: string) => c === " " || c === "\n" || c === "\t" || c === "\r" || c === "\f" || c === "\v";
const isDigit = (c: string) => c >= "0" && c <= "9";
const isWord = (c: string) => (c >= "a" && c <= "z") || (c >= "A" && c <= "Z") || isDigit(c) || c === "_" || c === "$" || c === "@" || c > "\x7f";
const isQuote = (c: string) => c === "'" || c === '"' || c === "`";

/** After the string (or `identifier`) whose opening quote is at `at`; the end of the text when it isn't closed. */
function skipString(sql: string, at: number): number {
    const quote = sql[at];
    for (let i = at + 1; i < sql.length; i++) {
        const c = sql[i];
        if (c === "\\" && quote !== "`") i++;
        else if (c === quote) {
            if (sql[i + 1] !== quote) return i + 1;
            i++;   // a doubled quote is a quote inside
        }
    }
    return sql.length;
}

function skipWord(sql: string, i: number): number {
    while (i < sql.length && isWord(sql[i])) i++;
    return i;
}

// A comment at `i`: its end; otherwise `i`. What is in /*! … */ MySQL executes.
function skipComment(sql: string, i: number): number {
    const c = sql[i];
    if (c === "/" && sql[i + 1] === "*") {
        const end = sql[i + 2] === "!" ? i + 1 : sql.indexOf("*/", i + 2);
        return end < 0 ? sql.length : end + 2;
    }
    if (c === "#" || (c === "-" && sql[i + 1] === "-" && (i + 2 >= sql.length || isSpace(sql[i + 2])))) {
        const end = sql.indexOf("\n", i);
        return end < 0 ? sql.length : end + 1;
    }
    return i;
}

function skipBlank(sql: string, i: number): number {
    for (;;) {
        while (i < sql.length && isSpace(sql[i])) i++;
        const end = skipComment(sql, i);
        if (end === i) return i;
        i = end;
    }
}

/**
 * What a place in `sql` is inside of: the quote of a string or of an identifier (', " or `), "/*" for a comment that ends
 * with its second half, "" for anything else. Ask from the beginning to the end: the text is read once.
 */
export function sqlContext(sql: string): (at: number) => string {
    let next = 0, context = "";
    return at => {
        while (next <= at && next < sql.length) {
            const from = next;
            next = isQuote(sql[from]) ? skipString(sql, from) : Math.max(skipComment(sql, from), from + 1);
            context = isQuote(sql[from]) ? sql[from] : sql.startsWith("/*", from) ? "/*" : "";
        }
        return context;
    };
}

// Where the text between parentheses that begins at `i` ends: at the closing one, or with `item` at the next comma.
function contentEnd(sql: string, i: number, item = false): number {
    for (let depth = 0; i < sql.length;) {
        const c = sql[i];
        if (c === "(") depth++;
        else if (c === ")") { if (depth-- === 0) return i; }
        else if (item && c === "," && depth === 0) return i;
        else if (isQuote(c)) { i = skipString(sql, i); continue; }
        else if (skipComment(sql, i) > i) { i = skipComment(sql, i); continue; }
        i++;
    }
    return sql.length;
}

// After the value at `i`: a literal, a list, a function's call with a literal in it. For a column, NULL, ? or a
// subquery — `i`.
function valueEnd(sql: string, i: number): number {
    const c = sql[i];
    if (c === undefined) return i;
    if (c === "'" || c === '"') {
        let end = skipString(sql, i);   // 'a' 'b' is one string
        for (let next = skipBlank(sql, end); sql[next] === "'" || sql[next] === '"'; next = skipBlank(sql, end)) end = skipString(sql, next);
        return end;
    }
    if (isDigit(c) || ((c === "-" || c === "+" || c === ".") && isDigit(sql[i + 1] ?? ""))) {
        i++;
        while (i < sql.length && (isWord(sql[i]) || sql[i] === ".")) i++;
        return i;
    }
    const open = isWord(c) ? skipWord(sql, i) : i;
    if (open > i && sql[open] === "'") return skipString(sql, open);   // X'…', _utf8'…'
    if (sql[open] !== "(") return i;
    // The literal is looked for nearby only: calls nested thousands deep would be read again at each level.
    const near = sql.slice(open + 1, open + 2000), literal = near.search(/['"\d]/);
    if (literal < 0 || /^\s*(?:SELECT|WITH)\b/i.test(near)) return i;
    const end = contentEnd(sql, open + 1);
    return open + 1 + literal < end ? Math.min(end + 1, sql.length) : i;
}

// Their arguments are passwords, keys and what is encrypted with them.
const CRYPTO = /^(?:(?:old_)?password|(?:aes|des|pgp_sym|pgp_pub)_(?:en|de)crypt|encrypt|encode|decode|sha[12]?|md5|crypt|hmac|digest)$/i;

interface IParentheses {
    names: string[];               // the last name of each item: the columns of INSERT INTO t (a, b)
    last: string;
    item: number;
    hidden: boolean[] | null;      // in a row of VALUES: which items to hide
    rows: boolean[] | null;        // after VALUES: the same for the rows that follow
    crypto: boolean;
}

/**
 * The query with the values of sensitive columns replaced by `mask`: in `column = value`, `column IN (…)`, in
 * `(columns) VALUES (values), …`, after a sensitive name in quotes (`'$.password', 'x'` of JSON_SET, name and value
 * pairs), in IDENTIFIED BY, and strings inside the encryption functions. The rest is unchanged.
 */
export function maskSql(sql: string, sensitive: (column: string) => boolean, mask = "'<REDACTED>'"): string {
    let out = "", copied = 0;
    const hide = (from: number, to: number, by = mask) => { if (to > from) { out += sql.slice(copied, from) + by; copied = to; } };
    const hideValue = (at: number): number => {
        const end = valueEnd(sql, at);
        hide(at, end, sql[at] === "(" ? `(${mask})` : mask);
        return end;
    };

    const parentheses = (outer?: IParentheses, crypto = false): IParentheses =>
        ({ names: [], last: "", item: 0, hidden: outer?.rows ?? null, rows: null, crypto: crypto || !!outer?.crypto });
    const stack: IParentheses[] = [];
    let inside = parentheses();
    let columns: string[] | null = null;   // of the parentheses that closed just before this point
    let name = "", quoted = false;         // the name just before it, and whether it was in quotes: 'name' or "name"
    let identified = false;                // after IDENTIFIED or SET PASSWORD FOR

    // At the beginning of an item of a row: hides it when its column is sensitive.
    const hideItem = (at: number): number => {
        if (!inside.hidden?.[inside.item]) return at;
        const from = skipBlank(sql, at), end = contentEnd(sql, from, true);
        let to = end;
        while (to > from && isSpace(sql[to - 1])) to--;
        hide(from, to);
        return end;
    };

    for (let i = 0; (i = skipBlank(sql, i)) < sql.length;) {
        const c = sql[i];

        if (c === "(") {
            stack.push(inside);
            inside = parentheses(inside, !quoted && CRYPTO.test(name));
            i = hideItem(i + 1);
            name = ""; columns = null;
        } else if (c === ")") {
            inside.names.push(inside.last);
            columns = inside.names;
            name = columns.find(sensitive) ?? "";   // LOWER(token) = '…'
            quoted = false;
            inside = stack.pop() ?? parentheses();
            i++;
        } else if (c === ",") {
            if (inside.names.length < 5000) inside.names.push(inside.last);
            inside.last = "";
            inside.item++;
            i = quoted && name && sensitive(name) ? Math.max(hideValue(skipBlank(sql, i + 1)), i + 1) : hideItem(i + 1);
            name = ""; columns = null;
        } else if (isQuote(c) || isWord(c)) {
            const end = isQuote(c) ? skipString(sql, i) : skipWord(sql, i);
            const word = isQuote(c) ? sql.slice(i + 1, Math.min(end - 1, i + 200)) : sql.slice(i, end);
            const keyword = isQuote(c) || word.length > 10 ? "" : word.toUpperCase();
            if (name && (keyword === "NOT" || keyword === "COLLATE")) {     // token NOT IN (…), token COLLATE x = '…'
                i = keyword === "NOT" ? end : skipWord(sql, skipBlank(sql, end));
                continue;
            }
            if ((name && /^(?:IN|LIKE|REGEXP|RLIKE|BETWEEN)$/.test(keyword)) || (identified && /^(?:BY|AS)$/.test(keyword))) {
                i = identified || sensitive(name) ? Math.max(hideValue(skipBlank(sql, end)), end) : end;
                name = ""; columns = null; identified = false;
                continue;
            }
            if (columns && (keyword === "VALUES" || keyword === "VALUE")) {
                const hidden = columns.map(sensitive);
                inside.rows = hidden.includes(true) ? hidden : null;
            } else if (keyword !== "ROW") inside.rows = null;
            if (keyword === "IDENTIFIED" || (keyword === "FOR" && /^password$/i.test(name))) identified = true;
            if (inside.crypto && (c === "'" || c === '"')) hide(i, end);
            name = word;
            quoted = c === "'" || c === '"';
            if (c !== "'" || word[0] === "$") inside.last = word;   // a value isn't a name; the path '$.password' is
            columns = null;
            i = end;
        } else if (c === ":" && sql[i + 1] === ":") i = skipWord(sql, i + 2);   // token::text = '…'
        else {
            i++;
            if (name && (c === "=" || c === "<" || c === ">" || c === "!" || c === ":")) {
                while (sql[i] === "=" || sql[i] === ">") i++;
                if (identified || sensitive(name)) i = hideValue(skipBlank(sql, i));
                identified = false;
            }
            if (c === ";") { inside = parentheses(); stack.length = 0; identified = false; }
            name = ""; columns = null;
        }
    }
    return out + sql.slice(copied);
}

/**
 * The query without its values, at most `max` characters: a name for statistics. Strings and numbers become ?, a list
 * of them or of rows one ?, comments go.
 */
export function normalizeSql(sql: string, max = 300): string {
    let out = "";
    for (let i = 0; i < sql.length && i < 100_000 && out.length <= max;) {
        const next = skipBlank(sql, i), c = sql[next];
        if (next > i && out && !out.endsWith(" ")) out += " ";
        if (c === undefined) break;
        i = next;
        if (c === "'" || c === '"' || c === "?" || isDigit(c)) {
            i = c === "?" ? i + 1 : valueEnd(sql, i);
            if (/\?\s*,\s*$/.test(out.slice(-8))) out = out.slice(0, out.lastIndexOf(",")).trimEnd();
            else out += "?";
        } else if (c === "`") {
            const end = skipString(sql, i);
            out += sql.slice(i, Math.min(end, i + max));
            i = end;
        } else if (isWord(c)) {
            const end = skipWord(sql, i);
            if (sql[end] === "'") { out += "?"; i = skipString(sql, end); }   // X'…'
            else { out += sql.slice(i, Math.min(end, i + max)); i = end; }
        } else {
            out += c;
            i++;
            if (c === ")") out = out.replace(/\(\?\)(?:\s?,\s?\(\?\))+$/, "(?)");
        }
    }
    out = out.trim();
    return out.length > max ? out.slice(0, max) : out;
}
