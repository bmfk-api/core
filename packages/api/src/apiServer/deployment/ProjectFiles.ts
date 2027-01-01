// The deployer's files as the commands on its server see them: what a project is checked against, and the one way a
// project's config gets into the projects folder, a new one or a changed one.

import fs from "fs";
import os from "os";
import path from "path";
import { IDeployerFolders } from "./DeployerInit";
import { IDraftContext } from "./ProjectDraft";
import { DeployLog } from "./DeployLog";
import { oldProjectFormat, projectNameProblem } from "./ConfigRules";

const readJson = (file: string): any => { try { return JSON.parse(fs.readFileSync(file, "utf-8") || "{}"); } catch { return null; } };

/** Every project config of the deployer, by file name; null: the file can't be read. Not the deployer's own files. */
export function projectConfigs(projectsPath: string): { file: string, cfg: any | null }[] {
    return fs.readdirSync(projectsPath).filter(n => n.endsWith(".json") && !n.endsWith("_state_.json") && !n.startsWith(".")).sort()
        .map(file => ({ file, cfg: readJson(path.join(projectsPath, file)) }));
}

/**
 * The deployer's own folders. `dir` — where the command was started, or the folder it was given — is one of them only
 * when a deployer really is there; started in /var/node, it would otherwise overlap every project.
 */
export const deployerDirs = (d: IDeployerFolders, dir: string): string[] =>
    [d.projectsPath, d.setupPath, ...(fs.existsSync(path.join(dir, "bin", "Main.js")) ? [path.resolve(dir)] : [])];

const portIn = (c: any): string | null => {
    const k = Object.keys(c ?? {}).find(x => x.toLowerCase() === "port");
    return k && /^\d+$/.test(String(c[k])) ? String(c[k]) : null;
};

export interface IServerContext extends IDraftContext {
    deployer: IDeployerFolders;
    setupFile: string;
    /** Ports the other projects have in their configs: the port → whose it is. */
    ports: Map<string, string>;
}

/** What a project on this deployer is checked against, read now. `except`: the file of the project that is being changed. */
export function serverContext(deployer: IDeployerFolders, dir = process.cwd(), except?: string): IServerContext {
    const setupFile = path.join(deployer.setupPath, "setup.json");
    const setup = readJson(setupFile);
    const configs = projectConfigs(deployer.projectsPath).filter(c => c.file !== except).map(c => c.cfg).filter(c => typeof c?.name === "string");
    const ports = new Map<string, string>();
    for (const c of configs)
        for (const [what, values] of [["", c.config], [" blue", c.bluegreen?.blue_config], [" green", c.bluegreen?.green_config]] as const) {
            const port = portIn(values);
            if (port && !ports.has(port)) ports.set(port, c.name + what);
        }
    let origin = "";
    try { origin = new URL(setup?.review_url).origin; } catch { }
    return {
        deployer, setupFile, setup, ports,
        others: configs.map(c => ({ name: c.name, destination: c.destination })),
        deployerDirs: deployerDirs(deployer, dir),
        uploadUrl: origin ? `${origin}${deployer.baseEndPoint}pckg/add` : "",
    };
}

/** Who runs this command, for the journal: the system user, and who became that user with sudo or `bmfk --as`. */
export function operatorName(): string {
    let me = "";
    try { me = os.userInfo().username; } catch { me = `uid ${process.getuid?.() ?? "?"}`; }
    const by = process.env.BMFK_AS_BY || process.env.SUDO_USER || "";
    return by !== me && /^[A-Za-z0-9._-]{1,64}$/.test(by) ? `${by} (as ${me})` : me;
}

/** Says in the deploy journal who made the project; the deployer itself only sees that a file appeared. */
export const journalNewProject = (projectsPath: string, name: string, how: string) =>
    new DeployLog(path.join(projectsPath, ".audit")).add({ project: name, action: "config", result: "ok", user: operatorName(), detail: `new project made with ${how}` });

