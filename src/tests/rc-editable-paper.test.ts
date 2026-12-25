import {describe,it,afterEach,expect} from "vitest";
import {prisma} from "@/lib/prisma";
import {agentPaperDraft,approveDraft,readDraft,saveTeacherDraft,listDrafts} from "@/services/editable-paper-service";
import {execFileSync} from "node:child_process";
import {parseWebArchive} from "@/services/webarchive-intake";
import {POST} from "@/app/api/questions/paper-assets/route";
import {NextRequest} from "next/server";
import {AgentOperationSchema} from "@/lib/agent-operations";

const stem="合成题：选择正确的选项";
const ownerKey="local_teacher:editable";
const prefix="test-draft-editor-";
const teacher={role:"teacher",actorId:"local_teacher"};
const ids=new Set<string>();
const collected=new Set<string>();
async function bank(index:number) {
  const id=prefix+index,versionId=id+"-v";
  await prisma.question.create({data:{id,subject:"chemistry",currentVersionId:versionId,versions:{create:{
    id:versionId,versionNumber:1,stemText:stem+index,answerText:"合成答案"+index,analysisText:"合成说明",createdBy:"teacher",changeKind:"initial_capture",
  }}}});
  return {questionId:id,versionId};
}
afterEach(async()=>{
  const where={ownerKey,basketKey:{in:[...ids].map(id=>"editable-"+id)}};
  await prisma.paperSetRevision.deleteMany({where:{ownerKey,paperKey:where.basketKey}});
  await prisma.questionBasketRevision.deleteMany({where});
  await prisma.question.deleteMany({where:{OR:[{id:{startsWith:prefix}},{id:{in:[...collected]}}]}});
  ids.clear();collected.clear();
});
const call=(body:object)=>agentPaperDraft(prisma,AgentOperationSchema.parse({operation:"paper_draft",...body}));
async function create(){
  const first=await bank(1),second=await bank(2);
  const req={action:"create",requestKey:prefix+"new",title:"合成组卷 B",minutes:12,items:[
    {kind:"bank",sources:[first],title:"原题",points:2},
    {kind:"excerpt",sources:[{...second,part:"（1）"}],stem:"合成摘问",answer:"甲",note:"合成教师备注"},
    {kind:"adapted",sources:[{...second,part:"（2）"},{...first,part:"（1）"}],stem:"合成合并",answer:"乙",analysis:"原分析",points:3,lines:4},
    {kind:"original",stem:"合成新题",answer:"丙",points:2},
  ]};
  const r=await call(req);
  if(!("draftId" in r))throw new Error("no draft");
  ids.add(r.draftId);
  return {req,id:r.draftId};
}
describe("editable paper handoff",()=>{
  it("preserves teacher work across hosts, only collects on teacher confirmation and keeps prior papers pinned",async()=>{
    const n=await prisma.question.count();
    const {id,req}=await create();
    expect(await call(req)).toMatchObject({draftId:id,revision:1});
    expect(await prisma.question.count()).toBe(n+2);
    const one=await readDraft(prisma,id,"teacher");
    expect(one.body.items[0].stem).toBe(stem+"1");
    expect(one.body.items[2].sources).toHaveLength(2);
    one.body.items[1].stem="教师手改";
    const two=await saveTeacherDraft(prisma,{draftId:id,shared:true,requestKey:prefix+"teacher",expectedRevision:1,body:one.body});
    const third=two.body.items[2].itemId;
    const patch={action:"patch",draftId:id,expectedRevision:2,requestKey:prefix+"patch",
      changes:[{action:"edit",itemId:third,item:{analysis:"新分析"}}]};
    await expect(call({...patch,expectedRevision:1})).rejects.toMatchObject({status:409});
    await call(patch);
    const view=await readDraft(prisma,id,"teacher");
    expect(view.revision).toBe(3);
    expect(view.body.items[1]).toEqual(two.body.items[1]);
    expect(view.body.items[2]).toEqual({...two.body.items[2],analysis:"新分析"});
    expect(view.changed).toEqual([third]);
    expect((await listDrafts(prisma,"agent","合成组卷")).items.map(row=>row.draftId)).toContain(id);
    const approval={draftId:id,expectedRevision:3,digest:view.digest,requestKey:prefix+"publish",collect:[third]};
    await expect(approveDraft(prisma,approval,{role:"agent",actorId:"local_agent"})).rejects.toMatchObject({status:403});
    await expect(approveDraft(prisma,{...approval,digest:"other"},teacher)).rejects.toMatchObject({status:409});
    const paper=await approveDraft(prisma,approval,teacher);
    const q=await prisma.question.findFirstOrThrow({where:{parentQuestionId:prefix+"2"}});
    collected.add(q.id);
    expect((await approveDraft(prisma,approval,teacher)).id).toBe(paper.id);
    expect(await prisma.question.count()).toBe(n+3);
    await call({...patch,requestKey:prefix+"move",expectedRevision:3,changes:[{action:"move",itemId:third,afterId:null}]});
    const latest=await readDraft(prisma,id,"agent");
    expect(latest.body.items[0].itemId).toBe(third);
    expect(latest.paperId).toBeNull();
    expect((await readDraft(prisma,id,"teacher",3)).paperId).toBe(paper.id);
    expect((await readDraft(prisma,id,"teacher",1)).body.items[1].stem).toBe("合成摘问");
    expect(await prisma.questionUsageRecord.count({where:{questionId:q.id}})).toBe(0);
  });
  it("protects unshared changes and prevents stale or non-teacher writes",async()=>{
    const {id,req}=await create(),paper=await readDraft(prisma,id,"teacher");
    const draft=await saveTeacherDraft(prisma,{draftId:id,shared:false,requestKey:prefix+"private",expectedRevision:1,body:paper.body});
    expect(draft.shared).toBe(false);
    expect((await listDrafts(prisma,"agent")).items.some(row=>row.draftId===id)).toBe(false);
    await expect(call({action:"read",draftId:id,revision:1})).rejects.toMatchObject({status:404});
    await expect(call(req)).rejects.toMatchObject({status:404});
    await expect(call({action:"patch",draftId:id,requestKey:prefix+"force",expectedRevision:2,title:"覆盖"})).rejects.toMatchObject({status:404});
    expect(AgentOperationSchema.safeParse({operation:"paper_draft",action:"publish"}).success).toBe(false);
    for(const action of ["save_draft","approve_draft","export_draft_pdf"]){
      const res=await POST(new NextRequest("http://localhost/api/questions/paper-assets",{method:"POST",headers:{
        authorization:"Bearer test-never-teacher","Content-Type":"application/json"},body:JSON.stringify({action,payload:{}})}));
      expect(res.status).toBe(403);
    }
  });
  it("checks the actual handed-off text, score, image role and version",async()=>{
    const {id}=await create();
    const view=await readDraft(prisma,id,"teacher");
    view.body.items[0].stem="【答案】不能给学生";
    view.body.items[1].stem="根据下图 ![](unknown-asset)";
    view.body.items[2].partPoints=[1,1];
    const bad=await saveTeacherDraft(prisma,{draftId:id,shared:true,requestKey:prefix+"bad",expectedRevision:1,body:view.body});
    expect(bad.body.items[0].kind).toBe("adapted");
    expect(bad.issues.map(i=>i.blockers.length)).toEqual([1,1,1,0]);
    await expect(approveDraft(prisma,{draftId:id,expectedRevision:2,digest:bad.digest,requestKey:prefix+"no"},teacher)).rejects.toMatchObject({status:409});
    await prisma.questionVersion.update({where:{id:prefix+"1-v"},data:{answerText:"改过的答案"}});
    await expect(readDraft(prisma,id,"teacher")).rejects.toMatchObject({status:409});
  });
  it("extracts editable worksheet blocks without external chrome, preserves scripts, formulas, rows and answer boundary",async()=>{
    const html='<nav>out-of-scope</nav><div class="question-wrapper-container" data-number-index="7"><div class="stem-info">示例H<sub>2</sub>O<table><tr><td>甲</td><td>乙</td></tr><tr><td>A</td><td>B</td></tr></table></div><div class="option-item options-item two"><span class="option-info">甲</span></div><div class="answer-block"><div class="single-answer">A</div><div class="analysis-content">解释<script>out-of-scope</script></div><div class="id-container">out-of-scope</div></div><div class="answer-row line"></div></div>';
    const bytes=execFileSync("python3",["-c","import sys,plistlib;sys.stdout.buffer.write(plistlib.dumps({'WebMainResource':{'WebResourceData':sys.stdin.buffer.read()}},fmt=plistlib.FMT_BINARY))"],{input:html});
    const [card]=await parseWebArchive(bytes);
    expect(card).toMatchObject({number:"7",answer:"A",analysis:"解释",options:["甲"],columns:2,lines:1});
    expect(card.stem).toContain("H₂O");
    expect(card.stem).toContain("| --- | --- |");
    expect(JSON.stringify(card)).not.toContain("out-of-scope");
    expect(card.issues).not.toContain("MISSING_ANSWER");
  });
});
