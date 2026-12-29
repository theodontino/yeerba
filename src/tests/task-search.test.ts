import { describe, expect, it } from "vitest";
import { candidateTasks } from "@/lib/question-bank/candidate-tasks";
import type { ParsedQuestionCandidate } from "@/lib/question-bank/paper-parser";
import { taskSearch } from "@/lib/question-bank/task-search";
import { intakeAliases } from "@/lib/question-bank/annotation-terms";

function find(stemText:string,query:string,extra:Partial<ParsedQuestionCandidate>={},aliases?:Map<string,string>) {
  const q={stemText,options:[],questionNo:"4",pageStart:1,pageEnd:1,...extra} as ParsedQuestionCandidate;
  return [...candidateTasks(q,{labels:[],hasImages:false},query,taskSearch(query,aliases))];
}

describe("独立设问筛选",()=>{
  const paper="（1）酸性溶液中，写出离子方程式。 （2）碱性溶液中，写出离子方程式。\n（3）写出电极反应式。";
  it("条件要在本问或共用材料中，同题的另一问不能凑数",()=>{
    expect(find(paper,"陌生氧还 离子方程式 酸性")).toMatchObject([{part:"（1）"}]);
    expect(find(paper,"酸性 碱性")).toHaveLength(0);
    expect(find(paper,"酸性 电极")).toHaveLength(0);
    expect(find(paper,"电极 氯气",{sharedStemText:"向溶液通入氯气"})).toMatchObject([{part:"（3）"}]);
    expect(find(paper,"离子方程式 测试条件",{answerText:"测试条件"})).toHaveLength(0);
  });
  it("偏好只改变排序，支持备选、排除和化学符号",()=>{
    const rows=find(paper,"离子方程式|电极反应式 ?碱性 -电极").sort((a,b)=>b.score-a.score);
    expect(rows.map(x=>x.part)).toEqual(["（2）","（1）"]);
    expect(rows[0].matchReasons.join()).toContain("碱性");
    expect(rows[1].review.join()).toContain("碱性");
    expect(find("写出 Fe³⁺ 与 I⁻ 的反应式。","Fe3+ I-")).toHaveLength(1);
  });
  it("别名沿用教师词表，标题或整题简述不冒充小问答案",()=>{
    const a=intakeAliases([{dimension:"knowledge_point",tag:"合成概念甲",aliases:["同义乙"]}]);
    expect(find("合成概念甲的含义是什么？","同义乙",{},a)).toHaveLength(1);
    const q={stemText:paper,options:[],questionNo:"1",answerText:"（1）答案甲"} as unknown as ParsedQuestionCandidate;
    expect([...candidateTasks(q,{labels:[],hasImages:false,brief:{text:"合成摘要",keywords:[]}},"合成摘要")]).toMatchObject([{answer:null,matchScope:"question"}]);
  });
  it("直接题面证据排在仅靠未审建议命中的结果前",()=>{
    const stemText="写出发生反应的离子方程式。";
    const q={stemText,options:[],questionNo:"1"} as unknown as ParsedQuestionCandidate;
    const weak=[...candidateTasks(q,{labels:[],hasImages:false,suggested:[{part:"",dimension:"exam_pattern",tag:"缺项配平",evidence:stemText}]},"缺项配平")];
    const direct=find("补全方程式并配平。□MnO₄⁻ + □Fe²⁺ + □ → □Mn²⁺ + □Fe³⁺ + □H₂O","缺项配平");
    expect(weak[0].score).toBeLessThan(direct[0].score);
    expect(weak[0].matchReasons.join()).toContain("待核");
  });

  it("区分自己写出、据条件判断和只在选项中出现，同样保留原文",()=>{
    const ask="请写出这三种物质的沸点由低到高的顺序。";
    const given="已知甲的沸点最高，写出乙的化学式。";
    const choices=["A. 甲的沸点较高","B. 乙的密度较高"];
    const stem="下列判断正确的是";
    const inline=stem+"\n"+choices.join(" ");
    const main=find(ask,"沸点")[0], body=find(given,"沸点")[0];
    const choice=find(inline,"沸点")[0], separate=find(stem,"沸点",{options:choices})[0];
    expect(main.score).toBeGreaterThan(body.score);
    expect(body.score).toBeGreaterThan(choice.score);
    expect(choice).toMatchObject({quote:inline,score:separate.score,matchReasons:["沸点 · 选项"]});
    const missing=find(stem+"\nA. 沸点： B. 密度：","沸点")[0];
    expect(missing.score).toBeLessThan(choice.score);
    expect(missing.review.join()).toContain("选项冒号");
    expect(find(ask,"沸点 排序")).toHaveLength(1);
    expect(find(given,"沸点 排序")).toHaveLength(0);
    expect(find(inline,"沸点 选项")).toHaveLength(1);
    expect(find(stem,"沸点 -选项",{options:choices})).toHaveLength(0);
    expect(find(ask,"沸点 ?选项")).toHaveLength(1);
  });
  it("用同一批词分辨正反求，数字条件不冒充空格",()=>{
    const f="已知某溶液的密度为1.2，体积为____。";
    const r="已知某溶液的体积为2，密度为____。";
    for(const [first,second,goal] of [[f,r,"体积"],[r,f,"密度"]]){
      const query="密度 体积 ?"+goal;
      expect(find(first,query)[0].score).toBeGreaterThan(find(second,query)[0].score);
      expect(find(first,query)[0].matchReasons).toContain(goal+" · 作答处");
    }
  });
});
