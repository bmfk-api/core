import { test } from "node:test";
import assert from "node:assert/strict";
import { startApi, exitWhenDone } from "./helpers";
import { BaseEndpoint, routeOption } from "../src/apiServer/BaseEndpoint";
import { REQ_HTTP_LOG } from "../src/apiServer/APIService";
import { REQ_DOC } from "../src/apiServer/DocumentService";
import { InterceptorPayAuth } from "../src/apiServer/interceptors/InterceptorPayAuth";
import DefaultErrors from "../src/apiServer/structures/DefaultErrors";
import { IRequest, IResponse } from "../src/apiServer/structures/Interfaces";

exitWhenDone();

// What a handler is given, sent back: the test sees what got past the checks.
const seen = async (req: IRequest): Promise<IResponse> => ({ data: { data: req.data, caller: req.interceptorResult ?? null } });

const refund = { orderId: 0, $__orderId_min: 1, reason: "", $__reason_max: 10 };

class Orders extends BaseEndpoint {
    constructor() {
        super("orders");
        this.registerEndpoints([
            // The same model for a route, whichever way its handler is written.
            { endpoint: "plain", validationModel: refund, handler: seen },
            { endpoint: "forms", validationModel: refund, handler: { PUT: seen, POST: { controller: seen } } },
            { endpoint: "models", validationModel: refund, validationDetails: true, handler: {
                POST: { controller: seen, validationModel: { note: "" } },
                PUT: { controller: seen, validationDetails: false },
                PATCH: { controller: seen, validationModel: undefined },
                DELETE: { controller: seen, validationModel: null },                    // no body to check
            } },
            { endpoint: "open", ignoreInterceptor: true, handler: {
                GET: seen,
                POST: { controller: seen, ignoreInterceptor: false },
                PUT: { controller: seen, ignoreInterceptor: undefined },
            } },
            { endpoint: "closed", handler: { GET: { controller: seen, ignoreInterceptor: true }, POST: { controller: seen }, PUT: seen } },
            { endpoint: "soft", allowInterceptorError: true, handler: { GET: seen, POST: { controller: seen, allowInterceptorError: false } } },
            { endpoint: "roles", internalCallParams: "user", handler: {
                GET: seen,
                POST: { controller: seen, internalCallParams: "admin" },
                PUT: { controller: seen },
            } },
            { endpoint: "stream", ignoreInterceptor: true, asStream: true, handler: {
                GET: async (req: IRequest) => { req.stream!.push("chunk"); req.endStream!(); return { data: null }; },
                POST: { controller: seen, asStream: false },
            } },
            { endpoint: "files", ignoreInterceptor: true, uploads: { maxFiles: 1 }, handler: {
                POST: { controller: async (req: IRequest) => ({ data: Object.keys(req.files ?? {}) }) },
                PUT: { controller: seen, uploads: null },
            } },
            { endpoint: "quiet", ignoreInterceptor: true, ignoreHttpLogging: true, handler: { GET: seen, POST: { controller: seen, ignoreHttpLogging: false } } },
            { endpoint: "loud", ignoreInterceptor: true, handler: { GET: seen, POST: { controller: seen, ignoreHttpLogging: true } } },
            { endpoint: "hidden", ignoreInDocumentation: true, handler: { GET: seen, POST: { controller: seen, ignoreInDocumentation: false } } },
            { endpoint: "allhidden", handler: { GET: { controller: seen, ignoreInDocumentation: true } } },
        ]);
    }
}

const PORT = 18863;
const orders = new Orders();
const ready = startApi(PORT, [], {
    endpoints: [orders],
    interceptor: {
        async intercept(req, role) {
            const key = req.headers.authorization;
            if (!key) return { ...DefaultErrors.UNAUTHORIZED };
            if (role && key !== role && key !== "admin") return { ...DefaultErrors.FORBIDDEN };
            return { key, asked: role ?? null };
        },
    },
});

