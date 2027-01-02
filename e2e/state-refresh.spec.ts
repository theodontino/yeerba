import { expect, test } from "@playwright/test";

test("空任务台接到第一笔，在编辑时只更新列表，刷新仍留在原任务",async({page})=>{
  await page.clock.install();
  let revision=0;
  const at=Date.UTC(2026,1,1);
  const row=(id:string,n:number)=>({id,revision:n,title:"交接 "+id+" r"+n,at,meta:"合成"});
  await page.route("**/api/tasks?*",route=>{
    const jobs=revision?[...(revision===2?[row("B",1)]:[]),row("A",revision)]:[];
    const id=new URL(route.request().url()).searchParams.get("jobId")??jobs[0]?.id;
    const selected=jobs.find(j=>j.id===id);
    const task=selected ? {...selected,latest:selected.revision,feedback:[],plans:[],sessions:[],
      snapshot:{goal:"任务 "+selected.title,results:[],questions:[],sessionIds:[],studentIds:[],planIds:[],next:[]}}:null;
    return route.fulfill({json:{jobs,task}});
  });
  await page.goto("/tasks?scope=synthetic");
  await expect(page.getByText("暂无交接记录")).toBeVisible();
  revision=1;
  await page.clock.fastForward(16000);
  const current=page.getByRole("heading",{name:"任务 交接 A r1"});
  await expect(current).toBeVisible();
  const note=page.getByLabel("补充指导");
  await note.fill("保留手改");
  revision=2;
  await page.clock.fastForward(16000);
  await expect(page.getByRole("link",{name:/交接 B r1/})).toBeVisible();
  await expect(page.getByText(/有新交接/)).toBeVisible();
  await expect(current).toBeVisible();
  await expect(note).toHaveValue("保留手改");
  await page.locator(".task-desk").getByRole("button",{name:"刷新",exact:true}).click();
  await expect(page.getByRole("heading",{name:"任务 交接 A r2"})).toBeVisible();
  await expect(note).toHaveValue("保留手改");
});

test("开始接收后，迟到的旧 STEP 状态不能改回操作结果",async({page})=>{
  await page.clock.install();
  let enabled=false;
  let hold=false;
  let release!:()=>void, started!:()=>void;
  const pending=new Promise<void>(resolve=>{release=resolve});
  const waiting=new Promise<void>(resolve=>{started=resolve});
  await page.route("**/api/step-bridge/status",async route=>{
    const post=route.request().method()==="POST";
    if(post)enabled=route.request().postDataJSON().enabled;
    const result={hostAvailable:true,receiveEnabled:enabled,host:{paired:true},media:{},inbox:{}};
    if(!post&&hold){hold=false;started();await pending}
    await route.fulfill({json:result}).catch(()=>undefined);
  });
  await page.goto("/system/integrations");
  const start=page.getByRole("button",{name:"开始接收"});
  await expect(start).toBeEnabled();
  hold=true;
  await page.clock.fastForward(2100);
  await waiting;
  await start.click();
  const stop=page.getByRole("button",{name:"停止接收"});
  await expect(stop).toBeEnabled();
  release();
  await page.clock.runFor(250);
  await expect(stop).toBeEnabled();
  expect(enabled).toBe(true);
});
