// The form for a project in `bmfk ps monit`: the same questions, hints and checks as the hub's page, on the server itself —
// so the config values are typed right here. What both forms share; a new project is made in NewProject.ts, one that
// exists is changed in EditProject.ts.

import { defaultDestination } from "./ConfigRules";
import { tokens } from "./cliPrompt";
import { IDraft, IDraftInput, checkDraft, configKeysProblem, isPortKey } from "./ProjectDraft";
import { IServerContext } from "./ProjectFiles";
import { Form, IFormChecks, IFormPage, TFormValue } from "./tui/Form";

/** What the form needs of the server. */
export interface IProjectServer {
    context(): IServerContext;
    /** The command after a switch to offer: none where root's helper reloads nginx itself. */
    onSwitch: string;
    portFree(port: number): Promise<boolean>;
}

export const PAIRS = ["config", "blueValues", "greenValues", "env"] as const;
export type TPairsKey = typeof PAIRS[number];

/** An existing project, as the form holds it. */
export interface IOpenedProject {
    name: string;
    values: Record<string, TFormValue>;
    /** Values a field can't hold, by field: the names. They stay in the file as they are. */
    kept: Record<TPairsKey, string[]>;
    /** The same for the fields of one line: their keys. */
    locked: Set<string>;
    /** How the slots spell their port. */
    portKeys: { blue: string, green: string };
    /** Its own ports: something listens there, and should. */
    ports: Set<string>;
}

export const HOW = "bmfk ps monit";
/** Time for a clean stop: what a project under pm2 is offered. */
export const PM2_FLAGS = "--kill-timeout 12000";

export abstract class ProjectForm {
    readonly form: Form;
    protected ctx: IServerContext;
    private ports = new Map<string, boolean | null>();      // whether something listens there; null: being asked
    // An existing project as it was opened: what was wrong then, and is left alone, doesn't stand in the way.
    private atFirst: { values: Record<string, TFormValue>, problems: Record<string, string> } | null = null;

    constructor(protected server: IProjectServer, private changed: () => void, protected opened: IOpenedProject | null, values: Record<string, TFormValue>) {
        this.ctx = server.context();
        this.form = new Form(this.pages(), { ...this.defaults(), ...values }, (f) => this.check(f));
    }

    protected abstract defaults(): Record<string, TFormValue>;
    /** What will be done, line by line, to be confirmed. */
    abstract summary(): string[];

    protected list(key: string): string[] { const v = this.ctx.setup?.[key]; return Array.isArray(v) ? v.filter(x => typeof x === "string" && x) : []; }
    protected users(flag: string): string[] { return (Array.isArray(this.ctx.setup?.users) ? this.ctx.setup!.users : []).filter((u: any) => u?.[flag] && u.login).map((u: any) => String(u.login)); }

