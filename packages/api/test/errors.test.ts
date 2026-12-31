import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "child_process";
import path from "path";
import { promisify } from "util";
import { BaseEndpoint } from "../src/apiServer/BaseEndpoint";
import { IResponse } from "../src/apiServer/structures/Interfaces";
import DefaultErrors, { ErrorUtils } from "../src/apiServer/structures/DefaultErrors";
import { startApi, exitWhenDone, waitFor } from "./helpers";

exitWhenDone();

const cycle: any = { id: 1 };
cycle.self = cycle;
const SHARED = Object.freeze({ data: "same for everyone" });

class Failing extends BaseEndpoint {
    constructor() {
        super("fail");
        this.registerEndpoints([
            { endpoint: "throw", handler: async (): Promise<IResponse> => { throw new Error("SELECT * FROM cards WHERE pan='4111…'"); } },
            { endpoint: "db", handler: async (): Promise<IResponse> => { throw { code: "ER_NO_SUCH_TABLE", errno: 1146, name: "Error", message: "Table 'pay.secret_table' doesn't exist" }; } },
            { endpoint: "ierror", handler: async (): Promise<IResponse> => { throw { ...DefaultErrors.FORBIDDEN, details: "not yours", stack: [{ code: 1, message: "http://10.0.0.5:9000/internal" }] }; } },
            { endpoint: "returned", handler: async (): Promise<IResponse> => ({ error: { ...DefaultErrors.EXTERNAL_SERVICE_ERROR, stack: ["https://ledger.internal/api"] as any } }) },
            { endpoint: "refund", handler: async (): Promise<IResponse> => ({ data: "refunded" }),
              validationModel: { orderId: 0, reason: "", $__reason_values: ["duplicate", "fraud"] } },
            { endpoint: "form", handler: async (): Promise<IResponse> => ({ data: "saved" }), validationDetails: true,
              validationModel: { email: "" } },
            // Exceptions with a numeric `code` that nobody meant for the client.
            { endpoint: "command", handler: async (): Promise<IResponse> => { await promisify(execFile)(process.execPath, ["-e", "process.exit(3)", "--token=hunter2"]); return { data: "never" }; } },
            { endpoint: "aborted", handler: async (): Promise<IResponse> => { throw new DOMException("no answer from http://10.0.0.5:9000/internal", "AbortError"); } },
            { endpoint: "custom", handler: async (): Promise<IResponse> => { throw Object.assign(new Error("Not enough money"), { code: 1204, httpStatus: 402, details: { needed: 5 }, query: "UPDATE wallet" }); } },
            // Responses that can't be sent.
            { endpoint: "nothing", handler: async (): Promise<IResponse> => undefined as any },
            { endpoint: "text", handler: async (): Promise<IResponse> => "done" as any },
            { endpoint: "bigint", handler: async (): Promise<IResponse> => ({ data: { id: 10n }, headers: { "X-Secret-Report": "1" } }) },
            { endpoint: "cycle", handler: async (): Promise<IResponse> => ({ data: cycle }) },
            { endpoint: "badheader", handler: async (): Promise<IResponse> => ({ data: "x", headers: { "X-Name": "a\r\nSet-Cookie: b=1" } }) },
            { endpoint: "shared", handler: async (): Promise<IResponse> => SHARED },
            { endpoint: "item/:id", handler: async (req): Promise<IResponse> => ({ data: req.params.id }) },
            { endpoint: "methods", handler: { POST: { controller: async (): Promise<IResponse> => ({ data: "ok" }), validationModel: { name: "" }, validationDetails: true } } },
        ]);
    }
}

const PORT = 18811;
const ready = startApi(PORT, [], { endpoints: [new Failing()], jsonLimit: "10kb" });   // production: NODE_ENV is not "development"
const get = async (ep: string) => { const r = await fetch(`http://localhost:${PORT}/api/fail/${ep}`); return { status: r.status, body: await r.json() as any }; };

