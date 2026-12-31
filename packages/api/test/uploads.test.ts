import { test } from "node:test";
import assert from "node:assert/strict";
import crypto from "crypto";
import fs from "fs";
import http from "http";
import net, { AddressInfo } from "net";
import os from "os";
import path from "path";
import { Writable } from "stream";
import { startApi, exitWhenDone, waitFor } from "./helpers";
import { BaseEndpoint } from "../src/apiServer/BaseEndpoint";
import { IRequest, IResponse } from "../src/apiServer/structures/Interfaces";
import DefaultErrors from "../src/apiServer/structures/DefaultErrors";
import { IReceived, IUploadedFile, parseSize, receiveUploads, sweepTemp, typeAllowed } from "../src/apiServer/helper/Uploads";

exitWhenDone();

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "uploads-"));
const kept = fs.mkdtempSync(path.join(os.tmpdir(), "uploads-kept-"));
let seen: IUploadedFile[] = [];
let keepCalls = 0;

// Every temporary file opened: a stream left open is a file handle lost.
const streams: fs.WriteStream[] = [];
const createWriteStream = fs.createWriteStream;
(fs as any).createWriteStream = (...a: Parameters<typeof createWriteStream>) => { const s = createWriteStream(...a); streams.push(s); return s; };

// What a killed process left two days ago, and what isn't ours or isn't old.
const age = (file: string, hours: number) => { const t = Date.now() / 1000 - hours * 3600; fs.utimesSync(file, t, t); };
const leftover = path.join(tmp, "upload-" + crypto.randomUUID());
fs.writeFileSync(leftover, "x");
age(leftover, 48);

