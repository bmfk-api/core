import { Signal } from "../../signal/Signal";
import { APIServiceOptions, REQ_HTTP_LOG, REQ_MONITOR_USERS, REQ_MONITOR_ALLOWED_IPS } from "../APIService";
import { IpAllowList } from "../helper/IpAllowList";
import { BaseEndpoint } from "../BaseEndpoint";
import { BaseService } from "../BaseService";
import { logError, logInfo, logWarn, REQ_CURRENT_LOG_LEVEL, REQ_LOG, REQ_LOG_UNIQUE_SERVICES, S_LOG_CHANGE_LEVEL } from "../LogService";
import { IRequest, IResponse } from "../structures/Interfaces";
import crypto from "crypto";
import DefaultErrors from "../structures/DefaultErrors";
import fs from "fs";
import path from "path";
import { Http } from "../http/Http";
import { REQ_STAT, REQ_STAT_WEEKS, REQ_STAT_WEEK } from "../MonitorService";
import { DBService } from "../DBService";
import { collectSystemInfo } from "./SystemInfo";
import { ProcessMonitor } from "./ProcessMonitor";
import { listLogSources, tailLog, LOG_SOURCES, TLogSourceId } from "./LogFiles";
import { MonitorAuth, TMonitorCapability, TMonitorRole } from "./MonitorAuth";
import { DeployLog } from "../deployment/DeployLog";
import { REQ_DEPLOYMENT_CONFIG } from "../deployment/ConfigService";
import { ThreatMonitor } from "./ThreatMonitor";
import { BlockedIps } from "../security/BlockedIps";
import { Glance } from "./Glance";
import { Devices, IDevice } from "./Devices";
import { Passkeys } from "./Passkeys";
import { ICON_SVG, SERVICE_WORKER, iconPng, manifest } from "./Pwa";
import { relyingParty } from "../helper/WebAuthn";
import { Alerts } from "../alerts/Alerts";
import { getBlueGreenStateSync } from "../deployment/BlueGreenState";
import { IMonitorUser } from "../APIService";
import { shown } from "../helper/Shown";


export interface IUserAction{
    action:string;
}

export const S_MONITOR_REGISTRATE_ACTION=new Signal<IUserAction>()

// Fired when an authenticated operator requests a restart via the monitor. The app can listen to
// gracefully flush state before the process exits (there is a short grace window before exit).
export interface IRestartRequest{ by:string; name:string|null; pmId:string|null; }
export const S_MONITOR_RESTART_REQUESTED=new Signal<IRestartRequest>()

const logMap:Record<string,number>={
    ALL:10,
    API:19,
    INFO:20,
    DB:25,
    WARN:30,
    ERROR:40,
    CRIT:50,
}

export class Monitor extends BaseEndpoint{

    ignoreHttpLogging=true
    ignoreInDocumentation=true;
    indexHtmlFile:string | null = null;
    apiServiceOptions:APIServiceOptions;
    fileParsed:boolean=false;

    lastTimeCacheChecked:number=0;
    
