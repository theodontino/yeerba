import { z } from "zod";

export const methods = ["VPS","断点四判据","停钉探递退","ChemReview"] as const;
export const skillIds = ["st-research","st-lesson-prep","st-question-bank","st-class-review","st-family-service","st-intelligent-ui","student-track-after-class","yeerba-tutoring"] as const;
export type SkillId = typeof skillIds[number];

type Preset = {
  name:string; input:string; steps:string; output:string; gate:string;
  tools:string[]; session:boolean; version:string;
};

export const presets:Record<SkillId,Preset> = {
  "st-research":{
    name:"课前教研",input:"教学主题、已完成的课次范围、想验证的问题",
    steps:"实际用题后核对版本与 pendingAdvice，按教师常设委托单独交回新增建议并读回，明确只读除外。从 previousLesson 接续上次实课。对照具体设问、已判分作答与提示，独立性未知时单列。找出最值得补的能力，给出能验证判断的个案与练习。",
    output:"班级对照、原始证据、复测建议",gate:"教师决定教学重点，不自动登记干预。",
    tools:["research_exams","get_teaching_outline","get_research_context","get_research_dataset","get_question_matrix","get_fixed_report","get_student_profile_analytics","list_session_facts"],session:false,version:"1.0.0",
  },
  "st-lesson-prep":{
    name:"智能备课",input:"教学重点、已学范围、时间预算与巡堂时长",
    steps:"实际用题后核对版本与 pendingAdvice，按教师常设委托单独交回新增建议并读回，明确只读除外。按本班上次课和现有教材做取舍。未排下讲用目标讲次取教研摘要，已排课再预览。备课时同步检查分班答题卡、讲义版本及判分依据。核对版本和先备，区分进门诊断与出门检测，再用真实预览检验时间与替代题。",
    output:"按班级接续实际进度，安排讲练与独立复测，排课后可预览",gate:"受控步骤只做预览。发卡与打印走已有授权入口，教师定稿独立。",
    tools:["research_exams","get_research_context","get_transcript_workspace","get_question_matrix","get_question_collection","compare_question_budget","get_teaching_outline","get_lesson_context","query_questions","get_question_detail","prepare_lesson","plan_lesson"],session:false,version:"1.0.0",
  },
  "st-question-bank":{
    name:"题库选题",input:"知识主题、能力组合、题量、排除条件",
    steps:"实际用题后核对版本与 pendingAdvice，按教师常设委托单独交回新增建议并读回，明确只读除外。标注先查 get_annotation_guide，用 find_annotation_terms 检索并沿用教师标准词，再用 read_annotation_batch 批量读取。样本为空不代表系统不支持。按能力分组检索，查重并核对图表、题干、答案、先备和使用历史。保留不能选用的具体原因。",
    output:"组卷用 paper_draft，发卡用 grade_papers issue。课堂卷批改后正常成绩自动入库，read 取报告，sample 抽检。",gate:"保留题库原题及教师手改。课堂卡固定共享稿版本，不代签正式出卷。",
    tools:["research_exams","get_question_collection","get_annotation_guide","find_annotation_terms","read_annotation_batch","research_question_bank","query_questions","get_question_detail","get_question_lineage","get_session_shortlist","get_fixed_report"],session:false,version:"1.0.0",
  },
  "st-class-review":{
    name:"课后复核",input:"已完成课次、待核实材料或已有反馈计划",
    steps:"逐班核对录音、STEP、考勤、作答和反馈证据，待审逐字稿仅作接班线索。分类报告缺失与异常，核对近期出勤与家庭托付，长期缺勤先单列。保护教师已编辑的文字，企微停在草稿。",
    output:"需补材料、待核对学生和下一步建议",gate:"默认只读。草稿写回需另行授权，禁止代批或发送。",
    tools:["get_collection_status","grade_papers","get_transcript_workspace","get_question_matrix","list_plans","get_feedback_items","get_checkpoint"],session:true,version:"1.0.0",
  },
  "st-family-service":{
    name:"服务与续班",input:"冻结周期、目标、统计截止日",
    steps:"核对冻结名单、实际交易、意愿与承诺。分列成交率、目标达成率和距离目标人数。证据不足时列出缺口。",
    output:"经营对照、逾期服务与跟进顺序",gate:"不改交易、履约或账本，不联系家长。",
    tools:["b5_class_overview","b5_student_work","list_due_commitments","list_commitments"],session:false,version:"1.0.0",
  },
  "st-intelligent-ui":{
    name:"交互研究报告",input:"研究问题、报表或选区引用、希望比较的范围",
    steps:"先核对宿主支持的呈现能力。明确分母、来源和时点，提供下钻。区分实时查询与本地快照。",
    output:"受控报告或带证据链接的摘要",gate:"保存选区或收藏需另行确认。",
    tools:["rc_report","get_fixed_report","resolve_report_selection","get_question_matrix"],session:false,version:"1.0.0",
  },
  "yeerba-tutoring":{
    name:"个辅教学与接班",input:"学生、当前教学目标，以及手头的交接材料、课堂记录或作业",
    steps:"从上次停下的地方继续。分清学生独立写出的步骤和提示后接上的步骤，找一处会改变后续教学的证据。",
    output:"一对一接班、周练与作业复盘。说明学生自己走到哪一步，怎样调整后续练习或下次课。",gate:"按授权范围读材料，保留原答和教师修正。",
    tools:["get_student_profile_analytics","get_question_matrix","list_session_facts","list_commitments","get_question_collection","get_question_detail"],session:false,version:"1.0.0",
  },
  "student-track-after-class":{
    name:"班课反馈与交接",input:"目标课次、已授权材料来源、反馈要求",
    steps:"检查采集与名单，提出归档和反馈方案。逐项核对版本，保留教师修改，出现歧义时暂停受影响对象。",
    output:"材料清单、反馈候选和交接事项",gate:"按既有委托交接草稿，不代批、不发送。",
    tools:["get_collection_status","grade_papers","list_session_facts","list_plans","get_feedback_items","get_checkpoint"],session:true,version:"1",
  },
};

