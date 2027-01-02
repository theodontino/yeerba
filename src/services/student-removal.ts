import { createHash } from "node:crypto";
import type { Prisma, PrismaClient } from "@/generated/prisma/client";
import { ServiceError } from "./service-error";
import { createDatabaseBackup, verifyDatabaseBackup } from "./database-backup-service";

// A roster change belongs to one term. Permanent removal is only for a mistakenly
// created empty profile. Count across terms, including recycled enrollments.
export async function studentRemovalImpact(db: Prisma.TransactionClient, id: string) {
  const student = await db.student.findUnique({
    where: { id },
    select: {
      _count: true, updatedAt: true, name:true, studentId:true,
      communicationPreference: {select:{id:true}},
      studentLabels:{select:{labelId:true},orderBy:{labelId:"asc"}},
      enrollments: { orderBy:{id:"asc"}, select: { id:true, semesterId:true, classId:true, rosterStatus:true,
        semester:{select:{name:true,deletedAt:true}}, class:{select:{code:true,deletedAt:true}} } },
    },
  });
  if (!student) throw new ServiceError("学生不存在",404);
  const history = await db.sessionMetricHistory.count({where:{studentId:id}});
  const {enrollments, studentLabels, ...linked} = student._count;
  const records = Object.values(linked).reduce((n,count)=>n+count,0) + history + Number(!!student.communicationPreference);
  return {
    fingerprint: createHash("sha256").update(JSON.stringify([id,student,history])).digest("hex"),
    name:student.name, number:student.studentId, records, labels:studentLabels, enrollments,
    terms:student.enrollments.map(e=>e.semester.name+" · "+e.class.code+(e.class.deletedAt||e.semester.deletedAt?"（回收站）":"")),
    scores:linked.sessionMetrics, responses:linked.questionResponses, photos:linked.photos,
    eligible:records===0,
  };
}

export async function removeMistakenStudent(db:PrismaClient,id:string,expected:string|null) {
  async function check(tx:Prisma.TransactionClient) {
    const impact=await studentRemovalImpact(tx,id);
    if (!expected || expected!==impact.fingerprint) throw new ServiceError("请重新核对全部学期的删除影响",409);
    if (!impact.eligible) throw new ServiceError("学生已有教学记录，请在本学期设为非活跃以保留历史",409);
  }
  await check(db);
  const backup=await createDatabaseBackup({prefix:"pre-student-removal"});
  await verifyDatabaseBackup(backup.backupPath);
  return db.$transaction(async tx=>{
    await check(tx);
    return tx.student.delete({where:{id},select:{name:true,studentId:true}});
  });
}
