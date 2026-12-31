import { test } from "node:test";
import assert from "node:assert/strict";
import crypto from "crypto";
import fs from "fs";
import http from "http";
import os from "os";
import path from "path";
import { startApi, exitWhenDone } from "./helpers";
import { BaseEndpoint } from "../src/apiServer/BaseEndpoint";
import { IRequest, IResponse } from "../src/apiServer/structures/Interfaces";
import { InterceptorSignedAuth, ISignedAuthVerdict } from "../src/apiServer/interceptors/InterceptorSignedAuth";
import { Deployer } from "../src/apiServer/deployment/Deployer";
import { REQ_DEPLOYER_PUBLIC_KEY, REQ_DEPLOYMENT_PRECHECK, REQ_DEPLOYMENT_PROCEED, REQ_DEPLOYMENT_SWITCH } from "../src/apiServer/deployment/DeployerService";
import { Activate } from "../src/apiServer/deployment/Activate";
import { deployerHeaders } from "../src/apiServer/deployment/cliCommon";

// Signed multipart over real HTTP: the signature must cover the fields and the file as received.

exitWhenDone();

const PORT = 18853;
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "signed-uploads-"));
const ci = InterceptorSignedAuth.generateKeyPair();
const keys: Record<string, string> = { ci: ci.publicKey };

class Docs extends BaseEndpoint {
    constructor() {
        super("docs");
        this.registerEndpoints([{ endpoint: "add", uploads: { maxFiles: 1, fields: ["file"] }, validationModel: { title: "" }, handler: this.add }]);
    }
    async add(req: IRequest): Promise<IResponse> {
        return { data: { kid: req.interceptorResult?.kid, title: req.data.title } };
    }
}

// The deployer's service, stubbed: what reaches it, and the verdicts it gets.
const prechecks: ISignedAuthVerdict[] = [];
const proceeds: { name: string, sig?: ISignedAuthVerdict, size?: number }[] = [];
REQ_DEPLOYER_PUBLIC_KEY.listener = async login => keys[login] ?? null;
REQ_DEPLOYMENT_PRECHECK.listener = async ({ sig }) => {
    prechecks.push(sig);
    return sig.present && !sig.error && sig.kid ? {} : { error: { code: 20, message: "Unauthorized.", httpStatus: 401 } };
};
REQ_DEPLOYMENT_PROCEED.listener = async data => {
    proceeds.push({ name: data.name, sig: data.sig, size: (data.files?.file as any)?.size });
    return data.sig?.kid ? { ok: true } : { error: { code: 20, message: "Unauthorized.", httpStatus: 401 } };
};

const api = startApi(PORT, [], {
    endpoints: [new Docs(), new Deployer()], fileTempDir: tmp,
    interceptor: new InterceptorSignedAuth(kid => keys[kid] ?? null),
});
const url = (p: string) => `http://localhost:${PORT}/api/${p}`;
const archive = (bytes = 2048) => Buffer.alloc(bytes, 3);
const sha = (b: Buffer) => crypto.createHash("sha256").update(b).digest("hex");
const form = (fields: Record<string, string>, file: Buffer) => {
    const f = new FormData();
    for (const [k, v] of Object.entries(fields)) f.append(k, v);
    f.append("file", new Blob([new Uint8Array(file)]), "build.tgz");
    return f;
};
const sign = (p: string, data: unknown, files: Record<string, string>, kid = "ci", privateKey = ci.privateKey) =>
    InterceptorSignedAuth.sign({ privateKey, kid, method: "POST", url: url(p), data, files });

test("signed upload: the signature over the fields and the file's sha256 is accepted, end to end", async () => {
    await api;
    const file = archive();
    const r = await fetch(url("docs/add"), { method: "POST", body: form({ title: "report" }, file),
        headers: { authorization: sign("docs/add", { title: "report" }, { file: sha(file) }) } });
    assert.equal(r.status, 200, await r.clone().text());
    assert.deepEqual((await r.json() as any).data, { kid: "ci", title: "report" });
});

test("signed upload: another field, another file, an empty-body signature or a replay is refused", async () => {
    await api;
    const file = archive();
    const post = (fields: Record<string, string>, body: Buffer, authorization: string) =>
        fetch(url("docs/add"), { method: "POST", body: form(fields, body), headers: { authorization } });

    assert.equal((await post({ title: "other" }, file, sign("docs/add", { title: "report" }, { file: sha(file) }))).status, 401);
    assert.equal((await post({ title: "report" }, archive(2049), sign("docs/add", { title: "report" }, { file: sha(file) }))).status, 401);
    // Signed over nothing: the fields and the file sent are still checked.
    assert.equal((await post({ title: "report" }, file, sign("docs/add", {}, {}))).status, 401);

    const once = sign("docs/add", { title: "report" }, { file: sha(file) });
    assert.equal((await post({ title: "report" }, file, once)).status, 200);
    assert.equal((await post({ title: "report" }, file, once)).status, 401);
    // A key nobody knows is refused from the header, before the body.
    const stranger = InterceptorSignedAuth.generateKeyPair();
    assert.equal((await post({ title: "report" }, file, sign("docs/add", { title: "report" }, { file: sha(file) }, "eve", stranger.privateKey))).status, 401);
    await new Promise(res => setTimeout(res, 100));
    assert.equal(fs.readdirSync(tmp).length, 0, "no temporary file is left");
});

