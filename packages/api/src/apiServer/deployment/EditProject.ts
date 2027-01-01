// An existing project in the form of `bmfk ps monit`. The file stays what it was except for what was changed in the form:
// two configs are built from the form, as it was opened and as it is now, and only what differs between them is put into
// the file. So nothing is lost that the form doesn't know, can't show, or shows as a default that the file leaves out.

import { PROJECT_CONFIG_MODEL } from "./ConfigService";
import { Validator } from "../helper/Validator";
import { isPortKey, withValues } from "./ProjectDraft";
import { IProjectFile, fileChanged, saveProject } from "./ProjectFiles";
import { HOW, IOpenedProject, IProjectServer, PAIRS, PM2_FLAGS, ProjectForm, TPairsKey } from "./ProjectForm";
import { MAX_TEXT, TFormValue, TPairs } from "./tui/Form";

export interface IEditServer extends IProjectServer { project: IProjectFile }

type TDoc = Record<string, any>;
const isObject = (v: unknown): v is TDoc => !!v && typeof v === "object" && !Array.isArray(v);
// What a field of one line can hold and give back unchanged.
const fits = (v: unknown) => v === undefined || v === null || ["string", "number", "boolean"].includes(typeof v) && !/[\x00-\x1f\x7f-\x9f]/.test(String(v)) && String(v).length <= MAX_TEXT;

