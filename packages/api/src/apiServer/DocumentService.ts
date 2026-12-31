import { Req } from "../signal/Signal";
import { BaseEndpoint, IHandler, routeOption } from "./BaseEndpoint";
import { Validator } from "./helper/Validator";


export const REQ_DOC = new Req<void, Record<string, any>[]>(undefined,"REQ_DOC")

export class DocumentGenerator {

	endpoints: BaseEndpoint[] = [];
	documentation: Record<string, any>[] = [];

	constructor(endpoints:BaseEndpoint[]) {
		this.endpoints = endpoints;
		this.generateDocumentation();
		REQ_DOC.listener = async () => this.documentation;
	}

	
	private generateDocumentation = () => {
		
		
		for(let i of this.endpoints) {

			
			// Only ignoreInDocumentation hides things here. ignoreHttpLogging is about the netlog —
			// silencing a noisy endpoint must not erase its documentation as a side effect.
			if(i.ignoreInDocumentation)
				continue;

			const branch={
				name:i.endpoint,
				description:i.description,
				endpoints:[] as Record<string, any>[]
			}

			

			// add endpoints
			for(let j of i.endpoints || []) {
				// With a handler per method, each method answers for itself below.
				if(j.ignoreInDocumentation && typeof j.handler !== "object")
					continue;

				const endpoint:Record<string, any> = {}
				endpoint.name = j.endpoint;
				endpoint.methods={} as Record<string, any>;
				if(typeof j.handler === "function"){
					const method=j.validationModel?"POST":"GET"
					endpoint.methods[method]={
						title: j.title || "",
						description: j.description,
						parameters:Validator.documentStructure(j.validationModel),
						authorized:!j.ignoreInterceptor,
						returns: j.resultModel ? Validator.documentStructure(j.resultModel) : undefined
					}
				}else if(typeof j.handler === "object") {
					for(const method in j.handler) {
						const methodHandler = (j.handler as IHandler)[method];
						if(!methodHandler)
							continue;

						// routeOption: the same answer the request gets, so the page can't promise a check
						// or a sign-in the method doesn't have.
						if(routeOption(j, method, "ignoreInDocumentation"))
							continue;

						const resultModel = routeOption(j, method, "resultModel");

						endpoint.methods[method.toUpperCase()] = {
							title: routeOption(j, method, "title") || j.title || "",
							description: routeOption(j, method, "description") || j.description,
							parameters: Validator.documentStructure(routeOption(j, method, "validationModel")),
							authorized: !routeOption(j, method, "ignoreInterceptor"),
							returns: resultModel ? Validator.documentStructure(resultModel) : undefined
						};
					}
					// Every method is hidden: so is the path.
					if(!Object.keys(endpoint.methods).length)
						continue;
				}
				branch.endpoints.push(endpoint);
			}
							
			this.documentation.push(branch);
		}

	}



}

	