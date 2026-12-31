import { BaseEndpoint } from "../BaseEndpoint";

// GET /liveness: 200 for as long as the process answers at all; whether it can serve is /readiness. At once: Kubernetes
// gives a probe one second by default and restarts what doesn't answer in time.
export class Liveness extends BaseEndpoint{
    started:Date;
    constructor(stated:Date){
        super("liveness")
        this.ignoreInDocumentation=true;
        this.ignoreHttpLogging=true
        this.started=stated;
        this.registerEndpoints([{endpoint:"",handler:this.checkLiveness,ignoreInterceptor:true}])
    }

    async checkLiveness (){
        return {data:{liveness:true,wakeTime:(+new Date()) - (+this.started)}}
    }
}
