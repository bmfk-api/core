import { DBAdapterOptions, IDBBulkQuery, IDBError, IDBQuery, IDBQueryField, IDBResult, IDBStatFrame, IDBTlsOptions } from "../DBService";
import { IDBAdapter, } from "./IDBAdapter";
import { isDBField, looksLikeFieldOptions } from "./DBField";
import mysql from 'mysql2/promise';
import fs from 'fs';
import net from 'net';
import crypto from 'crypto';
import { logDB, logCrit, logError, logInfo, logWarn, LogService } from "../LogService";
import DefaultErrors from "../structures/DefaultErrors";
import path from "path";
import { MonitorService, S_STAT_REGISTRATE_SQL_REQUEST } from "../MonitorService";
import { sqlContext } from "../helper/SqlText";
import { YYYYMMDDHH } from "../helper/YYYYMMDDHH";

interface ITransaction {
    id: number
    timestamp: number,
    conn: mysql.PoolConnection,
    queries: { sql: string, status: string }[]
    // The queries called and not answered yet, each by the function that fails it. COMMIT and ROLLBACK wait for them:
    // sent before them, it would leave them to run outside any transaction, each written at once.
    running: Set<(reason: unknown) => void>
    // Resolves once the query called last is answered and what it did to the transaction is known: the next one is sent
    // only then. Left to the driver's own queue, it would go out right behind a deadlock, with no transaction any more.
    turn?: Promise<void>
    // Who waits for `running` to get empty, or for the end (see until()).
    waiting: (() => void)[]
    // A commit or a rollback was called: no query joins any more.
    closing?: boolean
    // And one of them is ending it now: nobody else may (the timeout timer and a commit could otherwise both end it
    // and release its connection twice).
    ending?: boolean
    // Its connection is back in the pool (or destroyed).
    done?: boolean
    // The failed query that takes the transaction with it: the queries behind it must not be sent, and a commit already
    // waiting must not write the rest.
    failed?: IDBError
}


export class MysqlAdapter implements IDBAdapter {
    options: DBAdapterOptions;
    serviceStarted: boolean = false;

    

    reconnectionTimeout = 1000 * 3;
    reconnecting = false;
    pool: mysql.Pool | null = null;
    timeoutID: any

    queries = []; // TODO: STORE QUERIES SENTS BEFORE THE SERVICE IS STARTED!


    static nextTransactionID = 1;
    transactions: ITransaction[] = []
    maxTransactionWaitTime = 1000 * 60 * 2; // 2 min and detelete transaction

    lastSuccessQueryTime = 0;
    pingInterval = 1000 * 60 * 5; // each 5 min

    failReportFileStream: fs.WriteStream | null = null;
    failReportFileStreamName: string | null = null;
    failReportLastAccessTime: number = 0;

    poolConnections: number = 0;
    acquiredPoolConnections: number = 0;
    // The DBService id, for alerts and stats; set by DBService.
    dbid: string | undefined;
    lastConnectionErrorAt = 0;
    lastConnectionError: string | null = null;
    // Set by finish(): the pool is closing for good, failures are expected and never recreate it.
    private closing = false;
    private recreating: Promise<boolean> | null = null;
    private timers: NodeJS.Timeout[] = [];

    statFrames: Map<number, IDBStatFrame> = new Map();

    // What the server reports for the current pool's connections (ssl set and a connection made).
    tlsStatus: { version: string, cipher: string } | null = null;

    static isLoopback(host: string | undefined): boolean {
        const h = String(host ?? "").trim().toLowerCase().replace(/^\[|\]$/g, "");
        return h === "localhost" || h === "::1" || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(h);
    }

    /**
     * The `ssl` of mysql2 for the options, null without TLS. Throws on a configuration that can't be checked: the
     * server's certificate is always verified, chain and name (mysql2 checks the name only with `verifyIdentity`,
     * and never for an IP address — after the handshake would be too late, the password is already sent).
     * Files are read on every call, so a renewed certificate is taken with the next pool.
     */
    static tlsConfig(o: Pick<DBAdapterOptions, "host" | "ssl">): { ssl: Record<string, unknown>, summary: string } | null {
        const t = o.ssl as unknown;
        if (t === undefined || t === null || t === false) return null;
        if (t !== true && (typeof t !== "object" || Array.isArray(t)))
            throw new Error(`MySQL "ssl": true, or { ca, cert, key, minVersion }`);
        const opt = (t === true ? {} : t) as IDBTlsOptions & Record<string, unknown>;
        const known = new Set(["ca", "cert", "key", "minVersion"]);
        for (const k of Object.keys(opt)) {
            if (known.has(k)) continue;
            if (k === "rejectUnauthorized" || k === "verifyIdentity")
                throw new Error(`MySQL "ssl.${k}": not an option — the server's certificate is always checked; give its CA in "ssl.ca"`);
            throw new Error(`MySQL "ssl.${k}": unknown option (ca, cert, key, minVersion)`);
        }
        if (net.isIP(String(o.host ?? "").replace(/^\[|\]$/g, "")))
            throw new Error(`MySQL "ssl" with host "${o.host}": the server's certificate is checked against a name, not an IP address — `
                + `set "host" to the name in its certificate (add it to /etc/hosts when there is no DNS name)`);
        const minVersion = opt.minVersion ?? "TLSv1.2";
        if (minVersion !== "TLSv1.2" && minVersion !== "TLSv1.3")
            throw new Error(`MySQL "ssl.minVersion": "TLSv1.2" or "TLSv1.3"`);
        if (!!opt.cert !== !!opt.key)
            throw new Error(`MySQL "ssl": "cert" and "key" go together (a client certificate)`);

        // PEM text, or an absolute path to a file holding it. Never the content in an error.
        const pem = (v: unknown, what: string): { text: string, from: string } => {
            if (typeof v !== "string" || !v.trim()) throw new Error(`MySQL "ssl.${what}": PEM text or an absolute file path`);
            if (/-----BEGIN [A-Z0-9 ]+-----/.test(v)) return { text: v, from: "inline" };
            if (!path.isAbsolute(v)) throw new Error(`MySQL "ssl.${what}": "${v}" is neither PEM nor an absolute path`);
            let text: string;
            try { text = fs.readFileSync(v, "utf-8"); }
            catch (e: any) { throw new Error(`MySQL "ssl.${what}": can't read ${v} (${e?.code ?? e?.message ?? e})`); }
            if (!/-----BEGIN [A-Z0-9 ]+-----/.test(text)) throw new Error(`MySQL "ssl.${what}": ${v} holds no PEM`);
            return { text, from: v };
        };
        const ssl: Record<string, unknown> = { minVersion, rejectUnauthorized: true, verifyIdentity: true };
        let caFrom = "Node's built-in CAs";
        if (opt.ca !== undefined) {
            const list = (Array.isArray(opt.ca) ? opt.ca : [opt.ca]).map((v, i) => pem(v, Array.isArray(opt.ca) ? `ca[${i}]` : "ca"));
            if (!list.length) throw new Error(`MySQL "ssl.ca": empty`);
            for (const [i, c] of list.entries()) {
                try { new crypto.X509Certificate(c.text); }
                catch { throw new Error(`MySQL "ssl.ca${list.length > 1 ? `[${i}]` : ""}": not a certificate (${c.from})`); }
            }
            ssl.ca = list.map(c => c.text);
            caFrom = list.map(c => c.from).join(", ");
        }
        if (opt.cert) {
            const cert = pem(opt.cert, "cert"), key = pem(opt.key, "key");
            let x509: crypto.X509Certificate, keyObject: crypto.KeyObject;
            try { x509 = new crypto.X509Certificate(cert.text); } catch { throw new Error(`MySQL "ssl.cert": not a certificate (${cert.from})`); }
            try { keyObject = crypto.createPrivateKey(key.text); }
            catch { throw new Error(`MySQL "ssl.key": not an unencrypted private key (${key.from})`); }
            if (!x509.checkPrivateKey(keyObject)) throw new Error(`MySQL "ssl": "key" does not belong to "cert"`);
            ssl.cert = cert.text;
            ssl.key = key.text;
        }
        return { ssl, summary: `TLS ${minVersion}+, server certificate checked (name and chain; CA: ${caFrom})${opt.cert ? ", client certificate" : ""}` };
    }