test("an unexpected exception: 500 with a generic message, the cause stays in the log", async () => {
    const api = await ready;
    const r = await get("throw");
    assert.equal(r.status, 500);
    assert.equal(r.body.error.code, DefaultErrors.INTERNAL_SERVER_ERROR.code);
    assert.equal(r.body.error.details, undefined);
    assert.ok(!JSON.stringify(r.body).includes("cards"));
    assert.ok(api.logs.some(l => l.text.includes("SELECT * FROM cards")));
});

test("a database failure does not show the database's message", async () => {
    await ready;
    const r = await get("db");
    assert.equal(r.body.error.code, DefaultErrors.DB_ERROR.code);
    assert.ok(!JSON.stringify(r.body).includes("secret_table"));
});

test("an IError thrown on purpose goes out, without its stack", async () => {
    await ready;
    const thrown = await get("ierror");
    assert.equal(thrown.status, 403);
    assert.equal(thrown.body.error.details, "not yours");
    assert.equal(thrown.body.error.stack, undefined);
    const returned = await get("returned");
    assert.equal(returned.body.error.code, DefaultErrors.EXTERNAL_SERVICE_ERROR.code);
    assert.equal(returned.body.error.stack, undefined);
});

test("an exception that happens to have a numeric code is still an exception: its message is for the log", async () => {
    const api = await ready;
    for (const [ep, leak] of [["command", "hunter2"], ["aborted", "10.0.0.5"]]) {
        const r = await get(ep);
        assert.equal(r.status, 500, ep);
        assert.equal(r.body.error.code, DefaultErrors.INTERNAL_SERVER_ERROR.code);
        assert.ok(!JSON.stringify(r.body).includes(leak), `${ep}: ${JSON.stringify(r.body)}`);
    }
    assert.ok(api.logs.some(l => l.text.includes("10.0.0.5:9000")), "the cause is in the log");
    assert.equal(ErrorUtils.isError(Object.assign(new Error("x"), { code: 3 })), false);
    assert.equal(ErrorUtils.isError({ code: 3, message: "x" }), true, "an object made to be an answer");
});

test("an exception with an HTTP status of its own is an answer, with its message and nothing else of it", async () => {
    await ready;
    const r = await get("custom");
    assert.equal(r.status, 402);
    assert.deepEqual(r.body.error, { code: 1204, message: "Not enough money", httpStatus: 402, details: { needed: 5 } });
});

test("a response that is missing or can't be sent: 500 at once, not a request that hangs", async () => {
    const api = await ready;
    for (const ep of ["nothing", "text", "bigint", "cycle", "badheader"]) {
        const r = await fetch(`http://localhost:${PORT}/api/fail/${ep}`, { signal: AbortSignal.timeout(3000) });
        const body: any = await r.json();
        assert.equal(r.status, 500, ep);
        assert.equal(body.error.code, DefaultErrors.INTERNAL_SERVER_ERROR.code, ep);
        assert.equal(r.headers.get("x-secret-report"), null, "the handler's headers don't go out with the error");
        assert.equal(r.headers.get("set-cookie"), null);
        assert.ok(api.logs.some(l => l.level === 50 && l.text.includes(`/api/fail/${ep}`)), `${ep} is in the log`);
    }
});

test("the same response object may be returned to every request", async () => {
    await ready;
    const [a, b] = await Promise.all([get("shared"), get("shared")]);
    assert.deepEqual([a.body.data, b.body.data], ["same for everyone", "same for everyone"]);
    assert.notEqual(a.body.traceId, b.body.traceId);
    assert.deepEqual(Object.keys(SHARED), ["data"]);
});

test("what fails before a handler is JSON too: a broken path, a body over the limit, a broken body", async () => {
    await ready;
    const answer = async (path: string, body?: string) => {
        const r = await fetch(`http://localhost:${PORT}${path}`, body === undefined ? {} : { method: "POST", headers: { "content-type": "application/json" }, body });
        const text = await r.text();
        assert.match(String(r.headers.get("content-type")), /application\/json/, text);
        assert.ok(!text.includes("node_modules") && !text.includes("at "), text);
        return { status: r.status, body: JSON.parse(text) };
    };
    assert.equal((await answer("/api/fail/item/%D1%8F")).body.data, "я");
    const path = await answer("/api/fail/item/%E0%A4%A");
    assert.deepEqual([path.status, path.body.error.code], [400, DefaultErrors.BAD_REQUEST.code]);
    const large = await answer("/api/fail/form", JSON.stringify({ email: "x".repeat(11_000) }));
    assert.equal(large.status, 413);
    assert.equal(large.body.error.message, "Request body is too large");
    assert.equal(large.body.httpStatus, 413, "the body names the status it came with");
    const broken = await answer("/api/fail/form", "{\"email\": ");
    assert.deepEqual([broken.status, broken.body.error.code], [400, DefaultErrors.JSON_MALFORMED.code]);
});

