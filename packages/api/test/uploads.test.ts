import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "fs";
import os from "os";
import path from "path";
import { startApi, exitWhenDone } from "./helpers";
import { BaseEndpoint } from "../src/apiServer/BaseEndpoint";
import { IRequest, IResponse } from "../src/apiServer/structures/Interfaces";
import DefaultErrors from "../src/apiServer/structures/DefaultErrors";
import { IUploadedFile, parseSize, typeAllowed } from "../src/apiServer/helper/Uploads";

exitWhenDone();

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "uploads-"));
const kept = fs.mkdtempSync(path.join(os.tmpdir(), "uploads-kept-"));
let seen: IUploadedFile[] = [];

class Docs extends BaseEndpoint {
    constructor() {
        super("docs");
        this.registerEndpoints([
            { endpoint: "add", uploads: { maxFiles: 2, maxSize: "1kb", types: ["image/*", "application/pdf"], fields: ["doc"] },
              validationModel: { title: "" }, handler: this.add },
            { endpoint: "keep", uploads: {}, handler: this.keep },
            { endpoint: "plain", handler: async () => ({ data: "ok" }) },
        ]);
    }
    async add(req: IRequest): Promise<IResponse> {
        const f = req.files!.doc;
        seen = Array.isArray(f) ? f : [f];
        return { data: { title: req.data.title, files: seen.map(x => ({ name: x.name, size: x.size, type: x.mimetype, exists: fs.existsSync(x.tempFilePath) })) } };
    }
    async keep(req: IRequest): Promise<IResponse> {
        const f = req.files!.file as IUploadedFile;
        await f.mv(path.join(kept, "kept.bin"));
        return { data: f.sha256 };
    }
}

// The interceptor lets through only requests with a key: a refused caller must not get a file onto the disk.
const api = startApi(18852, [], {
    endpoints: [new Docs()], fileTempDir: tmp,
    interceptor: { intercept: async (req: IRequest) => req.headers["x-key"] === "ok" ? { user: 1 } : { ...DefaultErrors.UNAUTHORIZED } },
});
const send = (endpoint: string, form: FormData, key = "ok") =>
    fetch(`http://localhost:18852/api/docs/${endpoint}`, { method: "POST", body: form, headers: key ? { "x-key": key } : {} });
const form = (files: [string, string, string, number][], fields: Record<string, string> = {}) => {
    const f = new FormData();
    for (const [k, v] of Object.entries(fields)) f.append(k, v);
    for (const [field, name, type, size] of files) f.append(field, new Blob([Buffer.alloc(size, 7)], { type }), name);
    return f;
};
const tempLeft = () => fs.readdirSync(tmp).length;

test("uploads: files in req.files and fields in req.data, within the limits; removed after the response", async () => {
    await api;
    const r = await send("add", form([["doc", "scan.pdf", "application/pdf", 300], ["doc", "фото.png", "image/png", 200]], { title: "Contract" }));
    assert.equal(r.status, 200, await r.clone().text());
    const body: any = await r.json();
    assert.deepEqual(body.data, { title: "Contract", files: [
        { name: "scan.pdf", size: 300, type: "application/pdf", exists: true },
        { name: "фото.png", size: 200, type: "image/png", exists: true },
    ] });
    await new Promise(res => setTimeout(res, 100));
    assert.equal(tempLeft(), 0, "temporary files are removed");
    assert.equal(fs.statSync(tmp).mode & 0o777, 0o700);

    const k = await send("keep", form([["file", "a.bin", "application/octet-stream", 64]]));
    assert.equal(k.status, 200);
    assert.equal(fs.statSync(path.join(kept, "kept.bin")).size, 64);
});

test("uploads: refused — no uploads on the endpoint, the interceptor says no, too big, too many, wrong type or field", async () => {
    await api;
    const plain = await send("plain", form([["doc", "a.pdf", "application/pdf", 10]]));
    assert.equal(plain.status, 415);
    assert.equal((await send("add", form([["doc", "a.pdf", "application/pdf", 10]], { title: "x" }), "")).status, 401);
    assert.equal((await send("add", form([["doc", "big.pdf", "application/pdf", 2048]], { title: "x" }))).status, 413);
    assert.equal((await send("add", form([["doc", "1.pdf", "application/pdf", 1], ["doc", "2.pdf", "application/pdf", 1], ["doc", "3.pdf", "application/pdf", 1]], { title: "x" }))).status, 413);
    assert.equal((await send("add", form([["doc", "x.exe", "application/x-msdownload", 10]], { title: "x" }))).status, 415);
    assert.equal((await send("add", form([["other", "a.pdf", "application/pdf", 10]], { title: "x" }))).status, 415);
    assert.equal((await send("add", form([["doc", "a.pdf", "application/pdf", 10]]))).status, 400, "the fields are validated too");
    await new Promise(res => setTimeout(res, 100));
    assert.equal(tempLeft(), 0);
});

test("uploads: sizes and types", () => {
    assert.equal(parseSize("20mb", 1), 20 * 1024 * 1024);
    assert.equal(parseSize("1.5kb", 1), 1536);
    assert.equal(parseSize(500, 1), 500);
    assert.equal(parseSize("lots", 7), 7);
    assert.ok(typeAllowed("image/png", ["image/*"]));
    assert.ok(typeAllowed("application/pdf; charset=binary", ["application/pdf"]));
    assert.ok(!typeAllowed("image/svg+xml", ["image/png"]));
    assert.ok(typeAllowed("anything/at-all", undefined));
});
