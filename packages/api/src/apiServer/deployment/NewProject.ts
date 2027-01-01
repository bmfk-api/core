// A new project from the form of `bmfk ps monit`: its config is written where the deployer reads it, and its deploy.json
// is shown once.

import { finishDraft, withValues } from "./ProjectDraft";
import { addProject } from "./ProjectFiles";
import { HOW, IProjectServer, PM2_FLAGS, ProjectForm } from "./ProjectForm";

export class NewProject extends ProjectForm {
    constructor(server: IProjectServer, changed: () => void) { super(server, changed, null, {}); }

    protected defaults() {
        return {
            kind: "service", runner: "systemd", sandbox: true, stop_timeout: "15", pm2: PM2_FLAGS,
            secrets: "default", onSwitch: this.server.onSwitch, nginxDir: this.list("nginx_dirs")[0] ?? "",
            backup: true, install: true, unpack: true,
            deployers: this.users("can_deploy").length === 1 ? this.users("can_deploy") : [],
            mode: "any", hours: "24", host: this.ctx.uploadUrl,
        };
    }

    summary(): string[] {
        const { project: p } = this.draft(), f = this.form;
        const empty = f.pairs("config").filter(([, v]) => !v).map(([n]) => n);
        return [
            `${p.name} → ${p.destination}`,
            `${p.runner === "none" ? "files only" : `runs under ${p.runner}`}${p.bluegreen ? `, blue ${f.str("bluePort")} / green ${f.str("greenPort")}` : ""}${p.nginx?.domain ? `, ${p.nginx.domain}` : ""}`,
            `deployed by ${p.deployers.join(", ")}${p.reviewers ? `, approved by ${p.reviewers.join(", ")}` : ""}`,
            ...Object.values(f.checks.warnings).map(w => `! ${w}`),
            ...(empty.length ? [`! no value yet: ${empty.join(", ")}`] : []),
        ];
    }

    /** Writes the project's config. Returns what to show once, outside the full screen: it has the project's token. */
    async create(): Promise<string> {
        const f = this.form, draft = this.draft();
        const { project, deploy, errors } = await finishDraft(draft);
        if (errors.length) throw new Error(errors.join("; "));
        const file = addProject(this.ctx.deployer.projectsPath, withValues(project, this.configValues()), HOW);
        const user = (this.ctx.setup?.users ?? []).find((u: any) => u?.login === draft.login);
        const empty = f.pairs("config").filter(([, v]) => !v).map(([n]) => n);
        return [
            `✓ ${file} (0600) — the deployer picks it up within a second`, "",
            "deploy.json — for the machine you deploy from, in the project's folder. It holds the project's token, which is",
            "shown only here (the deployer keeps its hash): never commit or share it.", "",
            JSON.stringify(deploy, null, 4), "",
            "Next:",
            ...[
                user?.public_key
                    ? `The signing key: "${draft.login}" has one already — add its "privateKey" to this deploy.json. A new key would replace it for every project.`
                    : `The signing key: npx bmfk deploy-key deploy.json there, then here npx bmfk setup-config → k, with the public key it prints.`,
                ...(empty.length ? [`Fill in the empty config values (F4 on the project, or ${file}): ${empty.join(", ")}`] : []),
                ...draft.notes,
                "Then, from the project's folder: npx bmfk deploy",
            ].map((l, i) => `  ${i + 1}. ${l}`), "",
        ].join("\n");
    }
}
