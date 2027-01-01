import {expectedLessons} from "@/lib/contracts/after-class-ops";
import {prisma} from "@/lib/prisma";
import {activeTaskWhere} from "./agent-teacher-task-service";

// First read stays small: full tasks, student details and checkpoint text remain on demand.
export async function teachingHandoff(now = new Date()) {
  const day = (delta: number) => new Date(now.getTime() + (8 + delta * 24) * 3600000).toISOString().slice(0,10);
  const today = day(0), tomorrow = day(1);
  const dates=Array.from({length:8},(_,i)=>day(i));
  const [sessions, pending, recent, plans] = await Promise.all([
    prisma.classSession.findMany({
      where:{date:{gte:today,lte:day(7)},type:"REGULAR",class:{deletedAt:null},semester:{deletedAt:null}},
      orderBy:[{date:"asc"},{code:"asc"}],
      select:{id:true,date:true,lessonNumber:true,classId:true,class:{select:{name:true,code:true}},
        sheetBatches:{where:{shared:true},select:{id:true,revision:true,_count:{select:{pages:true}}}}},
    }),
    prisma.teacherTask.findMany({where:activeTaskWhere({status:"pending"}),
      select:{classId:true,class:{select:{name:true,code:true}},dueDate:true,dueSession:{select:{date:true}}}}),
    prisma.agentCheckpoint.groupBy({by:["jobId"],where:{NOT:[{jobId:{startsWith:"lesson:"}},{jobId:{startsWith:"lesson-review:"}}]},
      _max:{revision:true,createdAt:true},orderBy:[{_max:{createdAt:"desc"}},{jobId:"asc"}],take:4}),
    // One latest checkpoint per local day. Editing or cancelling a plan supersedes older revisions.
    prisma.agentCheckpoint.findMany({where:{jobId:{in:dates.map(d=>"prep:"+d)}},
      distinct:["jobId"],orderBy:[{jobId:"asc"},{revision:"desc"}],select:{jobId:true,revision:true,snapshot:true}}),
  ]);
  const planned=plans.flatMap(p=>{
    let raw:unknown;
    try{raw=JSON.parse(p.snapshot)?.expectedLessons}catch{return []}
    const result=expectedLessons.safeParse(raw);
    return result.success ? result.data.map(slot=>({...slot,date:p.jobId.slice(5),jobId:p.jobId,revision:p.revision})) : [];
  });
  const classes=planned.length?await prisma.class.findMany({where:{id:{in:planned.map(p=>p.classId)},deletedAt:null,semester:{deletedAt:null}},
    select:{id:true,name:true,code:true}}):[];
  const preparation=planned.flatMap(slot=>{
    const klass=classes.find(k=>k.id===slot.classId);
    if(!klass)return [];
    const session=sessions.find(s=>s.date===slot.date&&s.classId===slot.classId&&s.lessonNumber===slot.lessonNumber);
    const state=!session?"session_missing":!slot.needsCards?"scheduled":session.sheetBatches.length?"verify_card_revision":"no_shared_cards";
    return [{...slot,label:klass.name||klass.code,state,sessionId:session?.id??null}];
  });
  const tasks = new Map<string,{classId:string;label:string;pending:number;overdue:number;nextDue:string|null}>();
  for(const t of pending) {
    const row = tasks.get(t.classId) ?? {classId:t.classId,label:t.class.name||t.class.code,pending:0,overdue:0,nextDue:null};
    row.pending++;
    const due=t.dueSession?.date??t.dueDate;
    if(due && due<today)row.overdue++;
    if(due && (!row.nextDue || row.nextDue>due))row.nextDue=due;
    tasks.set(t.classId,row);
  }
  return {today,tomorrow,through:day(7),timezone:"Asia/Shanghai",preparation,
    schedule:sessions.map(s=>({classId:s.classId,label:s.class?.name||s.class?.code,sessionId:s.id,date:s.date,lesson:s.lessonNumber,
      sharedCards:s.sheetBatches.map(b=>({batchId:b.id,revision:b.revision,scans:b._count.pages}))})),
    pendingByClass:[...tasks.values()],recent:recent.map(r=>({jobId:r.jobId,revision:r._max.revision,at:r._max.createdAt})),
    guide:"先核对 preparation 中老师交代的备课与 schedule 已建课次，缺课次或缺卡在备课当天提醒。新安排交回 save_checkpoint 的 prep:YYYY-MM-DD。未建课次不代表没课，课次日期不表示上课时间。list_teacher_tasks 按班读，get_checkpoint 接续，逾期先核实履约。备课同步查答题卡；企微只交草稿。"};
}

// Pair by both class AND student. Never borrow a record from a different class in a combined plan.
export async function contactBackground(semesterId:string, scopes:{classId:string|null;studentId:string|null}[]) {
  const byClass = new Map<string,Set<string>>();
  for (const {classId,studentId} of scopes) if(classId&&studentId){
    const ids=byClass.get(classId)??new Set<string>();ids.add(studentId);byClass.set(classId,ids);
  }
  const background=new Map<string,Map<string,unknown>>();
  for(const [classId,ids] of byClass) {
    const students={in:[...ids]};
    const [lessons,tasks]=await Promise.all([
      prisma.classSession.findMany({where:{semesterId,classId,type:"REGULAR",class:{deletedAt:null},semester:{deletedAt:null},
        date:{lte:new Date(Date.now()+8*3600000).toISOString().slice(0,10)},attendances:{some:{}}},
        select:{date:true,lessonNumber:true,attendances:{where:{studentId:students},select:{studentId:true,present:true}}},
        orderBy:[{date:"desc"},{code:"desc"}],take:6}),
      prisma.teacherTask.findMany({where:{...activeTaskWhere({semesterId,classId,status:"pending"}),studentId:students},
        select:{id:true,studentId:true,action:true,dueDate:true,dueSessionId:true},orderBy:{createdAt:"desc"}}),
    ]);
    const people=new Map<string,unknown>();
    for(const studentId of ids) {
      people.set(studentId,{recentAttendance:lessons.map(s=>({date:s.date,lesson:s.lessonNumber,
        present:s.attendances.find(a=>a.studentId===studentId)?.present??null})),
        pending:tasks.filter(t=>t.studentId===studentId).map(t=>({id:t.id,action:t.action,dueDate:t.dueDate,dueSessionId:t.dueSessionId}))});
    }
    background.set(classId,people);
  }
  return background;
}
