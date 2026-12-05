// The window in which a monitor or hub user may set up 2FA (PCI DSS 8.3.3: the identity is verified before an
// authentication factor is added). The wizards that add a user, or reset their 2FA, write `enroll_until` into the
// user's entry; a first sign-in after it can't enroll an authenticator until an administrator opens it again.

export const ENROLL_MINUTES_DEFAULT = 30;
export const ENROLL_MINUTES_MAX = 24 * 60;

/** `enroll_until` for a window of `minutes` from now. */
export function enrollUntil(minutes = ENROLL_MINUTES_DEFAULT, now = Date.now()): string {
    const m = Math.min(Math.max(Math.round(minutes), 1), ENROLL_MINUTES_MAX);
    return new Date(now + m * 60_000).toISOString();
}

/** Null while the window is open; else why enrollment is refused (for the log). */
export function enrollWindowProblem(until: unknown, now = Date.now()): string | null {
    if (until === undefined || until === null || until === "") return "no 2FA enrollment window is open for this user";
    const t = typeof until === "string" ? Date.parse(until) : NaN;
    if (!Number.isFinite(t)) return `enroll_until is not a date (${JSON.stringify(until).slice(0, 40)})`;
    if (t <= now) return `the 2FA enrollment window closed at ${new Date(t).toISOString()}`;
    return null;
}

/** "open until 14:32" for the wizards' lists. */
export function enrollWindowShown(until: unknown, now = Date.now()): string | null {
    if (enrollWindowProblem(until, now)) return null;
    return `2FA enrollment open until ${new Date(Date.parse(String(until))).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}`;
}
