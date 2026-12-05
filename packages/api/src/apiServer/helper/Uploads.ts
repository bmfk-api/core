import fs from "fs";
import path from "path";
import crypto from "crypto";
import busboy from "busboy";
import type { IncomingMessage } from "http";
import DefaultErrors from "../structures/DefaultErrors";
import { IError, IRequest } from "../structures/Interfaces";

/**
 * Lets an endpoint (or one method of it) receive files (`multipart/form-data`). Without it, a multipart request is
 * refused with 415 before anything is read or written.
 * @example uploads: { maxFiles: 3, maxSize: "20mb", types: ["image/png", "image/jpeg", "application/pdf"] }
 */
export interface IUploadsOptions {
    /** How many files one request may carry. Default 1. */
    maxFiles?: number;
    /** The largest file: bytes, or `"500kb"`, `"20mb"`. Default: `fileLimit` of the options. */
    maxSize?: number | string;
    /** Accepted MIME types, as the client declares them (`"image/*"` for a family). Default: any. */
    types?: string[];
    /** The form fields files may come in. Default: any. */
    fields?: string[];
    /** Runs after the interceptor, before a byte of the body is read: an `IError` refuses the request (nothing is written). */
    before?: (req: IRequest) => Promise<IError | null | undefined | void>;
}

/** An uploaded file, in a temporary file that is removed once the response is sent: `mv()` it to keep it. */
export interface IUploadedFile {
    /** The file name the client gave. Never use it as a path. */
    name: string;
    size: number;
    /** The MIME type the client declared — not checked against the content. */
    mimetype: string;
    encoding: string;
    /** Where it is while the request runs (mode 600). */
    tempFilePath: string;
    /** Always false: a file over the limit refuses the request. */
    truncated: boolean;
    md5: string;
    sha256: string;
    /** Empty: the content is in `tempFilePath`. */
    data: Buffer;
    /** Moves it to `to` (copies across file systems); the callback form is kept for older code. */
    mv(to: string, callback?: (err?: unknown) => void): Promise<void>;
}

export type IUploadedFiles = Record<string, IUploadedFile | IUploadedFile[]>;

const UNITS: Record<string, number> = { b: 1, kb: 1024, mb: 1024 ** 2, gb: 1024 ** 3 };

/** `"20mb"` → bytes. */
export function parseSize(v: number | string | undefined, fallback: number): number {
    if (typeof v === "number" && v > 0) return v;
    const m = typeof v === "string" ? v.trim().toLowerCase().match(/^(\d+(?:\.\d+)?)\s*(b|kb|mb|gb)?$/) : null;
    return m ? Math.floor(Number(m[1]) * UNITS[m[2] ?? "b"]) : fallback;
}

export function typeAllowed(mime: string, types: string[] | undefined): boolean {
    if (!types?.length) return true;
    const t = mime.toLowerCase().split(";")[0].trim();
    return types.some(a => { const x = a.toLowerCase(); return x.endsWith("/*") ? t.startsWith(x.slice(0, -1)) : t === x; });
}

export const isMultipart = (headers: Record<string, unknown>) => /^multipart\/form-data/i.test(String(headers["content-type"] ?? ""));

/** The uploads of a request: the method's, else the endpoint's, else null (refused). */
export function uploadsFor(j: { uploads?: IUploadsOptions, handler?: unknown }, method: string): IUploadsOptions | null {
    const h = j.handler && typeof j.handler === "object" ? (j.handler as any)[method.toUpperCase()] : null;
    return (h && typeof h === "object" && h.uploads) || j.uploads || null;
}

async function moveFile(from: string, to: string) {
    try { await fs.promises.rename(from, to); }
    catch (e: any) {
        if (e?.code !== "EXDEV") throw e;
        await fs.promises.copyFile(from, to);
        await fs.promises.unlink(from);
    }
}

export interface IReceived { files: IUploadedFiles; fields: Record<string, string | string[]>; temp: string[]; error?: IError }

/**
 * Reads a multipart request into temporary files (`dir`, mode 600, random names) within the limits. On a limit or
 * a type that isn't accepted it stops reading and returns `error`; `temp` lists what to remove either way.
 */
