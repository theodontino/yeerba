import {cleanText} from "./source-text";
import type { ParsedQuestionCandidate as Candidate } from "./paper-parser";
import { promptConcerns } from "./prompt-safety";
import type { IntakeLabel, IntakeNote } from "../contracts/question-intake";

// A bare answer line, a formula in the key, or water in the solution
// cannot justify calling a writing task a missing-species exercise.
export function hasReactionSkeleton(ask: string) {
  const s = cleanText(ask).normalize("NFKC");
  if (/电极反应|半反应|(?:正极|负极|阴极|阳极)的?反应|(?:只|仅)(?:需|须)?(?:填|配|补).{0,6}系数/.test(s))
    return false;
  if (/(?<!_)_{4,}\s*\d+[A-Z][^_。；\n]*[=→⟶]/u.test(s)) return false;
  return s.split(/[。；]/).some((sentence) => {
    const sides = sentence.split(/[=→⟶⇌]/);
    return sides.some(
      (right, i) =>
        i > 0 &&
        /[A-Z□]/.test(sides[i - 1]) &&
        /[A-Z□]/.test(right) &&
        /[+□]|配平|补全/.test(sides[i - 1] + right),
    );
  });
}

// Some worksheets keep chemical species in a drawing layer while
// leaving only the coefficients' blanks and operators in text.
export function missingEquationGlyphs(text: string) {
  return /[_＿]{2,}(?:\s*[+＋=＝→]\s*[_＿]{2,}){2,}/u.test(text);
}

// Evidence must be in the student's own request. A reaction written in a
// preceding worked example, or a blank in front of a formula, is insufficient.
export function writingTask(ask: string, choice = false) {
  const s = cleanText(ask).normalize("NFKC").replace(/\s+/gu, "");
  if (
    choice ||
    /(?:下列|以下).{0,35}(?:正确|错误|合理)的是|(?:填|选填)(?:字母|序号)|判断.{0,16}(?:正误|是否正确)/.test(s)
  )
    return "选择或判断";
  if (missingEquationGlyphs(s)) return "配平形式待核";
  if (/未配平/.test(s) && !/请配平|配平(?:下列|该|上述)|补全|写出.{0,16}方程式/.test(s)) return "";
  const write = /写出|书写|请写|列出|补全|完成|(?:方程式|反应式|离子式|电极反应)(?:为|是|:|_{2,})/.test(s);
  if (write && /(?:阴极|阳极|负极|正极|电极).{0,12}(?:反应|方程式)|半反应/.test(s)) return "电极反应式书写";
  if (/(?:填|补|补齐|补全|配|填写)(?:反应的|化学计量)?系数|仅缺系数|只填数字/.test(s)) return "系数配平";
  if (!write && !/配平|缺项|补齐|补出/.test(s)) return "";
  if (hasReactionSkeleton(ask)) {
    if (/(?:仅|只)给出.{0,8}微粒|微粒归位|判断.{0,8}反应物和生成物/.test(s)) return "给定微粒归位配平";
    if (
      /缺项|补(?:全|齐|充|出|上).{0,12}(?:物质|微粒|离子|反应物|生成物|化学式)|(?:^|[+→=：:])(?:□+|_{2,})(?:[+→=。;,]|$)/.test(
        s,
      )
    )
      return "缺项配平";
    if (/配平/.test(s)) return "方程式配平";
  }
  if (/离子(?:反应)?(?:方程式|式)/.test(s)) return "根据反应条件写离子方程式";
  if (/化学(?:反应)?方程式/.test(s)) return "由反应条件写化学方程式";
  return "";
}

