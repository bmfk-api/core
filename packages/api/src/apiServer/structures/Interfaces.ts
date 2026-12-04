import type { IUploadedFiles } from "../helper/Uploads"
import { Readable } from "stream"

/**
 * What a handler returns: the response envelope. Return `{ data }` for a success, `{ error }` (or throw an `IError`)
 * for a failure; the framework adds `responseTime`, `traceId`, `endpoint`, `version`.
 * @example return { data: { id: 1 } };
 * @example return { error: { ...DefaultErrors.NOT_FOUND, details: "no such user" } };
 */
export interface IResponse<T=any>{
    /** The result, sent as `{ "data": … }`. */
    data?:T|null,
    /** A failure: `{ code, message, httpStatus?, details? }`, e.g. `DefaultErrors.FORBIDDEN`. Never put SQL, stacks or internal messages in it. */
    error?:IError|null,
    responseTime?:number
    traceId?:string
    version?:string,
    core?:string,
    endpoint?:string
    /** The status code of the response (default 200, or the error's `httpStatus`). */
    httpStatus?:number,
    /** Redirect the client to this URL. */
    redirect?:string
    /** Send `data` as the body itself, without the envelope. */
    rawResponse?:boolean
    /** Extra response headers. */
    headers?:{[key:string]:string}
    /** Send this file from disk. */
    file?:string,
    /** The handler has answered itself (through `req.response`): nothing more is sent. */
    blockResponse?:boolean
    project?:string
    /** Keep this response out of the request log. */
    ignoreHttpLogging?:boolean
}

/**
 * What a handler receives. `T` is the type of `data` — `IRequest<ValidationModel<typeof model>>` for a validated
 * request; `TInterceptor` what the interceptor returned.
 */
export interface IRequest<T=any,TInterceptor=any>{
    raw:any,
    response:any,
    method:string,
    /** The body (JSON or form) merged with the query string; checked against the endpoint's `validationModel`. */
    data:T,
    /** Path parameters: `"session/:ssid"` → `params.ssid`. */
    params:{[key:string]:string},
    headers:Record<string,string>,
    endpoint:string
    /** What the interceptor returned for this request: the caller's identity. */
    interceptorResult?:any
    preproducerResult?:any
    precheck?:IResponse<any>|null
    /** Uploaded files by form field, on endpoints with `uploads`; removed after the response — `mv()` one to keep it. */
    files:IUploadedFiles | null | undefined
    referer?:string
    /** The real client address: X-Real-IP only from `trustedProxies`, else the connection's. Can't be faked by the client. */
    ip?:string
    /** This request's id: X-Request-Id of the response, `traceId` in the logs. */
    traceId?:string
    unlocked?:boolean
    internalCall?:boolean
    stream?:Readable
    endStream?:(force?:boolean)=>void
    internalCallParams?:any
}

/** An error in the response envelope. Use the ready ones in `DefaultErrors`, with `details` for the specifics. */
export interface IError{
    /** A stable number the client can act on. */
    code:number,
    /** Short and general; shown to the client. */
    message:string,
    /** What exactly went wrong, for the client — no internals. */
    details?:string,
    httpStatus?:number
    /** Chained causes: kept in the log and the monitor, never sent in production. */
    stack?:IError[]
}

/** @deprecated The old name of {@link IRequest}; it keeps working. */
export interface HTTPRequestVO<T=any,TInterceptor=any> extends IRequest<T,TInterceptor>{}
/** @deprecated The old name of {@link IResponse}; it keeps working. */
export interface TransferPacketVO<T=any> extends IResponse<T>{}
