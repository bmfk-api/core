import express, { Application, Response } from 'express'
import { BaseService, IBaseService } from './BaseService'
import cors from 'cors'
import { IncomingMessage } from 'http'
import { BaseEndpoint, IBaseEndpoint } from './BaseEndpoint'
import DefaultErrors, { ErrorUtils } from './structures/DefaultErrors'
import { InterceptorSignedAuth } from './interceptors/InterceptorSignedAuth'
import { IRequest, IError, IResponse } from './structures/Interfaces'
import { Signal, Req } from "../signal/Signal";
import { logCrit, logError, logAPI, logWarn, logInfo, LogService } from './LogService'
import { Monitor } from './monitor/Monitor'

import { discardBody, isMultipart, receiveUploads, removeTemp, sweepTemp, uploadsFor } from "./helper/Uploads"

import { Liveness } from './routes/Liveness'
import { Readiness } from './routes/Readiness'
import http from 'http'
import path from 'path'
import fs from 'fs'
import os from 'os'
import { StatService } from './StatService'
import { MonitorService, S_STAT_REGISTRATE_REQUEST, S_STAT_REGISTRATE_SERVICE } from './MonitorService'
import { isError } from './db/MysqlAdapter'
import { DocumentGenerator } from './DocumentService'
import { Documentation } from './documentation/Documentation'
import { MicroserviceHostController } from './external/MicroserviceHostController'
import { DeployerService, IDeployerServiceOptions } from './deployment/DeployerService'
import { AppData, appDataPath } from './helper/AppDataPath'
import { getBlueGreenActiveState, getBlueGreenStateSync, startBlueGreenWatcher, onLiveChange, IBlueGreenState, IBlueGreenStateOptions } from './deployment/BlueGreenState'
import { ILogFilesOptions } from './monitor/LogFiles'
import { ThreatMonitor } from './monitor/ThreatMonitor'
import { AccessStore, IAccess } from './monitor/AccessStore'
import { BlockedIps } from './security/BlockedIps'
import { MonitorAuth } from './monitor/MonitorAuth'
import { clientIp, fromTrustedProxy, DEFAULT_TRUSTED_PROXIES } from './helper/ClientIp'
import { IpAllowList } from './helper/IpAllowList'
import { credentialStamp } from './helper/SignIn'
import type { BlockList } from 'net'
import { Trace, TRACE_HEADER } from './helper/Trace'
import { ControlServer } from './control/ControlServer'
import { Alerts, IAlertOptions } from './alerts/Alerts'
import { addReadinessCheck, ReadinessCheck } from './control/ReadinessChecks'
import { onDrain } from './BaseService'
import { Deployer } from './deployment/Deployer'
import { Review } from './review/Review'
import { Hub } from './hub/Hub'
import { WebSocketServer as WsServer } from 'ws'
import { WebSocketServer, WebSocketAuthorizer } from './WebSocketServer'


let nextLogID=0;

export interface IMonitorUser{
	// Optional base32 TOTP secret (RFC 6238). When set, the second factor is required at login.
	totpSecret?:string,
	// admin — everything; it — dashboard + logs; analytic — dashboard only.
	// Absent: no access at all (a warning is logged) — the role must be spelled out.
	role?:"admin"|"it"|"analytic",
	login:string,
	password:string,
	// Monitor users: until when (ISO time) the first sign-in may set up 2FA — written by `bmfk access-config`.
	enroll_until?:string
}

export interface IDocumentationUser extends IMonitorUser {
	endpoints?:string[]
}

// A person in the deployer's setup.json (see SETUP_MODEL in DeployerService).
export interface IDeployerUser {
	login:string,
	public_key?:string,
	password?:string,
	email?:string,
	can_deploy?:boolean,
	can_review?:boolean,
	hub_access?:boolean
}

export interface APIServiceNetworkLogItem{	
	id:number,
	traceId?:string,
	created:number,
	time:number,
	referer?:string,
	request:{[key:string]:any},
	response:{[key:string]:any}
	error?:string|null
}

/**
 * Authentication for your endpoints: return the caller's identity (it becomes `req.interceptorResult`), or an
 * `IError` to refuse. Pass it as `getDefaultOptions({ interceptor })`.
 * @example
 * class Sessions implements IInterceptor<{ userId: number }> {
 *   async intercept(req) { return (await find(req.headers.authorization)) ?? { ...DefaultErrors.UNAUTHORIZED }; }
 * }
 */
export interface IInterceptor<T>{
	intercept(req:IRequest<any>,internalCallParams:any):Promise<T|IError>
}

export interface APIServiceOptions<TInterceptor=unknown>{
	/** The HTTP port. Default 8080. */
	port:number,
	/** Address to listen on: `"127.0.0.1"` behind a proxy on the same machine; absent: every interface. */
	host?:string,
	/** The prefix of every route, e.g. `"/api/v1/"`. Default `"/api/"`. */
	baseEndPoint:string
	/**
	 * Browser origins allowed to call the API, besides its own (same-origin is always allowed). Default `[]`:
	 * same-origin only. `"*"` lets any site call it, without cookies or credentials.
	 */
	corsHostWhiteList:string[],
	/** The service's name: its data folder (`~/.bmfk/<projectName>`), logs, monitor and documentation title. */
	projectName:string,
	/** The endpoint classes (`BaseEndpoint`) to serve. */
	endpoints:IBaseEndpoint[],
	keepAliveTimeout?: number,
	headersTimeout?: number,
	/**
	 * On SIGTERM/SIGINT: how long requests in progress may take to finish before the connections are cut and the
	 * services stop. Default 10 s — keep it below systemd's stop timeout (15 s) and pm2's `--kill-timeout`.
	 */
	shutdownTimeoutMs?: number,
	/** The largest JSON body. Default `"10mb"`. */
	jsonLimit:string
	/** Production: no error stacks in responses, stricter defaults. Default: true unless `NODE_ENV=development`. */
	isProductionEnvironment:boolean,
	/**
	 * Authentication: runs before every endpoint that doesn't set `ignoreInterceptor`; what it returns is
	 * `req.interceptorResult`, an `IError` refuses the request.
	 */
	interceptor?:IInterceptor<TInterceptor>,
	/** Last look at every response before it is sent. */
	postproducer?:(req:IRequest|undefined|null,res:Response,data:IResponse<any>,requestTime:number,endpoint?:string,log?:APIServiceNetworkLogItem|null)=>Promise<IResponse>
	/** Runs before the interceptor; its result is `req.preproducerResult`. */
	preproducer?:(req:IRequest|undefined|null)=>any

	/**
	 * Who may open the monitor and the API documentation: an object, or a path to a JSON file of the same shape
	 * (watched and re-read on change: users are added or removed without a restart). Default `""`: the data
	 * folder's `access.json` (`~/.bmfk/<project>/access.json`); while it doesn't exist, both are closed.
	 */
	access:IAccess|string,

	/**
	 * A WebSocket server on the HTTP port, at `baseEndPoint + endpoint` (`"/api/v1/" + "ws"` → `wss://host/api/v1/ws`).
	 * Absent: no WebSocket server.
	 */
	websocketServer?:IWebSocketServerOptions

