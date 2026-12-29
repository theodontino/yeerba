import type { Term } from "../contracts/question-network";

export type TeachingTerm = Term & { aliases: string[]; correctedFrom: string[]; definition: string };

// These words guide a proposal. They never create concepts or mark a question
// on their own. Separate the conditions of the task from its requested output.
export const redoxPatterns = {
  给定微粒归位配平: "已列出全部微粒，要判断左右位置并配平，包括题目给出的介质和水",
  系数配平: "反应物和生成物位置已定，只缺系数",
  缺项配平: "已给待配反应骨架，仍须自行补出缺失的物种。排除从情境起式、写电极反应和只填系数",
  根据反应条件写离子方程式: "从给定条件起式，独立写完整离子方程式。按介质补氢氧属于方法",
  由反应条件写化学方程式: "从给定条件起式，独立写完整化学方程式",
  电极反应式书写: "写出单个电极上的半反应，包括电子。区分电池总反应",
  介质推断: "酸碱条件未明示，需要从前序反应或其他信息推出",
  推断副产物: "需自行推断未给出的副产物，题面明示该产物则不选",
  同式多氧化剂配平: "一个待配平反应内同时有多种氧化剂，不能按多步累计",
  同式多还原剂配平: "一个待配平反应内同时有多种还原剂，不能按多步累计",
  难溶物参与氧化还原: "离子式中难溶物保留整体且参与变价，排除单纯沉淀",
  多步反应归总: "消去中间微粒写总式",
  分步判剂: "逐步识别起氧化或还原作用的微粒，区分净反应",
  氧化剂与还原剂判断: "设问要求判剂，背景中提及某剂不算",
  电子转移计算: "由变价和计量关系确定电子转移量",
  氧化性还原性比较: "比较或排序氧化性或还原性",
  单线桥表示电子转移: "要求画单线桥",
  双线桥表示电子转移: "要求画双线桥",
  实验假设辨析: "提出或辨析能解释相同现象的不同假设",
};

const common: Record<string, string[]> = {
  knowledge_point: ["氧化还原反应", "离子反应", "化合价", "沉淀反应", "物质的量", "实验探究"],
  solution_method: [
    "比较反应前后化合价升降",
    "先配电子得失再配原子",
    "核对原子守恒与电荷守恒",
    "按介质补氢氧",
    "消去循环中间物",
    "难溶物保留化学式",
  ],
  response_format: [
    "离子方程式",
    "化学方程式",
    "电极反应式",
    "选择选项",
    "配平系数填写",
    "文字解释",
    "微粒符号",
    "数值",
    "仪器名称",
  ],
  capability: [
    "离子方程式书写",
    "化学方程式书写",
    "方程式配平",
    "氧化还原角色判断",
    "实验设计与评价",
    "原因解释",
  ],
};

// V1 is a vocabulary for proposals. A spelling can map to a preferred
// name only within its dimension. Do not relabel saved teacher work.
export const intakeVariants: Record<string, Record<string, string[]>> = {
  exam_pattern: {
    缺项配平: ["补全方程式并配平", "补微粒配平"],
    选项正误判断: ["选项正误辨析", "选项正误判别", "正误判断型选择", "选项正确性判断"],
    说法正误判断: ["命题正误判断", "说法正误辨析", "叙述正误判断", "叙述正误辨析"],
    离子方程式正误判断: ["离子方程式正误辨析", "离子方程式书写正误判断"],
    化学方程式正误判断: ["化学方程式正误辨析"],
    电极反应式正误判断: ["电极反应式正误辨析"],
    电离方程式正误判断: ["电离方程式正误辨析"],
    离子共存判断: ["判断离子能否共存", "离子能否大量共存判断"],
    电解质判断: ["电解质与非电解质判断", "判断是否为电解质"],
    导电性判断: ["导电性正误判断"],
    化合价判断: ["元素化合价推算", "化合价推算"],
    化合价变化判断: ["元素化合价变化判断"],
    气体摩尔体积适用条件判断: ["气体摩尔体积适用条件辨析"],
    阿伏加德罗常数正误判断: ["阿伏加德罗常数正误辨析"],
    微粒数目计算: ["粒子数目计算", "微粒数计算"],
    物质分类辨析: ["物质类别判断", "物质分类判断"],
    性质与用途对应判断: ["性质与用途对应关系判断", "性质与用途对应辨析", "物质性质与用途对应判断"],
    一步转化可行性判断: ["一步转化能否实现", "一步转化判断"],
    实验方案评价: ["实验方案正误辨析", "实验方案合理性评价"],
    实验方案设计: ["设计实验方案"],
    实验结论正误判断: ["实验结论正误辨析"],
    实验装置正误判断: ["实验装置正误辨析"],
    实验步骤补充: ["实验方案步骤补充", "补充实验步骤"],
    除杂试剂选择: ["选择除杂试剂"],
    工艺条件目的分析: ["分析工艺条件的目的"],
    化学平衡状态标志判断: ["平衡状态标志判断"],
    图像趋势原因解释: ["图像趋势解释"],
    图像转折点含义判断: ["图像转折点意义判断"],
  },
  solution_method: {
    逐项分析排除: ["逐项判断排除", "逐项排除法", "逐项辨析排除", "逐项分析排除法", "逐项判断并排除"],
    逐项核对选项: ["逐项判断选项正误", "逐项分析选项正误", "逐项辨析选项", "选项逐项排查"],
    由质量求物质的量: ["由质量换算物质的量", "按n=m/M换算物质的量", "用n=m/M换算物质的量", "由质量除以摩尔质量求物质的量"],
    由气体体积求物质的量: ["由气体体积换算物质的量"],
    核对原子守恒: ["检查原子守恒"],
    电子守恒计算: ["根据电子守恒计算"],
    控制变量对照分析: ["控制变量对比分析"],
    核对气体摩尔体积的适用条件: ["检查气体摩尔体积适用条件"],
  },
  capability: {
    图表信息提取: ["图表信息读取"],
    图像信息提取: ["图像信息读取"],
    图像数据解读: ["图像数据判读"],
    信息提取与迁移: ["提取信息并迁移"],
    离子方程式正误判断: ["离子方程式正误辨析"],
  },
  knowledge_point: {
    元素周期律: ["周期律"],
    物质的量浓度: ["溶质的物质的量浓度"],
    一定物质的量浓度溶液的配制: ["一定物质的量浓度溶液配制", "配制一定物质的量浓度溶液"],
    氧化还原滴定: ["氧化还原滴定法"],
    电解质: ["电解质概念"],
  },
};

