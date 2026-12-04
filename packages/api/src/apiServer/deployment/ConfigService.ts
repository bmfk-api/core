
import fs from "fs"
import path from "path";
import crypto from "crypto";
import { Signal, Req } from "../../signal/Signal";
import { BaseService } from "../BaseService";
import { Validator, ValidationModel } from "../helper/Validator";
import { logError, logWarn } from "../LogService";
import DefaultErrors from "../structures/DefaultErrors";
import { PasswordHash } from "../helper/PasswordHash";
import { oldProjectFormat, projectNameProblem } from "./ConfigRules";
import { DeployLog } from "./DeployLog";

//["--cron-restart", "10 0 * * *"]

const _ProjectState = {
    active:"",
    $__active_values:["blue","green"],        // текущий боевой; null = ни один ещё не активирован


    lastDeployed:"",
    $__lastDeployed_values:["blue","green"],  // куда последний раз выложили, но ещё не переключили

    history: [{
        slot: "",
        $__slot_values:["blue","green"] as const,
        action:"",
        $__action_values:["deploy","switch","rollback","restore"] as const,
        user: "",
        at: 0,
    }],

    // Read-only token the deployed app uses to ask "is my slot the active one?" via pckg/slot.
    // Generated once and reused across deploys so BOTH slots hold a valid token. Grants nothing
    // but reading this project's active slot — never the deploy token or deployer credentials.
    statusToken:"",
    $__statusToken_optional:true,

} as const;

export type IProjectState = ValidationModel<typeof _ProjectState>


