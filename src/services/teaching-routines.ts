import {readFile} from "node:fs/promises";
import path from "node:path";
import {ApiError} from "@/lib/api-errors";
import {prisma} from "@/lib/prisma";
import {sharedSheetProgress} from "./grading";
import {previousLesson} from "./previous-lesson";
import {previousGrading} from "./sheet-review";
import {CLASSROOM_ACTOR,EDITOR_OWNER,readDraft} from "./editable-paper-service";
import {teachingHandoff} from "./teaching-handoff";

// Suggestions, not a state machine. No run, upload, grading or draft is started here.
export const routines = {
  prepare:{name:"准备一节课",skills:["st-lesson-prep","st-question-bank"],
    aim:"从上回学生能独立做到的地方接着教。给分班取舍、时间和配套练习。先看旧讲义和已发卡；只补缺项，核对版本、判分依据、备用卡和手机预设。"},
  finish:{name:"结束一节课",skills:["st-class-review"],
    aim:"按实授取 STEP 和扫描件。分开缺勤、未交、缺页、选做和提示后作答。交可判结果、需补材料和下节课的一道复测。没有要求写反馈就到这里停。"},
  feedback:{name:"课后反馈",skills:["student-track-after-class"],
    aim:"复用批改和课堂复盘。已有计划取 get_feedback_items；无计划按一节课取 get_collection_status，includeContactBackground=true。核对本家近况，长期缺勤或身份存疑单列。按追哥口吻逐家写、抽样对照后通读。只交草稿，不发送。"},
  tutor:{name:"个辅接班",skills:["yeerba-tutoring"],
    aim:"沿用上次交接和实际发出的作业。找出拿掉提示后最先卡住的一步，选一个小变化复测，再调今天的讲练。只问个人时按 studentId 查，不展开全班。"},
  research:{name:"阶段教研",skills:["st-research"],
    aim:"围绕老师要做的决定，先看 research_exams 的真卷与考法分布，按需用 get_teaching_outline 查证课纲与教材，student_track_research 看学情及分母。按设问比较考法与学生表现，指出变化、反例、复习顺序和可复测的问题。按需再做交互报告。"},
} as const;

// The caller chooses a topic, never a file path.
const notes = new Map(Object.entries({
  cards:"st-class-review/references/cards.md",step:"st-class-review/references/step.md",
  bank:"st-question-bank/references/bank.md",intake:"yeerba-batch-intake/SKILL.md",originals:"yeerba-batch-intake/references/originals.md",
  planning:"st-lesson-prep/references/planning.md",report:"st-intelligent-ui/SKILL.md",
  classroom:"student-track-after-class/references/classroom.md",drafts:"student-track-after-class/references/drafts.md",
  setup:"student-track-after-class/references/setup.md",
}));
export async function teachingNote(topic:string){
  const filename=notes.get(topic);
  if(!filename)throw new ApiError("请选择已列出的参考主题",400);
  return {topic,guide:(await readFile(path.join(process.cwd(),"skills",filename),"utf8")).replace(/^---[\s\S]*?---\s*/,"")};
}

export const routineMenu=Object.entries(routines).map(([routine,r])=>({routine,name:r.name}));
export const topics=[...notes.keys()];

export async function routineBrief(key:keyof typeof routines,sessionIds:string[]=[]){
  const selected=routines[key];
  const guide=(await readFile(path.join(process.cwd(),"skills",selected.skills[0],"SKILL.md"),"utf8")).replace(/^---[\s\S]*?---\s*/,"");
  const brief={routine:key,...selected,guide,topics,mode:"read_only",note:"这是接班资料。复用已有结果，按委托取舍，不必启动技能运行。保存或交接沿用原有授权入口。"};
  if(!sessionIds.length)return {...brief,handoff:await teachingHandoff()};
  const ids=[...new Set(sessionIds)];
  const sessions=await prisma.classSession.findMany({
    where:{id:{in:ids},type:"REGULAR",class:{deletedAt:null},semester:{deletedAt:null}},
    select:{id:true,classId:true,semesterId:true,date:true,lessonNumber:true,class:{select:{name:true,code:true}},
      _count:{select:{recordings:true,attendances:true}},
      sheetBatches:{where:{shared:true},select:{id:true,revision:true,
        _count:{select:{pages:{where:{ignored:false}},results:true}},
        paper:{select:{id:true,approvedBy:true,ownerKey:true,basketRevision:{select:{basketKey:true,revision:true}}}}}}},
  });
  if(sessions.length!==ids.length)throw new ApiError("请核对课次及可用范围",404);
  const drafts=new Map<string,ReturnType<typeof readDraft>>();
  const classes=await Promise.all(ids.map(async sessionId=>{
    const s=sessions.find(v=>v.id===sessionId)!;
    const scope={semesterId:s.semesterId,classId:s.classId!};
    const prior=key==="prepare"||key==="tutor" ? await previousLesson(scope,{before:s.date}) : null;
    const grading=prior?.grading??(key==="finish"||key==="feedback"?await previousGrading(prisma,sessionId,scope.classId):[]);
    const cards=await Promise.all(s.sheetBatches.map(async b=>{
      const counts={batchId:b.id,revision:b.revision,scans:b._count.pages,recorded:b._count.results};
      if(key==="finish"||key==="feedback"){
        const p=await sharedSheetProgress(prisma,b.id);
        return {...counts,submitted:p.total-p.missing,absent:p.absent,presentMissing:p.presentMissing,
          incomplete:p.incomplete,unknownMissing:p.unknownMissing,exceptions:p.exceptions};
      }
      if(key!=="prepare"||b.paper.approvedBy!==CLASSROOM_ACTOR||b.paper.ownerKey!==EDITOR_OWNER)return counts;
      const draftId=b.paper.basketRevision.basketKey.slice("editable-".length);
      try{
        if(!drafts.has(draftId))drafts.set(draftId,readDraft(prisma,draftId,"agent"));
        const draft=await drafts.get(draftId)!;
        return {...counts,draftId,printed:b.paper.basketRevision.revision,current:draft.revision,
          check:draft.classroomPaperId===b.paper.id?"same_revision":"review_revision"};
      }catch{return {...counts,check:"verify_source"}}
    }));
    return {...scope,sessionId,label:s.class?.name||s.class?.code,date:s.date,lesson:s.lessonNumber,
      ...s._count,cards,cardHint:key==="prepare"?(cards.length?"已有共享批次，先核对再复用，不重发":"未见共享卡，先查讲义及已印材料"):undefined,
      previous:prior?{sessionId:prior.sessionId,lesson:prior.lesson,date:prior.date,source:prior.source}:undefined,
      reviews:grading.map(g=>({batchId:g.batchId,graded:g.graded,recorded:g.received,
        ...(!g.review?{summary:"暂无小结"}:g.review.stale?{stale:true}:("next" in g.review?{summary:g.review.summary,next:g.review.next}:{}))}))};
  }));
  return {...brief,classes};
}
