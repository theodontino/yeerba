import {describe,it,expect,vi,afterEach} from "vitest";
import {prisma} from "@/lib/prisma";
import {builtinOperations} from "@/lib/analysis-mode";
import {liveAgentCatalog} from "@/services/agent-catalog";
import {runAgentOperation} from "@/services/agent-workflow-service";

const marker="test-live-operations";
afterEach(async()=>{
  vi.unstubAllEnvs();
  await prisma.feedbackPlan.deleteMany({where:{semesterId:marker}});
  await prisma.semester.deleteMany({where:{id:marker}});
});

describe("Agent task routing",()=>{
  it("keeps the public schema and next actions in sync with the active mode",()=>{
    for(const enabled of [false,true,false]){
      vi.stubEnv("YEERBA_BUILTIN_FALLBACK",enabled?"1":"");
      const c=liveAgentCatalog();
      const schema=JSON.stringify(c.requestSchema);
      for(const op of builtinOperations){
        expect(c.operations.some(item=>item.name===op)).toBe(enabled);
        expect(schema.includes('"const":"'+op+'"')).toBe(enabled);
        if(!enabled)expect(c.operations.some(item=>item.next?.some(name=>name===op))).toBe(false);
      }
      expect(c.operations.find(item=>item.name==="analyze_transcript")?.effect).toContain("chunks");
    }
  });
  it("leaves draft, failed and paused plans accessible without suggesting the disabled model",async()=>{
    vi.stubEnv("YEERBA_BUILTIN_FALLBACK","");
    await prisma.semester.create({data:{id:marker,name:marker,startDate:"2090-01-01",endDate:"2090-06-01"}});
    for(const status of ["draft","paused","generation_failed"]){
      const plan=await prisma.feedbackPlan.create({data:{semesterId:marker,status,displayName:"合成计划",type:"class_update",
        generationApproach:"restricted",inputFingerprint:marker+status,outputRequirement:"合成任务",
        items:{create:[{status:status==="generation_failed"?status:"evidence_ready"}]}}});
      const result=await runAgentOperation({operation:"get_plan",planId:plan.id});
      expect(result.next).toContain("get_feedback_items");
      expect(result.next.some((n:string)=>builtinOperations.has(n))).toBe(false);
      vi.stubEnv("YEERBA_BUILTIN_FALLBACK","1");
      const legacy=await runAgentOperation({operation:"get_plan",planId:plan.id});
      expect(legacy.next.some((n:string)=>builtinOperations.has(n))).toBe(true);
      vi.stubEnv("YEERBA_BUILTIN_FALLBACK","");
    }
  });
});