    private pages(): IFormPage[] {
        const old = this.opened;
        const is = (key: string, v: string) => () => this.form.str(key) === v;
        const service = is("kind", "service"), on = (key: string) => () => this.form.on(key), fresh = () => !old;
        const systemd = is("runner", "systemd"), pm2 = is("runner", "pm2");
        const same = (v: string[]) => v.map(x => [x, x] as [string, string]);
        // What the project has is offered too, whether or not setup.json still does.
        const and = (v: string[], key: string) => Array.from(new Set([...v, ...[old?.values[key] ?? []].flat() as string[]].filter(Boolean)));
        const commands = () => and(this.list("switch_commands"), "onSwitch");
        const bluegreen = () => service() && this.form.on("bluegreen");
        const pages: IFormPage[] = [
            { title: "Basics", fields: [
                old ? { key: "name", kind: "note", label: `${old.name} — ${old.values.kind === "static" ? "a static site" : "a Node service"}`, hint: "The name and what it is can't be changed: folders, processes and backups go by them" }
                    : { key: "name", kind: "text", label: "Name", placeholder: "api.shop", hint: "Lowercase, digits, . _ - — becomes the folder name and the package name" },
                { key: "description", kind: "text", label: "Description", placeholder: () => this.form.str("name") || "Shop API" },
                { key: "kind", kind: "choice", label: "What is deployed", options: [["service", "Node service"], ["static", "static site (dist/)"]], show: fresh },
                { key: "runner", kind: "choice", label: "Runs under", options: [["systemd", "systemd (recommended)"], ["pm2", "pm2"]], show: service },
                { key: "destination", kind: "text", label: "Folder", placeholder: () => old ? "" : this.destination(), hint: () => `Cleaned on every deploy — a folder of its own, inside ${this.list("deploy_roots").join(", ") || "deploy_roots of setup.json"}` },
                { key: "deployers", kind: "picks", label: "Who may deploy it", options: () => same(and(this.users("can_deploy"), "deployers")), hint: () => this.users("can_deploy").length
                    ? "Nobody else may deploy, switch or restore it. Space ticks" : "No user in setup.json has can_deploy: add one first — npx bmfk setup-config" },
                { key: "allowedIps", kind: "text", label: "From addresses", placeholder: "any that setup.json allows", hint: "IPs and subnets, e.g. 203.0.113.7, 10.8.0.0/24 — on top of allowed_ips of setup.json" },
            ] },
            { title: "Process", show: service, fields: [
                { key: "memory_max", kind: "text", label: "Memory limit", placeholder: "none, or e.g. 1G", hint: "Killed and restarted above it", show: systemd },
                { key: "memory_high", kind: "text", label: "Soft limit", placeholder: "none, or e.g. 800M", hint: "Slowed down above it", show: systemd },
                { key: "stop_timeout", kind: "text", label: "Stop timeout, s", hint: "From SIGTERM to SIGKILL: more than the app's shutdownTimeoutMs (10 s)", show: systemd },
                { key: "node_args", kind: "text", label: "Node flags", placeholder: "--max-old-space-size=768", hint: "Separated by spaces: --flag or --flag=value", show: systemd },
                { key: "env", kind: "pairs", label: "Environment", hint: () => this.keptHint("env") + "NAME = value. F4 shows the values. Secrets go to the Config page, not here", show: systemd },
                { key: "sandbox", kind: "check", label: "Sandbox: system and home read-only, private /tmp", show: systemd },
                { key: "isolate", kind: "check", label: "Isolated: can't read the other projects, the deployer or the home folder", show: systemd },
                { key: "pm2", kind: "text", label: "pm2 flags", hint: "Separated by spaces; quote a value with spaces: --cron-restart \"10 0 * * *\"", show: pm2 },
            ] },
            { title: "Config", fields: [
                { key: "config", kind: "pairs", label: "Config values", hint: () => this.keptHint("config") + "KEY = value: put in place of _{{KEY}}_ in the shipped code. F4 shows the values, F8 removes the line. A value left empty is filled in later" },
                { key: "secrets", kind: "choice", label: "The values go to", show: service, options: [["default", "a secrets file outside the code (recommended)"], ["dir", "a secrets file in a folder"], ["file", "a secrets file at a path"], ["off", "the code"]] },
                { key: "secretsPath", kind: "text", label: "Secrets path", show: () => service() && ["dir", "file"].includes(this.form.str("secrets")),
                    placeholder: () => (this.list("secrets_roots")[0] ?? "/etc/node-secrets") + (this.form.str("secrets") === "file" ? `/${this.form.str("name") || "project"}.json` : ""),
                    hint: () => this.list("secrets_roots").length ? `Inside ${this.list("secrets_roots").join(", ")}` : "setup.json has no secrets_roots: only the default is allowed" },
            ] },
            { title: "Traffic", fields: [
                { key: "bluegreen", kind: "check", label: "Blue-green: two slots, traffic switches with bmfk activate", hint: "The new version starts beside the live one", show: service },
                { key: "bluePort", kind: "text", label: "Blue port", placeholder: "8055", hint: "Put in place of _{{PORT}}_ in the slot's code", show: bluegreen },
                { key: "greenPort", kind: "text", label: "Green port", placeholder: "8056", show: bluegreen },
                { key: "blueValues", kind: "pairs", label: "Blue's own values", hint: () => this.keptHint("blueValues") + "KEY = value: what differs between the slots, over the Config page", show: bluegreen },
                { key: "greenValues", kind: "pairs", label: "Green's own values", hint: () => this.keptHint("greenValues"), show: bluegreen },
                { key: "bluePm2", kind: "text", label: "Blue pm2 flags", show: () => bluegreen() && pm2() },
                { key: "greenPm2", kind: "text", label: "Green pm2 flags", show: () => bluegreen() && pm2() },
                { key: "onSwitch", kind: "choice", label: "After a switch", options: () => [["", "nothing"], ...same(commands())], hint: "One of switch_commands of setup.json. Root's nginx helper reloads nginx by itself", show: () => bluegreen() && commands().length > 0 },
                { key: "nginx", kind: "check", label: "nginx: the deployer writes the upstream, and the site on the first deploy", hint: () => this.list("nginx_dirs").length ? "" : "setup.json has no nginx_dirs: the deployer won't accept a project with nginx" },
                { key: "domain", kind: "text", label: "Domain", placeholder: "shop.example.com", show: on("nginx") },
                { key: "nginxDir", kind: "text", label: "nginx folder", hint: () => this.list("nginx_dirs").length ? `One of ${this.list("nginx_dirs").join(", ")}` : "", show: on("nginx") },
                { key: "upstream", kind: "text", label: "Upstream name", placeholder: () => `${this.form.str("name") || "<name>"}_backend`, show: on("nginx") },
            ] },
            { title: "Deploy", fields: [
                { key: "backup", kind: "check", label: "Back up the current version before each deploy" },
                { key: "install", kind: "check", label: "Install dependencies (npm ci)", show: service },
                { key: "omitDev", kind: "check", label: "Without devDependencies", show: () => service() && this.form.on("install") },
                { key: "migrate", kind: "check", label: "Run npm run migrate before the start", show: service },
                { key: "keepFiles", kind: "check", label: "Don't clean the folder before unpacking" },
                { key: "unpack", kind: "check", label: "Unpack the archive", hint: "Off: only the .tgz is put in the folder" },
                { key: "chmod", kind: "text", label: "chmod", placeholder: "as unpacked, or e.g. 750" },
                { key: "liveness", kind: "text", label: "Liveness URL", placeholder: "http://127.0.0.1:8055/api/liveness", hint: "Optional: asked after a deploy", show: service },
                { key: "readiness", kind: "text", label: "Readiness URL", placeholder: "http://127.0.0.1:8055/api/readiness", show: service },
                { key: "monitorUrl", kind: "text", label: "Monitor URL", placeholder: "https://<domain>", hint: "What the hub opens, e.g. https://shop.example.com/api/sm/html", show: service },
                { key: "emails", kind: "text", label: "Emails", placeholder: "ops@example.com", hint: "Deploys, failures, alerts. Separated by commas" },
                { key: "phones", kind: "text", label: "Phones", placeholder: "+37120000000", hint: "SMS through the notifier" },
            ] },
            { title: "Access", fields: [
                { key: "review", kind: "check", label: "Deploy review: uploads wait for approval, one decline rejects", hint: () => this.users("can_review").length ? "" : "No user in setup.json has can_review: add one first — npx bmfk setup-config" },
                { key: "reviewers", kind: "picks", label: "Reviewers", options: () => same(and(this.users("can_review"), "reviewers")), show: on("review") },
                { key: "mode", kind: "choice", label: "Approval", options: [["any", "any one reviewer"], ["all", "every reviewer"]], show: on("review") },
                { key: "hours", kind: "text", label: "Links live, hours", show: on("review") },
                { key: "login", kind: "choice", label: "deploy.json is for", options: () => same(this.form.picked("deployers")), hint: () => this.form.picked("deployers").length
                    ? "The user whose key signs the deploys" : "Choose who may deploy it first, on the Basics page", show: fresh },
                { key: "host", kind: "text", label: "Upload URL", placeholder: "https://deployer.example.com/api/pckg/add", hint: "The deployer's address, as seen from where you deploy", show: fresh },
            ] },
        ];
        if (old?.locked.size) for (const p of pages)
            p.fields = p.fields.map(f => old.locked.has(f.key) ? { key: f.key, kind: "note", label: f.label, hint: "Kept as it is in the file: a line of text can't hold it. Change it there", show: f.show } : f);
        return pages;
    }