	/** Makes this service a deployer (see `bmfk deployer-init`). */
	deployer?:IDeployerServiceOptions|null,

	/** The app's version, added to every response as `version`. Default: none. */
	appVersion?:string
	/**
	 * Where uploads are kept while a request runs. Default: `<data folder>/uploads` (mode 0700), not the shared
	 * /tmp where other users of the server could read them.
	 */
	fileTempDir:string;
	/** The largest upload, in bytes. Default 10 MB. */
	fileLimit:number
	/**
	 * Where the monitor keeps its metrics history so it survives restarts and deploys: the live week per minute,
	 * older weeks hourly, 10 weeks kept. Default `~/.bmfk/<project>/metrics`, shared by both blue-green slots (only
	 * the live one writes). `false`: in memory only.
	 */
	metricsDir?:string|false
	/**
	 * Blue-green: how often (ms) the app asks the deployer whether this slot is live (`APIService.blueGreenState`,
	 * `S_BLUEGREEN_STATE_CHANGED`). Default 5000; 0 turns it off. Does nothing when not deployed as a slot.
	 */
	blueGreenWatchMs?:number
	/** Log files the monitor may tail. pm2's are found by themselves; nginx paths must be given. Read-only. */
	logFiles?:ILogFilesOptions
	/**
	 * Where monitor 2FA enrollments are kept, default `monitor-2fa.json` in the project's data folder. Must be outside
	 * any deploy slot: a blue-green deploy recreates the slot and would wipe them. `monitorAuthDir`: a folder (the file
	 * is `monitor-2fa.<projectName>.json`); `monitorAuthFile`: an exact path. The secrets are encrypted with the key in
	 * `2fa.key` beside the file, or in the file named by the environment variable BMFK_2FA_KEY_FILE.
	 */
	monitorAuthDir?:string
	/** See `monitorAuthDir`. */
	monitorAuthFile?:string
	/** Probe and scan detection (monitor → threats). Watches only, never blocks a request. Default on. */
	threatMonitoring?:boolean
	/**
	 * Peers whose X-Real-IP / X-Forwarded-For are believed. Default: loopback (nginx on the same host). Anyone
	 * else's proxy headers are ignored, so a client can't fake its address. List only your real proxies.
	 */
	trustedProxies?:string[]
	/**
	 * Addresses refused by the whole service (HTTP and WebSocket) with 403: a JSON file edited by hand or from the
	 * monitor, re-read on change. Default file: `blocked-ips.json` in the project's data folder. `false`: no blocking.
	 */
	blockedIps?:false|{ file?:string, message?:string }
	/**
	 * Health alerts (CPU, memory, a traffic drop, the database, threats): `S_ALERT` in the app, and through the
	 * deployer to Telegram or email. Default on; `false` turns them off.
	 */
	alerts?:false|IAlertOptions
}



type InferInterceptor<T> = T extends IInterceptor<infer U> ? U : unknown;


// Фабрика дефолтов, параметризованная по T
function defaultOptions<T>(): APIServiceOptions<T> {
  return {
    port: 8080,
    baseEndPoint: "/api/",
    corsHostWhiteList: [],
    endpoints: [],
    jsonLimit: "10mb",
	projectName:"Application project",
    isProductionEnvironment: process.env.NODE_ENV !== "development",
    interceptor: undefined,
    postproducer: undefined,
    preproducer: undefined,
    access: "",
    appVersion: undefined,
    metricsDir: undefined,
    fileTempDir: "",
    fileLimit: 10_000_000, //10 mb
	keepAliveTimeout: 25 * 1000, // 25 seconds
	headersTimeout: 26 * 1000, // 26 seconds
  };
}


/**
 * The service's options: safe defaults with yours on top. Pass the result to `new APIService(...)`.
 * @example
 * new APIService(getDefaultOptions({ port: 8080, baseEndPoint: "/api/v1/", projectName: "shop", endpoints: [new Users()] }))
 */
export const getDefaultOptions=<I extends IInterceptor<any> | undefined>(
  overrides?: Omit<Partial<APIServiceOptions<InferInterceptor<NonNullable<I>>>>, "interceptor"> & {
    interceptor?: I;
  }
): APIServiceOptions<InferInterceptor<NonNullable<I>>> =>{
  const base = defaultOptions<InferInterceptor<NonNullable<I>>>();
  return { ...base, ...overrides };
}


export const REQ_HTTP_LOG:Req<void,APIServiceNetworkLogItem[]> = new Req(undefined,"REQ_HTTP_LOG");
export const REQ_HTTP_REQUESTS_COUNT:Req<void,number> = new Req(undefined,"REQ_HTTP_REQUESTS_COUNT");
export const REQ_HTTP_SERVER:Req<void,{express:Application,http:http.Server}> = new Req(undefined,"REQ_HTTP_SERVER");
/** The WebSocket server on the HTTP port (`websocketServer` of the options). */
export interface IWebSocketServerOptions{
	/** The path below `baseEndPoint`. Default `"ws"`. */
	endpoint?: string
	/** Largest single message in bytes; a bigger one closes the connection (1009). Default 256 KB. */
	maxPayload?: number
	/** Messages a connection may send per second; going over closes it (1008). Default 20. */
	maxMessagesPerSecond?: number
	/**
	 * Open connections in total (counting those still authorizing); extra handshakes get 503. Default 1000.
	 */
	maxConnections?: number
	/** Open connections from one client address; extra handshakes get 429. Default 50. */
	maxConnectionsPerIp?: number
	/**
	 * The client's FIRST message is its authorization: onAuthorize(connection, message) decides
	 * (false/null → closed with 4401; an object is kept as connection.auth). It must be sent and
	 * answered within authTimeoutMs, otherwise the socket is closed with 4408.
	 * Required, unless public: true says on purpose that every connection is accepted at once.
	 */
	onAuthorize?: WebSocketAuthorizer
	/** true: every connection is accepted at once, without `onAuthorize` — on purpose only. */
	public?: boolean
	/** How long the first message (the authorization) may take, ms. Default 10000. */
	authTimeoutMs?: number
}

/** The WebSocket server, or null when `websocketServer` is not set. */
export const REQ_WS_SERVER:Req<void,WebSocketServer|null> = new Req(undefined,"REQ_WS_SERVER");
export const REQ_INTERNAL_CALL:Req<IRequest,IError|any> = new Req(undefined,"REQ_INTERNAL_CALL");
export const REQ_MONITOR_USERS:Req<void,IMonitorUser[]> = new Req(undefined,"REQ_MONITOR_USERS");
export const REQ_DOC_USERS:Req<void,IDocumentationUser[]> = new Req(undefined,"REQ_DOC_USERS");
export const REQ_MONITOR_ALLOWED_IPS:Req<void,string[]> = new Req(undefined,"REQ_MONITOR_ALLOWED_IPS");

export const S_APP_STARTED = new Signal<void>("S_APP_STARTED");


const activeServices:String[]=[]

