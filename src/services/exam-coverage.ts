import type { ExamRow } from "@/lib/contracts/exam-research";
import type { ExamCoverageEvidence, ExamKnowledgeNode, ExamMaterial } from "@/lib/contracts/exam-coverage";
import { keyOf } from "@/lib/contracts/question-network";
import {
  parseTextbookLocator,
  textbookEditions,
  textbookResearchLocator,
} from "@/lib/contracts/teaching-documents";
import { explicitAliases, termKey } from "@/lib/question-bank/annotation-terms";
import { searchText } from "@/lib/question-bank/task-search";
import { prisma } from "@/lib/prisma";
import { examClassEvidence, mergeExamCoverage } from "./exam-coverage-classroom";

const topicDimension = "knowledge_point";
const patternDimension = "exam_pattern";
const activeClass = { deletedAt: null, semester: { deletedAt: null } } as const;
const materialKinds = new Set<string>(["outline", "lecture", "handout", "slides", "textbook"]);
const rank = { question: 4, tag: 3, title: 2, body: 1 } as const;
const blank = (value: string) =>
  !value.trim() || ["—", "待标注", "未标注", "未归类", "待归类", "考法待补"].includes(value.trim());
const unique = <T>(values: T[]) => [...new Set(values)];

export async function examClasses(): Promise<{ id: string; label: string }[]> {
  const classes = await prisma.class.findMany({
    where: activeClass,
    select: { id: true, name: true, code: true, semester: { select: { name: true } } },
    orderBy: [{ semester: { startDate: "desc" } }, { code: "asc" }],
  });
  return classes.map((c) => ({ id: c.id, label: `${c.semester.name} · ${c.name || c.code}` }));
}

function jsonArray(value: string): unknown[] {
  try {
    const decoded: unknown = JSON.parse(value);
    return Array.isArray(decoded) ? decoded : [];
  } catch {
    return [];
  }
}

const strings = (value: string) => jsonArray(value).filter((x): x is string => typeof x === "string");
const pair = (value: string) => {
  const parts = strings(value);
  return parts.length === 2 ? parts : [];
};
const normalize = (text: string) => searchText(text.normalize("NFKC"));