    private keptHint(key: TPairsKey) {
        const names = this.opened?.kept[key] ?? [];
        return names.length ? `Kept as in the file, not shown (several lines, or not text): ${names.join(", ")}. ` : "";
    }

    private destination() {
        const f = this.form;
        return defaultDestination(f.str("name") || "<name>", f.str("kind") === "static" ? "static" : "service", this.ctx.setup?.deploy_roots);
    }

    private portKey(slot: "blue" | "green") { return this.opened?.portKeys[slot] ?? "PORT"; }

    private input(f: Form): IDraftInput {
        const names = (key: TPairsKey) => [...f.pairs(key).map(([n]) => n), ...this.opened?.kept[key] ?? []];
        // A slot of an existing project may do without a port of its own.
        const slot = (s: "blue" | "green") => [...(!this.opened || f.str(`${s}Port`) ? [this.portKey(s)] : []), ...names(`${s}Values`)];
        return {
            name: f.str("name"), description: f.str("description"), kind: f.str("kind"), runner: f.str("runner"), destination: f.str("destination"),
            unpack: f.on("unpack"), ignoreDirectoryClean: f.on("keepFiles"), backup: f.on("backup"), install: f.on("install"), omitDev: f.on("install") && f.on("omitDev"),
            migrate: f.on("migrate"), chmod: f.str("chmod"),
            configKeys: names("config"), secrets: { mode: f.str("secrets"), path: f.str("secretsPath"), always: !!this.opened },
            systemd: { node_args: tokens(f.str("node_args")), env: Object.fromEntries(f.pairs("env")), memory_max: f.str("memory_max"), memory_high: f.str("memory_high"),
                stop_timeout: f.str("stop_timeout"), sandbox: f.on("sandbox"), isolate: f.on("isolate") },
            pm2Attributes: tokens(f.str("pm2")),
            bluegreen: f.on("bluegreen") ? { blueKeys: slot("blue"), greenKeys: slot("green"), bluePm2: tokens(f.str("bluePm2")), greenPm2: tokens(f.str("greenPm2")), onSwitch: tokens(f.str("onSwitch")) } : null,
            nginx: f.on("nginx") ? { configDir: f.str("nginxDir"), domain: f.str("domain"), upstreamName: f.str("upstream") } : null,
            liveness: f.str("kind") === "service" ? f.str("liveness") : "", readiness: f.str("kind") === "service" ? f.str("readiness") : "",
            monitorUrl: f.str("kind") === "service" ? f.str("monitorUrl") : "", emails: f.str("emails"), phones: f.str("phones"),
            reviewers: f.on("review") ? f.picked("reviewers") : [], reviewMode: f.str("mode"), reviewHours: f.str("hours"),
            deployers: f.picked("deployers"), allowedIps: f.str("allowedIps"), host: f.str("host"),
        };
    }

