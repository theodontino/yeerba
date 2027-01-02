import {z} from "zod";

// Optional anchors, never a second copy of the question. Keep complete text in
// source order even for an unknown shape, an unfinished question or a mixed table.
export const inputBlock=z.object({
  text:z.string().optional().describe("学生看到的原文，可含图、表格、设问编号或公式。"),
  id:z.string().optional().describe("本题内的自定标识"),
  kind:z.string().optional().describe("如 material、condition、ask、free，可自定。"),
  part:z.string().optional().describe("可摘问时写原标号，如（3）②。没有印刷编号可用自定标识。"),
  uses:z.array(z.string()).optional().describe("只引用必要的材料标识。省略时保留此前的材料。"),
  dependsOn:z.array(z.string()).optional().describe("引用需要一同带出的前问标识，不带前问答案。"),
  options:z.array(z.string()).optional().describe("仅属于这个小问的一组选项，按原序。"),
});
export type InputBlock=z.infer<typeof inputBlock>;
const span=z.object({
  id:z.string(),kind:z.string().optional(),part:z.string().optional(),
  uses:z.array(z.string()).optional(),dependsOn:z.array(z.string()).optional(),
  lines:z.int().positive(), optionCount:z.int().nonnegative().optional(),
});
const outline=z.object({spans:z.array(span),optionNotes:z.array(z.string()).optional()});
export type Outline=z.infer<typeof outline>;
type Indexed={stemText:string;outline?:Outline};
export function readOutline(raw?:string|null):Outline|undefined{
  if(!raw)return;
  try{return outline.safeParse(JSON.parse(raw)).data;}catch{return;}
}

function textOf(block:InputBlock){
  return [block.text?.trim(),...block.options??[]].filter(Boolean).join("\n");
}

export function prepareBlocks(stem:string|undefined,blocks:(InputBlock|string)[]|undefined,notes?:string[]){
  const source=blocks?.map(b=>typeof b==="string"?{text:b}:b)??[];
  const rows=source.map((b,index)=>{
    const text=textOf(b);
    const id=b.id?.trim()||b.part?.trim()||"block-"+(index+1);
    const part=b.part?.trim()|| (b.kind==="ask"&&b.id ? id:undefined);
    const info={id,kind:b.kind,part,uses:b.uses,dependsOn:b.dependsOn,lines:text.split("\n").length,
      optionCount:b.options?.filter(Boolean).length||undefined};
    return {text,info};
  }).filter(x=>x.text);
  const combined=rows.map(b=>b.text).join("\n");
  const text=stem?.trim()||combined;
  const warnings:string[]=[];
  const spans=rows.map(r=>r.info);
  if(combined&&combined!==text)warnings.push("正文与分段不同，已保留完整正文，分段待核");
  const ids=new Set<string>(),parts=new Set<string>();
  for(const b of spans){
    if(ids.has(b.id)||(b.part&&(parts.has(b.part)||b.part.length>80))){
      warnings.push("分段标识重复或过长，已按原顺序收下整题");break;
    }
    ids.add(b.id);
    if(b.part)parts.add(b.part);
  }
  const result:Outline={spans:warnings.length?[]:spans,...(notes?.length?{optionNotes:notes}:{})};
  return {text,outline:result.spans.length||result.optionNotes?result:undefined,warnings};
}

export function originalBlocks(q:Indexed) {
  const lines=q.stemText.split("\n");
  let start=0;
  const blocks=(q.outline?.spans??[]).map(({lines:count,...b})=>{
    const text=lines.slice(start,start+count).join("\n");
    start+=count;
    return {...b,text};
  });
  return start===lines.length?blocks:[];
}

// Include exactly the stated dependencies plus their own context, in original
// order. An incomplete reference falls back to the intact question, never to a guess.
export function namedAsks(q:Indexed) {
  const blocks=originalBlocks(q);
  const index=new Map(blocks.map((b,i)=>[b.id,i]));
  return blocks.flatMap((b,i)=>{
    if(!b.part)return [];
    const needed=new Set<number>([i]);
    let incomplete=false;
    for(let n=i;n>=0;n--){
      if(!needed.has(n))continue;
      const block=blocks[n];
      const uses=block.uses??(block.part ? blocks.slice(0,n).filter(x=>!x.part).map(x=>x.id) : []);
      for(const key of [...uses,...block.dependsOn??[]]){
        const at=index.get(key);
        if(at===undefined || at>=n){incomplete=true;continue;}
        needed.add(at);
      }
    }
    const selected=blocks.filter((_,n)=>needed.has(n));
    return [{id:b.id,part:b.part,text:b.text,selectedIds:selected.map(v=>v.id),
      excerpt:incomplete?q.stemText:selected.map(v=>v.text).join("\n"),
      background:selected.filter(v=>v.id!==b.id).map(v=>v.text).join("\n"),
      incomplete,optionCount:b.optionCount}];
  });
}

// Editor and agent select by the original labels. Keep each prerequisite once,
// even if two selected subquestions use the same diagram.
export function selectPromptParts(source:{stem:string;common?:string;outline?:Outline},parts?:string[]) {
  const prefix=source.common && source.stem.startsWith(source.common+"\n") ? source.common+"\n" : "";
  const indexed={stemText:source.stem.slice(prefix.length),outline:source.outline};
  const asks=namedAsks(indexed);
  const chosen=asks.filter(a=>parts?.includes(a.part));
  const needed=new Set(chosen.flatMap(a=>a.selectedIds));
  const incomplete=chosen.some(a=>a.incomplete) || (parts?.length??0)!==chosen.length;
  return {asks, incomplete, stem:!chosen.length||incomplete?source.stem:prefix+
    originalBlocks(indexed).filter(b=>needed.has(b.id)).map(b=>b.text).join("\n")};
}
