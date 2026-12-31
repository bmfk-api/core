import { Validator } from "./helper/Validator";
import { logCrit, logInfo, logWarn, logError } from "./LogService";
import DefaultErrors from "./structures/DefaultErrors";
import { IRequest, IResponse } from "./structures/Interfaces";
import { Readable } from "stream"
import type { IUploadsOptions } from "./helper/Uploads"

export interface IBaseEndpoint {
	endpoints?: IEndpointHandler[]
	__execute: (req: IRequest) => Promise<IResponse<any>>
	__precheck: (req: IRequest) => Promise<IResponse<any> | null>
	init: () => Promise<void>
	ignoreHttpLogging: boolean,
}

const httpMethods = ["GET", "POST", "PUT", "DELETE", "PATCH", "OPTIONS", "HEAD", "TRACE", "CONNECT"]
type HTTPMethod = typeof httpMethods[number];

/**
 * Per-method routing: one entry per HTTP method of the same path. A method is a handler, or an object with its own
 * options: what it sets wins over the endpoint's (`false` and `null` too), what it leaves out is the endpoint's.
 * Only `allowedIps` adds up: both lists must allow.
 * @example
 * handler: { GET: this.list, POST: { controller: this.create, validationModel: { name: "" }, allowedIps: ["10.8.0.0/24"] } }
 */
export type IHandler = Record<HTTPMethod, ((req: IRequest) => Promise<IResponse<any>>) | {
        /** The handler of this method. */
        controller: (req: IRequest) => Promise<IResponse<any>>,
        /**
         * Skip the interceptor (authentication) for this method. Say why in a comment: it makes the method public.
         * `false`: this method needs it although the endpoint skips it.
         */
        ignoreInterceptor?: boolean,
        /** What the interceptor gets as its second argument for this method, instead of the endpoint's. */
        internalCallParams?:any,
        /** Run the handler even when the interceptor refused; it sees the refusal in `req.interceptorResult`. */
        allowInterceptorError?: boolean
        /**
         * The request's validation model: a sample object, limits in `$__<field>` (see `ValidationModel`). Left out: the
         * endpoint's. `null`: this method checks nothing although the endpoint has a model.
         */
        validationModel?: any,
        /** true: a request that fails validation gets the validator's report in `details` (forms). */
        validationDetails?: boolean,
        /** Documentation only: shown as "returns"; the response is not validated or filtered. */
        resultModel?: any,
        /** Stream the response (`IResponse.file` / a stream) instead of a JSON body. */
        asStream?: boolean
        /** Only these addresses may call this method: IPs and CIDR subnets, IPv4 and IPv6. With `allowedIps` on the endpoint too, both must allow it. */
        allowedIps?: string[]
        /**
         * This method receives files (`multipart/form-data`), within these limits; instead of the endpoint's `uploads`.
         * `null`: it takes none although the endpoint does.
         */
        uploads?: IUploadsOptions | null
        /** Hide from the API documentation. */
        ignoreInDocumentation?: boolean
        /** Keep out of the request log (polling, secrets). */
        ignoreHttpLogging?: boolean
        /** Description in the API documentation. */
        description?: string,
        /** Title in the API documentation. */
        title?: string,
}>;

type TMethodOptions = Exclude<IHandler[string], (...args: any[]) => any>;
type TRouteOption = Exclude<keyof TMethodOptions & keyof IEndpointHandler, "allowedIps">;

/**
 * An option of a route as it applies to one HTTP method: what the method's own object sets, else the route's.
 * Whoever reads these options asks here — the request, the documentation, the monitor, the warning at the start — so
 * they can't disagree on whether a method is public or validated.
 */
export function routeOption<K extends TRouteOption>(route: Partial<Pick<IEndpointHandler, K>> & { handler?: unknown }, method: string, option: K): IEndpointHandler[K] | null {
	const own = route.handler && typeof route.handler === "object" ? (route.handler as Record<string, any>)[method.toUpperCase()] : null;
	return own && typeof own === "object" && own[option] !== undefined ? own[option] : route[option];
}

/**
 * One route of a `BaseEndpoint`, given to `registerEndpoints`. The path is `<baseEndPoint><endpoint class path>/<endpoint>`.
 * @example
 * { endpoint: "get", handler: this.get, title: "Get a user", validationModel: { id: 0, $__id: { min: 1 } } }
 */
