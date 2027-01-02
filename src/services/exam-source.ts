import { prisma } from "@/lib/prisma";
import type { Prisma } from "@/generated/prisma/client";
import { examRegistration, examSheet, type ExamSheet, type ExamTeacherOp } from "@/lib/contracts/exam-research";
import { permittedIntakeText } from "@/lib/question-bank/intake-privacy";
import { canReadBank } from "./bank-search-entries";
import { searchSharedTasks } from "./shared-candidate-search";
import { ServiceError } from "./service-error";

const conflict = () => new ServiceError("题源、细目或版本已改变，请刷新后再操作。", 409);
const invalid = (reason: string) => new ServiceError(reason, 400);
const safe = (v: object) => {
  if (!permittedIntakeText(JSON.stringify(v))) throw invalid("请移除细目中的个人信息或作答内容");
};
export const rowId = (appearanceId: string, index: number) => appearanceId + "." + index;
export function checkBankScope() {
  if (!canReadBank()) throw new ServiceError("当前入口未开放题库研究", 403);
}
export function parseSheet(json: string | null) {
  if (!json) return null;
  try {
    return examSheet.parse(JSON.parse(json));
  } catch {
    throw conflict();
  }
}

// Reuse exactly the targets permitted by the ordinary intake search. A previous
// attribution or deep link never grants continued access to a withdrawn source.
export async function examSource(materialId: string, localTeacher = false) {
  const { items } = await searchSharedTasks(
    "",
    0,
    Number.MAX_SAFE_INTEGER,
    undefined,
    materialId,
    undefined,
    localTeacher
  );
  const visible = new Map<string, typeof items>();
  for (const t of items) {
    if (!t.questionId || !t.versionId || t.target.materialId !== materialId) continue;
    const matches = visible.get(t.questionId) ?? [];
    matches.push(t);
    visible.set(t.questionId, matches);
  }
  if (!visible.size) return [];
  const [appearances, proposals, annotations] = await Promise.all([
    prisma.questionSourceAppearance.findMany({
      where: { materialId },
      select: {
        id: true,
        questionId: true,
        questionNo: true,
        sectionTitle: true,
        pageStart: true,
        position: true,
        question: { select: { currentVersionId: true } },
        examHistory: { orderBy: { revision: "desc" }, take: 1 },
      },
      orderBy: [{ position: "asc" }, { id: "asc" }],
    }),
    prisma.questionTagProposal.findMany({
      where: {
        questionId: { in: [...visible.keys()] },
        status: "pending",
        peerQuestionId: null,
        dimension: { in: ["knowledge_point", "exam_pattern", "capability"] },
      },
      select: { versionId: true, tag: true, part: true, dimension: true },
      orderBy: { createdAt: "desc" },
    }),
    prisma.questionAnnotation.findMany({
      where: {
        questionId: { in: [...visible.keys()] },
        isActive: true,
        dimension: { in: ["knowledge_point", "exam_pattern", "capability"] },
      },
      select: {
        questionVersionId: true,
        questionId: true,
        dimension: true,
        tag: true,
        targetPart: true,
        source: true,
      },
      orderBy: { createdAt: "desc" },
    }),
  ]);
  return appearances.flatMap((a) => {
    const versionId = a.question.currentVersionId;
    const tasks = visible
      .get(a.questionId)
      ?.filter((h) => h.versionId === versionId && h.target.no === a.questionNo);
    if (!tasks?.length || !versionId) return [];
    const last = a.examHistory[0];
    const spec = parseSheet(last?.blueprintJson ?? null);
    const defaults: ExamSheet["lines"] = [];
    for (const t of tasks) {
      // An OCR line break can give one printed part multiple spans. Only
      // explicit entries can count it as multiple teaching dimensions.
      const part = t.target.part;
      if (defaults.some((l) => l.part === part)) continue;
      const label = (dimension: string) => {
        const match = annotations.filter(
          (l) =>
            l.dimension === dimension &&
            l.questionId === a.questionId &&
            (!l.questionVersionId || l.questionVersionId === versionId) &&
            (l.targetPart ?? "") === part &&
            permittedIntakeText(l.tag)
        );
        const v =
          match.find((l) => l.source === "teacher") ??
          match[0] ??
          proposals.find(
            (p) =>
              p.dimension === dimension &&
              p.versionId === versionId &&
              (p.part ?? "") === part &&
              permittedIntakeText(p.tag)
          );
        return v?.tag.slice(0, 160);
      };
      defaults.push({
        part,
        ref: t.target.ref,
        topic: label("knowledge_point") || "待归类",
        pattern: label("exam_pattern") || "考法待补",
        role: "unknown",
        option: "",
        ability: label("capability") || "",
        points: null,
        source: "agent",
      });
    }
    return [
      {
        appearanceId: a.id,
        questionId: a.questionId,
        versionId,
        materialId,
        title: tasks[0].title,
        no: a.questionNo,
        page: a.pageStart,
        tasks,
        defaults,
        last,
        spec,
        revision: last?.revision ?? 0,
      },
    ];
  });
}
export type ExamSourceRow = Awaited<ReturnType<typeof examSource>>[number];