    constructor(options:APIServiceOptions){
        super("sm");
        this.apiServiceOptions=options
        MonitorAuth.configure({ authFile: options.monitorAuthFile, authDir: options.monitorAuthDir, projectName: options.projectName });
        Glance.start();
        const passkeyModel = { id:"", authenticatorData:"", clientDataJSON:"", signature:"" };
        this.registerEndpoints([
            {ignoreInterceptor:true,endpoint:"html",handler:this.html},
            // Installable app (PWA): public, like the page itself.
            {ignoreInterceptor:true,endpoint:"manifest.webmanifest",handler:this.pwaManifest},
            {ignoreInterceptor:true,endpoint:"sw.js",handler:this.pwaWorker},
            {ignoreInterceptor:true,endpoint:"icon.svg",handler:this.pwaIcon},
            {ignoreInterceptor:true,endpoint:"icon-192.png",handler:this.pwaIcon},
            {ignoreInterceptor:true,endpoint:"icon-512.png",handler:this.pwaIcon},
            {ignoreInterceptor:true,endpoint:"apple-touch-icon.png",handler:this.pwaIcon},
            {ignoreInterceptor:true,endpoint:"summary",handler:this.summary},
            // Display devices (a TV): paired by a code an admin approves.
            {ignoreInterceptor:true,endpoint:"device/pair",handler:this.devicePair},
            {ignoreInterceptor:true,endpoint:"device/poll",handler:this.devicePoll,validationModel:{ pairingId:"", secret:"" }},
            {ignoreInterceptor:true,endpoint:"device/approve",handler:this.deviceApprove,validationModel:{ code:"", name:"" }},
            {ignoreInterceptor:true,endpoint:"devices",handler:this.devices},
            {ignoreInterceptor:true,endpoint:"device/revoke",handler:this.deviceRevoke,validationModel:{ id:"" }},
            // Passkeys (Face ID, Touch ID) in place of the TOTP code.
            {ignoreInterceptor:true,endpoint:"passkey/challenge",handler:this.passkeyChallenge},
            {ignoreInterceptor:true,endpoint:"passkey/options",handler:this.passkeyOptions},
            {ignoreInterceptor:true,endpoint:"passkey/register",handler:this.passkeyRegister,validationModel:{
                credential:{ id:"", attestationObject:"", clientDataJSON:"" }, name:"", $__name_optional:true, totp:""
            }},
            {ignoreInterceptor:true,endpoint:"passkey/list",handler:this.passkeyList},
            {ignoreInterceptor:true,endpoint:"passkey/remove",handler:this.passkeyRemove,validationModel:{ id:"" }},
            {ignoreInterceptor:true,endpoint:"log",handler:this.logs},
            {ignoreInterceptor:true,endpoint:"netlog",handler:this.netlog},
            {ignoreInterceptor:true,endpoint:"outgoingnetlog",handler:this.outgoingNetlog},
            {ignoreInterceptor:true,endpoint:"sysinfo",handler:this.sysinfo},
            {ignoreInterceptor:true,endpoint:"procinfo",handler:this.procinfo},
            {ignoreInterceptor:true,endpoint:"fdreport",handler:this.fdreport},
            {ignoreInterceptor:true,endpoint:"login",handler:this.login,validationModel:{
                login:"",
                password:"",
                totp:"",
                $__totp_optional:true,
                passkey:passkeyModel,
                $__passkey_optional:true
            }},
            {ignoreInterceptor:true,endpoint:"enroll2fa",handler:this.enroll2fa,validationModel:{
                enrollmentToken:"",
                totp:""
            }},
            {ignoreInterceptor:true,endpoint:"logout",handler:this.logout},
            // On a deployer: who deployed, switched, restored what and when.
            {ignoreInterceptor:true,endpoint:"deploys",handler:this.deploys,validationModel:{
                project:"", $__project_optional:true, before:0, $__before_optional:true, limit:0, $__limit_optional:true
            }},
            // From the deployer's hub: a one-time ticket in place of the credentials.
            {ignoreInterceptor:true,ignoreHttpLogging:true,endpoint:"sso",handler:this.sso,validationModel:{ ticket:"" }},
            {ignoreInterceptor:true,endpoint:"restart",handler:this.restart,validationModel:{
                confirm:"",
                password:"",
                totp:"",
                $__totp_optional:true
            }},
            {ignoreInterceptor:true,endpoint:"inventory",handler:this.inventory},
            {ignoreInterceptor:true,endpoint:"httpstats",handler:this.httpstats},
            {ignoreInterceptor:true,endpoint:"metrics",handler:this.metrics,validationModel:{
                range:"",
                $__range_values:["week","day","hour"]
            }},
            {ignoreInterceptor:true,endpoint:"threats",handler:this.threats,validationModel:{
                limit:0,
                $__limit_optional:true
            }},
            {ignoreInterceptor:true,endpoint:"logfiles",handler:this.logfiles},
            {ignoreInterceptor:true,endpoint:"logtail",handler:this.logtail,validationModel:{
                source:"",
                $__source_values:[...LOG_SOURCES],
                lines:0,
                $__lines_optional:true,
                since:0,
                $__since_optional:true,
                filter:"",
                $__filter_optional:true
            }},
            {ignoreInterceptor:true,endpoint:"metricsWeeks",handler:this.metricsWeeks},
            {ignoreInterceptor:true,endpoint:"metricsWeek",handler:this.metricsWeek,validationModel:{
                weekKey:""
            }},
            
            {ignoreInterceptor:true,endpoint:"connections",handler:this.connections},
            {ignoreInterceptor:true,endpoint:"db",handler:this.db,validationModel:{
                range:"",
                $__range_values:["week","day","hour"]
            }},
            {ignoreInterceptor:true,endpoint:"blocked",handler:this.blocked},
            {ignoreInterceptor:true,endpoint:"block",handler:this.block,validationModel:{
                ip:"", reason:"", $__reason_optional:true, hours:0, $__hours_optional:true
            }},
            {ignoreInterceptor:true,endpoint:"unblock",handler:this.unblock,validationModel:{ ip:"" }},
            {ignoreInterceptor:true,endpoint:"controllers",handler:this.controllers},
            {ignoreInterceptor:true,endpoint:"changeLogLevel",handler:this.changeLogLevel,validationModel:{
                level:Object.keys(logMap).join(",")
            }}
        ])
    }

    // Runs before every sm/* handler (the page, sign-in and every session call), so a session
    // token taken elsewhere is useless outside the allowed addresses too.
    override async __precheck(req:IRequest):Promise<IResponse<any>|null>{
        const entries = await REQ_MONITOR_ALLOWED_IPS.request();
        if(!entries || entries.length === 0) return null;
        const { list, error } = IpAllowList.build(entries);
        if(error){
            // Only an inline option can get here (a bad access file is never applied): a typo must
            // close the monitor, not open it.
            logError(`Monitor: monitorAllowedIps is invalid (${error}) — the monitor refuses every request until it is fixed`);
            return { error: { ...DefaultErrors.FORBIDDEN } };
        }
        if(!IpAllowList.allows(list, req.ip)){
            logWarn(`Monitor: request refused from ${req.ip ?? "unknown"} — not in monitorAllowedIps`);
            return { error: { ...DefaultErrors.FORBIDDEN } };
        }
        return null;
    }

