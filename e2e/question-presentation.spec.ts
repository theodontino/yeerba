import { test, expect } from "@playwright/test";
import { spawn, execFileSync } from "node:child_process";
import { createInterface } from "node:readline";
import { once } from "node:events";
import { realpath, writeFile } from "node:fs/promises";
import path from "node:path";
import sharp from "sharp";
import { assertSafeTestDatabaseUrl } from "../scripts/test-environment";
import { buildMinimalZip } from "../src/tests/synthetic-word";
import { TEST_TEACHER_CONFIRMATION } from "../scripts/test-fixture-data";

// A second stdio process is a new assistant. It cannot reuse the upload grant.
function assistant(baseURL: string) {
  const child = spawn(process.execPath, ["bin/st-agent.mjs", "mcp"], {
    env: { ...process.env, STUDENT_TRACK_AGENT_URL: baseURL + "/api/agent/v1",
      STUDENT_TRACK_AGENT_DATA_DISCLOSURE_ACKNOWLEDGED:"1",STUDENT_TRACK_MCP_PROFILE:"synthetic",
      STUDENT_TRACK_SKILLS_ONLY:"0",STUDENT_TRACK_TEACHER_CONFIRMATION_VERIFIER:"",
      TMPDIR:process.env.STUDENT_TRACK_RUNTIME_ROOT },
  });
  const lines = createInterface({input:child.stdout});
  let index=0;
  return {
    async intake(args:object) {
      const result = once(lines,"line");
      child.stdin.write(JSON.stringify({jsonrpc:"2.0",id:++index,method:"tools/call",
        params:{name:"student_track_intake",arguments:args}})+"\n");
      const {result:reply,error} = JSON.parse((await result)[0]);
      expect(error).toBeUndefined();
      const receipt = JSON.parse(reply.content[0].text);
      const texts = reply.content.slice(1).filter((c:{type:string})=>c.type==="text").map((c:{text:string})=>c.text);
      expect(reply.isError, JSON.stringify([receipt,texts]).slice(0,600)).toBe(false);
      return {data:receipt.resource??receipt,texts,images:reply.content.filter((c:{type:string})=>c.type==="image")};
    },
    close(){child.stdin.end();lines.close();child.kill();},
  };
}