export async function prepareExam(materialId: string) {
  const source = await examSource(materialId);
  if (!source.length) throw new ServiceError("找不到当前授权的试题来源", 404);
  return {
    materialId,
    title: source[0].title,
    questions: source.map((a) => ({
      appearanceId: a.appearanceId,
      revision: a.revision,
      questionId: a.questionId,
      versionId: a.versionId,
      no: a.no,
      canonicalNo: a.spec?.canonicalNo ?? a.no,
      paperKey: a.last?.paperKey,
      stale: !!a.last && a.last.versionId !== a.versionId,
      lines: a.last?.versionId === a.versionId && a.spec?.lines.length ? a.spec.lines : a.defaults,
      tasks: a.tasks.map((t) => ({
        ref: t.target.ref,
        part: t.target.part,
        quote: t.quote,
        link: t.teacherPath,
        target: t.target,
      })),
    })),
  };
}

type DB = Prisma.TransactionClient;
type Attribution = NonNullable<ExamSourceRow["last"]>;
const meta = ({
  paperKey,
  school,
  district,
  year,
  kind,
}: Pick<Attribution, "paperKey" | "school" | "district" | "year" | "kind">) => ({
  paperKey,
  school,
  district,
  year,
  kind,
});
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
function validLines(lines: ExamSheet["lines"]) {
  if (lines.some((x) => x.role !== "option" && x.option)) throw invalid("只有选项辨析才能指定选项");
  const seen = new Set<string>();
  for (const x of lines) {
    const k = JSON.stringify([x.part, x.role, x.option, x.topic, x.pattern]);
    if (seen.has(k)) throw invalid("同一小问的相同考法已存在");
    seen.add(k);
  }
}
async function checkCurrent(tx: DB, appearanceId: string, versionId: string, revision: number) {
  const row = await tx.questionSourceAppearance.findUnique({
    where: { id: appearanceId },
    select: {
      question: { select: { currentVersionId: true, reviewState: true } },
      examHistory: { orderBy: { revision: "desc" }, take: 1 },
    },
  });
  if (
    !row ||
    row.question.reviewState === "withdrawn" ||
    row.question.currentVersionId !== versionId ||
    (row.examHistory[0]?.revision ?? 0) !== revision
  )
    throw conflict();
}

