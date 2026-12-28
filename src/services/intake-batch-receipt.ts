import {readFile, stat} from "node:fs/promises";
import {prisma} from "@/lib/prisma";

// A local CLI can run for hours. The operator selects the receipt when
// starting ST. Neither a browser nor an MCP request supplies a filesystem path.
async function receipt(){
  const file=process.env.STUDENT_TRACK_INTAKE_RECEIPT;
  if(!file)return null;
  const info=await stat(file);
  if(!info.isFile()||info.size>2_000_000)return null;
  const entries=new Map<string,{number:number;files:number;held:number;finished:boolean;kind?:string;answers?:number;reading?:boolean;notice?:string}>();
  let finished=false,errors=0;
  for (const line of (await readFile(file,"utf8")).split("\n")){
    if(!line.startsWith("{"))continue;
    try{
      const event=JSON.parse(line);
      if(event.state==="finished")finished=true;
      if(event.state==="attention"||event.state==="check_pair")errors++;
      if(typeof event.id!=="string"||!Number.isInteger(event.number))continue;
      if(event.state==="reading") entries.set(event.id,{number:event.number,files:event.files,held:0,finished:false,reading:true});
      if(event.state==="prepared")entries.set(event.id,{number:event.number,files:event.files,held:event.held,finished:false,
        kind:event.kind,answers:event.answers});
      const record=entries.get(event.id);
      if (record && (event.state === "attention" || event.state === "processed")) {
        record.finished = true;
        record.reading = false;
        record.notice = event.state === "attention" ? event.notice : undefined;
      }
    }catch{ /* last line may still be streaming */ }
  }
  return {entries,finished,errors};
}

export async function inLocalBatch(id:string){
  const state=await receipt().catch(()=>null);
  const item=state?.entries.get(id);
  return !!item&&!state?.finished&&!item.finished;
}

export async function localBatchOverview(){
  const state=await receipt();
  if(!state)return null;
  const {entries,finished,errors}=state;
  const rows=await prisma.$queryRaw<{id:string;title:string;total:bigint;pagesRead:bigint;done:bigint;partial:bigint;labels:bigint}[]>`
    SELECT id,title,coalesce(json_array_length(pagesJson,'$.questions'),0) AS total,
      coalesce(json_array_length(pagesJson,'$.intake.agentPaper.read'),0) +
      coalesce(json_array_length(pagesJson,'$.intake.agentPaper.sourcePages'),0) +
      coalesce(json_array_length(pagesJson,'$.pageDraft.original'),0) +
      coalesce(json_array_length(pagesJson,'$.pageDraft.answers'),0) AS pagesRead,
      coalesce(json_array_length(pagesJson,'$.intake.agentPaper.delivered'),
        (SELECT count(*) FROM json_each(pagesJson,'$.intake.work') WHERE json_array_length(value,'$.remaining')=0)) AS done,
      (SELECT count(*) FROM json_each(pagesJson,'$.intake.work') WHERE json_array_length(value,'$.remaining')>0) AS partial,
      (SELECT coalesce(sum(json_array_length(value,'$.labels')),0) FROM json_each(pagesJson,'$.intake.suggestions')) AS labels
    FROM SourceMaterial WHERE id IN (SELECT value FROM json_each(${JSON.stringify([...entries.keys()])}))`;
  const items=rows.map(r=>({...entries.get(r.id)!,id:r.id,title:r.title,total:Number(r.total),pagesRead:Number(r.pagesRead),
    done:Number(r.done),partial:Number(r.partial),labels:Number(r.labels)})).sort((a,b)=>a.number-b.number);
  return {items,finished,errors};
}