    constructor(options: DBAdapterOptions) {
        this.options = options;
        if (options?.maxTransactionWaitTime && options.maxTransactionWaitTime > 0)
            this.maxTransactionWaitTime = options.maxTransactionWaitTime;
    }

    escape(value: unknown): string {
        return MysqlAdapter.escapeValue(value, this.options?.timezone);
    }

    /**
     * A value as a MySQL literal — one rule for `fields`, nested fields and `DBService.escape()`. null and undefined
     * are NULL, an array is a list for `IN (…)` (each element by the same rule), any other object is its JSON as a
     * string. Never `column = value` pairs, as the driver writes an object by default: a request's { "password": 1 }
     * would turn `password = @password` into `password = `password` = 1`, true for every row.
     */
    static escapeValue(value: unknown, timezone?: string): string {
        if (value === null || value === undefined) return "NULL";
        if (value instanceof Set) value = [...value];
        if (Array.isArray(value))
            return value.map(v => Array.isArray(v) || v instanceof Set ? `(${MysqlAdapter.escapeValue(v, timezone)})` : MysqlAdapter.escapeValue(v, timezone)).join(", ");
        if (value instanceof Date)
            return mysql.escape(timezone ? MysqlAdapter.dateText(value, timezone) : value);
        if (typeof value === "object" && !(value instanceof Uint8Array))
            value = JSON.stringify(value);
        return mysql.escape(value as string, true);
    }

    /** "YYYY-MM-DD HH:MM:SS" of a date in UTC ("Z", the default), in the process's zone ("local") or at an offset ("+03:00"). */
    static dateText(date: Date, timezone = "Z"): string {
        const ms = date.getTime();
        if (Number.isNaN(ms)) throw new Error("an invalid Date can't be written to the database");
        const m = /^([+-])(\d\d):(\d\d)$/.exec(timezone);
        const offset = m ? (m[1] === "-" ? -1 : 1) * (Number(m[2]) * 60 + Number(m[3])) : timezone === "local" ? -date.getTimezoneOffset() : 0;
        const text = new Date(ms + offset * 60_000).toISOString();
        if (!/^\d{4}-/.test(text)) throw new Error("a Date outside the years 0–9999 can't be written to the database");
        return text.slice(0, 19).replace("T", " ");
    }

    /** Throws on a `timezone` MySQL and the driver would not both take the same way. */
    static checkTimezone(timezone: unknown) {
        if (timezone === undefined || timezone === "local" || timezone === "Z") return;
        if (typeof timezone !== "string" || !/^(?:[+-](?:0\d|1[0-3]):[0-5]\d|\+14:00)$/.test(timezone))
            throw new Error(`MySQL "timezone": "Z" (UTC), "local" or an offset like "+03:00"`);
    }

    // Whether the process's own zone is ever off UTC (London is, in summer).
    static processOffUtc(): boolean {
        const year = new Date().getFullYear();
        return [0, 6].some(month => new Date(year, month, 1).getTimezoneOffset() !== 0);
    }

    stat(){
        return this.statFrames
    }

    private statRetentionMs = 5 * 24 * 60 * 60 * 1000; // 5 days (matches "week" range in healthcheck aggregation)

    private getOrCreateStatSlot(date: Date = new Date()): IDBStatFrame {
        const key = parseInt(YYYYMMDDHH(date, "yyyymmddhhmm"));
        let slot = this.statFrames.get(key);
        if (slot)
            return slot;

        slot = {
            transactionsCount: 0,
            averageQueryTime: 0,
            totalQueries: 0,
            maxQueryTime: 0,
            minQueryTime: 0,
            failedQueries: 0,
            longestQueries: []
        };
        this.statFrames.set(key, slot);

        // cleanup slots older than retention window — only fires when a new slot is born
        const cutoff = parseInt(YYYYMMDDHH(new Date(date.getTime() - this.statRetentionMs), "yyyymmddhhmm"));
        for (const k of this.statFrames.keys()) {
            if (k < cutoff)
                this.statFrames.delete(k);
        }
        return slot;
    }

    collectStat(query: string, execTime: number, failed: boolean) {
        const slot = this.getOrCreateStatSlot();

        slot.totalQueries++;
        if (failed)
            slot.failedQueries++;

        // cumulative running average
        slot.averageQueryTime += (execTime - slot.averageQueryTime) / slot.totalQueries;

        if (slot.totalQueries === 1) {
            slot.maxQueryTime = execTime;
            slot.minQueryTime = execTime;
        } else {
            if (execTime > slot.maxQueryTime) slot.maxQueryTime = execTime;
            if (execTime < slot.minQueryTime) slot.minQueryTime = execTime;
        }

        // top-5 longest queries, without their values (strings and numbers become ?): the monitor shows
        // them to the `it` role, and a value can be an email, a name or an id.
        if (slot.longestQueries.length < 5 || execTime > slot.longestQueries[slot.longestQueries.length - 1].execution) {
            const safe = MonitorService.normalizeQuery(query);
            slot.longestQueries.push({ query: safe.length > 100 ? safe.substring(0, 100) : safe, execution: execTime });
            slot.longestQueries.sort((a, b) => b.execution - a.execution);
            if (slot.longestQueries.length > 5)
                slot.longestQueries.length = 5;
        }
    }

    collectTransactionStat() {
        this.getOrCreateStatSlot().transactionsCount++;
    }

    async init(): Promise<void> {

        // Create file for transaction porblem report
        if (this.options.transactionFailReportDir) {
            try {
                if (!fs.existsSync(this.options.transactionFailReportDir))
                    fs.mkdirSync(this.options.transactionFailReportDir);
            } catch (e) {
                this.options.transactionFailReportDir = undefined;
                logCrit("MysqlAdapter", "Can't create transaction fail report dir")
            }
        }

        // A TLS setting that can't work stops the start here, instead of a retry loop below.
        if (!MysqlAdapter.tlsConfig(this.options) && this.options.host && !MysqlAdapter.isLoopback(this.options.host))
            logWarn("MysqlAdapter", `MySQL at ${this.options.host} without TLS: the data crosses the network in clear, and whoever is on the path can take the password — set "ssl"`);
        MysqlAdapter.checkTimezone(this.options.timezone);
        if (!this.options.timezone && MysqlAdapter.processOffUtc())
            logWarn("MysqlAdapter", `Dates in "fields" are written in UTC but read back in the process's time zone (${Intl.DateTimeFormat().resolvedOptions().timeZone}), `
                + `so a date read back is off by the difference. Run the process with TZ=UTC, or set "timezone" ("Z" for UTC: used to write, to read and for the session, NOW() included)`);

        // setup process exit handlers interrupt (ctrl+c)
        this.serviceStarted = false;
        let poolCreated: boolean = false;
        while (!poolCreated && !this.closing) {
            poolCreated = await this.recreatePool();
            if (!poolCreated) {
                logCrit("MysqlAdapter", "Can't connect to MYSQL! Retrying in 3 seconds...")
                await new Promise((resolve) => setTimeout(resolve, 3000)) // sleep 3 seconds
            }
        }

        this.setupTimers();
    }


    poolStatus(){
        return {
            lastSuccessQueryTime:new Date(this.lastSuccessQueryTime).toISOString(),
            poolConnections:this.poolConnections,
            acquiredPoolConnections:this.acquiredPoolConnections,
            lastSuccessAt:this.lastSuccessQueryTime,
            lastConnectionErrorAt:this.lastConnectionErrorAt,
            lastConnectionError:this.lastConnectionError,
            tls:this.tlsStatus
        }
    }

    // A failure to reach the database (not a failed query): its code, or null. By the code only: the text of a query's
    // error quotes the values, and "ECONNREFUSED" in a user's comment is not a lost database.
    static connectionFailure(e: any): string | null {
        const code = String(e?.code ?? "");
        if (/^(ECONNREFUSED|ECONNRESET|ETIMEDOUT|ENOTFOUND|EHOSTUNREACH|ENETUNREACH|EAI_AGAIN|EPIPE|PROTOCOL_\w+|ER_ACCESS_DENIED_ERROR|ER_CON_COUNT_ERROR|NO_POOL)$/.test(code))
            return code;
        // The two errors mysql2 gives without a code: the connection was closed under us.
        return !code && /^Can't (?:add new command when connection is|write) in closed state$/.test(String(e?.message ?? "")) ? "CLOSED" : null;
    }

