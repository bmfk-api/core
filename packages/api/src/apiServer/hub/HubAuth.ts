import crypto from "crypto";
import path from "path";
import { MonitorAuth, TMonitorRole } from "../monitor/MonitorAuth";
import { PasskeyStore } from "../monitor/Passkeys";
import { SIGN_IN_BUSY, checkPassword, credentialStamp } from "../helper/SignIn";
import { SignInLimiter } from "../helper/FailureCounter";
import { DeployerTotp } from "../review/DeployerTotp";
import { logError } from "../LogService";
import { enrollWindowProblem } from "../helper/EnrollWindow";

// Who may open the hub: a setup.json user with hub_access (and a password).
export interface IOperator { login: string; password?: string; can_admin?: boolean; enroll_until?: string }

// `stamp`: the password and 2FA secret it was opened with (credentialStamp) — changed since, it ends.
export interface IHubSession { token: string; login: string; createdAt: number; lastSeenAt: number; stamp: string }

export const OPERATOR_LOGIN = /^[A-Za-z0-9._@-]{1,64}$/;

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
    private enrollments = new Map<string, { login: string, password?: string, secret: string, createdAt: number }>();
    private failures = new SignInLimiter(HubAuth.MAX_FAILED_ATTEMPTS, HubAuth.LOCKOUT_MS);

    // reviewDir: <projects_path>/.review (the shared 2FA store); hubDir: <projects_path>/.hub.
    constructor(reviewDir: string, hubDir: string, private operators: () => IOperator[], private issuer = "Deployer") {
        this.totp = new DeployerTotp(reviewDir);
        this.passkeys = new PasskeyStore(() => path.join(hubDir, "passkeys.json"));
    }

    operator(login: string): IOperator | null {
        return this.operators().find(o => o?.login === login) ?? null;
    }

    static readonly SIGN_IN_FAILED = "Invalid login, password or code.";
    private static readonly STORE_BROKEN = "Sign-in is unavailable: the 2FA store needs the operator's attention.";
    private static readonly NO_ACCESS = "You no longer have hub access on this deployer.";
    private static lockedText(ms: number) { return `Account locked, try again in ${Math.ceil(ms / 60000)} min.`; }

    // `error` is shown, the same for a wrong login, password or code; `reason` is for the log.
    async login(login: string, password: string, second: { totp?: string, passkey?: any, rp?: { origin: string, rpId: string } | null, ip?: string | null })
        : Promise<{ session?: IHubSession, enrollment?: { enrollmentToken: string, secret: string, otpauthUri: string, expiresInMs: number }, error?: string, reason?: string }> {
        login = String(login ?? "").trim();
        const ip = second.ip;
        // Counted before the password is hashed: many requests at once get no more attempts than one after another.
        const locked = this.failures.take(login, ip);
        if (locked > 0) return { error: HubAuth.lockedText(locked) };
        const failed = (reason: string) => ({ error: HubAuth.SIGN_IN_FAILED, reason });

        const op = this.operator(login);
        const passwordOk = await checkPassword(password, op?.password);
        if (passwordOk === null) {
            this.failures.giveBack(login, ip);
            return { error: SIGN_IN_BUSY + "." };
        }
        if (!op || !passwordOk) return failed(op ? "wrong password" : "not a user with hub_access");

        let secret: string | null;
        try { secret = this.totp.secretFor(login); }
        catch (e: any) {
            logError(`Hub sign-in of "${login}" refused: ${e?.message ?? e} — restore the file from a backup; no new enrollment is offered meanwhile`);
            this.failures.giveBack(login, ip);
            return { error: HubAuth.STORE_BROKEN };
        }
        if (!secret) {
            // PCI DSS 8.3.3: only within the window an administrator opened for this person.
            const closed = enrollWindowProblem(op.enroll_until);
            if (closed) return failed(`${closed} — open it: npx bmfk setup-config → t`);
            const now = Date.now();
            for (const [t, e] of this.enrollments) if (now - e.createdAt > HubAuth.ENROLLMENT_TTL_MS) this.enrollments.delete(t);
            const { secret: fresh, uri } = MonitorAuth.generateTotpSecret(login, this.issuer);
            const enrollmentToken = crypto.randomBytes(32).toString("hex");
            this.enrollments.set(enrollmentToken, { login, password: op.password, secret: fresh, createdAt: now });
            this.failures.giveBack(login, ip);
            return { enrollment: { enrollmentToken, secret: fresh, otpauthUri: uri, expiresInMs: HubAuth.ENROLLMENT_TTL_MS } };
        }

        const err = second.passkey
            ? (second.rp ? this.passkeys.verifyLogin(login, second.passkey, second.rp) : "passkeys need the deployer on https (or localhost)")
            : this.totp.verify(login, secret, String(second.totp ?? ""));
        if (err) return failed(err);
        this.failures.succeeded(login, ip);
        return { session: this.createSession(op, secret) };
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
        // Access taken away, or another password set, since the sign-in that started this.
        const op = this.operator(e.login);
        if (!op || op.password !== e.password) {
            this.enrollments.delete(enrollmentToken);
            return { error: op ? "Enrollment expired — sign in again." : HubAuth.NO_ACCESS };
        }
        const err = this.totp.verify(e.login, e.secret, String(totp ?? ""));
        if (err) return { error: err };
        try { this.totp.save(e.login, e.secret); }
        catch (err: any) {
            logError(`Hub 2FA enrollment of "${e.login}" is not saved: ${err?.message ?? err}`);
            return { error: HubAuth.STORE_BROKEN };
        }
        this.enrollments.delete(enrollmentToken);
        this.failures.succeeded(e.login);
        return { session: this.createSession(op, e.secret) };
    }

    /**
     * A fresh TOTP code of a signed-in operator (to add a passkey), counted together with the failed sign-ins.
     * `lockedNow`: this was the last attempt allowed — end the session too, or it could go on guessing after the lock.
     */
    stepUp(login: string, code: string, ip?: string | null): { error?: string, lockedNow?: boolean } {
        let secret: string | null;
        try { secret = this.totp.secretFor(login); } catch { return { error: HubAuth.STORE_BROKEN }; }
        if (!secret) return { error: "no 2FA enrollment" };
        const locked = this.failures.take(login, ip);
        if (locked > 0) return { error: HubAuth.lockedText(locked) };
        const error = this.totp.verify(login, secret, String(code ?? ""));
        if (error) return { error, lockedNow: this.failures.lockedFor(login, ip) > 0 };
        this.failures.giveBack(login, ip);
        return {};
    }

    private createSession(op: IOperator, secret: string): IHubSession {
        const now = Date.now();
        for (const [t, s] of this.sessions)
            if (now - s.lastSeenAt > HubAuth.SESSION_IDLE_MS || now - s.createdAt > HubAuth.SESSION_MAX_MS) this.sessions.delete(t);
        const session: IHubSession = { token: crypto.randomBytes(32).toString("hex"), login: op.login, createdAt: now, lastSeenAt: now, stamp: credentialStamp(op.password, secret) };
        this.sessions.set(session.token, session);
        return session;
    }

    // The session and its operator — gone from setup.json, or with another password or 2FA secret now, means signed out
    // (`ended`: the login whose session that was).
    touch(token: string): { session?: IHubSession, operator?: IOperator, error?: string, ended?: string } {
        const s = this.sessions.get(String(token ?? ""));
        const now = Date.now();
        if (!s || now - s.lastSeenAt > HubAuth.SESSION_IDLE_MS || now - s.createdAt > HubAuth.SESSION_MAX_MS) {
            if (s) this.sessions.delete(s.token);
            return { error: "Session expired — sign in again." };
        }
        const operator = this.operator(s.login);
        if (!operator) {
            this.sessions.delete(s.token);
            return { error: HubAuth.NO_ACCESS, ended: s.login };
        }
        let secret: string | null;
        try { secret = this.totp.secretFor(s.login); } catch { return { error: HubAuth.STORE_BROKEN }; }
        if (credentialStamp(operator.password, secret) !== s.stamp) {
            this.sessions.delete(s.token);
            return { error: "Your password or 2FA was changed — sign in again.", ended: s.login };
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
