// A new project's config from what was typed into a form: the one place that checks it and builds it, for the hub, the
// console (`bmfk ps monit`) and `bmfk project-config`. The website has its own (ConfigRules.buildProject): it runs in a
// browser and knows nothing of the server.
//
// Config values never come here — only the names of the keys; whoever has the values puts them in with withValues().

import crypto from "crypto";
import { PasswordHash } from "../helper/PasswordHash";
import { IpAllowList } from "../helper/IpAllowList";
import { Validator } from "../helper/Validator";
import { PROJECT_CONFIG_MODEL } from "./ConfigService";
import { defaultDestination, deployerLoginProblem, deployUrlProblem, monitorUrlProblem, projectNameProblem, settingsProblems } from "./ConfigRules";
import { projectBoundsProblems } from "./DeployBounds";
import { isDomainList } from "./NginxTemplates";

/** What a project is checked against: the deployer it is for. */
export interface IDraftContext {
    /** setup.json; null when there is none here — then nothing is checked against it. */
    setup: Record<string, any> | null;
    others: { name: string, destination?: string }[];
    /** The deployer's own folders, which no project may touch. */
    deployerDirs: string[];
    /** …/pckg/add of this deployer, when the form leaves it empty. */
    uploadUrl: string;
}

/** What the form holds. Lists are arrays, or text separated by spaces and commas. */
export interface IDraftInput {
    name?: unknown; description?: unknown; kind?: unknown; runner?: unknown; destination?: unknown;
    unpack?: unknown; ignoreDirectoryClean?: unknown; backup?: unknown; install?: unknown; omitDev?: unknown; migrate?: unknown; chmod?: unknown;
    configKeys?: unknown;
    /** `always`: kept also while there is no value to put in the file, as a project that is being changed has it. */
    secrets?: { mode?: unknown, path?: unknown, always?: boolean } | null;
    systemd?: Record<string, any> | null; pm2Attributes?: unknown;
    bluegreen?: { blueKeys?: unknown, greenKeys?: unknown, bluePm2?: unknown, greenPm2?: unknown, onSwitch?: unknown } | null;
    nginx?: { configDir?: unknown, domain?: unknown, upstreamName?: unknown } | null;
    liveness?: unknown; readiness?: unknown; monitorUrl?: unknown; emails?: unknown; phones?: unknown;
    reviewers?: unknown; reviewMode?: unknown; reviewHours?: unknown;
    deployers?: unknown; allowedIps?: unknown; host?: unknown;
}

export interface IDraft {
    /** What is wrong, by field: name, destination, host, login, config, systemd, … or "form". Empty = fine. */
    problems: Record<string, string>;
    /** The config without its token. */
    project: Record<string, any>;
    host: string;
    login: string;
    /** What else has to be done on the server. */
    notes: string[];
}

const s = (v: unknown) => String(v ?? "").trim();
const list = (v: unknown) => (Array.isArray(v) ? v : String(v ?? "").split(/[\s,]+/)).map(x => String(x).trim()).filter(Boolean);
const unique = (v: unknown) => Array.from(new Set(list(v)));

export function emailsProblem(v: unknown): string | null {
    const bad = list(v).find(e => !/^[^\s@]+@[^\s@]+$/.test(e));
    return bad ? `"${bad}" is not an email` : null;
}

export function phonesProblem(v: unknown): string | null {
    const bad = list(v).find(x => !/^\+?[0-9]{6,15}$/.test(x));
    return bad ? `"${bad}": digits with an optional +, e.g. +37120000000` : null;
}

