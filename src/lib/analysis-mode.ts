import {ServiceError} from "@/services/service-error";

// A deliberate, process-local fallback. Existing credentials never imply consent.
const runtime=globalThis as typeof globalThis & {yeerbaBuiltinAnalysis?:boolean};
export function builtinEnabled(){
  return runtime.yeerbaBuiltinAnalysis??(process.env.YEERBA_BUILTIN_FALLBACK==="1");
}
export function setBuiltinEnabled(enabled:boolean){runtime.yeerbaBuiltinAnalysis=enabled}
export const builtinOperations:ReadonlySet<string>=new Set([
  "start_generation", "continue_generation", "retry_generation", "generate_teaching_summary",
]);

export function requireBuiltin(){
  if(!builtinEnabled())throw new ServiceError("请将材料交给助教处理。内置模型已停用，需要时可在系统中心的 LLM 配置中临时启用。",409);
}