    async loadHTMLFile(){
        if(!this.indexHtmlFile)
            this.indexHtmlFile = fs.readFileSync(path.resolve(__dirname,"index.html")).toString("utf-8");
        return this.indexHtmlFile;
    }


    async html(req:IRequest):Promise<IResponse>{
        
        this.indexHtmlFile = await this.loadHTMLFile();

        if(!this.fileParsed){
            this.fileParsed=true;
            let bend = this.apiServiceOptions.baseEndPoint;
            if(!bend.endsWith("/"))
                bend+="/";
            let end = this.endpoint;
            if(!end.endsWith("/"))
                end+="/";
            if(end.startsWith("/"))
                end=end.substring(1);
            const endpoint = bend+end;
            this.indexHtmlFile = this.indexHtmlFile.replace(/{{host}}/g,endpoint);

            let projectName = this.apiServiceOptions.projectName
            if(!projectName)
                projectName = "API Server"
            projectName+=" - Monitoring"
            if(this.apiServiceOptions.appVersion)
                projectName+=" (v.:"+this.apiServiceOptions.appVersion+")"
            this.indexHtmlFile = this.indexHtmlFile.replace(/{{title}}/g,projectName);
        }
    
        // serve index.html file
        return {
            rawResponse:true,
            data:this.indexHtmlFile,
            headers:{
                "Content-Type":"text/html; charset=utf-8",
                "Content-Length":Buffer.byteLength(this.indexHtmlFile).toString(),
                "Referrer-Policy":"no-referrer",
                "X-Frame-Options":"DENY",
                "X-Content-Type-Options":"nosniff",
                "Content-Security-Policy":"default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src 'self' data:; font-src 'self' data:; connect-src 'self'; manifest-src 'self'; worker-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
            }
        }
    }

    async controllers(req:IRequest):Promise<IResponse>{
        await this.requireAccess(req,"dashboard");
        return {}
    }

    async changeLogLevel(req:IRequest):Promise<IResponse>{
        await this.requireAccess(req,"admin");

        const val = Object.hasOwn(logMap, String(req.data.level)) ? logMap[req.data.level] : 0;
        if(!val)
            throw {...DefaultErrors.BAD_REQUEST,details:"bad log level"}

        S_LOG_CHANGE_LEVEL.invoke(val);
        return {data:(await REQ_CURRENT_LOG_LEVEL.request())}
    }

    async logs(req:IRequest):Promise<IResponse>{
        await this.requireAccess(req,"logs");
        const services = await REQ_LOG_UNIQUE_SERVICES.request();
        const log = await REQ_LOG.request({
            lastID:req.data.lastID ?? 0
        });
        return {
            data:{
                services,
                log
            }
        }
    }

    async netlog(req:IRequest):Promise<IResponse>{
        await this.requireAccess(req,"logs");
        const log = await REQ_HTTP_LOG.request(req.data);
        return {data:log}
    }

    async outgoingNetlog(req:IRequest):Promise<IResponse>{
        await this.requireAccess(req,"logs");
        return {data:Http.getOutgoingLogSnapshot()}
    }

    async sysinfo(req:IRequest):Promise<IResponse>{
        await this.requireAccess(req,"dashboard");
        return {data: await collectSystemInfo()}
    }

    async procinfo(req:IRequest):Promise<IResponse>{
        await this.requireAccess(req,"dashboard");
        return {data: await ProcessMonitor.getSnapshot()}
    }

    async fdreport(req:IRequest):Promise<IResponse>{
        await this.requireAccess(req,"dashboard");
        return {data: await ProcessMonitor.getFdReport()}
    }

    // Exchange credentials for a short-lived session token. Unauthenticated by design — this IS
    // the authentication. Brute force is bounded by MonitorAuth's lockout.
    async login(req:IRequest):Promise<IResponse>{
        const users = await REQ_MONITOR_USERS.request();
        if(!users || users.length===0){
            logWarn("Monitor: sign-in refused — no monitor users are configured (access.monitor)");
            throw {...DefaultErrors.UNAUTHORIZED}
        }

        const passkey = req.data.passkey;
        let secondFactor: ((u: IMonitorUser) => string | null) | undefined;
        if(passkey){
            const rp = this.relyingPartyOf(req);
            secondFactor = rp ? (u => Passkeys.verifyLogin(u.login, passkey, rp)) : (() => "passkeys need the monitor on https (or localhost)");
        }
        const { user, error, reason, enrollmentRequired } = await MonitorAuth.authenticate(users, req.data.login, req.data.password, req.data.totp, secondFactor, req.ip, { enrollWindow: true });
        if(!user || error){
            logWarn(`Monitor login failed for ${shown(req.data.login)} from ${req.ip ?? "unknown"}: ${reason ?? error}`);
            throw {...DefaultErrors.UNAUTHORIZED,details:error ?? MonitorAuth.SIGN_IN_FAILED}
        }

        // Password is right but no second factor is set up yet: hand back everything needed to
        // scan a QR. This is NOT a session — nothing in sm/* is reachable until enrollment ends.
        if(enrollmentRequired){
            const issuer = this.apiServiceOptions.projectName || "Monitor";
            const { token, secret, uri } = MonitorAuth.beginEnrollment(user.login, issuer);
            logInfo(`Monitor 2FA enrollment started for "${user.login}"`,"Monitor");
            return {data:{
                enrollmentRequired: true,
                enrollmentToken: token,
                secret,                 // for manual entry when a camera is not available
                otpauthUri: uri,        // render this as a QR code
                expiresInMs: MonitorAuth.ENROLLMENT_TTL_MS,
            }}
        }

        const session = MonitorAuth.createSession(user.login);
        logInfo(`Monitor login: "${user.login}" from ${req.ip ?? "unknown"}${passkey ? " with a passkey" : ""}`,"Monitor");
        return {data:{
            token: session.token,
            login: user.login,
            idleTimeoutMs: MonitorAuth.SESSION_IDLE_MS,
            maxLifetimeMs: MonitorAuth.SESSION_MAX_MS,
            twoFactor: true,
            passkeys: Passkeys.list(user.login).length,
            ...MonitorAuth.describeRole(user.role),
        }}
    }

