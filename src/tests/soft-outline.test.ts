import {expect,it} from "vitest";
import {applyGroups,groupInput,groupIssue} from "@/lib/question-bank/question-groups";
import {prepareBlocks,namedAsks,selectPromptParts} from "@/lib/question-bank/prompt-outline";
import type {ParsedQuestionCandidate} from "@/lib/question-bank/paper-parser";
it("两组材料可归同一题，保留转引的前问，去除不再需要的材料",()=>{
  const groups=groupInput.parse([
    {id:"base",context:[{id:"p",text:"共同背景"}],members:[{no:"a"},{no:"b",dependsOn:["a"]}]},
    {id:"more",context:[{id:"p",text:"补充图表"}],members:[{no:"b"},{no:"c",dependsOn:["b"]}]},
  ]);
  expect(groupIssue(groups,["a","b","c"])).toBeUndefined();
  const qs=["a","b","c"].map(no=>({questionNo:no,rawLabel:no,stemText:no+"题干",options:[],diagramRefs:[]} as unknown as ParsedQuestionCandidate));
  applyGroups(qs,groups);
  expect(qs[2].sharedStemText).toBe("共同背景\n补充图表\n第 a 问\na题干\n第 b 问\nb题干");
  applyGroups(qs,[groups[0]],groups);
  expect(qs[2].sharedStemText).toBeNull();
  expect(qs[1].sharedStemText).not.toContain("补充图表");
});
it("未能定位分问时保留所有原文，未定义的片段类型也能使用",()=>{
  const {text,outline}=prepareBlocks(undefined,["甲条件",{kind:"原卷标记",text:"乙条件"},{part:"小问",text:"提问",uses:["未定"]}]);
  expect(namedAsks({stemText:text,outline})[0]).toMatchObject({incomplete:true,excerpt:"甲条件\n乙条件\n提问"});
});

it("手动选取两问只带一次所需图和原始条件，保留前问，不混入另一节",()=>{
  const {text,outline}=prepareBlocks(undefined,[
    {id:"first",text:"第一节原文"},
    {id:"other",part:"问题甲",text:"甲 一节的问题"},
    {id:"second",text:"第二节 ![](fig-scene)"},
    {id:"item",part:"乙①",text:"第一步",uses:["second"]},
    {id:"follow",part:"乙②",text:"第二步",uses:[],dependsOn:["item"]},
  ]);
  const source={stem:"全题背景\n"+text,common:"全题背景",outline};
  expect(selectPromptParts(source,["乙①","乙②"]).stem).toBe("全题背景\n第二节 ![](fig-scene)\n第一步\n第二步");
  expect(selectPromptParts(source,["乙②"]).stem).toBe("全题背景\n第二节 ![](fig-scene)\n第一步\n第二步");
});