class Docs extends BaseEndpoint {
    constructor() {
        super("docs");
        this.registerEndpoints([
            { endpoint: "add", uploads: { maxFiles: 2, maxSize: "1kb", types: ["image/*", "application/pdf"], fields: ["doc"] },
              validationModel: { title: "" }, handler: this.add },
            { endpoint: "keep", uploads: {}, handler: this.keep },
            { endpoint: "plain", handler: async () => ({ data: "ok" }) },
            { endpoint: "echo", uploads: {}, handler: async (req: IRequest) => ({ data: { fields: req.data, files: Object.keys(req.files ?? {}) } }) },
        ]);
    }
    async add(req: IRequest): Promise<IResponse> {
        const f = req.files!.doc;
        seen = Array.isArray(f) ? f : [f];
        return { data: { title: req.data.title, files: seen.map(x => ({ name: x.name, size: x.size, type: x.mimetype, exists: fs.existsSync(x.tempFilePath) })) } };
    }
    async keep(req: IRequest): Promise<IResponse> {
        keepCalls++;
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

test("uploads: a connection that breaks off in the middle of a file leaves nothing behind, and the handler isn't called", async () => {
    await api;
    const calls = keepCalls, before = streams.length;
    const cutOff = () => new Promise<void>((resolve, reject) => {
        const s = net.connect(18852, "localhost", () => {
            s.write("POST /api/docs/keep HTTP/1.1\r\nhost: localhost\r\nx-key: ok\r\ncontent-type: multipart/form-data; boundary=b\r\ncontent-length: 1000000\r\n\r\n"
                + '--b\r\ncontent-disposition: form-data; name="file"; filename="a.bin"\r\ncontent-type: application/octet-stream\r\n\r\n');
            s.write(Buffer.alloc(100_000, 7));
            setTimeout(() => s.destroy(), 100);
        });
        s.on("close", () => resolve());
        s.on("error", reject);
    });
    await Promise.all(Array.from({ length: 5 }, cutOff));
    await waitFor(() => streams.length === before + 5 && streams.every(s => s.closed));
    await waitFor(() => tempLeft() === 0);
    assert.equal(keepCalls, calls);
});

test("uploads: form fields within the limits, and none lost silently beyond them", async () => {
    await api;
    const many = (n: number) => Object.fromEntries(Array.from({ length: n }, (_, i) => [`f${i}`, "v"]));
    const file: [string, string, string, number][] = [["file", "a.bin", "application/octet-stream", 10]];
    const all = await send("echo", form(file, many(200)));
    assert.equal(all.status, 200, await all.clone().text());
    assert.equal(Object.keys((await all.json() as any).data.fields).length, 200);
    assert.equal((await send("echo", form(file, many(201)))).status, 413, "one field too many");
    assert.equal((await send("echo", form([], { note: "x".repeat(1024 * 1024) }))).status, 200, "1 MB");
    assert.equal((await send("echo", form(file, { note: "x".repeat(1024 * 1024 + 1) }))).status, 413, "a field cut at 1 MB is not the field that was sent");
    assert.equal((await send("add", form([["doc", "a.pdf", "application/pdf", 1024]], { title: "x" }))).status, 200, "a file of exactly maxSize");
    assert.equal((await send("add", form([["doc", "a.pdf", "application/pdf", 1025]], { title: "x" }))).status, 413);
    await waitFor(() => tempLeft() === 0);
});

test("uploads: names every object has are ordinary field names; __proto__ is not one", async () => {
    await api;
    const f = new FormData();
    f.append("constructor", "a"); f.append("toString", "b"); f.append("toString", "c"); f.append("__proto__", "d");
    const r = await send("echo", f);
    assert.deepEqual((await r.json() as any).data.fields, { constructor: "a", toString: ["b", "c"] });
    const named = await send("echo", form([["constructor", "a.bin", "text/plain", 3]]));
    assert.deepEqual((await named.json() as any).data.files, ["constructor"]);
    assert.equal((await send("echo", form([["__proto__", "a.bin", "text/plain", 3]]))).status, 400);
});

// receiveUploads() on its own, behind a bare server.
async function receive(dir: string, body: FormData): Promise<IReceived> {
    const server = http.createServer();
    const received = new Promise<IReceived>(resolve => server.on("request", async (req, res) => { const r = await receiveUploads(req, { maxFiles: 5 }, 1024 * 1024, dir); res.end("done"); resolve(r); }));
    await new Promise<void>(up => server.listen(0, "127.0.0.1", up));
    try {
        const r = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/`, { method: "POST", body });
        assert.equal(await r.text(), "done", "the client gets an answer");
        return await received;
    } finally { server.close(); }
}

test("uploads: a disk that fails — at once, or once the whole form has arrived — is an error, not a crash or a request that hangs", async () => {
    const two = form([["a", "a.bin", "text/plain", 1000], ["b", "b.bin", "text/plain", 1000]]);
    const notAFolder = path.join(kept, "occupied");
    fs.writeFileSync(notAFolder, "");
    const atOnce = await receive(notAFolder, two);
    assert.equal(atOnce.error?.httpStatus, 500);
    assert.deepEqual([atOnce.files, atOnce.temp], [{}, []]);

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "uploads-disk-"));
    const counting = fs.createWriteStream;
    let opened = 0;
    (fs as any).createWriteStream = (...a: Parameters<typeof createWriteStream>) => ++opened === 1 ? counting(...a)
        : new Writable({ write: (_c, _e, cb) => cb(), final: cb => { setTimeout(() => cb(Object.assign(new Error("no space left on device"), { code: "ENOSPC" })), 50); } });
    try {
        const late = await receive(dir, two);
        assert.equal(late.error?.httpStatus, 500);
        assert.ok(!JSON.stringify(late).includes("no space"), "the cause is for the log");
        await waitFor(() => fs.readdirSync(dir).length === 0);
    } finally { (fs as any).createWriteStream = counting; }
});

test("uploads: files a killed process left are removed at the start; a fresh one and other people's are not", async () => {
    await api;
    await waitFor(() => !fs.existsSync(leftover));
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "uploads-sweep-"));
    const old = "upload-" + crypto.randomUUID(), fresh = "upload-" + crypto.randomUUID();
    for (const name of [old, fresh, "upload-report.pdf", "notes.txt"]) fs.writeFileSync(path.join(dir, name), "x");
    for (const name of [old, "upload-report.pdf", "notes.txt"]) age(path.join(dir, name), 25);
    assert.equal(await sweepTemp(dir), 1);
    assert.deepEqual(fs.readdirSync(dir).sort(), [fresh, "notes.txt", "upload-report.pdf"].sort());
    assert.equal(await sweepTemp(path.join(dir, "missing")), 0);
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