test("同一份 Word 从助教原段落和嵌图回到教师修订，保留上标、下标、表格和旧题号",async({baseURL,page,request},info)=>{
  test.setTimeout(90_000);
  assertSafeTestDatabaseUrl();
  if(!baseURL || new URL(baseURL).hostname!=="127.0.0.1" || new URL(baseURL).port==="3000")
    throw Error("仅在独立端口演练");
  const file="test-word-"+info.project.name+".docx";
  const source=assistant(baseURL);
  const mark="合成段落"+info.project.name;
  const cell=(s:string)=>"<w:tc><w:p><w:r><w:t>"+s+"</w:t></w:r></w:p></w:tc>";
  const entry=(name:string,content:string)=>({name,data:Buffer.from(content)});
  const doc=buildMinimalZip([
    entry("[Content_Types].xml",'<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">'+
      '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>'+
      '<Default Extension="png" ContentType="image/png"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>'),
    entry("_rels/.rels",'<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'+
      '<Relationship Id="rDoc" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>'),
    entry("word/document.xml",'<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" '+
      'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:v="urn:schemas-microsoft-com:vml"><w:body>'+
      '<w:p><w:r><w:t>甲-3 '+mark+'，0.20 mol SO</w:t></w:r>'+
      '<w:r><w:rPr><w:vertAlign w:val="subscript"/></w:rPr><w:t>4</w:t></w:r>'+
      '<w:r><w:rPr><w:vertAlign w:val="superscript"/></w:rPr><w:t>2-</w:t></w:r></w:p>'+
      '<w:p><w:r><w:pict><v:shape style="width:35pt;height:28pt"><v:imagedata r:id="rId1"/></v:shape></w:pict></w:r></w:p>'+
      '<w:tbl><w:tr>'+cell("溶液")+cell("用量")+'</w:tr><w:tr>'+cell("乙")+cell("0.5 mL")+'</w:tr></w:tbl>'+
      '<w:p><w:r><w:t>参考答案：合成专用答案</w:t></w:r></w:p></w:body></w:document>'),
    entry("word/_rels/document.xml.rels",'<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'+
      '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="media/test.png"/></Relationships>'),
    {name:"word/media/test.png",data:await sharp({create:{width:42,height:37,channels:3,background:"#4392a0"}}).png().toBuffer()},
  ]);
  try{
    const folder=await realpath((await source.intake({action:"inbox"})).data.directory);
    await writeFile(path.join(folder,file),doc);
    const uploaded=(await source.intake({action:"import",mode:"self",paths:[file]})).data.receipts[0];
    expect(uploaded.state).toBe("available");
    let revision=uploaded.revision;
    async function desk(tool:string,params:object){
      const result=await source.intake({action:"desk",materialId:uploaded.materialId,tool,params,revision});
      revision=result.data.revision;
      return result;
    }
    const text=await desk("paper",{view:"word",fromLine:1,toLine:3});
    expect(text.texts.join("")).toContain("SO₄²⁻");
    expect(JSON.stringify(text)).not.toContain("合成专用答案");
    expect((await desk("paper",{view:"word",image:"docx-img-1",fromLine:2,toLine:2})).images).toHaveLength(1);
    const url="/api/questions/materials/"+uploaded.materialId;
    const raw=await (await request.get(url)).json();
    const paged=!!raw.pageRasterAssetIds.length;
    if(paged)await desk("paper",{page:1,view:"image"});
    await desk("review",{expected:["甲-3"]});
    await desk("draft",{no:"甲-3",fromLine:1,toLine:3,...(paged?{regions:[{page:1,top:20,bottom:350}]}:{}),
      stem:mark+"，选择图表。",options:["A. ![图](docx-img-1)","B. 其余"],brief:"合成文档题面"});
    await desk("deliver",{items:[{no:"甲-3"}]});
    await page.goto("/questions/library?view=maintenance&tab=materials&material="+uploaded.materialId);
    await page.getByRole("button",{name:"对照 Word 原段落"}).click();
    const viewer=page.getByLabel("原页对照");
    await expect(viewer.getByRole("img",{name:"题目配图"})).toHaveJSProperty("naturalWidth",42);
    await expect(viewer.locator("sup")).toContainText("2−");
    await expect(viewer.locator("sub")).toContainText("4");
    await expect(viewer.getByRole("cell",{name:"0.5 mL"})).toBeVisible();
    await viewer.getByText("提取可复制的原文和图号").click();
    await viewer.getByLabel("到第").fill("3");
    const extracted=viewer.getByLabel("选中段落的原文");
    await expect(extracted).toHaveValue(/0\.20 mol SO₄²⁻[\s\S]+docx-img-1[\s\S]+0\.5 mL/);
    await expect(extracted).not.toHaveValue(/合成专用答案/);
    await expect(page.locator('textarea[name="stem"]')).toHaveValue(mark+"，选择图表。");
    await expect(page.locator('textarea[name="options"]')).toHaveValue(/docx-img-1/);
  } finally {source.close()}
});

