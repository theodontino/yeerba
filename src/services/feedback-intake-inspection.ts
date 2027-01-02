import { type PrismaClient } from "@/generated/prisma/client";
import { type ParsedStudent } from "@/lib/parser";
import { type DraftStructuredResult } from "@/lib/types";
import { calculateAssessmentScoreA } from "@/config/rules";
import { completeClassAttendance } from "@/lib/nlAttendance";
import { parseAssistantRosterFiles } from "@/services/assistant-roster-import-service";
import { parseStepClassroomEnvelope, createStepDeterministicResult } from "@/services/step-classroom-import-service";
import { parseAssessmentPdf } from "@/services/assessment-pdf-service";
import { prisma } from "@/lib/prisma";
import {
  expandFiles,
  classify,
  toArrayBuffer,
} from "./feedback-intake-files";
import {
  type IntakeFile,
  type IntakeSnapshot,
  type FeedbackIntakeInspection,
  loadSession,
  type FeedbackIntakeIssue,
  sha256,
  INTAKE_PARSER_VERSION,
  type IntakeSource,
  type IntakeKind,
  type IntakeSourceFact,
  issue,
  withSourceId,
  normalizeDraftStudent,
} from "./feedback-intake-model";
import {
  sourceSignature,
  manifestFor,
  expandedSourceId,
  resolveIntakeStudentIdentity,
  addStudent,
  lessonNumberMatches,
  mergeParsedResults,
} from "./feedback-intake-matching";

