import { NextRequest, NextResponse } from "next/server";
import { ParseRequestSchema } from "@/lib/contracts/classroom-parse";
import { apiErrorBody, apiStreamErrorBody, ApiError, safeApiError } from "@/lib/api-errors";
import { ZodError } from "zod";
import { isStepClassroomExport } from "@/lib/step-classroom-format";
import { StepClassroomImportError } from "@/services/step-classroom-import-service";
import { prepareClassroomInput } from "@/services/classroom-input-service";
import { ServiceError } from "@/services/service-error";

function parseError(error: unknown) {
  if (error instanceof ApiError) return error;
  if (error instanceof StepClassroomImportError) return new ApiError(error.message, error.status, "invalid_request", false);
  if (error instanceof ServiceError && error.status < 500) return new ApiError(error.message,error.status,error.status===409?"feature_unavailable":"invalid_request",false);
  if (error instanceof ZodError) return new ApiError("LLM 输出未通过结构化校验", 502, "llm_schema_invalid", false);
  if (error instanceof Error && /LLM|模型|response|token/i.test(error.message)) {
    return new ApiError("LLM 服务暂时不可用", 502, "llm_service_error", true);
  }
  return new ApiError("课堂解析失败，请稍后重试", 500, "internal_error", false);
}

export async function POST(request: NextRequest) {
  try {
    const body: unknown = await request.json().catch(() => null);
    const input = ParseRequestSchema.safeParse(body);
    if (!input.success) return NextResponse.json({ error: "请输入有效的课堂文本和课次编码", code: "invalid_request", retryable: false }, { status: 400 });
    const { rawText, sessionCode } = input.data;

    const run = await prepareClassroomInput({rawText,sessionCode});
    if (new URL(request.url).searchParams.get("stream") !== "true" || isStepClassroomExport(rawText)) {
      return NextResponse.json(await run());
    }
    const encoder = new TextEncoder();
    let cancelled = false;
    const stream = new ReadableStream({
      cancel(){cancelled=true;},
      async start(controller) {
        const send = (event:unknown)=>{
          if (!cancelled)
            controller.enqueue(encoder.encode("data: "+JSON.stringify(event)+"\n\n"));
        };
        try {
          send({type:"status",message:"正在修正姓名…"});
          const {draftId,parsedResult,reviewResult,corrections,warnings} = await run(content=>send({type:"chunk",content}));
          send({type:"result",draftId,parsedResult,reviewResult,corrections,warnings});
        } catch (error) {
          send({type:"error",...apiStreamErrorBody(safeApiError(parseError(error)))});
        } finally { if (!cancelled) controller.close(); }
      },
    });
    return new NextResponse(stream,{headers:{"Content-Type":"text/event-stream","Cache-Control":"no-store"}});
  } catch (error: unknown) {
    const failure = safeApiError(parseError(error), "课堂解析失败，请稍后重试");
    return NextResponse.json(apiErrorBody(failure), { status: failure.status });
  }
}