    // The pool itself is no good any more: a new one is made.
    private static poolIsDead(e: any): boolean {
        return /^(?:ECONNREFUSED|PROTOCOL_\w+|CLOSED)$/.test(MysqlAdapter.connectionFailure(e) ?? "");
    }

    private markConnectionFailure(e: any): boolean {
        const code = MysqlAdapter.connectionFailure(e);
        if (!code) return false;
        this.lastConnectionErrorAt = Date.now();
        this.lastConnectionError = code;
        return true;
    }

    /**
     * Rolls back the transactions open longer than maxTransactionWaitTime. One whose COMMIT is on its way is left to it;
     * one whose commit still waits for a query without an answer is not: it would wait forever.
     */
    async rollbackExpired(now = Date.now()) {
        for (const trx of [...this.transactions]) {
            if (trx.ending || now - trx.timestamp <= this.maxTransactionWaitTime) continue;
            logError(`Transaction ${trx.id} open longer than ${this.maxTransactionWaitTime} ms: rolled back, its connection released`);
            await this.rollbackTransaction(trx, false, true);
        }
    }

    // Resolves once `ready` holds: asked again each time a query of the transaction is answered, and at its end.
    private async until(trx: ITransaction, ready: () => boolean): Promise<void> {
        while (!ready()) await new Promise<void>(resolve => trx.waiting.push(resolve));
    }

    private changed(trx: ITransaction) {
        for (const resolve of trx.waiting.splice(0)) resolve();
    }

    isCleanupRunning = false;
    setupTimers() {


        // Handle hanging transactions
        this.timers.push(setInterval(async () => {
            if( this.isCleanupRunning){
                logError("MysqlAdapter", "Cleanup already running, skipping this iteration")
                return;
            }

            this.isCleanupRunning = true;
            try{
            await this.rollbackExpired();

            // PING SERVER
            if (this.pool && Date.now() - this.lastSuccessQueryTime > this.pingInterval) {
                for (let i = 0; i < this.options.connectionLimit; i++) {
                    this.query({ query: "SELECT 1 @NOLIMIT" })
                }
            }

            }finally{
                // Always cleared — an early exit used to leave it set, stopping cleanup for good.
                this.isCleanupRunning = false;
            }

        }, 1000 * 30))


        


        this.timers.push(setInterval(() => {
            if (!this.failReportFileStream)
                return;

            // after 15 min of inactivity, close file
            if (Date.now() - this.failReportLastAccessTime > 1000 * 60 * 15) {
                this.failReportFileStream.end();
                this.failReportFileStream = null;
            }

        }, 1000 * 60 * 5))
        for (const t of this.timers) t.unref();
    }

    /** Create connection pool. Calls made while one is being created share it; at most one per POOL_RETRY_MS. */
    recreatePool(): Promise<boolean> {
        if (this.closing) return Promise.resolve(false);
        if (!this.recreating && this.pool && Date.now() - this.poolCreatedAt < MysqlAdapter.POOL_RETRY_MS) return Promise.resolve(false);
        this.recreating ??= this.createPool().finally(() => { this.recreating = null; });
        return this.recreating;
    }

    static POOL_RETRY_MS = 5000;
    // How long a pool being closed may wait for its connections; then they are destroyed.
    static POOL_END_MS = 5000;
    private poolCreatedAt = 0;

    /**
     * Closes a pool. A connection stuck behind a query that never answers (the network to the
     * database is gone) would hold end() until the OS gives up on the socket, many minutes later:
     * after POOL_END_MS it is destroyed instead.
     */
    static endPool(pool: mysql.Pool, ms = MysqlAdapter.POOL_END_MS): Promise<void> {
        pool.removeAllListeners();
        return new Promise<void>(resolve => {
            const timer = setTimeout(() => {
                try { for (const c of (pool as any).pool?._allConnections?.toArray?.() ?? []) c.destroy(); } catch { }
                resolve();
            }, ms);
            timer.unref();
            pool.end().catch(e => logWarn("MysqlAdapter", "Closing the old pool: " + e)).finally(() => { clearTimeout(timer); resolve(); });
        });
    }

    private async createPool(): Promise<boolean> {

        let tls: ReturnType<typeof MysqlAdapter.tlsConfig>;
        try { tls = MysqlAdapter.tlsConfig(this.options); }
        catch (e: any) {
            logCrit("MysqlAdapter", `Can't connect to MySQL: ${e?.message ?? e}`);
            return false;
        }

        const opt: Record<string, unknown> = {
            host: this.options.host
            , user: this.options.user
            , password: this.options.password
            , database: this.options.database
            , port: this.options.port
            , connectionLimit: this.options.connectionLimit
            , queueLimit: this.options.queueLimit ?? 50
            // One statement per query: an injection, should there ever be one, can't add statements of its own.
            , multipleStatements: this.options.multipleStatements === true

            , enableKeepAlive: true
            , keepAliveInitialDelay: 3 * 1000
            //,maxIdle:0
            , idleTimeout: 1000 * 60 * 5
        }

        // The key and certificates stay out of the log: only where they come from.
        logDB("${MysqlAdapter.js}", "Connecting to mysql: \n " + JSON.stringify({ ...opt, password: "****", ssl: tls ? tls.summary : false }, null, "\t"))
        if (tls) opt.ssl = tls.ssl;
        // Without TLS, MySQL 8 takes the password encrypted with a key it sends itself, and mysql2 asks for that key only
        // when allowed. On this machine nobody can swap it; for another host init() has warned (its password can be taken).
        else opt.allowPublicKeyRetrieval = true;
        if (this.options.timezone) opt.timezone = this.options.timezone;
        this.tlsStatus = null;

        // The old pool closes in the background: waiting for it here would keep every query on a
        // closed pool for as long as one of its connections hangs.
        if (this.pool) {
            void MysqlAdapter.endPool(this.pool);
            this.pool = null;
        }


        // Keep alive packets should be sent
        /*enableKeepAlive: true,
        // We should start sending them early
        keepAliveInitialDelay: 3 * 1000, // 3 seconds
        // We don't want idle connections, but it's not mandatory for the fix to work, it seems
        maxIdle: 0,
        // Idle timeout much larger than keep alive delay and much smaller than MySQL's timeout setting
        idleTimeout: 5 * 60 * 1000 // 5 minutes
        */

        try {
            this.pool = mysql.createPool(opt as mysql.PoolOptions);
            this.poolCreatedAt = Date.now();
        } catch (e) {
            logCrit("MysqlAdapter", "Can't connect to MYSQL! " + e)
            return false;
        }


        // TODO watch for free pool connections
        this.poolConnections = 0;
        this.acquiredPoolConnections = 0;
        this.pool?.on('connection', (connection) => {
            logDB("MysqlAdapter", "pool -> connection created, total:" + this.poolConnections++)
        });
        this.pool?.on('acquire', (connection) => {
            this.acquiredPoolConnections++
        })
        this.pool?.on('release', (connection) => {
            this.acquiredPoolConnections--
        })
        this.pool?.on('enqueue', () => {
            logDB("MysqlAdapter", "pool -> waiting for available connection")
        })

       
        const res = await this.query({ query: "SELECT 1 @NOLIMIT" });

        if (res.error) {
            logCrit("MysqlAdapter", "pool -> check connection livenes was failed: " + res.error.message)
            return false;
        }

        if (tls) {
            // mysql2 refuses a server without TLS; what the server itself reports is the evidence it is on.
            let version = "", cipher = "";
            try {
                const [rows] = await this.pool!.query("SHOW SESSION STATUS WHERE Variable_name IN ('Ssl_version', 'Ssl_cipher')");
                for (const r of rows as any[]) {
                    if (r.Variable_name === "Ssl_version") version = String(r.Value ?? "");
                    if (r.Variable_name === "Ssl_cipher") cipher = String(r.Value ?? "");
                }
            } catch (e: any) {
                logCrit("MysqlAdapter", `Can't read the TLS status of the connection: ${e?.message ?? e}`);
                return false;
            }
            if (!version || !cipher) {
                logCrit("MysqlAdapter", "MySQL reports the connection is not encrypted although \"ssl\" is set — refusing it");
                return false;
            }
            this.tlsStatus = { version, cipher };
            logInfo("MysqlAdapter", `MySQL over ${version} (${cipher}); ${tls.summary}`);
        }

        return true;
    }


