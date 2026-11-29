import { test } from "node:test";
import assert from "node:assert/strict";
import { BaseEndpoint } from "../src/apiServer/BaseEndpoint";
import { IResponse } from "../src/apiServer/structures/Interfaces";
import DefaultErrors from "../src/apiServer/structures/DefaultErrors";
import { startApi, exitWhenDone, waitFor } from "./helpers";

exitWhenDone();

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
            { endpoint: "methods", handler: { POST: { controller: async (): Promise<IResponse> => ({ data: "ok" }), validationModel: { name: "" }, validationDetails: true } } },
        ]);
    }
}

const PORT = 18811;
const ready = startApi(PORT, [], { endpoints: [new Failing()] });   // production: NODE_ENV is not "development"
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