// Read the library's own version from its package.json at module load. Works at runtime because
// `dist/apiServer/APIService.js` → `../../package.json` resolves to the lib root (both in this repo
// and in node_modules of a consumer). Falls back to "unknown" if the file can't be read (e.g. when
// the lib is bundled into a monoblob and the relative path no longer points at a real file).
const PACKAGE_VERSION: string = (() => {
	try {
		return JSON.parse(fs.readFileSync(path.resolve(__dirname, "../../package.json"), "utf-8")).version ?? "unknown";
	} catch {
		return "unknown";
	}
})();

/**
 * Starts the services in order (each `init()` finishes before the next starts), then calls `applicationReady()` on
 * all. Put `LogService` first, `APIService` and your own services (database, schedulers) after it.
 * @example Initializer([new LogService(getDefaultLogOptions()), new DBService(...), new APIService(getDefaultOptions({ ... }))]);
 */
export async function Initializer(services:IBaseService[]){
	// add stat service
	services.push(new StatService());
	
    for (let i of services) { 
		await i.init();
		activeServices.push(i.getName());
		S_STAT_REGISTRATE_SERVICE.invoke(i.getName())
	}

	S_APP_STARTED.invoke();
    for (let i of services) { i.applicationReady() }
}


export class APIService<TInterceptorResult=any,TInternalCallParams=any> extends BaseService {

	// SIGINT/SIGTERM (pm2 restart, deploy): what the threat monitor saw since its last save.
	async finishService() {
		await super.finishService();
		ThreatMonitor.save();
	}

	/**
	 * Blue-green: is the slot this process runs in the live one?
	 * Reads the .bluegreen.json the deployer put next to the app and asks the deployer (loopback).
	 * Cached (10s default), never throws — `isActive` is null and `error` set when it can't tell;
	 * `bluegreen:false` when the app wasn't deployed as a blue-green slot.
	 *   const s = await APIService.getBlueGreenActiveState();
	 *   if (s.isActive === false) { … this is the standby slot … }
	 */
	static getBlueGreenActiveState(opts?: IBlueGreenStateOptions): Promise<IBlueGreenState> {
		return getBlueGreenActiveState(opts);
	}

	/**
	 * Last known blue-green state, synchronous and I/O-free — use this in request hot paths.
	 * Kept fresh by the background watcher (options.blueGreenWatchMs). If the latest check failed,
	 * the previous answer is held and `stale` is true (a deployer blip never flips you to standby).
	 * null until the first check completes.
	 */
	static get blueGreenState(): IBlueGreenState | null {
		return getBlueGreenStateSync();
	}

	/**
	 * Should this process act as the live instance right now? true for any non-blue-green project,
	 * isActive for a blue-green slot, null while still unknown. Sync, no I/O.
	 */
	static get isLive(): boolean | null {
		return getBlueGreenStateSync()?.live ?? null;
	}

	/**
	 * Start/stop singleton work (crons, mailers, queue consumers) on the live instance only — same
	 * code before and after the project goes blue-green. Called immediately if already known, then
	 * on every flip; never with an unknown value. Returns an unsubscribe function.
	 *   APIService.onLiveChange(live => live ? startCrons() : stopCrons());
	 */
	static onLiveChange(cb: (live: boolean, state: IBlueGreenState) => void): () => void {
		return onLiveChange(cb);
	}

	/**
	 * What must work for the app to serve requests. GET /readiness answers 503 while a check fails
	 * (and while the app is stopping); the reasons go to the log and to `bmfk ps show`.
	 *   APIService.addReadinessCheck("db", async () => { await db.query("SELECT 1"); return true; });
	 * A check returns true, or false / a reason / throws. Returns a function that removes it.
	 */
	static addReadinessCheck(name: string, check: ReadinessCheck): () => void {
		return addReadinessCheck(name, check);
	}

	/** true from SIGTERM/SIGINT on: no new requests are taken. */
	static draining = false;
	private inFlight = 0;

	private version = PACKAGE_VERSION
	private options:APIServiceOptions;
	private monitor:MonitorService|null=null;
	private deployer:DeployerService|null=null;
	private started:Date = new Date();
	private requestsCount=0;
	private anyOrigin=false;

	netLog:APIServiceNetworkLogItem[]=[];

	/**
	 * The answer to an exception from a handler. An IError thrown on purpose goes out as it is. Anything
	 * else is a bug or a database failure: in production the client gets only the code and a generic
	 * message (the cause is in the log under the same trace id); in development the cause too.
	 */
	private failure(e: unknown): IResponse {
		if (ErrorUtils.isError(e)) return { error: ErrorUtils.plain(e) };
		const dev = !this.options.isProductionEnvironment;
		if (isError(e)) return { error: { ...DefaultErrors.DB_ERROR, ...(dev ? { details: e.message } : {}) } };
		return { error: { ...DefaultErrors.INTERNAL_SERVER_ERROR, ...(dev ? { details: String(e) } : {}) }, httpStatus: 500 };
	}

	/** Where access lives when `access` is "": ~/.bmfk/<project>/access.json. */
	static defaultAccessFile(): string {
		const dir = AppData.dir("");
		return dir ? path.join(dir, "access.json") : appDataPath("access", ".json");
	}

	/** What the request journal keeps of a response: all but its HTTP headers. */
	static withoutHeaders(data: IResponse): IResponse {
		const { headers: _h, ...rest } = data;
		return rest;
	}

	/** The response body: what a handler returned without its instructions to the server (headers, raw, file, redirect, logging). */
	static envelope(data: IResponse): IResponse {
		const { headers: _h, rawResponse: _r, file: _f, redirect: _d, blockResponse: _b, ignoreHttpLogging: _i, ...body } = data;
		return body;
	}

	static withoutStack(data: IResponse): IResponse {
		if (!data.error || data.error.stack === undefined) return data;
		const { stack, ...error } = data.error;
		return { ...data, error };
	}

	private uploadDir(): string {
		if (this.options.fileTempDir) return this.options.fileTempDir;
		const dir = AppData.dir("uploads");
		if (dir) return dir;
		// No data folder: a private folder of this user under the system temp.
		const fallback = path.join(os.tmpdir(), `bmfk-uploads-${process.getuid?.() ?? "u"}`);
		fs.mkdirSync(fallback, { recursive: true, mode: 0o700 });
		if (process.getuid && fs.statSync(fallback).uid !== process.getuid())
			throw new Error(`Uploads: ${fallback} belongs to another user — set fileTempDir`);
		fs.chmodSync(fallback, 0o700);
		logWarn(`Uploads: no data folder — using ${fallback}`);
		return fallback;
	}

	/** The allowedIps of an endpoint and of each of its methods, built once; an invalid entry or an empty list stops the start. */
	static endpointAllowLists(ep: string, j: { allowedIps?: string[], handler?: unknown }): { endpointIps: BlockList | null, methodIps: Map<string, BlockList | null> } {
		const build = (entries: unknown, where: string) => {
			if (entries === undefined) return null;
			if (!Array.isArray(entries)) throw new Error(`${where}: allowedIps must be a list of IPs and subnets`);
			const r = IpAllowList.build(entries);
			if (r.error) throw new Error(`${where}: allowedIps — ${r.error}`);
			if (!r.list) throw new Error(`${where}: allowedIps is empty — list the addresses, or remove it to allow any`);
			return r.list;
		};
		const methodIps = new Map<string, BlockList | null>();
		if (j.handler && typeof j.handler === "object")
			for (const [method, h] of Object.entries(j.handler as Record<string, any>))
				if (h && typeof h === "object") methodIps.set(method.toUpperCase(), build(h.allowedIps, `${ep} ${method}`));
		return { endpointIps: build(j.allowedIps, ep), methodIps };
	}

