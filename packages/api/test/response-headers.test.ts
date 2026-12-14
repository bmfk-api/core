import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "fs";
import os from "os";
import path from "path";
import { BaseEndpoint } from "../src/apiServer/BaseEndpoint";
import { IResponse } from "../src/apiServer/structures/Interfaces";
import { startApi, exitWhenDone } from "./helpers";

exitWhenDone();

const FILE = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "bmfk-file-")), "report.csv");
fs.writeFileSync(FILE, "a,b\n1,2\n");

class Secret extends BaseEndpoint {
    constructor() {
        super("secret");
        this.registerEndpoints([
            { endpoint: "reveal", handler: async (): Promise<IResponse> =>
                ({ data: { secret: "s" }, headers: { "Cache-Control": "no-store", "Set-Cookie": "sid=abc; HttpOnly" }, httpStatus: 201 }) },
            { endpoint: "raw", handler: async (): Promise<IResponse> =>
                ({ data: "<b>plain</b>", rawResponse: true, headers: { "Content-Type": "text/plain" } }) },
            { endpoint: "rawjson", handler: async (): Promise<IResponse> =>
                ({ data: { ok: true, list: [1, 2] }, rawResponse: true }) },
            { endpoint: "login", handler: async (): Promise<IResponse> =>
                ({ data: null, redirect: "https://app.example.com/home", headers: { "Set-Cookie": "sid=xyz; HttpOnly" } }) },
            { endpoint: "moved", handler: async (): Promise<IResponse> =>
                ({ data: null, redirect: "/api/secret/reveal", httpStatus: 303 }) },
            { endpoint: "file", handler: async (): Promise<IResponse> =>
                ({ data: null, file: FILE, headers: { "Content-Disposition": 'attachment; filename="report.csv"' } }) },
        ]);
    }
}

const PORT = 18816;
const ready = startApi(PORT, [], { endpoints: [new Secret()] });
const url = (ep: string) => `http://localhost:${PORT}/api/secret/${ep}`;

test("a handler's headers are sent as HTTP headers, never in the JSON body", async () => {
    await ready;
    const r = await fetch(url("reveal"));
    assert.equal(r.status, 201);
    assert.equal(r.headers.get("cache-control"), "no-store");
    assert.match(r.headers.get("set-cookie") ?? "", /^sid=abc/);
    const body = await r.json() as any;
    assert.deepEqual(body.data, { secret: "s" });
    for (const k of ["headers", "rawResponse", "file", "redirect", "blockResponse", "ignoreHttpLogging"])
        assert.equal(k in body, false, k);
    assert.ok(!JSON.stringify(body).includes("sid=abc"));
});

test("rawResponse: data exactly as it is, without the envelope, with its headers", async () => {
    await ready;
    const r = await fetch(url("raw"));
    assert.equal(r.headers.get("content-type")?.startsWith("text/plain"), true);
    assert.equal(await r.text(), "<b>plain</b>");
    const j = await fetch(url("rawjson"));
    assert.deepEqual(await j.json(), { ok: true, list: [1, 2] });
});

test("redirect: the user is sent to the URL, with the handler's headers; a redirect status is kept", async () => {
    await ready;
    const r = await fetch(url("login"), { redirect: "manual" });
    assert.equal(r.status, 302);
    assert.equal(r.headers.get("location"), "https://app.example.com/home");
    assert.match(r.headers.get("set-cookie") ?? "", /^sid=xyz/);
    const m = await fetch(url("moved"), { redirect: "manual" });
    assert.equal(m.status, 303);
    assert.equal(m.headers.get("location"), "/api/secret/reveal");
});

test("file: sent with the handler's headers", async () => {
    await ready;
    const r = await fetch(url("file"));
    assert.equal(r.status, 200);
    assert.equal(r.headers.get("content-disposition"), 'attachment; filename="report.csv"');
    assert.equal(await r.text(), "a,b\n1,2\n");
});
