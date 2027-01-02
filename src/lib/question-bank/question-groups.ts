import {imageRefs} from "./paper-images";
import {z} from "zod";
import { permittedIntakeText } from "./intake-privacy";
import { unsafeStudentText } from "./student-answer-markers";
import type {ParsedQuestionCandidate as Item} from "./paper-parser";

// A group belongs to an original. Members use the assistant's stable local
// keys, not the printed labels. Absence of uses means "keep all context".
const id=z.string().trim().min(1).max(200);
const key=z.union([id,z.int().positive()]).transform(String);
export const groupInput=z.array(z.strictObject({
  id, title:id.optional(),
  context:z.array(z.strictObject({id,text:z.string().trim().min(1),
    page:z.int().positive().optional(),wordLines:z.tuple([z.int().positive(),z.int().positive()]).optional()})),
  members:z.array(z.strictObject({
    no:key,
    uses:z.array(id).optional().describe("用到的材料标识，未指定时保留全组材料"),
    dependsOn:z.array(key).optional().describe("需要的前问标识，不填时不推测依赖"),
  })).min(1),
}));
export type QuestionGroup=z.infer<typeof groupInput>[number];

export function groupIssue(groups:QuestionGroup[],expected:string[]){
  const keys=new Set(expected),ids=new Set<string>();
  for(const g of groups){
    if(ids.has(g.id))return "题组标识重复";
    ids.add(g.id);
    if(!permittedIntakeText(JSON.stringify(g))||g.context.some(c=>unsafeStudentText(c.text)))
      return "请从题组中移除个人资料和答案";
    const parts=new Set(g.context.map(c=>c.id));
    if(parts.size!==g.context.length)return "同一题组的材料标识不能重复";
    const earlier=new Set<string>();
    for(const m of g.members){
      if(earlier.has(m.no)||!keys.has(m.no))return "同一组内请按清单引用不同条目";
      if(m.uses?.some(k=>!parts.has(k)))return "请核对引用的共同材料标识";
      if(m.dependsOn?.some(k=>!earlier.has(k)))return "依赖必须指向同组前面的问题";
      earlier.add(m.no);
    }
  }
}

export function membership(groups:QuestionGroup[]|undefined,no:string){
  const all=memberships(groups,no);
  if(all.length)return all.length===1?all[0]:{...all[0],otherGroups:all.slice(1)};
}

export function memberships(groups:QuestionGroup[]|undefined,no:string){
  return (groups??[]).filter(g=>g.members.some(m=>m.no===no)).map(g=>{
  const position=g.members.findIndex(m=>m.no===no);
  const m=g.members[position];
  return {id:g.id,title:g.title,position:position+1,
    uses:m.uses??g.context.map(c=>c.id), dependsOn:m.dependsOn??[]};
  });
}

// Freeze only the chosen context and prerequisite prompts into the existing
// version snapshot. Never substitute a preceding answer or solution.
export function applyGroups(items:Item[],groups:QuestionGroup[],previous:QuestionGroup[]=[]){
  if(!previous.length&&!groups.length)return;
  const byNo=new Map(items.map(q=>[q.questionNo,q]));
  // Clear only the projection of a previous membership, not a standalone
  // source stem. Both removing a member and dissolving a group go through here.
  const linked=new Set(groups.flatMap(g=>g.members.map(m=>m.no)));
  for(const m of previous.flatMap(g=>g.members)){
    const q=byNo.get(m.no);
    if(!q||linked.has(m.no))continue;
    const old=new Set(imageRefs(q.sharedStemText??""));
    const own=new Set(imageRefs([q.stemText,...q.options].join("\n")));
    q.diagramRefs=q.diagramRefs.filter(r=>!old.has(r)||own.has(r));
    if(old.size)q.visualCount=q.diagramRefs.length;
    q.sharedStemText=null;q.hasSharedStem=false;
  }
  for(const no of linked){
      const q=byNo.get(no);
      if(!q)continue;
      const required=new Set([no]);
      for(const key of required)for(const group of memberships(groups,key)){
        for(const parent of group.dependsOn)if(parent!==no)required.add(parent);
      }
      const uses=groups.flatMap(group=>group.context.filter(c=>group.members.some(m=>
        required.has(m.no)&&(!m.uses||m.uses.includes(c.id)))));
      const parents=[...new Set(groups.flatMap(g=>g.members.map(m=>m.no)))].flatMap(key=>{
        if(!required.has(key)||key===no)return [];
        const prior=byNo.get(key);
        if(!prior)return ["[待补前问 "+key+"]"];
        return [["第 "+prior.rawLabel+" 问", prior.stemText,...prior.options].join("\n")];
      });
      const old=new Set(imageRefs(q.sharedStemText??""));
      q.sharedStemText=[...uses.map(c=>c.text), ...parents].join("\n")||null;
      q.hasSharedStem=!!q.sharedStemText;
      const refs=imageRefs([q.sharedStemText,q.stemText,...q.options].join("\n"));
      const textOnly=!q.diagramRefs.length;
      q.diagramRefs=[...new Set([...q.diagramRefs.filter(r=>!old.has(r)),...refs])];
      q.visualCount=q.diagramRefs.length || (textOnly?q.visualCount:0);
  }
}