test("合成题从助教交卷、另一个助教核图到教师题篮与双版 PDF",async({baseURL,page,request},info)=>{
  test.setTimeout(120_000);
  assertSafeTestDatabaseUrl();
  if (!baseURL || new URL(baseURL).hostname !== "127.0.0.1" || new URL(baseURL).port==="3000")
    throw Error("仅在独立端口演练");
  const id="test-render-"+info.project.name;
  const query="合成示意"+info.project.name;
  const source=assistant(baseURL);
  const receipt=await (async()=>{
    try {
      const folder=await realpath((await source.intake({action:"inbox"})).data.directory);
      const file=id+".png";
      const color=info.project.name==="webkit"?"#904b38":"#853f3c";
      const svg='<svg width="800" height="1000" xmlns="http://www.w3.org/2000/svg">'+
        '<rect width="800" height="1000" fill="white"/><circle cx="495" cy="470" r="38" fill="'+color+'"/><path d="M100 370 H285 L220 345 M285 370 L220 395" stroke="#245a70" stroke-width="5" fill="none"/></svg>';
      await writeFile(path.join(folder,file),await sharp(Buffer.from(svg)).png().toBuffer());
      const uploaded=(await source.intake({action:"import",mode:"self",paths:[file]})).data.receipts[0];
      expect(uploaded.state).toBe("available");
      let revision=uploaded.revision;
      async function desk(tool:string,params:object) {
        const result=await source.intake({action:"desk",materialId:uploaded.materialId,tool,params,revision});
        revision=result.data.revision;
        return result;
      }
      expect((await desk("paper",{page:1,view:"image"})).images).toHaveLength(1);
      await desk("review",{expected:["演练-一"]});
      await desk("draft",{no:"演练-一",stem:"C、D 是实验组代号。"+query+" 中，选择正确项目。",
        options:["A. 合成甲","B. 示意 ![图](fig-B) 图后文字","C. 合成丙","D. 合成丁"],
        regions:[{page:1,top:100,bottom:650}],figures:[{ref:"fig-B",page:1,top:320,bottom:425,left:100,right:380}],
        brief:"合成图示选择"});
      expect((await desk("preview",{no:"演练-一"})).images).toHaveLength(2);
      return {id:uploaded.materialId,revision};
    } finally {source.close()}
  })();
  const materialURL="/api/questions/materials/"+receipt.id;
  const teacherHeaders={"x-st-teacher-confirmation":TEST_TEACHER_CONFIRMATION};
  const granted=await request.post(materialURL,{headers:teacherHeaders,
    data:{action:"share",revision:receipt.revision,shared:true,shareCrops:true}});
  expect(granted.ok(),await granted.text()).toBeTruthy();
  const next=assistant(baseURL);
  const found=await (async()=>{
    try {
      const match=(await next.intake({action:"find",query})).data.items[0];
      const checked=await next.intake({action:"inspect",target:match.target,tool:"preview"});
      expect(checked.data.previewIndex).toEqual([{index:1,locations:["选项 B"]}]);
      expect(checked.images).toHaveLength(1);
      expect(await sharp(Buffer.from(checked.images[0].data,"base64")).metadata()).toMatchObject({width:224,height:105});
      return checked.data;
    }finally{next.close()}
  })();
  // The local teacher repairs the same version through the original-page UI.
  // Saving a correction revokes the existing crop grant.
  await page.goto(found.teacherPath);
  await expect(page.locator('textarea[name="stem"]')).toHaveValue(new RegExp(query));
  await page.getByText("校正题面范围",{exact:false}).first().click();
  await page.getByLabel("校正方式").selectOption("figure");
  await page.getByLabel("配图位置").selectOption("0");
  const surface=page.getByAltText("圈选题面原图");
  await expect(surface).toBeVisible();
  await expect.poll(()=>surface.evaluate(el=>(el as HTMLImageElement).naturalWidth)).toBeGreaterThan(0);
  await surface.scrollIntoViewIfNeeded();
  const rect=await surface.boundingBox();
  if(!rect)throw Error("未显示合成原图");
  await page.mouse.move(rect.x+rect.width*.54,rect.y+rect.height*.40);
  await page.mouse.down();
  await page.mouse.move(rect.x+rect.width*.71,rect.y+rect.height*.54,{steps:8});
  await page.mouse.up();
  await page.getByRole("button",{name:"插到题面"}).click();
  await expect(page.locator('textarea[name="options"]')).toHaveValue(/图.*fig-1/);
  await page.locator('textarea[name="answer"]').fill("教师专用答案甲");
  await page.locator('textarea[name="analysis"]').fill("合成专用解析");
  await page.getByRole("button",{name:"保存本题修改"}).click();
  await expect(page.getByText(/题修改已保存/).first()).toBeVisible();
  await page.reload();
  await expect(page.locator('textarea[name="options"]')).toHaveValue(/合成甲.*crop-/);
  await expect(page.locator('textarea[name="answer"]')).toHaveValue("教师专用答案甲");
  const updated = await (await request.get(materialURL)).json();
  expect(updated.review.shared).toBe(false);
  expect(updated.review.shareCrops).toBeUndefined();
  await page.getByText("备课选题与助教共享",{exact:false}).first().click();
  await page.getByText(/仅本机 · 共享给助教|助教可查题 · 管理共享/).click();
  await page.locator('input[name="shareCrops"]').check();
  await page.getByLabel("共享确认凭据").fill(TEST_TEACHER_CONFIRMATION);
  await page.getByRole("button",{name:"确认共享选题"}).click();
  await expect(page.getByText("已共享选题和题面裁图。")).toBeVisible();
  const resumed=assistant(baseURL);
  const verified=await (async()=>{
    try{
      const hit=(await resumed.intake({action:"find",query})).data.items[0];
      const checked=await resumed.intake({action:"inspect",target:hit.target,tool:"preview"});
      expect(checked.data.questionId).toBe(found.questionId);
      expect(checked.data.versionId).not.toBe(found.versionId);
      expect(checked.images).toHaveLength(2);
      expect(checked.data.previewIndex.map((f:{locations:string[]})=>f.locations)).toEqual([["选项 A"],["选项 B"]]);
      return checked.data;
    }finally{resumed.close()}
  })();
  const api="/api/questions/paper-assets";
  const old=await(await request.get(api+"?tray=1")).json();
  if(old.items.length)expect((await request.post(api,{data:{action:"tray",
    payload:{action:"reset",requestKey:id+"-clear",expectedRevision:old.revision}}})).ok()).toBeTruthy();
  await page.goto("/questions/library?filters="+encodeURIComponent(JSON.stringify({subject:"chemistry",searchText:query})));
  const card=page.locator('[data-question-id="'+found.questionId+'"]');
  await expect(card).toHaveAttribute("data-version-id",verified.versionId);
  await expect(card.locator('[data-ir="options"] li img')).toHaveCount(2);
  await expect(card.getByRole("listitem").filter({hasText:"图后文字"}).locator("img")).toBeVisible();
  await expect(card.locator('[data-ir="options"] li')).toHaveCount(4);
  await card.getByRole("button",{name:"加入题篮",exact:true}).click();
  await expect(card.getByRole("button",{name:"已加入题篮"})).toBeVisible();
  await page.goto("/questions/library?tray=1");
  const tray=page.getByRole("dialog",{name:"常驻试题篮"});
  await expect(tray.getByRole("listitem").filter({hasText:"图后文字"}).locator("img")).toBeVisible();
  await tray.getByLabel("题集名称").fill("合成图文对照");
  await tray.getByRole("button",{name:/生成题集 · 1 题/}).click();
  const editor=page.getByRole("dialog",{name:"编辑试卷"});
  await expect(editor.locator(".option-item")).toHaveCount(4);
  await expect(editor.locator(".option-item").nth(1).locator("img")).toBeVisible();
  await editor.getByRole("button",{name:"学生版预览"}).click();
  await expect(editor.locator(".option-item").nth(2)).toContainText("合成丙");
  await expect(editor.locator(".question-container")).not.toContainText("教师专用答案甲");
  await editor.getByRole("button",{name:"返回教师版"}).click();
  await editor.getByRole("button",{name:"核对出卷"}).click();
  const proof=page.waitForEvent("download");
  await editor.getByRole("button",{name:"学生版校样 PDF",exact:true}).click();
  const proofPath=await (await proof).path();
  if(process.platform==="darwin"){
    const student=execFileSync("pdftotext",[proofPath,"-"],{encoding:"utf8"}).replace(/\s/g,"");
    expect(student).toContain("草稿校样");
    expect(student).not.toContain("教师专用答案甲");
  }
  await expect(editor.getByRole("button",{name:"确认出卷并生成 PDF"})).toBeDisabled();
  await editor.getByLabel("已核对本卷图文、分值和收录范围").check();
  await editor.getByLabel("教师确认凭据").fill(TEST_TEACHER_CONFIRMATION);
  await editor.getByRole("button",{name:"确认出卷并生成 PDF"}).click();
  for(const edition of ["学生版","教师版"]){
    const link=editor.getByRole("link",{name:edition+" PDF"});
    await expect(link).toBeVisible({timeout:35_000});
    const downloaded=page.waitForEvent("download");
    await link.click();
    const file=await (await downloaded).path();
    if(process.platform==="darwin"){
      const text=execFileSync("pdftotext",[file,"-"],{encoding:"utf8"}).replace(/\s/g,"");
      for(const v of ["合成甲","示意","图后文字","合成丙","合成丁"]) expect(text).toContain(v);
      expect(text.match(/合成丙/g)).toHaveLength(1);
      expect(text.includes("参考答案")).toBe(edition==="教师版");
      expect(text.includes("教师专用答案甲")).toBe(edition==="教师版");
      expect(text.includes("合成专用解析")).toBe(edition==="教师版");
    }
  }
});