export const intakeStandard = Object.fromEntries(
  [...new Set([...Object.keys(common), ...Object.keys(intakeVariants)])].map(d=>[
    d,[...new Set([...(common[d]??[]),...Object.keys(intakeVariants[d]??{})])],
  ]),
) as Record<string,string[]>;

export function termKey(dimension: string, name: string) {
  return dimension + "\0" + name.trim();
}

// Do not infer equivalence from a previous correction. A teacher may have
// changed the concept, not just its spelling. Ambiguous aliases stay unresolved.
export function explicitAliases(terms: Pick<TeachingTerm, "dimension" | "tag" | "aliases">[]) {
  const exact = new Set(terms.map((t) => termKey(t.dimension, t.tag)));
  const aliases = new Map<string, string>();
  const blocked = new Set<string>();
  for (const { tag, dimension, aliases: names } of terms) {
    for (const name of names) {
      const key = termKey(dimension, name);
      if (exact.has(key) || blocked.has(key)) continue;
      if (aliases.has(key) && aliases.get(key) !== tag) {
        aliases.delete(key);
        blocked.add(key);
      } else aliases.set(key, tag);
    }
  }
  return aliases;
}

export function intakeAliases(terms: Pick<TeachingTerm, "dimension" | "tag" | "aliases">[]) {
  const aliases = explicitAliases(terms);
  // Exact names and ambiguous teacher aliases must never be overwritten.
  const reserved = new Set(terms.flatMap(t => [t.tag, ...t.aliases].map(s=>termKey(t.dimension,s))));
  for (const [dimension, entries] of Object.entries(intakeVariants)) {
    for (const [name, synonyms] of Object.entries(entries)) {
      const key = termKey(dimension,name);
      const target = aliases.get(key) ?? name;
      if (reserved.has(key) && !aliases.has(key) && !terms.some(t=>t.dimension===dimension && t.tag===name)) continue;
      for (const synonym of synonyms) {
        const alt = termKey(dimension,synonym);
        if(!reserved.has(alt)) aliases.set(alt,target);
      }
    }
  }
  return aliases;
}

export function vocabularyFor(text: string, terms: TeachingTerm[], aliases: Map<string, string>) {
  const normalize = (s: string) => s.normalize("NFKC").replace(/\s+/g, "");
  const source = normalize(text);
  const grams = new Set(bigrams(source));
  function bigrams(s: string) {
    return Array.from({ length: Math.max(0, s.length - 1) }, (_, i) => s.slice(i, i + 2));
  }
  function score(s: string) {
    const name = normalize(s);
    return !name ? 0 : source.includes(name) ? 100 : bigrams(name).filter((p) => grams.has(p)).length;
  }
  const canonical = (d: string, name: string) => aliases.get(termKey(d, name)) ?? name;
  const base = Object.fromEntries(
    Object.entries(intakeStandard).map(([d, tags]) => [d, [...new Set(tags.map((t) => canonical(d, t)))]]),
  );
  const redox = /氧化|还原|配平|化合价|变价|电子|电极|半反应|离子方程式|化学方程式|猜测|假设|ClO|MnO|H2O2|Fe[23]/.test(source);
  const patterns = redox
    ? Object.entries(redoxPatterns).map(([name, rule]) => [canonical("exam_pattern", name), rule])
    : [];
  const ranked = terms
    .map((t) => ({
      term: t,
      score: Math.max(
        score(t.tag),
        ...t.aliases.map(score),
        ...t.correctedFrom.map(score),
        Math.min(4, score(t.definition.slice(0, 96))) / 2,
      ),
    }))
    .filter((v) => v.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, 32);
  const teacher = ranked.map(({ term: t }) => [
    t.dimension,
    t.tag,
    t.aliases.filter((a) => canonical(t.dimension, a) === t.tag).slice(0, 4),
    t.definition.slice(0, 96),
  ]);
  return { teacher, base, patterns };
}