    async tBegin(): Promise<IDBResult> {
        const executionStartTime = Date.now()
        const conn = await this.getConnection();
        if (isError(conn))
            return {
                error: conn,
                execution: {
                    started_at: executionStartTime,
                    finished_at: Date.now()
                }
            }

        // find conn in transactions
        for (let i of this.transactions) {
            if (i.conn === conn) {
                logError("Selected connection is in transaction")
                return {
                    error: {
                        errno: 100005,
                        code: "CONN_IN_TRX",
                        fatal: true,
                        sql: "START TRANSACTION",
                        name: "CONN_IN_TRX",
                        message: "Selected connection already in transaction",
                        isDuplicateError: false
                    },
                    execution: {
                        started_at: executionStartTime,
                        finished_at: Date.now()
                    }
                }
            }
        }

        const trxid = MysqlAdapter.nextTransactionID++;
        if (this.options.debug)
            logDB("Begin transaction with id ", trxid)

        const result = await this.query({ query: "START TRANSACTION" }, conn)
        const trxRequest: ITransaction = {
            id: trxid,
            timestamp: Date.now(),
            conn: conn,
            queries: [],
            running: new Set(),
            waiting: []
        }

        if (result.error) {
            logCrit("Can't start transaction! " + result.error.message)
            trxRequest.queries.push({ sql: "START TRANSACTION", status: "error" })
            await this.rollbackTransaction(trxRequest)
            return result;
        }
        trxRequest.queries.push({ sql: "START TRANSACTION", status: "ok" })
        this.transactions.push(trxRequest)
        this.collectTransactionStat();
        if (this.options.debug)
            logDB("Transactions pool: ", this.transactions.map(t => "id:" + t.id + ", queries: " + t.queries.length))
        return {
            data: { transactionId: trxid },
            execution: {
                started_at: executionStartTime,
                finished_at: Date.now()
            }
        };
    }


    async tCommit(trxid: number): Promise<IDBResult> {
        const executionStartTime = Date.now()
        const trx = this.transactions.find(i => i.id === trxid);
        if (!trx) {
            return {
                error: {
                    code: "NO_TRX",
                    errno: 100004,
                    fatal: true,
                    sql: "",
                    name: "NO_TRX",
                    message: "Transaction not found",
                    isDuplicateError: false
                },
                execution: {
                    started_at: executionStartTime,
                    finished_at: Date.now()
                }
            }
        }


        if (this.options.debug)
            logDB("Commit transaction:", trx.id)

     

        if (this.options.debug)
            logDB("Transaction pool:", this.transactions)

        const err = await this.commit(trx);

        if (err)
            return {
                error: err,
                execution: {
                    started_at: executionStartTime,
                    finished_at: Date.now()
                }
            }
        return {
            data: true,
            execution: {
                started_at: executionStartTime,
                finished_at: Date.now()
            }
        }
    }

    async tRollback(trxid: number): Promise<IDBResult> {
        const executionStartTime = Date.now()
        const trx = this.transactions.find(i => i.id === trxid);
        if (!trx) {
            return {
                error: {
                    code: "NO_TRX",
                    errno: 100004,
                    fatal: true,
                    sql: "",
                    name: "NO_TRX",
                    message: "Transaction not found",
                    isDuplicateError: false
                },
                execution: {
                    started_at: executionStartTime,
                    finished_at: Date.now()
                }
            }
        }

        /*await this.rollbackTransaction(trx);
        return {
            data: true,
            execution: {
                started_at: executionStartTime,
                finished_at: Date.now()
            }
        }*/

        const err = await this.rollbackTransaction(trx);

        if (err) {
            return {
                error: err,
                execution: {
                    started_at: executionStartTime,
                    finished_at: Date.now()
                }
            };
        }

        return {
            data: true,
            execution: {
                started_at: executionStartTime,
                finished_at: Date.now()
            }
        };
    }

    async bulk(request: IDBBulkQuery): Promise<IDBResult[]> {
        const executionStartTime = Date.now()
        const results: IDBResult[] = [];
        let queries = [];

        let conn = null;
        
        if (request.queued) {
            conn = await this.getConnection();
            if (isError(conn)) {
                // Not one of them ran: a throwable item throws, as it would have on its own.
                if (request.bulk.some(i => i.throwable))
                    this.notRun({ throwable: true }, conn, executionStartTime);
                for (let i of request.bulk)
                    results.push({
                        data: null, error: conn,
                        execution: {
                            started_at: executionStartTime,
                            finished_at: Date.now()
                        }
                    })
                return results;
            }
        }

        try {
            for (let i of request.bulk) {

                // execute one by one
                if (request.queued && conn) {
                    const response = await this.query({
                        query: i.query,
                        fields: i.fields,
                        throwable: i.throwable,
                    }, conn)
                    results.push(response);
                    continue;
                }

                // execute all at once
                queries.push(this.query({
                    query: i.query,
                    fields: i.fields,
                    throwable: i.throwable,
                }))
            }

            if (queries && queries.length > 0) {
                const responses = await Promise.all(queries);
                for (let i of responses)
                    results.push(i)
            }
        } finally {
            // Also when a throwable item throws: the connection would otherwise never go back to the pool.
            if (conn) this.finalizeConnection(conn);
        }

        return results;
    }



    async getConnection(transactionId?: number): Promise<mysql.PoolConnection | IDBError> {

        // Check pool
        if (this.closing && !(transactionId && transactionId > 0)) {
            return {
                code: "POOL_CLOSED",
                errno: 100002,
                fatal: true,
                sql: "",
                name: "POOL_CLOSED",
                message: "The database pool is closed: the service is stopping",
                isDuplicateError: false
            }
        }
        if (!this.pool) {
            this.markConnectionFailure({ code: "NO_POOL" });
            logError("${MysqlAdapter.js}", "No pool created, can't execute query")
            return {
                code: "NO_POOL",
                errno: 100000,
                fatal: true,
                sql: "",
                name: "NO_POOL",
                message: "Mysql pool not created",
                isDuplicateError: false
            }
        }

        let reason = "the transaction is gone";
        try {
            // get connection
            let conn: mysql.PoolConnection | null = null
            if (transactionId && transactionId > 0) {
                conn = this.transactions.find(i => i.id === transactionId)?.conn ?? null;
                if (this.options.debug)
                    logDB("Execute query on transaction: ", conn?.threadId)
            } else
                conn = await this.acquire(this.pool);


            if (conn)
                return conn;

        } catch (e: any) {
            // A refused localhost has a code and no message, an acquire timeout a message and no code.
            reason = [e?.code, e?.message].filter(Boolean).join(" — ") || String(e);
            // recreate pool, connection error
            if (!this.closing && this.markConnectionFailure(e) && MysqlAdapter.poolIsDead(e)){
                logError("Connection looks dead, recreating pool 2")
                this.recreatePool();
            }
        }

        logCrit("MysqlAdapter", `No connection to ${this.options.host}:${this.options.port}: ${reason}`)
        return {
            code: "NO_CONN",
            errno: 100001,
            fatal: true,
            sql: "",
            name: "NO_CONN",
            message: "Mysql pool cant get connection",
            isDuplicateError: false
        }
    }

    // pool.getConnection() waits for a free connection without a limit: when every connection hangs,
    // so would every request.
    private acquire(pool: mysql.Pool): Promise<mysql.PoolConnection> {
        const ms = this.options.acquireTimeout ?? 30_000;
        const got = pool.getConnection().then(c => this.prepareSession(c));
        if (!(ms > 0)) return got;
        return new Promise((resolve, reject) => {
            let late = false;
            const timer = setTimeout(() => { late = true; reject(new Error(`ACQUIRE_TIMEOUT: no free database connection in ${ms} ms`)); }, ms);
            got.then(
                c => { clearTimeout(timer); if (late) c.release(); else resolve(c); },
                e => { clearTimeout(timer); if (!late) reject(e); });
        });
    }

    // Connections whose session is set up: once per connection, not per query.
    private sessionsReady = new WeakSet<object>();
    private sqlModeWarned = false;

