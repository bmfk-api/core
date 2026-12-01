import crypto from "crypto";
import path from "path";
import { MonitorAuth, TMonitorRole } from "../monitor/MonitorAuth";
import { PasskeyStore } from "../monitor/Passkeys";
import { PasswordHash } from "../helper/PasswordHash";
import { FailureCounter } from "../helper/FailureCounter";
import { DeployerTotp } from "../review/DeployerTotp";
import { logError } from "../LogService";

// An operator of the deployer's hub (setup.json "operators").
export interface IOperator { login: string; password: string; projects: Record<string, string> }

export interface IHubSession { token: string; login: string; createdAt: number; lastSeenAt: number }

export const OPERATOR_LOGIN = /^[A-Za-z0-9._@-]{1,64}$/;

// What is wrong with the operators list — said at start and on every reload of setup.json.
export function operatorProblems(operators: IOperator[] | undefined): string[] {
    const out: string[] = [];
    const seen = new Set<string>();
    for (const o of operators ?? []) {
        if (!OPERATOR_LOGIN.test(o?.login ?? "")) { out.push(`login ${JSON.stringify(o?.login)}: 1-64 of A-Z a-z 0-9 . _ @ -`); continue; }
        if (seen.has(o.login)) out.push(`"${o.login}" is listed twice`);
        seen.add(o.login);
        if (!PasswordHash.isHash(o.password)) out.push(`"${o.login}": the password is stored as plain text — this operator can't sign in; store a hash: npx bmfk hash-password`);
        for (const [project, role] of Object.entries(o.projects ?? {}))
            if (!MonitorAuth.isRole(role)) out.push(`"${o.login}": role ${JSON.stringify(role)} for "${project}" — use admin, it or analytic`);
    }
    return out;
}

/** The monitor role of an operator in a project, or null when the project isn't theirs. */
export function operatorRole(o: IOperator, project: string): TMonitorRole | null {
    const p = o.projects ?? {};
    const role = Object.prototype.hasOwnProperty.call(p, project) ? p[project] : p["*"];
    return MonitorAuth.isRole(role) ? role : null;
}

// Sign-in to the hub: login, password and a second factor — a TOTP code (the same enrollment as a
// reviewer of the same login) or a passkey (Face ID, Touch ID), added from the hub after a TOTP
// sign-in. 2FA is enrolled at the first sign-in (trust on first use, like the monitor and review).
export class HubAuth {
    static SESSION_IDLE_MS = 15 * 60 * 1000;
    static SESSION_MAX_MS = 8 * 60 * 60 * 1000;
    static ENROLLMENT_TTL_MS = 10 * 60 * 1000;
    static MAX_FAILED_ATTEMPTS = 10;
    static LOCKOUT_MS = 30 * 60 * 1000;

    readonly passkeys: PasskeyStore;
    private readonly totp: DeployerTotp;
    private sessions = new Map<string, IHubSession>();
    private enrollments = new Map<string, { login: string, secret: string, createdAt: number }>();
    private failures = new FailureCounter(HubAuth.MAX_FAILED_ATTEMPTS, HubAuth.LOCKOUT_MS);

    // reviewDir: <projects_path>/.review (the shared 2FA store); hubDir: <projects_path>/.hub.
    constructor(reviewDir: string, hubDir: string, private operators: () => IOperator[], private issuer = "Deployer") {
        this.totp = new DeployerTotp(reviewDir);
        this.passkeys = new PasskeyStore(() => path.join(hubDir, "passkeys.json"));
    }

    operator(login: string): IOperator | null {
        return this.operators().find(o => o?.login === login) ?? null;
    }

    private static readonly STORE_BROKEN = "Sign-in is unavailable: the 2FA store needs the operator's attention.";

