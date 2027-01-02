import {afterAll,beforeAll,describe,expect,it,vi} from "vitest";
import sharp from "sharp";
import {mkdtemp,rm} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {prisma} from "@/lib/prisma";
import {collectedQuestionId,approveDraft,readDraft,saveTeacherDraft} from "@/services/editable-paper-service";
import {updateSessionAttendance} from "@/services/attendance-service";
import {issueClassroomCards,gradePapers,ingestSheets,sheetDesk,teacherSheet} from "@/services/grading";
import {drawCard,bubble,answerLayout} from "@/services/answer-sheet";
import {gradeOp} from "@/lib/contracts/grading";
import type {SheetDesk} from "@/lib/contracts/grading";

const id="test-yeerba-cards",who={role:"teacher",actorId:"local_teacher"};
let root="",paperId="",draftId="",twoPageDraftId="";
const item=(i:number)=>({kind:"original",stem:"合成反应练习 "+i,points:2,lines:3,
  ...(i===1?{options:["甲","乙","丙","丁"],answer:"B"}:{answer:"合成答案 "+i})});
beforeAll(async()=>{
  root=await mkdtemp(join(tmpdir(),"test-yeerba-cards-"));
  vi.stubEnv("STUDENT_TRACK_MEDIA_ROOT",root);
  await prisma.semester.create({data:{id,name:id,startDate:"2091-01-01",endDate:"2091-06-30",classes:{create:{code:id,id}}}});
  for(const i of [1,2])await prisma.student.create({data:{name:"合成学生"+i,id:id+i,studentId:id+i,gender:"未知",
    enrollments:{create:{semesterId:id,classId:id}}}});
  const d=await saveTeacherDraft(prisma,{expectedRevision:0,requestKey:id+"-draft",shared:true,body:{title:"合成小测",items:[item(1),item(2)]}});
  draftId=d.draftId;
  const view=await readDraft(prisma,draftId,"teacher");
  const p=await approveDraft(prisma,{draftId,expectedRevision:view.revision,digest:view.digest,requestKey:id+"-publish",collect:[]},who);
  paperId=p.id;
});
afterAll(async()=>{
  const batchIds=(await prisma.sheetBatch.findMany({where:{classId:id}})).map(r=>r.id);
  await prisma.sheetPage.deleteMany({where:{batchId:{in:batchIds}}});
  await prisma.sheetResult.deleteMany({where:{batchId:{in:batchIds}}});
  await prisma.sheetBatch.deleteMany({where:{classId:id}});
  if(twoPageDraftId){
    await prisma.paperSetRevision.deleteMany({where:{paperKey:"editable-"+twoPageDraftId}});
    await prisma.questionBasketRevision.deleteMany({where:{basketKey:"editable-"+twoPageDraftId}});
  }
  await prisma.classSession.deleteMany({where:{classId:id}});
  if(draftId)await prisma.paperSetRevision.deleteMany({where:{basketRevision:{basketKey:"editable-"+draftId}}});
  if(draftId)await prisma.questionBasketRevision.deleteMany({where:{basketKey:"editable-"+draftId}});
  await prisma.student.deleteMany({where:{studentId:{startsWith:id}}});
  await prisma.class.deleteMany({where:{id}});
  await prisma.semester.deleteMany({where:{id}});
  if(root)await rm(root,{recursive:true,force:true});
  vi.unstubAllEnvs();
});
async function batch(key:string){
  const b=await teacherSheet(prisma,{action:"create",paperId,classId:id,requestKey:id+key,spares:1,shared:true});
  return sheetDesk(prisma,b.id);
}
async function photo(d:SheetDesk,i:number,options:number[],rotation=0){
  const [boxes]=d.layout;
  const svg=drawCard(d,d.roster[i],boxes,1,d.layout.length);
  const ink=options.map(j=>{const p=bubble(boxes[0],j);return '<rect fill="black" x="'+(p.x-14)+'" y="'+(p.y-10)+'" width="28" height="20"/>'}).join("");
  return sharp(Buffer.from(svg.replace(/<\/svg>$/,ink+"</svg>"))).rotate(rotation).jpeg({quality:84}).toBuffer();
}
describe("统一答题卡",()=>{
  it("rejects empty papers before layout",()=>{
    expect(()=>answerLayout([])).toThrow("请先在题集中加入题目");
  });
  it("files exactly once after an absent pupil with a complete card is marked present",async()=>{
    const session=await prisma.classSession.create({data:{classId:id,semesterId:id,code:"2091062098",date:"2091-06-20",semesterNumber:1}});
    const fresh=await saveTeacherDraft(prisma,{expectedRevision:0,requestKey:id+"-late-draft",shared:true,
      body:{title:"合成迟到",items:[item(1),item(2)]}});
    const draftId=fresh.draftId;
    const draft=await readDraft(prisma,draftId,"teacher");
    const issued=await issueClassroomCards(prisma,gradeOp.parse({operation:"grade_papers",action:"issue",draftId,
      expectedRevision:draft.revision,sessionId:session.id,classId:id,spares:0}));
    const d=await sheetDesk(prisma,issued.batchId);
    const studentId=d.roster[0].studentId!;
    const mark=(present:boolean)=>updateSessionAttendance(session.id,[{studentId,present}]);
    await mark(false);
    await ingestSheets(prisma,d.id,await photo(d,0,[1]));
    const p=(await sheetDesk(prisma,d.id)).pages[0];
    await gradePapers(prisma,gradeOp.parse({operation:"grade_papers",batchId:d.id,action:"submit",pageId:p.id,
      expectedRevision:p.revision,proposal:{marks:[{no:2,score:1,answer:"合成答案",reason:"合成评分依据"}]}}));
    expect((await sheetDesk(prisma,d.id)).progress).toMatchObject({confirmed:0,attendanceConflicts:1});
    await mark(true);
    await mark(true);
    expect((await sheetDesk(prisma,d.id)).progress).toMatchObject({confirmed:1,missing:1,attendanceConflicts:0});
    expect(await prisma.studentQuestionResponse.count({where:{studentId,sessionId:session.id}})).toBe(2);
    await prisma.studentQuestionResponse.deleteMany({where:{sessionId:session.id}});
    await prisma.question.deleteMany({where:{id:{in:draft.body.items.map(i=>collectedQuestionId(draftId,i))}}});
    await prisma.sheetPage.deleteMany({where:{batchId:d.id}});
    await prisma.sheetResult.deleteMany({where:{batchId:d.id}});
    await prisma.sheetBatch.delete({where:{id:d.id}});
    await prisma.paperSetRevision.deleteMany({where:{basketRevision:{basketKey:"editable-"+draftId}}});
    await prisma.questionBasketRevision.deleteMany({where:{basketKey:"editable-"+draftId}});
  });
  it("reads only handwriting for a clear fill, rejects stale changes and confirms ready students alone",async()=>{
    const d=await batch("-regular");
    const img=await photo(d,0,[1],180);
    const first=await ingestSheets(prisma,d.id,img);
    expect(first.added).toBe(1);
    expect((await ingestSheets(prisma,d.id,img)).duplicates).toBe(1);
    await ingestSheets(prisma,d.id,await photo(d,1,[0,1]));
    const r=await sheetDesk(prisma,d.id);
    const p=r.pages[0];
    expect(p.marks[0]).toMatchObject({answer:"B",score:2,uncertain:false});
    expect(p.needed).toEqual([2]);
    expect(r.pages[1].issue).toMatch(/多涂/);
    const req={operation:"grade_papers",batchId:d.id,pageId:p.id};
    const crop=await gradePapers(prisma,gradeOp.parse({...req,action:"page"}));
    expect(crop).toMatchObject({questions:[2],identityStrip:false});
    const op=gradeOp.parse({...req,action:"submit",expectedRevision:p.revision,proposal:{marks:[{no:2,score:1,answer:"合成答案",reason:"缺少依据"}]}});
    await expect(gradePapers(prisma,{...op,proposal:{issue:"",marks:[{...op.proposal!.marks[0],score:3}]}})).rejects.toMatchObject({status:400});
    await gradePapers(prisma,op);
    expect(await gradePapers(prisma,op)).toMatchObject({replayed:true});
    const v=await sheetDesk(prisma,d.id);
    expect(v.students[0]).toMatchObject({score:3,state:"ready"});
    const pass={action:"confirm" as const,batchId:d.id,expectedRevision:v.revision,students:[id+"1"]};
    await expect(teacherSheet(prisma,{...pass,students:[id+"1",id+"2"]})).rejects.toMatchObject({status:409});
    await teacherSheet(prisma,pass);
    await expect(teacherSheet(prisma,pass)).rejects.toMatchObject({status:409});
    const done=await sheetDesk(prisma,d.id);
    expect(done.students.map(s=>s.state)).toEqual(["confirmed","review"]);
    expect(done.students[0].score).toBe(3);
    expect(done.students[1].score).toBeNull();
    await teacherSheet(prisma,{action:"share",batchId:d.id,expectedRevision:done.revision,shared:false});
    await expect(gradePapers(prisma,gradeOp.parse({...req,action:"read"}))).rejects.toMatchObject({status:404});
    expect(gradeOp.safeParse({...req,action:"confirm"}).success).toBe(false);
  });
  it("keeps unknown identity, duplicates and wrong editions out of the gradebook",async()=>{
    const d=await batch("-spare"),other=await batch("-other");
    await ingestSheets(prisma,d.id,await photo(other,0,[1]));
    await ingestSheets(prisma,d.id,await photo(d,2,[0]));
    const v=await sheetDesk(prisma,d.id);
    expect(v.pages[0].issue).toMatch(/卷号/);
    expect(v.students.every(s=>s.state==="missing")).toBe(true);
    await teacherSheet(prisma,{action:"bind",batchId:d.id,expectedRevision:v.revision,token:d.roster[2].token,studentId:id+"2"});
    await ingestSheets(prisma,d.id,await photo(d,1,[1]));
    const changed=await sheetDesk(prisma,d.id);
    expect(changed.students[1].reasons.join()).toMatch(/重复页/);
    expect(changed.students[1].score).toBeNull();
    const summary=await gradePapers(prisma,{operation:"grade_papers",batchId:d.id,action:"read"});
    expect(summary).toMatchObject({total:2,missing:1,duplicates:1,review:1,unclaimedPages:1,exceptions:2,tasks:[]});
  });

  it("keeps an unreadable or mismatched page out of confirmed results as exceptions and never counts missing work as zero",async()=>{
    const d=await batch("-missing");
    const other=await batch("-invalid");
    await ingestSheets(prisma,d.id,await photo(other,0,[1]));
    const v=await sheetDesk(prisma,d.id);
    expect(v.pages[0].issue).toMatch(/卷号/);
    expect(v.students.every(s=>s.state==="missing"&&s.score===null)).toBe(true);
    await expect(teacherSheet(prisma,{action:"confirm",batchId:v.id,expectedRevision:v.revision,students:[v.students[0].studentId]})).rejects.toMatchObject({status:409});
  });

  it("distinguishes one missing page from a fully marked set even when neither needs the model",async()=>{
    const draft=await saveTeacherDraft(prisma,{expectedRevision:0,requestKey:id+"two-pages",shared:true,
      body:{title:"合成两页",items:Array.from({length:15},(_,i)=>({...item(1),stem:"合成练习 "+(i+1)}))}});
    twoPageDraftId=draft.draftId;
    const view=await readDraft(prisma,twoPageDraftId,"teacher");
    const paper=await approveDraft(prisma,{draftId:twoPageDraftId,expectedRevision:view.revision,digest:view.digest,
      requestKey:id+"two-confirm",collect:[]},who);
    const b=await teacherSheet(prisma,{action:"create",paperId:paper.id,classId:id,requestKey:id+"two",spares:0,shared:true});
    const d=await sheetDesk(prisma,b.id);
    const read=()=>gradePapers(prisma,{operation:"grade_papers",batchId:b.id,action:"read"});
    const upload=async(index:number)=>{
      const boxes=d.layout[index];
      const svg=drawCard(d,d.roster[0],boxes,index+1,d.layout.length);
      const ink=boxes.map(box=>{
        const {x,y}=bubble(box,1);
        return '<rect fill="black" x="'+(x-14)+'" y="'+(y-9)+'" width="28" height="18"/>';
      }).join("");
      return ingestSheets(prisma,d.id,await sharp(Buffer.from(svg.replace(/<\/svg>$/,ink+"</svg>"))).jpeg().toBuffer());
    };
    expect(d.layout.length).toBe(2);
    expect(await read()).toMatchObject({missing:2,ready:0,review:0,exceptions:0,tasks:[]});
    await upload(0);
    const half=await sheetDesk(prisma,b.id),report=await read();
    expect(report).toMatchObject({...half.progress,missing:1,ready:0,incomplete:1,exceptions:1,review:1,tasks:[],
      attention:[{missingPages:[2],duplicatePages:[]}]});
    expect(JSON.stringify(report)).not.toContain("合成学生");
    expect(JSON.stringify(report)).not.toContain(d.roster[0].token);
    await expect(teacherSheet(prisma,{action:"confirm",batchId:d.id,expectedRevision:half.revision,students:[id+"1"]})).rejects.toMatchObject({status:409});
    await upload(1);
    const full=await sheetDesk(prisma,b.id);
    expect(await read()).toMatchObject({...full.progress,missing:1,ready:1,incomplete:0,exceptions:0,review:0,tasks:[]});
    await teacherSheet(prisma,{action:"confirm",batchId:d.id,expectedRevision:full.revision,students:[id+"1"]});
    const recorded=await read();
    expect(recorded).toMatchObject({ready:0,confirmed:1,missing:1,exceptions:0,
      perQuestion:Array.from({length:15},(_,i)=>({no:i+1,count:1,average:2}))});
    expect(await prisma.studentQuestionResponse.count({where:{studentId:id+"1"}})).toBe(0);
  });
});