    /**
     * Before a connection's first query. Values are escaped with "\\", which MySQL reads as an ordinary character when
     * sql_mode has NO_BACKSLASH_ESCAPES: a value could then close its own quotes. The server's mode is read, and that
     * one is switched off for our session. With `timezone` the session gets it too, so NOW() and TIMESTAMP columns
     * agree with the dates written and read. A connection where any of this fails is dropped, never used.
     */
    private async prepareSession(conn: mysql.PoolConnection): Promise<mysql.PoolConnection> {
        const core: object = (conn as any).connection ?? conn;
        if (this.sessionsReady.has(core)) return conn;
        try {
            const [rows] = await conn.query("SELECT @@SESSION.sql_mode AS sql_mode") as any;
            const modes = String(rows?.[0]?.sql_mode ?? "").split(",").filter(m => /^\w+$/.test(m));
            if (modes.includes("NO_BACKSLASH_ESCAPES")) {
                await conn.query(`SET SESSION sql_mode = '${modes.filter(m => m !== "NO_BACKSLASH_ESCAPES").join(",")}'`);
                if (!this.sqlModeWarned)
                    logWarn("MysqlAdapter", "The server's sql_mode has NO_BACKSLASH_ESCAPES: switched off for this service's connections, values are escaped with backslashes");
                this.sqlModeWarned = true;
            }
            const timezone = this.options.timezone;
            if (timezone && timezone !== "local")
                await conn.query(`SET SESSION time_zone = '${timezone === "Z" ? "+00:00" : timezone}'`);
        } catch (e) {
            logError("MysqlAdapter", `Can't set up a new database connection, dropping it: ${(e as any)?.message ?? e}`);
            this.destroyConnection(conn);
            throw e;
        }
        this.sessionsReady.add(core);
        return conn;
    }

    withTimeout<T>(promise: Promise<T>, ms: number,query:string): Promise<T> {
        return new Promise((resolve, reject) => {
            const timeout = setTimeout(() => {
                reject({
                    code:"TIME_OUT",
                    errno:100013,
                    sql:query,
                    name:"TIME_OUT",
                    fatal:true,
                    message:"Query timeout reached "+ms
                });
            }, ms);

            promise.then((res) => {
                clearTimeout(timeout);
                resolve(res);
            }).catch((err) => {
                clearTimeout(timeout);
                reject(err);
            });
        });
    }

  
    // A query that never reached the database (no connection, no transaction): with `throwable` it throws, like
    // one the database refused — the caller must never mistake it for done.
    private notRun(request: { throwable?: boolean, onErrorText?: string }, error: IDBError, started: number): IDBResult {
        if (request.throwable) {
            logError(`DB query not run: ${error.code} — ${error.message}`);
            throw { ...DefaultErrors.DB_ERROR, ...(request.onErrorText ? { message: request.onErrorText } : {}), stack: error };
        }
        return { data: null, error, execution: { started_at: started, finished_at: Date.now() } };
    }

    async query(request: IDBQuery, conn?: mysql.PoolConnection): Promise<IDBResult> {

        let executionStartTime = Date.now()
        const trx = request.transactionID ? this.transactions.find(i => i.id === request.transactionID) : undefined;

        let built: { query: string, shape: string };
        try { built = this.buildQuery(request); }
        catch (e) {
            // A query that can't be written has failed like any other: the rest of its transaction must not be committed.
            if (trx && (request.throwable || request.rollbackOnFail)) await this.rollbackTransaction(trx);
            throw e;
        }
        const { query, shape } = built;
        const isPing = query.trim().toLowerCase() === "select 1";
        // For the statistics: the query without the values of its fields.
        const statQuery = shape.replace(/\?+/g, "?");
        if (this.options.debug || request.debug) {
            if (!isPing)
                logDB(LogService.sanitizeSql(query))
        }

        if (request.parseQueryOnly) {
            if(conn && !request.transactionID)
                this.finalizeConnection(conn);

            
            return {
                data: [{ query }],
                error: null,
                execution: {
                    started_at: executionStartTime,
                    finished_at: Date.now()
                }
            }
        }

        // A query in a transaction that is gone (rolled back on timeout, or after a failed query) or being ended
        // must not run, and must not look like it did.
        if (request.transactionID && (!trx || trx.closing))
            return this.notRun(request, trx ? MysqlAdapter.trxClosed(trx, query) : {
                code: "NO_TRX", errno: 100004, fatal: true, sql: query, name: "NO_TRX", isDuplicateError: false,
                message: `Transaction ${request.transactionID} not found: it was rolled back (timeout or a failed query) or ended`,
            }, executionStartTime);

        // Joins its transaction within this very call, before anything is awaited: a COMMIT or ROLLBACK called next,
        // without an await in between, finds it running and waits, instead of overtaking it.
        let answered = () => { }, cut: Promise<never> | undefined;
        let doCloseConnection = false;
        if (trx) {
            const before = trx.running.size ? trx.turn : undefined;
            let pass = () => { };
            trx.turn = new Promise<void>(resolve => { pass = resolve; });
            cut = new Promise<never>((_, fail) => {
                trx.running.add(fail);
                answered = () => { trx.running.delete(fail); pass(); this.changed(trx); };
            });
            cut.catch(() => { });
            conn = trx.conn;
            if (before) {
                await Promise.race([before, cut]).catch(() => { });
                if (trx.failed || trx.done) {
                    answered();
                    return this.notRun(request, { ...MysqlAdapter.trxClosed(trx, query), message: `Transaction ${trx.id} was rolled back before this query was sent`
                        + (trx.failed ? `: one of its queries failed (${trx.failed.code})` : "") }, executionStartTime);
                }
            }
        } else if (!conn) {
            doCloseConnection = true;
            const got = await this.getConnection();
            if (isError(got))
                return this.notRun(request, got, executionStartTime);
            conn = got;
        }

        // What was sent last: after our timeout the server's own answer still comes.
        let sent: Promise<unknown> = Promise.resolve();
        try {

            // The count too: it has no LIMIT, so it is the slower one of the two.
            const limit = this.options.maxQueryTimeout ?? 0, on = conn;
            const run = (sql: string) => {
                const answer = on.query(sql);
                sent = answer;
                const inTime = limit > 0 ? this.withTimeout(answer, limit, sql) : answer;
                return cut ? Promise.race([inTime, cut]) : inTime;
            };
            const result = await run(query);

            let total = null;;
            if(request.calculateCount){

                const cres = await run(this.prepareCountQuery(query, shape));
                              
                if(cres && cres[0]){
                    // result
                    const res=cres[0];
                    if(Array.isArray(res) && res.length>0 && "count" in res[0])
                        total = res[0].count;
                    else if("count" in res)
                        total = res.count;
                }
            }

            this.lastSuccessQueryTime = +new Date()

            // IF CONNECTION NOT IN TRANSACTION!
            if (!request.transactionID && doCloseConnection)
                this.finalizeConnection(conn);

            if(trx)
                trx.queries.push({sql:LogService.sanitizeSql(query),status:"ok"})
            answered();

            const finishedAt = Date.now();
            if (!isPing) {
                S_STAT_REGISTRATE_SQL_REQUEST.invoke({success:true, query:statQuery, db:this.dbid, ms:finishedAt - executionStartTime})
                this.collectStat(statQuery, finishedAt - executionStartTime, false);
            }

            return {
                data: result[0],
                error: null,
                total: total ?? undefined,
                execution: {
                    started_at: executionStartTime,
                    finished_at: finishedAt
                }
            }

        } catch (e) {

            if (!isPing) {
                S_STAT_REGISTRATE_SQL_REQUEST.invoke({success:false, query:statQuery, db:this.dbid, ms:Date.now() - executionStartTime})
                this.collectStat(statQuery, Date.now() - executionStartTime, true);
            }

            const timedOut = (e as any)?.code === "TIME_OUT";
            const killed = timedOut ? this.killQuery(conn) : undefined;

            if (!request.transactionID && doCloseConnection) {
                // A timed-out query may still be running on this connection: back in the pool it
                // would hand the next caller a busy connection. Drop it instead.
                if (timedOut) this.destroyConnection(conn);
                else this.finalizeConnection(conn);
            }

            const error = this.createMysqlQueryError(e);
            if (!this.closing) this.markConnectionFailure(e);

            if (trx) {
                trx.queries.push({sql:LogService.sanitizeSql(query),status:error.code})

                // With `throwable` or `rollbackOnFail` the failure ends the transaction. Without them MySQL may still have
                // rolled back all of it, not only this statement: left open here, the next queries would run outside any
                // transaction, each committed at once, and the commit would "succeed". Also while a rollback is waiting:
                // the queries called before it are still to be sent.
                let ends = !!(request.throwable || request.rollbackOnFail), cause = e;
                if (timedOut) {
                    // Given up on by us, not by the server: what became of it is known only from its own answer. And once
                    // the KILL is answered too, it can't hit the next query on this connection.
                    const late = await this.withTimeout(Promise.race([Promise.all([sent.then(() => null, err => err), killed]), cut!]), MysqlAdapter.ROLLBACK_MS, "KILL QUERY")
                        .catch(() => undefined);
                    if (late) cause = late[0];
                    else { ends = true; this.destroyConnection(trx.conn); }
                }
                if (!ends && await this.serverEndedTransaction(trx, cause)) {
                    logError("MysqlAdapter", `Transaction ${trx.id} was rolled back by the server (${error.code}): its other queries and the commit get NO_TRX`);
                    ends = true;
                }
                if (ends) trx.failed ??= error;     // before the next query's turn, and for a commit that already waits
                answered();                         // before the rollback, which waits for whatever still runs
                if (ends) await this.rollbackTransaction(trx);
            }

            // recreate pool, connection error
            if (!this.closing && MysqlAdapter.poolIsDead(e)){
                logError("Connection looks dead, recreating pool 1")
                this.recreatePool();
            }

            // Skip the fail report for duplicate-key errors — they're expected business errors,
            // not transaction failures worth investigating.
            if(trx && !error.isDuplicateError)
                this.storeTransactionAsProblem(trx, "error:"+error.errno)

            if (request.throwable) {
                // The driver's message names tables, constraints and values: it goes to the log and
                // the stack (dropped in production), never into `details`, which the client gets.
                const base = error.isDuplicateError ? DefaultErrors.DB_DUPLICATE_ERROR : DefaultErrors.DB_ERROR;
                const customText = error.isDuplicateError ? request.onDuplicateErrorText : request.onErrorText;
                logError(`DB query failed: ${error.message}`);
                throw { ...base, ...(customText ? { message: customText } : {}), stack: error }
            }

            

            return {
                data: null,
                error: error,
                execution: {
                    started_at: executionStartTime,
                    finished_at: Date.now()
                }
            }
        }
    }



