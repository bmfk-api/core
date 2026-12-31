import crypto from "crypto";
import { MonitorAuth } from "../monitor/MonitorAuth";
import { SIGN_IN_BUSY, checkPassword, credentialStamp } from "../helper/SignIn";
import { IPendingReview, ReviewStore } from "../deployment/ReviewStore";
import { logError } from "../LogService";
import { SignInLimiter } from "../helper/FailureCounter";
import { DeployerTotp } from "./DeployerTotp";

export interface IReviewer { login: string, password: string, email: string }

export interface IReviewSession {
    token: string;
    login: string;
    project: string;
    sha256: string;      // the archive this session may decide on
    linkHash: string;    // the link it came from — a re-issued link ends the session
    stamp: string;       // the password and 2FA secret it was opened with — changed since, it ends
    createdAt: number;
    lastSeenAt: number;
}

// Sign-in for deploy reviewers: the personal link alone is not enough — login, password and a TOTP
// code are required. 2FA is enrolled at the first sign-in (trust on first use, like the monitor).
//
// Enrollments live in <projects_path>/.review/reviewers-2fa.json (0600, see DeployerTotp — shared
// with the operators' hub) and are read on every sign-in, so deleting a reviewer's entry resets
// their 2FA at once.
export class ReviewAuth {
    static SESSION_IDLE_MS = 15 * 60 * 1000;
    static SESSION_MAX_MS = 60 * 60 * 1000;
    static ENROLLMENT_TTL_MS = 10 * 60 * 1000;
    static MAX_FAILED_ATTEMPTS = 10;
    static LOCKOUT_MS = 30 * 60 * 1000;

    private sessions = new Map<string, IReviewSession>();
    private enrollments = new Map<string, { login: string, password?: string, secret: string, link: { project: string, sha256: string, linkHash: string }, createdAt: number }>();
    private failures = new SignInLimiter(ReviewAuth.MAX_FAILED_ATTEMPTS, ReviewAuth.LOCKOUT_MS);
    static readonly SIGN_IN_FAILED = "Invalid login, password or code.";
    private static readonly STORE_BROKEN = "Sign-in is unavailable: the 2FA store needs the operator's attention.";
    private static readonly NO_ACCESS = "You are no longer a reviewer on this deployer.";
    private readonly totp: DeployerTotp;

    constructor(private store: ReviewStore, private reviewers: () => IReviewer[], private issuer = "Deploy review") {
        this.totp = new DeployerTotp(store.dir);
    }

    // ---- 2FA store ----

    private secretFor(login: string): string | null {
        return this.totp.secretFor(login);
    }

    private saveSecret(login: string, secret: string) {
        this.totp.save(login, secret);
    }

    private reviewer(login: string): IReviewer | null {
        return this.reviewers().find(r => r?.login === login) ?? null;
    }

    // ---- sign-in ----

    // The link token decides which deploy and which reviewer; the credentials must be that reviewer's.
    // `error` is shown, the same for a wrong login, password or code; `reason` is for the log.
    async login(linkToken: string, login: string, password: string, totp?: string, ip?: string | null)
        : Promise<{ session?: IReviewSession, enrollment?: { enrollmentToken: string, secret: string, otpauthUri: string, expiresInMs: number }, error?: string, reason?: string }> {
        const link = this.store.findByToken(linkToken);
        if (!link) return { error: "This link is invalid, expired or was replaced by a newer upload." };

        login = String(login ?? "").trim();
        // Counted before the password is hashed: many requests at once get no more attempts than one after another.
        const locked = this.failures.take(login, ip);
        if (locked > 0) return { error: `Account locked, try again in ${Math.ceil(locked / 60000)} min.` };

        // One generic answer for a wrong login, a wrong password or someone else's link.
        const reviewer = link.reviewer === login ? this.reviewer(login) : null;
        const passwordOk = await checkPassword(password, reviewer?.password);
        if (passwordOk === null) {
            this.failures.giveBack(login, ip);
            return { error: SIGN_IN_BUSY + "." };
        }
        if (!reviewer || !passwordOk)
            return { error: ReviewAuth.SIGN_IN_FAILED, reason: "wrong login or password, or not this link's reviewer" };

        const bound = { project: link.pending.project, sha256: link.pending.sha256, linkHash: link.pending.reviewers[login].tokenHash };
        let secret: string | null;
        try { secret = this.secretFor(login); }
        catch (e: any) {
            logError(`Review sign-in of "${login}" refused: ${e?.message ?? e} — restore the file from a backup; no new enrollment is offered meanwhile`);
            this.failures.giveBack(login, ip);
            return { error: ReviewAuth.STORE_BROKEN };
        }
        if (!secret) {
            const now = Date.now();
            for (const [t, e] of this.enrollments) if (now - e.createdAt > ReviewAuth.ENROLLMENT_TTL_MS) this.enrollments.delete(t);
            const { secret: fresh, uri } = MonitorAuth.generateTotpSecret(login, this.issuer);
            const enrollmentToken = crypto.randomBytes(32).toString("hex");
            this.enrollments.set(enrollmentToken, { login, password: reviewer.password, secret: fresh, link: bound, createdAt: now });
            this.failures.giveBack(login, ip);
            return { enrollment: { enrollmentToken, secret: fresh, otpauthUri: uri, expiresInMs: ReviewAuth.ENROLLMENT_TTL_MS } };
        }

        const totpError = this.totp.verify(login, secret, String(totp ?? ""));
        if (totpError) return { error: ReviewAuth.SIGN_IN_FAILED, reason: totpError };
        this.failures.succeeded(login, ip);
        return { session: this.createSession(reviewer, secret, bound) };
    }

