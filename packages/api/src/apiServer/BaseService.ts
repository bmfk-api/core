
export interface IBaseService {
  init: () => Promise<void>
  applicationReady: () => void
  getName: () => string
}

// Watch for process termination (SIGTERM from systemd or a deploy, SIGINT from pm2 or Ctrl+C):
//   1. drain — stop taking requests and let the ones in progress finish (APIService);
//   2. finalize — every service's finishService, one by one in the reverse order of start: a service
//      started after the database (and using it) saves its state before the pool closes;
//   3. exit.
// Services close only after the requests that may still use them are done. A second signal while
// stopping exits at once.
const finalize:{name:string,fn:()=>Promise<void>}[]=[]
const drain:(()=>Promise<void>)[]=[]
// A finishService that takes longer doesn't hold up the others.
const FINISH_TIMEOUT_MS=5000;

/** Run before the services are finalized on SIGTERM/SIGINT. */
export function onDrain(fn:()=>Promise<void>){ drain.push(fn); }

let stopping=false;
async function shutdown(){
  if(stopping) process.exit(0);
  stopping=true;
  await Promise.all(drain.map(f=>f().catch(()=>{})));
  for(const s of [...finalize].reverse()){
    let timer:NodeJS.Timeout|undefined;
    const late=new Promise<"late">(r=>{ timer=setTimeout(()=>r("late"),FINISH_TIMEOUT_MS); });
    const result=await Promise.race([s.fn().catch(e=>{ console.error(`finishService ${s.name} failed`,e); }),late]);
    clearTimeout(timer);
    if(result==="late") console.error(`finishService ${s.name}: not done in ${FINISH_TIMEOUT_MS} ms, going on`);
  }
  process.exit(0);
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);


/**
 * A long-lived part of the app (a queue, a scheduler, a cache). Extend it, do the setup in `init()` (call
 * `super.init()`), and pass an instance to `Initializer([...])`. Services talk through `Signal` / `Req`, not by
 * importing each other.
 * @example
 * class Rates extends BaseService {
 *   constructor() { super("Rates"); }
 *   async init() { await super.init(); REQ_RATE.listener = async currency => this.rates.get(currency); }
 * }
 */
export class BaseService implements IBaseService {

  // Registry of every instantiated service — used by the monitor's inventory endpoint
  // to list what's actually alive in this process. Passive; instances stay for the lifetime
  // of the process (services aren't torn down individually).
  static allInstances: BaseService[] = [];

  protected name: string = "BaseService"

  // Lifecycle markers exposed to the monitor
  createdAt: number = Date.now();
  initializedAt: number | null = null;
  applicationReadyAt: number | null = null;

  constructor (name: string) {
    this.name = name
    this.finishService = this.finishService.bind(this);
    BaseService.allInstances.push(this);
  }

  /** Sets the service up; `Initializer` waits for it before starting the next one. Call `super.init()`. */
  async init (): Promise<void> {
    console.log("Service: "+this.name+" initialized");
    finalize.push({name:this.name,fn:this.finishService});
    this.initializedAt = Date.now();
  }

  /** Runs on SIGTERM/SIGINT, after the requests in progress: close connections, flush buffers. */
  async finishService (){
    console.log("finishService -> "+(this.name ?? "no-name"));
  }

  getName():string{
    return this.name;
  }

  /** Called once every service has started. */
  applicationReady (): void {
    this.applicationReadyAt = Date.now();
  }
}

 