async function call(method: string, ep: string, body?: unknown, key: string | null = "user") {
    await ready;
    const r = await fetch(`http://localhost:${PORT}/api/orders/${ep}`, {
        method, headers: { "content-type": "application/json", ...(key ? { authorization: key } : {}) },
        body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await r.text();
    let json: any = null;
    try { json = JSON.parse(text); } catch { /* a stream */ }
    return { status: r.status, text, data: json?.data?.data, caller: json?.data?.caller, error: json?.error };
}

test("the route's model checks every form of its handler, { controller } included", async () => {
    for (const [method, ep] of [["POST", "plain"], ["PUT", "forms"], ["POST", "forms"]]) {
        const at = `${method} ${ep}`;
        assert.equal((await call(method, ep, { orderId: "x", reason: "" })).status, 400, at);
        assert.equal((await call(method, ep, { orderId: 0, reason: "" })).status, 400, at + ": min");
        assert.equal((await call(method, ep, { orderId: 1, reason: "much too long" })).status, 400, at + ": max");
        const good = await call(method, ep, { orderId: 1, reason: "late", admin: true });
        assert.equal(good.status, 200, at);
        assert.deepEqual(good.data, { orderId: 1, reason: "late" }, at + ": a field outside the model doesn't pass");
    }
});

test("a method's own model wins; undefined is the route's; null is none", async () => {
    assert.deepEqual((await call("POST", "models", { note: "n", orderId: 1 })).data, { note: "n" });
    assert.equal((await call("POST", "models", { orderId: 1, reason: "" })).status, 400);
    assert.equal((await call("PATCH", "models", {})).status, 400);
    assert.deepEqual((await call("DELETE", "models", { any: 1 })).data, { any: 1 });
    // validationDetails: the route's true for POST, the method's own false for PUT.
    assert.match(JSON.stringify((await call("POST", "models", {})).error.details), /note/);
    assert.equal((await call("PUT", "models", {})).error.details, "invalid request");
});

test("ignoreInterceptor: false on a method closes it on a public route", async () => {
    assert.equal((await call("GET", "open", undefined, null)).status, 200);
    assert.equal((await call("PUT", "open", {}, null)).status, 200);
    assert.equal((await call("POST", "open", {}, null)).status, 401);
    assert.equal((await call("POST", "open", {})).caller.key, "user");
    // And the other way round, as before.
    assert.equal((await call("GET", "closed", undefined, null)).status, 200);
    for (const method of ["POST", "PUT"]) assert.equal((await call(method, "closed", {}, null)).status, 401, method);
});

test("allowInterceptorError: false on a method refuses where the route lets the handler decide", async () => {
    const soft = await call("GET", "soft", undefined, null);
    assert.equal(soft.status, 200);
    assert.equal(soft.caller.code, DefaultErrors.UNAUTHORIZED.code);
    assert.equal((await call("POST", "soft", {}, null)).status, 401);
});

test("a method's own internalCallParams reach the interceptor", async () => {
    assert.equal((await call("GET", "roles")).caller.asked, "user");
    assert.equal((await call("PUT", "roles", {})).caller.asked, "user");
    assert.equal((await call("POST", "roles", {})).status, 403);
    assert.equal((await call("POST", "roles", {}, "admin")).caller.asked, "admin");
});

test("asStream, uploads and ignoreHttpLogging follow the same rule", async () => {
    assert.equal((await call("GET", "stream")).text, "chunk");
    assert.deepEqual((await call("POST", "stream", { a: 1 })).data, { a: 1 });

    const send = async (method: string) => {
        const form = new FormData();
        form.append("doc", new Blob(["x"]), "x.txt");
        const r = await fetch(`http://localhost:${PORT}/api/orders/files`, { method, body: form });
        return { status: r.status, body: await r.json() as any };
    };
    assert.deepEqual((await send("POST")).body.data, ["doc"]);
    assert.equal((await send("PUT")).status, 415);

    for (const [method, ep] of [["GET", "quiet"], ["POST", "quiet"], ["GET", "loud"], ["POST", "loud"]]) await call(method, ep, method === "POST" ? {} : undefined);
    const log = JSON.stringify(await REQ_HTTP_LOG.request());
    const logged = (method: string, ep: string) => (JSON.parse(log) as any[]).some(i => i.request.method === method && String(i.request.endpoint).endsWith("/" + ep));
    assert.deepEqual([logged("GET", "quiet"), logged("POST", "quiet"), logged("GET", "loud"), logged("POST", "loud")], [false, true, true, false]);
});

test("the documentation shows what the request gets", async () => {
    await ready;
    const routes = ((await REQ_DOC.request()) as any[]).find(b => b.name === "orders/")!.endpoints as any[];
    const methods = (ep: string) => routes.find(r => r.name === "orders/" + ep)?.methods;
    for (const method of ["POST", "PUT"]) assert.deepEqual(Object.keys(methods("forms")[method].parameters), ["orderId", "reason"], method);
    assert.deepEqual(Object.keys(methods("models").POST.parameters), ["note"]);
    assert.equal(methods("models").DELETE.parameters, undefined);
    assert.deepEqual(Object.entries(methods("open")).map(([m, d]: any) => [m, d.authorized]), [["GET", false], ["POST", true], ["PUT", false]]);
    assert.deepEqual(Object.entries(methods("closed")).map(([m, d]: any) => [m, d.authorized]), [["GET", false], ["POST", true], ["PUT", true]]);
    assert.deepEqual(Object.keys(methods("hidden")), ["POST"]);
    assert.equal(methods("allhidden"), undefined);      // a path with nothing to show isn't named either
});

test("the monitor's list names the methods anyone may call", async () => {
    await ready;
    const row = (ep: string) => orders.getInventory().handlers.find(h => h.path.endsWith("/orders/" + ep))!;
    assert.deepEqual([row("open").ignoreInterceptor, row("open").openMethods], [false, ["GET", "PUT"]]);
    assert.deepEqual([row("closed").ignoreInterceptor, row("closed").openMethods], [false, ["GET"]]);
    assert.deepEqual([row("files").ignoreInterceptor, row("files").openMethods], [true, []]);
    assert.deepEqual([row("plain").ignoreInterceptor, row("plain").openMethods], [false, []]);
    assert.deepEqual([row("forms").hasValidationModel, row("open").hasValidationModel], [true, false]);
});

test("routeOption: a method without a handler of its own has the route's options", () => {
    const route = { ignoreInterceptor: true, handler: { POST: { controller: seen, ignoreInterceptor: false }, GET: seen } };
    assert.equal(routeOption(route, "post", "ignoreInterceptor"), false);
    assert.equal(routeOption(route, "GET", "ignoreInterceptor"), true);
    assert.equal(routeOption(route, "PUT", "ignoreInterceptor"), true);
    assert.equal(routeOption({ handler: seen }, "GET", "ignoreInterceptor"), undefined);
});

test("PayAuth: the keys an endpoint lists are the only ones it takes; an empty list takes none", async () => {
    const A = { kid: "partner-a", key: "00112233445566778899aabbccddeeff" }, B = { kid: "partner-b", key: "ffeeddccbbaa99887766554433221100" };
    const auth = new InterceptorPayAuth([A, B]);
    const signed = (k: typeof A) => {
        const { authorization, b64 } = InterceptorPayAuth.sign({ ...k, method: "POST", url: "/api/v1/refund", data: { id: 1 } });
        return { method: "POST", headers: { authorization }, data: { b64 }, raw: { originalUrl: "/api/v1/refund" } } as any;
    };
    const refused = (p: Promise<unknown>) => assert.rejects(p, (e: any) => e.httpStatus === 401);
    assert.equal((await auth.intercept(signed(B))).kid, "partner-b");
    assert.equal((await auth.intercept(signed(A), [A])).kid, "partner-a");
    await refused(auth.intercept(signed(B), [A]));
    await refused(auth.intercept(signed(A), []));
    await refused(new InterceptorPayAuth().intercept(signed(A)));
});
