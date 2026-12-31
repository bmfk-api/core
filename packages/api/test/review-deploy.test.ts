import { test, afterEach } from "node:test";
import assert from "node:assert/strict";
import crypto from "crypto";
import fs from "fs";
import os from "os";
import path from "path";
import { execFileSync } from "child_process";
import { exitWhenDone, waitFor } from "./helpers";
import { REQ_DEPLOYMENT_CONFIG } from "../src/apiServer/deployment/ConfigService";
import { DeployerService } from "../src/apiServer/deployment/DeployerService";
import { DeployLog, IDeployEvent } from "../src/apiServer/deployment/DeployLog";
import { ReviewStore } from "../src/apiServer/deployment/ReviewStore";
import { PasswordHash } from "../src/apiServer/helper/PasswordHash";

exitWhenDone();

// The way from a reviewed upload to the installed files, with real archives; nothing is started ("runner": "none").

const token = "a project token";
const sha256 = (file: string) => crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");
const digest = (DeployerService as any)._archiveDigest;
afterEach(() => { (DeployerService as any)._archiveDigest = digest; });

async function deployer(project: Record<string, unknown> = {}) {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "review-deploy-")));
    const projects = path.join(root, "projects"), destination = path.join(root, "apps", "shop");
    for (const d of [projects, destination]) fs.mkdirSync(d, { recursive: true });
    fs.writeFileSync(path.join(destination, "index.js"), "// installed before\n");

    const svc = new DeployerService({ projects_path: projects, setup_path: projects }) as any;
    const hash = await PasswordHash.hash("a long password!");
    svc.setup = {
        deploy_roots: [path.join(root, "apps")], review_url: "https://deploy.example.com/api/review/html",
        users: [{ login: "ci", can_deploy: true }, ...["lead", "second"].map(login => ({ login, can_review: true, password: hash, email: login + "@example.com" }))],
    };
    svc.reviews = new ReviewStore(projects);
    svc.deployLog = new DeployLog(path.join(projects, ".audit"));
    svc.notifier = { notifyReview: async () => true, notifyEmailStatus() { }, notifySMSStatus() { } };
    svc._checkUserAuth = async () => ({ user: { login: "ci" } });
    const config: any = { name: "shop", destination, unpack: true, runner: "none", deployers: ["ci"], reviewers: ["lead"], token: await PasswordHash.hash(token), ...project };
    REQ_DEPLOYMENT_CONFIG.listener = async () => new Map([["shop", config]]);

    let n = 0;
    const archive = (content: string) => {
        const dir = path.join(root, `source-${++n}`);
        fs.mkdirSync(dir);
        fs.writeFileSync(path.join(dir, "index.js"), content);
        execFileSync("tar", ["-czf", dir + ".tgz", "-C", dir, "."]);
        return dir + ".tgz";
    };
    return {
        svc, config, destination, archive,
        upload: (file: string) => svc.proceed({ name: "shop", token, files: { file: { name: "app.tgz", tempFilePath: file, mv: (to: string, done: (e?: any) => void) => fs.copyFile(file, to, done) } } }),
        accept: (sha: string, reviewer = "lead") => svc.reviewDecide("shop", sha, reviewer, "accept", "10.0.0.1"),
        installed: () => fs.readFileSync(path.join(destination, "index.js"), "utf-8"),
        state: () => svc.reviews.get("shop")?.state,
        journal: (): IDeployEvent[] => svc.deployLog.list({ limit: 50 }).events,
    };
}

test("review: an upload that arrives while the approved archive is being installed can't take its place", async () => {
    const d = await deployer();
    const approved = d.archive("// approved\n"), other = d.archive("// nobody saw this\n");
    assert.equal((await d.upload(approved)).data?.pendingReview, true);

    // The deploy stops right after it has read the archive it is going to install.
    let go!: () => void, reached!: () => void;
    const gate = new Promise<void>(r => { go = r; }), waiting = new Promise<void>(r => { reached = r; });
    (DeployerService as any)._archiveDigest = async (s: any) => { const r = await digest(s); reached(); await gate; return r; };

    assert.equal((await d.accept(sha256(approved))).error, undefined);
    await waiting;
    assert.equal((await d.upload(other)).error?.code, 13, "refused: a deployment is in progress");
    go();
    await waitFor(() => d.state() !== "deploying");
    assert.equal(d.state(), "deployed");
    assert.equal(d.installed(), "// approved\n");
    assert.equal(d.journal().find(e => e.action === "deploy")?.sha256, sha256(approved));
    assert.equal((await d.upload(other)).data?.pendingReview, true, "after it, the next upload waits for its own review");
});

test("review: an archive changed on the disk after the approval is not installed", async () => {
    const d = await deployer();
    const approved = d.archive("// approved\n"), other = d.archive("// nobody saw this\n");
    await d.upload(approved);
    let first = true;
    (DeployerService as any)._archiveDigest = async (s: any) => {
        const r = await digest(s);
        if (first) { first = false; fs.copyFileSync(other, d.svc.reviews.archivePath("shop")); }
        return r;
    };
    await d.accept(sha256(approved));
    await waitFor(() => d.state() !== "deploying");
    assert.equal(d.state(), "failed");
    assert.match(d.svc.reviews.get("shop").result.message, /changed before it was unpacked/);
    assert.equal(d.installed(), "// installed before\n");
    assert.deepEqual(fs.readdirSync(d.destination), ["index.js"], "the archive isn't left there");
    assert.equal(d.journal()[0].result, "failed");
    assert.equal(d.svc.busy.get("shop"), false);
});

test("review: the next review compares with the last deploy, also without a \"review\" block in the project", async () => {
    const d = await deployer();
    const first = d.archive("// one\n");
    await d.upload(first);
    await d.accept(sha256(first));
    await waitFor(() => d.state() === "deployed");
    assert.equal(sha256(d.svc.reviews.lastArchivePath("shop")), sha256(first));

    // Deployed without reviewers: nobody saw it, so it doesn't become the "before" of the next review.
    d.config.reviewers = [];
    d.config.review = { mode: "any" };
    assert.equal((await d.upload(d.archive("// unreviewed\n"))).data?.ok, true);
    assert.equal(d.installed(), "// unreviewed\n");
    assert.equal(sha256(d.svc.reviews.lastArchivePath("shop")), sha256(first));
});

test("review: two decisions at the same moment both count; a reviewer taken off the project can't decide", async () => {
    const d = await deployer({ reviewers: ["lead", "second"], review: { mode: "all" } });
    const a = d.archive("// both\n");
    await d.upload(a);
    const r = await Promise.all([d.accept(sha256(a)), d.accept(sha256(a), "second")]);
    assert.deepEqual(r.map(x => x.error), [undefined, undefined]);
    await waitFor(() => d.state() === "deployed");
    assert.equal(d.installed(), "// both\n");

    const b = d.archive("// later\n");
    await d.upload(b);
    d.config.reviewers = ["second"];
    assert.match((await d.accept(sha256(b))).error, /no longer a reviewer/);
    assert.equal(d.state(), "pending");
});
