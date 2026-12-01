import fs from "fs";
import path from "path";
import crypto from "crypto";
import { APIServiceOptions } from "../APIService";
import { BaseEndpoint } from "../BaseEndpoint";
import { logInfo, logWarn } from "../LogService";
import { IRequest, IResponse } from "../structures/Interfaces";
import DefaultErrors from "../structures/DefaultErrors";
import { DeployerService } from "../deployment/DeployerService";
import { IConfig, REQ_DEPLOYMENT_CONFIG } from "../deployment/ConfigService";
import { relyingParty } from "../helper/WebAuthn";
import { HubAuth, IOperator, operatorRole } from "./HubAuth";
import { Fleet } from "./Fleet";
import { DeployLog } from "../deployment/DeployLog";
import { PasswordHash } from "../helper/PasswordHash";
import { IpAllowList } from "../helper/IpAllowList";
import { Validator } from "../helper/Validator";
import { PROJECT_CONFIG_MODEL } from "../deployment/ConfigService";
import { accessLoginProblem, deployerLoginProblem, deployUrlProblem, monitorUrlProblem, projectConfigPath, projectNameProblem, settingsProblems } from "../deployment/ConfigRules";
import { MonitorAuth } from "../monitor/MonitorAuth";

// The deployer's hub: the operators (setup.json "operators") see every project of theirs — up or
// down, alerts, load — and open its monitor in one click, without signing in there again.
//   <baseEndPoint>hub/html            the page (one self-contained file)
//   hub/login     {login, password, totp? | passkey?}
//   hub/enroll2fa {enrollmentToken, totp}
//   hub/me        Bearer session      who is signed in, how many passkeys
//   hub/projects  Bearer session      the operator's projects and their state
//   hub/open      Bearer session      {project} → a one-time link into the project's monitor
//   hub/history   Bearer session      the deploy journal of the operator's projects
//   hub/project/draft Bearer session  a new project's config and deploy.json to copy — nothing is written here
//   hub/credentials Bearer session    users, passwords and tokens as entries to paste — nothing is stored
//   hub/passkey/* Face ID / Touch ID in place of the code
//   hub/logout    Bearer session      also ends the monitor sessions opened from here
// Everything sits behind setup.json hub_allowed_ips (or, when that is not set, allowed_ips).
export class Hub extends BaseEndpoint {

    ignoreInDocumentation = true;
    private indexHtmlFile: string | null = null;
    readonly auth: HubAuth;
    fleet: Fleet;

    constructor(private deployer: DeployerService, private apiServiceOptions: APIServiceOptions, private projectsPath: string) {
        super("hub");
        this.auth = new HubAuth(path.join(projectsPath, ".review"), path.join(projectsPath, ".hub"),
            () => ((deployer.setup as any)?.operators ?? []) as IOperator[], apiServiceOptions.projectName || "Deployer");
        this.fleet = new Fleet(projectsPath);
        const passkeyModel = { id: "", authenticatorData: "", clientDataJSON: "", signature: "" };
        // Bodies carry passwords, TOTP codes and passkey assertions: kept out of the request log.
        const e = (endpoint: string, handler: (req: IRequest) => Promise<IResponse>, validationModel?: any) =>
            ({ ignoreInterceptor: true, ignoreHttpLogging: true, endpoint, handler, ...(validationModel ? { validationModel } : {}) });
        this.registerEndpoints([
            e("html", this.html),
            e("login", this.login, { login: "", password: "", totp: "", $__totp_optional: true, passkey: passkeyModel, $__passkey_optional: true }),
            e("enroll2fa", this.enroll2fa, { enrollmentToken: "", totp: "" }),
            e("me", this.me),
            e("projects", this.projects),
            e("open", this.open, { project: "" }),
            e("history", this.history, { project: "", $__project_optional: true, before: 0, $__before_optional: true, limit: 0, $__limit_optional: true }),
            // Checked field by field in the handler (a free-form model would drop the fields).
            e("project/draft", this.projectDraft),
            e("project/hints", this.projectHints),
            // Bodies carry the passwords to hash: like every hub endpoint, kept out of the request log.
            e("credentials", this.credentials),
            e("passkey/challenge", this.passkeyChallenge),
            e("passkey/options", this.passkeyOptions),
            e("passkey/register", this.passkeyRegister, { credential: { id: "", attestationObject: "", clientDataJSON: "" }, name: "", $__name_optional: true, totp: "" }),
            e("passkey/list", this.passkeyList),
            e("passkey/remove", this.passkeyRemove, { id: "" }),
            e("logout", this.logout),
        ] as any);
    }