/** Flags as one line that `tokens` takes apart into the same; null: there is no such line. */
export function flagsLine(list: string[]): string | null {
    const line: string[] = [];
    for (const x of list) {
        if (/^[^\s"'][^\s]*$/.test(x)) line.push(x);
        else if (!x.includes('"')) line.push(`"${x}"`);
        else if (!x.includes("'")) line.push(`'${x}'`);
        else return null;
    }
    return line.join(" ");
}

/** An existing config as the form holds it. */
export function openValues(cfg: TDoc): IOpenedProject {
    const values: Record<string, TFormValue> = {}, locked = new Set<string>(), ports = new Set<string>();
    const kept = Object.fromEntries(PAIRS.map(k => [k, []])) as unknown as Record<TPairsKey, string[]>;
    const text = (key: string, v: unknown) => { if (fits(v)) values[key] = String(v ?? "").trim(); else locked.add(key); };
    const words = (v: unknown): string[] => (Array.isArray(v) ? v : typeof v === "string" ? v.split(/[\s,]+/) : []).filter(x => x !== null && x !== undefined && x !== "").map(String);
    const flags = (key: string, v: unknown) => text(key, flagsLine(words(v)) ?? {});
    const pairs = (key: TPairsKey, o: unknown, skip = "") => {
        const rows: TPairs = [];
        for (const [k, v] of Object.entries(isObject(o) ? o : {})) {
            if (k === skip) continue;
            if (fits(v)) rows.push([k, String(v ?? "")]); else kept[key].push(k);
        }
        values[key] = rows;
    };
    const service = cfg.runner !== "none", sd: TDoc = isObject(cfg.systemd) ? cfg.systemd : {};
    values.name = cfg.name;
    values.kind = service ? "service" : "static";
    values.runner = cfg.runner === "pm2" ? "pm2" : "systemd";
    text("description", cfg.description);
    text("destination", cfg.destination);
    values.deployers = words(cfg.deployers);
    text("allowedIps", words(cfg.allowed_ips).join(", "));

    text("memory_max", sd.memory_max);
    text("memory_high", sd.memory_high);
    text("stop_timeout", sd.stop_timeout ?? 15);
    flags("node_args", sd.node_args);
    pairs("env", sd.env);
    values.sandbox = sd.sandbox !== false;
    values.isolate = sd.isolate === true;
    // Not under pm2 yet: what a new project is offered.
    if (cfg.runner === "pm2" || cfg.pm2_attributes) flags("pm2", cfg.pm2_attributes);

    pairs("config", cfg.config);
    const secrets = isObject(cfg.secrets) ? cfg.secrets : cfg.secrets ? {} : null;
    values.secrets = !secrets ? "off" : secrets.dir ? "dir" : secrets.file ? "file" : "default";
    text("secretsPath", secrets?.dir || secrets?.file);

    const bg: TDoc = isObject(cfg.bluegreen) ? cfg.bluegreen : {}, portKeys = { blue: "PORT", green: "PORT" };
    values.bluegreen = !!(bg.blue_config && bg.green_config);
    for (const slot of ["blue", "green"] as const) {
        const own: TDoc = isObject(bg[`${slot}_config`]) ? bg[`${slot}_config`] : {};
        // A port that isn't a line of text is kept with the slot's other values.
        const key = Object.keys(own).find(k => isPortKey(k) && fits(own[k]));
        if (key) portKeys[slot] = key;
        text(`${slot}Port`, key && own[key]);
        pairs(`${slot}Values`, own, key);
        flags(`${slot}Pm2`, bg[`${slot}_pm2_attributes`]);
    }
    // Chosen whole, as setup.json has it: a command is never taken apart here but at its spaces.
    const hook = words(bg.on_switch);
    if (hook.some(x => /[\s"']/.test(x))) locked.add("onSwitch"); else if (values.bluegreen || hook.length) values.onSwitch = hook.join(" ");
    values.nginx = isObject(cfg.nginx);
    text("domain", cfg.nginx?.domain);
    if (values.nginx) text("nginxDir", cfg.nginx.config_dir);
    text("upstream", cfg.nginx?.upstream_name);

    // What the deployer goes by: on is what is truthy, and left out is off.
    for (const [key, v] of [["backup", cfg.backup], ["install", cfg.install], ["omitDev", cfg.omitDev], ["migrate", cfg.migrate], ["keepFiles", cfg.ignoreDirectoryClean], ["unpack", cfg.unpack]] as const)
        values[key] = !!v;
    text("chmod", cfg.chmod ? String(cfg.chmod).padStart(3, "0") : "");
    text("liveness", cfg.liveness);
    text("readiness", cfg.readiness);
    text("monitorUrl", cfg.monitor_url);
    text("emails", words(cfg.email).join(", "));
    text("phones", words(cfg.phone).join(", "));

    values.reviewers = words(cfg.reviewers);
    values.review = values.reviewers.length > 0;
    values.mode = cfg.review?.mode === "all" ? "all" : "any";
    text("hours", cfg.review?.ttl_hours ?? 24);

    for (const o of [cfg.config, bg.blue_config, bg.green_config])
        for (const [k, v] of Object.entries(isObject(o) ? o : {})) if (isPortKey(k) && v) ports.add(String(v));
    return { name: cfg.name, values, kept, locked, portKeys, ports };
}

interface IChange { name: string; was: unknown; now: unknown }

/** Puts into `doc` what differs between `a` and `b`, and nothing else. Returns what that was. */
export function applyChanges(doc: TDoc, a: TDoc, b: TDoc, at = ""): IChange[] {
    const out: IChange[] = [];
    for (const k of new Set([...Object.keys(a), ...Object.keys(b)])) {
        const was = a[k], now = b[k], name = at + k;
        if (JSON.stringify(was) === JSON.stringify(now)) continue;
        if (isObject(was) && isObject(now)) {
            const own = isObject(doc[k]) ? doc[k] : {}, changes = applyChanges(own, was, now, name + ".");
            if (!changes.length) continue;
            out.push(...changes);
            doc[k] = own;
            // Left with nothing in them these two mean the same as left out.
            if ((k === "systemd" || k === "env") && !Object.keys(own).length) delete doc[k];
            continue;
        }
        out.push({ name, was, now });
        if (now === undefined) { delete doc[k]; continue; }
        // A number stays a number in the file: 8055, not "8055".
        const old = doc[k];
        doc[k] = typeof old === "number" && typeof now === "string" && String(Number(now)) === now ? Number(now)
            : typeof old === "boolean" && (now === "true" || now === "false") ? now === "true" : now;
    }
    return out;
}

// Values nobody should see on a screen; a port is shown in the form as it is.
const isSecret = (name: string) => /^(config|systemd\.env|bluegreen\.(blue|green)_config)\./.test(name) && !/\.port$/i.test(name);

export class EditProject extends ProjectForm {
    readonly name: string;
    private file: IProjectFile;
    private before: TDoc;

    constructor(server: IEditServer, changed: () => void) {
        const opened = openValues(server.project.cfg);
        super(server, changed, opened, opened.values);
        this.file = server.project;
        this.name = opened.name;
        this.before = this.config();
    }

    // For what the project doesn't have yet, once it is turned on.
    protected defaults() { return { nginxDir: this.list("nginx_dirs")[0] ?? "", onSwitch: this.server.onSwitch, pm2: PM2_FLAGS }; }

    // The config the form stands for now, without the token.
    private config(): TDoc {
        const p = withValues(this.draft().project, this.configValues());
        delete p.token;
        // Ticked off and on again they are in another order, and nothing has changed.
        for (const k of ["deployers", "reviewers"]) if (p[k]) p[k] = [...p[k]].sort();
        // Always there, so that what the form doesn't show in them outlives the last setting it does.
        p.systemd = { ...p.systemd, env: p.systemd?.env ?? {} };
        return p;
    }

    private result(): { cfg: TDoc, changes: IChange[] } {
        const cfg = structuredClone(this.file.cfg);
        return { cfg, changes: applyChanges(cfg, this.before, this.config()) };
    }

    ready(): boolean {
        if (!super.ready()) return false;
        const no = fileChanged(this.file) ?? (this.result().changes.length ? null : "nothing is changed");
        if (no) this.form.message = no;
        return !no;
    }

    summary(): string[] {
        const f = this.form, empty = f.pairs("config").filter(([, v]) => !v).map(([n]) => n);
        const show = (v: unknown) => Array.isArray(v) ? v.join(", ") : isObject(v) ? "on" : v === "" ? "empty" : String(v);
        return [
            ...this.result().changes.map(({ name, was, now }) =>
                now === undefined ? `− ${name}`
                    : isSecret(name) ? `${was === undefined ? "+" : "~"} ${name}${was === undefined ? "" : ": another value"}`
                    : was === undefined ? `+ ${name}: ${show(now)}` : `~ ${name}: ${show(was)} → ${show(now)}`),
            ...Object.values(f.checks.warnings).map(w => `! ${w}`),
            ...(empty.length ? [`! no value yet: ${empty.join(", ")}`] : []),
        ];
    }

    /** Writes the changed config over the one that was opened. */
    async save(): Promise<void> {
        const { cfg, changes } = this.result();
        // What the deployer's schema had against the file before is not this change's to answer for.
        const errors = async (c: TDoc) => await Validator.validateStructure(PROJECT_CONFIG_MODEL, structuredClone(c)) ?? [];
        const old = await errors(this.file.cfg), now = (await errors(cfg)).filter(e => !old.includes(e));
        if (now.length) throw new Error(now.join("; "));
        saveProject(this.file, cfg, HOW, changes.map(c => c.name));
    }
}