test("signed upload: a known key with a wrong signature is refused before the body — nothing is written", async () => {
    await api;
    const file = archive();
    const good = sign("docs/add", { title: "report" }, { file: sha(file) });
    const forged = good.replace(/sig="[^"]+"/, `sig="${Buffer.alloc(64, 1).toString("base64")}"`);
    const boundary = "----bmfk" + crypto.randomBytes(8).toString("hex");
    // The body never ends: only a refusal from the header can answer it.
    const res = await new Promise<http.IncomingMessage>((resolve, reject) => {
        const r = http.request(url("docs/add"), { method: "POST", headers: {
            authorization: forged, "content-type": `multipart/form-data; boundary=${boundary}` } }, resolve);
        r.on("error", reject);
        r.write(`--${boundary}\r\ncontent-disposition: form-data; name="file"; filename="big.tgz"\r\ncontent-type: application/octet-stream\r\n\r\n`);
        r.write(Buffer.alloc(256 * 1024, 5));
        setTimeout(() => reject(new Error("no answer before the body was sent")), 3000).unref();
    });
    assert.equal(res.statusCode, 401);
    assert.equal(fs.readdirSync(tmp).length, 0, "nothing on the disk");
    res.destroy();

    // A client without the digest in its header (before 1.5.4) can't send files.
    const old = good.replace(/, digest="[0-9a-f]+"/, "");
    assert.equal((await fetch(url("docs/add"), { method: "POST", body: form({ title: "report" }, file), headers: { authorization: old } })).status, 401);
});

test("bmfk activate: the slot and --force are signed and reach the deployer; without --force nothing is said about it", async () => {
    await api;
    const switches: any[] = [];
    REQ_DEPLOYMENT_SWITCH.listener = async ({ name, scheme, force, sig }) => {
        switches.push({ name, scheme, force, kid: sig?.kid, error: sig?.error });
        return { data: { active: "green", previousActive: "blue", action: "switch", hookError: null, notReady: force ? "green is not ready" : null } };
    };
    const opt: any = { name: "shop", token: "t0ken", username: "ci", privateKey: ci.privateKey, host: url("pckg/add") };
    const said: string[] = [], log = console.log;
    console.log = (...a: unknown[]) => { said.push(a.join(" ")); };
    try {
        assert.equal(await Activate(opt), "green");
        assert.equal(await Activate(opt, "green", { force: true }), "green");
    } finally { console.log = log; }
    assert.deepEqual(switches, [
        { name: "shop", scheme: undefined, force: undefined, kid: "ci", error: undefined },
        { name: "shop", scheme: "green", force: true, kid: "ci", error: undefined },
    ]);
    assert.match(said.join("\n"), /ACTIVATE SUCCESSFUL[^]*SLOT SWITCHED — IT IS NOT READY[^]*green is not ready/);
});

test("pckg/add: what bmfk deploy signs is accepted; a changed project or archive, or an empty-body signature, is not", async () => {
    await api;
    const opt: any = { name: "shop", token: "t0ken", username: "ci", privateKey: ci.privateKey, host: url("pckg/add") };
    const file = archive(4096);
    const deploy = (fields: Record<string, string>, body: Buffer, headers: Record<string, string>) =>
        fetch(url("pckg/add"), { method: "POST", body: form(fields, body), headers });

    proceeds.length = 0; prechecks.length = 0;
    const ok = await deploy({ token: "t0ken", name: "shop" }, file, deployerHeaders(opt, opt.host, { token: "t0ken", name: "shop" }, { file: sha(file) }));
    assert.equal(ok.status, 200, await ok.clone().text());
    assert.deepEqual(proceeds, [{ name: "shop", sig: { present: true, kid: "ci" }, size: 4096 }]);
    assert.deepEqual(prechecks.map(s => [s.kid, s.pending]), [["ci", true]]);

    proceeds.length = 0;
    const headers = () => deployerHeaders(opt, opt.host, { token: "t0ken", name: "shop" }, { file: sha(file) });
    assert.equal((await deploy({ token: "t0ken", name: "other-project" }, file, headers())).status, 401);
    assert.equal((await deploy({ token: "t0ken", name: "shop" }, archive(4097), headers())).status, 401);
    assert.equal((await deploy({ token: "t0ken", name: "other-project" }, file, deployerHeaders(opt, opt.host, {}, {}))).status, 401);
    assert.deepEqual(proceeds, [], "nothing changed reaches the deploy");

    // Unsigned, or a user the deployer doesn't know: refused before the archive is read.
    prechecks.length = 0;
    assert.equal((await deploy({ token: "t0ken", name: "shop" }, file, {})).status, 401);
    assert.deepEqual(prechecks, [{ present: false }]);
    assert.deepEqual(proceeds, []);

    // A known user with a wrong signature: refused from the header as well.
    prechecks.length = 0;
    const forged = headers();
    forged.authorization = forged.authorization.replace(/sig="[^"]+"/, `sig="${Buffer.alloc(64, 2).toString("base64")}"`);
    assert.equal((await deploy({ token: "t0ken", name: "shop" }, file, forged)).status, 401);
    assert.match(String(prechecks[0]?.error), /signature does not match/);
    assert.deepEqual(proceeds, []);
});
