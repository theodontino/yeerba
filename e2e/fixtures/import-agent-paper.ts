import {readFileSync} from "node:fs";
import {assertSafeTestDatabaseUrl} from "../../scripts/test-environment";
import {acceptDelivery} from "../../src/services/intake-delivery";
import {workQuestionIntake} from "../../src/services/intake-work";
import {prisma} from "../../src/lib/prisma";

// Supply the known agent decisions through the actual desk. Never ask a model
// to process a fixture and never seed teacher approvals or write pagesJson.
async function main() {
  assertSafeTestDatabaseUrl();
  const {title,pdf,rows}=JSON.parse(readFileSync(0,"utf8")) as {
    title:string;pdf:string;
    rows:Array<{stem:string;shared?:string;brief?:string;top:number;bottom:number;printed?:string;printedAnalysis?:string}>;
  };
  const form=new FormData();
  form.set("file",new File([Uint8Array.from(Buffer.from(pdf,"base64"))],title,{type:"application/pdf"}));
  form.set("mode","self");
  const context={client:"e2e-material-review"};
  const delivery=await acceptDelivery(form,context);
  if(delivery.state!=="available"||!("revision" in delivery))throw Error("fresh agent delivery required");
  const materialId=delivery.materialId;
  let revision=delivery.revision;
  const call=async (tool:"paper"|"review"|"draft"|"deliver",params:Record<string,unknown>)=>{
    const r=await workQuestionIntake({operation:"work_question_intake",materialId,action:"desk",tool,params,revision},context);
    if(!("revision" in r)||("isError" in r&&r.isError))throw Error("fixture desk rejected "+tool);
    revision=r.revision;
  };
  await call("paper",{page:1});
  if(rows.some(q=>q.printed))await call("paper",{page:2});
  await call("review",{expected:rows.map((_,i)=>i+1)});
  for (const [i,{stem,shared,brief,top,bottom}] of rows.entries())
    await call("draft",{no:i+1,regions:[{page:1,top,bottom}],shared,stem,brief:brief??stem});
  await call("deliver",{items:rows.map(({printed,printedAnalysis},i)=>({
    no:i+1,...(printed?{printed,printedAnalysis,answerPage:2}:{})
  }))});
  process.stdout.write(materialId);
}

main().catch(e=>{console.error(e);process.exitCode=1}).finally(()=>prisma.$disconnect());
