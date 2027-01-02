import { type ParsedStudent } from "@/lib/parser";
import { type DraftStructuredResult } from "@/lib/types";
import { calculateAssessmentScoreA } from "@/config/rules";
import {
  classify,
  isRecord,
} from "./feedback-intake-files";
import {
  type ExpandedFeedbackIntakeFile,
  sha256,
  INTAKE_PARSER_VERSION,
  type FeedbackAssessmentDuplicate,
  type FeedbackIntakeDecision,
  type IntakeSourceFact,
  type ExistingScoreSnapshots,
  type ScoreDimension,
  type FeedbackScoreCandidate,
  type IntakeKind,
  type FeedbackIntakeDecisionAction,
  type FeedbackIntakeIssue,
  issue,
} from "./feedback-intake-model";

function studentKey(student: Pick<ParsedStudent, "studentId" | "name">) {
  return student.studentId || `name:${student.name}`;
}

export function addStudent(target: Map<string, ParsedStudent>, student: ParsedStudent) {
  const key = studentKey(student);
  const existing = target.get(key);
  if (!existing) { target.set(key, student); return; }
  target.set(key, {
    ...existing,
    scores: {
      A: student.scores.A ?? existing.scores.A,
      B: student.scores.B ?? existing.scores.B,
      C: student.scores.C ?? existing.scores.C,
    },
    events: [...new Set([...existing.events, ...student.events])],
    ...(student.present !== undefined ? { present: student.present } : {}),
    teacherInterventions: [...(existing.teacherInterventions ?? []), ...(student.teacherInterventions ?? [])],
  });
}

export function manifestFor(files: ExpandedFeedbackIntakeFile[]) {
  return files.map((file) => ({
    name: file.displayName,
    source: file.source,
    kind: classify(file),
    size: file.buffer.byteLength,
    sourceHash: sha256(new Uint8Array(file.buffer)),
    parserVersion: INTAKE_PARSER_VERSION,
  }));
}

export function sourceSignature(file: { name: string; size?: number; sourceHash?: string }) {
  return `${file.name}\u0000${file.sourceHash ?? ""}\u0000${file.size ?? ""}`;
}

export function expandedSourceId(file: ExpandedFeedbackIntakeFile) {
  return sha256(sourceSignature({
    name: file.displayName,
    size: file.buffer.byteLength,
    sourceHash: sha256(new Uint8Array(file.buffer)),
  }));
}

export function selectedAssessmentDuplicateCandidate(
  duplicate: FeedbackAssessmentDuplicate | undefined,
  decision: FeedbackIntakeDecision | undefined,
) {
  if (!duplicate || decision?.action !== "select_pdf" || decision.studentId !== duplicate.studentId) return undefined;
  if (!decision.candidateId) return undefined;
  const selected = duplicate.candidates.find((candidate) => candidate.id === decision.candidateId);
  if (!selected || (decision.sourceName && decision.sourceName !== selected.sourceName)) return undefined;
  return selected;
}

export function lessonNumberMatches(value: string, lessonNumber: number | null) {
  // Older regular sessions may not have been backfilled with a stable
  // lessonNumber. Date/class matching still applies, but do not revive the
  // semester-local sequence as a fallback identity.
  if (lessonNumber === null) return true;
  const digits = value.match(/\d+/)?.[0];
  return Boolean(digits && Number(digits) === lessonNumber);
}

export function resolveIntakeStudentIdentity(
  roster: Array<{ id: string; name: string; studentId: string }>,
  reportedStudentId: string,
  reportedName: string,
) {
  const normalizedStudentId = reportedStudentId.trim();
  const normalizedName = reportedName.trim();
  const idMatch = normalizedStudentId ? roster.find((student) => student.studentId === normalizedStudentId) : undefined;
  const nameCandidates = normalizedName ? roster.filter((student) => student.name.trim() === normalizedName) : [];
  const nameMatch = nameCandidates.length === 1 ? nameCandidates[0] : undefined;
  if (idMatch && normalizedName) {
    if (idMatch.name.trim() === normalizedName) {
      return { match: idMatch, candidates: [idMatch], conflict: false, usedNameFallback: false };
    }
    const candidates = [idMatch, ...nameCandidates.filter((candidate) => candidate.id !== idMatch.id)];
    return { match: undefined, candidates, conflict: true, usedNameFallback: false };
  }
  if (idMatch) {
    return { match: idMatch, candidates: [idMatch], conflict: false, usedNameFallback: false };
  }
  if (nameMatch) {
    return {
      match: nameMatch,
      candidates: nameCandidates,
      conflict: false,
      usedNameFallback: Boolean(normalizedStudentId),
    };
  }
  return {
    match: undefined,
    candidates: nameCandidates,
    conflict: false,
    usedNameFallback: false,
  };
}