test("教师网页交回单卷，助教保留整题图后核对学生校样，教师可收回",async({baseURL,page},info)=>{
  assertSafeTestDatabaseUrl();
  if(!baseURL||new URL(baseURL).port==="3000")throw Error("仅用临时服务");
  await page.goto("/questions/library?view=maintenance&tab=materials");
  const color=info.project.name==="webkit"?"#204259":"#9a631e";
  const input=await sharp(Buffer.from('<svg width="820" height="1020" xmlns="http://www.w3.org/2000/svg"><rect width="820" height="1020" fill="white"/><rect x="150" y="140" width="520" height="300" fill="'+color+'"/></svg>')).png().toBuffer();
  await page.locator('input[type="file"][accept*=".pdf"]').first().setInputFiles({
    name:"合成自由图题"+info.project.name+".png",mimeType:"image/png",buffer:input,
  });
  await page.getByText("委托外部助教录卷",{exact:true}).click();
  await page.getByLabel("录卷教师口令").fill(TEST_TEACHER_CONFIRMATION);
  await page.getByRole("button",{name:"生成单卷委托"}).click();
  const task=await page.getByLabel("本卷委托内容").inputValue();
  const args=JSON.parse(task.match(/\{[^{}]+\}/)![0]);
  const agent=assistant(baseURL);
  try {
    const {data}=await agent.intake(args);
    const {materialId,materialRevision}=data;
    const desk={action:"desk",materialId};
    await agent.intake({...desk,tool:"paper",params:{page:1,view:"image"}});
    const saved=await agent.intake({...desk,revision:materialRevision,tool:"draft",
      params:{no:"图例",brief:"合成图形辨识",regions:[{page:1,left:100,right:905,top:100,bottom:470}]}});
    expect(saved.data.received).toBe(1);
    const compared=await agent.intake({...desk,tool:"proof",params:{no:"图例"}});
    expect(compared.images).toHaveLength(1);
    expect(JSON.parse(compared.texts[0])).toMatchObject({figures:1,source:"student_print"});
    await page.reload();
    await page.getByRole("button",{name:"收回任务"}).click();
    await expect(page.getByText("本次交接已收回",{exact:false})).toBeVisible();
    await expect(page.getByText("委托外部助教录卷",{exact:true})).toBeVisible();
  } finally {agent.close();}
});
