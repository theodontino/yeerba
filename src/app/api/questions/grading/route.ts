import {NextRequest,NextResponse} from "next/server";
import {z} from "zod";
import {prisma} from "@/lib/prisma";
import {requireB5Actor} from "@/lib/b5-teacher-access";
import {questionBankRouteError} from "@/lib/question-bank/route-helpers";
import {teacherSheetOp} from "@/lib/contracts/grading";
import {ServiceError} from "@/services/service-error";
import {teacherReport} from "@/services/sheet-review";
import {sheetEvidence,deliverAnswerFile,gradingSetup,sheetDesk,sheetPDF,teacherSheet,teacherSheetImage} from "@/services/grading";

export const runtime="nodejs";
export const dynamic="force-dynamic";
const headers={"Cache-Control":"private, no-store","X-Content-Type-Options":"nosniff"};
function local(req:NextRequest){
  const origin=req.headers.get("origin");
  if(req.headers.has("authorization")||req.headers.get("x-st-caller-kind")==="agent"||
    req.headers.get("sec-fetch-site")==="cross-site"||(origin&&new URL(origin).host!==req.headers.get("host")))
    throw new ServiceError("助教请使用已共享的批改入口",403);
}
export async function GET(req:NextRequest){
  try{
    local(req);
    const q=req.nextUrl.searchParams;
    if(q.has("paperId"))return NextResponse.json(await gradingSetup(prisma,q.get("paperId")!),{headers});
    if(q.has("responseId")){
      const result=await sheetEvidence(prisma,z.string().min(1).max(200).parse(q.get("responseId")),false);
      if(!result)return NextResponse.json(null,{headers});
      if(!q.has("crop"))return NextResponse.json(result.info,{headers});
      return new Response(new Uint8Array(await result.image()),{headers:{...headers,"Content-Type":"image/jpeg"}});
    }
    const id=z.string().min(1).parse(q.get("batchId"));
    if(q.has("report")){
      const pdf=await teacherReport(prisma,id,z.coerce.number().int().positive().parse(q.get("report")));
      return new Response(new Uint8Array(pdf),{headers:{...headers,"Content-Type":"application/pdf","Content-Disposition":"attachment; filename=class-review.pdf"}});
    }
    if(q.has("pdf")){
      const start=z.coerce.number().int().min(0).parse(q.get("from")??0);
      const count=z.coerce.number().int().min(1).max(1000).parse(q.get("count")??1000);
      const file=await sheetPDF(prisma,id,start,count);
      return new Response(new Uint8Array(file),{headers:{...headers,"Content-Type":"application/pdf","Content-Disposition":"attachment; filename=answer-cards.pdf"}});
    }
    if(q.has("pageId")){
      const image=await teacherSheetImage(prisma,id,q.get("pageId")!);
      return new Response(new Uint8Array(image),{headers:{...headers,"Content-Type":"image/jpeg"}});
    }
    return NextResponse.json(await sheetDesk(prisma,id),{headers});
  }catch(e){return questionBankRouteError(e,"答题卡读取失败")}
}
export async function POST(req:NextRequest){
  try{
    local(req);
    const type=req.headers.get("content-type")??"";
    if(type.startsWith("multipart/form-data")){
      if(Number(req.headers.get("content-length"))>65*1024*1024)throw new ServiceError("请拆成较小的扫描件",400);
      return NextResponse.json(await deliverAnswerFile(prisma,await req.formData()),{headers});
    }
    if(!type.includes("application/json"))throw new ServiceError("请求格式无效",400);
    const request=teacherSheetOp.parse(await req.json());
    if(request.action==="confirm"||request.action==="bind"||("shared" in request&&request.shared))
      await requireB5Actor(req.headers);
    return NextResponse.json(await teacherSheet(prisma,request),{headers});
  }catch(e){return questionBankRouteError(e,"处理答题卡失败")}
}
