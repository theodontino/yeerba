import { redirect } from "next/navigation";

export default async function LegacyReportPage({searchParams}:{
  searchParams:Promise<Record<string,string|string[]|undefined>>;
}) {
  const params=new URLSearchParams();
  for (const [key,value] of Object.entries(await searchParams)) {
    for (const item of Array.isArray(value)?value:value===undefined?[]:[value]) params.append(key,item);
  }
  if (params.has("viewId")) {
    params.set("tab","saved_views");
    redirect("/questions?"+params);
  }
  redirect(params.size?"/daily-report?"+params:"/daily-report");
}
