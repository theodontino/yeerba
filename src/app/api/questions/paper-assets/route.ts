import { NextRequest,NextResponse } from "next/server";
import {draftProof,teacherBasket,prepareTeacherDraft} from "@/services/editable-paper-service";
import {readTray} from "@/services/live-basket";
import {searchSharedTasks} from "@/services/shared-candidate-search";
import { z } from "zod";
import { prisma } from "@/lib/prisma";
import { requireB5Actor } from "@/lib/b5-teacher-access";
import { questionBankRouteError } from "@/lib/question-bank/route-helpers";
import {approveDraft,exportComposedPaper,listDrafts,readDraft,saveTeacherDraft} from "@/services/editable-paper-service";
import {composeArchive} from "@/services/paper-composition";
import { saveIndependentBasket,publishIndependentPaper,readIndependentBasket,readIndependentPaper,listIndependentPapers,exportIndependentPaper,previewIndependentPaper } from "@/services/independent-paper-service";
export const runtime="nodejs";
export const dynamic="force-dynamic";
const headers={"Cache-Control":"no-store"};
export async function GET(req:NextRequest){
  try{
    const params=req.nextUrl.searchParams;
    if(params.has("draft")||params.has("drafts")||params.has("tray")||params.has("find")){
      if(req.headers.has("authorization")||req.headers.get("x-st-caller-kind")==="agent")
        return NextResponse.json({error:"请用 paper_draft 读取共享草稿"},{status:403,headers});
      if(params.has("tray"))return NextResponse.json(await readTray(prisma,"teacher"),{headers});
      if(params.has("find"))return NextResponse.json(await searchSharedTasks(z.string().trim().min(1).max(100).parse(params.get("find")),
        z.coerce.number().int().nonnegative().parse(params.get("offset")??0),20,params.get("rev")||undefined),{headers});
      const id=params.get("draft");
      const data=id?await readDraft(prisma,id,"teacher",params.has("revision")?z.coerce.number().int().positive().parse(params.get("revision")):undefined)
        :await listDrafts(prisma,"teacher",params.get("search")??"",z.coerce.number().int().nonnegative().parse(params.get("offset")??0));
      return NextResponse.json(data,{headers});
    }
    const p=z.object({basketRevisionId:z.string().min(1).optional(),paperRevisionId:z.string().min(1).optional()})
      .parse(Object.fromEntries(req.nextUrl.searchParams));
    const data=p.basketRevisionId?await readIndependentBasket(prisma,p.basketRevisionId):
      p.paperRevisionId?await readIndependentPaper(prisma,p.paperRevisionId):await listIndependentPapers(prisma);
    return NextResponse.json(data,{headers});
  }catch(err){return questionBankRouteError(err,"独立组卷读取失败");}
}
export async function POST(req:NextRequest){
  try{
    const p=z.strictObject({action:z.enum(["preview_paper","save_basket","publish_paper","export_pdf",
      "tray","save_draft","prepare_draft","from_archive","approve_draft","export_draft_pdf","proof_draft"]),payload:z.unknown()}).parse(await req.json());
    if(p.action==="proof_draft"||p.action==="tray"||p.action==="save_draft"||p.action==="prepare_draft"||p.action==="from_archive"){
      const origin=req.headers.get("origin");
      if(req.headers.has("authorization")||req.headers.get("x-st-caller-kind")==="agent"||
         !req.headers.get("content-type")?.includes("application/json")||
         (origin && new URL(origin).host!==req.headers.get("host")))
        return NextResponse.json({error:"请从本机题库操作草稿"},{status:403,headers});
      if(p.action==="proof_draft")return new Response(new Uint8Array(await draftProof(prisma,p.payload)),{headers:{
        ...headers,"Content-Type":"application/pdf","Content-Disposition":"attachment; filename=proof.pdf",
      }});
      if(p.action==="tray")return NextResponse.json(await teacherBasket(prisma,p.payload),{headers});
      if(p.action==="save_draft")return NextResponse.json(await saveTeacherDraft(prisma,p.payload),{headers});
      const {body,sources,issues}=p.action==="from_archive"
        ?await composeArchive(prisma,z.object({materialId:z.string().min(1)}).parse(p.payload).materialId)
        :await prepareTeacherDraft(prisma,p.payload);
      return NextResponse.json({body,sources,issues},{headers});
    }
    if(p.action==="preview_paper")return NextResponse.json(await previewIndependentPaper(prisma,p.payload),{headers});
    const actor=await requireB5Actor(req.headers);
    if(p.action==="approve_draft")return NextResponse.json(await approveDraft(prisma,p.payload,actor),{status:201,headers});
    if(p.action==="export_draft_pdf")return new Response(new Uint8Array(await exportComposedPaper(prisma,p.payload,actor)),{headers:{
      ...headers,"Content-Type":"application/pdf","Content-Disposition":"attachment; filename=paper.pdf",
    }});
    if(p.action==="export_pdf"){
      const data=await exportIndependentPaper(p.payload,actor);
      return new Response(new Uint8Array(data),{headers:{
        ...headers,"Content-Type":"application/pdf",
        "Content-Disposition":"attachment; filename=paper.pdf",
      }});
    }
    const result=p.action==="save_basket"?await saveIndependentBasket(prisma,p.payload,actor):await publishIndependentPaper(prisma,p.payload,actor);
    return NextResponse.json(result,{status:201,headers});
  }catch(err){return questionBankRouteError(err,"独立组卷操作失败");}
}