export function destinationProblem(d: string): string | null {
    return d.startsWith("/") && !/^\/(var|etc|home|usr|opt|srv|tmp|root)?\/?$/.test(d) && !/['\\\n]/.test(d) ? null : "an absolute folder of its own";
}

// Three digits: no setuid, setgid or sticky bit on deployed files.
export const chmodProblem = (v: string) => !v || /^0?[0-7]{3}$/.test(v) ? null : "three octal digits, e.g. 750";

export const configKeysProblem = (keys: string[]) =>
    keys.some(k => !/^[A-Za-z0-9_]+$/.test(k)) ? "letters, digits and _ only" : new Set(keys).size !== keys.length ? "a key is listed twice" : null;

export const isPortKey = (k: string) => k.toLowerCase() === "port";

/** Checks everything at once and builds the config. Quick enough to run on every key typed. */
export function checkDraft(a: IDraftInput, user: unknown, ctx: IDraftContext): IDraft {
    const name = s(a.name), kind: "service" | "static" = a.kind === "static" ? "static" : "service", service = kind === "service";
    const runner = !service ? "none" : a.runner === "pm2" ? "pm2" : "systemd";
    const login = s(user);
    const setup = ctx.setup ?? {};
    const destination = s(a.destination) || defaultDestination(name, kind, setup.deploy_roots);
    const host = s(a.host) || ctx.uploadUrl;

    const problems: Record<string, string> = {};
    const p = (field: string, problem: string | null | undefined) => { if (problem && !problems[field]) problems[field] = problem; };
    const url = (v: string) => /^https?:\/\/[^\s]+$/.test(v) ? null : "an http(s) address";
    p("name", name ? projectNameProblem(name) : "required");
    if (name && ctx.others.some(o => o.name === name)) p("name", `"${name}" already exists on this deployer`);
    p("destination", destinationProblem(destination));
    p("host", deployUrlProblem(host));
    p("login", deployerLoginProblem(login));

    const configKeys = list(a.configKeys);
    p("config", configKeysProblem(configKeys));

    const systemd: Record<string, unknown> = {};
    if (runner === "systemd") {
        const sd = a.systemd ?? {};
        const nodeArgs = list(sd.node_args), env = sd.env && typeof sd.env === "object" ? sd.env : {};
        if (nodeArgs.length) systemd.node_args = nodeArgs;
        if (Object.keys(env).length) systemd.env = Object.fromEntries(Object.entries(env).map(([k, v]) => [s(k), String(v ?? "")]));
        if (s(sd.memory_high)) systemd.memory_high = s(sd.memory_high);
        if (s(sd.memory_max)) systemd.memory_max = s(sd.memory_max);
        if (s(sd.stop_timeout) && Number(sd.stop_timeout) !== 15) systemd.stop_timeout = Number(sd.stop_timeout);
        if (sd.sandbox === false) systemd.sandbox = false;
        if (sd.isolate === true) systemd.isolate = true;
        p("systemd", settingsProblems(systemd)[0]?.replace(/^systemd\./, ""));
    }
    const pm2Attributes = runner === "pm2" ? list(a.pm2Attributes) : [];

    const chmod = s(a.chmod);
    p("chmod", chmodProblem(chmod));
    const liveness = s(a.liveness), readiness = s(a.readiness);
    if (liveness) p("liveness", url(liveness));
    if (readiness) p("readiness", url(readiness));
    const emails = list(a.emails), phones = list(a.phones);
    p("emails", emailsProblem(emails));
    p("phones", phonesProblem(phones));

    let bluegreen: Record<string, unknown> | null = null, slotKeys: string[] = [];
    if (service && a.bluegreen) {
        const bg = a.bluegreen, blue = list(bg.blueKeys), green = list(bg.greenKeys), onSwitch = list(bg.onSwitch);
        slotKeys = [...blue, ...green];
        p("bluegreen", configKeysProblem(blue) ?? configKeysProblem(green) ?? (onSwitch.length && !onSwitch[0].startsWith("/") ? "the command after a switch must start with an absolute path" : null));
        bluegreen = {
            blue_config: Object.fromEntries(blue.map(k => [k, ""])), green_config: Object.fromEntries(green.map(k => [k, ""])),
            ...(runner === "pm2" && list(bg.bluePm2).length ? { blue_pm2_attributes: list(bg.bluePm2) } : {}),
            ...(runner === "pm2" && list(bg.greenPm2).length ? { green_pm2_attributes: list(bg.greenPm2) } : {}),
            ...(onSwitch.length ? { on_switch: onSwitch } : {}),
        };
    }
    let nginx: Record<string, string> | null = null;
    if (a.nginx) {
        const n = a.nginx, dir = s(n.configDir), domain = s(n.domain), upstream = s(n.upstreamName);
        p("nginx", !dir.startsWith("/") ? "the nginx config folder must be an absolute path"
            : domain && !isDomainList(domain) ? "the domain is not a domain name"
            : upstream && !/^[A-Za-z0-9_]+$/.test(upstream) ? "the upstream name: letters, digits and _" : null);
        nginx = { config_dir: dir, ...(domain ? { domain } : {}), ...(upstream ? { upstream_name: upstream } : {}) };
    }
    const monitorUrl = s(a.monitorUrl);
    if (monitorUrl) p("monitorUrl", monitorUrlProblem(monitorUrl));

    // Who and from where may deploy this project, on top of setup.json.
    const users: any[] = Array.isArray(setup.users) ? setup.users : [];
    const without = (flag: string, logins: string[]) => {
        if (!ctx.setup) return undefined;
        const can = new Set(users.filter(u => u?.[flag]).map(u => u.login));
        return logins.find(l => !can.has(l));
    };
    const deployers = unique(a.deployers), stranger = without("can_deploy", deployers);
    p("deployers", !deployers.length ? "at least one — nobody else may deploy it"
        : stranger !== undefined ? `"${stranger}" is not a setup.json user with can_deploy`
        : !deployerLoginProblem(login) && !deployers.includes(login) ? `add "${login}" too — deploy.json signs in as that user` : null);
    const allowedIps = unique(a.allowedIps);
    p("allowedIps", allowedIps.length ? IpAllowList.build(allowedIps).error : null);

    const reviewers = unique(a.reviewers);
    let review: Record<string, unknown> | null = null;
    if (reviewers.length) {
        const hours = Number(a.reviewHours) || 24, unknown = without("can_review", reviewers);
        p("review", unknown !== undefined ? `"${unknown}" is not a setup.json user with can_review — uploads would be refused`
            : hours < 1 || hours > 168 ? "links live 1 to 168 hours" : null);
        review = { mode: a.reviewMode === "all" ? "all" : "any", ...(hours !== 24 ? { ttl_hours: hours } : {}) };
    }
    let secrets: Record<string, string> | null = null;
    // A slot's own values are as secret as the shared ones; its port isn't.
    if (service && a.secrets && a.secrets.mode !== "off" && (a.secrets.always || configKeys.length || slotKeys.some(k => !isPortKey(k)))) {
        const where = s(a.secrets.path), mode = a.secrets.mode;
        if (mode === "dir" || mode === "file") p("secrets", where.startsWith("/") ? null : "an absolute path");
        secrets = mode === "dir" ? { dir: where } : mode === "file" ? { file: where } : {};
    }

    const project: Record<string, any> = {
        name, destination, description: s(a.description) || name, token: "",
        unpack: a.unpack !== false, ignoreDirectoryClean: !!a.ignoreDirectoryClean, backup: a.backup !== false,
        install: service && a.install !== false, migrate: service && !!a.migrate,
        runner,
        ...(Object.keys(systemd).length ? { systemd } : {}),
        ...(service && a.omitDev ? { omitDev: true } : {}),
        ...(pm2Attributes.length ? { pm2_attributes: pm2Attributes } : {}),
        ...(chmod ? { chmod: Number(chmod) } : {}),
        ...(emails.length ? { email: emails } : {}),
        ...(phones.length ? { phone: phones } : {}),
        ...(liveness ? { liveness } : {}),
        ...(readiness ? { readiness } : {}),
        config: Object.fromEntries(configKeys.map(k => [k, ""])),
        ...(bluegreen ? { bluegreen } : {}),
        ...(nginx ? { nginx } : {}),
        ...(monitorUrl ? { monitor_url: monitorUrl } : {}),
        deployers,
        ...(allowedIps.length ? { allowed_ips: allowedIps } : {}),
        ...(review ? { reviewers, review } : {}),
        ...(secrets ? { secrets } : {}),
    };
    // Where it may go is the deployer's call (setup.json): checked as a deploy will check it.
    if (ctx.setup)
        for (const b of projectBoundsProblems(project, setup, ctx.others, ctx.deployerDirs))
            p(/^destination/.test(b) ? "destination" : /^nginx/.test(b) ? "nginx" : /secrets/.test(b) ? "secrets" : /on_switch/.test(b) ? "bluegreen" : "form", b);

    // The folder follows the name: without one there is nothing to say about it yet.
    if (!name && !s(a.destination)) delete problems.destination;

    return { problems, project, host, login, notes: [
        ...(review && ctx.setup && !setup.review_url ? ["review_url is not set in setup.json — reviewed uploads will be refused until it is"] : []),
        ...(review && ctx.setup && !setup.notifier?.URL ? ["the notifier is not set in setup.json — reviewers can't get their links"] : []),
        ...(runner === "systemd" ? ["systemd: the deployer's user needs linger once per server — npx bmfk ps startup checks it"] : []),
    ] };
}

/** The values of the config keys, put in by whoever has them. */
export function withValues(project: Record<string, any>, v: { config?: Record<string, string>, blue?: Record<string, string>, green?: Record<string, string> }): Record<string, any> {
    const bg = project.bluegreen;
    return {
        ...project,
        config: { ...project.config, ...v.config },
        ...(bg ? { bluegreen: { ...bg, blue_config: { ...bg.blue_config, ...v.blue }, green_config: { ...bg.green_config, ...v.green } } } : {}),
    };
}

/**
 * The checked config with its token (a new one, or `existing`) as a hash, held against the deployer's own schema, and
 * the deploy.json that goes with it: the token in plain text, no signing key.
 */
export async function finishDraft(d: IDraft, existing?: string): Promise<{ project: Record<string, any>, deploy: Record<string, any>, errors: string[] }> {
    const token = existing ?? crypto.randomBytes(32).toString("hex");
    const project = { ...d.project, token: await PasswordHash.hash(token) };
    const errors = await Validator.validateStructure(PROJECT_CONFIG_MODEL, structuredClone(project));
    const deploy = { name: d.project.name, host: d.host, token, username: d.login, ...(d.project.runner === "none" ? { versionBump: false } : {}) };
    return { project, deploy, errors: errors ?? [] };
}
