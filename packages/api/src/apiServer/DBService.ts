
import { Req } from "../signal/Signal";
import { BaseService } from "./BaseService";
import { IDBAdapter } from "./db/IDBAdapter";
import { MysqlAdapter } from "./db/MysqlAdapter";
import { logDB, logError } from "./LogService";
import DefaultErrors from "./structures/DefaultErrors";
import { PostgresAdapter } from "./db/PostgresAdapter";
import type { IDBField } from "./db/DBField";
export { dbField } from "./db/DBField";
export type { IDBField } from "./db/DBField";


/** The options of a field, given through `dbField(value, options)`. */
export interface IDBQueryField {
    /** The column name, when it differs from the key. */
    name?: string | null,
    value: string | number | boolean | Date | null | undefined,
    /** Insert the value as SQL, unescaped (`"NOW()"`). Only for SQL written in your code, never for request data. */
    system?: boolean,
    /** Leave out of `@insert` / `@fields` / `@values`. */
    ignoreInInsert?: boolean,
    /** Leave out of `@onupdate`. */
    ignoreInUpdate?: boolean,
    /** Put into `@onduplicate`. */
    useInReplace?: boolean
    __parsedValue?: string | number | boolean | null | undefined,
    fields?:Record<string,number|boolean|string|null>
}

// A plain object or array is a value (stored as JSON); options only through dbField().
export interface IDBQueryFields {
    [key: string]: string | number | boolean | Date | IDBField | Record<string, unknown> | unknown[] | null | undefined
}

/**
 * A query for `REQ_DB`. `@name` in the query becomes `fields.name`, escaped for MySQL (strings, numbers, booleans,
 * dates, null; objects and arrays as JSON). Macros: `@insert`, `@fields`, `@values`, `@onupdate`, `@onduplicate`.
 * A `SELECT` without `LIMIT` gets `LIMIT 100`; `@NOLIMIT` reads everything.
 * @example REQ_DB.request({ query: "SELECT id FROM users WHERE email = @email", fields: { email } })
 */
export interface IDBQuery {
    /** Which database, when there are several `DBService`s. */
    dbid?: string,
    /**
     * SQL with `@field` placeholders. Never build it from request data: put values in `fields`. No quotes around a
     * placeholder, a value brings its own: `name LIKE CONCAT('%', @q, '%')`.
     */
    query: string,
    /** The values for the placeholders; options per field through `dbField()`. */
    fields?: IDBQueryFields,
    /** Throw `DB_ERROR` / `DB_DUPLICATE_ERROR` instead of returning the error; the database's message goes to the log only. */
    throwable?: boolean
    /** The message of the error a duplicate key gives, instead of the general one. */
    onDuplicateErrorText?: string
    /** The message of the error any other failure gives, instead of the general one. */
    onErrorText?: string
    /** Run inside this transaction (from `REQ_DB_TBEGIN`). */
    transactionID?: number
    /** In a transaction: roll it back when this query fails. */
    rollbackOnFail?: boolean
    /** Also return `total`: the row count without `LIMIT`. */
    calculateCount?: boolean
    /** Only build the SQL, don't run it. */
    parseQueryOnly?: boolean
    debug?: boolean
}
export interface IDBBulkQueryItem {
    query: string,
    fields: IDBQueryFields,
    throwable?: boolean
    calculateCount?: boolean
}

export interface IDBBulkQuery {
    dbid?: string,
    bulk: IDBBulkQueryItem[],
    queued?: boolean
}

export interface IDBError {
    code: string,
    errno: number,
    fatal: boolean,
    sql: string,
    name: string,
    message: string,
    isDuplicateError: boolean
}

export interface IDBResult {
    data?: any | null,
    error?: IDBError | null
    total?: number,
    execution: {
        started_at: number,
        finished_at: number
    }
}

export interface IDBSericeOptions {
    id: string,
    type: "mysql" | "postgres",
    connection: DBAdapterOptions
}

