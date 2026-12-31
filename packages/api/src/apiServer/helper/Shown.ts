const CONTROL = /[\x00-\x1f\x7f-\x9f\u2028\u2029]/g;

/**
 * A name someone typed, for a log line: in quotes, at most `max` characters, and nothing in it that ends the quotes or
 * the line — a login of `x" from 1.2.3.4` can't look like another client's address.
 */
export function shown(value: unknown, max = 64): string {
    return `"${String(value ?? "").slice(0, max * 4).replace(CONTROL, "").replace(/"/g, "'").slice(0, max)}"`;
}