// One material per request. No question content, approval or grades are changed.
export async function registerExam(raw: unknown) {
  checkBankScope();
  const input = examRegistration.parse(raw);
  safe(input);
  const fileScope = (db: DB) =>
    db.sourceMaterial.findUnique({
      where: { id: input.materialId },
      select: {
        title: true,
        usageScope: true,
        sourceKind: true,
        pagesJson: true,
        _count: { select: { paperIntakeBatches: true } },
      },
    });
  const previousScope = await fileScope(prisma);
  const source = await examSource(input.materialId);
  const byId = new Map(source.map((s) => [s.appearanceId, s]));
  const metadata = meta(input);
  const changes = input.questions.map((q) => {
    const a = byId.get(q.appearanceId);
    if (!a || a.versionId !== q.versionId) throw conflict();
    const old = a.last;
    const canonicalNo = q.canonicalNo ?? a.spec?.canonicalNo ?? a.no;
    const copy = q.copy ?? a.spec?.copy ?? false;
    const before = a.spec?.lines.length && old?.versionId === a.versionId ? a.spec.lines : a.defaults;
    const lines: ExamSheet["lines"] = [];
    const touched = new Set<string>();
    if (!copy)
      for (const v of q.lines ?? []) {
        const task = a.tasks.find((t) => t.target.part === v.part && (!v.ref || t.target.ref === v.ref));
        if (!task) throw invalid("请按原题的小问编号和 ref 对齐细目");
        touched.add(v.part);
        lines.push({ ...v, ref: task.target.ref, source: "agent" });
      }
    if (!copy) lines.push(...before.filter((t) => !touched.has(t.part)));
    if (copy && q.lines?.length) throw invalid("副本只补充出处，细目写在主卷");
    const expectedQuestions = copy
      ? undefined
      : (input.expectedQuestions ?? a.spec?.expectedQuestions ?? source.length);
    const spec = examSheet.parse({ course: input.course, canonicalNo, copy, expectedQuestions, lines });
    validLines(spec.lines);
    const unchanged = old?.versionId === a.versionId && same(metadata, meta(old)) && same(spec, a.spec);
    if (!unchanged) {
      if (q.revision !== a.revision) throw conflict();
      if (
        old &&
        (!same(metadata, meta(old)) ||
          (!a.spec && (old.versionId !== q.versionId || canonicalNo !== a.no || copy)) ||
          (a.spec &&
            (a.spec.course !== input.course ||
              a.spec.canonicalNo !== canonicalNo ||
              a.spec.copy !== copy ||
              a.spec.lines.some(
                (x) => x.source !== "agent" && (touched.has(x.part) || old.versionId !== q.versionId)
              ))))
      )
        throw new ServiceError("不可覆盖教师修订、正式细目或已登记的考试出处", 409);
    }
    return { a, spec, unchanged };
  });
  if (new Set(changes.map((c) => c.a.appearanceId)).size !== changes.length) throw invalid("同一出处只能交回一次");
  return prisma.$transaction(
    async (tx) => {
      if (!previousScope || !same(previousScope, await fileScope(tx))) throw conflict();
      const latest = await tx.examAttribution.findMany({
        orderBy: { revision: "desc" },
        distinct: ["appearanceId"],
        include: { appearance: { select: { questionNo: true } } },
      });
      const anchors = new Map<string, string>();
      for (const r of latest) {
        if (r.paperKey !== input.paperKey) continue;
        const s = parseSheet(r.blueprintJson);
        if (!same(meta(r), metadata) || (s && s.course !== input.course))
          throw invalid("同一考试标识对应的年份、地区或年级学期不一致");
        if (!s?.copy) anchors.set(s?.canonicalNo ?? r.appearance.questionNo, r.appearanceId);
      }
      for (const { a, spec } of changes.filter((c) => !c.spec.copy)) {
        const prior = anchors.get(spec.canonicalNo);
        if (prior && prior !== a.appearanceId)
          throw invalid("题位已存在。重号请带分节名；同场异版请标 copy 并写统一题号。");
        anchors.set(spec.canonicalNo, a.appearanceId);
      }
      let updated = 0;
      for (const { a, spec, unchanged } of changes) {
        if (!anchors.has(spec.canonicalNo)) throw invalid("副本缺少同场主题位，先登记主卷");
        await checkCurrent(tx, a.appearanceId, a.versionId, a.revision);
        if (unchanged) continue;
        await tx.examAttribution.create({
          data: {
            ...metadata,
            appearanceId: a.appearanceId,
            versionId: a.versionId,
            revision: a.revision + 1,
            blueprintJson: JSON.stringify(spec),
          },
        });
        updated++;
      }
      return {
        paperKey: input.paperKey,
        updated,
        reused: changes.length - updated,
        url: "/questions/library?view=exams&paperKey=" + encodeURIComponent(input.paperKey),
      };
    },
    { timeout: 25000 }
  );
}

export async function reviseExamRows(op: ExamTeacherOp) {
  const edits = op.action === "revise" ? [op] : op.items;
  safe(op);
  return prisma.$transaction(
    async (tx) => {
      const byAppearance = new Map<string, typeof edits>();
      for (const edit of edits) {
        const group = byAppearance.get(edit.appearanceId) ?? [];
        group.push(edit);
        byAppearance.set(edit.appearanceId, group);
      }
      let updated = 0;
      for (const [appearanceId, group] of byAppearance) {
        const last = await tx.examAttribution.findFirst({ where: { appearanceId }, orderBy: { revision: "desc" } });
        const spec = parseSheet(last?.blueprintJson ?? null);
        if (!last || !spec || spec.copy) throw conflict();
        await checkCurrent(tx, appearanceId, last.versionId, last.revision);
        const used = new Set<string>();
        for (const edit of group) {
          const pos = spec.lines.findIndex((_, i) => rowId(appearanceId, i) === edit.id);
          if (pos < 0 || edit.versionId !== last.versionId || edit.revision !== last.revision || used.has(edit.id))
            throw conflict();
          used.add(edit.id);
          const { topic, pattern, ability, points, role, option } = edit;
          spec.lines[pos] = {
            ...spec.lines[pos],
            ...(topic !== spec.lines[pos].topic ? { strand: undefined, focus: undefined } : {}),
            topic,
            pattern,
            role,
            option,
            ability,
            points,
            source: op.action === "revise" ? "teacher" : op.source,
            sourceTitle: op.action === "import" ? op.sourceTitle : undefined,
          };
          updated++;
        }
        validLines(spec.lines);
        await tx.examAttribution.create({
          data: {
            ...meta(last),
            appearanceId,
            versionId: last.versionId,
            revision: last.revision + 1,
            blueprintJson: JSON.stringify(spec),
          },
        });
      }
      return { updated };
    },
    { timeout: 25000 }
  );
}