// Also check older saved candidates, which may predate layout-aware parsing.
// Leave the original and all annotations intact until the teacher reviews them.
export function intakeContentIssue(
  q: Pick<Candidate, "stemText" | "options"> & { sharedStemText?: string | null },
) {
  const content = [q.sharedStemText, q.stemText, ...q.options].filter(Boolean).join("\n");
  const headings = new Set(
    [...content.matchAll(/^\s*【?\s*(练习|例题)\s*(\d+)\s*[-－—–]\s*(\d+)\s*(?:】|[：:])/gmu)]
      .map(([, kind, chapter, no]) => kind + chapter + "-" + no),
  );
  if (headings.size > 1) return "跨页题号不同，请核对分题位置：" + [...headings].join("、");
  if (
    /(?:【\s*(?:参考答案|答案|详解|解析)\s*】|^\s*(?:答案解析|参考答案|答案|解析)\s*(?:$|[:：]))/mu.test(content)
  )
    return "题面混入答案或解析区，请对照原件分离";
  if (q.options.length >= 2 && embeddedChoiceKey(q.stemText)) return "选择题已填答案，请分离后核对";
  // A blank before a comparison or a missing coefficient does not supply
  // an answer. Require an actual right-hand side before raising this doubt.
  if (/(?<!_)_{4,}[ \t]*\d*[A-Z\[][^\n。；，、_填]{1,90}[=＝→][ \t]*(?:\d+[ \t]*)?[A-Z\[]/u.test(content))
    return "作答横线后疑有现成答案，请对照原件分离答案";
  const concerns = promptConcerns([q.sharedStemText, q.stemText].join("\n"),q.options);
  if (concerns.blockers.includes("unsafe_student_text")) return "题面混入答案或解析区，请对照原件分离";
  if (concerns.empty.length) return "选项 "+concerns.empty.join("、")+" 只有标号，请核对原图";
  const starts = q.options.filter((s) => /^\s*A\s*[.．、|]/.test(s));
  if (starts.length > 1 || q.options.length > 10) return "多组选项合在一题，请重新拆题";
  return undefined;
}

export function embeddedChoiceKey(stem: string) {
  return /(?:的是|合理|错误|正确|不当|符合题意|不正确|不合理|不符合|不能实现|能实现|可行)\s*[（(]\s*([A-D]{1,4})\s*[)）]/.exec(
    stem,
  );
}

export function partsOf(text: string) {
  const hits = [...text.matchAll(/(?:^|[\n；。！？：])\s*([（(]\s*[1-9]\d?\s*[)）]|[①-⑳])(?=\s*\S)/gu)];
  const result: { part: string; text: string }[] = [];
  let parent = "";
  for (const [i, hit] of hits.entries()) {
    const n = hit[1].replace(/\s/g, "");
    const child = /^[①-⑳]$/.test(n);
    if (!child) parent = n;
    const part = child ? parent + n : n;
    result.push({ part, text: text.slice(hit.index! + hit[0].length, hits[i + 1]?.index).trim() });
  }
  // Keep the alternative statements and their exact punctuation with
  // “填序号”, rather than treating every choice as a separate ask.
  const grouped: typeof result = [];
  for (let i = 0; i < result.length; i++) {
    const p = result[i];
    const start = hits[i].index! + hits[i][0].length;
    if (!/[①-⑳]/.test(p.part) && /填(?:写)?序号|选择序号|选填序号/.test(p.text)) {
      while (
        result[i + 1]?.part.startsWith(p.part) &&
        result[i + 1].part !== p.part &&
        !/_{2,}|[？?]|写出|请计算|反应式为|方程式为/.test(result[i + 1].text)
      )
        i++;
      p.text = text.slice(start, hits[i + 1]?.index).trim();
    }
    grouped.push(p);
  }
  return grouped;
}

// A numbered list of observations or equations supplying one multiple-choice
// question isn't a set of separate answers. Keep its numbers in the source.
export function answerSections(q: Pick<Candidate, "stemText" | "options">) {
  const parts = partsOf(q.stemText);
  const whole = [{ part: "", text: q.stemText }];
  if (!parts.length) return whole;
  const choice = q.options.length >= 2 && /下列|说法|判断|选出|正确|错误/.test(q.stemText);
  if (
    choice &&
    parts.every((p) => /^[①-⑳]$/.test(p.part)) &&
    !parts.some((p) => /_{2,}|[？?]|写出|请填/.test(p.text))
  )
    return whole;
  const firstNumber = parts.findIndex(p => /^[（(]/.test(p.part));
  return parts.filter(({ part, text }, index) => {
    if (!text) return false;
    // Introductory process lists before the numbered questions stay in the stem.
    if (index < firstNumber && /^[①-⑳]$/.test(part) &&
        /(?:步骤|流程|工艺|过程).{0,8}(?:包括|如下|为)/.test(q.stemText.split("①")[0]) &&
        !/_{2,}|[？?]|写出|计算|说明|试填|填入/.test(text)) return false;
    const parent = parts.some((p) => p.part !== part && p.part.startsWith(part));
    return !parent || /_{2,}|[？?]|请写出|请计算/.test(text);
  });
}

export function answerNumbers(q: Pick<Candidate, "stemText" | "options">) {
  return [
    ...new Set(
      answerSections(q)
        .map((p) => p.part)
        .filter(Boolean),
    ),
  ];
}

export const textFor = (q: Candidate) =>
  [q.sharedStemText, q.stemText, ...q.options, q.answerText, q.analysisText].filter(Boolean).join("\n");
export const likelyFigure = (q: Candidate) =>
  Boolean(
    q.visualCount ||
      q.diagramRefs.length ||
      /如图|图示|下图|见图|流程图|图中|图所示|装置图|缺[失少]?图/.test(
        [q.sharedStemText, q.stemText, ...q.options].join(" "),
      ),
  );
// A teacher can still use the manual form without any model installed.
// Never mix these manual defaults into an assistant suggestion.
export function initialNote(q: Candidate, aliases: Map<string, string>, assisted = false): IntakeNote {
  const score = q.stemText.match(/^[^\n]{0,22}?[（(【]\s*(\d+(?:\.\d+)?)\s*分[】)）]/)?.[1];
  return {
    labels: assisted ? [] : manualDefaults(q, aliases),
    score: q.printedPoints && q.printedPoints>0 && q.printedPoints<=1000?q.printedPoints:score && Number(score) > 0 && Number(score) <= 1000 ? Number(score) : null,
    noPrerequisites: false, imageNotes: [], excluded: false, duplicate: null, relation: null,
  };
}

function manualDefaults(q: Candidate, aliases: Map<string, string>) {
  const labels: IntakeLabel[] = [];
  const stem = cleanText([q.sharedStemText, q.stemText].filter(Boolean).join("\n"));
  const add = (dimension: string, tag: string, evidence: string, part = "") => {
    tag = aliases.get(dimension + "\0" + tag) ?? tag;
    if (labels.length < 150 && !labels.some((l) => l.dimension === dimension && l.tag === tag && l.part === part))
      labels.push({ dimension, tag, evidence: evidence.slice(0, 120), part });
  };
  const type =
    q.options.length >= 2
      ? "选择题"
      : q.sectionTitle?.match(/多选题|单选题|选择题|实验题|推断题|填空题|解答题|计算题|简答题|综合题/)?.[0];
  if (type) add("question_type", type, q.sectionTitle || "选项");
  else if (/实验装置|实验探究|实验步骤/.test(stem)) add("question_type", "实验题", "实验设问");
  else if (/工艺流程|流程图/.test(stem)) add("question_type", "流程题", "流程设问");
  else if (/_{2,}|填空/.test(stem)) add("question_type", "填空题", "题面留空");
  if (q.options.length >= 2) add("response_format", "选择选项", q.options[0]);
  const sections = answerSections(q).map(({ part, text }) => ({ part, text: cleanText(text) }));
  for (const { part, text } of sections) {
    const hit = (d: string, t: string, pat: RegExp) => {
      const m = text.match(pat);
      if (m) add(d, t, m[0], part);
      return !!m;
    };
    const mark = (d: string, t: string) => add(d, t, text.trim(), part);
    const kind = writingTask(text, !part && q.options.length >= 2);
    const choice = kind === "选择或判断";
    const electrode = kind === "电极反应式书写";
    const ionic = !choice && !electrode && hit("response_format", "离子方程式", /离子(?:反应)?方程式/);
    if (electrode) {
      mark("response_format", "电极反应式");
      mark("exam_pattern", kind);
    }
    const balance =
      !choice && !/未\s*配平/.test(text) && hit("capability", "方程式配平", /(?<!未|不)配平|补齐系数|补全系数/);
    const redox = hit(
      "knowledge_point",
      "氧化还原反应",
      /氧化还原|氧化剂|还原剂|得失电子|电子转移|转移电子|氧化为|还原为/,
    );
    const skeleton = hasReactionSkeleton(text);
    const missing = kind === "缺项配平";
    if (missing) mark("exam_pattern", kind);
    // A request to balance an equation does not specify which kind of blank
    // the student faces. Keep the general task when no subtype is supported.
    if (balance && !missing && !electrode)
      mark("exam_pattern", kind === "系数配平" || kind === "给定微粒归位配平" ? kind : "方程式配平");
    if (ionic) {
      mark("knowledge_point", "离子反应");
      mark("capability", "离子方程式书写");
      mark("prerequisite_knowledge", "离子反应");
      mark("solution_method", "核对原子守恒与电荷守恒");
      if (!choice && !skeleton && !balance)
        mark(
          "exam_pattern",
          /足量|过量|少量/.test(text) ? "按用量判断产物并写离子方程式" : "根据反应条件写离子方程式",
        );
      mark("common_pitfall", "漏查电荷守恒");
    } else if (!choice && !electrode && hit("response_format", "化学方程式", /化学(?:反应)?方程式/)) {
      mark("capability", "化学方程式书写");
      if (!choice && !skeleton && !balance) mark("exam_pattern", "由反应条件写化学方程式");
    }
    if (balance || missing) {
      mark("solution_method", "按元素守恒配平");
      if (redox || /氧化还原/.test(stem)) {
        mark("solution_method", "先配电子得失再配原子");
        mark("prerequisite_knowledge", "化合价");
      }
    }
    if (balance && /(?:同一|同时).{0,10}(?:多种|两种)氧化剂/.test(text)) mark("exam_pattern", "同式多氧化剂配平");
    if (balance && /(?:同一|同时).{0,10}(?:多种|两种)还原剂/.test(text)) mark("exam_pattern", "同式多还原剂配平");
    if ((ionic || balance) && /酸性(?:溶液|条件|介质)|碱性(?:溶液|条件|介质)/.test(text)) {
      mark("exam_pattern", text.includes("酸性") ? "酸性介质下配平" : "碱性介质下配平");
    }
    if (hit("knowledge_point", "化合价", /化合价|价态/)) {
      if (/求|确定|判断|为|标出|多少/.test(text)) {
        mark("exam_pattern", "化合价判断");
        mark("capability", "化合价判断");
        mark("solution_method", "化合价代数和等于微粒电荷数");
      }
    }
    if (
      /(?:指出|判断|找出|写出|是|为|作|属于)[^。，；\n]{0,12}(?:氧化剂|还原剂)(?![。，；])|(?:氧化剂|还原剂)(?:的?微粒)?(?:是|为|有|[：:＿_]|分别|有哪些)/.test(
        text,
      )
    ) {
      mark("exam_pattern", "氧化剂与还原剂判断");
      mark("capability", "氧化还原角色判断");
      mark("solution_method", "比较反应前后化合价升降");
      mark("prerequisite_knowledge", "化合价");
    }
    if (hit("exam_pattern", "解释实验现象", /解释.{0,10}现象|现象.{0,10}原因/)) mark("capability", "原因解释");
    if (hit("capability", "原因解释", /为什么|说明理由|解释.{0,10}原因/)) mark("response_format", "文字解释");
    if (hit("capability", "现象描述", /描述.{0,12}现象|观察到.{0,9}现象/)) mark("response_format", "现象描述");
    hit("knowledge_point", "二氧化硫", /二氧化硫|SO[₂2](?![\d₀-₉])/);
    hit("knowledge_point", "氯及其化合物", /次氯酸|氯气|二氧化氯|NaClO|ClO[₂2]/);
    hit("knowledge_point", "铁及其化合物", /铁离子|亚铁|Fe[²³23]/);
    hit("knowledge_point", "物质的量", /物质的量/);
    hit("knowledge_point", "酸碱中和", /酸碱中和|中和反应/);
    hit("knowledge_point", "化学平衡", /化学平衡/);
    hit("knowledge_point", "元素周期律", /元素周期律/);
    hit("knowledge_point", "实验探究", /设计实验|实验探究/);
    if (/设计实验|评价.{0,6}方案/.test(text)) {
      mark("cognitive_level", "分析评价");
      mark("capability", "实验设计与评价");
      mark("exam_pattern", "实验方案设计与评价");
    } else if (ionic || balance || missing) mark("cognitive_level", "理解应用");
    if (/陌生情境|首次接触/.test(text)) mark("context_familiarity", "陌生情境");
    if (/综合运用|结合.{1,12}和.{1,12}分析/.test(text)) mark("integration", "综合");
    if (/【基础题】|【提高题】|【难题】/.test(text))
      mark("difficulty", text.match(/【(基础题|提高题|难题)】/)![1]);
  }
  return labels;
}