export async function inspectFeedbackIntakeInternal(
  input: { sessionCode: string; files: IntakeFile[]; db?: PrismaClient },
  previous?: { sourceManifest: Array<Record<string, unknown>>; snapshot: IntakeSnapshot },
): Promise<FeedbackIntakeInspection> {
  const db = input.db ?? prisma;
  const { session, roster, existingScores } = await loadSession(db, input.sessionCode);
  const classInfo = session.class;
  if (!classInfo) throw new Error("课次不存在或未关联班级");
  const expansionIssues: FeedbackIntakeIssue[] = [];
  const expanded = expandFiles(input.files, expansionIssues);
  const existingManifest = previous?.sourceManifest ?? [];
  const existingBySignature = new Map(existingManifest.map((entry) => [
    sourceSignature({ name: String(entry.name ?? ""), size: Number(entry.size ?? 0), sourceHash: typeof entry.sourceHash === "string" ? entry.sourceHash : undefined }),
    entry,
  ]));
  const freshExpanded = expanded.filter((file) => {
    const existing = existingBySignature.get(sourceSignature({ name: file.displayName, size: file.buffer.byteLength, sourceHash: sha256(new Uint8Array(file.buffer)) }));
    return !existing || existing.parserVersion !== INTAKE_PARSER_VERSION;
  });
  const freshManifest = manifestFor(freshExpanded);
  const refreshedNames = new Set(freshExpanded.map((file) => file.displayName));
  const refreshedSignatures = new Set(freshManifest.map((entry) => sourceSignature(entry)));
  const replacedNames = new Set(freshManifest
    .filter((entry) => entry.kind !== "assessment_pdf")
    .map((entry) => entry.name));
  const refreshedSourceIds = new Set(freshExpanded.map((file) => expandedSourceId(file)));
  const manifest = [
    ...existingManifest.filter((entry) => (
      !replacedNames.has(String(entry.name ?? ""))
      && !refreshedSignatures.has(sourceSignature({
        name: String(entry.name ?? ""),
        size: Number(entry.size ?? 0),
        sourceHash: typeof entry.sourceHash === "string" ? entry.sourceHash : undefined,
      }))
    )),
    ...freshManifest,
  ] as Array<{ name: string; source: IntakeSource; kind: IntakeKind | "ignored"; size: number; sourceHash?: string; parserVersion: number }>;
  const sourceFingerprint = sha256(JSON.stringify({
    parserVersion: INTAKE_PARSER_VERSION,
    sessionCode: input.sessionCode,
    existingScores: Object.entries(existingScores)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([studentId, snapshot]) => ({ studentId, metricId: snapshot.metricId, scores: snapshot.scores })),
    files: manifest
      .map((file) => ({ name: file.name, size: file.size, sourceHash: file.sourceHash ?? "", parserVersion: file.parserVersion ?? 0 }))
      .sort((left, right) => sourceSignature(left).localeCompare(sourceSignature(right))),
  }));
  const byStudentId = new Map(roster.map((student) => [student.studentId, student]));
  const sourceFacts: IntakeSourceFact[] = (previous?.snapshot.sourceFacts ?? [])
    .filter((fact) => fact.sourceId
      ? !refreshedSourceIds.has(fact.sourceId)
      : !fact.sourceNames.some((name) => refreshedNames.has(name)));
  for (const file of freshExpanded.filter((item) => classify(item) === "assistant_roster")) {
    const sourceIssues: FeedbackIntakeIssue[] = [];
    const sourceName = file.displayName;
    let rows: ReturnType<typeof parseAssistantRosterFiles> = [];
    try {
      rows = parseAssistantRosterFiles([{ name: sourceName, buffer: toArrayBuffer(file.buffer) }], session.date);
    } catch (error) {
      sourceIssues.push(issue("assistant_invalid", error instanceof Error ? error.message : "助教表无法解析", sourceName, "error"));
      sourceFacts.push({ key: sourceName, kind: "assistant_roster", sourceNames: [sourceName], issues: sourceIssues });
      continue;
    }
    const targetRows = rows.filter((row) => row.classCode === classInfo.code || row.className === classInfo.name);
    if (!targetRows.length) {
      sourceIssues.push({
        ...issue("assistant_class_mismatch", `助教表中没有找到 ${classInfo.name ?? classInfo.code} 的课堂记录`, sourceName, "error"),
        stage: "class",
      });
      sourceFacts.push({
        key: sourceName,
        kind: "assistant_roster",
        sourceNames: [sourceName],
        issues: sourceIssues,
        assistantMatch: { matchedClass: false, matchedStudents: 0, totalStudentRows: 0, sessionStatus: "matched" },
      });
      continue;
    }
    const reportedIds = [...new Set(targetRows.map((row) => row.studentId).filter(Boolean))];
    const reportedNames = [...new Set(targetRows.map((row) => row.name).filter(Boolean))];
    const knownReportedStudents = await db.student.findMany({
      where: { OR: [
        ...(reportedIds.length ? [{ studentId: { in: reportedIds } }] : []),
        ...(reportedNames.length ? [{ name: { in: reportedNames } }] : []),
      ] },
      select: {
        id: true,
        name: true,
        studentId: true,
        enrollments: {
          where: { semesterId: session.semesterId },
          select: { classId: true, rosterStatus: true, class: { select: { name: true } } },
        },
      },
    });
    const rosterHintFor = (row: (typeof targetRows)[number]) => {
      const idMatch = row.studentId ? knownReportedStudents.find((student) => student.studentId === row.studentId) : undefined;
      const nameMatches = knownReportedStudents.filter((student) => student.name.trim() === row.name.trim());
      const known = idMatch ?? (nameMatches.length === 1 ? nameMatches[0] : undefined);
      if (!known) return "学生库中没有找到该学生";
      const currentEnrollment = known.enrollments.find((enrollment) => enrollment.classId === session.classId);
      if (currentEnrollment?.rosterStatus === "INACTIVE") return "该学生在当前班花名册中已停用";
      const otherEnrollment = known.enrollments.find((enrollment) => enrollment.classId !== session.classId);
      if (otherEnrollment) return `该学生当前归属${otherEnrollment.class.name ?? "其他班级"}${otherEnrollment.rosterStatus === "INACTIVE" ? "，且花名册已停用" : ""}`;
      return "学生档案存在，但不属于当前学期的当前班花名册";
    };
    const parsed = new Map<string, ParsedStudent>();
    const unresolvedStudents: NonNullable<IntakeSourceFact["unresolvedStudents"]> = [];
    const seen = new Set<string>();
    for (const row of targetRows) {
      const identity = resolveIntakeStudentIdentity(roster, row.studentId, row.name);
      let match = identity.match;
      const candidates = identity.candidates;
      if (identity.conflict) {
        const mismatch = {
          ...issue("student_identity_conflict", `${row.fileName} 第 ${row.rowNumber} 行学号与姓名无法同时匹配当前班级学生`, sourceName, "requires_teacher", candidates),
          stage: "student" as const,
          rowNumber: row.rowNumber,
          reportedStudent: { name: row.name, studentId: row.studentId },
          rosterHint: "学号与姓名指向不同的当前班学生",
        };
        sourceIssues.push(mismatch);
        unresolvedStudents.push({
          issueId: mismatch.id,
          student: { name: row.name, studentId: row.studentId, scores: { A: row.scoreA, B: row.scoreB, C: row.scoreC }, events: row.note ? [row.note] : [], communication: null, present: true },
          candidates,
        });
        continue;
      }
      if (!match) {
        if (candidates.length !== 1) {
          const mismatch = {
            ...issue("student_mismatch", `${row.fileName} 第 ${row.rowNumber} 行无法唯一匹配当前班级学生`, sourceName, "requires_teacher", candidates),
            stage: "student" as const,
            rowNumber: row.rowNumber,
            reportedStudent: { name: row.name, studentId: row.studentId },
            rosterHint: candidates.length > 1 ? "当前班存在多名同名学生" : rosterHintFor(row),
          };
          sourceIssues.push(mismatch);
          unresolvedStudents.push({
            issueId: mismatch.id,
            student: { name: row.name, scores: { A: row.scoreA, B: row.scoreB, C: row.scoreC }, events: row.note ? [row.note] : [], communication: null, present: true },
            candidates,
          });
          continue;
        }
        match = candidates[0];
      }
      if (identity.usedNameFallback) {
        sourceIssues.push(issue("student_id_fallback", `${row.name} 的学号与当前班级不一致，已按唯一姓名匹配`, sourceName));
      }
      if (seen.has(match.id)) { sourceIssues.push(issue("duplicate_student", `${match.name} 在助教表中重复出现，已保留第一条`, sourceName)); continue; }
      seen.add(match.id);
      addStudent(parsed, { name: match.name, studentId: match.studentId, scores: { A: row.scoreA, B: row.scoreB, C: row.scoreC }, events: row.note ? [row.note] : [], communication: null, present: true });
    }
    const dates = [...new Set(targetRows.map((row) => row.date))];
    const lessonNumbers = [...new Set(targetRows.map((row) => row.lessonNumber))];
    if (dates.includes("")) sourceIssues.push({ ...issue("assistant_date_missing", "助教表缺少日期，无法自动匹配课次", sourceName), stage: "session" });
    for (const date of dates.filter(Boolean)) if (date !== session.date) sourceIssues.push({ ...issue("assistant_date_mismatch", `助教表日期 ${date} 与课次日期 ${session.date} 不一致`, sourceName), stage: "session" });
    if (lessonNumbers.includes("")) sourceIssues.push({ ...issue("assistant_lesson_missing", "助教表缺少课次，无法自动匹配当前课次", sourceName), stage: "session" });
    for (const lessonNumber of lessonNumbers.filter(Boolean)) if (!lessonNumberMatches(lessonNumber, session.lessonNumber)) sourceIssues.push({ ...issue("assistant_lesson_mismatch", `助教表课次 ${lessonNumber} 与当前授课编号 ${session.lessonNumber ?? "未设置"} 不一致`, sourceName), stage: "session" });
    const sessionIssues = sourceIssues.filter((item) => item.stage === "session");
    // An identity exception means this source is not a trustworthy full-class
    // roster. Keep its valid rows, but do not infer that every omitted ACTIVE
    // student was absent. That lets a teacher skip only the bad row without
    // turning the rest of a partial exception sheet into false absences.
    const completed = parsed.size
      ? unresolvedStudents.length
        ? { students: [...parsed.values()], alert_suggestion: "" }
        : completeClassAttendance({ students: [...parsed.values()], alert_suggestion: "" }, roster)
      : undefined;
    sourceFacts.push({
      key: sourceName,
      kind: "assistant_roster",
      sourceNames: [sourceName],
      parsedResult: completed,
      issues: sourceIssues,
      unresolvedStudents,
      assistantMatch: {
        matchedClass: true,
        matchedStudents: seen.size,
        totalStudentRows: targetRows.length,
        sessionStatus: sessionIssues.some((item) => item.code.endsWith("_mismatch")) ? "mismatch" : sessionIssues.length ? "missing" : "matched",
      },
    });
  }

  for (const file of freshExpanded.filter((item) => classify(item) === "step_classroom")) {
    const sourceIssues: FeedbackIntakeIssue[] = [];
    try {
      const envelope = parseStepClassroomEnvelope(Buffer.from(file.buffer).toString("utf8"));
      if (envelope.payload.class.code !== classInfo.code) {
        sourceIssues.push(issue("step_class_mismatch", `STEP 班级 ${envelope.payload.class.code} 与当前课次班级不一致`, file.displayName, "error"));
        sourceFacts.push({ key: file.displayName, kind: "step_classroom", sourceNames: [file.displayName], issues: sourceIssues });
        continue;
      }
      const completedAt = envelope.payload.completedAt;
      if (!completedAt) {
        sourceIssues.push(issue("step_date_missing", "STEP 缺少完成日期，无法自动匹配课次", file.displayName));
      } else if (completedAt.slice(0, 10) !== session.date) {
        sourceIssues.push(issue("step_date_mismatch", `STEP 完成日期 ${completedAt.slice(0, 10)} 与课次日期 ${session.date} 不一致`, file.displayName));
      }
      const stepResult = createStepDeterministicResult(envelope.payload);
      const parsed = new Map<string, ParsedStudent>();
      const unresolvedObservations: NonNullable<IntakeSourceFact["unresolvedObservations"]> = [];
      for (const student of stepResult.students) {
        const match = byStudentId.get(student.studentId ?? "");
        if (!match || match.name !== student.name) { sourceIssues.push(issue("step_student_mismatch", `STEP 学号 ${student.studentId ?? ""} 与当前花名册不一致`, file.displayName, "error")); continue; }
        const sourceStudent = envelope.payload.students.find((item) => item.studentId === student.studentId);
        const notes = envelope.payload.students.find((item) => item.studentId === student.studentId)?.notes ?? [];
        for (const note of notes) {
          const noteIssue = issue("step_note_review", `${match.name} · ${note.contextLabel}：${note.text}`, file.displayName);
          sourceIssues.push(noteIssue);
          unresolvedObservations.push({ issueId: noteIssue.id, studentId: match.studentId, studentName: match.name, text: note.text });
        }
        const interventions = (student.teacherInterventions ?? []).filter((item) => !item.observedProblem.includes("备注："));
        addStudent(parsed, {
          name: match.name,
          studentId: match.studentId,
          scores: sourceStudent?.scores ?? { A: null, B: null, C: null },
          events: [],
          communication: null,
          ...(sourceStudent ? { present: sourceStudent.present } : {}),
          teacherInterventions: interventions,
        });
      }
      sourceFacts.push({ key: file.displayName, kind: "step_classroom", sourceNames: [file.displayName], parsedResult: { students: [...parsed.values()], alert_suggestion: "" }, issues: sourceIssues, unresolvedObservations });
    } catch (error) {
      sourceIssues.push(issue("step_invalid", error instanceof Error ? error.message : "STEP 文件无法解析", file.displayName, "error"));
      sourceFacts.push({ key: file.displayName, kind: "step_classroom", sourceNames: [file.displayName], issues: sourceIssues });
    }
  }

  for (const file of freshExpanded.filter((item) => classify(item) === "assessment_pdf")) {
    const sourceIssues: FeedbackIntakeIssue[] = [];
    const sourceId = expandedSourceId(file);
    const assessmentIssue = (...args: Parameters<typeof issue>) => withSourceId(issue(...args), sourceId);
    const sourceEvidence: Record<string, unknown> = {};
    const assessmentScoreCandidates: NonNullable<IntakeSourceFact["assessmentScoreCandidates"]> = {};
    const unresolvedAssessments: NonNullable<IntakeSourceFact["unresolvedAssessments"]> = [];
    try {
      const parsed = await parseAssessmentPdf(toArrayBuffer(file.buffer), file.displayName);
      const scoreA = calculateAssessmentScoreA(parsed.evidence.correctRate);
      if (scoreA === null) throw new Error("题集报告中的正确率必须在 0% 到 100% 之间");
      const identity = resolveIntakeStudentIdentity(roster, parsed.reportStudentId, parsed.reportStudentName);
      let identityMatch = identity.match;
      if (parsed.reportStudentId && !identityMatch && !identity.conflict) {
        const matchIssue = assessmentIssue("assessment_student_mismatch", "PDF 学号不属于当前班级，请绑定当前班学生或忽略", file.displayName, "requires_teacher", roster);
        sourceIssues.push(matchIssue);
        unresolvedAssessments.push({ issueId: matchIssue.id, evidence: { ...parsed.evidence, sourceType: "assessment_pdf", sessionCode: input.sessionCode }, scoreA, candidates: roster });
        identityMatch = undefined;
      } else if (identity.conflict) {
        const matchIssue = assessmentIssue("assessment_identity_conflict", "PDF 内姓名和学号对应不同学生，请重新绑定或忽略", file.displayName, "requires_teacher", roster);
        sourceIssues.push(matchIssue);
        unresolvedAssessments.push({ issueId: matchIssue.id, evidence: { ...parsed.evidence, sourceType: "assessment_pdf", sessionCode: input.sessionCode }, scoreA, candidates: roster });
        identityMatch = undefined;
      } else if (!parsed.reportStudentId && !identityMatch) {
        const matchIssue = {
          ...assessmentIssue("assessment_needs_match", "PDF 未能唯一匹配当前班级学生", file.displayName, "requires_teacher", roster),
          stage: "student" as const,
        };
        sourceIssues.push(matchIssue);
        unresolvedAssessments.push({ issueId: matchIssue.id, evidence: { ...parsed.evidence, sourceType: "assessment_pdf", sessionCode: input.sessionCode }, scoreA, candidates: roster });
        identityMatch = undefined;
      }
      if (identity.usedNameFallback && identityMatch) {
        sourceIssues.push(assessmentIssue("assessment_student_id_fallback", "PDF 学号与当前班级不一致，已按唯一姓名匹配", file.displayName));
      }
      if (!parsed.evidence.reportDate) {
        sourceIssues.push(assessmentIssue("assessment_date_missing", "PDF 缺少报告日期，无法自动匹配课次", file.displayName));
      } else if (parsed.evidence.reportDate !== session.date) {
        sourceIssues.push(assessmentIssue("assessment_date_mismatch", `PDF 报告日期 ${parsed.evidence.reportDate} 与课次日期 ${session.date} 不一致`, file.displayName));
      }
      if (identityMatch) {
        sourceEvidence[identityMatch.id] = { ...parsed.evidence, sourceType: "assessment_pdf", sessionCode: input.sessionCode, studentId: identityMatch.id };
        assessmentScoreCandidates[identityMatch.id] = {
          name: identityMatch.name,
          studentId: identityMatch.studentId,
          scoreA,
          sourceName: file.displayName,
          sourceId,
        };
      }
    } catch (error) {
      sourceIssues.push(assessmentIssue("assessment_invalid", error instanceof Error ? error.message : "PDF 无法解析", file.displayName));
    }
    sourceFacts.push({ key: file.displayName, sourceId, kind: "assessment_pdf", sourceNames: [file.displayName], assessmentEvidence: sourceEvidence, assessmentScoreCandidates, issues: sourceIssues, unresolvedAssessments });
  }

  const decisions = previous?.snapshot.decisions ?? [];
  const merged = mergeParsedResults(sourceFacts, decisions, existingScores);
  const issues = [...expansionIssues, ...merged.issues];
  const assessmentEvidence = merged.assessmentEvidence;
  const allManifest = manifest;
  const recognized = allManifest.filter((entry) => entry.kind !== "ignored").length;
  const result = { students: merged.parsedResult.students.map(normalizeDraftStudent), alert_suggestion: "" } satisfies DraftStructuredResult;
  return {
    sessionCode: input.sessionCode,
    sourceFingerprint,
    sourceManifest: allManifest,
    parsedResult: result,
    assessmentEvidence,
    existingScores,
    issues,
    summary: {
      sourceCount: allManifest.length,
      recognizedCount: recognized,
      ignoredCount: allManifest.length - recognized,
      assistantFileCount: allManifest.filter((entry) => entry.kind === "assistant_roster").length,
      stepFileCount: allManifest.filter((entry) => entry.kind === "step_classroom").length,
      assessmentFileCount: allManifest.filter((entry) => entry.kind === "assessment_pdf").length,
      appliedStudentCount: result.students.length,
      assessmentStudentCount: Object.keys(assessmentEvidence).length,
      issueCount: issues.length,
    },
    sourceFacts,
  };
}