async function materialSections() {
  // Pick the latest revision before applying share state. An old shared revision cannot re-open revoked content.
  const sections = await prisma.$queryRaw<
    Array<{
      id: string;
      documentId: string;
      locator: string;
      title: string;
      documentTitle: string;
      kind: ExamMaterial["kind"];
      tagsJson: string;
      questionsJson: string;
      body: string;
    }>
  >`
    SELECT s.id, s.documentId, s.locator, r.title, r.tagsJson, r.questionsJson, r.body,
           d.title AS documentTitle, d.kind
    FROM TeachingSection s
    JOIN TeachingDocument d ON d.id = s.documentId
    JOIN TeachingSectionRevision r ON r.sectionId = s.id
      AND r.revision = (SELECT MAX(latest.revision) FROM TeachingSectionRevision latest WHERE latest.sectionId = s.id)
    WHERE r.status = 'shared'
    ORDER BY d.id, s.ordinal`;
  return sections.flatMap((s) => {
    if (!materialKinds.has(s.kind)) return [];
    const page = s.kind === "textbook" ? parseTextbookLocator(s.locator) : undefined;
    const toc = s.body
      .split(/\r?\n/u)
      .slice(0, 8)
      .some((line) => /^目\s*录[\s:：]*$/u.test(line.trim()));
    if (s.kind === "textbook" && (!page?.printedPage || toc)) return [];
    const ref = {
      title: s.documentTitle,
      kind: s.kind,
      ...(page
        ? { ...textbookResearchLocator(s.documentId, s.locator), edition: page.edition }
        : {
            locator: s.kind === "outline" ? s.title.replace(/^#\s*/, "") : s.locator,
            link:
              "/questions/library?" +
              new URLSearchParams({ teachingDocument: s.documentId, teachingSection: s.id }),
          }),
    };
    return [
      {
        ref,
        headings: [
          s.title,
          ...(page?.contents?.map((entry) => entry.title) ?? []),
          ...(!page ? [s.documentTitle] : []),
        ].map(normalize),
        body: normalize(s.body),
        tags: new Set(strings(s.tagsJson).map(normalize)),
        questions: jsonArray(s.questionsJson).flatMap((source) => {
          if (!source || typeof source !== "object" || !("questionId" in source) || !("versionId" in source))
            return [];
          return typeof source.questionId === "string" && typeof source.versionId === "string"
            ? [JSON.stringify([source.questionId, source.versionId])]
            : [];
        }),
      },
    ];
  });
}

const editions = Object.keys(textbookEditions);
function topMaterials(items: ExamMaterial[], limit: number) {
  const links = new Map<string, ExamMaterial>();
  for (const item of items) {
    const old = links.get(item.link);
    if (!old || rank[item.match] > rank[old.match]) links.set(item.link, item);
  }
  const sorted = [...links.values()].sort((a, b) => rank[b.match] - rank[a.match]);
  const outlines = sorted.filter((item) => item.kind === "outline").slice(0, 2);
  const representatives = editions.flatMap((edition) => sorted.find((item) => item.edition === edition) ?? []);
  // Reserve one representative page for each relevant edition, in addition to an available syllabus reference.
  const selected = [...new Set([...outlines, ...representatives, ...sorted])].slice(0, limit);
  const ordinary = selected
    .filter((item) => item.kind !== "textbook")
    .sort((a, b) => rank[b.match] - rank[a.match]);
  const books = selected
    .filter((item) => item.kind === "textbook")
    .sort(
      (a, b) =>
        editions.indexOf(a.edition ?? "") - editions.indexOf(b.edition ?? "") || rank[b.match] - rank[a.match]
    );
  return [...ordinary, ...books];
}

function materialLookup(sections: Awaited<ReturnType<typeof materialSections>>) {
  const exact = new Map<string, ExamMaterial[]>();
  const byTerm = new Map<string, ExamMaterial[]>();
  for (const { questions, ref } of sections) {
    for (const key of questions) {
      const group = exact.get(key) ?? [];
      group.push({ ...ref, match: "question" });
      exact.set(key, group);
    }
  }
  return (row: ExamRow, terms: string[]) => {
    const names = unique(terms.map(normalize).filter(Boolean));
    const matches = names.flatMap((name) => {
      const cached = byTerm.get(name);
      if (cached) return cached;
      const headingsAllowed = name.length >= 2 || /^\p{Script=Han}$/u.test(name);
      const found = topMaterials(
        sections.flatMap(({ ref, headings, body, tags }) => {
          const match = tags.has(name)
            ? "tag"
            : headingsAllowed && headings.some((heading) => heading.includes(name))
              ? "title"
              : name.length >= 2 && body.includes(name)
                ? "body"
                : undefined;
          return match ? [{ ...ref, match }] : [];
        }),
        10
      );
      byTerm.set(name, found);
      return found;
    });
    const q = JSON.stringify([row.questionId, row.versionId]);
    return topMaterials([...(exact.get(q) ?? []), ...matches], 6);
  };
}

function evidenceList(items: ExamCoverageEvidence[]) {
  const links = new Map<string, ExamCoverageEvidence>();
  for (const item of items) {
    const key = JSON.stringify([item.link, item.label]);
    const prior = links.get(key);
    links.set(key, prior ? { ...prior, modes: unique([...prior.modes, ...item.modes]) } : item);
  }
  return [...links.values()].sort((a, b) => b.date.localeCompare(a.date)).slice(0, 8);
}

export async function enrichExamRows(
  rows: ExamRow[],
  classId?: string,
  agent = false
): Promise<ExamKnowledgeNode[]> {
  const [concepts, relations, materials] = await Promise.all([
    prisma.questionConcept.findMany({
      where: { dimension: { in: [topicDimension, patternDimension, "prerequisite_knowledge"] } },
      select: { dimension: true, tag: true, definition: true, aliasesJson: true },
      orderBy: { revision: "desc" },
      distinct: ["dimension", "tag"],
    }),
    prisma.questionResearchLink.findMany({
      where: { kind: { in: ["parent", "requires"] } },
      select: { kind: true, leftKey: true, rightKey: true, active: true },
      orderBy: { revision: "desc" },
      distinct: ["kind", "leftKey", "rightKey"],
    }),
    rows.length ? materialSections() : [],
  ]);
  const defs = concepts.map(({ aliasesJson, ...concept }) => ({ ...concept, aliases: strings(aliasesJson) }));
  const aliases = explicitAliases(defs);
  const canonical = (dimension: string, name: string) => aliases.get(termKey(dimension, name)) ?? name.trim();
  const byKey = new Map(defs.map((d) => [keyOf(d), d]));
  const refs = new Map<string, typeof relations>();
  for (const link of relations) {
    if (!link.active) continue;
    const group = refs.get(link.leftKey) ?? [];
    group.push(link);
    refs.set(link.leftKey, group);
  }
  function describe(dimension: string, tag: string) {
    const key = keyOf({ dimension, tag });
    return { def: byKey.get(key), links: refs.get(key) ?? [] };
  }
  function names(dimension: string, tag: string) {
    const concept = describe(dimension, tag).def;
    return blank(tag)
      ? []
      : [tag, ...(concept?.aliases.filter((alias) => canonical(dimension, alias) === tag) ?? [])];
  }
  const topics = new Map<string, ExamRow[]>();
  const namedTopics = new Map<string, string[]>();
  const classroomTerms = new Map<string, string[]>();
  const materialsFor = materialLookup(materials);
  for (const row of rows) {
    const topic = canonical(topicDimension, row.topic);
    const pattern = canonical(patternDimension, row.pattern);
    const terms = names(topicDimension, topic);
    const group = topics.get(topic) ?? [];
    group.push(row);
    topics.set(topic, group);
    namedTopics.set(topic, terms);
    const patternTerms = names(patternDimension, pattern);
    if (row.role === "direct") {
      classroomTerms.set(topic, unique([...(classroomTerms.get(topic) ?? terms), ...patternTerms]));
    }
    row.materials = materialsFor(row, [...terms, ...patternTerms]);
  }
  const classroom = classId
    ? await examClassEvidence(classId, agent, rows, namedTopics, classroomTerms)
    : undefined;
  return [...topics]
    .map(([topic, group]) => {
      const { def, links } = describe(topicDimension, topic);
      const byPattern = new Map<string, { rowIds: string[]; positions: Set<string> }>();
      for (const row of group) {
        row.coverage = classroom?.coverage.get(JSON.stringify([row.questionId, row.versionId]));
        const pattern = canonical(patternDimension, row.pattern);
        const bucket = byPattern.get(pattern) ?? { rowIds: [], positions: new Set() };
        bucket.rowIds.push(row.id);
        bucket.positions.add(JSON.stringify([row.paperKey, row.appearanceId, row.part]));
        byPattern.set(pattern, bucket);
      }
      const coverage = mergeExamCoverage(
        group
          .filter((row) => row.role === "direct")
          .map((row) => classroom?.coverage.get(JSON.stringify([row.questionId, row.versionId])))
      );
      const parent = links.flatMap((link) => (link.kind === "parent" ? pair(link.rightKey).slice(1) : []))[0];
      const path = topic.split(/\s*[>›→]\s*/u);
      const prerequisites = links.flatMap((link) => (link.kind === "requires" ? pair(link.rightKey).slice(1) : []));
      const allPatternLinks = [...byPattern.keys()].flatMap((pattern) => describe(patternDimension, pattern).links);
      prerequisites.push(
        ...allPatternLinks.flatMap((link) => (link.kind === "requires" ? pair(link.rightKey).slice(1) : []))
      );
      return {
        topic,
        definition: def?.definition || undefined,
        aliases: names(topicDimension, topic).slice(1),
        parent:
          parent ?? group.find((r) => r.strand)?.strand ?? (path.length > 1 ? path.slice(0, -1).join(" > ") : null),
        prerequisites: unique(prerequisites),
        patterns: [...byPattern]
          .map(([name, { rowIds, positions }]) => ({ name, rowIds, count: positions.size }))
          .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name, "zh-CN")),
        materials: topMaterials(
          group.flatMap((row) => row.materials ?? []),
          8
        ),
        coverage: coverage && { ...coverage, evidence: evidenceList(coverage.evidence) },
        relatedClassroom: classroom && evidenceList(classroom.related.get(topic) ?? []),
      };
    })
    .sort((a, b) => a.topic.localeCompare(b.topic, "zh-CN"));
}