export function receiveUploads(req: IncomingMessage, o: IUploadsOptions, defaultMaxSize: number, dir: string): Promise<IReceived> {
    const maxFiles = Math.max(1, o.maxFiles ?? 1), maxSize = parseSize(o.maxSize, defaultMaxSize);
    const out: IReceived = { files: {}, fields: {}, temp: [] };
    try { fs.mkdirSync(dir, { recursive: true, mode: 0o700 }); } catch { }
    return new Promise(resolve => {
        let done = false;
        const writes: Promise<void>[] = [];
        // In the form's order, whichever write finishes first.
        const order: { field: string, file?: IUploadedFile }[] = [];
        const finish = (error?: IError) => {
            if (done) return;
            done = true;
            if (error) {
                out.error = error;
                req.unpipe(bb);
                discardBody(req, Math.max(maxSize * maxFiles, defaultMaxSize));
                resolve(out);
                return;
            }
            Promise.all(writes).then(() => {
                for (const { field, file } of order) {
                    if (!file) continue;
                    const prev = out.files[field];
                    out.files[field] = prev ? (Array.isArray(prev) ? [...prev, file] : [prev, file]) : file;
                }
                resolve(out);
            }, () => resolve({ ...out, error: { ...DefaultErrors.INTERNAL_ERROR } }));
        };
        let bb: busboy.Busboy;
        try {
            bb = busboy({ headers: req.headers, defParamCharset: "utf8",
                limits: { fileSize: maxSize, files: maxFiles, fields: 200, fieldSize: 1024 * 1024, parts: maxFiles + 200 } });
        } catch {
            resolve({ ...out, error: { ...DefaultErrors.BAD_REQUEST, details: "malformed multipart request" } });
            return;
        }
        bb.on("file", (field, stream, info) => {
            if (done) { stream.resume(); return; }
            if (o.fields?.length && !o.fields.includes(field)) { stream.resume(); finish({ ...DefaultErrors.UNSUPPORTED_MEDIA_TYPE, details: `no files in "${field}"` }); return; }
            if (!typeAllowed(info.mimeType, o.types)) { stream.resume(); finish({ ...DefaultErrors.UNSUPPORTED_MEDIA_TYPE, details: `${info.mimeType} is not accepted here` }); return; }
            const tmp = path.join(dir, `upload-${crypto.randomUUID()}`);
            out.temp.push(tmp);
            const slot: { field: string, file?: IUploadedFile } = { field };
            order.push(slot);
            const md5 = crypto.createHash("md5"), sha256 = crypto.createHash("sha256");
            let size = 0;
            const file = fs.createWriteStream(tmp, { flags: "wx", mode: 0o600 });
            stream.on("data", (c: Buffer) => { size += c.length; md5.update(c); sha256.update(c); });
            stream.on("limit", () => { finish({ ...DefaultErrors.FILE_TOO_LARGE }); });
            stream.pipe(file);
            let name = info.filename ?? "";
            try { name = decodeURIComponent(name); } catch { }
            writes.push(new Promise<void>((ok, fail) => {
                file.on("error", fail);
                file.on("finish", () => {
                    const f: IUploadedFile = {
                        name, size, mimetype: info.mimeType, encoding: info.encoding, tempFilePath: tmp, truncated: false,
                        md5: md5.digest("hex"), sha256: sha256.digest("hex"), data: Buffer.alloc(0),
                        mv(to, callback) {
                            const p = moveFile(tmp, to);
                            if (callback) p.then(() => callback(), e => callback(e));
                            return p;
                        },
                    };
                    slot.file = f;
                    ok();
                });
            }));
        });
        bb.on("field", (name, value) => {
            const prev = out.fields[name];
            out.fields[name] = prev === undefined ? value : Array.isArray(prev) ? [...prev, value] : [prev, value];
        });
        bb.on("filesLimit", () => finish({ ...DefaultErrors.FILE_TOO_LARGE, details: `at most ${maxFiles} file(s)` }));
        bb.on("error", () => finish({ ...DefaultErrors.BAD_REQUEST, details: "malformed multipart request" }));
        bb.on("close", () => finish());
        req.pipe(bb);
    });
}

/**
 * Reads the rest of a refused request's body without keeping it, so the client gets the answer instead of a broken
 * connection; past `cap` bytes the connection is closed.
 */
export function discardBody(req: IncomingMessage, cap: number) {
    if (req.readableEnded || (req as any).__bmfkDiscard) return;
    (req as any).__bmfkDiscard = true;
    let read = 0;
    req.on("data", (c: Buffer) => { read += c.length; if (read > cap) req.destroy(); });
    req.resume();
}

/** Removes the temporary files of a request; a file already moved away is fine. */
export function removeTemp(files: string[]) {
    for (const f of files) fs.rm(f, { force: true }, () => { });
}