    // Finish enrollment: the code proves the authenticator holds the secret, so we persist it and
    // start a normal session straight away.
    async enroll2fa(req:IRequest):Promise<IResponse>{
        const { login, error } = MonitorAuth.completeEnrollment(req.data.enrollmentToken, req.data.totp);
        if(!login || error || login.includes(":")){   // "doc:<login>" is a documentation enrollment
            logWarn(`Monitor 2FA enrollment failed: ${error}`);
            throw {...DefaultErrors.UNAUTHORIZED,details:error ?? "Enrollment failed"}
        }
        logWarn(`SECURITY: monitor 2FA set up for "${login}" from ${req.ip ?? "unknown"}`);
        // Same shape as sm/login — including role and capabilities. Without them the client would
        // have to assume the least-privileged role until the next login and would hide sections an
        // admin is entitled to (the server enforces access either way, so this is a UI concern).
        const users = await REQ_MONITOR_USERS.request();
        const user = users?.find(u=>u?.login===login);

        const session = MonitorAuth.createSession(login);
        return {data:{
            token: session.token,
            login,
            idleTimeoutMs: MonitorAuth.SESSION_IDLE_MS,
            maxLifetimeMs: MonitorAuth.SESSION_MAX_MS,
            twoFactor: true,
            ...MonitorAuth.describeRole(user?.role),
        }}
    }

    // The deployer's journal. Users and addresses are in it, hence the logs capability.
    async deploys(req:IRequest):Promise<IResponse>{
        await this.requireAccess(req,"logs");
        const log = DeployLog.current;
        if(!log) return {data:{available:false}}
        const before = Number(req.data.before) > 0 ? Number(req.data.before) : undefined;
        const projects = [...(await REQ_DEPLOYMENT_CONFIG.request()).keys()].sort();
        return {data:{ available:true, projects, ...log.list({ project: req.data.project || undefined, before, limit: Number(req.data.limit) || 100 }) }}
    }

    async logout(req:IRequest):Promise<IResponse>{
        const token = (req.headers['authorization'] ?? "").split(" ").pop() ?? "";
        MonitorAuth.revokeSession(token);
        return {data:{ok:true}}
    }

    // The ticket the deployer issued over the control socket for one of its operators.
    async sso(req:IRequest):Promise<IResponse>{
        const session = MonitorAuth.redeemSsoTicket(req.data.ticket);
        if(!session){
            logWarn(`Monitor: sign-in from the deployer refused for ${req.ip ?? "unknown"} — the ticket is unknown, used or expired`);
            throw {...DefaultErrors.UNAUTHORIZED,details:"This link from the deployer is used or expired — open the monitor from the deployer again"}
        }
        S_MONITOR_REGISTRATE_ACTION.invoke({action:`"${session.login}" signed in from the deployer as ${session.role}`})
        logInfo(`Monitor login: "${session.login}" (${session.role}) from the deployer, ${req.ip ?? "unknown"}`,"Monitor");
        return {data:{
            token: session.token,
            login: session.login,
            idleTimeoutMs: MonitorAuth.SESSION_IDLE_MS,
            maxLifetimeMs: MonitorAuth.SSO_SESSION_MAX_MS,
            twoFactor: true,
            via: "deployer",
            ...MonitorAuth.describeRole(session.role),
        }}
    }

