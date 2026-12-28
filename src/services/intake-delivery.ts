import { createHash } from "node:crypto";
import { prisma } from "@/lib/prisma";
import { registerDelivery, workQuestionIntake, type IntakeContext } from "./intake-work";
import { permittedIntakeText } from "./question-intake";
import { reviewKey, updateReview } from "./material-review";
import { ingestSourceMaterial, parseStoredMaterialMeta } from "./question-capture-service";
import { ServiceError } from "./service-error";

const formats = new Map([
  ["pdf", "application/pdf"], ["docx", "application/vnd.openxmlformats-officedocument.wordprocessingml.document"],
  ["png","image/png"], ["jpg","image/jpeg"], ["jpeg","image/jpeg"],
]);

// Accept bytes from an authenticated local bridge, never a server path or URL.
// Possessing a copy of an old PDF does not grant access to the teacher's edits.
export async function receiveIntakeFile(file:File, localDigest?:string, readWithQwen = false){
  const title=file.name.trim(), ext=title.split(".").pop()?.toLowerCase()??"";
  const mimeType=formats.get(ext);
  if(!mimeType||!title||title.length>200||/[\\/\r\n]/.test(title)||!permittedIntakeText(title)||file.size<1||file.size>64*1024*1024)
    throw new ServiceError("请交付不含个人信息的 PDF、DOCX、PNG 或 JPEG，每份最多 64 MB。",400);
  const buffer=Buffer.from(await file.arrayBuffer());
  const sha256=createHash("sha256").update(buffer).digest("hex");
  if(localDigest && localDigest!==sha256)throw new ServiceError("原件已变化",409);
  const stored=await prisma.sourceMaterial.findUnique({where:{sha256},select:{id:true,pagesJson:true,_count:{select:{appearances:true}}}});
  if(stored){
    const meta=parseStoredMaterialMeta(stored.pagesJson);
    if(!localDigest||stored._count.appearances||meta.intake||meta.review||meta.pages.length||meta.questions.length)
      return {id:stored.id,fresh:false};
  }
  const r=await ingestSourceMaterial({title,mimeType,buffer,ensureRasters:true,readWithQwen});
  return {id:r.material.id,fresh:!r.deduplicated||!!stored};
}

export async function acceptDelivery(form: FormData, context:IntakeContext){
  const file=form.get("file"),answer=form.get("answer"),mode=form.get("mode")??"local";
  if(!context.client||!(file instanceof File)||!["local","agent","basic"].includes(String(mode)) ||
    (answer!==null&&(!(answer instanceof File)||!file.name.toLowerCase().endsWith(".pdf")||!answer.name.toLowerCase().endsWith(".pdf"))))
    throw new ServiceError("材料参数无效，独立解析卷仅支持 PDF 配对。",400);
  const local = mode !== "basic";
  const source=await receiveIntakeFile(file, undefined, local);
  const info={materialId:source.id,formalWrites:0,reviewPath:"/questions/library?view=maintenance&tab=materials&material="+encodeURIComponent(source.id)};
  if(!source.fresh)return {...info,state:"duplicate",notice:"已有相同原件，未覆盖。继续已有任务请查进度，私有材料需教师共享。"};
  const row=await prisma.sourceMaterial.findUniqueOrThrow({where:{id:source.id},select:{pagesJson:true}});
  const meta=parseStoredMaterialMeta(row.pagesJson);
  if(meta.intake||meta.review)throw new ServiceError("原件已有核对记录，未启动处理。",409);
  if(!meta.layoutPending&&!meta.questions.length&&!meta.pages.some(p=>p.textLines.length))return {...info,state:"needs_attention",notice:"原件已保存，未定位题目，请核对原页。"};
  let revision=reviewKey(row.pagesJson);
  if(answer instanceof File){
    try{
      const peer=await receiveIntakeFile(answer, undefined, local);
      if(!peer.fresh)throw new ServiceError("解析卷已存在，需人工核对",409);
      const paired=await updateReview(source.id,{action:"prepare",revision,answerId:peer.id,reader:local?"qwen":"basic"});
      revision=paired.revision;
    }catch{
      return {...info,state:"needs_attention",notice:"原卷已保存，解析卷未能安全配对，请核对原件。"};
    }
  }
  registerDelivery(source.id,context.client,revision);
  const work={operation:"work_question_intake" as const,materialId:source.id};
  const status=await workQuestionIntake({...work,action:"status"},context);
  if(!("remaining" in status)||(!status.remaining.length&&!status.review.pendingSolutions?.length&&!status.layout))
    return {...info,state:"needs_attention",progress:status};
  if(local){
    try{
      const progress=await workQuestionIntake({...work,action:"local"},{...context,coordinator:mode==="agent"});
      return {...info,state:"local",progress};
    }catch{
      return {...info,state:"needs_attention",progress:status,notice:"Qwen 未启动，原件已保存。请检查本机服务后继续。"};
    }
  }
  return {...info,state:"available",progress:status};
}