export interface DBAdapterOptions {
    connectionLimit: number,
    host: string,
    user: string,
    password: string,
    port: number,
    database: string,
    connectionParamers?: string,
    idleTimeoutMillis?: number,
    connectionTimeoutMillis?: number,
    queueLimit?: number,
    transactionFailReport?: (trx: any, message: string) => void,
    transactionFailReportDir?: string,
    maxTransactionWaitTime?: number,
    maxQueryTimeout?:number,
    // How long a query may wait for a free connection, ms. Default 30000; 0 waits without a limit.
    acquireTimeout?:number,
    /**
     * TLS to the database: `true` (the server's certificate is checked against Node's built-in CAs) or the CA to
     * check it against. The certificate's chain and its name (`host`) are always checked; `host` must be a name,
     * not an IP address.
     * @example ssl: { ca: "/etc/ssl/db-ca.pem" }
     */
    ssl?: boolean | IDBTlsOptions,
    /**
     * The time zone of dates in the database: `"Z"` (UTC), an offset like `"+03:00"`, or `"local"` (the process's).
     * A `Date` in `fields` is written in it, `DATETIME` and `TIMESTAMP` values are read in it, and the session gets
     * it, so `NOW()` agrees (not with `"local"`: there the server's own zone must be the process's).
     * Without it a `Date` in `fields` is written in UTC but read back in the process's time zone: the same only when
     * the process runs in UTC (`TZ=UTC`); otherwise there is a warning at start.
     */
    timezone?: "Z" | "local" | (string & {}),
    /** Several statements separated by `;` in one query. Off by default: an injection can then add no statement of its own. */
    multipleStatements?: boolean,
    debug?: boolean
}

/** TLS to the database. PEM values: the PEM text itself or an absolute path to a file holding it. */
export interface IDBTlsOptions {
    /** The CA(s) the server's certificate must chain to. Default: Node's built-in CAs (a public CA). */
    ca?: string | string[],
    /** A client certificate, for a server that requires one (with `key`). */
    cert?: string,
    /** The client certificate's private key, unencrypted PEM (keep it in the secrets file or a 0600 file). */
    key?: string,
    /** The lowest TLS version accepted. Default `"TLSv1.2"`. */
    minVersion?: "TLSv1.2" | "TLSv1.3",
}

export interface IPoolStatus{
    lastSuccessQueryTime:string,
    poolConnections:number,
    acquiredPoolConnections:number,
    // For alerts: epoch ms of the last successful query and of the last failure to reach the database.
    lastSuccessAt?:number,
    lastConnectionErrorAt?:number,
    lastConnectionError?:string|null,
    // What the server reports for the pool's connections when `ssl` is set; null without TLS or before a connection.
    tls?:{ version:string, cipher:string } | null
}

export interface IDBStatFrame {
 transactionsCount:number,
 averageQueryTime: number;
 totalQueries: number;
 maxQueryTime: number;
 minQueryTime: number;
 failedQueries: number;
 longestQueries: {query:string,execution:number}[];
}

/**
 * Runs a query on the database (`DBService`). Returns `{ data, error, total? }`; check `error`, and never send it to
 * the client — or set `throwable: true`.
 * @example
 * const r = await REQ_DB.request({ query: "SELECT id, email FROM users WHERE id = @id", fields: { id: req.data.id } });
 * if (r.error) throw { ...DefaultErrors.INTERNAL_ERROR };
 */
export const REQ_DB = new Req<IDBQuery, IDBResult>(undefined, "REQ_DB");
export const REQ_DBX = new Req<IDBBulkQuery, IDBResult[]>(undefined, "REQ_DBX");
/** Starts a transaction: `data.transactionId` goes into `transactionID` of the queries, then `REQ_DB_TCOMMIT` or `REQ_DB_TROLLBACK`. */
export const REQ_DB_TBEGIN = new Req<{
    dbid: string,
    /** Throw `DB_ERROR` when the transaction can't start, instead of returning the error. */
    throwable?: boolean
}, IDBResult>(undefined, "REQ_DB_TBEGIN")
/** Commits. Without `throwable` a failed commit only returns `error`: check it, the changes are not written. */
export const REQ_DB_TCOMMIT = new Req<{
    dbid: string, trxid: number,
    /** Throw `DB_ERROR` when the commit fails (it is rolled back) or the transaction is gone (rolled back on timeout). */
    throwable?: boolean
}, IDBResult>(undefined, "REQ_DB_TCOMMIT")
export const REQ_DB_TROLLBACK = new Req<{ dbid: string, trxid: number }, IDBResult>(undefined, "REQ_DB_TROLLBACK")

export class DBService extends BaseService {

    static allInstances: DBService[] = [];

    // `throwable` on a begin or a commit: a failure throws DB_ERROR, like a failed query; the database's message
    // goes to the log and the stack (dropped in production), never into `details`.
    static orThrow(throwable: boolean | undefined, result: IDBResult): IDBResult {
        if (throwable && result.error) {
            logError(`DB transaction failed: ${result.error.code} — ${result.error.message}`);
            throw { ...DefaultErrors.DB_ERROR, stack: result.error };
        }
        return result;
    }
   
    options: IDBSericeOptions;
    adapter: IDBAdapter | null = null;

    

    constructor(options: IDBSericeOptions) {
        super("DB Service");
        this.options = options;
        if (DBService.allInstances.length > 0) {
            for (let i of DBService.allInstances) {
                if (i.options.id === options.id)
                    throw { code: -1, message: "DBService duplicate id: " + options.id }
            }
        }
        DBService.allInstances.push(this);
    }