    async restart(req:IRequest):Promise<IResponse>{
        const login = await this.requireAccess(req,"admin");
        if(login.startsWith("deployer:"))
            throw {...DefaultErrors.FORBIDDEN,details:"Restart the process from the deployer (bmfk ps restart) or sign in with a monitor account"}

        // Step-up: a live session is not enough to restart production — credentials are re-entered
        // for this one action, so a walked-away-from browser cannot be used to bounce the service.
        const users = await REQ_MONITOR_USERS.request();
        const stepUp = await MonitorAuth.authenticate(users ?? [], login, req.data.password, req.data.totp, undefined, req.ip);
        if(!stepUp.user || stepUp.enrollmentRequired){
            logWarn(`Monitor restart re-auth failed for "${login}": ${stepUp.reason ?? stepUp.error ?? "no 2FA enrollment"}`);
            if(stepUp.lockedNow) this.endGuessing(req, login);
            throw {...DefaultErrors.UNAUTHORIZED,details:"Re-authentication required: "+(stepUp.error ?? "invalid credentials")}
        }

        const id = ProcessMonitor.getSupervisor();

        // Safety 1 — never exit an unsupervised process: nothing would respawn it, that's an outage.
        if(!id.managed)
            throw {...DefaultErrors.BAD_REQUEST,details:"Nothing would start the process again (not a deployer's systemd unit, not under pm2) — refusing to exit."}

        // Safety 2 — require explicit confirmation matching the real process name, so a stray request
        // (or a mis-click) can't kill production. Client must send { confirm: "<name>" }.
        if(req.data.confirm !== id.name)
            throw {...DefaultErrors.BAD_REQUEST,details:`Confirmation mismatch. To restart send { "confirm": "${id.name}" }.`}

        const what = id.kind === "systemd" ? `systemd unit ${id.unit}` : `pm2 "${id.name}" (id ${id.pmId})`;
        // Let the app clean up gracefully, and record who did it (audit).
        S_MONITOR_RESTART_REQUESTED.invoke({by:login,name:id.name ?? "",pmId:id.pmId ?? ""})
        S_MONITOR_REGISTRATE_ACTION.invoke({action:`restart requested by "${login}" for ${what}`})
        logInfo(`Restart requested via monitor by "${login}" for ${what}`,"Monitor")

        // Safety 3 — respond FIRST, exit AFTER a grace window so the HTTP response reaches the
        // client and listeners get a chance to flush. systemd (Restart=always) or pm2 (autorestart)
        // then starts it again. The exit goes through the graceful stop: requests in progress finish.
        const graceMs = 750;
        setTimeout(()=>{
            logInfo(`Exiting now for a restart by ${id.kind} (requested by "${login}")`,"Monitor")
            process.kill(process.pid, "SIGTERM")
        },graceMs)

        return {data:{restarting:true,name:id.name,pmId:id.pmId,supervisor:id.kind,unit:id.unit,by:login,graceMs}}
    }

    async httpstats(req:IRequest):Promise<IResponse>{
        await this.requireAccess(req,"dashboard");
        return {data: Http.getHttpStats()}
    }

    async inventory(req:IRequest):Promise<IResponse>{
        await this.requireAccess(req,"dashboard");

        const now = Date.now();

        const services = BaseService.allInstances.map(s => ({
            className: s.constructor.name,
            name: s.getName(),
            initialized: s.initializedAt !== null,
            createdAt: s.createdAt,
            initializedAt: s.initializedAt,
            applicationReadyAt: s.applicationReadyAt,
            uptimeSec: s.initializedAt ? Math.round((now - s.initializedAt) / 1000) : null,
        }));

        const endpoints = BaseEndpoint.allInstances.map(e => e.getInventory());

        return {
            data: {
                services,
                endpoints,
                counts: {
                    services: services.length,
                    endpoints: endpoints.length,
                    totalHandlers: endpoints.reduce((sum, e) => sum + e.handlerCount, 0),
                },
                entrypoint: BaseEndpoint.getEntryPoint(),
            }
        };
    }

    async metrics(req:IRequest):Promise<IResponse>{
        await this.requireAccess(req,"dashboard");
        const result = await REQ_STAT.request(req.data);
        return {data:result}
    }

    // Probe/scan detection results. Contains client IPs, hence the logs capability.
    async threats(req:IRequest):Promise<IResponse>{
        await this.requireAccess(req,"logs");
        const limit = Number(req.data.limit) || 50;
        const snap = ThreatMonitor.snapshot(limit);
        // Lets the page show "blocked" next to an offender instead of a block button.
        return {data: { ...snap, offenders: snap.offenders.map(o => ({ ...o, blocked: BlockedIps.isBlocked(o.ip) })) }}
    }

    async blocked(req:IRequest):Promise<IResponse>{
        await this.requireAccess(req,"logs");
        return {data: BlockedIps.snapshot()}
    }

    // Manual ban from the threats page. Refuses to lock out the admin doing it.
    async block(req:IRequest):Promise<IResponse>{
        const login = await this.requireAccess(req,"admin");
        const ip = String(req.data.ip ?? "").trim();
        const built = IpAllowList.build([ip]);
        if(!ip || built.error)
            throw {...DefaultErrors.BAD_REQUEST, details: built.error ?? "ip is required"}
        if(IpAllowList.allows(built.list, "127.0.0.1") || IpAllowList.allows(built.list, "::1"))
            throw {...DefaultErrors.BAD_REQUEST, details:"Loopback can't be blocked"}
        if(req.ip && IpAllowList.allows(built.list, req.ip))
            throw {...DefaultErrors.BAD_REQUEST, details:`This would block your own address (${req.ip})`}
        const hours = Number(req.data.hours) || 0;
        if(hours < 0 || hours > 24 * 365)
            throw {...DefaultErrors.BAD_REQUEST, details:"hours must be between 0 (permanent) and 8760"}
        const entry = {
            ip,
            ...(req.data.reason ? { reason: String(req.data.reason).slice(0, 200) } : {}),
            until: hours ? new Date(Date.now() + hours * 3600_000).toISOString() : null,
            by: login,
            at: new Date().toISOString(),
        };
        try{ BlockedIps.add(entry); }
        catch(e:any){ throw {...DefaultErrors.INTERNAL_SERVER_ERROR, details: e?.message ?? String(e)} }
        logWarn(`Monitor: "${login}" blocked ${ip}${hours ? ` for ${hours} h` : " permanently"}${entry.reason ? ` — ${shown(entry.reason, 200)}` : ""}`);
        return {data: BlockedIps.snapshot()}
    }