	/**
	 * How a browser Origin is treated: "same" — the API's own page (Origin host equals Host),
	 * "listed" — in corsHostWhiteList, "any" — allowed only by "*", "denied" otherwise.
	 */
	static originVerdict(origin: string, host: string | undefined, listed: Set<string>, any: boolean): "same" | "listed" | "any" | "denied" {
		let o: URL;
		try { o = new URL(origin); } catch { return "denied"; }
		if (host && o.host.toLowerCase() === host.toLowerCase()) return "same";
		if (listed.has(o.origin)) return "listed";
		return any ? "any" : "denied";
	}

	constructor(options:APIServiceOptions) {
		super('HTTP Service')
		this.options=options
		if(!this.options.corsHostWhiteList)
			this.options.corsHostWhiteList=[];
		if(this.options.corsHostWhiteList.find(x=>x==="*"))
			this.anyOrigin=true;

		// normalize cors
		const list: string[] = [];
		for (let h of this.options.corsHostWhiteList) {
			if (h === "*") continue;
			h = h.replace(/\/$/, "");

			if (!/^https?:\/\//i.test(h)) {
				// если без протокола, добавим и http и https
				list.push(`http://${h}`, `https://${h}`);
			} else {
				list.push(h);
			}
		}
		// As browsers send it: scheme://host[:port], default port dropped.
		this.options.corsHostWhiteList = Array.from(new Set(list.map(h => { try { return new URL(h).origin; } catch { return h; } })));


		if(this.options.blockedIps !== false)
			BlockedIps.configure(this.options.blockedIps?.file);

		const accessDefault = this.options.access === "";
		const accessSource = accessDefault ? APIService.defaultAccessFile() : this.options.access;
		const access = new AccessStore(accessSource, (prev, next)=>{
			// Sessions outlive a reload: whoever was removed or got a new password (or 2FA secret here) loses them now.
			const stamp = (u:IMonitorUser)=>credentialStamp(u.password, u.totpSecret ?? null);
			const now = new Map((next.monitor ?? []).map(u=>[u.login, stamp(u)]));
			for(const u of prev.monitor ?? []){
				if(now.get(u.login) === stamp(u)) continue;
				MonitorAuth.revokeAllFor(u.login);
				logWarn(`Monitor: sessions of "${u.login}" revoked (${now.has(u.login) ? "password or 2FA changed" : "removed from access"})`);
			}
			const plain = MonitorAuth.plaintextLogins(next.monitor ?? []);
			if(plain.length)
				logError(`Monitor: password stored as plain text for ${plain.map(l=>'"'+l+'"').join(", ")} — these logins are refused; store a hash instead: npx bmfk hash-password`);
			// Documentation users the same way; their sessions live under "doc:<login>".
			const nowDoc = new Map((next.documentation ?? []).map(u=>[u.login, stamp(u)]));
			for(const u of prev.documentation ?? []){
				if(nowDoc.get(u.login) === stamp(u)) continue;
				MonitorAuth.revokeAllFor("doc:" + u.login);
				logWarn(`Documentation: sessions of "${u.login}" revoked (${nowDoc.has(u.login) ? "password or 2FA changed" : "removed from access"})`);
			}
			const plainDoc = MonitorAuth.plaintextLogins(next.documentation ?? []);
			if(plainDoc.length)
				logError(`Documentation: password stored as plain text for ${plainDoc.map(l=>'"'+l+'"').join(", ")} — these logins are refused; store a hash instead: npx bmfk hash-password`);
		}, accessDefault);
		REQ_MONITOR_USERS.listener = async ()=>access.monitor;
		REQ_DOC_USERS.listener = async ()=>access.documentation;
		REQ_MONITOR_ALLOWED_IPS.listener = async ()=>access.monitorAllowedIps;

		// attach endpoint for monitor
		this.options.endpoints.push(new Monitor(this.options));

		// attach endpoint for documentation
		this.options.endpoints.push(new Documentation(this.options));

		// attach endpoints for microservices
		this.options.endpoints.push(new MicroserviceHostController());


		// Switch to deployer
		if(this.options.deployer && this.options.deployer.projects_path && this.options.deployer.setup_path){
			// Pass our own port/base path so the deployer can build the loopback statusUrl it writes
			// into each blue-green slot's .bluegreen.json.
			this.deployer = new DeployerService({
				...this.options.deployer,
				selfPort: this.options.port,
				selfBaseEndPoint: this.options.baseEndPoint,
			});
			this.deployer.init();
			this.options.endpoints=[
				new Deployer(),
				new Review(this.deployer, this.options),
				new Hub(this.deployer, this.options, this.options.deployer.projects_path),
				new Documentation(this.options),
				new Monitor(this.options),
			]
		}

		
		// create monitor service
		this.monitor=new MonitorService(this.options.metricsDir);
		this.monitor.init();

		// create document generator
		new DocumentGenerator(this.options.endpoints as BaseEndpoint[]);


		// create liveness, readiness
		this.options.endpoints.push(new Liveness(this.started),new Readiness(this.started))
		REQ_HTTP_REQUESTS_COUNT.listener = async () => this.requestsCount;
	}


