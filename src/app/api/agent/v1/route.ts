import {liveAgentCatalog} from "@/services/agent-catalog";
import { after, NextRequest, NextResponse } from "next/server";
import {prisma} from "@/lib/prisma";
import {deliverAnswerFile} from "@/services/grading";
import { acceptDelivery } from "@/services/intake-delivery";
import { ServiceError } from "@/services/service-error";
import { agentAccessState } from "@/lib/agent-access";
import { AgentOperationSchema } from "@/lib/agent-operations";
import { apiErrorBody, ApiError, safeApiError } from "@/lib/api-errors";
import { runAgentOperation } from "@/services/agent-workflow-service";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const noStore = { "Cache-Control": "no-store" };

function accessError(request: NextRequest) {
  const state = agentAccessState(request.headers.get("authorization"));
  if (state === "disabled") return NextResponse.json({ state: "blocked", error: { code: "feature_unavailable", message: "Agent 入口未启用", retryable: false } }, { status: 404, headers: noStore });
  if (state === "unauthorized") return NextResponse.json({ state: "blocked", error: { code: "unauthorized", message: "Agent 凭据无效", retryable: false } }, { status: 401, headers: noStore });
  return null;
}

export async function GET(request: NextRequest) {
  const denied = accessError(request);
  if (denied) return denied;
  return NextResponse.json(liveAgentCatalog(), { headers: noStore });
}

export async function POST(request: NextRequest) {
  const denied = accessError(request);
  if (denied) return denied;
  try {
    if (request.headers.get("x-st-agent-data-disclosure") !== "acknowledged") {
      throw new ApiError("调用业务操作前须向教师说明学生数据可能进入 agent 配置的外部模型", 400, "invalid_request", false);
    }
    const key=request.headers.get("x-st-intake-client");
    const context={client:key&&/^[a-f0-9]{64}$/.test(key)?key:undefined,schedule:(job:()=>Promise<void>)=>after(job)};
    if(request.headers.get("content-type")?.includes("multipart/form-data")){
      if(!context.client||Number(request.headers.get("content-length"))>129*1024*1024)
        throw new ApiError("材料交接参数无效",400,"invalid_request",false);
      const form=await request.formData();
      if(form.get("kind")==="answer-sheets"||form.get("kind")==="sheet-report"){
        const resource=await deliverAnswerFile(prisma,form,true);
        return NextResponse.json({operation:"grade_papers",state:"completed",resource,next:["grade_papers"]},{headers:noStore});
      }
      const resource=await acceptDelivery(form,context);
      return NextResponse.json({operation:"work_question_intake",state:resource.state,resource,next:["work_question_intake"]},{headers:noStore});
    }
    const parsed = AgentOperationSchema.safeParse(await request.json().catch(() => null));
    if (!parsed.success) throw new ApiError("Agent 操作参数无效", 400, "invalid_request", false);
    return NextResponse.json(await runAgentOperation(parsed.data,context), { headers: noStore });
  } catch (error) {
    if(error instanceof ServiceError&&error.status<500)
      return NextResponse.json({state:"blocked",error:{code:error.status===409?"conflict":error.status===403?"not_allowed":"invalid_request",message:error.message}}, {status:error.status,headers:noStore});
    const failure = safeApiError(error, "Agent 操作失败");
    return NextResponse.json({ state: "blocked", error: apiErrorBody(failure), next: ["list_work"] }, { status: failure.status, headers: noStore });
  }
}
