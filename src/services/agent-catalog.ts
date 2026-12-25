import {agentCapabilities} from "@/lib/agent-operations";
import {builtinEnabled,builtinOperations} from "@/lib/analysis-mode";

// Keep existing callers compatible while removing unusable suggestions at discovery time.
export function liveAgentCatalog(){
  const fallback=builtinEnabled();
  if(fallback)return {...agentCapabilities,builtinFallback:true};
  const schema=agentCapabilities.requestSchema;
  const oneOf=schema.oneOf?.filter(s=>typeof s==="object" && s && "properties" in s &&
    !builtinOperations.has(String((s.properties?.operation as {const?:string})?.const)));
  return {
    ...agentCapabilities,builtinFallback:false,
    requestSchema:{...schema,oneOf},
    operations:agentCapabilities.operations
      .filter(op=>!builtinOperations.has(op.name))
      .map(op=>({...op,next:op.next?.filter(name=>!builtinOperations.has(name))})),
  };
}
