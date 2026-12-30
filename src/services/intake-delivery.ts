import { createHash } from "node:crypto";
import { prisma } from "@/lib/prisma";
import { registerDelivery, workQuestionIntake, type IntakeContext } from "./intake-work";
import { permittedIntakeText } from "./question-intake";
import { reviewKey, updateReview } from "./material-review";
import { hasIntakeSource, ingestSourceMaterial, parseStoredMaterialMeta } from "./question-capture-service";
import { blockProgramIntake } from "./intake-policy";
import { ServiceError } from "./service-error";

const formats = new Map([
  ["pdf", "application/pdf"], ["docx", "application/vnd.openxmlformats-officedocument.wordprocessingml.document"],
  ["png","image/png"], ["jpg","image/jpeg"], ["jpeg","image/jpeg"],
]);

// Accept bytes from an authenticated local bridge, never a server path or URL.
// Possessing a copy of an old PDF does not grant access to the teacher's edits.
export async function receiveIntakeFile(file:File, localDigest?:string, readWithQwen = true){
  if (!readWithQwen) blockProgramIntake();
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
  const r=await ingestSourceMaterial({title,mimeType,buffer});
  return {id:r.material.id,fresh:!r.deduplicated||!!stored};
}

export async function acceptDelivery(form: FormData, context:IntakeContext){
  const file=form.get("file"),answer=form.get("answer"),mode=form.get("mode")??"self";
  if (mode==="basic" || mode==="local") blockProgramIntake();
  if(!context.client||!(file instanceof File)||!["agent","qwen","self"].includes(String(mode)) ||
    (answer!==null&&(!(answer instanceof File)||!file.name.toLowerCase().endsWith(".pdf")||!answer.name.toLowerCase().endsWith(".pdf"))))
    throw new ServiceError("材料参数无效，独立解析卷仅支持 PDF 配对。",400);
  let peerRevision: string | undefined;
  const source=await receiveIntakeFile(file, undefined, true);
  const info={materialId:source.id,formalWrites:0,reviewPath:"/questions/library?view=maintenance&tab=materials&material="+encodeURIComponent(source.id)};
  if(!source.fresh)return {...info,state:"duplicate",notice:"已有相同原件，未覆盖。继续已有任务请查进度，私有材料需教师共享。"};
  const row=await prisma.sourceMaterial.findUniqueOrThrow({where:{id:source.id},select:{pagesJson:true,mimeType:true}});
  const meta=parseStoredMaterialMeta(row.pagesJson);
  if(meta.intake||meta.review)throw new ServiceError("原件已有核对记录，未启动处理。",409);
  if(!hasIntakeSource(meta,row.mimeType)) return {...info,state:"needs_attention",notice:"已归档原件，未找到可读取的图文，请核对文件。"};
  if(!meta.layoutPending&&!meta.questions.length&&!meta.pages.some(p=>p.textLines.length))return {...info,state:"needs_attention",notice:"原件已保存，未定位题目，请核对原页。"};
  let revision=reviewKey(row.pagesJson);
  if(answer instanceof File){
    try{
      const peer=await receiveIntakeFile(answer, undefined, true);
      if(!peer.fresh)throw new ServiceError("解析卷已存在，需人工核对",409);
      const paired=await updateReview(source.id,{action:"prepare",revision,answerId:peer.id,reader:"qwen"});
      revision=paired.revision;
      const linked=await prisma.sourceMaterial.findUniqueOrThrow({where:{id:peer.id},select:{pagesJson:true}});
      peerRevision=reviewKey(linked.pagesJson);
    }catch{
      return {...info,state:"needs_attention",notice:"原卷已保存，解析卷未能安全配对，请核对原件。"};
    }
  }
  registerDelivery(source.id,context.client,revision,mode==="self"?{peerRevision}:undefined);
  if(mode==="self")return {...info,state:"available",revision,next:"desk",notice:"用 desk 和 materialId 取原件工具，自主组织并交回候选。"};
  const work={operation:"work_question_intake" as const,materialId:source.id};
  const status=await workQuestionIntake({...work,action:"status"},context);
  if(!("remaining" in status)||(!status.remaining.length&&!status.review.pendingSolutions?.length&&!status.layout))
    return {...info,state:"needs_attention",progress:status};
  try {
    const progress=await workQuestionIntake({...work,action:"local"},{...context,batch:form.get("batch")==="1"});
    return {...info,state:"local",progress};
  }catch{
    return {...info,state:"needs_attention",progress:status,notice:"原件已保存。千问未启动，请核对服务和材料状态。不会自动转用旧流程。"};
  }
}
