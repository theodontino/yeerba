import {test,expect} from "@playwright/test";
import {createClient} from "@libsql/client";
import {assertSafeTestDatabaseUrl} from "../scripts/test-environment";
test("两类来源入常驻篮，刷新、交接、生成并自动清空，旧题集可取回",async({page,request},info)=>{
 test.setTimeout(120000);
 assertSafeTestDatabaseUrl();
 const db=createClient({url:process.env.DATABASE_URL!});
 const id="test-mixed-"+info.project.name,sharedStemText="合成共同材料";
 const q={questionNo:"1",rawLabel:"1",qSeq:1,sectionIdx:0,hasLeakMarkers:false,pageStart:1,pageEnd:1,stemText:id+"（1）比较反应条件。\n（2）请解释理由。",options:[],sharedStemText,answerText:null,analysisText:null,regions:[],diagramRefs:[],visualCount:0};
 await db.batch([
 {sql:"INSERT INTO QuestionAsset(id,assetKind,mimeType,sizeBytes,sha256,relativeLocator) VALUES (?,'source_material','application/pdf',1,?,'question-assets/test.pdf')",args:[id,id]},
 {sql:"INSERT INTO SourceMaterial(id,sha256,title,sourceKind,fileAssetId,mimeType,pagesJson,usageScope) VALUES (?,?,?,'pdf',?,'application/pdf',?,'private_teaching')",args:[id,id,id,id,JSON.stringify({questions:[q],pages:[],review:{shared:true},intake:{briefs:{"1":{text:"合成专用检索词"+id,keywords:[]}}}})]}
 ],"write");
 db.close();
 await page.goto("/questions/library?tray=1");
 const tray=page.getByRole("dialog",{name:"常驻试题篮"});
 await expect(tray).toBeVisible();
 if(await tray.getByRole("button",{name:"全部清空"}).isEnabled()){
   page.once("dialog",d=>d.accept());await tray.getByRole("button",{name:"全部清空"}).click();
   await expect(tray.getByRole("button",{name:"全部清空"})).toBeDisabled();
 }
 await tray.getByLabel("检索全部题源").fill("合成专用检索词"+id+" 解释 ?理由 -电极");
 await tray.getByRole("button",{name:"全库查题"}).click();
 await expect(tray.getByText(/解释 · 设问/).first()).toBeVisible();
 await expect(tray.getByRole("link",{name:"核对原题"}).first()).toHaveAttribute("href",/checkNo=1/);
 await tray.getByRole("button",{name:"回到篮中"}).click();
 await tray.getByLabel("检索全部题源").fill("合成专用检索词"+id);
 await tray.getByRole("button",{name:"全库查题"}).click();
 await tray.getByRole("button",{name:"整题入篮",exact:true}).first().click();
 await expect(tray.getByRole("button",{name:"已在篮中"}).first()).toBeVisible();
 await tray.getByRole("button",{name:"回到篮中"}).click();
 await expect(tray).toContainText(sharedStemText);
 const ack=page.waitForResponse(r=>r.url().endsWith("/paper-assets")&&r.request().method()==="POST");
 await tray.getByLabel("允许助教接续").check();
 expect((await ack).ok()).toBeTruthy();
 await expect(tray.getByLabel("允许助教接续")).toBeChecked();
 await page.reload();
 await expect(tray).toContainText(sharedStemText);
 const response=await request.get("/api/questions/paper-assets?tray=1");
 const r=await response.json();
 expect(r.items).toHaveLength(1);
 await tray.getByLabel("题集名称").fill("合成试题篮交接"+id);
 await tray.getByRole("button",{name:/生成题集 · 1 题/}).click();
 const editor=page.getByRole("dialog",{name:"编辑试卷"});
 await expect(editor).toBeVisible();
 await expect(editor).toContainText(sharedStemText);
 const after=await(await request.get("/api/questions/paper-assets?tray=1")).json();
 expect(after.items).toHaveLength(0);
 expect(after.generated).toBeTruthy();
 await page.goto("/questions/library?draft="+after.generated);
 await expect(editor).toContainText(sharedStemText);
});