const text=z.string().trim().min(1);
const workflowFields=z.strictObject({
  name:text.max(60),base:z.enum(skillIds),baseVersion:text.max(32),
  method:z.enum(methods).nullable(),input:text.max(500),steps:text.max(3000),output:text.max(500),
  enabled:z.boolean(),share:z.boolean().optional(),chain:z.array(z.enum(skillIds)).max(6).optional(),
  lesson:z.strictObject({minutes:z.int().min(5).max(240),walk:z.int().min(0).max(239),
    restrictions:z.string().trim().max(500)}).refine(v=>v.walk<v.minutes,"巡堂必须短于总时长").optional(),
});
function distinct(w:z.infer<typeof workflowFields>){
  const ids=[w.base,...(w.chain??[])];
  return new Set(ids).size===ids.length;
}
export const workflowSchema=workflowFields.refine(distinct,"流程步骤不能重复");
export const revisionSchema=workflowFields.extend({revision:z.int().positive(),at:z.iso.datetime()}).refine(distinct);
export const transferSchema=z.strictObject({format:z.literal("st-workflow-v1"),workflow:workflowSchema});
export const changeSchema=z.strictObject({
  id:z.uuid(),expectedRevision:z.int().nonnegative(),workflow:workflowSchema,
});
export type Workflow=z.infer<typeof workflowSchema>;
export type SkillRevision=z.infer<typeof revisionSchema>;
export type RegisteredSkill={id:string;history:SkillRevision[]};

export function fromPreset(base:SkillId):Workflow{
  const {name,input,steps,output,version}=presets[base];
  return {name,base,baseVersion:version,method:null,input,steps,output,enabled:true,
    lesson:base==="st-lesson-prep"?{minutes:120,walk:20,restrictions:"排除未学知识、缺图未核实题。已学范围以本班进度为准。"}:undefined};
}

export type LessonPrepSessionOption = {
  id: string;
  code: string;
  date: string;
  type: string;
  displayLabel: string | null;
};