    async unblock(req:IRequest):Promise<IResponse>{
        const login = await this.requireAccess(req,"admin");
        const ip = String(req.data.ip ?? "").trim();
        let removed: boolean;
        try{ removed = BlockedIps.remove(ip); }
        catch(e:any){ throw {...DefaultErrors.INTERNAL_SERVER_ERROR, details: e?.message ?? String(e)} }
        if(!removed) throw {...DefaultErrors.NOT_FOUND, details:`${ip} is not in the list`}
        logWarn(`Monitor: "${login}" unblocked ${ip}`);
        return {data: BlockedIps.snapshot()}
    }

    async logfiles(req:IRequest):Promise<IResponse>{
        await this.requireAccess(req,"logs");
        return {data: await listLogSources(this.apiServiceOptions.logFiles)}
    }

    async logtail(req:IRequest):Promise<IResponse>{
        await this.requireAccess(req,"logs");
        const num = (v:any) => (v === undefined || v === null || v === "" ? undefined : Number(v));
        try{
            return {data: await tailLog(req.data.source as TLogSourceId, this.apiServiceOptions.logFiles, {
                lines: num(req.data.lines),
                since: num(req.data.since),
                filter: req.data.filter,
            })}
        }catch(e:any){
            const details = e?.code === "ENOENT" ? "log file not found"
                          : e?.code === "EACCES" ? "permission denied: the node process user can't read this file (nginx logs are usually root:adm 0640 — add the user to the adm group or point access_log to a readable file)"
                          : String(e?.message ?? e);
            throw {...DefaultErrors.BAD_REQUEST, details}
        }
    }

    async metricsWeeks(req:IRequest):Promise<IResponse>{
        await this.requireAccess(req,"dashboard");
        return {data: await REQ_STAT_WEEKS.request()}
    }

    async metricsWeek(req:IRequest):Promise<IResponse>{
        await this.requireAccess(req,"dashboard");
        return {data: await REQ_STAT_WEEK.request({weekKey:req.data.weekKey})}
    }

    async connections(req:IRequest):Promise<IResponse>{
        await this.requireAccess(req,"dashboard");
        return {data:Http.getActiveConnectionsSnapshot()}
    }

    async db(req:IRequest):Promise<IResponse>{
        await this.requireAccess(req,"dashboard");
        return {data:DBService.healthcheck(req.data.range)}
    }

   

   // Authenticate, then check the account's role against what this endpoint needs.
    // Returns the login so handlers can keep using it for audit messages ("device:<name>" for a display).
    async requireAccess(req:IRequest, capability:TMonitorCapability):Promise<string>{
        const who = await this.principal(req);
        if(who.role){
            // Opened from the deployer's hub: the deployer decided the role.
            if(!MonitorAuth.roleAllows(who.role, capability)){
                logWarn(`Monitor access denied: "${who.login}" (role ${who.role}) tried a "${capability}" endpoint`);
                throw {...DefaultErrors.FORBIDDEN,details:`Role "${who.role}" is not allowed to access ${capability} endpoints`}
            }
            return who.login;
        }
        const users = await REQ_MONITOR_USERS.request();
        if(who.device){
            // A display reaches the dashboard only, and only while its approver is still an admin.
            const approver = users?.find(u=>u?.login===who.device!.approvedBy);
            if(!approver || !MonitorAuth.roleAllows(approver.role, "admin")){
                logWarn(`Monitor: display "${who.device.name}" refused — "${who.device.approvedBy}" who approved it is no longer an admin`);
                throw {...DefaultErrors.UNAUTHORIZED,details:"This display is no longer approved"}
            }
            if(capability !== "dashboard")
                throw {...DefaultErrors.FORBIDDEN,details:"A display device reaches the dashboard only"}
            return `device:${who.device.name}`;
        }
        const login = who.login;
        const user = users?.find(u=>u?.login===login);
        // A session can outlive its user (access is reloaded live). Without this an unknown
        // user would fall through to the "no role → admin" default.
        if(!user){
            MonitorAuth.revokeAllFor(login);
            throw {...DefaultErrors.UNAUTHORIZED,details:"User no longer has monitor access"}
        }
        if(!MonitorAuth.roleAllows(user.role, capability)){
            const { role } = MonitorAuth.describeRole(user?.role);
            logWarn(`Monitor access denied: "${login}" (role ${role}) tried a "${capability}" endpoint`);
            throw {...DefaultErrors.FORBIDDEN,details:`Role "${role}" is not allowed to access ${capability} endpoints`}
        }
        return login;
    }

