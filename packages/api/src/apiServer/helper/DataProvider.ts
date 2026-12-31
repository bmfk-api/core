/**
 * One value from a slow source, kept for `cacheTime`. Everyone who asks while it is being fetched gets that one answer —
 * or its error: when the executor throws, `getData()` rejects for all of them and the next call tries again.
 */
export class DataProvider<T>{
    private static nextID=1;
    private name?:string;
    private pending:Promise<T|null|undefined>|null=null;
    private lastRequestTime=0;
    private cacheTime=1000*60*5
    private data:T|undefined|null;
    private wasError:boolean=false;

    private executor:()=>Promise<{data:T|null|undefined,error?:boolean}>

    /**
     * 
     * @param executor Execute procedure stored in executor, when need to get data
     * @param cacheTime cache interval
     * @param name DataProvider name (debugging)
     */
    constructor(executor:()=>Promise<{data:T|null|undefined,error?:boolean}>,cacheTime?:number,name?:string){
        this.executor=executor;
        if(cacheTime!==undefined)
            this.cacheTime=+cacheTime;
        if(isNaN(this.cacheTime))
            this.cacheTime=0;
        this.name = name ?? "DataProvider "+(DataProvider.nextID++)
    }

    async forceUpdate(){
        if(this.pending)
            return;
        this.wasError=false;
        this.lastRequestTime=0;
        await this.getData()
    }

    localUpdate(data:T){
        if(this.pending)
            return;
        this.wasError=false;
        this.lastRequestTime=+new Date();
        this.data = data
    }

    async getData():Promise<T|null|undefined>{

        if(this.pending)
            return this.pending;

        if(this.lastRequestTime>0 && !this.wasError){
            // check cachetime
            const diff = (+new Date()) - this.lastRequestTime;
            if(diff<this.cacheTime)
                return this.data; // return cached value
        }

        this.pending=this.fetch();
        try{
            return await this.pending;
        }finally{
            this.pending=null;
        }
    }

    private async fetch():Promise<T|null|undefined>{
        this.wasError=true;     // until it succeeds: a failure is never served from the cache
        const res = await this.executor();
        this.wasError=res.error ?? false;
        this.data=res.data
        this.lastRequestTime=+new Date();
        return this.data;
    }
}