	override async init(): Promise<void> {

		super.init();

		REQ_HTTP_LOG.listener=async _=>this.netLog;
		
		// internal call
		REQ_INTERNAL_CALL.listener = async (req)=>{
			for(let i of this.options.endpoints){
				if(!i || !i.endpoints)
					continue;
				for(let j of i.endpoints){
					let ep = BaseEndpoint.getEntryPoint()+j.endpoint;
					ep = ep.replaceAll("//","/")
					if(ep === req.endpoint){
						req.internalCall=true;
						const response = await i.__execute(req)
						if(response.error)
							return response.error;
						return response.data;
					}
				}
			}
			return {error:DefaultErrors.UNKNOWN_REQUEST,data:null,httpStatus:404}
		}

		// initialize express
		const app = express()
		app.disable("x-powered-by")

		// Seen by every response (404s, body-parse errors and normal replies alike) through the
		// final status code. Observation only: the request itself is never affected.
		const trustedProxies = new Set(this.options.trustedProxies ?? DEFAULT_TRUSTED_PROXIES);

		// Requests in progress, for a graceful stop. While stopping, a request on a kept-alive connection
		// gets 503 and the connection is closed: nginx retries it on the other slot or upstream.
		app.use((req,res,next)=>{
			if(APIService.draining){
				res.setHeader("Connection","close");
				res.status(503).json({ error:{ code:503, message:"The service is restarting", httpStatus:503 }, data:null, httpStatus:503 });
				return;
			}
			this.inFlight++;
			let counted=true;
			res.on("close",()=>{ if(counted){ counted=false; this.inFlight--; } });
			next();
		});

		// Before anything can answer: every response, a 403 for a blocked address included, carries the
		// request's trace id, and everything the request causes runs with it (see helper/Trace).
		app.use((req,res,next)=>{
			const incoming = req.get(TRACE_HEADER);
			const traceId = Trace.isValid(incoming) && fromTrustedProxy(req, trustedProxies) ? incoming : Trace.newId();
			res.setHeader("X-Request-Id", traceId);
			Trace.run(traceId, next);
		});

		// First in the chain: a blocked client costs no body parsing, CORS or interceptor work.
		if(this.options.blockedIps !== false){
			const message = this.options.blockedIps?.message || "Access from your address is blocked";
			app.use((req,res,next)=>{
				const ip = clientIp(req, trustedProxies);
				if(!BlockedIps.isBlocked(ip)) return next();
				BlockedIps.noteHit(ip);
				res.status(403).json({ error:{ code:403, message, httpStatus:403 }, data:null, httpStatus:403, version:this.options.appVersion });
			});
		}

		if(this.options.threatMonitoring !== false){
			// <data folder>/<project>/threats.json; beside the code when it can't be created.
			const dataDir = AppData.dir("");
			ThreatMonitor.configure(dataDir ? path.join(dataDir, "threats.json") : appDataPath("threats", ".json"));
			app.use((req,res,next)=>{
				res.on("finish",()=>{
					try{
						ThreatMonitor.observe({
							ip: clientIp(req, trustedProxies),
							method: req.method,
							url: req.originalUrl ?? req.url,
							status: res.statusCode,
							ua: req.get("user-agent") ?? null,
							body: (req as any).body,
							contentLength: Number(req.get("content-length")) || 0,
						});
					}catch{ /* monitoring must never break serving */ }
				});
				next();
			});
		}
		const server = http.createServer(app);
		if(this.options.keepAliveTimeout !== undefined)
			server.keepAliveTimeout = this.options.keepAliveTimeout;
		if(this.options.headersTimeout !== undefined)
			server.headersTimeout = this.options.headersTimeout;

		REQ_HTTP_SERVER.listener = async _=>{return {express:app,http:server}};

		const wss = this.options.websocketServer ? this.attachWebSocketServer(server, trustedProxies) : null;
		REQ_WS_SERVER.listener = async _=>wss;

		if(this.options.isProductionEnvironment)
			app.set("env",'production');

		app.use(express.json({ limit: this.options.jsonLimit ??'10mb' })) // for parsing application/json
		app.use(express.urlencoded({ limit: this.options.jsonLimit ?? '10mb', extended: true })) // for parsing application/x-www-form-urlencoded

		// Multipart bodies are read per endpoint, only where `uploads` allows them (helper/Uploads).


		app.use((err:any,req:any,resp:any,next:any)=>{
			
			if(!err){
				next();
				return
			}
			
			//request start time
			const tme = +new Date();
			

			let responseError=DefaultErrors.UNKNOWN_REQUEST;
			if (typeof err === "object" && err.status === 400 && 'body' in err && err.type === 'entity.parse.failed') {
				responseError = DefaultErrors.JSON_MALFORMED
			}else if(err?.type === 'entity.too.large')
				responseError = {...DefaultErrors.FILE_TOO_LARGE, message:"Request body is too large"}

			this.sendResponse(req.get("Referer")??"",resp,{
				error:responseError,
				data:null,
				httpStatus:responseError.httpStatus ?? 400
			},tme,"",{
				endpoint: "",
				headers: req.headers as unknown as any,
				method: req.method,
				data: req.body,
				params: req.params as {[key:string]:string},
				interceptorResult: null,
				raw: req,
				response: undefined,
				files: undefined
			})
			return;

		})

		
		// Origins: the API's own (Origin host = Host header) always; listed ones with credentials;
		// with "*" any other one, but without credentials — a foreign page must not ride the
		// user's cookies. Behind nginx the Host must be passed: proxy_set_header Host $host;
		const corsSet = new Set(this.options.corsHostWhiteList);
		app.use(cors((req, callback) => {
			const origin = req.headers.origin;
			if (!origin) return callback(null, { origin: false });       // not a cross-origin browser call
			const verdict = APIService.originVerdict(origin, req.headers.host, corsSet, this.anyOrigin);
			if (verdict === "any") return callback(null, { origin: "*", credentials: false });
			return callback(null, { origin: verdict !== "denied", credentials: true });
		}));

		// The cors package only sets headers; this refuses the request itself.
		app.use((req, res, next) => {
			const origin = req.headers.origin;
			if (!origin) return next();
			if (APIService.originVerdict(origin, req.headers.host, corsSet, this.anyOrigin) !== "denied") return next();
			let shown = String(origin).slice(0, 200);
			try { shown = new URL(String(origin)).origin; } catch { }
			res.status(403).send({
				error: { ...DefaultErrors.FORBIDDEN, details: `Origin not allowed: ${shown}` },
				data: null,
				httpStatus: 403,
				version: this.options.appVersion
			});
		});

		// registrate endpoints
		BaseEndpoint.setEntryPoint(this.options.baseEndPoint)
		
		const open:string[] = [];	// what nobody guards
		let takesFiles = false;
		for(let i of this.options.endpoints){
			await i.init();
			if(!i.endpoints)
				continue;
			for(let j of i.endpoints){
				let ep = BaseEndpoint.getEntryPoint()+j.endpoint;
				ep = ep.replaceAll("//","/")
				const { endpointIps, methodIps } = APIService.endpointAllowLists(ep, j);
				const methods = j.handler && typeof j.handler === "object" ? Object.entries(j.handler as Record<string,any>) : [];
				if(j.uploads || methods.some(([,h])=>h?.uploads))
					takesFiles = true;
				if(!this.options.interceptor && !j.ignoreInterceptor){
					const unguarded = methods.filter(([,h])=>!h?.ignoreInterceptor).map(([m])=>m);
					if(!methods.length || unguarded.length)
						open.push(unguarded.length < methods.length ? `${ep} (${unguarded.join(", ")})` : ep);
				}

				// incoming request
				app.all(ep,async (req,res)=>{
					
					this.requestsCount++;
					const tme = +new Date();
					
					const execute = async ()=>{

						const body = {...(req.body ?? {})};
						if(req.query && typeof req.query === "object"){
							const keys = Object.keys(req.query);
							for(let k of keys)
								body[k]=req.query[k];
						}

						let httpRequest:IRequest = {
							raw:req as IncomingMessage,
							response:res,
							method:req.method,
							data:body,
							params:req.params as {[key:string]:string},
							headers:req.headers as any,
							endpoint:ep,
							files:null,
							referer:req.get("Referer"),
							ip:clientIp(req, trustedProxies),
							traceId:Trace.current() ?? undefined,
						}

						// Resolve ignoreHttpLogging once per request so all sendResponse paths
						// (including error branches) honor it. Order: endpoint → per-method handler → controller.
						let ignoreHttpLogging = j.ignoreHttpLogging ?? false;
						if(!ignoreHttpLogging && typeof j.handler === "object"){
							const handler = j.handler[httpRequest.method.toUpperCase()];
							if(typeof handler === "object")
								ignoreHttpLogging = handler.ignoreHttpLogging ?? false;
						}
						if(!ignoreHttpLogging)
							ignoreHttpLogging = i.ignoreHttpLogging ?? false;

						const respond = (data: IResponse<any>) => {
							if(!data || typeof data !== "object" || (data instanceof Error && !ErrorUtils.isError(data))){
								logCrit(`${ep}: the handler returned ${data ? `${data} instead of a response` : `${data}: a response is missing`}`);
								data = this.failure(data ?? new Error("the handler returned nothing"));
							}else if(ErrorUtils.isError(data))
								data = { error: ErrorUtils.plain(data) };
							// A copy: a handler may return the same object to every request.
							data = { ...data, ignoreHttpLogging: ignoreHttpLogging || data.ignoreHttpLogging || false };
							return this.sendResponse(req.get("Referer")??"",res,data,tme,ep,httpRequest);
						};

						if(!IpAllowList.allows(endpointIps, httpRequest.ip) || !IpAllowList.allows(methodIps.get(httpRequest.method.toUpperCase()) ?? null, httpRequest.ip)){
							logWarn(`${ep}: request refused from ${httpRequest.ip ?? "an unknown address"} — not in allowedIps`);
							respond({ error: { ...DefaultErrors.FORBIDDEN } } as any);
							return;
						}

						// Files only where the endpoint takes them: refused before a byte is read or written.
						const uploads = isMultipart(req.headers) ? uploadsFor(j, httpRequest.method) : null;
						// Refused before the files were read (interceptor, validation): still read the body, so the answer arrives.
						if(uploads) res.on("finish", () => discardBody(req, this.options.fileLimit));
						if(isMultipart(req.headers) && !uploads){
							discardBody(req, this.options.fileLimit);
							respond({ error: { ...DefaultErrors.UNSUPPORTED_MEDIA_TYPE, details: "this endpoint takes no files" } } as any);
							return;
						}

						if(this.options.preproducer && ep!=="--sys-monitor"){
							try{
							const preproducerResult = await this.options.preproducer(httpRequest);
							if(preproducerResult)
								httpRequest.preproducerResult = preproducerResult;
							}catch(e){

								logError(e)
								respond(this.failure(e));
								return;
							}
						}

						let result
						try{

							let ignoreInterceptor = false;
							let allowInterceptorError = false;
							if(j.ignoreInterceptor)
								ignoreInterceptor=true;
							if(j.allowInterceptorError)
								allowInterceptorError=true;

							if(typeof j.handler === "object" ){
								// try to get handler relaying on http method
								const handler = j.handler[httpRequest.method.toUpperCase()];
								if(typeof handler === "object"){
									if(handler.ignoreInterceptor)
										ignoreInterceptor=true;
									if(handler.allowInterceptorError)
										allowInterceptorError=true;
								} 
							}

							// Execute interceptor if exists
							if(!ignoreInterceptor){
								let interceptorResult;
								if(this.options.interceptor){

									//const httpRequestBound = bindRequestToOptions(this.options, httpRequest);

									interceptorResult=await this.options.interceptor.intercept(httpRequest,j.internalCallParams);

									if(ErrorUtils.isError(interceptorResult) && !allowInterceptorError){
										respond(interceptorResult);
										return;
									}

									//httpRequestBound.interceptorResult = interceptorResult
									httpRequest.interceptorResult = interceptorResult
								}
							}

							// After the interceptor: a caller it refuses never gets a file onto the disk.
							if(uploads){
								const refused = uploads.before ? await uploads.before(httpRequest) : null;
								if(refused){
									respond({ error: refused });
									return;
								}
								const received = await receiveUploads(req, uploads, this.options.fileLimit, this.uploadDir());
								if(res.closed || res.destroyed) removeTemp(received.temp);	// the client is gone already
								else res.on("close", () => removeTemp(received.temp));
								if(received.error){
									respond({ error: received.error });
									return;
								}
								// Where a signature check reads the fields and files sent (raw.body / raw.files).
								(req as any).body = received.fields;
								(req as any).files = received.files;
								httpRequest.files = received.files;
								httpRequest.data = { ...received.fields, ...httpRequest.data };
								// A signature prechecked before the body (InterceptorSignedAuth) is checked against it now.
								const signed = await InterceptorSignedAuth.settle(httpRequest);
								if(signed && !signed.kid){
									logWarn(`${ep}: request refused from ${httpRequest.ip ?? "an unknown address"} — ${signed.error ?? "invalid signature"}`);
									respond({ error: { ...DefaultErrors.UNAUTHORIZED, details: "Invalid signature" } } as any);
									return;
								}
							}

							const precheck=await i.__precheck(httpRequest)
							if(precheck && precheck.error){
								respond(precheck);
								return;
							}

							httpRequest.precheck=precheck;
														
							// If interceptor has no errors, execute main handler
							result = await i.__execute(httpRequest)
							 
						}catch(e){
							// An IError below 500 is a decision (bad input, refused): the request journal has
							// it. A 5xx IError is a failure; anything else is a bug — logged with its stack.
							if(ErrorUtils.isError(e)){
								if(!e.httpStatus || e.httpStatus >= 500)
									logError(`${ep} failed`, e)
							}else
								logCrit(`${ep} threw`, e)

							respond(this.failure(e));
							return;
						}

						respond(result);
					}

					return execute() // changed to return, was: execute(), without return

				});// handle incoming request

			}
		}

	

		if(open.length){
			const text = `No interceptor: anyone may call ${open.slice(0, 20).join(", ")}${open.length > 20 ? ` and ${open.length - 20} more` : ""}. Set \`interceptor\` in the options, or \`ignoreInterceptor: true\` on the endpoints that are meant to be public`;
			logWarn(text);
			// A new service often has no log output yet, and the entry above would stay in memory.
			if(!LogService.printing) console.warn(text);
		}
		if(takesFiles)
			sweepTemp(this.uploadDir());

		// final handler
		app.use((req, res, next) => {
			const tme = +new Date()
			this.sendResponse(req.get("Referer")??"",res,{
				error:DefaultErrors.UNKNOWN_REQUEST,
				data:null,
				httpStatus:404,
				endpoint:MonitorService.UNKNOWN_PATH	// for the statistics; the answer and the journal have the path
			},tme,req.path,{
				endpoint: req.path,
				headers: req.headers as unknown as any,
				method: req.method,
				data: req.body,
				params: req.params as {[key:string]:string},
				interceptorResult: null,
				raw: req,
				response: undefined,
				files: undefined
			});
		})

		// What nothing above has caught (a broken %-escape in the path, a bug): JSON like every answer, not Express's
		// page with the stack.
		app.use((err:any, req:express.Request, res:Response, next:unknown) => {
			const refused = Number.isInteger(err?.status) && err.status >= 400 && err.status < 500;
			if(refused) logWarn(`${req.method} ${req.path}: ${err.message}`);
			else logCrit(`${req.method} ${req.path} failed`, err);
			if(res.headersSent){
				res.destroy();
				return;
			}
			this.sendResponse("", res, {
				...(refused ? { error:{ ...DefaultErrors.BAD_REQUEST, httpStatus:err.status } } : this.failure(err)),
				data:null,
				endpoint:MonitorService.UNKNOWN_PATH,
			}, Date.now(), req.path);
		});

		// Graceful stop: no new connections, idle ones closed, requests in progress get up to
		// shutdownTimeoutMs; then whatever is left is cut and the services finalize.
		onDrain(async ()=>{
			APIService.draining = true;
			const limit = this.options.shutdownTimeoutMs ?? 10_000;
			const started = Date.now();
			control.stop();
			Alerts.stop();
			server.close();
			server.closeIdleConnections();
			for(const c of wss?.connections ?? []) { try { c.close(1001, "Server restarting"); } catch {} }
			while(this.inFlight > 0 && Date.now() - started < limit)
				await new Promise(r=>setTimeout(r,50));
			if(this.inFlight > 0) logWarn(`Stopping: ${this.inFlight} request(s) still running after ${limit} ms — cut`);
			else logInfo(`Stopping: requests drained in ${Date.now() - started} ms`);
			server.closeAllConnections();
		});

		// A bad `alerts` option stops the start here, not later in a timer.
		Alerts.start(this.options.alerts);

		// The deployer's control channel (control/Control.ts), when it started this process.
		const control = new ControlServer({
			version: this.version,
			inFlight: () => this.inFlight,
			connections: () => new Promise(res => server.getConnections((e, n) => res(e ? null : n))),
			monitorPath: (this.options.baseEndPoint.endsWith("/") ? this.options.baseEndPoint : this.options.baseEndPoint + "/") + "sm/html",
		});

		const started = () => {
			logAPI('${APIService.js}','API Service started at: '+(this.options.host ? this.options.host+":" : "")+this.options.port+", with base endpoint:"+this.options.baseEndPoint+", ver.: "+this.version)
			if(!this.options.host)
				logWarn("API Service listens on every network interface: set `host` (e.g. \"127.0.0.1\" behind nginx) or close the port in the firewall");
			// Blue-green standing: background refresh for APIService.blueGreenState / the change signal.
			startBlueGreenWatcher(this.options.blueGreenWatchMs ?? 5000);
			control.start();
		};
		if(this.options.host) server.listen(this.options.port, this.options.host, started);
		else server.listen(this.options.port, started);
	}


	
	