    enroll(enrollmentToken: string, totp: string): { session?: IReviewSession, error?: string } {
        const e = this.enrollments.get(String(enrollmentToken ?? ""));
        if (!e || Date.now() - e.createdAt > ReviewAuth.ENROLLMENT_TTL_MS) {
            this.enrollments.delete(String(enrollmentToken ?? ""));
            return { error: "Enrollment expired — sign in again." };
        }
        // Someone may have enrolled meanwhile (another tab): never overwrite an existing secret.
        try {
            if (this.secretFor(e.login)) {
                this.enrollments.delete(enrollmentToken);
                return { error: "2FA is already set up for this reviewer — sign in with your code." };
            }
        } catch (err: any) {
            logError(`Review 2FA enrollment of "${e.login}" refused: ${err?.message ?? err}`);
            return { error: ReviewAuth.STORE_BROKEN };
        }
        // Access taken away, or another password set, since the sign-in that started this.
        const reviewer = this.reviewer(e.login);
        if (!reviewer || reviewer.password !== e.password) {
            this.enrollments.delete(enrollmentToken);
            return { error: reviewer ? "Enrollment expired — sign in again." : ReviewAuth.NO_ACCESS };
        }
        const err = this.totp.verify(e.login, e.secret, String(totp ?? ""));
        if (err) return { error: err };
        try { this.saveSecret(e.login, e.secret); }
        catch (err: any) {
            logError(`Review 2FA enrollment of "${e.login}" is not saved: ${err?.message ?? err}`);
            return { error: ReviewAuth.STORE_BROKEN };
        }
        this.enrollments.delete(enrollmentToken);
        this.failures.succeeded(e.login);
        return { session: this.createSession(reviewer, e.secret, e.link) };
    }

    // ---- sessions ----

    private createSession(reviewer: IReviewer, secret: string, link: { project: string, sha256: string, linkHash: string }): IReviewSession {
        const now = Date.now();
        for (const [t, s] of this.sessions)
            if (now - s.lastSeenAt > ReviewAuth.SESSION_IDLE_MS || now - s.createdAt > ReviewAuth.SESSION_MAX_MS) this.sessions.delete(t);
        const session: IReviewSession = { token: crypto.randomBytes(32).toString("hex"), login: reviewer.login, ...link, stamp: credentialStamp(reviewer.password, secret), createdAt: now, lastSeenAt: now };
        this.sessions.set(session.token, session);
        return session;
    }

    // A session is only good for the exact upload it was opened for: a newer upload, a re-issued
    // link or an expired record ends it. So does another password or 2FA secret, and leaving the reviewers.
    touch(token: string): { session?: IReviewSession, pending?: IPendingReview, error?: string } {
        const s = this.sessions.get(String(token ?? ""));
        const now = Date.now();
        if (!s || now - s.lastSeenAt > ReviewAuth.SESSION_IDLE_MS || now - s.createdAt > ReviewAuth.SESSION_MAX_MS) {
            if (s) this.sessions.delete(s.token);
            return { error: "Session expired — sign in again." };
        }
        const pending = this.store.get(s.project);
        if (!pending || pending.sha256 !== s.sha256 || pending.reviewers[s.login]?.tokenHash !== s.linkHash) {
            this.sessions.delete(s.token);
            return { error: "This upload was replaced or removed — open the newest link from your email." };
        }
        const reviewer = this.reviewer(s.login);
        if (!reviewer) {
            this.sessions.delete(s.token);
            return { error: ReviewAuth.NO_ACCESS };
        }
        let secret: string | null;
        try { secret = this.secretFor(s.login); } catch { return { error: ReviewAuth.STORE_BROKEN }; }
        if (credentialStamp(reviewer.password, secret) !== s.stamp) {
            this.sessions.delete(s.token);
            return { error: "Your password or 2FA was changed — sign in again." };
        }
        s.lastSeenAt = now;
        return { session: s, pending };
    }

    logout(token: string) {
        this.sessions.delete(String(token ?? ""));
    }
}
