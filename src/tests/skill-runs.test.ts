import {scopedRequest} from "@/services/skill-scope";
import {randomUUID} from "node:crypto";
import {afterEach,expect,it} from "vitest";
import {prisma} from "@/lib/prisma";
import {saveWorkflow} from "@/services/teaching-skills";
import {fromPreset} from "@/lib/contracts/teaching-skills";
import {AgentOperationSchema} from "@/lib/agent-operations";
import {runAgentOperation} from "@/services/agent-workflow-service";
import {listSkillRuns,reviewRun} from "@/services/skill-runs";
import {POST} from "@/app/api/teaching/skill-runs/route";

const id=randomUUID();
const scope={semesterId:"test-skill-autumn",classId:"test-skill-class"};
const workflow={...fromPreset("st-research"),name:"合成研究与选题",chain:["st-question-bank"],share:true};
const start={operation:"start_skill_run",...scope,goal:"合成教学",skills:[{id,revision:1}],requestKey:"test-skill-start"};
async function call(body:object){
  const response=await runAgentOperation(AgentOperationSchema.parse(body));
  return JSON.parse(JSON.stringify(response.resource));
}
async function seed(){
  await prisma.semester.create({data:{id:scope.semesterId,name:"合成技能学期",startDate:"2026-09-01",endDate:"2027-01-01",
    classes:{create:{id:scope.classId,code:"TEST-SKILL"}}}});
  await saveWorkflow(prisma,{id,workflow,expectedRevision:0});
}
afterEach(async()=>{
  await prisma.teachingSkillRun.deleteMany({where:scope});
  await prisma.workspaceOutlinerPreference.deleteMany({where:{ownerKey:"local_teacher:skill:"+id}});
  await prisma.classSession.deleteMany({where:scope});
  await prisma.class.deleteMany({where:{id:scope.classId}});
  await prisma.semester.deleteMany({where:{id:scope.semesterId}});
});
it("opens an individual tutoring handoff between lessons and keeps the student's scope",async()=>{
  await seed();
  const studentId="test-tutoring-student";
  await prisma.student.create({data:{id:studentId,studentId,name:"合成学生",gender:"男"}});
  try{
    await prisma.studentClassEnrollment.create({data:{...scope,studentId}});
    const catalog=await call({operation:"list_teaching_skills"});
    const skill=catalog.skills.find((s:{id:string})=>s.id==="yeerba-tutoring");
    expect(skill).toMatchObject({name:"个辅教学与接班",session:false});
    const personal={...scope,studentId};
    const {steps:[step]}=await call({operation:"compose_teaching_skills",...personal,skills:[{id:skill.id,revision:skill.revision}]});
    expect(step.guide).toContain(skill.name);
    expect(step.tools).toContain("get_question_matrix");
    const request=await scopedRequest(personal,skill.id,{operation:"get_question_matrix"});
    expect(request).toMatchObject({studentIds:[studentId],classIds:[scope.classId]});
  }finally{
    await prisma.studentClassEnrollment.deleteMany({where:{studentId}});
    await prisma.student.delete({where:{id:studentId}});
  }
});
it("only discovers explicitly shared revisions and stops stale compositions",async()=>{
  await seed();
  const list=async()=> (await call({operation:"list_teaching_skills"})).skills;
  expect(await list()).toContainEqual(expect.objectContaining({id,revision:1,chain:["st-question-bank"]}));
  const job=await call(start);
  expect(job.steps.map((step:{base:string})=>step.base)).toEqual(["st-research","st-question-bank"]);
  expect(job.stage.guide).toContain("课前教研");
  expect(job.stage.guide).toContain("student_track_skills");
  await saveWorkflow(prisma,{id,workflow:{...workflow,share:false},expectedRevision:1});
  expect(await list()).not.toContainEqual(expect.objectContaining({id}));
  await expect(call({operation:"get_skill_run",runId:job.runId})).rejects.toMatchObject({status:409});
  await expect(call(start)).rejects.toMatchObject({status:409});
  await expect(call({...start,skills:[{id:"st-research",revision:1}],classId:"test-other"})).rejects.toMatchObject({status:403});
});
it("requires real scoped reads, preserves revisions and rejects embedded writes and agent review",async()=>{
  await seed();
  const {runId}=await call(start);
  expect(await call(start)).toMatchObject({runId,replayed:true});
  await expect(call({...start,goal:"不同内容"})).rejects.toMatchObject({status:409});
  const step=(expectedRevision:number,action:string,request?:object,note?:string)=>call({
    operation:"step_skill_run",runId,expectedRevision,requestKey:"test-step-"+expectedRevision,action,request,note,
  });
  await expect(step(1,"advance",undefined,"跳过查询")).rejects.toMatchObject({status:409});
  await expect(step(1,"call",{operation:"rc_execute_approved"})).rejects.toMatchObject({status:400});
  await expect(step(1,"call",{operation:"get_question_matrix",classIds:["test-other"]})).rejects.toMatchObject({status:403});
  expect(await step(1,"call",{operation:"get_question_matrix"})).toMatchObject({revision:2,result:{state:"completed"}});
  expect(await step(1,"call",{operation:"get_question_matrix"})).toMatchObject({replayed:true,revision:2});
  expect(await step(2,"advance",undefined,"已核实范围")).toMatchObject({current:1,stage:{base:"st-question-bank"}});
  expect(await step(3,"blocked",undefined,"等待确认")).toMatchObject({state:"blocked"});
  await step(4,"resume");
  await step(5,"call",{operation:"query_questions",limit:1});
  const result=await step(6,"advance",undefined,"已核实候选");
  expect(result).toMatchObject({state:"completed",revision:7});
  const review={runId,expectedRevision:7,rating:"rework",reason:"需重新确认",interventions:1};
  const denied=await POST(new Request("http://localhost/api/teaching/skill-runs",{method:"POST",body:JSON.stringify(review),headers:{"x-st-caller-kind":"agent"}}));
  expect(denied.status).toBe(403);
  const reviewed=await reviewRun(review);
  expect(reviewed.review?.interventions).toBe(1);
  expect(reviewed.usage.tokens).toBeNull();
  expect((await listSkillRuns(scope.semesterId,scope.classId))[0].revision).toBe(8);
  await expect(reviewRun(review)).rejects.toMatchObject({status:409});
  expect(await call({operation:"get_skill_run",runId})).not.toHaveProperty("review");
});

