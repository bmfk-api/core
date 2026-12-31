import { test } from "node:test";
import assert from "node:assert/strict";
import { startApi, exitWhenDone } from "./helpers";
import { BaseEndpoint } from "../src/apiServer/BaseEndpoint";
import { APIService } from "../src/apiServer/APIService";
import { IRequest } from "../src/apiServer/structures/Interfaces";

exitWhenDone();

class Payments extends BaseEndpoint {
    constructor() {
        super("pay");
        this.registerEndpoints([
            { endpoint: "notify", allowedIps: ["10.8.0.0/24", "203.0.113.7", "2001:db8::/48"], ignoreInterceptor: true,
              handler: async (req: IRequest) => ({ data: { from: req.ip } }) },
            { endpoint: "refund", ignoreInterceptor: true, allowedIps: ["10.8.0.0/24"], handler: {
                GET: async () => ({ data: "list" }),
                POST: { controller: async () => ({ data: "done" }), allowedIps: ["10.8.0.5"] },
            } as any },
            { endpoint: "open", ignoreInterceptor: true, handler: async () => ({ data: "ok" }) },
        ]);
    }
}

// The test's requests come from loopback, a trusted proxy by default: X-Real-IP is the client.
const api = startApi(18850, [], { endpoints: [new Payments()] });
const call = (path: string, ip?: string, method = "POST") =>
    fetch(`http://localhost:18850/api/pay/${path}`, { method, headers: { "content-type": "application/json", ...(ip ? { "x-real-ip": ip } : {}) }, body: method === "GET" ? undefined : "{}" });

test("allowedIps: only addresses and subnets in the list, IPv4 and IPv6; others get 403 before the handler", async () => {
    const { logs } = await api;
    for (const ip of ["10.8.0.5", "10.8.0.255", "203.0.113.7", "2001:db8::1", "2001:db8:0:ffff::9"])
        assert.equal((await call("notify", ip)).status, 200, ip);
    for (const ip of ["10.8.1.5", "203.0.113.8", "2001:db9::1", "::ffff:10.9.0.1"])
        assert.equal((await call("notify", ip)).status, 403, ip);
    // Without X-Real-IP the client is the proxy itself (loopback): not in the list.
    assert.equal((await call("notify")).status, 403);
    assert.equal((await call("open", "198.51.100.1")).status, 200);
    assert.ok(logs.some(l => JSON.stringify(l).includes("not in allowedIps")));
});

test("allowedIps of a method narrows the endpoint's: both must allow", async () => {
    await api;
    assert.equal((await call("refund", "10.8.0.9", "GET")).status, 200);
    assert.equal((await call("refund", "10.8.0.9", "POST")).status, 403);
    assert.equal((await call("refund", "10.8.0.5", "POST")).status, 200);
    assert.equal((await call("refund", "10.9.0.5", "GET")).status, 403);
});

test("an invalid allowedIps entry stops the start", () => {
    assert.throws(() => APIService.endpointAllowLists("/api/x", { allowedIps: ["10.8.0.0/33"] }), /\/api\/x: allowedIps — .*invalid prefix/);
    assert.throws(() => APIService.endpointAllowLists("/api/x", { allowedIps: ["shop.example.com"] }), /not an IP address/);
    assert.throws(() => APIService.endpointAllowLists("/api/x", { handler: { POST: { controller: () => 0, allowedIps: ["x"] } } }), /\/api\/x POST/);
    assert.throws(() => APIService.endpointAllowLists("/api/x", { allowedIps: "10.0.0.1" as any }), /must be a list/);
    assert.throws(() => APIService.endpointAllowLists("/api/x", { allowedIps: [] }), /\/api\/x: allowedIps is empty/);
    assert.throws(() => APIService.endpointAllowLists("/api/x", { allowedIps: [""] }), /an entry is empty/);
    assert.throws(() => APIService.endpointAllowLists("/api/x", { handler: { POST: { controller: () => 0, allowedIps: [" "] } } }), /\/api\/x POST.*an entry is empty/);
    assert.equal(APIService.endpointAllowLists("/api/x", {}).endpointIps, null);
});
