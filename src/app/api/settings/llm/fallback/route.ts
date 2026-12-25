import {NextRequest,NextResponse} from "next/server";
import {builtinEnabled,setBuiltinEnabled} from "@/lib/analysis-mode";
export const dynamic="force-dynamic";
export const runtime="nodejs";
export function GET(){
  return NextResponse.json({enabled:builtinEnabled()},{headers:{"Cache-Control":"no-store"}});
}
export async function POST(req:NextRequest){
  const origin=req.headers.get("origin");
  if(req.headers.has("authorization")||req.headers.has("x-st-caller-kind")||
    !req.headers.get("content-type")?.includes("application/json")||!origin||
    new URL(origin).host!==req.headers.get("host")||req.headers.get("sec-fetch-site")==="cross-site")
    return NextResponse.json({error:"请在本机系统中心操作"},{status:403});
  const data=await req.json().catch(()=>null);
  if(typeof data?.enabled!=="boolean"||(data.enabled&&data.acknowledged!==true))
    return NextResponse.json({error:"启用前请核对数据处理范围"},{status:400});
  setBuiltinEnabled(data.enabled);
  return GET();
}