export function mergeParsedResults(
  sourceFacts: IntakeSourceFact[],
  decisions: FeedbackIntakeDecision[] = [],
  existingScores: ExistingScoreSnapshots = {},
) {
  const merged = new Map<string, ParsedStudent>();
  const scoreCandidates = new Map<string, Record<ScoreDimension, FeedbackScoreCandidate[]>>();
  const emptyScores = (): ParsedStudent["scores"] => ({ A: null, B: null, C: null });
  const sourceLabel = (kind: IntakeKind, sourceName: string) => {
    if (kind === "assistant_roster") return `助教表 ${sourceName}`;
    if (kind === "step_classroom") return `STEP ${sourceName}`;
    return `出门测 ${sourceName}`;
  };
  const candidateId = (kind: IntakeKind, sourceId: string, studentId: string, dimension: ScoreDimension) => (
    `source:${kind}:${studentId}:${dimension}:${sourceId}`
  );
  const addScoreCandidates = (student: ParsedStudent, kind: IntakeKind, sourceName: string, sourceId = sourceName) => {
    const key = studentKey(student);
    const dimensions = scoreCandidates.get(key) ?? { A: [], B: [], C: [] };
    for (const dimension of ["A", "B", "C"] as const) {
      const score = student.scores[dimension];
      if (score === null) continue;
      const next: FeedbackScoreCandidate = {
        id: candidateId(kind, sourceId, student.studentId ?? key, dimension),
        sourceKind: kind,
        sourceName,
        sourceId,
        label: sourceLabel(kind, sourceName),
        score,
      };
      if (!dimensions[dimension].some((candidate) => candidate.id === next.id)) dimensions[dimension].push(next);
    }
    scoreCandidates.set(key, dimensions);
  };
  const addFactStudent = (student: ParsedStudent, kind: IntakeKind, sourceName: string, sourceId?: string) => {
    addScoreCandidates(student, kind, sourceName, sourceId);
    const key = studentKey(student);
    const existing = merged.get(key);
    if (!existing) {
      merged.set(key, { ...student, scores: emptyScores() });
      return;
    }
    merged.set(key, {
      ...existing,
      events: [...new Set([...existing.events, ...student.events])],
      ...(student.present !== undefined ? { present: student.present } : {}),
      teacherInterventions: [...(existing.teacherInterventions ?? []), ...(student.teacherInterventions ?? [])],
    });
  };
  const issues = sourceFacts.flatMap((fact) => fact.issues);
  const knownSourceDecision = (decision: FeedbackIntakeDecision) => issues.some((item) => (
    item.id === decision.issueId && item.code !== "assessment_duplicate"
  ));
  const ignoredSourceIds = new Set(
    decisions.filter((decision) => decision.action === "ignore_source" && decision.sourceId && knownSourceDecision(decision)).map((decision) => decision.sourceId),
  );
  const ignoredSources = new Set(
    decisions.filter((decision) => decision.action === "ignore_source" && !decision.sourceId && decision.sourceName && knownSourceDecision(decision)).map((decision) => decision.sourceName),
  );
  const boundStudents = new Map(
    decisions
      .filter((decision) => decision.action === "bind_student" && decision.studentId)
      .map((decision) => [decision.issueId, decision.studentId!] as const),
  );
  const observationDecisions = new Map(
    decisions
      .filter((decision) => ["merge_observation", "use_observation", "ignore_observation", "edit_observation"].includes(decision.action))
      .map((decision) => [decision.issueId, decision] as const),
  );
  const attendanceChoices = new Map<string, FeedbackIntakeDecisionAction>();
  for (const decision of decisions) {
    if (["use_assistant", "use_step", "skip_attendance"].includes(decision.action) && decision.studentId) {
      attendanceChoices.set(decision.studentId, decision.action);
    }
  }
  const evidence: Record<string, unknown> = {};
  const assessmentEvidenceBySource = new Map<string, Map<string, unknown>>();
  const assessmentCandidatesByEvidenceId = new Map<string, FeedbackAssessmentDuplicate["candidates"]>();
  const assessmentDuplicateIssuesByEvidenceId = new Map<string, FeedbackIntakeIssue>();
  const assessmentStudentNameByEvidenceId = new Map<string, string>();
  const assessmentBusinessIdByEvidenceId = new Map<string, string>();
  const selectedAssessmentSourceByStudentId = new Map<string, string>();
  const recordAssessmentEvidence = (input: {
    evidenceId: string;
    sourceId: string;
    sourceName: string;
    value: unknown;
    businessStudentId: string;
    studentName: string;
    scoreA: number;
  }) => {
    const { evidenceId, sourceId, sourceName, value, businessStudentId, studentName, scoreA } = input;
    const bySource = assessmentEvidenceBySource.get(evidenceId) ?? new Map<string, unknown>();
    bySource.set(sourceId, value);
    assessmentEvidenceBySource.set(evidenceId, bySource);
    const correctRate = isRecord(value) && typeof value.correctRate === "number" ? value.correctRate : undefined;
    const candidates = assessmentCandidatesByEvidenceId.get(evidenceId) ?? [];
    if (!candidates.some((candidate) => candidate.id === sourceId)) {
      candidates.push({
        id: sourceId,
        sourceName,
        label: `${sourceName}${correctRate === undefined ? "" : ` · 正确率 ${correctRate}%`} · A ${scoreA}`,
        scoreA,
        ...(correctRate === undefined ? {} : { correctRate }),
      });
    }
    assessmentCandidatesByEvidenceId.set(evidenceId, candidates);
    assessmentStudentNameByEvidenceId.set(evidenceId, studentName);
    assessmentBusinessIdByEvidenceId.set(evidenceId, businessStudentId);
  };
  const assessmentScores = new Map<string, NonNullable<IntakeSourceFact["assessmentScoreCandidates"]>[string]>();
  for (const fact of sourceFacts) {
    if ((fact.sourceId && ignoredSourceIds.has(fact.sourceId)) || fact.sourceNames.some((name) => ignoredSources.has(name))) continue;
    for (const unresolved of fact.unresolvedStudents ?? []) {
      const selectedId = boundStudents.get(unresolved.issueId);
      const selected = selectedId ? unresolved.candidates.find((candidate) => candidate.id === selectedId) : undefined;
      if (!selected) continue;
      addFactStudent({
        ...unresolved.student,
        name: selected.name,
        studentId: selected.studentId,
      }, fact.kind, fact.sourceNames[0] ?? fact.key, fact.sourceId);
    }
    for (const unresolved of fact.unresolvedObservations ?? []) {
      const decision = observationDecisions.get(unresolved.issueId);
      if (!decision || decision.action === "ignore_observation") continue;
      const text = decision.action === "edit_observation" ? decision.text?.trim() : unresolved.text;
      if (!text) continue;
      addFactStudent({
        name: unresolved.studentName,
        studentId: unresolved.studentId,
        scores: { A: null, B: null, C: null },
        events: [text],
        communication: null,
      }, fact.kind, fact.sourceNames[0] ?? fact.key, fact.sourceId);
    }
    for (const student of fact.parsedResult?.students ?? []) {
      // Parser v2 completed a partial assistant sheet to the whole roster even
      // when the same sheet still had an unresolved identity row. Those
      // synthetic absences had no student number and can make an old saved run
      // impossible to confirm. They were not source facts, so omit only this
      // legacy shape while retaining every actually matched row.
      if (
        fact.kind === "assistant_roster"
        && (fact.unresolvedStudents?.length ?? 0) > 0
        && student.present === false
        && !student.studentId
      ) continue;
      const key = studentKey(student);
      const existing = merged.get(key);
      if (!existing) {
        addFactStudent(student, fact.kind, fact.sourceNames[0] ?? fact.key, fact.sourceId);
        continue;
      }
      const presentConflict = existing.present !== undefined && student.present !== undefined && existing.present !== student.present;
      addScoreCandidates(student, fact.kind, fact.sourceNames[0] ?? fact.key, fact.sourceId);
      const attendanceStudentId = existing.studentId ?? key;
      const selectedAttendance = attendanceChoices.get(attendanceStudentId);
      const nextPresent = presentConflict
        ? selectedAttendance === "skip_attendance"
          ? undefined
          : selectedAttendance === "use_step"
            ? fact.kind === "step_classroom" ? student.present : existing.present
            : selectedAttendance === "use_assistant"
              ? fact.kind === "assistant_roster" ? student.present : existing.present
              : undefined
        : student.present ?? existing.present;
      if (presentConflict && !selectedAttendance) {
        issues.push({
          ...issue("attendance_conflict", `${existing.name} 的助教表与 STEP 考勤结论冲突，该学生考勤暂不自动写入`, fact.sourceNames[0]),
          id: `attendance_conflict:${attendanceStudentId}`,
          stage: "fact",
          attendanceConflict: { studentId: attendanceStudentId, studentName: existing.name },
        });
      }
      const nextStudent: ParsedStudent = {
        ...existing,
        events: [...new Set([...existing.events, ...student.events])],
        ...(nextPresent === undefined ? {} : { present: nextPresent }),
        teacherInterventions: [...new Set([...(existing.teacherInterventions ?? []), ...(student.teacherInterventions ?? [])])],
      };
      if (nextPresent === undefined) delete nextStudent.present;
      merged.set(key, nextStudent);
    }
    for (const [studentId, value] of Object.entries(fact.assessmentEvidence ?? {})) {
      const sourceName = fact.sourceNames[0] ?? fact.key;
      const scoreCandidate = fact.assessmentScoreCandidates?.[studentId];
      if (!scoreCandidate) {
        evidence[studentId] = value;
        continue;
      }
      const sourceId = scoreCandidate.sourceId ?? fact.sourceId ?? fact.key;
      recordAssessmentEvidence({
        evidenceId: studentId,
        sourceId,
        sourceName,
        value,
        businessStudentId: scoreCandidate.studentId,
        studentName: scoreCandidate.name,
        scoreA: scoreCandidate.scoreA,
      });
      assessmentScores.set(`${studentId}\u0000${sourceId}`, { ...scoreCandidate, sourceId });
    }
    for (const unresolved of fact.unresolvedAssessments ?? []) {
      const selectedId = boundStudents.get(unresolved.issueId);
      const candidatePool = unresolved.candidates
        ?? fact.issues.find((item) => item.id === unresolved.issueId)?.candidates
        ?? [];
      const selectedStudent = selectedId
        ? candidatePool.find((candidate) => candidate.id === selectedId)
        : undefined;
      if (!selectedId || !selectedStudent) continue;
      const sourceName = fact.sourceNames[0] ?? fact.key;
      const sourceId = fact.sourceId ?? fact.key;
      const correctRate = isRecord(unresolved.evidence) && typeof unresolved.evidence.correctRate === "number"
        ? unresolved.evidence.correctRate
        : null;
      const scoreA = unresolved.scoreA ?? (correctRate === null ? null : calculateAssessmentScoreA(correctRate));
      if (scoreA === null) continue;
      recordAssessmentEvidence({
        evidenceId: selectedId,
        sourceId,
        sourceName,
        value: { ...(unresolved.evidence as Record<string, unknown>), studentId: selectedId },
        businessStudentId: selectedStudent.studentId,
        studentName: selectedStudent.name,
        scoreA,
      });
      assessmentScores.set(`${selectedId}\u0000${sourceId}`, {
        name: selectedStudent.name,
        studentId: selectedStudent.studentId,
        scoreA,
        sourceName,
        sourceId,
      });
    }
  }
  for (const [evidenceId, rawCandidates] of assessmentCandidatesByEvidenceId) {
    if (rawCandidates.length < 2) continue;
    const repeatedNames = new Map<string, number>();
    for (const candidate of rawCandidates) {
      repeatedNames.set(candidate.sourceName, (repeatedNames.get(candidate.sourceName) ?? 0) + 1);
    }
    const nameIndexes = new Map<string, number>();
    const candidates = rawCandidates.map((candidate) => {
      if ((repeatedNames.get(candidate.sourceName) ?? 0) < 2) return candidate;
      const index = (nameIndexes.get(candidate.sourceName) ?? 0) + 1;
      nameIndexes.set(candidate.sourceName, index);
      return { ...candidate, label: `${candidate.label} · 第 ${index} 份` };
    });
    const studentName = assessmentStudentNameByEvidenceId.get(evidenceId) ?? evidenceId;
    const duplicate = {
      ...issue(
        "assessment_duplicate",
        `${studentName} 存在 ${candidates.length} 份出门测，请明确选择本课采用的一份`,
        candidates.at(-1)?.sourceName,
      ),
      id: `assessment_duplicate:${evidenceId}`,
      stage: "fact" as const,
      assessmentDuplicate: { studentId: evidenceId, studentName, candidates },
    };
    issues.push(duplicate);
    assessmentDuplicateIssuesByEvidenceId.set(evidenceId, duplicate);
  }
  for (const candidate of assessmentScores.values()) {
    const key = studentKey(candidate);
    const existing = merged.get(key);
    addScoreCandidates({
      name: candidate.name,
      studentId: candidate.studentId,
      scores: { A: candidate.scoreA, B: null, C: null },
      events: [],
      communication: null,
    }, "assessment_pdf", candidate.sourceName, candidate.sourceId);
    if (!existing) {
      merged.set(key, {
        name: candidate.name,
        studentId: candidate.studentId,
        scores: emptyScores(),
        events: [],
        communication: null,
      });
    }
  }

  for (const [key, student] of merged) {
    const dimensions = scoreCandidates.get(key) ?? { A: [], B: [], C: [] };
    const scores = emptyScores();
    for (const dimension of ["A", "B", "C"] as const) {
      const incoming = dimensions[dimension];
      if (!incoming.length) continue;
      const snapshot = student.studentId ? existingScores[student.studentId] : undefined;
      const existingScore = snapshot?.scores[dimension];
      const currentCandidate: FeedbackScoreCandidate[] = [];
      if (snapshot && typeof existingScore === "number") {
        currentCandidate.push({
          id: `current:${snapshot.metricId}:${dimension}`,
          sourceKind: "current_metric" as const,
          sourceName: "当前已保存评分",
          label: "当前已保存评分",
          score: existingScore,
          sourceId: snapshot.metricId,
        });
      }
      const candidates = [...currentCandidate, ...incoming];
      const distinctScores = new Set(candidates.map((candidate) => candidate.score));
      if (distinctScores.size === 1) {
        scores[dimension] = candidates[0]!.score;
        continue;
      }
      const issueCandidate = [...candidates].reverse().find((candidate) => candidate.sourceKind !== "current_metric");
      const issueSource = issueCandidate?.sourceName;
      const summary = candidates.map((candidate) => `${candidate.label} ${candidate.score}`).join("；");
      const conflict = {
        ...issue("score_conflict", `${student.name} 的 ${dimension} 分存在冲突：${summary}`, issueSource),
        id: `score_conflict:${student.studentId ?? key}:${dimension}`,
        ...(issueCandidate?.sourceId ? { sourceId: issueCandidate.sourceId } : {}),
        stage: "fact" as const,
        scoreConflict: {
          studentId: student.studentId ?? key,
          studentName: student.name,
          dimension,
          candidates,
        },
      };
      issues.push(conflict);
      const decision = decisions.find((item) => item.issueId === conflict.id);
      if (decision?.action === "use_score_candidate") {
        const selected = candidates.find((candidate) => candidate.id === decision.candidateId);
        scores[dimension] = selected?.score ?? null;
        if (dimension === "A" && selected?.sourceKind === "assessment_pdf" && student.studentId) {
          selectedAssessmentSourceByStudentId.set(student.studentId, selected.sourceId ?? selected.sourceName);
        }
      }
    }
    merged.set(key, { ...student, scores });
  }

  for (const [evidenceId, bySource] of assessmentEvidenceBySource) {
    const studentId = assessmentBusinessIdByEvidenceId.get(evidenceId);
    const duplicateIssue = assessmentDuplicateIssuesByEvidenceId.get(evidenceId);
    const duplicateDecision = duplicateIssue
      ? decisions.find((decision) => decision.issueId === duplicateIssue.id)
      : undefined;
    const selectedDuplicate = selectedAssessmentDuplicateCandidate(duplicateIssue?.assessmentDuplicate, duplicateDecision);
    const selectedSource = duplicateIssue
      ? selectedDuplicate?.id
      : studentId
        ? selectedAssessmentSourceByStudentId.get(studentId) ?? (bySource.size === 1 ? bySource.keys().next().value : undefined)
        : undefined;
    if (selectedSource && bySource.has(selectedSource)) evidence[evidenceId] = bySource.get(selectedSource);
  }

  return {
    parsedResult: { students: [...merged.values()], alert_suggestion: "" } satisfies DraftStructuredResult,
    assessmentEvidence: evidence,
    issues,
  };
}