test("a service without an interceptor says at the start what anyone may call", async () => {
    const api = await ready;
    const warned = api.logs.filter(l => l.text.includes("No interceptor"));
    assert.equal(warned.length, 1);
    assert.match(warned[0].text, /\/api\/fail\/throw/);
});

test("the same warning is seen where the log has no output yet, and only once where it has one", async () => {
    const lib = JSON.stringify(path.resolve(__dirname, "../src/index.js"));
    const start = async (port: number, logs: string) => (await promisify(execFile)(process.execPath, ["-e", `
        const { APIService, Initializer, BaseEndpoint, LogService, getDefaultOptions, getDefaultLogOptions, logLine } = require(${lib});
        const handler = async () => ({ data: [] });
        class Orders extends BaseEndpoint { constructor() { super("orders"); this.registerEndpoints([
            { endpoint: "list", handler },
            { endpoint: "mixed", ignoreInterceptor: true, handler: { GET: handler, POST: { controller: handler, ignoreInterceptor: false } } },
            { endpoint: "public", ignoreInterceptor: true, handler: { GET: handler } },
        ]); } }
        Initializer([${logs} new APIService(getDefaultOptions({ port: ${port}, host: "127.0.0.1", endpoints: [new Orders()] }))]).then(() => process.exit(0));
    `], { env: { ...process.env, NODE_OPTIONS: "" } }));
    const [none, memory, printed] = await Promise.all([
        start(18821, ""),
        start(18822, "new LogService(getDefaultLogOptions()),"),
        start(18823, "new LogService({ ...getDefaultLogOptions(), output: item => console.log(logLine(item)) }),"),
    ]);
    // Only what nobody meant to be public, down to the method.
    for (const r of [none, memory]) assert.match(r.stderr, /No interceptor: anyone may call \S*\/orders\/list, \S*\/orders\/mixed \(POST\)\. Set/);
    assert.ok(!printed.stderr.includes("No interceptor"), printed.stderr);
    assert.equal(printed.stdout.split("No interceptor").length, 2, printed.stdout);
});

const post = async (ep: string, body: unknown) => {
    const r = await fetch(`http://localhost:${PORT}/api/fail/${ep}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    return { status: r.status, body: await r.json() as any };
};

test("validation: a stranger learns only that the request is invalid; the reason is in the log", async () => {
    const api = await ready;
    const r = await post("refund", { orderId: 1, reason: "other" });
    assert.equal(r.status, 400);
    assert.equal(r.body.error.code, DefaultErrors.WRONG_PARAMS.code);
    assert.equal(r.body.error.details, "invalid request");
    for (const leak of ["duplicate", "fraud", "reason", "orderId"]) assert.ok(!JSON.stringify(r.body).includes(leak), leak);
    await waitFor(() => api.logs.some(l => l.text.includes("/api/fail/refund: invalid request") && l.text.includes("'reason'")));
    assert.equal((await post("refund", { orderId: 1, reason: "fraud" })).body.data, "refunded");
});

test("validation: validationDetails shows the report, on the endpoint or on a method", async () => {
    await ready;
    assert.deepEqual((await post("form", {})).body.error.details, ["no field 'email'"]);
    assert.deepEqual((await post("methods", {})).body.error.details, ["no field 'name'"]);
});

test("validationModel=1 no longer returns the model, and the handler is not skipped", async () => {
    await ready;
    const r = await post("refund", { validationModel: "1" });
    assert.equal(r.status, 400);
    assert.ok(!JSON.stringify(r.body).includes("$__reason_values"));
    assert.equal((await post("refund", { orderId: 1, reason: "fraud", validationModel: "1" })).body.data, "refunded");
});