    // After a failed query: whether the server has ended the transaction. A deadlock always does; a lock wait timeout
    // only with innodb_rollback_on_timeout. That one, a full lock table (1206) and an interrupted query (1317) are
    // asked about: any answer of the server carries the session's status.
    private async serverEndedTransaction(trx: ITransaction, e: any): Promise<boolean> {
        const errno = Number(e?.errno);
        if (errno === 1213) return true;
        if (![1205, 1206, 1317].includes(errno)) return false;
        try {
            await this.withTimeout(trx.conn.query("DO 0"), 10_000, "DO 0");
            const status = (trx.conn as any).connection?.serverStatus;
            return typeof status === "number" && (status & 1) === 0;   // SERVER_STATUS_IN_TRANS
        } catch { return true; }
    }

    // Our timeout only stops waiting; the server keeps executing. KILL QUERY (from another
    // connection) ends the statement but keeps the connection — allowed for one's own threads. Resolves when it is
    // answered; never fails.
    async killQuery(conn: mysql.PoolConnection): Promise<void> {
        const threadId = conn?.threadId;
        if (!this.pool || !threadId) return;
        await this.pool.query("KILL QUERY " + Number(threadId)).catch(e =>
            logError("MysqlAdapter", `Can't kill timed-out query on thread ${threadId}: ${e?.message ?? e}`));
    }

    destroyConnection(conn: mysql.PoolConnection) {
        try {
            conn.removeAllListeners();
            conn.destroy();
        } catch (e) {
            logCrit("MysqlAdapter", `Can't destroy connection: ${e}`)
        }
    }

    finalizeConnection(conn: mysql.PoolConnection) {
        try {
            conn.removeAllListeners();
            conn.release();
        } catch (e) {
            logCrit("MysqlAdapter", `Can't release connection: ${e}`)
        }
    }

    // Placeholders are substituted in ONE pass over the template. Substituting field by field
    // re-scanned values already inserted, so a value containing "@otherField" (or a "$`"
    // replacement pattern) could break out of its quotes — SQL injection.
    prepareQuery(request: IDBQuery): string {
        return this.buildQuery(request).query;
    }

    /**
     * The SQL, and its `shape`: the same text, character for character, with every escaped value filled with "?".
     * Whatever is decided by reading the SQL (the default LIMIT, the count query, the statistics) reads the shape, so
     * a value can't change it: "limit" or "order by" in a user's text is not SQL.
     */
    private buildQuery(request: IDBQuery): { query: string, shape: string } {

        const template = request.query;
        const fields = request.fields;
        const values = new Map<string, string>();
        const shapes = new Map<string, string>();
        const parsedFields: { field: IDBQueryField, sql: string, shape: string }[] = [];

        if (fields) {
            for (let i in fields) {
                const name = i;
                if (name.startsWith("$__"))
                    continue;

                const raw = fields[i];
                // Options (raw SQL included) only through dbField(). Any other value is escaped, objects
                // too (stored as JSON): request data shaped like { value, system: true } must not become SQL.
                if (!isDBField(raw) && looksLikeFieldOptions(raw))
                    throw new Error(`REQ_DB field "${name}": a plain { value, … } object is not read as field options — ` +
                        `use dbField(value, { … }); to store the object as JSON, pass JSON.stringify(it)`);
                const queryField: IDBQueryField = isDBField(raw)
                    ? { ...raw }
                    : raw === undefined || raw === null
                        ? { value: null, system: true }
                        : { value: raw as any, system: false };
                if (queryField.value === undefined || queryField.value === null) {
                    queryField.value = null;
                    queryField.system = true;
                }

                // add field name
                if (!queryField.name)
                    queryField.name = name.replaceAll("`", '').replaceAll('\"', "").replaceAll('\'', "")

                const parsed = MysqlAdapter.renderField(queryField, this.options?.timezone);
                values.set(name, parsed.sql);
                shapes.set(name, parsed.shape);
                if (!queryField.name.startsWith("$__"))
                    parsedFields.push({ field: queryField, ...parsed });
            }
        }

        // Column lists are built from field names, which may come from request data — always
        // quoted, so a name can't carry SQL.
        type Parsed = typeof parsedFields[number];
        const column = (f: Parsed) => MysqlAdapter.quoteIdentifier(f.field.name ?? "");
        const macro = (name: string, build: (value: (f: Parsed) => string) => string) => {
            // A field with the same name wins, as before.
            if (values.has(name) || template.indexOf("@" + name) === -1) return;
            values.set(name, build(f => f.sql));
            shapes.set(name, build(f => f.shape));
        };
        const inserted = parsedFields.filter(f => !f.field.ignoreInInsert);

        macro("fields", () => inserted.map(column).join(","));
        if (template.indexOf("@fields") !== -1)
            macro("values", value => inserted.map(value).join(","));
        macro("insert", value => `(${inserted.map(column).join(",")}) VALUES (${inserted.map(value).join(",")})`);
        macro("onupdate", value => parsedFields.filter(f => !f.field.ignoreInUpdate).map(f => column(f) + ' = ' + value(f)).join(" , "));
        macro("onduplicate", value => parsedFields.filter(f => f.field.useInReplace).map(f => column(f) + ' = ' + value(f)).join(" , "));

        let noLimit = false;
        if (!values.has("NOLIMIT") && template.indexOf("@NOLIMIT") !== -1) {
            values.set("NOLIMIT", "");
            shapes.set("NOLIMIT", "");
            noLimit = true;
        }

        // Where the two differ, there is a value in it.
        const query = MysqlAdapter.substitute(template, values, name => values.get(name) !== shapes.get(name));
        const shape = MysqlAdapter.substitute(template, shapes);
        const at = noLimit ? null : MysqlAdapter.defaultLimitAt(shape);
        if (at === null) return { query, shape };
        const insert = (sql: string) => sql.slice(0, at) + " LIMIT 100" + sql.slice(at);
        return { query: insert(query), shape: insert(shape) };
    }

