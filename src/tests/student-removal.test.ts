import {it,expect,vi} from "vitest";
import {prisma} from "@/lib/prisma";
import {removeMistakenStudent,studentRemovalImpact} from "@/services/student-removal";
const backup=vi.hoisted(()=>({createDatabaseBackup:vi.fn(async()=>({backupPath:"synthetic"})),verifyDatabaseBackup:vi.fn(async()=>({}))}));
vi.mock("@/services/database-backup-service",()=>backup);
it("checks other terms, changes and backup before permanent removal",async()=>{
  const code="REMOVE-MISTAKE";
  const terms=await Promise.all(["A","B"].map(k=>prisma.semester.create({data:{name:code+k,startDate:"2090-01-01",endDate:"2090-12-31",
    classes:{create:{code:code+k}}},include:{classes:true}})));
  const {id}=await prisma.student.create({data:{studentId:code,name:code,gender:"未知",enrollments:{
    create:terms.map(t=>({semesterId:t.id,classId:t.classes[0].id}))}}});
  try {
    const preview=()=>studentRemovalImpact(prisma,id);
    const initial=await preview();
    expect(initial.terms).toHaveLength(2);
    await expect(removeMistakenStudent(prisma,id,null)).rejects.toMatchObject({status:409});
    const session=await prisma.classSession.create({data:{semesterId:terms[0].id,classId:terms[0].classes[0].id,
      code:"2090051597",date:"2090-05-15",semesterNumber:1}});
    await prisma.attendance.create({data:{sessionId:session.id,studentId:id,present:true}});
    await expect(removeMistakenStudent(prisma,id,initial.fingerprint)).rejects.toMatchObject({status:409});
    await expect(removeMistakenStudent(prisma,id,(await preview()).fingerprint)).rejects.toThrow("已有教学记录");
    expect(backup.createDatabaseBackup).not.toHaveBeenCalled();
    await prisma.classSession.delete({where:{id:session.id}});
    backup.verifyDatabaseBackup.mockRejectedValueOnce(new Error("备份不完整"));
    await expect(removeMistakenStudent(prisma,id,(await preview()).fingerprint)).rejects.toThrow("备份不完整");
    await removeMistakenStudent(prisma,id,(await preview()).fingerprint);
    expect(await prisma.student.count({where:{id}})).toBe(0);
  }finally{
    const ids=terms.map(t=>t.id);
    await prisma.student.deleteMany({where:{id}});
    await prisma.classSession.deleteMany({where:{semesterId:{in:ids}}});
    await prisma.class.deleteMany({where:{semesterId:{in:ids}}});
    await prisma.semester.deleteMany({where:{id:{in:ids}}});
  }
});
