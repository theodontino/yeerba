import {expect, type APIRequestContext, type Page} from "@playwright/test";

// Use the isolated external-agent entry point, just like the teacher's assistant.
export async function handoffFeedback(request:APIRequestContext,planId:string){
  const call=async(data:Record<string,unknown>)=>{
    const response=await request.post("/api/agent/v1",{headers:{
      Authorization:"Bearer test-agent-token-0123456789abcdef0123456789",
      "X-ST-Agent-Data-Disclosure":"acknowledged",
    },data:{...data,planId}});
    expect(response.ok()).toBe(true);
    return (await response.json()).resource;
  };
  const {items}=await call({operation:"get_feedback_items"});
  expect(items.length).toBeGreaterThan(0);
  const drafts=items.map((item:{itemId:string;itemRevision:number})=>({
    itemId:item.itemId,expectedItemRevision:item.itemRevision,finalText:"家长您好，本次课已完成课堂练习，请继续按课堂步骤复盘。",
  }));
  const receipt=await call({operation:"submit_feedback_drafts",drafts,requestKey:"handoff-"+planId});
  expect(receipt.counts.saved).toBe(items.length);
}

export async function openReturnedFeedback(page:Page){
  await expect(page.getByRole("button",{name:"复制反馈任务"})).toBeVisible();
  const url=new URL(page.url());
  const id=url.searchParams.get("planId");
  if(!id) throw Error("Missing plan");
  await handoffFeedback(page.request,id);
  url.searchParams.set("view","studio");
  await page.goto(url.toString());
}