    async login(login: string, password: string, second: { totp?: string, passkey?: any, rp?: { origin: string, rpId: string } | null })
        : Promise<{ session?: IHubSession, enrollment?: { enrollmentToken: string, secret: string, otpauthUri: string, expiresInMs: number }, error?: string }> {
        login = String(login ?? "").trim();
        const locked = this.failures.lockedFor(login);
        if (locked > 0) return { error: `Account locked, try again in ${Math.ceil(locked / 60000)} min.` };

        const op = this.operator(login);
        const passwordOk = op && PasswordHash.isHash(op.password) && await PasswordHash.verify(String(password ?? ""), op.password);
        if (!passwordOk) {
            this.failures.fail(login);
            return { error: "Invalid login or password." };
        }

        let secret: string | null;
        try { secret = this.totp.secretFor(login); }
        catch (e: any) {
            logError(`Hub sign-in of "${login}" refused: ${e?.message ?? e} — restore the file from a backup; no new enrollment is offered meanwhile`);
            return { error: HubAuth.STORE_BROKEN };
        }
        if (!secret) {
            const now = Date.now();
            for (const [t, e] of this.enrollments) if (now - e.createdAt > HubAuth.ENROLLMENT_TTL_MS) this.enrollments.delete(t);
            const { secret: fresh, uri } = MonitorAuth.generateTotpSecret(login, this.issuer);
            const enrollmentToken = crypto.randomBytes(32).toString("hex");
            this.enrollments.set(enrollmentToken, { login, secret: fresh, createdAt: now });
            return { enrollment: { enrollmentToken, secret: fresh, otpauthUri: uri, expiresInMs: HubAuth.ENROLLMENT_TTL_MS } };
        }

        const err = second.passkey
            ? (second.rp ? this.passkeys.verifyLogin(login, second.passkey, second.rp) : "passkeys need the deployer on https (or localhost)")
            : MonitorAuth.verifyTotp(DeployerTotp.replayKey(login), secret, String(second.totp ?? ""));
        if (err) {
            this.failures.fail(login);
            return { error: err };
        }
        this.failures.clear(login);
        return { session: this.createSession(login) };
    }

    enroll(enrollmentToken: string, totp: string): { session?: IHubSession, error?: string } {
        const e = this.enrollments.get(String(enrollmentToken ?? ""));
        if (!e || Date.now() - e.createdAt > HubAuth.ENROLLMENT_TTL_MS) {
            this.enrollments.delete(String(enrollmentToken ?? ""));
            return { error: "Enrollment expired — sign in again." };
        }
        // Enrolled meanwhile (another tab, or on the review page): never overwrite an existing secret.
        try {
            if (this.totp.secretFor(e.login)) {
                this.enrollments.delete(enrollmentToken);
                return { error: "2FA is already set up for this login — sign in with your code." };
            }
        } catch (err: any) {
            logError(`Hub 2FA enrollment of "${e.login}" refused: ${err?.message ?? err}`);
            return { error: HubAuth.STORE_BROKEN };
        }
        const err = MonitorAuth.verifyTotp(DeployerTotp.replayKey(e.login), e.secret, String(totp ?? ""));
        if (err) return { error: err };
        this.totp.save(e.login, e.secret);
        this.enrollments.delete(enrollmentToken);
        this.failures.clear(e.login);
        return { session: this.createSession(e.login) };
    }

    /** A fresh TOTP code of a signed-in operator (to add a passkey): null when it holds. */
    stepUp(login: string, code: string): string | null {
        let secret: string | null;
        try { secret = this.totp.secretFor(login); } catch { return HubAuth.STORE_BROKEN; }
        if (!secret) return "no 2FA enrollment";
        const err = MonitorAuth.verifyTotp(DeployerTotp.replayKey(login), secret, String(code ?? ""));
        if (err) this.failures.fail(login);
        return err;
    }

    private createSession(login: string): IHubSession {
        const now = Date.now();
        for (const [t, s] of this.sessions)
            if (now - s.lastSeenAt > HubAuth.SESSION_IDLE_MS || now - s.createdAt > HubAuth.SESSION_MAX_MS) this.sessions.delete(t);
        const session: IHubSession = { token: crypto.randomBytes(32).toString("hex"), login, createdAt: now, lastSeenAt: now };
        this.sessions.set(session.token, session);
        return session;
    }

    // The session and its operator — gone from setup.json means signed out.
    touch(token: string): { session?: IHubSession, operator?: IOperator, error?: string } {
        const s = this.sessions.get(String(token ?? ""));
        const now = Date.now();
        if (!s || now - s.lastSeenAt > HubAuth.SESSION_IDLE_MS || now - s.createdAt > HubAuth.SESSION_MAX_MS) {
            if (s) this.sessions.delete(s.token);
            return { error: "Session expired — sign in again." };
        }
        const operator = this.operator(s.login);
        if (!operator) {
            this.sessions.delete(s.token);
            return { error: "You are no longer an operator of this deployer." };
        }
        s.lastSeenAt = now;
        return { session: s, operator };
    }

    /** Ends the session; the operator's login, when there was one. */
    logout(token: string): string | null {
        const s = this.sessions.get(String(token ?? ""));
        this.sessions.delete(String(token ?? ""));
        return s?.login ?? null;
    }
}
