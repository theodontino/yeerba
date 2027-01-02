import { ServiceError } from "@/services/service-error";
import { requireB5Actor } from "@/lib/b5-teacher-access";
import { examFilter, examTeacherOp } from "@/lib/contracts/exam-research";
import { questionBankRouteError } from "@/lib/question-bank/route-helpers";
import { readExams } from "@/services/exam-research";
import { reviseExamRows } from "@/services/exam-source";

export const dynamic = "force-dynamic";
export async function GET(req: Request) {
  try {
    if (
      req.headers.has("authorization") ||
      req.headers.get("x-st-caller-kind") === "agent" ||
      req.headers.get("sec-fetch-site") === "cross-site"
    )
      throw new ServiceError("助教请使用已授权的考情入口", 403);
    const f = examFilter.parse(
      Object.fromEntries(
        Array.from(new URL(req.url).searchParams, ([k, v]) => [k, k === "from" || k === "to" ? Number(v) : v])
      )
    );
    return Response.json(await readExams(f), { headers: { "Cache-Control": "no-store" } });
  } catch (e) {
    return questionBankRouteError(e, "读取考情失败");
  }
}
export async function POST(req: Request) {
  try {
    await requireB5Actor(req.headers);
    return Response.json(await reviseExamRows(examTeacherOp.parse(await req.json())));
  } catch (e) {
    return questionBankRouteError(e, "细目未保存，请核对版本和来源");
  }
}