const _TConfig={
    name:"",
    destination:"",
    description:"",
    token:"",
    unpack:true,
    
    ignoreDirectoryClean:false,
    backup:true,

    install:true,
    // Install without devDependencies (`npm ci --omit=dev`): no compilers, test tools or bundlers on
    // the server. Off by default — turn it on once `npm start` and `npm run migrate` need nothing
    // from devDependencies.
    omitDev:false,
    $__omitDev_optional:true,
    // Run `npm run migrate` in the destination after unpack and config substitution, before the
    // process is (re)started. Optional, off by default.
    migrate:false,
    $__migrate_optional:true,
    pm2:true,
    pm2_attributes:[""],
    $__pm2_attributes_optional:true,
    // What runs the app: "pm2", "systemd" (a user unit per project or slot, started at boot) or
    // "none". Absent: "pm2" when pm2 is true, else "none".
    runner:"",
    $__runner_values:["pm2","systemd","none"],
    $__runner_optional:true,
    // Settings of the systemd runner (checked by settingsProblems in SystemdUnit.ts).
    systemd:{
        node_args:[""],
        $__node_args_optional:true,
        env:{},
        $__env_optional:true,
        memory_high:"",
        $__memory_high_optional:true,
        memory_max:"",
        $__memory_max_optional:true,
        stop_timeout:15,
        $__stop_timeout_optional:true,
        sandbox:true,
        $__sandbox_optional:true,
    },
    $__systemd_optional:true,
    chmod:0,
    $__chmod_optional:true,
    email:[""],
    $__email_optional:true,
    phone:[""],
    $__phone_optional:true,
    liveness:"",
    $__liveness_optional:true,
    readiness:"",
    $__readiness_optional:true,
    config:{},
    
    bluegreen:{
        blue_config:{},
        blue_pm2_attributes: [""],   // например разные --instances
        $__blue_pm2_attributes_optional:true,

        green_config:{},
        green_pm2_attributes: [""],
        $__green_pm2_attributes_optional:true,

        on_switch: [""],              // shell-команда после флипа: ["nginx", "-s", "reload"]
        $__on_switch_optional:true,
    },
    $__bluegreen_optional:true,

    nginx:{
        // Directory where per-project nginx configs live. Deployer auto-creates on first deploy.
        // Two files per project are written here:
        //   <name>.upstream.conf — DEPLOYER-owned, overwritten on every activate (port lives here)
        //   <name>.server.conf   — SEEDED once, DEVOPS-owned afterwards (SSL from certbot, etc.)
        // Nginx should `include /path/*.conf` from this dir.
        config_dir: "",
        $__config_dir_optional: true,

        // Public domain — becomes `server_name` in the seeded server.conf and is passed to certbot.
        // Nginx-level concern (unlike application config), so it lives here rather than in
        // the shared `config` block. Used only at seed time — after that, devops owns server.conf
        // and can change domain there directly (deployer never rewrites it).
        domain: "",
        $__domain_optional: true,

        // Nginx upstream block name. Must match what devops writes in `proxy_pass http://NAME;`
        // inside <name>.server.conf. If omitted, defaults to "<project_name>_backend".
        upstream_name: "",
        $__upstream_name_optional: true,
    },
    $__nginx_optional:true,

    // The monitor page the deployer's hub opens, e.g. "https://shop.example.com/api/sm/html".
    // Absent: https://<nginx.domain> with the app's own monitor path.
    monitor_url:"",
    $__monitor_url_optional:true,
    // Who may deploy, switch and restore this project: setup.json users with can_deploy.
    // Absent or empty: nobody.
    deployers:[""],
    $__deployers_optional:true,
    // Addresses that may deploy, switch and restore this project (IPs and CIDR subnets), checked on top
    // of setup.json allowed_ips. Absent or empty: setup.json alone decides.
    allowed_ips:[""],
    $__allowed_ips_optional:true,
    // Deploys wait for approval when this lists anyone: setup.json users with can_review. The archive is
    // held and each reviewer gets a link by email. One decline rejects the deploy; a new upload replaces
    // the pending one and voids old links.
    reviewers:[""],
    $__reviewers_optional:true,
    // "any" (default) — one accept is enough; "all" — everyone must accept. ttl_hours: how long the links
    // live, 1–168, default 24.
    review:{
        mode:"",
        $__mode_values:["any","all"],
        $__mode_optional:true,
        ttl_hours:24,
        $__ttl_hours_optional:true,
    },
    $__review_optional:true,

    // Keep config values out of the deployed code: they go to a secrets file outside the deploy
    // folder ({dir} → <dir>/<project>[-<slot>].json, or {file}; {} uses secrets_dir from the
    // deployer's setup.json, or <data folder>/<project>/secrets[-<slot>].json when that is unset), and
    // quoted "_{{KEY}}_" in .js files become a read of that file.
    secrets:{
        dir:"",
        $__dir_optional:true,
        file:"",
        $__file_optional:true,
    },
    $__secrets_optional:true,

} as const;

export type IConfig = ValidationModel<typeof _TConfig>

// The project name ends up in a package.json "name", in the data folder <root>/<name>, in state, backup and
// secrets file names — so it must be valid as all of them (the rule is in ConfigRules, shared with the site).
export { projectNameProblem };
// The project config schema, for tools that build or check configs (e.g. `bmfk project-config`).
export const PROJECT_CONFIG_MODEL = _TConfig;

export const REQ_DEPLOYMENT_CONFIG = new Req<void,Map<string,IConfig>>()
export const S_CONFIG_UPDATED = new Signal<void>();

export class ConfigService extends BaseService{

    private configurations:Map<string,IConfig> = new Map();
    private dir: string;
    private busy = false;
    private retake = false;
    private reportedNames = new Set<string>();
    private watchDebounceTimer: NodeJS.Timeout | null = null;
    // MD5 of the last-loaded configurations map. Used to suppress "Configurations updated" log
    // spam from the 60s safety-polling — we only log/emit S_CONFIG_UPDATED when the on-disk
    // content actually changed, not on every idle re-scan.
    private _lastConfigHash: string | null = null;

    constructor(dir:string){
        super("ConfigService");
        this.dir = dir;
    }