export interface IEndpointHandler {
        /** The path below the endpoint class's own: `"get"`, `"session/:ssid"` (`req.params.ssid`), `""` for the class's path itself. */
        endpoint: string,
        /** The handler, or one per HTTP method (`IHandler`). A method without a handler answers 405. */
        handler?: ((req: IRequest) => Promise<IResponse<any>>) | IHandler
        /** Skip the interceptor (authentication): the endpoint becomes public. Say why in a comment. */
        ignoreInterceptor?: boolean
        /**
         * What the interceptor gets as its second argument here: a role, a scope. `InterceptorPayAuth` takes the keys
         * accepted on this endpoint.
         */
        internalCallParams?:any
        /** Hide from the API documentation. */
        ignoreInDocumentation?: boolean
        /** Keep out of the request log (polling endpoints, secrets). */
        ignoreHttpLogging?: boolean
        /** Register the path as is, without `baseEndPoint` and the class's path. */
        independed?: boolean
        /** Run the handler even when the interceptor refused; it sees the refusal in `req.interceptorResult`. */
        allowInterceptorError?: boolean
        /** Stream the response instead of a JSON body. */
        asStream?: boolean,
        /**
         * Only these addresses may call it (the client's address as `req.ip` has it: X-Real-IP from a trusted proxy):
         * IPs and CIDR subnets, IPv4 and IPv6 — `["203.0.113.7", "10.8.0.0/24", "2001:db8::/48"]`. Others get 403
         * before the interceptor. An invalid entry stops the start.
         */
        allowedIps?: string[],
        /**
         * It receives files (`multipart/form-data`), within these limits, after the interceptor; they are in `req.files`
         * and removed after the response. Without it, a multipart request gets 415 and nothing is written.
         * @example uploads: { maxFiles: 3, maxSize: "20mb", types: ["image/*", "application/pdf"] }
         */
        uploads?: IUploadsOptions,
        /** Description in the API documentation. */
        description?: string,
        /** Title in the API documentation. */
        title?: string,
        /**
         * The request's validation model: a sample object whose values give the types (`0` a number, `""` a string),
         * with limits and options in `$__<field>` keys. A request that doesn't match gets 400 before the handler runs.
         * @example { amount: 0, $__amount: { min: 1, max: 100000 }, note: "", $__note_optional: true, status: "", $__status_values: ["new", "paid"] }
         */
        validationModel?: any,
        /**
         * true: a request that fails validation gets the validator's report in `details` (forms). Default: a generic
         * "invalid request"; the report goes to the log, and to `stack` outside production.
         */
        validationDetails?: boolean,
        /** Documentation only: shown as "returns"; the response is not validated or filtered. */
        resultModel?: any,
}

/**
 * A group of routes under one path. Extend it, call `super("<path>")`, then `registerEndpoints([...])`, and pass an
 * instance in `getDefaultOptions({ endpoints })`. Handlers get an `IRequest` and return an `IResponse`, or throw
 * `{ ...DefaultErrors.X, details }`.
 * @example
 * class Users extends BaseEndpoint {
 *   constructor() {
 *     super("users");                                     // → /api/v1/users/…
 *     this.registerEndpoints([{ endpoint: "get", handler: this.get, validationModel: { id: 0 } }]);
 *   }
 *   async get(req: IRequest): Promise<IResponse> { return { data: { id: req.data.id } }; }
 * }
 */
export class BaseEndpoint implements IBaseEndpoint {

	// Registry of every instantiated endpoint — used by the monitor's inventory endpoint
	// to list what's registered in this process. Passive; endpoints live for the process lifetime.
	static allInstances: BaseEndpoint[] = [];

	private inializedEndpointNames: String[] = [];
	description: string = "no description";

	endpoints?: IEndpointHandler[]
	public ignoreHttpLogging = false
	public ignoreInDocumentation = false;
	private static entrypoint: string = "/";
	endpoint = ""

	// Lifecycle markers exposed to the monitor
	createdAt: number = Date.now();
	initializedAt: number | null = null;

	protected streamOptions: Record<string,any>={};


	// global entrypoint
	static setEntryPoint = (ep: string) => {
		this.entrypoint = ep;
		if (!this.entrypoint.endsWith("/")) {
			this.entrypoint += "/"
		}
		if (!ep.startsWith("/"))
			this.entrypoint = "/" + ep;
	}
	static getEntryPoint = (): string => {
		return this.entrypoint;
	}

	/** @param endpoint the path of this group below `baseEndPoint`, e.g. `"users"` → `/api/v1/users/…` */
	constructor(endpoint: string) {
		if (endpoint.startsWith("/"))
			endpoint = endpoint.substring(1)
		if (!endpoint.endsWith("/"))
			endpoint = endpoint + "/"
		this.endpoint = endpoint;
		BaseEndpoint.allInstances.push(this);
	}


