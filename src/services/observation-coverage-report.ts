import { type FixedReportFilters, type ObservationCoverageReport, type ObservationCoverageStudentRow } from "@/lib/contracts/fixed-reports";
import { prisma } from "@/lib/prisma";
import {
  normalizeFixedReportFilters,
  LIVE_SESSION_FILTER,
  normalizeIdList,
  fetchCollapsedScopedResponses,
  matchesDateRange,
  makeRate,
  computeCanonicalFingerprint,
  buildReportStamp,
} from "./fixed-report-scope";

export async function buildObservationCoverageReport(
  rawFilters?: FixedReportFilters,
): Promise<ObservationCoverageReport> {
  const filters = normalizeFixedReportFilters(rawFilters);

  const scopedSessions = filters.sessionIds.length > 0
    ? await prisma.classSession.findMany({
      where: { id: { in: filters.sessionIds }, ...LIVE_SESSION_FILTER },
      select: { id: true, classId: true, semesterId: true },
    })
    : [];

  const enrollmentClassIds = normalizeIdList([
    ...filters.classIds,
    ...scopedSessions.flatMap((s) => (s.classId ? [s.classId] : [])),
  ]);
  const enrollmentSemesterIds = normalizeIdList([
    ...(filters.semesterId ? [filters.semesterId] : []),
    ...scopedSessions.map((s) => s.semesterId),
  ]);

  const enrollments = await prisma.studentClassEnrollment.findMany({
    where: {
      rosterStatus: "ACTIVE",
      class: { deletedAt: null },
      semester: { deletedAt: null },
      ...(enrollmentSemesterIds.length > 0 ? { semesterId: { in: enrollmentSemesterIds } } : {}),
      ...(enrollmentClassIds.length > 0 ? { classId: { in: enrollmentClassIds } } : {}),
      ...(filters.studentIds.length > 0 ? { studentId: { in: filters.studentIds } } : {}),
    },
    include: {
      student: { select: { id: true, name: true, studentId: true } },
      class: { select: { id: true, code: true, name: true } },
    },
  });

  const rosterMap = new Map<string, {
    studentId: string;
    studentName: string;
    studentCode: string;
    classId: string | null;
    className: string | null;
  }>();

  for (const e of enrollments) {
    if (!rosterMap.has(e.studentId)) {
      rosterMap.set(e.studentId, {
        studentId: e.student.id,
        studentName: e.student.name,
        studentCode: e.student.studentId,
        classId: e.classId,
        className: e.class.name ?? e.class.code,
      });
    }
  }

  const scopedResponses = await fetchCollapsedScopedResponses(filters);
  for (const { row } of scopedResponses) {
    if (!rosterMap.has(row.studentId)) {
      rosterMap.set(row.studentId, {
        studentId: row.student.id,
        studentName: row.student.name,
        studentCode: row.student.studentId,
        classId: row.classId,
        className: row.class ? (row.class.name ?? row.class.code) : null,
      });
    }
  }

  if (filters.studentIds.length > 0) {
    const missingIds = filters.studentIds.filter((id) => !rosterMap.has(id));
    if (missingIds.length > 0) {
      const extraStudents = await prisma.student.findMany({
        where: { id: { in: missingIds } },
        select: { id: true, name: true, studentId: true },
      });
      for (const s of extraStudents) {
        rosterMap.set(s.id, {
          studentId: s.id,
          studentName: s.name,
          studentCode: s.studentId,
          classId: null,
          className: null,
        });
      }
    }
  }

  const rosterStudentIds = Array.from(rosterMap.keys());
  const sessionWhere = {
    ...LIVE_SESSION_FILTER,
    ...(filters.semesterId ? { semesterId: filters.semesterId } : {}),
    ...(filters.classIds.length > 0 ? { classId: { in: filters.classIds } } : {}),
    ...(filters.sessionIds.length > 0 ? { id: { in: filters.sessionIds } } : {}),
  };

  const [observations, encounters, cards] = rosterStudentIds.length > 0
    ? await Promise.all([
      prisma.teacherObservation.findMany({
        where: { studentId: { in: rosterStudentIds } },
        select: { id: true, studentId: true, lastDetectedAt: true },
      }),
      prisma.stepElementEncounter.findMany({
        where: {
          deletedAt: null,
          studentId: { in: rosterStudentIds },
          session: sessionWhere,
        },
        select: { id: true, studentId: true, occurredAt: true },
      }),
      prisma.stepCardAssignment.findMany({
        where: {
          studentId: { in: rosterStudentIds },
          session: sessionWhere,
        },
        select: { assignmentId: true, studentId: true, assignedAt: true },
      }),
    ])
    : [[], [], []];

  const obsStats = new Map<string, { obs: number; classroom: number; card: number; lastAt: string | null }>();
  const touch = (studentId: string, kind: "obs" | "classroom" | "card", ts: string) => {
    const entry = obsStats.get(studentId) ?? { obs: 0, classroom: 0, card: 0, lastAt: null };
    entry[kind] += 1;
    if (!entry.lastAt || ts > entry.lastAt) entry.lastAt = ts;
    obsStats.set(studentId, entry);
  };

  for (const o of observations) {
    const iso = o.lastDetectedAt.toISOString();
    if (matchesDateRange(iso, filters.dateFrom, filters.dateTo)) {
      touch(o.studentId, "obs", iso);
    }
  }
  for (const e of encounters) {
    if (e.studentId && matchesDateRange(e.occurredAt, filters.dateFrom, filters.dateTo)) {
      touch(e.studentId, "classroom", e.occurredAt);
    }
  }
  for (const c of cards) {
    if (c.studentId && matchesDateRange(c.assignedAt, filters.dateFrom, filters.dateTo)) {
      touch(c.studentId, "card", c.assignedAt);
    }
  }

  const students: ObservationCoverageStudentRow[] = Array.from(rosterMap.values())
    .map((meta) => {
      const st = obsStats.get(meta.studentId) ?? { obs: 0, classroom: 0, card: 0, lastAt: null };
      const totalTouchCount = st.obs + st.classroom + st.card;
      return {
        ...meta,
        observationCount: st.obs,
        classroomEventCount: st.classroom,
        cardEventCount: st.card,
        totalTouchCount,
        isObserved: totalTouchCount > 0,
        lastObservedAt: st.lastAt,
      };
    })
    .sort((a, b) => a.studentName.localeCompare(b.studentName) || a.studentId.localeCompare(b.studentId));

  const observedStudentCount = students.filter((s) => s.isObserved).length;
  const totalStudents = students.length;
  const unobservedStudents = students
    .filter((s) => !s.isObserved)
    .map((s) => ({
      studentId: s.studentId,
      studentName: s.studentName,
      studentCode: s.studentCode,
      classId: s.classId,
      className: s.className,
    }));
  const coverageRate = makeRate(observedStudentCount, totalStudents);
  const totalTouchRecords = students.reduce((acc, s) => acc + s.totalTouchCount, 0);

  const dataFingerprint = computeCanonicalFingerprint({
    reportKind: "observation_coverage",
    filters,
    students,
    observedStudentCount,
    totalStudents,
  });

  return {
    reportKind: "observation_coverage",
    filters,
    students,
    observedStudentCount,
    unobservedStudentCount: unobservedStudents.length,
    totalStudents,
    coverageRate,
    unobservedStudents,
    dataFingerprint,
    stamp: buildReportStamp({
      reportKind: "observation_coverage",
      filters,
      sampleSize: {
        students: totalStudents,
        questions: 0,
        records: totalTouchRecords,
      },
      missingSummary: {
        missingCount: unobservedStudents.length,
        ungradedCount: 0,
        unknownPromptCount: 0,
        notCollectedCount: 0,
      },
      dataFingerprint,
    }),
  };
}