    async init(){
        super.init();

        REQ_DEPLOYMENT_CONFIG.listener = async (req)=>this.configurations;

        if(!fs.existsSync(this.dir))
            fs.mkdirSync(this.dir,{recursive:true});

        this.getConfig();

        // fs.watch is notoriously chatty: editors that write via tmp+rename fire multiple events
        // per save, and platforms differ. Debounce collapses that burst into a single rescan.
        fs.watch(this.dir, (_eventType, filename) => {
            if(!filename || !filename.endsWith(".json")) return;
            if(this.watchDebounceTimer) clearTimeout(this.watchDebounceTimer);
            this.watchDebounceTimer = setTimeout(() => {
                this.watchDebounceTimer = null;
                this.getConfig();
            }, 200);
        });

        // Safety net: fs.watch handles can go silently dead (dir rm+mkdir on Linux drops the
        // inotify watch, atomic replaces can detach it on some platforms). A cheap periodic
        // rescan catches those. unref'd so it doesn't keep the process alive on its own.
        setInterval(() => this.getConfig(), 60_000).unref();
    }

    getConfig(){
        if(this.busy){
            this.retake=true;
            return;
        }
        this.retake=false;
        this.busy=true;
        const temp = new Map();
        let isError=false;
        try{
            const files = fs.readdirSync(this.dir);
            for(let f of files){
                if(f.indexOf(".json") === -1)
                    continue;
                try{
                    const file = fs.readFileSync(path.resolve(this.dir,f));
                    const config = JSON.parse(file.toString());
                    // Not a project config: the deployer's own <name>_state_.json, or setup.json
                    // when setup_path is this folder.
                    if(config?.name === undefined)
                        continue;
                    // A bad name is refused here, so no operation (deploy, switch, restore) can see it.
                    // Said once per file and name, not at every rescan.
                    const nameProblem = projectNameProblem(config.name);
                    // A config from before 1.5 is refused as a whole: its "users" meant something else.
                    const oldFormat = nameProblem ? null : oldProjectFormat(config);
                    if(nameProblem || oldFormat){
                        const key = f + "\0" + String(config.name) + "\0" + oldFormat;
                        if(!this.reportedNames.has(key)){
                            this.reportedNames.add(key);
                            logError(nameProblem ? `Deployer: ${f} ignored — ${nameProblem}`
                                : `Deployer: ${f} ignored — the project config format before 1.5 (${oldFormat}); convert it: npx bmfk migrate-configs ${this.dir}`);
                        }
                        continue;
                    }
                    temp.set(config.name,config);
                }catch(e){
                    isError=true;
                    logError("Can't read config file: " + f,e)
                }
            }
            if(!isError){
                // Hash the loaded set to detect real changes. The 60s safety-polling calls this
                // method every minute; without this gate we'd log "Configurations updated" and
                // fire S_CONFIG_UPDATED to Watchdog once a minute forever.
                // Note: Map -> Array.from(entries()) because Map doesn't serialize as JSON.
                const hash = crypto.createHash("md5")
                    .update(JSON.stringify(Array.from(temp.entries())))
                    .digest("hex");
                if (hash !== this._lastConfigHash) {
                    this._lastConfigHash = hash;
                    this.configurations = temp;
                    DeployLog.current?.trackProjects(temp as any);
                    S_CONFIG_UPDATED.invoke()
                    logWarn("Configurations updated")
                    const plain = Array.from(temp.values()).filter((c:any)=>c?.name && !PasswordHash.isHash(c.token)).map((c:any)=>c.name);
                    if(plain.length)
                        logError(`Deployer: project token stored as plain text for ${plain.map(n=>'"'+n+'"').join(", ")} — these projects can't be deployed; store a hash instead: npx bmfk project-token --hash`);
                }
            }
        }catch(e){
            logError("Can't read config directory",e)
        }
        this.busy=false;
        if(this.retake){
            this.retake=false;
            this.getConfig();
        }
    }

}