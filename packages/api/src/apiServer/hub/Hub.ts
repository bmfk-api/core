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
import { HubAuth, IOperator } from "./HubAuth";
import { Fleet } from "./Fleet";
import { DeployLog } from "../deployment/DeployLog";
import { PasswordHash } from "../helper/PasswordHash";
import { IpAllowList } from "../helper/IpAllowList";
import { Validator } from "../helper/Validator";
import { PROJECT_CONFIG_MODEL } from "../deployment/ConfigService";
import { ED25519_PUBLIC_KEY, ISetupUser, accessLoginProblem, defaultDestination, deployerLoginProblem, deployUrlProblem, monitorUrlProblem, projectConfigPath, projectNameProblem, settingsProblems, userProblems } from "../deployment/ConfigRules";
import { projectBoundsProblems } from "../deployment/DeployBounds";
import { NginxHelper } from "../deployment/NginxHelper";
import { Proposals } from "../deployment/Proposals";
import { MonitorAuth, TMonitorRole } from "../monitor/MonitorAuth";
import { shown } from "../helper/Shown";

// The deployer's hub: setup.json users with hub_access see every project — up or down, alerts, load —
// and open its monitor as admin in one click, without signing in there again.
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
    readonly proposals: Proposals;
    fleet: Fleet;

    constructor(private deployer: DeployerService, private apiServiceOptions: APIServiceOptions, private projectsPath: string) {
        super("hub");
        this.auth = new HubAuth(path.join(projectsPath, ".review"), path.join(projectsPath, ".hub"),
            () => (this.deployer.setup?.users ?? []).filter(u => u?.hub_access) as IOperator[], apiServiceOptions.projectName || "Deployer");
        this.fleet = new Fleet(projectsPath);
        this.proposals = new Proposals(path.join(projectsPath, ".pending"));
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
            e("project/propose", this.projectPropose),
            e("user/propose", this.userPropose),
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
        const { session, operator, error, ended } = this.auth.touch(token);
        if (ended) {
            logWarn(`Hub: session of "${ended}" ended — ${error}`);
            this.endMonitors(ended).catch(e => logWarn(`Hub: the monitor sessions of "${ended}" may go on for up to an hour: ${e?.message ?? e}`));
        }
        if (!session || !operator) throw { ...DefaultErrors.UNAUTHORIZED, details: error ?? "Sign in again." };
        return { session, operator };
    }

    // The monitors opened from this operator's hub session.
    private async endMonitors(login: string) {
        const configs = await REQ_DEPLOYMENT_CONFIG.request();
        await this.fleet.endSessions([...configs.values()], login);
    }

    // The page's origin when it is this deployer's own (https, or localhost): the passkeys' relying party.
    private relyingPartyOf(req: IRequest): { origin: string, rpId: string } | null {
        const rp = relyingParty(req.headers["origin"]);
        const host = String(req.headers["host"] ?? "").replace(/:\d+$/, "").toLowerCase();
        return rp && rp.rpId.toLowerCase() === host ? rp : null;
    }

    // Every project of this deployer: hub access opens each monitor as admin.
    private async mine(_operator: IOperator): Promise<{ cfg: IConfig, role: TMonitorRole }[]> {
        const configs = await REQ_DEPLOYMENT_CONFIG.request();
        return [...configs.values()]
            .map(cfg => ({ cfg, role: "admin" as TMonitorRole }))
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
        const r = await this.auth.login(req.data.login, req.data.password, { totp: req.data.totp, passkey: req.data.passkey, rp: this.relyingPartyOf(req), ip: req.ip });
        if (r.error) {
            logWarn(`Hub sign-in failed for ${shown(req.data.login)} from ${req.ip ?? "unknown"}: ${r.reason ?? r.error}`);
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
        this.deployer.securityNotice("hub", r.session!.login, `2FA set up from ${req.ip ?? "unknown"}`);
        return Hub.signedIn(r.session!.token, r.session!.login);
    }

    async me(req: IRequest): Promise<IResponse> {
        const { session, operator } = this.session(req);
        return { data: { login: session.login, canAdmin: !!operator.can_admin, passkeys: this.auth.passkeys.list(session.login).length, passkeysAvailable: !!this.relyingPartyOf(req) } };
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

    // What the new-project form offers: who may deploy and review (setup.json users), the upload URL, the reload of
    // nginx after a switch. Root's helper script reloads it by itself, so there the command stays empty.
    async projectHints(req: IRequest): Promise<IResponse> {
        this.session(req);
        const users = this.deployer.setup?.users ?? [];
        const { nginx_dirs, switch_commands } = this.deployer.setup ?? {};
        return { data: {
            onSwitch: (!nginx_dirs?.[0] || NginxHelper.writable(nginx_dirs[0])) && switch_commands?.[0] || "",
            reviewers: users.filter(u => u?.can_review).map(u => u.login),
            deployers: users.filter(u => u?.can_deploy).map(u => u.login),
            uploadUrl: this.uploadUrl(req),
            reviewReady: !!this.deployer.setup?.review_url,
            deployRoots: (this.deployer.setup as any)?.deploy_roots ?? [],
        } };
    }

    private uploadUrl(req: IRequest): string {
        const origin = relyingParty(req.headers["origin"])?.origin ?? (typeof req.headers["origin"] === "string" ? req.headers["origin"] : "");
        let base = this.apiServiceOptions.baseEndPoint; if (!base.endsWith("/")) base += "/";
        return origin ? origin + base + "pckg/add" : "";
    }

    // A new project: the config, as text to paste over SSH (draft) or as a proposal approved on the server
    // (propose), and the deploy.json for the developer's machine. Nothing here changes what runs. Config
    // values and the deploy key stay in the browser: only the keys come here.
    private async draft(req: IRequest): Promise<{ data: any }> {
        const a = req.data.project ?? {};
        const s = (v: unknown) => String(v ?? "").trim();
        const list = (v: unknown) => (Array.isArray(v) ? v : String(v ?? "").split(/[\s,]+/)).map(x => String(x).trim()).filter(Boolean);
        const keys = (v: unknown) => list(v);
        const name = s(a.name), kind: "service" | "static" = a.kind === "static" ? "static" : "service", service = kind === "service";
        const runner = !service ? "none" : a.runner === "pm2" ? "pm2" : "systemd";
        const login = s(req.data.login);
        const destination = s(a.destination) || defaultDestination(name, kind, (this.deployer.setup as any)?.deploy_roots);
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
            if (sd.isolate === true) systemd.isolate = true;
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
        const users: any[] = setup.users ?? [];
        const deployers = Array.from(new Set(list(a.deployers)));
        const canDeploy = new Set(users.filter(u => u?.can_deploy).map(u => u.login));
        p("deployers", !deployers.length ? "at least one — nobody else may deploy it"
            : deployers.find(u => !canDeploy.has(u)) ? `"${deployers.find(u => !canDeploy.has(u))}" is not a setup.json user with can_deploy`
            : !deployerLoginProblem(login) && !deployers.includes(login) ? `add "${login}" too — deploy.json signs in as that user` : null);
        const allowedIps = Array.from(new Set(list(a.allowedIps)));
        p("allowedIps", allowedIps.length ? IpAllowList.build(allowedIps).error : null);

        const reviewers = Array.from(new Set(list(a.reviewers)));
        let review: Record<string, unknown> | null = null;
        if (reviewers.length) {
            const canReview = new Set(users.filter(u => u?.can_review).map(u => u.login));
            const hours = Number(a.reviewHours) || 24;
            p("review", reviewers.find(r => !canReview.has(r)) ? `"${reviewers.find(r => !canReview.has(r))}" is not a setup.json user with can_review — uploads would be refused`
                : hours < 1 || hours > 168 ? "links live 1 to 168 hours" : null);
            review = { mode: a.reviewMode === "all" ? "all" : "any", ...(hours !== 24 ? { ttl_hours: hours } : {}) };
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
            runner,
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
            deployers,
            ...(allowedIps.length ? { allowed_ips: allowedIps } : {}),
            ...(review ? { reviewers, review } : {}),
            ...(secrets ? { secrets } : {}),
        };
        const errors = await Validator.validateStructure(PROJECT_CONFIG_MODEL, structuredClone(project));
        if (errors?.length) return { data: { problems: { form: errors.join("; ") } } };
        // Where it may go is the deployer's call (setup.json): checked as a deploy will check it.
        const configs = await REQ_DEPLOYMENT_CONFIG.request();
        for (const b of projectBoundsProblems(project, setup, [...configs.values()], this.deployer.deployerDirs()))
            p(/nginx/.test(b) ? "nginx" : /secrets/.test(b) ? "secrets" : /on_switch/.test(b) ? "bluegreen" : /^destination/.test(b) ? "destination" : "form", b);
        if (Object.keys(problems).length) return { data: { problems } };

        const deploy = { name, host, token, username: login, privateKey: "__PRIVATE_KEY__", ...(service ? {} : { versionBump: false }) };
        const user = users.find((u: any) => u?.login === login);
        return { data: {
            path: projectConfigPath(this.projectsPath, name),
            project, deploy,
            user: user ? { known: true, hasKey: !!user.public_key } : { known: false, hasKey: false },
            notes: [
                ...(review && !setup.review_url ? ["review_url is not set in setup.json — reviewed uploads will be refused until it is"] : []),
                ...(review && !setup.notifier?.URL ? ["the notifier is not set in setup.json — reviewers can't get their links"] : []),
                ...(runner === "systemd" ? ["systemd: the deployer's user needs linger once per server — npx bmfk ps startup checks it"] : []),
            ],
        } };
    }

    async projectDraft(req: IRequest): Promise<IResponse> {
        const { operator } = this.session(req);
        const r = await this.draft(req);
        if (!r.data.problems) logInfo(`Hub: "${operator.login}" made a draft config for a new project "${r.data.project.name}" (nothing written)`);
        return r;
    }

    private admin(req: IRequest) {
        const s = this.session(req);
        if (!s.operator.can_admin) throw { ...DefaultErrors.FORBIDDEN, details: "Proposals need can_admin in setup.json" };
        return s;
    }

    // A new project for approval on the server (bmfk approve): kept in .pending, never read by the deployer.
    async projectPropose(req: IRequest): Promise<IResponse> {
        const { operator } = this.admin(req);
        const r = await this.draft(req);
        if (r.data.problems) return r;
        const added = this.proposals.add({ kind: "project", by: operator.login, ip: req.ip ?? null, project: r.data.project });
        if (added.error) return { data: { problems: { form: added.error } } };
        logInfo(`Hub: "${operator.login}" proposed a new project "${r.data.project.name}" (${added.proposal!.id}) — waits for bmfk approve`);
        DeployLog.current?.add({ project: r.data.project.name, action: "config", result: "waiting", user: operator.login, ip: req.ip ?? null, detail: `new project proposed (${added.proposal!.id})` });
        return { data: { ...r.data, proposal: added.proposal!.id } };
    }

    // A new user, or new rights, key, password or email of one, for approval on the server.
    async userPropose(req: IRequest): Promise<IResponse> {
        const { operator } = this.admin(req);
        const d = req.data ?? {};
        const s = (v: unknown) => String(v ?? "").trim();
        const login = s(d.login), password = String(d.password ?? "");
        const problems: Record<string, string> = {};
        const p = (field: string, problem: string | null | undefined) => { if (problem && !problems[field]) problems[field] = problem; };
        p("login", deployerLoginProblem(login));
        const current = (this.deployer.setup?.users ?? []).find(u => u?.login === login);
        // Only what is given changes: approval merges it into the user as they are then.
        const user: ISetupUser = { login };
        for (const k of ["can_deploy", "can_review", "hub_access"] as const)
            if (typeof d[k] === "boolean") user[k] = d[k]; else if (!current) user[k] = false;
        for (const k of ["can_admin", "can_approve"] as const)
            if (typeof d[k] === "boolean" && (d[k] || current?.[k])) user[k] = d[k];
        const key = s(d.public_key), email = s(d.email);
        if (key) { p("rights", ED25519_PUBLIC_KEY.test(key) ? null : "not an Ed25519 public key"); user.public_key = key; }
        if (email) { p("email", /^[^\s@]+@[^\s@]+$/.test(email) ? null : "not an email address"); user.email = email; }
        if (password) { p("password", MonitorAuth.passwordPolicyError(password)); }
        if (Object.keys(problems).length) return { data: { problems } };
        if (password) user.password = await PasswordHash.hash(password);
        const merged: ISetupUser = { ...(current ?? {}), ...user };
        const left = userProblems([merged]);
        if (left.length) return { data: { problems: { rights: left.join("; ") } } };
        const added = this.proposals.add({ kind: "user", by: operator.login, ip: req.ip ?? null, user });
        if (added.error) return { data: { problems: { form: added.error } } };
        logInfo(`Hub: "${operator.login}" proposed ${current ? "a change of" : "a new"} user "${login}" (${added.proposal!.id}) — waits for bmfk approve`);
        DeployLog.current?.add({ project: "setup.json", action: "config", result: "waiting", user: operator.login, ip: req.ip ?? null, detail: `${current ? "change of" : "new"} user "${login}" proposed (${added.proposal!.id})` });
        return { data: { proposal: added.proposal!.id, entry: user, existing: !!current } };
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
        const needsPassword = kind === "monitor" || kind === "documentation";
        if (!["user", "monitor", "documentation", "token"].includes(kind)) p("kind", "unknown kind");
        if (needsPassword) {
            p("login", login ? accessLoginProblem(login) : "required");
            p("password", MonitorAuth.passwordPolicyError(password));
        }
        let entry: Record<string, unknown> | null = null;
        let hashPassword = needsPassword;
        if (kind === "user") {
            // A person in setup.json: the public key comes from the browser, the password is hashed here.
            const flags = { can_deploy: !!d.can_deploy, can_review: !!d.can_review, hub_access: !!d.hub_access };
            const extra = { ...(d.can_admin === true ? { can_admin: true } : {}), ...(d.can_approve === true ? { can_approve: true } : {}) };
            const publicKey = s(d.public_key), email = s(d.email);
            hashPassword = flags.can_review || flags.hub_access || !!extra.can_approve;
            p("login", deployerLoginProblem(login));
            p("rights", !flags.can_deploy && !flags.can_review && !flags.hub_access && !extra.can_approve ? "choose what they may do" : null);
            p("rights", extra.can_admin && !flags.hub_access ? "can_admin needs hub access" : null);
            if (flags.can_deploy) p("rights", ED25519_PUBLIC_KEY.test(publicKey) ? null : "no public key — this browser makes it");
            if (hashPassword) p("password", MonitorAuth.passwordPolicyError(password));
            if (flags.can_review) p("email", /^[^\s@]+@[^\s@]+$/.test(email) ? null : "the review links go to this address");
            entry = { login, ...(flags.can_deploy ? { public_key: publicKey } : {}), ...(hashPassword ? { password: "" } : {}),
                ...(flags.can_review ? { email } : {}), ...flags, ...extra };
        } else if (kind === "monitor") {
            const role = s(d.role);
            p("role", MonitorAuth.isRole(role) ? null : "admin, it or analytic");
            entry = { login, password: "", role };
        } else if (kind === "documentation") {
            const endpoints = (Array.isArray(d.endpoints) ? d.endpoints : []).map(s).filter(Boolean);
            entry = { login, password: "", ...(endpoints.length ? { endpoints } : {}) };
        }
        if (Object.keys(problems).length) return { data: { problems } };

        logInfo(`Hub: "${operator.login}" made ${kind === "token" ? "a project token" : `credentials for a ${kind === "user" ? "deployer user" : kind + " user"} "${login}"`} (nothing stored)`);
        if (kind === "token") {
            const token = crypto.randomBytes(32).toString("hex");
            return { data: { token, hash: await PasswordHash.hash(token) } };
        }
        if (hashPassword) entry!.password = await PasswordHash.hash(password);
        return { data: { entry } };
    }

    async logout(req: IRequest): Promise<IResponse> {
        this.gate(req);
        const login = this.auth.logout(String(req.headers["authorization"] ?? "").split(" ").pop() ?? "");
        if (login) await this.endMonitors(login);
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
        const { error, lockedNow } = this.auth.stepUp(login, req.data.totp, req.ip);
        if (error) {
            logWarn(`Hub: passkey of "${login}" refused from ${req.ip ?? "unknown"} — 2FA code: ${error}`);
            // Whoever has this session isn't the operator. The login is locked; the session must not go on guessing after it.
            if (lockedNow) {
                this.auth.logout(session.token);
                await this.endMonitors(login);
                logWarn(`SECURITY: hub session of "${login}" from ${req.ip ?? "unknown"} ended — too many wrong codes`);
            }
            throw { ...DefaultErrors.UNAUTHORIZED, details: "2FA code: " + error };
        }
        const rp = this.passkeyRp(req);
        try {
            const p = this.auth.passkeys.register(login, String(req.data.name ?? ""), req.data.credential, rp);
            logWarn(`Hub: "${login}" added a passkey ${shown(p.name)}`);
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