    async init() {
        super.init();

        if (this.options.type === "mysql") {
            await this.createMysqlDatabase()
        }

        if(this.options.type === "postgres"){
            this.adapter = new PostgresAdapter(this.options.connection);
        }

        REQ_DBX.listener = async (req) => {
            const executionStartTime = Date.now()
            // only one db instance
            if (!req.dbid && DBService.allInstances.length === 1 && DBService.allInstances[0].adapter){
                return await DBService.allInstances[0].adapter.bulk(req);
            }

            // multiple db instances
            for (let i of DBService.allInstances) {
                if (i.options.id === req.dbid && i.adapter){
                    return await i.adapter.bulk(req);
                }
            }

            const error: IDBError = {
                code: "DB_NOT_FOUND",
                errno: -1,
                fatal: true,
                sql: "",
                name: "DB_NOT_FOUND",
                message: "DB not found: " + req.dbid,
                isDuplicateError: false

            }

            let result = [];
            for (let i of req.bulk) {
                result.push({
                    error: error, execution: {
                        started_at: executionStartTime,
                        finished_at: Date.now()
                    }
                });
                if (i.throwable)
                    throw error;
            }

            return result;

        }

        REQ_DB_TBEGIN.listener = async (req) => DBService.orThrow(req.throwable, await (async () => {
            const executionStartTime = Date.now()
            const adapter = this.getAdapter(req.dbid);
            if ("errno" in adapter) {
                return {
                    error: adapter, execution: {
                        started_at: executionStartTime,
                        finished_at: Date.now()
                    }
                }
            }

            if (adapter.tBegin && typeof adapter.tBegin === "function")
                return await adapter.tBegin()
            return {
                error: {
                    errno: -10,
                    code: "TRX_NOT_SUPPORTED",
                    fatal: true,
                    sql: "START TRANSACTION",
                    name: "TRX_NOT_SUPPORTED",
                    message: "Transactions not supported on selected adapter",
                    isDuplicateError: false
                }, execution: {
                    started_at: executionStartTime,
                    finished_at: Date.now()
                }
            }
        })())

        REQ_DB_TCOMMIT.listener = async (req) => DBService.orThrow(req.throwable, await (async () => {
            const executionStartTime = Date.now()
            const adapter = this.getAdapter(req.dbid);
            if ("errno" in adapter) {
                return {
                    error: adapter, execution: {
                        started_at: executionStartTime,
                        finished_at: Date.now()
                    }
                }
            }

            if (adapter.tCommit && typeof adapter.tCommit === "function")
                return await adapter.tCommit(req.trxid)
            return {
                error: {
                    errno: -10,
                    code: "TRX_NOT_SUPPORTED",
                    fatal: true,
                    sql: "COMMIT",
                    name: "TRX_NOT_SUPPORTED",
                    message: "Transactions not supported on selected adapter",
                    isDuplicateError: false
                }, execution: {
                    started_at: executionStartTime,
                    finished_at: Date.now()
                }
            }
        })())

        REQ_DB_TROLLBACK.listener = async (req) => {
            const executionStartTime = Date.now()
            const adapter = this.getAdapter(req.dbid);
            if ("errno" in adapter) {
                return {
                    error: adapter, execution: {
                        started_at: executionStartTime,
                        finished_at: Date.now()
                    }
                }
            }

            if (adapter.tRollback && typeof adapter.tRollback === "function")
                return await adapter.tRollback(req.trxid)
            return {
                error: {
                    errno: -10,
                    code: "TRX_NOT_SUPPORTED",
                    fatal: true,
                    sql: "ROLLBACK",
                    name: "TRX_NOT_SUPPORTED",
                    message: "Transactions not supported on selected adapter",
                    isDuplicateError: false
                }, execution: {
                    started_at: executionStartTime,
                    finished_at: Date.now()
                }
            }
        }


        REQ_DB.listener = async (req) => {

            // No copy of req.fields: the adapter doesn't change them, and structuredClone would drop
            // the mark of every dbField().
            const executionStartTime = Date.now()
            // only one db instance
            if (!req.dbid && DBService.allInstances.length === 1 && DBService.allInstances[0].adapter){
               return await DBService.allInstances[0].adapter.query(req);
            }

            // multiple db instances
            for (let i of DBService.allInstances) {
                if (i.options.id === req.dbid && i.adapter){
                    return await i.adapter.query(req);
                }
            }

            const error = {
                code: "DB_NOT_FOUND",
                errno: -1,
                fatal: true,
                sql: "",
                name: "DB_NOT_FOUND",
                message: "DB not found: " + req.dbid,
                isDuplicateError: false
            }

            const errorResult = {
                error: error, execution: {
                    started_at: executionStartTime,
                    finished_at: Date.now()
                }
            };


            if (req.throwable)
                throw error;
            
            return errorResult;
        }
    }