	addNetlog(data:IResponse,req:IRequest,created:number,time:number){

		// если time не передан явно — вычисляем длительность от created до сейчас.
		// created при этом НЕ затираем — это момент старта запроса, нужен для корреляции.
		if(time === 0)
			time = +new Date() - created;


		const logItem:APIServiceNetworkLogItem={
			id: nextLogID++,
			traceId: req?.traceId,
			created: created,
			time: time,
			request:{
				endpoint:req?.endpoint,
				// sanitizeDeep returns COPIES — redacting these in place would corrupt the live
				// request object the app is still serving (headers especially).
				headers:LogService.sanitizeDeep(req?.headers),
				method:req?.method,
				data:this.checkDataLength(req?.data),
				params:LogService.sanitizeDeep(req?.params),
				interceptorResult:LogService.sanitizeDeep(req?.interceptorResult)
			},
			response: this.checkDataLength(data),
		}

		this.netLog.push(logItem);
		
		if(this.netLog.length>100)
			this.netLog.shift()

		if(nextLogID>Number.MAX_SAFE_INTEGER-1000)
			nextLogID=0;
	}


	// Path the WebSocket server answers on: baseEndPoint + endpoint, slashes normalized,
	// no trailing slash ("/api/v1/" + "/ws/" → "/api/v1/ws").
	static webSocketPath(baseEndPoint:string, endpoint?:string):string{
		const joined = "/" + (baseEndPoint ?? "") + "/" + (endpoint || "ws");
		return APIService.withoutTrailingSlashes(joined.replace(/\/{2,}/g, "/"));
	}
	// Not /\/+$/: on a path of nothing but slashes and one letter it tries again from every slash.
	private static withoutTrailingSlashes(p:string):string{
		let end = p.length;
		while(end > 1 && p[end - 1] === "/") end--;
		return p.slice(0, end) || "/";
	}