    private gate(req: IRequest) {
        if (!this.deployer.isHubIpAllowed(req.ip)) {
            logWarn(`Hub: request refused from ${req.ip ?? "unknown"} — not in hub_allowed_ips (or allowed_ips)`);
            throw { ...DefaultErrors.FORBIDDEN };
        }
    }

    private session(req: IRequest) {
        this.gate(req);
        const token = String(req.headers["authorization"] ?? "").split(" ").pop() ?? "";
        const { session, operator, error } = this.auth.touch(token);
        if (!session || !operator) throw { ...DefaultErrors.UNAUTHORIZED, details: error ?? "Sign in again." };
        return { session, operator };
    }

    // The page's origin when it is this deployer's own (https, or localhost): the passkeys' relying party.
    private relyingPartyOf(req: IRequest): { origin: string, rpId: string } | null {
        const rp = relyingParty(req.headers["origin"]);
        const host = String(req.headers["host"] ?? "").replace(/:\d+$/, "").toLowerCase();
        return rp && rp.rpId.toLowerCase() === host ? rp : null;
    }

    private async mine(operator: IOperator): Promise<{ cfg: IConfig, role: NonNullable<ReturnType<typeof operatorRole>> }[]> {
        const configs = await REQ_DEPLOYMENT_CONFIG.request();
        return [...configs.values()]
            .map(cfg => ({ cfg, role: operatorRole(operator, cfg.name) }))
            .filter((p): p is { cfg: IConfig, role: NonNullable<ReturnType<typeof operatorRole>> } => !!p.role)
            .sort((a, b) => a.cfg.name.localeCompare(b.cfg.name));
    }