/** Why this user can't add or change projects here, or null: a config of another owner is one the deployer can't read. */
export function cannotAddProjects(projectsPath: string): string | null {
    try {
        const owner = fs.statSync(projectsPath).uid, me = process.getuid?.();
        if (me !== undefined && owner !== me) return `${projectsPath} belongs to another user (uid ${owner}) — run this as the deployer's user: bmfk --as <user> ps monit`;
        fs.accessSync(projectsPath, fs.constants.W_OK | fs.constants.X_OK);
        return null;
    } catch (e: any) { return `can't write to ${projectsPath} (${e?.code ?? e?.message})`; }
}

/** Writes a new project's config, private to the deployer. Never over a file that is there. Returns its path. */
export function addProject(projectsPath: string, project: Record<string, any>, how: string): string {
    const file = path.join(projectsPath, `${project.name}.json`);
    let fd: number;
    try { fd = fs.openSync(file, "wx", 0o600); }
    catch (e: any) { throw new Error(e?.code === "EEXIST" ? `${file} is already there — not overwritten` : `can't write ${file} (${e?.code ?? e?.message})`); }
    try {
        fs.writeFileSync(fd, JSON.stringify(project, null, 4) + "\n", "utf-8");
        fs.closeSync(fd);
    } catch (e: any) {
        // Ours and not complete (a full disk): better no project than half of one.
        try { fs.closeSync(fd); } catch { }
        fs.rmSync(file, { force: true });
        throw new Error(`can't write ${file} (${e?.code ?? e?.message})`);
    }
    journalNewProject(projectsPath, project.name, how);
    return file;
}

/** A project's config as it was when it was opened: `save` writes over exactly this text. */
export interface IProjectFile { path: string; text: string; cfg: Record<string, any> }

/** Reads a project's config to change it; throws why it can't be. `file`: its name in the projects folder. */
export function openProject(projectsPath: string, file: string): IProjectFile {
    const at = path.join(projectsPath, file);
    let text: string, cfg: any;
    try { text = fs.readFileSync(at, "utf-8"); } catch (e: any) { throw new Error(`can't read ${at} (${e?.code ?? e?.message})`); }
    // The parser's own message quotes the file.
    try { cfg = JSON.parse(text); } catch { throw new Error(`${at} is not valid JSON: repair it in an editor first`); }
    if (!cfg || typeof cfg !== "object" || Array.isArray(cfg)) throw new Error(`${at} is not a project's config`);
    const name = projectNameProblem(cfg.name), old = name ? null : oldProjectFormat(cfg);
    if (name) throw new Error(`${at}: ${name}`);
    if (old) throw new Error(`an old project config format (${old}); convert it first: npx bmfk migrate-configs ${projectsPath}`);
    return { path: at, text, cfg };
}

/** Why what was opened can't be written over, or null. */
export function fileChanged(opened: IProjectFile): string | null {
    let now: string | null = null;
    try { now = fs.readFileSync(opened.path, "utf-8"); } catch { }
    return now === opened.text ? null : `${opened.path} was ${now === null ? "removed" : "changed"} while the form was open: leave the form and open it again`;
}

/** Writes a changed config in place of the one that was opened: whole or not at all. `changed`: names for the journal, never values. */
export function saveProject(opened: IProjectFile, project: Record<string, any>, how: string, changed: string[]): void {
    const no = fileChanged(opened);
    if (no) throw new Error(no);
    // Where a link leads, so the link stays one. The name begins with a dot: the deployer doesn't read such files.
    const file = fs.realpathSync(opened.path), tmp = path.join(path.dirname(file), `.${path.basename(file)}.${process.pid}.tmp`);
    let mine = false;
    try {
        const fd = fs.openSync(tmp, "wx", 0o600);
        mine = true;
        try { fs.writeFileSync(fd, JSON.stringify(project, null, 4) + "\n", "utf-8"); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
        fs.renameSync(tmp, file);
    } catch (e: any) {
        if (mine) fs.rmSync(tmp, { force: true });
        throw new Error(`can't write ${file} (${e?.code ?? e?.message}): it is as it was`);
    }
    new DeployLog(path.join(path.dirname(opened.path), ".audit"))
        .add({ project: project.name, action: "config", result: "ok", user: operatorName(), detail: `changed with ${how}: ${changed.join(", ")}` });
}