it("keeps research history before the target and never silently broadens an empty range",async()=>{
  await seed();
  const ids=["first","target","future"];
  await prisma.classSession.createMany({data:ids.map((id,i)=>({
    ...scope,id,code:"2099040"+(i+1)+"01",date:"2099-04-0"+(i+1),semesterNumber:i+1,
  }))});
  const request={operation:"get_question_matrix",history:true};
  const target={...scope,sessionId:"target"};
  expect(await scopedRequest(target,"st-research",request)).toMatchObject({sessionIds:["first"]});
  await expect(scopedRequest({...scope,sessionId:"first"},"st-research",request)).rejects.toMatchObject({status:422});
  await expect(scopedRequest(target,"st-research",{...request,sessionIds:["future"]})).rejects.toMatchObject({status:403});
  await expect(scopedRequest(target,"st-class-review",request)).rejects.toMatchObject({status:403});
});

it("separates the scheduled target from historical evidence, even after its date",async()=>{
  await seed();
  const query={operation:"get_research_context",semesterId:scope.semesterId,classIds:[scope.classId],
    topic:"硫及其化合物",asOf:"2026-12-16"};
  const ids=["test-historical","test-scheduled","test-later"];
  await prisma.classSession.createMany({data:ids.map((id,i)=>({
    ...scope,id,code:"202612"+(11+i)+"51",date:"2026-12-"+(11+i),semesterNumber:i+1,lessonNumber:i+1,
    displayLabel:i===1?"硫及其化合物":"其他",
  }))});
  const studentId="test-research-student";
  await prisma.student.create({data:{id:studentId,studentId,name:"合成学生",gender:"男"}});
  try{
    await prisma.studentClassEnrollment.create({data:{...scope,studentId}});
    await prisma.attendance.createMany({data:ids.filter((_,i)=>i!==1).map(sessionId=>({sessionId,studentId}))});
    const summary=(await call(query)).classes[0];
    expect(summary).toMatchObject({stage:"scheduled",target:{lesson:2},delivery:"unknown",
      lastEvidence:"2026-12-11",attendanceRecords:1,sessionIds:[ids[0]]});
    expect((await call({...query,operation:"get_research_dataset",dataset:"sessions"})).classes[0].rows).toHaveLength(1);
    expect((await call({...query,targetLesson:9})).classes[0].stage).toBe("needs_target");
    await expect(call({...query,classIds:["test-other"]})).rejects.toMatchObject({status:400});
    await expect(scopedRequest({...scope,sessionId:ids[1]},"st-research",{operation:query.operation,targetLesson:3})).rejects.toMatchObject({status:403});
  }finally{
    await prisma.attendance.deleteMany({where:{studentId}});
    await prisma.studentClassEnrollment.deleteMany({where:{studentId}});
    await prisma.student.delete({where:{id:studentId}});
  }
});