    // The locking clauses that end a SELECT. Matched against the last LOCKING_TAIL_MAX characters only.
    private static LOCKING_TAIL = (() => {
        const part = "(?:`[^`]+`|[^\\s`.,;()'\"?]+)", name = `${part}(?:\\.${part})*`;
        return new RegExp(`(?<!\\s)(?:\\s+(?:for\\s+(?:update|share)(?:\\s+of\\s+${name}(?:\\s*,\\s*${name})*)?(?:\\s+(?:nowait|skip\\s+locked))?|lock\\s+in\\s+share\\s+mode))+$`, "i");
    })();
    private static LOCKING_TAIL_MAX = 1000;

    /**
     * Where a SELECT without LIMIT gets its LIMIT 100, or null when it doesn't: before a locking clause (`FOR UPDATE`,
     * `FOR SHARE`, `LOCK IN SHARE MODE`) and a final `;`, where MySQL expects it. Which queries get it: one that starts
     * with "select" and whose own text holds no "limit" (so `credit_limit` still counts as one) — changing that would
     * cut results short. A value never counts: the text here is the query's shape.
     */
    static defaultLimitAt(shape: string): number | null {
        if (!/^select/i.test(shape) || /limit/i.test(shape)) return null;
        let end = shape.length;
        while (end > 0 && /\s/.test(shape[end - 1])) end--;
        if (shape[end - 1] === ";") while (end > 0 && /[\s;]/.test(shape[end - 1])) end--;
        else end = shape.length;
        let last = end;
        while (last > 0 && /\s/.test(shape[last - 1])) last--;
        const from = Math.max(0, last - MysqlAdapter.LOCKING_TAIL_MAX);
        const tail = MysqlAdapter.LOCKING_TAIL.exec(shape.slice(from, last));
        return tail ? from + tail.index : end;
    }

