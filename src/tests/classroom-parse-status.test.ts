import {expect,it} from "vitest";
import {NextRequest} from "next/server";
import {prisma} from "@/lib/prisma";
import {POST} from "@/app/api/input/parse/route";
import {builtinEnabled,setBuiltinEnabled} from "@/lib/analysis-mode";

it("returns the disabled setting before streaming or parsing a classroom text",async()=>{
  const before=builtinEnabled();
  const session=await prisma.classSession.findFirstOrThrow({where:{classId:{not:null},type:"REGULAR"}});
  try {
    setBuiltinEnabled(false);
    for(const stream of [true,false]){
      const r=await POST(new NextRequest("http://localhost/api/input/parse?stream="+stream,{method:"POST",
        body:JSON.stringify({rawText:"合成课堂记录，仅测试停用提示。",sessionCode:session.code})}));
      expect(await r.json()).toMatchObject({code:"feature_unavailable",retryable:false});
      expect(r.status).toBe(409);
    }
  } finally { setBuiltinEnabled(before); }
});