   // Passkeys belong to the app's own monitor accounts: not to a display, not to a session opened
   // from the deployer (the deployer's hub has passkeys of its own).
   async checkAuthentication(req:IRequest):Promise<string>{
        const who = await this.principal(req);
        if(who.device) throw {...DefaultErrors.FORBIDDEN,details:"A display device can't do this"}
        if(who.role) throw {...DefaultErrors.FORBIDDEN,details:"Signed in from the deployer: passkeys are set up in the deployer's hub"}
        return who.login;
    }

   // A signed-in user (a session, maybe one opened from the deployer) or a paired display (its device token).
   private async principal(req:IRequest):Promise<{ login:string, device?:IDevice, role?:TMonitorRole }>{
        const header = req.headers['authorization'];
        if(!header)
            throw {...DefaultErrors.UNAUTHORIZED,details:"No authorization header found"}

        const token = header.split(" ").pop() ?? "";
        if(!token || token.length<32)
            throw {...DefaultErrors.UNAUTHORIZED,details:"Wrong authorization header"}

        // Sessions only. The old static sha256(login:password) bearer is gone: it was a password
        // equivalent that never expired and could not carry a second factor.
        const session = MonitorAuth.touchSession(token);
        // The deployer's operators get in even when the app has no monitor users of its own.
        if(session?.role) return { login: session.login, role: session.role };

        const users = await REQ_MONITOR_USERS.request();
        if(!users || users.length==0)
            throw {...DefaultErrors.UNAUTHORIZED}

        if(session) return { login: session.login };
        const device = Devices.byToken(token);
        if(device) return { login: `device:${device.id}`, device };
        throw {...DefaultErrors.UNAUTHORIZED,details:"Session is invalid or expired"}
    }

    // The page's origin, when it is this server's own (https, or localhost) — the passkeys' relying party.
    private relyingPartyOf(req:IRequest):{ origin:string, rpId:string } | null {
        const rp = relyingParty(req.headers["origin"]);
        const host = String(req.headers["host"] ?? "").replace(/:\d+$/, "").toLowerCase();
        return rp && rp.rpId.toLowerCase() === host ? rp : null;
    }

    // ---- installable app ----

    private static icons = new Map<string, Buffer>();

    async pwaManifest(req:IRequest):Promise<IResponse>{
        return { rawResponse:true, data:manifest(this.apiServiceOptions.projectName), headers:{ "Content-Type":"application/manifest+json", "Cache-Control":"no-cache" } }
    }

    async pwaWorker(req:IRequest):Promise<IResponse>{
        return { rawResponse:true, data:SERVICE_WORKER, headers:{ "Content-Type":"text/javascript; charset=utf-8", "Cache-Control":"no-cache" } }
    }

    async pwaIcon(req:IRequest):Promise<IResponse>{
        const name = String(req.endpoint ?? "").split("/").pop() ?? "";
        if(name === "icon.svg")
            return { rawResponse:true, data:ICON_SVG, headers:{ "Content-Type":"image/svg+xml", "Cache-Control":"max-age=86400" } }
        const size = name === "icon-512.png" ? 512 : name === "apple-touch-icon.png" ? 180 : 192;
        let png = Monitor.icons.get(name);
        if(!png){ png = iconPng(size); Monitor.icons.set(name, png); }
        return { rawResponse:true, data:png, headers:{ "Content-Type":"image/png", "Cache-Control":"max-age=86400" } }
    }

    // ---- at a glance (phone, TV) ----

    async summary(req:IRequest):Promise<IResponse>{
        await this.requireAccess(req,"dashboard");
        const bg = getBlueGreenStateSync();
        return {data:{
            project: this.apiServiceOptions.projectName,
            version: this.apiServiceOptions.appVersion ?? null,
            node: process.version,
            uptimeSec: Math.round(process.uptime()),
            live: bg?.live ?? null,
            slot: bg?.slot ?? null,
            alerts: Alerts.list(),
            now: Glance.now(),
            series: Glance.series(),
            db: DBService.allInstances.map(i => {
                const s = i.adapter?.poolStatus();
                return { id: i.options.id, busy: s?.acquiredPoolConnections ?? 0, limit: i.options.connection.connectionLimit ?? null,
                    lastSuccessAt: s?.lastSuccessAt ?? null, down: !!s && (s.lastConnectionErrorAt ?? 0) > (s.lastSuccessAt ?? 0) };
            }),
        }}
    }

    // ---- display devices ----

    async devicePair(req:IRequest):Promise<IResponse>{
        const r = Devices.startPairing(req.ip ?? "unknown");
        if("error" in r) throw {...DefaultErrors.FORBIDDEN, httpStatus:429, details:r.error}
        logInfo(`Monitor: a display asks to be paired from ${req.ip ?? "unknown"}`,"Monitor");
        return {data:r}
    }

    async devicePoll(req:IRequest):Promise<IResponse>{
        const r = Devices.poll(req.data.pairingId, req.data.secret);
        if(!r) throw {...DefaultErrors.UNAUTHORIZED,details:"The pairing expired, start again"}
        return {data:r}
    }