    // Replaces every @name of `values` in a single pass: inserted text is never scanned again,
    // and the replacement is a function, so "$&", "$`" and the like in a value stay literal.
    // `escaped`: which of them hold an escaped value. Those are refused where their own quotes don't protect them.
    static substitute(text: string, values: Map<string, string>, escaped?: (name: string) => boolean): string {
        if (values.size === 0) return text;
        const names = [...values.keys()]
            .sort((a, b) => b.length - a.length)
            .map(n => n.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
        const regex = new RegExp("@(" + names.join("|") + ")(?=\\b|\\s|,|\\)|$)", "g");
        const context = sqlContext(text);
        return text.replace(regex, (match, name, at) => {
            const value = values.get(name) ?? match;
            if (escaped?.(name)) MysqlAdapter.checkPlace(text, name, value, context(at));
            return value;
        });
    }

    // An escaped text brings its quotes. Between quotes in the query it would close them, and the rest of it would be
    // SQL: `id = '@id'` works with 5, and finds every row with " OR 1=1 -- ". The same with "*/" in a comment, which
    // nobody notices: the condition is commented out, its value still goes in. A number has nothing to close.
    private static checkPlace(text: string, name: string, value: string, context: string) {
        if (!value.includes("'")) return;
        const problem = context === "'" ? `stands inside quotes: remove them, a value brings its own; for LIKE write CONCAT('%', @${name}, '%')`
            : context === "`" ? "stands inside the name of a column or a table, and a value can't be a part of it: choose the name in your code"
            : context === "/*" && value.includes("*/") ? "stands in a comment, and its value would end the comment: take it out"
            : null;
        if (problem) throw new Error(`REQ_DB: "@${name}" ${problem}. Query: ${LogService.sanitizeSql(text, 200)}`);
    }

    static quoteIdentifier(name: string): string {
        return "`" + String(name).replaceAll("`", "") + "`";
    }

    static safeReplace(query:string, key:string, value:string):string{
        const name = key.startsWith("@") ? key.substring(1) : key;
        return MysqlAdapter.substitute(query, new Map([[name, value]]));
    }


    /** Prepare field value. A Date is written in `timezone`, by default in UTC; to the second. */
    static prepareQueryFieldValue(field: IDBQueryField, timezone?: string): string | number | boolean | null | undefined {
        let value = field.value;
        let system = field.system;

        if (value === null || value === undefined){
            field.__parsedValue="NULL"
            return "NULL"
        }

        // Before the generic object→JSON branch below, otherwise a Date is JSON.stringify'd into an ISO string
        // instead of a MySQL DATETIME.
        if (value instanceof Date) {
            value = mysql.escape(MysqlAdapter.dateText(value, timezone));
        }
        else {
            if (!system && typeof value === "object") {
                try {
                    value = JSON.stringify(value)
                } catch (e: any) {
                    // Nothing in its place: the row would look written, and the data would be gone.
                    throw new Error(`REQ_DB field "${field.name}" can't be stored as JSON: ${e?.message ?? e}`);
                }
            }

            if (!system && typeof value === "string") {
                value = mysql.escape(value)
            }

            if (typeof value === "boolean")
                value = value ? 1 : 0;
        }

        // Nested fields fill a raw SQL fragment (system: true). An escaped value is already a quoted
        // literal: an escaped nested value put inside it would close the quotes.
        if(system && field.fields && typeof field.fields ==="object" && value && typeof value==="string" && value.indexOf("@")!==-1){
            // setup field in value — one pass, same reason as in prepareQuery
            const nested = new Map<string, string>();
            // Every key, 0 / "" / false / null included: skipping them left "@key" in the SQL.
            for(let key in field.fields)
                nested.set(key, MysqlAdapter.escapeValue(field.fields[key], timezone));
            value = MysqlAdapter.substitute(value, nested, () => true);
        }

        field.__parsedValue = value;

        if(field.__parsedValue===null || field.__parsedValue===undefined){
            field.__parsedValue="NULL"
            value = field.__parsedValue
        }

        return value as any;
    }

    // A field's SQL and its shape (see buildQuery): an escaped value is all "?", SQL from the code (system) stays, with
    // the values nested in it as "?".
    private static renderField(field: IDBQueryField, timezone?: string): { sql: string, shape: string } {
        const sql = MysqlAdapter.prepareQueryFieldValue(field, timezone) + "";
        if (!field.system) return { sql, shape: "?".repeat(sql.length) };
        if (!field.fields || typeof field.value !== "string") return { sql, shape: sql };
        const nested = new Map<string, string>();
        for (const key in field.fields)
            nested.set(key, "?".repeat(MysqlAdapter.escapeValue(field.fields[key], timezone).length));
        return { sql, shape: MysqlAdapter.substitute(field.value, nested) };
    }


    // `shape`: the query with its values blanked out (see buildQuery), so that "order by" in a value isn't cut.
    prepareCountQuery(query: string, shape: string = query): string {
        // 1. Очищаем запрос от частей, которые не влияют на количество строк,
        // но замедляют выполнение или могут вызвать ошибки в подзапросе.
        // Удаляем ORDER BY и всё после него, затем LIMIT и OFFSET
        const orderBy = /ORDER\s+BY\s/i.exec(shape);
        const end = orderBy ? orderBy.index : query.length;
        const limit = /\bLIMIT\s+(?:\d+|\?+)(?:\s*,\s*(?:\d+|\?+)|\s+OFFSET\s+(?:\d+|\?+))?/i.exec(shape.slice(0, end));
        const cleanQuery = (limit ? query.slice(0, limit.index) + query.slice(limit.index + limit[0].length, end) : query.slice(0, end)).trim();

        // 2. Оборачиваем очищенный запрос в подзапрос.
        // Это универсальный способ: он корректно считает строки даже если есть GROUP BY.
        return `SELECT COUNT(1) AS \`count\` FROM (${cleanQuery}) AS \`temp_count_table\``;
    }


    // TRANSACTIONS
    // A transaction already being committed or rolled back: the caller didn't end it, so it can't count on it.
    static trxClosed(trx: ITransaction, sql: string): IDBError {
        return { code: "NO_TRX", errno: 100004, fatal: true, sql, name: "NO_TRX", isDuplicateError: false,
            message: `Transaction ${trx.id} is already being ended (rolled back on timeout, or committed)` };
    }

    // Waits for the queries called before it. Queries called after it get NO_TRX.
    async commit(trx: ITransaction): Promise<IDBError | null> {
        if (trx.closing) return MysqlAdapter.trxClosed(trx, "COMMIT");
        trx.closing = true;
        // Only when there is something to wait for: otherwise COMMIT goes out within this call, before anyone can step in.
        if (trx.running.size) await this.until(trx, () => !trx.running.size || !!trx.ending);
        if (trx.ending) return MysqlAdapter.trxClosed(trx, "COMMIT");   // the timeout timer took it over
        if (trx.failed) {
            const { code } = trx.failed;
            await this.rollbackTransaction(trx, false, true);
            return { ...MysqlAdapter.trxClosed(trx, "COMMIT"), message: `Transaction ${trx.id} was rolled back, not committed: one of its queries failed (${code})` };
        }
        trx.ending = true;
        try {
            await trx.conn.commit();
        } catch (e) {
            const err = this.createMysqlQueryError(e);
            trx.queries.push({sql:"COMMIT",status:err.code})
            await this.rollbackTransaction(trx, false, true);
            return err;
        }
        trx.queries.push({sql:"COMMIT",status:"ok"})
        trx.done = true;
        trx.conn.removeAllListeners();
        trx.conn.release();
        this.transactions = this.transactions.filter(i => i.id !== trx.id);
        this.changed(trx);
        return null;
    }

    // How long a rollback may take, the queries it waits for included; then the connection is destroyed, which ends the
    // transaction on the server too.
    static ROLLBACK_MS = 10_000;

    // `internal`: called by whoever ends the transaction instead of its commit — a commit that failed or can't be made,
    // the timeout timer — although it is marked as closing.
    async rollbackTransaction(trx: ITransaction, donNotRemove?: boolean, internal = false): Promise<IDBError | null> {
        let err = null;
        if(!trx){
            logCrit("MysqlAdapter", "Can't rollback transaction, trx is null")
            return this.createMysqlQueryError(new Error("Transaction is null"));
        }
        // Its connection is released once, by whoever ended it first.
        if (trx.done) {
            this.transactions = this.transactions.filter(i => i.id !== trx.id);
            return null;
        }
        if (trx.closing && !internal) return MysqlAdapter.trxClosed(trx, "ROLLBACK");
        trx.closing = trx.ending = true;
        this.changed(trx);
        try {
            logDB("Rollback started", trx.conn.threadId)
            // A connection that hangs would hold the cleanup timer, and everything after it, forever.
            const deadline = Date.now() + MysqlAdapter.ROLLBACK_MS;
            if (trx.running.size) await this.withTimeout(this.until(trx, () => !trx.running.size), MysqlAdapter.ROLLBACK_MS, "ROLLBACK");
            await this.withTimeout(trx.conn.rollback(), Math.max(deadline - Date.now(), MysqlAdapter.ROLLBACK_MS / 10), "ROLLBACK");
            trx.done = true;
            trx.conn.removeAllListeners();
            trx.conn.release();
            logDB("Rollback connection released", trx.conn.threadId)
            // Always out of the list (donNotRemove is ignored): an ended transaction left there would never go.
            this.transactions = this.transactions.filter(i => i.id !== trx.id);
            if (this.options.debug)
                logDB("Rollback complete", trx.conn.threadId)
            trx.queries.push({sql:"ROLLBACK",status:"ok"})
        } catch (e) {
            logCrit("MysqlAdapter", "Can't rollback transaction", trx.queries)
            err = this.createMysqlQueryError(e);
            trx.queries.push({sql:"ROLLBACK",status:"fail"})

            // Closing the connection doesn't end the query it hangs on: the server would finish it first, and hold the
            // transaction's locks until then.
            if (err.code === "TIME_OUT") void this.killQuery(trx.conn);

            //remove transaction from list, because connection is broken
            trx.done = true;
            try{
             trx.conn.destroy();
            }catch(e){logCrit("MysqlAdapter", "Can't destroy broken connection", e);}
            this.transactions = this.transactions.filter(i => i.id !== trx.id);
            // The driver never answers what still waits on a destroyed connection.
            for (const fail of [...trx.running])
                fail({ ...MysqlAdapter.trxClosed(trx, ""), message: `Transaction ${trx.id} was rolled back while this query waited for the database` });
        }

        this.changed(trx);
        return err;
    }


    /**
     * Finish service
     * /
    async finish() {
        logInfo("Finishing mysql service")
        for (let i of this.transactions)
            await this.rollbackTransaction(i);

        if (this.pool) {
            try { await this.pool.end(); } catch (e) {
                logCrit("MysqlAdapter", "Can't close MYSQL pool!")
            }
        }

        if (this.failReportFileStream)
            this.failReportFileStream.end();
        this.failReportFileStream = null;
    }*/

    async finish() {
        logInfo("Finishing mysql service");
        this.closing = true;
        for (const t of this.timers) clearInterval(t);
        this.timers = [];
        // A pool being created now would be left open: wait for it, then close it with the rest.
        await this.recreating?.catch(() => false);

        // All at once, each on its own connection. A commit called before the stop is carried out, if the database answers.
        await Promise.all(this.transactions.map(trx => trx.closing
            ? this.withTimeout(this.until(trx, () => !!trx.done), MysqlAdapter.POOL_END_MS, "COMMIT").catch(() => { })
            : this.rollbackTransaction(trx)));

        const pool = this.pool;
        this.pool = null;
        if (pool) await MysqlAdapter.endPool(pool);

        if (this.failReportFileStream)
            this.failReportFileStream.end();

        this.failReportFileStream = null;
    }

    createMysqlQueryError(err: any, throwable?: boolean): IDBError {
        if (err && typeof err === "object" && "code" in err && "errno" in err && "sql" in err && "name" in err && "message" in err) {
            return {
                code: err.code,
                errno: err.errno,
                sql: err.sql,
                name: err.name,
                message: err.message,
                fatal: err.fatal && typeof err.fatal==="boolean"?err.fatal:false,
                isDuplicateError: err.code.toLowerCase().indexOf("dup_entry") !== -1
            }
        } else {
            return {
                code: "QUERY_ERR",
                errno: 100002,
                fatal: true,
                sql: "no query",
                name: "QUERY_ERR",
                message: "Error: " + (err instanceof Error ? err.message : String(err ?? "")),
                isDuplicateError: false
            }
        }
    }

    async storeTransactionAsProblem(trx: ITransaction, message: string) {

        if (!this.options.transactionFailReport && !this.options.transactionFailReportDir) {
            logCrit("MysqlAdapter", "Can't report failed transaction, no report function: transactionFailReport in options, and transactionFailReportDir isnt set")
            return;
        }

        if (this.options.transactionFailReportDir) {
            const yyymmdd = new Date().toISOString().substring(0, 10).replaceAll("-", "");

            //store transaction
            const date = new Date();
            const file = path.resolve(this.options.transactionFailReportDir, yyymmdd + ".json");

            // Date rolled over (or file path changed) — close the old stream
            if (this.failReportFileStream && this.failReportFileStreamName !== file) {
                try { this.failReportFileStream.end(); } catch {}
                this.failReportFileStream = null;
                this.failReportFileStreamName = null;
            }

            if (this.options.debug)
                logDB("Store transaction fail report: ", file, trx.queries, message)

            if (!this.failReportFileStream) {
                const stream = fs.createWriteStream(file, { flags: 'a' });
                // createWriteStream is lazy — open errors (EACCES, ENOENT, ...) arrive via the 'error'
                // event, NOT via the write() callback. Without a listener, Node treats it as uncaught
                // and kills the process. Attach the listener before the first write.
                stream.on('error', (err) => {
                    logCrit("MysqlAdapter", "Transaction fail report stream error: " + (err as Error).message);
                    if (this.failReportFileStream === stream) {
                        this.failReportFileStream = null;
                        this.failReportFileStreamName = null;
                    }
                });
                this.failReportFileStream = stream;
                this.failReportFileStreamName = file;
            }

            this.failReportFileStream.write(JSON.stringify({ queries: trx.queries, time: trx.timestamp, date, message }) + "\n}EOB{\n", err => {
                if (err)
                    logCrit("MysqlAdapter", "Can't write to transaction fail report file: " + err.message)
                else
                    logDB("MysqlAdapter", "Transaction fail report stored")
            });

            this.failReportLastAccessTime = Date.now();

        }


        if (this.options.transactionFailReport)
            this.options.transactionFailReport(trx, message);
    }


}

export function isError(obj: any): obj is IDBError {
    return obj && "code" in obj && "errno" in obj && "name" in obj && "message" in obj;
}