	/** The routes of this group; call it once, in the constructor. */
	registerEndpoints(endpoints: IEndpointHandler[]) {
		for (let i of endpoints) {

			// base point
			if (i.endpoint === "" || i.endpoint === "/") {
				let empty = i.endpoint === "";
				i.endpoint = this.endpoint
				if (i.endpoint.endsWith("/") && empty)
					i.endpoint = i.endpoint.substring(0, i.endpoint.length - 1)
				continue;
			}

			if (i.endpoint.startsWith("/"))
				i.endpoint = i.endpoint.substring(1)
			if (i.endpoint.endsWith("/"))
				i.endpoint = i.endpoint.substring(0, i.endpoint.length - 1)

			if (!i.independed)
				i.endpoint = this.endpoint + i.endpoint
		}
		this.endpoints = endpoints;
	}


	async init() {
		if (!this.endpoints) {
			logCrit("${BaseEndpoint.js}", "No endpoints registered for " + this.endpoint)
			return;
		}
		for (let i of this.endpoints) {
			const models = [i.validationModel, ...Object.values(i.handler && typeof i.handler === "object" ? i.handler : {}).map((h: any) => h?.validationModel)];
			const samples = models.flatMap(m => Validator.numericSamples(m));
			if (samples.length)
				logWarn(`${i.endpoint}: number sample(s) without min/max — ${samples.join(", ")}. A sample is only the type now, not a limit; write 0, or add $__<field>_max / $__<field>_min if it was meant as one`);
			logInfo("${BaseEndpoint.js}", "endpoint: " + i.endpoint + " initalized, ignoreInterceptor: " + (i.ignoreInterceptor ?? "false"));
			this.inializedEndpointNames.push(i.endpoint + " ignore interceptor: " + (i.ignoreInterceptor ?? "false"))
		}
		this.initializedAt = Date.now();
	};

	getInitalizedEndpointNames(): String[] {
		return this.inializedEndpointNames;
	}

	// Structural snapshot of this endpoint for the monitor inventory endpoint.
	// Introspects registered handlers, listing HTTP methods and per-handler flags.
	getInventory() {
		const handlers: Array<{
			path: string,
			methods: string[],
			/** Every method skips the interceptor. */
			ignoreInterceptor: boolean,
			/** The methods that skip it, when only some do. */
			openMethods: string[],
			ignoreInDocumentation: boolean,
			ignoreHttpLogging: boolean,
			independed: boolean,
			asStream: boolean,
			ipRestricted: boolean,
			hasValidationModel: boolean,
			hasResultModel: boolean,
			description?: string,
			title?: string,
		}> = [];

		for (const i of this.endpoints ?? []) {
			let methods: string[] = [];
			let ipRestricted = (i.allowedIps ?? []).length > 0;

			if (typeof i.handler === "function") {
				methods = ["ANY"];
			} else if (i.handler && typeof i.handler === "object") {
				for (const key of Object.keys(i.handler)) {
					const h = (i.handler as any)[key];
					if (typeof h === "function") {
						methods.push(key);
					} else if (h && typeof h === "object" && typeof h.controller === "function") {
						methods.push(key);
						if ((h.allowedIps ?? []).length) ipRestricted = true;
					}
				}
			}

			// "ANY" is no key of a handler object: the route's own options.
			const asked = methods.length ? methods : ["ANY"];
			const withOption = (option: TRouteOption) => asked.filter(m => !!routeOption(i, m, option));
			const open = withOption("ignoreInterceptor");

			handlers.push({
				path: (BaseEndpoint.entrypoint + i.endpoint).replaceAll("//", "/"),
				methods,
				ignoreInterceptor: open.length === asked.length,
				openMethods: open.length === asked.length ? [] : open,
				ignoreInDocumentation: withOption("ignoreInDocumentation").length === asked.length,
				ignoreHttpLogging: withOption("ignoreHttpLogging").length === asked.length,
				independed: i.independed === true,
				asStream: withOption("asStream").length > 0,
				ipRestricted,
				hasValidationModel: withOption("validationModel").length > 0,
				hasResultModel: withOption("resultModel").length > 0,
				description: i.description,
				title: i.title,
			});
		}

		return {
			className: this.constructor.name,
			basePath: this.endpoint,
			ignoreHttpLogging: this.ignoreHttpLogging,
			ignoreInDocumentation: this.ignoreInDocumentation,
			description: this.description,
			createdAt: this.createdAt,
			initializedAt: this.initializedAt,
			handlerCount: handlers.length,
			handlers,
		};
	}

	async __precheck(req: IRequest): Promise<IResponse<any> | null> { return null }