    /**
     * A value as an SQL literal for the database `id`, quotes included, for SQL built by hand where `fields` can't be
     * used: a string, number, boolean, date, `Buffer` (as bytes) or null; an array as a list for `IN (…)`; any other
     * object as its JSON. Prefer `fields`: they are escaped without being asked.
     * @example `… WHERE status IN (${DBService.escape("main", ["new", "paid"])})`
     */
    static escape(id: string, value: unknown): string {
        const service = DBService.allInstances.find(i => i.options.id === id);
        if (service?.adapter) return service.adapter.escape(value);
        // Before the service has started: the same rules, without a connection.
        return service?.options.type === "postgres" ? PostgresAdapter.escapeValue(value) : MysqlAdapter.escapeValue(value, service?.options.connection?.timezone);
    }

    getAdapter(dbid?: string | null): IDBAdapter | IDBError {
        // only one db instance
        if (!dbid && DBService.allInstances.length === 1 && DBService.allInstances[0].adapter)
            return DBService.allInstances[0].adapter;

        // multiple db instances
        for (let i of DBService.allInstances) {
            if (i.options.id === dbid && i.adapter)
                return i.adapter
        }

        const error = {
            code: "DB_NOT_FOUND",
            errno: -1,
            fatal: true,
            sql: "",
            name: "DB_NOT_FOUND",
            message: "DB not found: " + dbid,
            isDuplicateError: false
        }

        return error
    }

    static healthcheck(range: "hour" | "day" | "week" = "hour"): {
        id: string,
        host: string,
        port: number,
        poolStatus: IPoolStatus | null,
        stat: (IDBStatFrame & { slot: number })[] | null
    }[] {
        return DBService.allInstances.map(i => {
            const frames = i.adapter?.stat();
            const stat = frames ? DBService.aggregateStat(frames, range) : null;
            return {
                id: i.options.id,
                host: i.options.connection.host,
                port: i.options.connection.port,
                poolStatus: i.adapter?.poolStatus() ?? null,
                stat
            };
        });
    }

    /**
     * Свернуть минутные слоты статистики в чанки по step минут, ограничить limit минутами от конца.
     * step/limit подобраны как в MonitorService.getEPStat.
     */
    private static aggregateStat(
        frames: Map<number, IDBStatFrame>,
        range: "hour" | "day" | "week"
    ): (IDBStatFrame & { slot: number })[] {
        const steps = { hour: 1, day: 10, week: 30 };
        const limits = { hour: 60, day: 1440, week: 7200 };
        const step = steps[range];
        const limit = limits[range];

        const sorted = Array.from(frames.entries()).sort(([a], [b]) => a - b);
        const limited = sorted.slice(-limit);

        const result: (IDBStatFrame & { slot: number })[] = [];
        for (let i = 0; i < limited.length; i += step) {
            const chunk = limited.slice(i, i + step);

            let totalQueries = 0;
            let failedQueries = 0;
            let transactionsCount = 0;
            let weightedAvgSum = 0; // sum(avg * count) для взвешенного среднего
            let maxQueryTime = 0;
            let minQueryTime = Infinity;
            const merged: { query: string, execution: number }[] = [];

            for (const [, frame] of chunk) {
                totalQueries += frame.totalQueries;
                failedQueries += frame.failedQueries;
                transactionsCount += frame.transactionsCount;
                weightedAvgSum += frame.averageQueryTime * frame.totalQueries;
                if (frame.maxQueryTime > maxQueryTime) maxQueryTime = frame.maxQueryTime;
                if (frame.totalQueries > 0 && frame.minQueryTime < minQueryTime)
                    minQueryTime = frame.minQueryTime;
                if (frame.longestQueries.length)
                    merged.push(...frame.longestQueries);
            }

            merged.sort((a, b) => b.execution - a.execution);

            result.push({
                slot: chunk[0][0],
                transactionsCount,
                totalQueries,
                failedQueries,
                averageQueryTime: totalQueries > 0 ? weightedAvgSum / totalQueries : 0,
                maxQueryTime,
                minQueryTime: minQueryTime === Infinity ? 0 : minQueryTime,
                longestQueries: merged.slice(0, 5)
            });
        }

        return result;
    }

    async finishService() {
        await this.adapter?.finish();
    }

    async createMysqlDatabase() {
        const adapter = new MysqlAdapter(this.options.connection);
        adapter.dbid = this.options.id;
        this.adapter = adapter;
        await this.adapter.init()
    }


}