    async deviceApprove(req:IRequest):Promise<IResponse>{
        const login = await this.requireAccess(req,"admin");
        // A display lives as long as its approver is an admin here — which a deployer operator is not.
        if(login.startsWith("deployer:"))
            throw {...DefaultErrors.FORBIDDEN,details:"Pair displays with a monitor account of this app"}
        const r = Devices.approve(req.data.code, req.data.name, login);
        if(r.error || !r.device) throw {...DefaultErrors.BAD_REQUEST,details:r.error}
        S_MONITOR_REGISTRATE_ACTION.invoke({action:`display "${r.device.name}" paired by "${login}"`})
        logWarn(`Monitor: "${login}" paired display ${shown(r.device.name)} (${r.device.id}), valid until ${new Date(r.device.expiresAt).toISOString()}`);
        return {data:r.device}
    }

    async devices(req:IRequest):Promise<IResponse>{
        await this.requireAccess(req,"admin");
        return {data:Devices.list()}
    }

    async deviceRevoke(req:IRequest):Promise<IResponse>{
        const login = await this.requireAccess(req,"admin");
        if(!Devices.revoke(String(req.data.id))) throw {...DefaultErrors.NOT_FOUND,details:"No such device"}
        logWarn(`Monitor: "${login}" revoked display ${req.data.id}`);
        return {data:Devices.list()}
    }

    // ---- passkeys ----

    async passkeyChallenge(req:IRequest):Promise<IResponse>{
        const rp = this.relyingPartyOf(req);
        if(!rp) throw {...DefaultErrors.BAD_REQUEST,details:"Passkeys need the monitor on https (or localhost)"}
        return {data:{ challenge: Passkeys.challenge("login"), rpId: rp.rpId, timeout: 120000 }}
    }

    async passkeyOptions(req:IRequest):Promise<IResponse>{
        const login = await this.checkAuthentication(req);
        const rp = this.relyingPartyOf(req);
        if(!rp) throw {...DefaultErrors.BAD_REQUEST,details:"Passkeys need the monitor on https (or localhost)"}
        const userId = crypto.createHash("sha256").update(MonitorAuth.project + "\0" + login).digest().toString("base64url");
        return {data:{
            challenge: Passkeys.challenge("register", login),
            rp: { id: rp.rpId, name: (this.apiServiceOptions.projectName || "Server") + " monitor" },
            user: { id: userId, name: login, displayName: login },
            pubKeyCredParams: [{ type:"public-key", alg:-7 }, { type:"public-key", alg:-8 }, { type:"public-key", alg:-257 }],
            authenticatorSelection: { userVerification:"required", residentKey:"preferred" },
            attestation: "none",
            excludeCredentials: Passkeys.list(login).map(p => ({ type:"public-key", id:p.id })),
            timeout: 120000,
        }}
    }

    // The last attempt allowed was wrong, and it came from inside a session: whoever has it isn't the user. The login is
    // locked; without this the session would go on guessing after the lock.
    private endGuessing(req:IRequest, login:string){
        MonitorAuth.revokeSession((req.headers['authorization'] ?? "").split(" ").pop() ?? "");
        logWarn(`SECURITY: monitor session of "${login}" from ${req.ip ?? "unknown"} ended — too many wrong codes or passwords`);
    }

    // Adding a passkey needs a fresh TOTP code too: a session alone (a walked-away-from browser)
    // must not be enough to plant a second factor.
    async passkeyRegister(req:IRequest):Promise<IResponse>{
        const login = await this.checkAuthentication(req);
        const users = await REQ_MONITOR_USERS.request();
        const user = users?.find(u=>u?.login===login);
        const { error, lockedNow } = user ? MonitorAuth.stepUp(user, req.data.totp, req.ip) : { error:"no such user" };
        if(error){
            logWarn(`Monitor: passkey of "${login}" refused from ${req.ip ?? "unknown"} — 2FA code: ${error}`);
            if(lockedNow) this.endGuessing(req, login);
            throw {...DefaultErrors.UNAUTHORIZED,details:"2FA code: " + error}
        }
        const rp = this.relyingPartyOf(req);
        if(!rp) throw {...DefaultErrors.BAD_REQUEST,details:"Passkeys need the monitor on https (or localhost)"}
        try{
            const p = Passkeys.register(login, String(req.data.name ?? ""), req.data.credential, rp);
            logWarn(`Monitor: "${login}" added a passkey ${shown(p.name)}`);
            S_MONITOR_REGISTRATE_ACTION.invoke({action:`passkey "${p.name}" added by "${login}"`})
        }catch(e:any){
            throw {...DefaultErrors.BAD_REQUEST,details:String(e?.message ?? e)}
        }
        return {data:Passkeys.list(login).map(({ publicKey, ...p }) => p)}
    }

    async passkeyList(req:IRequest):Promise<IResponse>{
        const login = await this.checkAuthentication(req);
        return {data:Passkeys.list(login).map(({ publicKey, ...p }) => p)}
    }

    async passkeyRemove(req:IRequest):Promise<IResponse>{
        const login = await this.checkAuthentication(req);
        if(!Passkeys.remove(login, String(req.data.id))) throw {...DefaultErrors.NOT_FOUND,details:"No such passkey"}
        logWarn(`Monitor: "${login}" removed a passkey`);
        return {data:Passkeys.list(login).map(({ publicKey, ...p }) => p)}
    }
    
}
