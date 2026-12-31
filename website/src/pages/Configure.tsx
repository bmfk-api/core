import { useEffect, useState, type InputHTMLAttributes, type ReactNode } from "react";
import {
    buildProject, projectConfigPath, projectNameProblem, deployUrlProblem, deployerLoginProblem, accessLoginProblem,
    passwordProblem, MONITOR_ROLES, type TMonitorRoleName, parseDoc, addUser, addMonitorUser,
    addDocumentationUser, listOf, shellWrite, settingsProblems, type IUnitSettings, monitorUrlProblem,
} from "../../../packages/api/src/apiServer/deployment/ConfigRules";
import { ed25519Pair, ed25519Supported, hashSecret, isPublicKey, publicKeyOf, randomHex } from "../lib/keys";
import { IconCheck, IconCopy, IconShield } from "../components/icons";
import { site } from "../site";

type Doc = Record<string, any>;

// ---- small pieces ----

function Field({ label, hint, error, group, children }: { label: string, hint?: ReactNode, error?: string | null, group?: boolean, children: ReactNode }) {
    const body = <>
        <span className="cfg-label">{label}</span>
        {children}
        {error ? <span className="cfg-error">{error}</span> : hint ? <span className="cfg-hint">{hint}</span> : null}
    </>;
    // A <label> around several buttons would press the first one on a click on its text.
    return group ? <div className="cfg-field" role="group" aria-label={label}>{body}</div> : <label className="cfg-field">{body}</label>;
}

const Input = ({ value, set, ...rest }: { value: string, set: (v: string) => void } & Omit<InputHTMLAttributes<HTMLInputElement>, "value" | "onChange">) =>
    <input className="cfg-input" value={value} onChange={e => set(e.target.value)} spellCheck={false} autoComplete="off" {...rest} />;

const Check = ({ checked, set, children }: { checked: boolean, set: (v: boolean) => void, children: ReactNode }) =>
    <label className="cfg-check"><input type="checkbox" checked={checked} onChange={e => set(e.target.checked)} /><span>{children}</span></label>;

function Choice<T extends string>({ value, set, options }: { value: T, set: (v: T) => void, options: [T, string][] }) {
    return (
        <div className="cfg-choice" role="radiogroup">
            {options.map(([v, label]) => <button type="button" key={v} role="radio" aria-checked={value === v} className={value === v ? "active" : ""} onClick={() => set(v)}>{label}</button>)}
        </div>
    );
}

function Output({ title, where, text, file, secret }: { title: string, where: string, text: string, file?: string, secret?: boolean }) {
    const [copied, setCopied] = useState(false);
    const copy = async () => {
        try { await navigator.clipboard.writeText(text); setCopied(true); setTimeout(() => setCopied(false), 1600); } catch { /* clipboard blocked */ }
    };
    const download = () => {
        const a = document.createElement("a");
        a.href = URL.createObjectURL(new Blob([text + "\n"], { type: "application/json" }));
        a.download = file!;
        a.click();
        setTimeout(() => URL.revokeObjectURL(a.href), 1000);
    };
    return (
        <div className={"cfg-output" + (secret ? " secret" : "")}>
            <div className="cfg-output-head">
                <div><div className="cfg-output-title">{title}</div><div className="cfg-output-where">{where}</div></div>
                <div className="cfg-output-actions">
                    {file && <button type="button" className="btn btn-small" onClick={download}>Download</button>}
                    <button type="button" className="btn btn-small" onClick={copy}>{copied ? <IconCheck /> : <IconCopy />} {copied ? "Copied" : "Copy"}</button>
                </div>
            </div>
            <pre>{text}</pre>
        </div>
    );
}

