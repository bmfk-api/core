import fs from "fs";
import path from "path";
import { APIService, Initializer, getDefaultOptions } from "../APIService";
import { LogService, getDefaultLogOptions, logLine } from "../LogService";
import { AppData } from "../helper/AppDataPath";

// The deployer that ships in the package, like pm2's daemon: installed with `npm i -g @bmfk/api`,
// set up by `bmfk deployer-init` and run by the user who installed it. Its settings are in
// <data>/<name>/deployer.json (BMFK_DEPLOYER_CONFIG), its users in setup.json next to it.

export const DEPLOYER_CONFIG = "deployer.json";

export interface IDeployerConfig {
    name: string;
    port: number;
    baseEndPoint: string;
    maxArchiveMb: number;
    projects_path: string;
    setup_path: string;
}

export function deployerConfigFile(name = "bmfk-deployer"): string {
    return path.join(AppData.projectDir(name), DEPLOYER_CONFIG);
}

export function deployerConfigProblem(c: any): string | null {
    if (!c || typeof c !== "object") return "not a JSON object";
    if (typeof c.name !== "string" || !c.name) return "name is missing";
    if (!Number.isInteger(c.port) || c.port < 1 || c.port > 65535) return "port must be a port number";
    if (typeof c.baseEndPoint !== "string" || !c.baseEndPoint.startsWith("/")) return "baseEndPoint must start with /";
    if (!(c.maxArchiveMb > 0)) return "maxArchiveMb must be a positive number";
    for (const k of ["projects_path", "setup_path"]) if (typeof c[k] !== "string" || !path.isAbsolute(c[k])) return `${k} must be an absolute path`;
    return null;
}

export function startDeployer(file: string) {
    let c: IDeployerConfig;
    try { c = JSON.parse(fs.readFileSync(file, "utf-8")); }
    catch (e: any) { throw new Error(`the deployer's settings ${file} can't be read: ${e?.message ?? e}`); }
    const problem = deployerConfigProblem(c);
    if (problem) throw new Error(`the deployer's settings ${file}: ${problem}`);
    const logOptions = getDefaultLogOptions();
    logOptions.output = item => console.log(logLine(item));
    Initializer([
        new LogService(logOptions),
        new APIService(getDefaultOptions({
            port: c.port,
            host: "127.0.0.1",
            baseEndPoint: c.baseEndPoint,
            projectName: c.name,
            fileLimit: c.maxArchiveMb * 1024 * 1024,
            deployer: { projects_path: c.projects_path, setup_path: c.setup_path },
        })),
    ]);
}

if (require.main === module) {
    try { startDeployer(process.env.BMFK_DEPLOYER_CONFIG || process.argv[2] || deployerConfigFile()); }
    catch (e: any) { console.error(String(e?.message ?? e)); process.exit(1); }
}