    /** What the config's keys are set to, for withValues. */
    protected configValues() {
        const f = this.form;
        const slot = (s: "blue" | "green") => ({ ...(f.str(`${s}Port`) ? { [this.portKey(s)]: f.str(`${s}Port`) } : {}), ...Object.fromEntries(f.pairs(`${s}Values`)) });
        return { config: Object.fromEntries(f.pairs("config")), ...(f.on("bluegreen") ? { blue: slot("blue"), green: slot("green") } : {}) };
    }

    private check(f: Form): IFormChecks {
        // deploy.json signs as one of those who may deploy.
        const deployers = f.picked("deployers"), old = this.opened;
        if (!old && !deployers.includes(f.str("login"))) f.values.login = deployers[0] ?? "";
        const found = checkDraft(this.input(f), old ? "" : f.str("login"), this.ctx).problems;
        const problems: Record<string, string> = {}, warnings: Record<string, string> = {};
        const service = f.str("kind") === "service", bluegreen = service && f.on("bluegreen");
        // By the field it is in, before what the shared check says of the slots as a whole.
        const shown: Record<TPairsKey, boolean> = { config: true, env: service && f.str("runner") === "systemd", blueValues: bluegreen, greenValues: bluegreen };
        for (const key of PAIRS) {
            if (!shown[key]) continue;
            const names = f.pairs(key).map(([n]) => n), kept = names.find(n => old?.kept[key].includes(n));
            const problem = names.some(n => !n) ? "a value without a name"
                : kept ? `${kept} is in the file already, with a value that can't be shown here: change it there`
                : key === "env" ? (new Set(names).size !== names.length ? "a name is listed twice" : null)
                : key !== "config" && names.some(isPortKey) ? "the port has a field of its own" : configKeysProblem(names);
            if (problem) problems[key] = problem;
        }
        for (const [k, text] of Object.entries(found)) {
            // Said at the field it is about.
            if (k === "login" || k === "host") { if (!old && (k === "host" || deployers.length)) problems[k] = text; }
            else if (k === "systemd") problems[["memory_max", "memory_high", "stop_timeout", "node_args", "env", "isolate"].find(x => text.startsWith(x)) ?? "memory_max"] ??= text;
            else if (k === "secrets") problems.secretsPath = text;
            else if (k === "nginx") problems[/domain/.test(text) ? "domain" : /upstream/.test(text) ? "upstream" : "nginxDir"] = text;
            else if (k === "bluegreen") { if (!problems.blueValues && !problems.greenValues) problems.onSwitch = text; }
            else problems[k === "form" ? "" : k] ??= text;
        }
        // Left to checkDraft, an empty one would quietly be the folder a new project gets.
        if (old && !f.str("destination")) problems.destination = "required";
        // Left to checkDraft, anything that is not a number would quietly be 24.
        if (f.on("review") && !(/^\d{1,3}$/.test(f.str("hours")) && Number(f.str("hours")) >= 1 && Number(f.str("hours")) <= 168)) problems.hours = "1 to 168";
        if (f.on("review") && !f.picked("reviewers").length) problems[this.users("can_review").length ? "reviewers" : "review"] = this.users("can_review").length ? "at least one" : "nobody can review: no user in setup.json has can_review";
        if (bluegreen) {
            for (const key of ["bluePort", "greenPort"]) {
                const port = f.str(key);
                if (!/^[1-9]\d{0,4}$/.test(port) || Number(port) > 65535) problems[key] = "a port number";
                else if (key === "greenPort" && port === f.str("bluePort")) problems[key] = "must differ from the blue port";
                else this.portWarning(port, key, warnings);
            }
        } else {
            const port = f.pairs("config").find(([n]) => isPortKey(n));
            if (port && /^[1-9]\d{0,4}$/.test(port[1].trim())) this.portWarning(port[1].trim(), "config", warnings);
            if (f.on("nginx") && !port) warnings.nginx = "nginx passes the requests to the app's port: add PORT on the Config page, or the first deploy fails";
        }
        if (old) {
            this.atFirst ??= { values: structuredClone(f.values), problems: { ...problems } };
            this.changeWarnings(f, warnings);
            for (const [k, text] of Object.entries(problems)) {
                if (this.atFirst.problems[k] !== text || JSON.stringify(f.values[k]) !== JSON.stringify(this.atFirst.values[k])) continue;
                delete problems[k];
                warnings[k] = text;
            }
        }
        // The folder follows the name: what is wrong with it shows while the name is typed.
        return { problems, warnings, now: f.str("name") ? ["destination"] : [] };
    }