const json = (v: unknown) => JSON.stringify(v, null, 4);
// Paths go into shell commands in single quotes; ~/ is the home folder of the user who pastes them.
const absProblem = (p: string) => /['\\\n\r]/.test(p) ? "no quotes or backslashes"
    : !p.startsWith("/") && !p.startsWith("~/") ? "an absolute path (or one starting with ~/)"
    : /^\/(var|etc|home|usr|opt|srv|tmp|root)?\/?$/.test(p) || /^~\/?$/.test(p) ? "a folder of its own, not a system folder" : null;

// An existing file pasted in, or a new one; entries are added one by one, the result is shown whole.
function useDoc() {
    const [doc, setDoc] = useState<Doc>({});
    const [pasted, setPasted] = useState("");
    const [error, setError] = useState<string | null>(null);
    const load = () => { const r = parseDoc(pasted); if (r.error) setError(r.error); else { setDoc(r.doc!); setError(null); } };
    const apply = (r: { doc?: Doc, error?: string }) => { if (r.error) { setError(r.error); return false; } setDoc(r.doc!); setError(null); return true; };
    const remove = (list: string, login: string) => setDoc(d => {
        const rest = (d[list] ?? []).filter((u: any) => u.login !== login);
        const next = { ...d, [list]: rest };
        if (!rest.length) delete next[list];
        return next;
    });
    return { doc, setDoc, pasted, setPasted, load, apply, remove, error, setError };
}

function Existing({ d, what }: { d: ReturnType<typeof useDoc>, what: string }) {
    return (
        <details className="cfg-existing">
            <summary>Add to an existing {what}</summary>
            <textarea className="cfg-input cfg-textarea" value={d.pasted} onChange={e => d.setPasted(e.target.value)} placeholder={`Paste the current ${what} here`} spellCheck={false} />
            <button type="button" className="btn btn-small" onClick={d.load}>Load</button>
        </details>
    );
}

function Entries({ items, list, d, describe }: { items: any[] | undefined, list: string, d: ReturnType<typeof useDoc>, describe: (u: any) => string }) {
    if (!items?.length) return null;
    return (
        <ul className="cfg-entries">
            {items.map(u => <li key={u.login}><b>{u.login}</b><span>{describe(u)}</span><button type="button" onClick={() => d.remove(list, u.login)} aria-label={`Remove ${u.login}`}>Remove</button></li>)}
        </ul>
    );
}

// ---- project ----

function ProjectTab() {
    const [name, setName] = useState("");
    const [description, setDescription] = useState("");
    const [kind, setKind] = useState<"service" | "static">("service");
    const [runner, setRunner] = useState<"pm2" | "systemd">("systemd");
    const [pm2Flags, setPm2Flags] = useState("--kill-timeout 12000");
    const [memoryMax, setMemoryMax] = useState("");
    const [memoryHigh, setMemoryHigh] = useState("");
    const [stopTimeout, setStopTimeout] = useState("15");
    const [nodeArgs, setNodeArgs] = useState("");
    const [env, setEnv] = useState("");
    const [sandbox, setSandbox] = useState(true);
    const [isolate, setIsolate] = useState(false);
    const [destination, setDestination] = useState("");
    const [host, setHost] = useState("https://");
    const [login, setLogin] = useState("ci");
    const [keyMode, setKeyMode] = useState<"new" | "paste">("new");
    const [pastedKey, setPastedKey] = useState("");
    const [projectsPath, setProjectsPath] = useState("~/.bmfk/bmfk-deployer/projects");
    const [backup, setBackup] = useState(true);
    const [omitDev, setOmitDev] = useState(false);
    const [migrate, setMigrate] = useState(false);
    const [configKeys, setConfigKeys] = useState("");
    const [secrets, setSecrets] = useState(true);
    const [bg, setBg] = useState(false);
    const [bluePort, setBluePort] = useState("8055");
    const [greenPort, setGreenPort] = useState("8056");
    const [onSwitch, setOnSwitch] = useState("");
    const [nginx, setNginx] = useState(false);
    const [nginxDir, setNginxDir] = useState("/etc/nginx/node-projects");
    const [domain, setDomain] = useState("");
    const [monitorUrl, setMonitorUrl] = useState("");
    const [review, setReview] = useState(false);
    const [reviewers, setReviewers] = useState("");
    const [mode, setMode] = useState<"any" | "all">("any");
    const [emails, setEmails] = useState("");
    const [deployers, setDeployers] = useState("ci");
    const [projectIps, setProjectIps] = useState("");
    const [busy, setBusy] = useState(false);
    const [out, setOut] = useState<{ project: string, deploy: string, user?: string, path: string, runner: "pm2" | "systemd" | null } | null>(null);
    const [failure, setFailure] = useState<string | null>(null);

    const dest = destination || (name ? `${kind === "static" ? "/var/www" : "/var/node"}/${name}` : "");
    const keys = listOf(configKeys);
    const service = kind === "service";
    const envPairs = listOf(env).map(p => p.includes("=") ? [p.slice(0, p.indexOf("=")), p.slice(p.indexOf("=") + 1)] : [p, null]);
    const systemd: IUnitSettings = {
        node_args: listOf(nodeArgs),
        env: Object.fromEntries(envPairs.filter(([, v]) => v !== null)),
        memory_high: memoryHigh.trim() || undefined,
        memory_max: memoryMax.trim() || undefined,
        stop_timeout: stopTimeout.trim() === "" ? undefined : Number(stopTimeout),
        sandbox,
        isolate: isolate || undefined,
    };
    const systemdProblem = !service || runner !== "systemd" ? null
        : envPairs.find(([, v]) => v === null) ? `environment: "${envPairs.find(([, v]) => v === null)![0]}" — NAME=value`
        : settingsProblems(systemd)[0]?.replace(/^systemd\./, "") ?? null;
    const problems = {
        name: name ? projectNameProblem(name) : "required",
        destination: dest ? absProblem(dest) : "required",
        host: deployUrlProblem(host),
        login: deployerLoginProblem(login),
        keys: keys.find(k => !/^[A-Za-z0-9_]+$/.test(k)) ? "letters, digits and _ only" : null,
        ports: bg && (!/^\d{2,5}$/.test(bluePort) || !/^\d{2,5}$/.test(greenPort) || bluePort === greenPort) ? "two different ports" : null,
        reviewers: review && !listOf(reviewers).length ? "at least one setup.json user with can_review" : null,
        monitorUrl: service && monitorUrl.trim() ? monitorUrlProblem(monitorUrl.trim()) : null,
        deployers: !listOf(deployers).length ? "at least one — nobody else may deploy it" : listOf(deployers).find(u => deployerLoginProblem(u)) ? "logins: letters, digits, . _ - @" : !listOf(deployers).includes(login) ? `add "${login}" too — deploy.json signs in as that user` : null,
        projectIps: listOf(projectIps).find(ip => !/^[0-9a-fA-F:.]+(\/\d{1,3})?$/.test(ip)) ? "IPs or CIDR subnets" : null,
        projectsPath: absProblem(projectsPath),
        systemd: systemdProblem,
    };
    const ready = Object.values(problems).every(p => !p);

    const generate = async () => {
        setBusy(true); setFailure(null);
        try {
            let privateKey: string, publicKey: string | null = null;
            if (keyMode === "new") ({ privateKey, publicKey } = await ed25519Pair());
            else {
                privateKey = pastedKey.trim();
                if (!(await publicKeyOf(privateKey))) throw new Error("the pasted private key is not an Ed25519 key (base64 PKCS#8 from deploy.json)");
            }
            const token = randomHex(32);
            const { project, deploy } = buildProject({
                name, description, destination: dest, kind, host: host.trim(), login,
                runner, systemd, pm2Attributes: listOf(pm2Flags),
                backup, omitDev, migrate, configKeys: keys, secrets,
                email: listOf(emails),
                bluegreen: service && bg ? { bluePort, greenPort, onSwitch: onSwitch.trim().split(/\s+/).filter(Boolean) } : undefined,
                nginx: nginx ? { configDir: nginxDir, domain: domain.trim() || undefined } : undefined,
                monitorUrl: monitorUrl.trim() || undefined,
                deployers: listOf(deployers), allowedIps: listOf(projectIps),
                reviewers: review ? listOf(reviewers) : undefined, review: review ? { mode } : undefined,
            }, { token, tokenHash: await hashSecret(token), privateKey });
            const path = projectConfigPath(projectsPath, name);
            setOut({ project: json(project), deploy: json(deploy), path, runner: service ? runner : null, user: publicKey ? json({ login, public_key: publicKey, can_deploy: true, can_review: false, hub_access: false }) : undefined });
        } catch (e: any) { setFailure(e?.message ?? String(e)); setOut(null); }
        setBusy(false);
    };

    return (
        <div className="cfg-grid">
            <form className="cfg-form" onSubmit={e => { e.preventDefault(); if (ready) generate(); }}>
                <h3>Project</h3>
                <Field label="Name" hint="Lowercase, digits, . _ - — e.g. api.shop.example.com" error={name ? problems.name : null}><Input value={name} set={setName} placeholder="api.shop" /></Field>
                <Field label="Description"><Input value={description} set={setDescription} placeholder={name || "Shop API"} /></Field>
                <Field label="What is deployed" group><Choice value={kind} set={setKind} options={[["service", "Node service"], ["static", "Static site (dist/)"]]} /></Field>
                <Field label="Folder on the server" hint="Cleaned on every deploy: a folder of its own, inside deploy_roots of setup.json" error={destination ? problems.destination : null}><Input value={destination} set={setDestination} placeholder={dest || "/var/node/api.shop"} /></Field>

                {service && <>
                    <h3>Process</h3>
                    <Field label="Runs under" group hint={runner === "pm2"
                        ? "The deployer starts it with pm2, which must be installed on the server."
                        : <>A systemd user unit <code>bmfk-{name || "<name>"}.service</code> of the deployer's user; see it with <code>npx {site.cli} ps</code>. Linux only.</>}>
                        <Choice value={runner} set={setRunner} options={[["systemd", "systemd (recommended)"], ["pm2", "pm2"]]} />
                    </Field>
                    {runner === "pm2" && <Field label="pm2 flags" hint={<>Separated by spaces, no values with spaces (use <code>npx {site.cli} project-config</code> for those). <code>--kill-timeout 12000</code> lets the app finish its requests on a stop.</>}>
                        <Input value={pm2Flags} set={setPm2Flags} placeholder="--kill-timeout 12000" />
                    </Field>}
                    {runner === "systemd" && <>
                        <div className="cfg-row">
                            <Field label="Memory limit" hint="Killed and restarted above it. Empty — none"><Input value={memoryMax} set={setMemoryMax} placeholder="1G" /></Field>
                            <Field label="Soft memory limit" hint="Slowed down above it; below the limit"><Input value={memoryHigh} set={setMemoryHigh} placeholder="800M" /></Field>
                        </div>
                        <Field label="Stop timeout, seconds" hint="SIGTERM to SIGKILL; more than the app's shutdownTimeoutMs (10 s)"><Input value={stopTimeout} set={setStopTimeout} inputMode="numeric" /></Field>
                        <Field label="Node flags" hint="Separated by spaces: --flag or --flag=value"><Input value={nodeArgs} set={setNodeArgs} placeholder="--max-old-space-size=768" /></Field>
                        <Field label="Environment" hint={<>NAME=value, separated by spaces; no quotes, <code>$</code> or <code>%</code>. Secrets go to config keys, not here.</>}><Input value={env} set={setEnv} placeholder="TZ=UTC" /></Field>
                        <Check checked={sandbox} set={setSandbox}>Sandbox: system and home read-only, private /tmp (needs user namespaces)</Check>
                        <Check checked={isolate} set={setIsolate}>Isolated: the service can't read the other projects, the deployer or the home folder</Check>
                        {problems.systemd && <div className="cfg-error">{problems.systemd}</div>}
                    </>}
                </>}

                <h3>Deployer</h3>
                <Field label="Upload URL" hint="https://<deployer domain>/api/pckg/add" error={host.length > 8 ? problems.host : null}><Input value={host} set={setHost} /></Field>
                <Field label="Deployer user" hint="A login in the deployer's setup.json" error={problems.login}><Input value={login} set={setLogin} /></Field>
                <Field label="Signing key" group>
                    <Choice value={keyMode} set={setKeyMode} options={[["new", "Generate a new key"], ["paste", "Use my existing key"]]} />
                </Field>
                {keyMode === "paste" && <Field label="Private key" hint="privateKey from your current deploy.json"><Input value={pastedKey} set={setPastedKey} type="password" /></Field>}
                <Field label="Project configs folder on the deployer" hint="~ is the home folder of the user the deployer runs as" error={problems.projectsPath}><Input value={projectsPath} set={setProjectsPath} /></Field>

                <h3>Deploy steps</h3>
                <Check checked={backup} set={setBackup}>Back up the current version before each deploy</Check>
                {kind === "service" && <>
                    <Check checked={migrate} set={setMigrate}>Run <code>npm run migrate</code> before the start</Check>
                    <Check checked={omitDev} set={setOmitDev}>Install without devDependencies</Check>
                    <Field label="Config keys" hint={<>Placeholders <code>_&#123;&#123;KEY&#125;&#125;_</code> in your code. Values are filled in on the server, not here.</>} error={problems.keys}><Input value={configKeys} set={setConfigKeys} placeholder="DB_HOST, DB_PASS" /></Field>
                    {keys.length > 0 && <Check checked={secrets} set={setSecrets}>Keep the values in a secrets file, out of the code and backups</Check>}
                    <Check checked={bg} set={setBg}>Blue-green: two slots, switch without downtime</Check>
                    {bg && <div className="cfg-row">
                        <Field label="Blue port" error={problems.ports}><Input value={bluePort} set={setBluePort} /></Field>
                        <Field label="Green port"><Input value={greenPort} set={setGreenPort} /></Field>
                    </div>}
                    {bg && <Field label="Command after a switch" hint={<>Optional, one of <code>switch_commands</code> in setup.json. A deployer set up before 1.7.1 needs the reload of nginx here, until <code>nginx-init</code> is run.</>}><Input value={onSwitch} set={setOnSwitch} placeholder="/usr/bin/sudo -n /usr/bin/systemctl reload nginx" /></Field>}
                </>}
                <Check checked={nginx} set={setNginx}>Let the deployer manage this project's nginx config</Check>
                {nginx && <div className="cfg-row">
                    <Field label="nginx config folder"><Input value={nginxDir} set={setNginxDir} /></Field>
                    <Field label="Domain"><Input value={domain} set={setDomain} placeholder="shop.example.com" /></Field>
                </div>}
                {service && <Field label="Monitor URL" hint={<>Optional: what the deployer's hub opens. Empty — <code>https://&lt;domain&gt;</code> with the app's monitor path.</>} error={problems.monitorUrl}>
                    <Input value={monitorUrl} set={setMonitorUrl} placeholder={`https://${domain.trim() || "shop.example.com"}/api/sm/html`} />
                </Field>}
                <Check checked={review} set={setReview}>Deploys wait for a reviewer's approval</Check>
                {review && <div className="cfg-row">
                    <Field label="Reviewers" hint="setup.json users with can_review" error={problems.reviewers}><Input value={reviewers} set={setReviewers} placeholder="lead, cto" /></Field>
                    <Field label="Approval" group><Choice value={mode} set={setMode} options={[["any", "Any one"], ["all", "All"]]} /></Field>
                </div>}
                <Field label="Emails for deploy events" hint="Optional, comma-separated"><Input value={emails} set={setEmails} /></Field>
                <h3>Who may deploy it</h3>
                <Field label="Deployers" hint="setup.json users with can_deploy, comma-separated; nobody else may deploy it" error={problems.deployers}><Input value={deployers} set={setDeployers} placeholder="ci, igor" /></Field>
                <Field label="Addresses" hint="IPs and subnets, on top of setup.json allowed_ips; empty — those only" error={problems.projectIps}><Input value={projectIps} set={setProjectIps} placeholder="203.0.113.7, 10.8.0.0/24" /></Field>

                <button className="btn btn-primary" type="submit" disabled={!ready || busy}>{busy ? "Generating…" : out ? "Generate again" : "Generate"}</button>
                {failure && <div className="cfg-error">{failure}</div>}
            </form>
            <div className="cfg-results">
                {!out ? <div className="cfg-placeholder">The project config for the deployer and the deploy.json for your machine appear here. A new token is made each time.</div> : <>
                    <Output title="1. Project config" where={`On the deployer, as the user it runs as: paste into an SSH session (writes ${out.path}, mode 600). It is picked up without a restart.`} text={shellWrite(out.path, out.project)} />
                    {keys.length > 0 && <div className="cfg-note">Then fill in the <code>config</code> values in that file on the server.</div>}
                    {out.runner === "systemd" && <div className="cfg-note">For the service to start at boot, the deployer's user needs linger, once per server: <code>sudo loginctl enable-linger &lt;user&gt;</code>. <code>npx {site.cli} ps startup</code> checks this and prints what is missing.</div>}
                    {out.user && <Output title="2. Deployer user" where="Add to users in the deployer's setup.json (npx bmfk setup-config → 1, or the Deployer setup tab): the public half of the new key." text={out.user} />}
                    <Output title={`${out.user ? "3" : "2"}. deploy.json`} where="On your machine, in the project folder. It can deploy on its own: never commit or share it." text={out.deploy} file="deploy.json" secret />
                    <div className="cfg-note">Deploy with <code>npx {site.cli} deploy</code>.</div>
                </>}
            </div>
        </div>
    );
}

// ---- deployer setup ----

function SetupTab() {
    const d = useDoc();
    const [login, setLogin] = useState("");
    const [canDeploy, setCanDeploy] = useState(true);
    const [canReview, setCanReview] = useState(false);
    const [hubAccess, setHubAccess] = useState(false);
    const [canAdmin, setCanAdmin] = useState(false);
    const [canApprove, setCanApprove] = useState(false);
    const [roots, setRoots] = useState("/var/node, /var/www");
    const [nginxDirs, setNginxDirs] = useState("");
    const [secretsRoots, setSecretsRoots] = useState("");
    const [switchCmds, setSwitchCmds] = useState("");
    const [keyMode, setKeyMode] = useState<"new" | "paste">("new");
    const [publicKey, setPublicKey] = useState("");
    const [madeKey, setMadeKey] = useState<{ login: string, privateKey: string } | null>(null);
    const [email, setEmail] = useState("");
    const [pass, setPass] = useState("");
    const [ips, setIps] = useState("");
    const [hubIps, setHubIps] = useState("");
    const [reviewUrl, setReviewUrl] = useState("");
    const [watchdog, setWatchdog] = useState(true);
    const [setupPath, setSetupPath] = useState("~/.bmfk/bmfk-deployer/setup/setup.json");
    const [busy, setBusy] = useState(false);
    const needsPassword = canReview || hubAccess || canApprove;

    const add = async () => {
        if (needsPassword && passwordProblem(pass)) return d.setError("password: " + passwordProblem(pass));
        if (canDeploy && keyMode === "paste" && !isPublicKey(publicKey)) return d.setError("not an Ed25519 public key — paste what `npx bmfk deploy-key` printed");
        setBusy(true);
        try {
            const pair = canDeploy && keyMode === "new" ? await ed25519Pair() : null;
            const ok = d.apply(addUser(d.doc, {
                login: login.trim(), can_deploy: canDeploy, can_review: canReview, hub_access: hubAccess,
                can_admin: hubAccess && canAdmin, can_approve: canApprove,
                public_key: canDeploy ? (pair?.publicKey ?? publicKey.trim()) : undefined,
                password: needsPassword ? await hashSecret(pass) : undefined,
                email: canReview ? email.trim() : undefined,
            }));
            if (ok) { setMadeKey(pair ? { login: login.trim(), privateKey: pair.privateKey } : null); setLogin(""); setPublicKey(""); setPass(""); setEmail(""); }
        } finally { setBusy(false); }
    };
    const rights = (u: any) => [u.can_deploy && (u.public_key ? "deploys" : "deploys (no key!)"), u.can_review && `reviews (${u.email ?? "no email"})`, u.hub_access && "hub", u.can_admin && "proposes", u.can_approve && "approves"].filter(Boolean).join(", ") || "nothing";

    const doc: Doc = { ...d.doc };
    if (listOf(ips).length) doc.allowed_ips = listOf(ips);
    if (listOf(hubIps).length) doc.hub_allowed_ips = listOf(hubIps);
    if (listOf(roots).length) doc.deploy_roots = listOf(roots);
    if (listOf(nginxDirs).length) doc.nginx_dirs = listOf(nginxDirs);
    if (listOf(secretsRoots).length) doc.secrets_roots = listOf(secretsRoots);
    const cmds = switchCmds.split(";").map(s => s.trim()).filter(Boolean);
    if (cmds.length) doc.switch_commands = cmds;
    if (reviewUrl.trim()) doc.review_url = reviewUrl.trim();
    if (watchdog) doc.watchdog = true; else delete doc.watchdog;
    const text = json(doc);

    return (
        <div className="cfg-grid">
            <div className="cfg-form">
                <Existing d={d} what="setup.json" />
                <h3>Users</h3>
                <div className="cfg-note">One entry per person; what they may do is set below. 2FA for the review page and the hub is set up at the first sign-in, one code for both.</div>
                <Field label="Login" error={login ? deployerLoginProblem(login.trim()) : null}><Input value={login} set={setLogin} placeholder="ci" /></Field>
                <Check checked={canDeploy} set={setCanDeploy}>Deploys — the projects that list them in <code>deployers</code></Check>
                {canDeploy && <Field label="Key" group><Choice value={keyMode} set={setKeyMode} options={[["new", "Generate a key pair"], ["paste", "Paste a public key"]]} /></Field>}
                {canDeploy && keyMode === "paste" && <Field label="Public key" hint="From npx bmfk deploy-key"><Input value={publicKey} set={setPublicKey} /></Field>}
                <Check checked={canReview} set={setCanReview}>Reviews deploys — the projects that list them in <code>reviewers</code></Check>
                {canReview && <Field label="Email" hint="The review links go here"><Input value={email} set={setEmail} type="email" /></Field>}
                <Check checked={hubAccess} set={setHubAccess}>Opens the hub — every project, its monitor as admin</Check>
                {hubAccess && <Check checked={canAdmin} set={setCanAdmin}>Proposes new projects and users in the hub (<code>can_admin</code>)</Check>}
                <Check checked={canApprove} set={setCanApprove}>Approves proposals on the server with 2FA: <code>npx {site.cli} approve</code> (<code>can_approve</code>)</Check>
                {needsPassword && <Field label="Password" hint="At least 12 characters: the review page and the hub"><Input value={pass} set={setPass} type="password" autoComplete="new-password" /></Field>}
                <button type="button" className="btn" disabled={!login.trim() || !!deployerLoginProblem(login.trim()) || busy} onClick={add}>{busy ? "Hashing…" : "Add user"}</button>
                <Entries items={d.doc.users} list="users" d={d} describe={rights} />
                <Field label="Review page URL" hint="https://<deployer domain>/api/review/html"><Input value={reviewUrl} set={setReviewUrl} /></Field>

                <h3>Settings</h3>
                <Field label="Deploy roots" hint="Project folders go inside these, comma-separated; required — the deployer doesn't start without them" error={!listOf(roots).length ? "at least one" : null}><Input value={roots} set={setRoots} placeholder="/var/node, /var/www" /></Field>
                <Field label="nginx folders" hint="Where the deployer may write project nginx configs; empty — none"><Input value={nginxDirs} set={setNginxDirs} placeholder="/etc/nginx/node-projects" /></Field>
                <Field label="Secrets roots" hint="Folders for secrets files outside the data folder; empty — the data folder only"><Input value={secretsRoots} set={setSecretsRoots} placeholder="/etc/node-secrets" /></Field>
                <Field label="Switch commands" hint="Commands allowed after a blue-green switch, separated by ;"><Input value={switchCmds} set={setSwitchCmds} placeholder="/usr/bin/sudo -n /usr/bin/systemctl reload nginx" /></Field>
                <Field label="Addresses allowed to deploy" hint="IPs and subnets, comma-separated; empty — any (not recommended)"><Input value={ips} set={setIps} placeholder="203.0.113.7, 10.8.0.0/24" /></Field>
                <Field label="Addresses that may open the hub" hint="IPs and subnets, e.g. the office and the VPN; empty — the addresses above"><Input value={hubIps} set={setHubIps} placeholder="10.8.0.0/24" /></Field>
                <Check checked={watchdog} set={setWatchdog}>Watch the projects: crashes, readiness and health alerts go to Telegram and the projects' emails</Check>
                <Field label="Path of setup.json on the server" hint="~ is the home folder of the user the deployer runs as" error={absProblem(setupPath)}><Input value={setupPath} set={setSetupPath} /></Field>
                {d.error && <div className="cfg-error">{d.error}</div>}
            </div>
            <div className="cfg-results">
                {madeKey && <Output title={`Private key of ${madeKey.login}`} where={`Put it into ${madeKey.login}'s deploy.json as "privateKey". Shown once: it is not kept anywhere.`} text={madeKey.privateKey} secret />}
                <Output title="setup.json" where={`On the deployer, as the user it runs as: paste into an SSH session (writes ${setupPath}, mode 600). The deployer re-reads it on change. Add the Telegram bot by hand on the server.`} text={shellWrite(setupPath, text)} />
                <Output title="setup.json (file only)" where="The same content, to edit or keep" text={text} file="setup.json" />
            </div>
        </div>
    );
}

// ---- access: monitor and documentation ----

function AccessTab() {
    const d = useDoc();
    const [who, setWho] = useState<"monitor" | "documentation">("monitor");
    const [login, setLogin] = useState("");
    const [pass, setPass] = useState("");
    const [pass2, setPass2] = useState("");
    const [role, setRole] = useState<TMonitorRoleName>("it");
    const [endpoints, setEndpoints] = useState("");
    const [ips, setIps] = useState("");
    const [project, setProject] = useState("");
    const [busy, setBusy] = useState(false);

    const add = async () => {
        const p = passwordProblem(pass) ?? (pass !== pass2 ? "the passwords differ" : null);
        if (p) return d.setError(p);
        setBusy(true);
        const passwordHash = await hashSecret(pass);
        const ok = d.apply(who === "monitor"
            ? addMonitorUser(d.doc, { login, passwordHash, role })
            : addDocumentationUser(d.doc, { login, passwordHash, endpoints: listOf(endpoints) }));
        if (ok) { setLogin(""); setPass(""); setPass2(""); setEndpoints(""); }
        setBusy(false);
    };

    const doc: Doc = { ...d.doc };
    if (listOf(ips).length) doc.monitorAllowedIps = listOf(ips);
    const text = json(doc);
    const file = `~/.bmfk/${project && !projectNameProblem(project) ? project : "<project>"}/access.json`;

    return (
        <div className="cfg-grid">
            <div className="cfg-form">
                <Existing d={d} what="access.json" />
                <h3>Add a user</h3>
                <Field label="For" group><Choice value={who} set={setWho} options={[["monitor", "Monitor"], ["documentation", "API documentation"]]} /></Field>
                <Field label="Login" error={login ? accessLoginProblem(login) : null}><Input value={login} set={setLogin} /></Field>
                <div className="cfg-row">
                    <Field label="Password" hint="At least 12 characters"><Input value={pass} set={setPass} type="password" autoComplete="new-password" /></Field>
                    <Field label="Repeat"><Input value={pass2} set={setPass2} type="password" autoComplete="new-password" /></Field>
                </div>
                {who === "monitor"
                    ? <Field label="Role" group><Choice value={role} set={setRole} options={Object.entries(MONITOR_ROLES).map(([r, what]) => [r as TMonitorRoleName, `${r} — ${what}`])} /></Field>
                    : <Field label="Endpoints" hint="Paths this user sees, comma-separated; empty — all"><Input value={endpoints} set={setEndpoints} placeholder="/api/v1/payments" /></Field>}
                <button type="button" className="btn" disabled={!login || busy} onClick={add}>{busy ? "Hashing…" : "Add user"}</button>
                <div className="cfg-hint">2FA is set up at the first sign-in.</div>
                <Entries items={d.doc.monitor} list="monitor" d={d} describe={u => "monitor · " + (u.role ?? "no role — no access")} />
                <Entries items={d.doc.documentation} list="documentation" d={d} describe={u => "documentation · " + (u.endpoints?.join(", ") ?? "all endpoints")} />

                <h3>Settings</h3>
                <Field label="Addresses allowed to open the monitor" hint="IPs and subnets; empty — any"><Input value={ips} set={setIps} /></Field>
                <Field label="Project" hint={<>The file lives in its data folder: <code>~/.bmfk/&lt;project&gt;</code> of the user the service runs as (<code>/var/bmfk/&lt;project&gt;</code> if the project already keeps its data there, or <code>BMFK_DATA_DIR</code>)</>} error={project && projectNameProblem(project) ? "a project name" : null}><Input value={project} set={setProject} placeholder="api.shop" /></Field>
                {d.error && <div className="cfg-error">{d.error}</div>}
            </div>
            <div className="cfg-results">
                <Output title="access.json" where={`On the service's server, as the user it runs as: paste into an SSH session (writes ${file}, mode 600). Changes apply without a restart.`} text={shellWrite(file, text)} />
                <Output title="access.json (file only)" where="The same content, to edit or keep" text={text} file="access.json" />
            </div>
        </div>
    );
}

// ---- page ----

const tabs = [
    { id: "project", label: "New project", C: ProjectTab },
    { id: "setup", label: "Deployer setup", C: SetupTab },
    { id: "access", label: "Monitor & docs access", C: AccessTab },
] as const;

export function Configure() {
    const [tab, setTab] = useState<(typeof tabs)[number]["id"]>("project");
    const [supported, setSupported] = useState<boolean | null>(null);
    useEffect(() => {
        document.title = `Config generator — ${site.name}`;
        // The page must run under its own CSP (no connections): a client-side navigation here keeps the
        // previous page's, so reload it as a document.
        if (!import.meta.env.DEV && !document.querySelector('meta[http-equiv="Content-Security-Policy"]')) location.reload();
        ed25519Supported().then(setSupported);
    }, []);

    return (
        <main id="main" className="cfg">
            <div className="eyebrow">Tools</div>
            <h1>Config generator</h1>
            <p className="cfg-lead">Project configs, deploy keys, the deployer's setup.json and access files for the monitor and the API documentation — made in this tab, ready to paste on the server.</p>
            <div className="callout callout-security" role="note">
                <div className="callout-icon"><IconShield /></div>
                <div className="callout-body">
                    <div className="callout-title">Nothing leaves your browser</div>
                    Keys, tokens and password hashes are made here, and the page is not allowed to connect anywhere (Content-Security-Policy <code>connect-src 'none'</code>). Close the tab when you are done. The same files come from the CLI: <code>npx {site.cli} project-config</code>, <code>setup-config</code>, <code>access-config</code>.
                </div>
            </div>
            {supported === false && <div className="callout callout-warn" role="note"><div className="callout-body">This browser can't make Ed25519 keys. Use a current Chrome, Firefox or Safari, or the CLI.</div></div>}
            <div className="tabs-bar cfg-tabs" role="tablist">
                {tabs.map(t => <button key={t.id} role="tab" aria-selected={tab === t.id} className={tab === t.id ? "active" : ""} onClick={() => setTab(t.id)}>{t.label}</button>)}
            </div>
            {/* All three stay mounted: switching tabs keeps what was typed. */}
            {tabs.map(t => <div key={t.id} role="tabpanel" hidden={tab !== t.id}><t.C /></div>)}
        </main>
    );
}