	async __execute(req: IRequest): Promise<IResponse<any>> {
		if (this.endpoints && this.endpoints.length > 0) {
			for (let i of this.endpoints) {
				let targetEP = BaseEndpoint.entrypoint + i.endpoint
				targetEP = targetEP.replaceAll("//", "/")

				if (targetEP !== req.endpoint) 
					continue;

				const httpMethod = req.method.toUpperCase() as HTTPMethod;

				// One handler for every method, one per method, or an object with the method's own options.
				const own: any = i.handler && typeof i.handler === "object" ? i.handler[httpMethod] : i.handler;
				const controller = typeof own === "function" ? own : own?.controller;
				if (typeof controller !== "function")
					return {
						error: { ...DefaultErrors.METHOD_NOT_ALLOWED, details: "No handler for " + httpMethod },
						data: null
					}

				await this.validateStructure(routeOption(i, httpMethod, "validationModel"), req, !!routeOption(i, httpMethod, "validationDetails")) // throwable

				const asStream = !!routeOption(i, httpMethod, "asStream");
				if (asStream)
					req = this.createStream(req,this.streamOptions[i.endpoint] ?? {});

				const result = await controller.call(this, req);
				if (asStream)
					return {blockResponse:true,data:null}
				return result;
			}
		}

		logWarn("${BaseEndpoint.js}", "Unhandled entrypoint: " + this.endpoint)

		return {
			error: DefaultErrors.NOT_IMPLEMENTED,
			data: null
		}
	}

	// throwable. Without `details` the client learns only that the request is invalid: field names,
	// allowed values and types would show a stranger how to build one.
	protected async validateStructure(structure: any, req: IRequest, details = false) {
		if (!structure)
			return;
		if (typeof structure === "object" && (!req.data || typeof req.data !== "object"))
			throw { ...DefaultErrors.WRONG_PARAMS, details: "empty or invalid request" }

		let report: any;
		try { report = await Validator.validateStructure(structure, req.data) }
		catch (e: any) {
			// Input the validator didn't expect is the client's problem, not a server failure.
			logWarn(`${req.endpoint}: invalid request — the validator gave up: ${e?.message ?? e}`);
			throw { ...DefaultErrors.WRONG_PARAMS, details: "invalid request" }
		}
		if (report) {
			if (details)
				throw { ...DefaultErrors.WRONG_PARAMS, details: report }
			logWarn(`${req.endpoint}: invalid request — ${Array.isArray(report) ? report.join("; ") : String(report)}`);
			throw { ...DefaultErrors.WRONG_PARAMS, details: "invalid request", stack: report }
		}

		// strict structure
		Validator.filterStructure(structure, req.data)

	}

	protected createStream(req: IRequest,opts:{
		contentType?:string,
		headers?:{[key:string]:string}
	}): IRequest {
		const res = req.response;

		if(res.headersSent)
			throw {...DefaultErrors.INTERNAL_SERVER_ERROR,details:"Headers already sent, can't create stream"}

		res.statusCode=200;
		res.setHeader("Content-Type", opts?.contentType ?? "application/octet-stream");
  		res.setHeader("Transfer-Encoding", "chunked");
  		res.setHeader("Cache-Control", "no-cache");
		if(opts?.headers){
			for(let h in opts.headers){
				res.setHeader(h,opts.headers[h]);
			}
		}

		// create a readable stream
		const stream = new Readable({
			read(){
				// push from controller
			}
		})

		let finished = false;
		let timer: NodeJS.Timeout | undefined;

		const cleanup = () =>{
			if (finished) return;
  				finished = true;
			if (timer) clearTimeout(timer);
			try{
				if(!stream.destroyed){
					stream.destroy();
				}
			}catch(e){
				logError("Error during stream cleanup:",e);
			}
			try {
				if (!res.writableEnded) res.end();
			} catch {}
		}

		const endOk = () =>{
			if (finished) return;
  				finished = true;
			if (timer) clearTimeout(timer);

			try {
				if (!stream.destroyed) stream.push(null); // EOF
			} catch (e) {
				cleanup();
			}
		}

		res.on('close', () => {
			cleanup();
		});

		const setupTimer = () =>{
			if( finished) return;
			if (timer)
				clearTimeout(timer);
			timer = setTimeout(() => cleanup(), 60_000);
		}

		setupTimer();
		

		const origPush = stream.push.bind(stream);
		stream.push = (chunk:any, encoding?: BufferEncoding): boolean => {
			if (chunk === null)
  				return origPush(null as any);
			if (finished) return false;
			setupTimer();
			return origPush(chunk, encoding);
		};

		(req.raw as any)?.on?.("aborted", ()=>{
			cleanup();
			try { (res as any).destroy?.(); } catch {}
		});
		(req.raw as any)?.on?.("close", cleanup);

		stream.on('error', (err) => {
			logError("Stream error:", err);
			cleanup();
			try { (res as any).destroy?.(err); } catch { res.end(); }
		});


		res.on("finish", cleanup);


		// send the stream to the client
		stream.pipe(res);
		req.stream = stream;
		req.endStream = (force?:boolean)=>force?cleanup():endOk();
		return req;
	}
}