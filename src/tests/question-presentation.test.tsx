import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { bindVersionImages } from "@/lib/question-bank/paper-images";
import { promptLayout } from "@/lib/question-bank/prompt-layout";
import { promptConcerns } from "@/lib/question-bank/prompt-safety";
import { inlineContent } from "@/lib/question-bank/inline-content";
import { typeset } from "@/lib/question-bank/typeset";
import { draftPrompt, paperItem, pickItem, type DraftView } from "@/lib/contracts/editable-paper";
import { PromptContent, TextBlock } from "@/features/questions/QuestionContent";
import { PaperBlock } from "@/features/questions/PaperItemEditor";
import sharp from "sharp";
import { printLayout, printPicture } from "@/services/bank-pdf";

const options = ["A. 测试甲", "B. 测试乙", "C. 测试丙", "D. 测试丁"];
const version = {
  stemText:"测试题", sharedStemText:null, changeKind:"initial_capture", analysisStatus:"complete",
  originalImageAssetId:null, diagramAssetIdsJson:"[]", answerText:"测试答案", analysisText:null,
  optionsJson: JSON.stringify(options),
};
const item = { ...paperItem.parse({ kind: "original", stem: "测试", options }), itemId: "test-item" };

describe("题面在显示和打印之间保持一致", () => {
  it("未配分的题进入试卷草稿时显示暂定，题源已给 1 分则按原配分",()=>{
    const row={key:"one",questionId:"qid",versionId:"vid",stem:"合成题干",title:"实验",reason:"",
      options:[],answer:"",analysis:"",type:"实验",difficulty:"",topic:"",location:"",href:"",part:"",
      images:[],warning:"",author:"teacher" as const};
    expect(pickItem(row)).toMatchObject({points:1,provisionalPoints:true});
    expect(pickItem({...row,points:1}).provisionalPoints).toBeUndefined();
    const render=(approved:boolean)=>renderToStaticMarkup(createElement(PaperBlock,{
      item:{...item,provisionalPoints:true},position:1,student:true,sources:{},approved}));
    expect(render(false)).toContain("暂定 1 分");
    expect(render(true)).not.toContain("暂定");
  });

  it.each(["C、D 是两个编号", "A、B 比较", "0.10 mol", "1.50 L", "12.5%", "３．８克", "图一\nD. 另一段说明"])(
    "保留开头的条件和实际选项 %s", stem => {
      const prompt = promptLayout(stem,options,true);
      expect(prompt.stem).toEqual(stem);
      expect(prompt.options.map(o=>o.key)).toEqual([..."ABCD"]);
      const html=renderToStaticMarkup(createElement(PaperBlock, {item:{...item, stem},position:1,student:true,sources:{}}));
      expect(html).toContain(stem);
      for(const letter of "ABCD") expect(html).toContain('class="option-title">'+letter+".");
    });
  it("只折叠同序同文的一整组，保留多小问、不同电荷和只在正文的选项",()=>{
    const stem="题面\n"+options.map(o=>o.replace(". ","．")).join("\n");
    expect(promptLayout(stem,options).stem).toBe("题面");
    expect(promptLayout(stem,[]).stem).toBe(stem);
    expect(promptLayout("材料\t条件\n\tA．测试甲\tB．测试乙\n\tC．测试丙\tD．测试丁",options).stem).toBe("材料\t条件");
    expect(promptLayout(stem+"\n（2）继续作答",options).stem).toContain("测试甲");
    expect(promptLayout(stem,[...options.slice(0,3),"D. 测试丁⁺"]).stem).toBe(stem);
    expect(promptLayout("A、B、C",["A. 甲","C. 乙"]).options.map(i=>i.key)).toEqual(["A","C"]);
  });
  it("嵌图只在当前选项或单元格出现，解析图不进入学生侧",()=>{
    const opts=["A. 图前 ![示意](in-a) 图后","B. 无图"];
    const source={...version, stemText:"选择\n"+opts.join("\n"), optionsJson:JSON.stringify(opts),
      diagramAssetIdsJson:JSON.stringify(["test-key","test-a"]),analysisText:"![析](key)"};
    const bound=bindVersionImages(source,[{id:"test-a",ref:"in-a"},{id:"test-key",ref:"key"}]);
    expect(bound.images).toEqual(["test-a"]);
    expect(bound.answerImages).toEqual(["test-key"]);
    const html=renderToStaticMarkup(createElement(PromptContent,{...bound,allowed:bound.images,images:undefined}));
    expect(html.match(/<img /g)).toHaveLength(1);
    expect(html).toMatch(/图前[\s\S]*test-a\/content[\s\S]*图后[\s\S]*B\. 无图/);
    expect(html).not.toContain("test-key");
    const table="| 项目 | 图示 |\n| 乙 | ![示意](test-a) |\n| 甲 | ___ |";
    const view=renderToStaticMarkup(createElement(TextBlock,{text:table,allowed:bound.images}));
    expect(view).toMatch(/<td[^>]*><figure[\s\S]*test-a\/content[\s\S]*<\/figure><\/td>/);
    expect(typeset(table)[0].kind).toBe("table");
    expect(typeset("p | q\n说明")[0].kind).toBe("paragraph");
  });
  it("相同的整题截图与配图只呈现一次，保留上文并优先显示手改",()=>{
    const raw={...version, sharedStemText:"共同条件",originalImageAssetId:"test-scan",diagramAssetIdsJson:'["test-scan"]'};
    const bound=bindVersionImages(raw,[]);
    const original={...item,kind:"bank" as const,stem:"共同条件\n测试题\n![](test-scan)",
      sources:[{questionId:"test-q",versionId:"test-v"}]};
    const sources:DraftView["sources"]={"test-v":{...bound,locations:[],version:1,stem:original.stem}};
    expect(draftPrompt(original,sources)).toEqual({stem:"共同条件\n![](test-scan)",options:[]});
    expect(draftPrompt({...original,stem:"教师修订"},sources).stem).toBe("教师修订");
    expect(draftPrompt({...original,kind:"adapted"},sources).options).toHaveLength(4);
    expect(bindVersionImages({...raw,changeKind:"content_revision"},[]).scan).toBeUndefined();
  });
  it("打印不依赖额外的 Python 图片库，坏图及非位图不进入学生卷",async()=>{
    const png=await sharp({create:{width:46,height:24,channels:3,background:"#226644"}})
      .withMetadata({density:220}).png().toBuffer();
    const picture=await printPicture(png);
    expect(picture).toMatchObject({mime:"image/png",width:46,density:220});
    expect(Buffer.from(picture.data,"base64")).toEqual(png);
    await expect(printPicture(png.subarray(0,48))).rejects.toMatchObject({status:400});
    await expect(printPicture(Buffer.from('<svg width="12" height="12"></svg>'))).rejects.toMatchObject({status:400});
  });
  it("多来源图片按原版本相交，有冲突时不按顺序猜位置",()=>{
    const two=[{ref:"pic",id:"test-1"},{ref:"pic",id:"test-2"}];
    const source={...version,stemText:"图 ![图](pic)",diagramAssetIdsJson:'["test-1"]'};
    expect(bindVersionImages(source,two).stem).toContain("(test-1)");
    expect(bindVersionImages({...source,diagramAssetIdsJson:'["test-1","test-2"]'},two).stem).toContain("[缺图]");
    expect(bindVersionImages({...source,diagramAssetIdsJson:"[]"},two).stem).toContain("[缺图]");
  });
  it("学生预览隐藏混在正文或小标题的答案，教师仍可回到原文",()=>{
    for(const edits of [{stem:"请作答。\n参考答案：合成保密字段"},{title:"【解析】合成保密字段"},
      {section:"学号：12345678 合成保密字段"},{options:["A. 甲","B. 乙\n教师提示：合成保密字段"]}]){
      const paper={...item,...edits};
      const render=(student:boolean)=>renderToStaticMarkup(createElement(PaperBlock,
        {item:paper,position:1,student,sources:{}}));
      expect(render(true)).not.toContain("合成保密字段");
      expect(render(true)).toContain("返回教师版修订");
      if(!edits.section)expect(render(false)).toContain("合成保密字段");
    }
    expect(promptConcerns("姓名：________ 学号：________",[]).blockers).toEqual([]);
    expect(promptConcerns("（1）甲\nA. 一\nB. 二\n（2）乙\nA. 三\nB. 四",[]).warnings).not.toContain("option_layout");
    expect(promptConcerns("C. 1. 题干\nA. 一\nB. 二\nC. 三",[]).warnings).toContain("option_layout");
  });
  it("化学式、分数与表格共用排版，不运行题内命令或远端图片",()=>{
    const text="\\(\\mathrm{Ca}^{2+}\\) 与 SO_{4 }^{2-}，\\ce{2H2O ->[通电] 2H2 ^ + O2 ^}，$\\frac{3}{7}$";
    const view=renderToStaticMarkup(createElement(TextBlock,{text}));
    expect(view).toContain("<msup>");
    expect(view).toContain("<sub>4</sub><sup>2−</sup>");
    expect(view).toContain("通电");
    const symbols=renderToStaticMarkup(createElement(TextBlock,{text:"Cl^{－}，K_{sp}，n_{初始}，10^{－4}"}));
    expect(symbols).toContain("Cl<sup>−</sup>，K<sub>sp</sub>，n<sub>初始</sub>，10<sup>−4</sup>");
    expect(view).toContain("<mfrac>");
    expect(inlineContent("₆¹²C")[0].value).toContain("<msubsup>");
    expect(inlineContent("H₂¹⁸O").map(r=>r.kind)).toEqual(["text","sub","sup","text"]);
    const payload = printLayout({mode:"student",items:[{stem:text,options:[],answer:"教师答案",analysis:"教师解析"}]});
    expect(payload.items).toEqual([{stem:typeset(text),options:[]}]);
    const unsafe=String.raw`\(\href{https://example.invalid}{x}\) ![](https://example.invalid/pic) <script>bad</script>`;
    const html=renderToStaticMarkup(createElement(TextBlock,{text:unsafe}));
    expect(html).not.toMatch(/<(?:script|a |img |iframe)/);
    expect(inlineContent("\\(\\UnknownCommand{X}\\)")).toEqual([{kind:"text",value:"\\(\\UnknownCommand{X}\\)"}]);
  });
  it("确定会漏内容或混入解析的题停在学生卷前，排版疑点仅提示",()=>{
    for(const stem of ["C\n解析","判断题。\n合成化学参考答案\n1.甲","测试乙正确；故选B。"])
      expect(promptConcerns(stem,[]).blockers).toContain("unsafe_student_text");
    expect(promptConcerns("测试",["A. ","B．","C. 甲"]).empty).toEqual(["A","B"]);
    const a=promptConcerns("请说明解析思路",["A. 示例 B. 示例","C. 示例 D. 示例"]);
    expect(a.blockers).toEqual([]);
    expect(a.warnings).toContain("option_layout");
    expect(promptConcerns("请选择两项",["A. 甲","B. 乙","C. 丙"]).blockers).toEqual([]);
  });
});