	// Shares the HTTP server: upgrade requests on our path become WebSocket connections.
	// Handshake checks live here (path, Origin, connection limits); authorization and message
	// handling belong to WebSocketServer.
	private attachWebSocketServer(server:http.Server, trustedProxies:Set<string>):WebSocketServer{
		const opt = this.options.websocketServer ?? {};
		const wsPath = APIService.webSocketPath(this.options.baseEndPoint, opt.endpoint);
		if(!opt.onAuthorize && opt.public !== true)
			throw new Error(`WebSocket server at ${wsPath}: set onAuthorize, or public: true to accept every connection without authorization`);
		const maxConnections = opt.maxConnections ?? 1000;
		const maxPerIp = opt.maxConnectionsPerIp ?? 50;
		// Same allow-list the HTTP origin check uses (already normalized by init).
		const allowedOrigins = new Set(this.options.corsHostWhiteList ?? []);
		const perIp = new Map<string, number>();

		const wss = new WsServer({ noServer: true, maxPayload: opt.maxPayload ?? 256 * 1024 });
		const gateway = new WebSocketServer(opt.onAuthorize ?? null, {
			authTimeoutMs: opt.authTimeoutMs ?? 10000,
			maxMessagesPerSecond: opt.maxMessagesPerSecond ?? 20,
		});

		const refuse = (socket:import("stream").Duplex, status:number, text:string)=>{
			socket.write(`HTTP/1.1 ${status} ${text}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
			socket.destroy();
		};

		server.on("upgrade", (req:IncomingMessage, socket:import("stream").Duplex, head:Buffer)=>{
			// A reset mid-handshake must not surface as an uncaught exception.
			socket.on("error", ()=>{});
			let pathname = "";
			try{ pathname = APIService.withoutTrailingSlashes(new URL(req.url ?? "", "http://localhost").pathname); }catch{}
			if(pathname !== wsPath){
				// Another upgrade listener (attached by the app via REQ_HTTP_SERVER) may own this
				// path; only when we are the sole listener is the request ours to refuse.
				if(server.listeners("upgrade").length === 1)
					refuse(socket, 404, "Not Found");
				return;
			}

			const ip = clientIp(req, trustedProxies);
			if(BlockedIps.isBlocked(ip)){
				BlockedIps.noteHit(ip);
				return refuse(socket, 403, "Forbidden");
			}

			// Browsers always send Origin and it can't be forged from a page: without this check
			// any site could open a socket riding the user's cookies (cross-site WebSocket hijacking).
			const origin = req.headers.origin;
			if(origin){
				if(APIService.originVerdict(origin, req.headers.host, allowedOrigins, this.anyOrigin) === "denied"){
					logWarn(`WebSocket refused from ${ip}: origin not allowed (${String(origin).slice(0, 200)})`);
					return refuse(socket, 403, "Forbidden");
				}
			}

			if(wss.clients.size >= maxConnections){
				logWarn(`WebSocket refused from ${ip}: connection limit ${maxConnections} reached`);
				return refuse(socket, 503, "Service Unavailable");
			}
			if((perIp.get(ip) ?? 0) >= maxPerIp){
				logWarn(`WebSocket refused from ${ip}: per-IP limit ${maxPerIp} reached`);
				return refuse(socket, 429, "Too Many Requests");
			}

			// Without a verifyClient, ws runs this callback synchronously — or never, when it
			// rejects the handshake itself (bad headers); nothing is reserved before it runs.
			wss.handleUpgrade(req, socket, head, ws => {
				perIp.set(ip, (perIp.get(ip) ?? 0) + 1);
				ws.once("close", ()=>{
					const n = (perIp.get(ip) ?? 1) - 1;
					if(n > 0) perIp.set(ip, n); else perIp.delete(ip);
				});
				gateway.accept(ws, req, ip);
			});
		});
		if(!opt.onAuthorize)
			logWarn(`WebSocket server at ${wsPath} is public (public: true) — every connection is accepted without authorization`);
		logAPI(`WebSocket server attached at ${wsPath}`);
		return gateway;
	}

	async sendResponse(ref:string,res:Response,data:IResponse<any>,requestTime:number,endpoint?:string,req?:IRequest){

		const ignoreHttpLogging = data.ignoreHttpLogging ?? false;
		delete data.ignoreHttpLogging;

		if(data.blockResponse){
			if(!ignoreHttpLogging)
				logAPI("Response blocked")
			if(req && !ignoreHttpLogging)
				this.addNetlog(data,req,requestTime,0);
			return;
		}

		if(!ignoreHttpLogging)
			S_STAT_REGISTRATE_REQUEST.invoke({ ...data, endpoint: data.endpoint ?? endpoint, responseTime: Date.now() - requestTime })

		
		if(this.options.postproducer){
			try{
				data = await this.options.postproducer(req,res,data,requestTime,endpoint);
			}catch(e){
				logError("Postproducer error",e)
			}
		}

		if(ErrorUtils.isError(data))
			data = {error:ErrorUtils.plain(data as IError),data:null}
		
        data.responseTime = (+new Date()) - requestTime;
		// The current id, not the one from the start: a signed microservice call adopts its caller's.
		const traceId = Trace.current() ?? req?.traceId;
		if(traceId){
			data.traceId = traceId;
			if(req) req.traceId = traceId;
			if(!res.headersSent) res.setHeader("X-Request-Id", traceId);
		}
        data.core = this.version
        data.endpoint = endpoint ?? "no_endpoint"
		
		if(this.options.appVersion)
			data.version=this.options.appVersion
		
		
	
        if(res.socket?.destroyed || res.writableEnded || res.headersSent || (res.destroyed !== undefined && res.destroyed)){
			if(!ignoreHttpLogging)
				logAPI("Connection already closed, can't send response for: "+data.endpoint)
		}else{
			const handlerHeaders = Object.keys(data.headers ?? {});
			try{
				// The handler's headers go on every kind of answer: JSON, raw, a file (Content-Disposition),
				// a redirect (Set-Cookie after a sign-in). They are HTTP headers only: never in the body, and
				// not in the request journal either (a Set-Cookie is a credential).
				if(data.headers){
					for(let i in data.headers)
						res.setHeader(i,data.headers[i]);
				}

				if(data.file){

					// On POSIX a backslash is a legal filename char, not a separator — but paths reaching
					// here are meant as filesystem paths, so on a POSIX OS normalize win32-style separators
					// (callers sometimes build paths with a win32 `path` module). Gate on the real OS via
					// process.platform, NOT path.sep — the `path` module can be win32 even on Linux if
					// process.platform was patched when it loaded. On a real Windows host, leave as-is.
					const normalizedFile = process.platform === "win32" ? data.file : data.file.replaceAll("\\", "/");

					// res.sendFile requires an absolute path — a relative one makes Express throw
					// synchronously ("path must be absolute..."), which otherwise gets swallowed below
					const filePath = path.isAbsolute(normalizedFile) ? normalizedFile : path.resolve(normalizedFile);

					const onSendFileError = (err:any)=>{
						if(!ignoreHttpLogging)
							logError("Can't send file: "+filePath)

						//TODO мы уже отдаем файл и ошбика может быть не отправлена

						if(!res.headersSent && !res.writableEnded){
							for(const name of handlerHeaders) res.removeHeader(name);
							res.status(500).send({ error: DefaultErrors.CANT_SEND_FILE, data: null });
							return;
						}else{
							try { (res as any).destroy?.(err); } catch {}
							return;
						}
					}

					try{
						res.sendFile(filePath,err=>{
							if(err){
								onSendFileError(err);
							}else{
								if(req && !ignoreHttpLogging)
									this.addNetlog(APIService.withoutHeaders(data),req,requestTime,0);
							}
						})
					}catch(e){
						// sendFile can throw synchronously (e.g. invalid path) before the callback ever runs
						onSendFileError(e);
					}

					return;
				}
				
				if(data.redirect){
					// The user is sent to data.redirect: 302, or the redirect status the handler asked for.
					const status = data.httpStatus;
					if(status === 301 || status === 302 || status === 303 || status === 307 || status === 308)
						res.redirect(status, data.redirect);
					else
						res.redirect(data.redirect);
					if(!ignoreHttpLogging)
						logAPI("redirect: "+data.redirect)
					data = APIService.withoutHeaders(data);
				}else{
					// rawResponse: data exactly as it is, without the envelope. Otherwise the envelope,
					// without the instructions to the server.
					const raw = data.rawResponse === true;
					data = APIService.envelope(data);

					if(data.error && data.error.httpStatus && data.error.httpStatus>99)
						res.statusCode = data.error.httpStatus
					else
						res.statusCode=data.httpStatus ?? 200

					if(raw){
						res.send(data.data)
						if(!ignoreHttpLogging)
							logAPI(this.checkDataLength(data))
					}
					else{
						// An error's `stack` (chained causes, internal hosts) stays in the log and the
						// monitor; in production it never reaches the client.
						res.send(this.options.isProductionEnvironment ? APIService.withoutStack(data) : data);
						if(!ignoreHttpLogging)
							logAPI(this.checkDataLength(data))
					}
				}
			}catch(e){
				// A header with a line break in it, data that can't be JSON (a BigInt, a cycle): the client must still get
				// an answer, and not hang until its own timeout.
				logCrit(`${endpoint ?? "?"}: the response can't be sent`, e)
				data = { error:{ ...DefaultErrors.INTERNAL_SERVER_ERROR }, data:null, httpStatus:500, traceId:data.traceId, endpoint:data.endpoint };
				if(res.headersSent)
					res.destroy();
				else{
					for(const name of handlerHeaders) res.removeHeader(name);
					res.status(500).send(data);
				}
			}
		}

		if(req && !ignoreHttpLogging)
			this.addNetlog(data,req,requestTime,0);
    }


	// What the request journal keeps of a body: redacted first, then shortened (LogService.snapshot).
	checkDataLength(data:any,result?:any,lvl?:number):any{
		return LogService.snapshot(data) ?? "";
	}

}