it("carries an announced lesson across sessions without creating it or reviving a cancelled plan",async()=>{
  await seed();
  const today=(await call({operation:"list_teaching_skills"})).handoff.today;
  const jobId="prep:"+today;
  const slot={classId:scope.classId,lessonNumber:2,start:"09:10",needsCards:true};
  const write=(rev:number,expectedLessons:typeof slot[])=>call({operation:"save_checkpoint",jobId,requestKey:"test-day-"+rev,
    expectedRevision:rev,snapshot:{goal:"test-day",studentIds:[],sessionIds:[],planIds:[],results:[],next:[],questions:[],expectedLessons}});
  try{
    expect(await call({operation:"list_teaching_skills",directoryOnly:true})).not.toHaveProperty("handoff");
    await write(0,[slot]);
    const before=await call({operation:"list_teaching_skills"});
    expect(before.handoff.preparation).toContainEqual(expect.objectContaining({...slot,state:"session_missing"}));
    expect(await prisma.classSession.count({where:scope})).toBe(0);
    const session=await prisma.classSession.create({data:{...scope,lessonNumber:2,semesterNumber:2,date:today,code:"test-prep-"+id}});
    expect((await call({operation:"list_teaching_skills"})).handoff.preparation).toContainEqual(
      expect.objectContaining({state:"no_shared_cards",sessionId:session.id}));
    const request={operation:"grade_papers",action:"by_question",batchId:"test-other",no:1};
    const bound={...scope,sessionId:session.id};
    await expect(scopedRequest(bound,"st-class-review",request)).rejects.toMatchObject({status:403});
    await expect(scopedRequest(bound,"st-class-review",{...request,action:"submit"})).rejects.toMatchObject({status:403});
    await write(1,[]);
    expect((await call({operation:"list_teaching_skills"})).handoff.preparation).not.toContainEqual(expect.objectContaining({jobId}));
  }finally{
    await prisma.agentCheckpoint.deleteMany({where:{jobId,requestKey:{startsWith:"test-day-"}}});
  }
});

it("offers five optional teaching briefs without starting runs or loading entire manuals",async()=>{
  await seed();
  const directory=await call({operation:"list_teaching_skills"});
  expect(directory.routines.map((r:{routine:string})=>r.routine)).toEqual(["prepare","finish","feedback","tutor","research"]);
  expect(directory).not.toHaveProperty("guideText");
  const session=await prisma.classSession.create({data:{...scope,lessonNumber:1,semesterNumber:1,date:"2026-12-06",code:"test-brief-"+id}});
  for(const {routine} of directory.routines){
    const brief=await call({operation:"list_teaching_skills",routine,sessionIds:[session.id,session.id]});
    expect(brief.mode).toBe("read_only");
    expect(brief.classes).toHaveLength(1);
    expect(brief.classes[0]).toMatchObject({...scope,sessionId:session.id,cards:[]});
    expect(brief).not.toHaveProperty("steps");
    expect(brief.guide).not.toContain("Optional MCP Shortcut Setup");
  }
  expect(await prisma.teachingSkillRun.count({where:scope})).toBe(0);
  for(const topic of directory.topics){
    const note=await call({operation:"list_teaching_skills",topic});
    expect(note.guide.length).toBeGreaterThan(50);
    expect(note).not.toHaveProperty("handoff");
  }
  await expect(call({operation:"list_teaching_skills",topic:"../../.env"})).rejects.toMatchObject({status:400});
  await expect(call({operation:"list_teaching_skills",routine:"prepare",sessionIds:["test-missing"]})).rejects.toMatchObject({status:404});
  await expect(call({operation:"list_teaching_skills",routine:"feedback",topic:"setup"})).rejects.toMatchObject({status:400});
});
