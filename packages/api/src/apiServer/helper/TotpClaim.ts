import crypto from "crypto";
import fs from "fs";
import path from "path";

/**
 * Records that a TOTP time step of `key` was used, for every process that shares `dir` (blue-green slots, pm2
 * cluster workers, the deployer and `bmfk approve`): one file per key and step, made with O_EXCL — of two
 * processes only one gets the step. False when this step, or a later one, was used already.
 */
export function claimTotpStep(dir: string, key: string, counter: number): boolean {
    const id = crypto.createHash("sha256").update(key).digest("hex").slice(0, 32);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const mine = fs.readdirSync(dir).filter(n => n.startsWith(id + "-"));
    if (mine.some(n => Number(n.slice(id.length + 1)) >= counter)) return false;
    try { fs.writeFileSync(path.join(dir, `${id}-${counter}`), "", { flag: "wx", mode: 0o600 }); }
    catch (e: any) { if (e?.code === "EEXIST") return false; throw e; }
    for (const n of mine) fs.rmSync(path.join(dir, n), { force: true });
    return true;
}