    // What a change leaves behind on the server: the deployer doesn't undo what the old config did.
    private changeWarnings(f: Form, warnings: Record<string, string>) {
        const old = this.opened!, name = old.name;
        const was = (key: string) => String(old.values[key] ?? "").trim(), had = (key: string) => old.values[key] === true;
        const moved = (key: string) => f.str(key) !== was(key);
        const say = (key: string, text: string) => { warnings[key] = warnings[key] ? `${warnings[key]}; ${text}` : text; };
        const pm2Names = had("bluegreen") ? `${name}-blue ${name}-green` : name;
        if (f.str("destination") && moved("destination")) say("destination", `the next deploy goes to the new folder; the old one and its backups stay in ${was("destination")}`);
        if (f.str("kind") !== "service") { /* no process, no slots */ }
        else if (moved("runner")) say("runner", was("runner") === "pm2"
            ? `what runs under pm2 is not stopped: after the next deploy remove it (pm2 delete ${pm2Names}, then pm2 save), or two copies run`
            : `what runs under systemd is not stopped: stop it yourself (npx bmfk ps stop ${name}), or two copies run`);
        else if (f.on("bluegreen") !== had("bluegreen")) say("bluegreen", had("bluegreen")
            ? `the next deploy cleans the folder, the slots' files too, and doesn't stop the slots: stop them yourself (${was("runner") === "pm2" ? `pm2 delete ${pm2Names}, then pm2 save` : `npx bmfk ps stop ${name}`}). The app's port is PORT on the Config page`
            : `what runs now is not a slot and is not stopped: after the first deploy stop it yourself (${was("runner") === "pm2" ? `pm2 delete ${name}, then pm2 save` : "by its id from npx bmfk ps list"})`);
        if (had("nginx")) {
            const site = `${was("nginxDir")}/${name}.server.conf`;
            if (!f.on("nginx")) say("nginx", `the files of ${name} in ${was("nginxDir")} stay, and the deployer no longer changes them`);
            else if (moved("nginxDir")) say("nginxDir", `the old files stay in ${was("nginxDir")}: remove them, or nginx has two upstreams of one name`);
            else {
                if (moved("domain")) say("domain", `the site was made once and isn't rewritten: change server_name in ${site} yourself`);
                if (moved("upstream")) say("upstream", `change it in proxy_pass in ${site} too, or nginx refuses the config`);
            }
        }
        const any = f.pairs("config").length + f.pairs("blueValues").length + f.pairs("greenValues").length;
        const before = PAIRS.some(k => k !== "env" && ((old.values[k] as unknown[]).length || old.kept[k].length));
        if (f.str("kind") === "service" && f.str("secrets") === "off" && any && !before) say("secrets", "the values go into the deployed code: a secrets file is the safer place");
    }

    // Said, not refused: the other project may be on its way out.
    private portWarning(port: string, key: string, warnings: Record<string, string>) {
        const other = this.ctx.ports.get(port);
        if (other) { warnings[key] = `port ${port} is in the config of "${other}" too`; return; }
        if (this.opened?.ports.has(port)) return;
        const free = this.ports.get(port);
        if (free === false) warnings[key] = `something listens on port ${port} already`;
        if (free !== undefined) return;
        this.ports.set(port, null);
        void this.server.portFree(Number(port)).then(ok => { this.ports.set(port, ok); this.form.recheck(); this.changed(); }, () => { });
    }

    protected draft(): IDraft { return checkDraft(this.input(this.form), this.opened ? "" : this.form.str("login"), this.ctx); }

    /** Against the server as it is now; true — it can be written, and `summary` says what will be. */
    ready(): boolean { this.ctx = this.server.context(); return this.form.submit(); }
}