    async html(req: IRequest): Promise<IResponse> {
        this.gate(req);
        if (!this.indexHtmlFile) {
            let base = this.apiServiceOptions.baseEndPoint;
            if (!base.endsWith("/")) base += "/";
            const title = `${this.apiServiceOptions.projectName || "Deployer"} — hub`;
            const esc = (v: string) => v.replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]!));
            this.indexHtmlFile = fs.readFileSync(path.resolve(__dirname, "index.html"), "utf-8")
                .replace(/{{host}}/g, esc(base + "hub/"))
                .replace(/{{title}}/g, esc(title));
        }
        return {
            rawResponse: true,
            data: this.indexHtmlFile,
            headers: {
                "Content-Type": "text/html; charset=utf-8",
                "Content-Length": Buffer.byteLength(this.indexHtmlFile).toString(),
                "Referrer-Policy": "no-referrer",
                "Cache-Control": "no-store",
                "X-Frame-Options": "DENY",
                "X-Content-Type-Options": "nosniff",
                "Content-Security-Policy": "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
            }
        } as IResponse;
    }

    private static signedIn(token: string, login: string) {
        return { data: { token, login, idleTimeoutMs: HubAuth.SESSION_IDLE_MS } };
    }

    async login(req: IRequest): Promise<IResponse> {
        this.gate(req);
        const r = await this.auth.login(req.data.login, req.data.password, { totp: req.data.totp, passkey: req.data.passkey, rp: this.relyingPartyOf(req) });
        if (r.error) {
            logWarn(`Hub sign-in failed for "${String(req.data.login).slice(0, 64)}" from ${req.ip ?? "unknown"}: ${r.error}`);
            throw { ...DefaultErrors.UNAUTHORIZED, details: r.error };
        }
        if (r.enrollment) return { data: { enrollmentRequired: true, ...r.enrollment } };
        logInfo(`Hub sign-in: "${r.session!.login}" from ${req.ip ?? "unknown"}${req.data.passkey ? " with a passkey" : ""}`);
        return Hub.signedIn(r.session!.token, r.session!.login);
    }

    async enroll2fa(req: IRequest): Promise<IResponse> {
        this.gate(req);
        const r = this.auth.enroll(req.data.enrollmentToken, req.data.totp);
        if (r.error) throw { ...DefaultErrors.UNAUTHORIZED, details: r.error };
        logInfo(`Hub 2FA enrolled for "${r.session!.login}" from ${req.ip ?? "unknown"}`);
        return Hub.signedIn(r.session!.token, r.session!.login);
    }

    async me(req: IRequest): Promise<IResponse> {
        const { session } = this.session(req);
        return { data: { login: session.login, passkeys: this.auth.passkeys.list(session.login).length, passkeysAvailable: !!this.relyingPartyOf(req) } };
    }

    async projects(req: IRequest): Promise<IResponse> {
        const { operator } = this.session(req);
        const mine = await this.mine(operator);
        return { data: { at: Date.now(), projects: await Promise.all(mine.map(p => this.fleet.project(p.cfg, p.role))) } };
    }

    async open(req: IRequest): Promise<IResponse> {
        const { operator } = this.session(req);
        const p = (await this.mine(operator)).find(m => m.cfg.name === String(req.data.project));
        // Someone else's project and a missing one look the same.
        if (!p) throw { ...DefaultErrors.NOT_FOUND, details: "No such project" };
        const r = await this.fleet.open(p.cfg, operator.login, p.role);
        if (!r.url) throw { ...DefaultErrors.BAD_REQUEST, details: r.error };
        logInfo(`Hub: "${operator.login}" opened the monitor of "${p.cfg.name}" as ${p.role} from ${req.ip ?? "unknown"}`);
        return { data: { url: r.url } };
    }

    // The deploy journal of the operator's own projects: deploys, switches, restores, config changes.
    async history(req: IRequest): Promise<IResponse> {
        const { operator } = this.session(req);
        const mine = new Set((await this.mine(operator)).map(m => m.cfg.name));
        const project = String(req.data.project ?? "");
        if (project && !mine.has(project)) throw { ...DefaultErrors.NOT_FOUND, details: "No such project" };
        const log = DeployLog.current;
        if (!log) return { data: { events: [], more: false } };
        const before = Number(req.data.before) > 0 ? Number(req.data.before) : undefined;
        return { data: log.list({ project: project || undefined, projects: mine, before, limit: Number(req.data.limit) || 50 }) };
    }

    // What the new-project form offers: reviewers and deployer users from setup.json, the upload URL.
    async projectHints(req: IRequest): Promise<IResponse> {
        this.session(req);
        const setup: any = this.deployer.setup ?? {};
        return { data: {
            reviewers: (setup.reviewers ?? []).map((r: any) => String(r?.login ?? "")).filter(Boolean),
            users: (setup.users ?? []).map((u: any) => String(u?.login ?? "")).filter(Boolean),
            uploadUrl: this.uploadUrl(req),
            reviewReady: !!setup.review_url,
        } };
    }

    private uploadUrl(req: IRequest): string {
        const origin = relyingParty(req.headers["origin"])?.origin ?? (typeof req.headers["origin"] === "string" ? req.headers["origin"] : "");
        let base = this.apiServiceOptions.baseEndPoint; if (!base.endsWith("/")) base += "/";
        return origin ? origin + base + "pckg/add" : "";
    }

    // A new project, as text to paste: the config (written on the server by whoever has SSH there),
    // the deploy.json for the developer's machine. The deployer writes nothing: a hub session can't
    // change what runs on this server. Config values and the deploy key stay in the browser: only the
    // keys come here, the page fills the values in.
    async projectDraft(req: IRequest): Promise<IResponse> {
        const { operator } = this.session(req);
        const a = req.data.project ?? {};
        const s = (v: unknown) => String(v ?? "").trim();
        const list = (v: unknown) => (Array.isArray(v) ? v : String(v ?? "").split(/[\s,]+/)).map(x => String(x).trim()).filter(Boolean);
        const keys = (v: unknown) => list(v);
        const name = s(a.name), kind: "service" | "static" = a.kind === "static" ? "static" : "service", service = kind === "service";
        const runner = !service ? "none" : a.runner === "pm2" ? "pm2" : "systemd";
        const login = s(req.data.login);
        const destination = s(a.destination) || (name ? `${service ? "/var/node" : "/var/www"}/${name}` : "");
        const host = s(a.host) || this.uploadUrl(req);
        const setup: any = this.deployer.setup ?? {};

        const problems: Record<string, string> = {};
        const p = (field: string, problem: string | null | undefined) => { if (problem && !problems[field]) problems[field] = problem; };
        const url = (v: string) => /^https?:\/\/[^\s]+$/.test(v) ? null : "an http(s) address";
        p("name", name ? projectNameProblem(name) : "required");
        if (name && (await REQ_DEPLOYMENT_CONFIG.request()).has(name)) p("name", `"${name}" already exists on this deployer`);
        p("destination", destination.startsWith("/") && !/^\/(var|etc|home|usr|opt|srv|tmp|root)?\/?$/.test(destination) && !/['\\\n]/.test(destination) ? null : "an absolute folder of its own");
        p("host", deployUrlProblem(host));
        p("login", deployerLoginProblem(login));

        const configKeys = keys(a.configKeys);
        const badKey = (ks: string[]) => ks.find(k => !/^[A-Za-z0-9_]+$/.test(k)) ? "letters, digits and _ only" : new Set(ks).size !== ks.length ? "a key is listed twice" : null;
        p("config", badKey(configKeys));

        const systemd: Record<string, unknown> = {};
        if (runner === "systemd") {
            const sd = a.systemd ?? {};
            const nodeArgs = list(sd.node_args), envKeys = sd.env && typeof sd.env === "object" ? sd.env : {};
            if (nodeArgs.length) systemd.node_args = nodeArgs;
            if (Object.keys(envKeys).length) systemd.env = Object.fromEntries(Object.entries(envKeys).map(([k, v]) => [s(k), String(v ?? "")]));
            if (s(sd.memory_high)) systemd.memory_high = s(sd.memory_high);
            if (s(sd.memory_max)) systemd.memory_max = s(sd.memory_max);
            if (s(sd.stop_timeout) && Number(sd.stop_timeout) !== 15) systemd.stop_timeout = Number(sd.stop_timeout);
            if (sd.sandbox === false) systemd.sandbox = false;
            p("systemd", settingsProblems(systemd)[0]?.replace(/^systemd\./, ""));
        }
        const pm2Attributes = runner === "pm2" ? list(a.pm2Attributes) : [];

        const chmod = s(a.chmod);
        p("chmod", !chmod || /^[0-7]{3}$/.test(chmod) ? null : "three octal digits, e.g. 750");
        const liveness = s(a.liveness), readiness = s(a.readiness);
        if (liveness) p("liveness", url(liveness));
        if (readiness) p("readiness", url(readiness));
        const emails = list(a.emails), phones = list(a.phones);
        p("emails", emails.find(e => !/^[^\s@]+@[^\s@]+$/.test(e)) ? `"${emails.find(e => !/^[^\s@]+@[^\s@]+$/.test(e))}" is not an email` : null);
        p("phones", phones.find(x => !/^\+?[0-9]{6,15}$/.test(x)) ? `"${phones.find(x => !/^\+?[0-9]{6,15}$/.test(x))}": digits with an optional +, e.g. +37120000000` : null);

        let bluegreen: Record<string, unknown> | null = null;
        if (service && a.bluegreen) {
            const bg = a.bluegreen, blue = keys(bg.blueKeys), green = keys(bg.greenKeys), onSwitch = list(bg.onSwitch);
            p("bluegreen", badKey(blue) ?? badKey(green) ?? (onSwitch.length && !onSwitch[0].startsWith("/") ? "the command after a switch must start with an absolute path" : null));
            bluegreen = {
                blue_config: Object.fromEntries(blue.map(k => [k, ""])), green_config: Object.fromEntries(green.map(k => [k, ""])),
                ...(runner === "pm2" && list(bg.bluePm2).length ? { blue_pm2_attributes: list(bg.bluePm2) } : {}),
                ...(runner === "pm2" && list(bg.greenPm2).length ? { green_pm2_attributes: list(bg.greenPm2) } : {}),
                ...(onSwitch.length ? { on_switch: onSwitch } : {}),
            };
        }
        let nginx: Record<string, string> | null = null;
        if (a.nginx) {
            const n = a.nginx, dir = s(n.configDir), domain = s(n.domain), upstream = s(n.upstreamName);
            p("nginx", !dir.startsWith("/") ? "the nginx config folder must be an absolute path"
                : domain && !/^[A-Za-z0-9.-]+$/.test(domain) ? "the domain is not a domain name"
                : upstream && !/^[A-Za-z0-9_]+$/.test(upstream) ? "the upstream name: letters, digits and _" : null);
            nginx = { config_dir: dir, ...(domain ? { domain } : {}), ...(upstream ? { upstream_name: upstream } : {}) };
        }
        const monitorUrl = s(a.monitorUrl);
        if (monitorUrl) p("monitorUrl", monitorUrlProblem(monitorUrl));

        // Who and from where may deploy this project, on top of setup.json.
        const users = Array.from(new Set(list(a.users)));
        const knownUsers = new Set((setup.users ?? []).map((u: any) => u?.login));
        p("users", users.find(u => !knownUsers.has(u)) ? `"${users.find(u => !knownUsers.has(u))}" is not a deployer user in setup.json` : null);
        if (users.length && !users.includes(login)) p("users", `add "${login}" too — deploy.json signs in as that user`);
        const allowedIps = Array.from(new Set(list(a.allowedIps)));
        p("allowedIps", allowedIps.length ? IpAllowList.build(allowedIps).error : null);

        let review: Record<string, unknown> | null = null;
        if (a.review) {
            const reviewers = Array.from(new Set(list(a.review.reviewers)));
            const known = new Set((setup.reviewers ?? []).map((r: any) => r?.login));
            const hours = Number(a.review.ttlHours) || 24;
            p("review", !reviewers.length ? "add at least one reviewer"
                : reviewers.find(r => !known.has(r)) ? `"${reviewers.find(r => !known.has(r))}" is not a reviewer in setup.json — uploads would be refused`
                : hours < 1 || hours > 168 ? "links live 1 to 168 hours" : null);
            review = { reviewers, mode: a.review.mode === "all" ? "all" : "any", ttlHours: hours };
        }
        let secrets: Record<string, string> | null = null;
        if (service && configKeys.length && a.secrets && a.secrets.mode !== "off") {
            const where = s(a.secrets.path);
            if (a.secrets.mode === "dir" || a.secrets.mode === "file") p("secrets", where.startsWith("/") ? null : "an absolute path");
            secrets = a.secrets.mode === "dir" ? { dir: where } : a.secrets.mode === "file" ? { file: where } : {};
        }
        if (Object.keys(problems).length) return { data: { problems } };

        const token = crypto.randomBytes(32).toString("hex");
        const project: Record<string, unknown> = {
            name, destination, description: s(a.description) || name, token: await PasswordHash.hash(token),
            unpack: a.unpack !== false, ignoreDirectoryClean: !!a.ignoreDirectoryClean, backup: a.backup !== false,
            install: service && a.install !== false, migrate: service && !!a.migrate,
            runner, pm2: runner === "pm2",
            ...(Object.keys(systemd).length ? { systemd } : {}),
            ...(service && a.omitDev ? { omitDev: true } : {}),
            ...(pm2Attributes.length ? { pm2_attributes: pm2Attributes } : {}),
            ...(chmod ? { chmod: Number(chmod) } : {}),
            ...(emails.length ? { email: emails } : {}),
            ...(phones.length ? { phone: phones } : {}),
            ...(liveness ? { liveness } : {}),
            ...(readiness ? { readiness } : {}),
            config: Object.fromEntries(configKeys.map(k => [k, ""])),
            ...(bluegreen ? { bluegreen } : {}),
            ...(nginx ? { nginx } : {}),
            ...(monitorUrl ? { monitor_url: monitorUrl } : {}),
            ...(users.length ? { users } : {}),
            ...(allowedIps.length ? { allowed_ips: allowedIps } : {}),
            ...(review ? { review } : {}),
            ...(secrets ? { secrets } : {}),
        };
        const errors = await Validator.validateStructure(PROJECT_CONFIG_MODEL, structuredClone(project));
        if (errors?.length) return { data: { problems: { form: errors.join("; ") } } };

        const deploy = { name, host, token, username: login, privateKey: "__PRIVATE_KEY__", ...(service ? {} : { versionBump: false }) };
        const user = (setup.users ?? []).find((u: any) => u?.login === login);
        logInfo(`Hub: "${operator.login}" made a draft config for a new project "${name}" (nothing written)`);
        return { data: {
            path: projectConfigPath(this.projectsPath, name),
            project, deploy,
            user: user ? { known: true, hasKey: !!user.publicKey } : { known: false, hasKey: false },
            notes: [
                ...(review && !setup.review_url ? ["review_url is not set in setup.json — reviewed uploads will be refused until it is"] : []),
                ...(review && !setup.notifier?.URL ? ["the notifier is not set in setup.json — reviewers can't get their links"] : []),
                ...(runner === "systemd" ? ["systemd: the deployer's user needs linger once per server — npx bmfk ps startup checks it"] : []),
            ],
        } };
    }

    // Credentials for every kind of user and secret, as entries to paste: passwords become hashes here
    // (the format each place checks), nothing is stored or logged. Keys are made in the browser.
    async credentials(req: IRequest): Promise<IResponse> {
        const { operator } = this.session(req);
        const d = req.data ?? {};
        const s = (v: unknown) => String(v ?? "").trim();
        const kind = s(d.kind), login = s(d.login), password = String(d.password ?? "");
        const problems: Record<string, string> = {};
        const p = (field: string, problem: string | null | undefined) => { if (problem && !problems[field]) problems[field] = problem; };
        const needsPassword = ["reviewer", "operator", "monitor", "documentation"].includes(kind);
        if (!["reviewer", "operator", "monitor", "documentation", "token"].includes(kind)) p("kind", "unknown kind");
        if (needsPassword) {
            p("login", kind === "monitor" || kind === "documentation" ? (login ? accessLoginProblem(login) : "required") : deployerLoginProblem(login));
            p("password", MonitorAuth.passwordPolicyError(password));
        }
        let entry: Record<string, unknown> | null = null;
        if (kind === "reviewer") {
            const email = s(d.email);
            p("email", /^[^\s@]+@[^\s@]+$/.test(email) ? null : "the review links go to this address");
            entry = { login, password: "", email };
        } else if (kind === "operator") {
            const projects: Record<string, string> = {};
            for (const [name, role] of (Array.isArray(d.projects) ? d.projects : []) as [string, string][]) {
                const n = s(name), r = s(role);
                if (n !== "*" && projectNameProblem(n)) p("projects", `"${n}" is not a project name (or * for every project)`);
                if (!MonitorAuth.isRole(r)) p("projects", `"${n}": role admin, it or analytic`);
                projects[n] = r;
            }
            if (!Object.keys(projects).length) p("projects", "at least one project (or *) with a role");
            entry = { login, password: "", projects };
        } else if (kind === "monitor") {
            const role = s(d.role);
            p("role", MonitorAuth.isRole(role) ? null : "admin, it or analytic");
            entry = { login, password: "", role };
        } else if (kind === "documentation") {
            const endpoints = (Array.isArray(d.endpoints) ? d.endpoints : []).map(s).filter(Boolean);
            entry = { login, password: "", ...(endpoints.length ? { endpoints } : {}) };
        }
        if (Object.keys(problems).length) return { data: { problems } };

        logInfo(`Hub: "${operator.login}" made ${kind === "token" ? "a project token" : `credentials for a ${kind} "${login}"`} (nothing stored)`);
        if (kind === "token") {
            const token = crypto.randomBytes(32).toString("hex");
            return { data: { token, hash: await PasswordHash.hash(token) } };
        }
        entry!.password = await PasswordHash.hash(password);
        return { data: { entry } };
    }

    async logout(req: IRequest): Promise<IResponse> {
        this.gate(req);
        const login = this.auth.logout(String(req.headers["authorization"] ?? "").split(" ").pop() ?? "");
        const operator = login ? this.auth.operator(login) : null;
        if (operator) await this.fleet.endSessions((await this.mine(operator)).map(m => m.cfg), operator.login);
        return { data: true };
    }

    // ---- passkeys ----

    private passkeyRp(req: IRequest) {
        const rp = this.relyingPartyOf(req);
        if (!rp) throw { ...DefaultErrors.BAD_REQUEST, details: "Passkeys need the deployer on https (or localhost)" };
        return rp;
    }

    async passkeyChallenge(req: IRequest): Promise<IResponse> {
        this.gate(req);
        const rp = this.passkeyRp(req);
        return { data: { challenge: this.auth.passkeys.challenge("login"), rpId: rp.rpId, timeout: 120000 } };
    }

    async passkeyOptions(req: IRequest): Promise<IResponse> {
        const { session } = this.session(req);
        const rp = this.passkeyRp(req);
        const login = session.login;
        const userId = crypto.createHash("sha256").update("hub\0" + login).digest().toString("base64url");
        return { data: {
            challenge: this.auth.passkeys.challenge("register", login),
            rp: { id: rp.rpId, name: (this.apiServiceOptions.projectName || "Deployer") + " hub" },
            user: { id: userId, name: login, displayName: login },
            pubKeyCredParams: [{ type: "public-key", alg: -7 }, { type: "public-key", alg: -8 }, { type: "public-key", alg: -257 }],
            authenticatorSelection: { userVerification: "required", residentKey: "preferred" },
            attestation: "none",
            excludeCredentials: this.auth.passkeys.list(login).map(p => ({ type: "public-key", id: p.id })),
            timeout: 120000,
        } };
    }

    // A session alone (a walked-away-from browser) must not be enough to plant a second factor.
    async passkeyRegister(req: IRequest): Promise<IResponse> {
        const { session } = this.session(req);
        const login = session.login;
        const err = this.auth.stepUp(login, req.data.totp);
        if (err) throw { ...DefaultErrors.UNAUTHORIZED, details: "2FA code: " + err };
        const rp = this.passkeyRp(req);
        try {
            const p = this.auth.passkeys.register(login, String(req.data.name ?? ""), req.data.credential, rp);
            logWarn(`Hub: "${login}" added a passkey "${p.name}"`);
        } catch (e: any) {
            throw { ...DefaultErrors.BAD_REQUEST, details: String(e?.message ?? e) };
        }
        return { data: this.auth.passkeys.list(login).map(({ publicKey, ...p }) => p) };
    }

    async passkeyList(req: IRequest): Promise<IResponse> {
        const { session } = this.session(req);
        return { data: this.auth.passkeys.list(session.login).map(({ publicKey, ...p }) => p) };
    }

    async passkeyRemove(req: IRequest): Promise<IResponse> {
        const { session } = this.session(req);
        if (!this.auth.passkeys.remove(session.login, String(req.data.id))) throw { ...DefaultErrors.NOT_FOUND, details: "No such passkey" };
        logWarn(`Hub: "${session.login}" removed a passkey`);
        return { data: this.auth.passkeys.list(session.login).map(({ publicKey, ...p }) => p) };
    }
}
