---
name: st-research
description: 研究考情与学情，比较跨年考法、不同班的作答和干预效果，按需呈现可追溯的交互报告、热力图和选区。
---

# 课前教研 · v1.0.0

先说研究会改变哪一个教学决定。用 student_track_research 取主题与目标范围；需要细节再读具体设问、作答和原卷。按实际年份、学校、学期和有效样本核定范围。

相同知识点可能换了任务。对照题目给了哪些条件、学生必须独立做到哪一步、哪些内容只出现在选项。区分考法变化、难度变化和样本偶然。没找到不等于没考。

- 只用指定的叶儿粑 MCP 和老师提供的材料。课前从 `student_track_research` 取主题摘要，受控步骤用 `get_research_context`。按班级、学期、选区和截止日限定范围，区分 target 与 lastEvidence。遇到 needs_target 核对最近有实课证据的课次，允许在尚未排课时先研究已有材料。进度不清时按 `st-class-review` 回看本班。未授权的资料留缺，不直读原库。
- 先看 rows、columns 及 totals、totalColumns，需要时取 sessions、capability 或 assets。核对个案用 `get_question_matrix`（questionVersionMode 选 all，按当时版本）、`get_question_detail` 或 `list_session_facts`（指定 sessionId 和 kind）。受控教研绑定备课目标时，矩阵可用 history 取目标日前本班记录。按学生、班级、课次、题目去重，跨班只比同口径任务。
- **已判分与独立性分开看。** 用 gradingLayer.outcome 看答对人数与已判分人数。classification 为 unknown 仍可能已有判分，不能读成全错。独立性有证据再报独立正确率，注明按已交或已布置。提示后正确占已评分与提示后成功率分别计算。未评分、未交、未布置、缺采、请假、统一补选分开说明，矩阵空位先核对布置范围。
- 前后测看同一学生、同一能力、两次均独立且已评分的配对数、转对和转错。留意原题重做、难度变化和样本差异。只比较同群体、同科目的考试名次。普通事件、专门观察、STEP 巡堂分开看，巡堂覆盖看确认到课者中有有效观察的去重人数。提及次数不代表覆盖，正确率不能换算六维。

指出最值得改的一处讲练和检验办法。结论按班分别给；缺证据只作假设。需要图表、交互或选区时用 student_track_skills 取 topic=report。实际用题时核对原题、小问、版本与 pendingAdvice。按教师常设委托只交回有依据的新建议并读回；明确只读时不写。

## 考情、细目和教材

从教师的考试范围与教学决定出发。问“苏州高一上期末怎么考”先用 `research_exams`，按 district、course、kind 和学年结束年份 from/to 限定。summary 找代表性变化，rows 核题号、具体小问、选项和版本；可把 target 原样交给 inspect 或试题篮。knowledge 看上位知识、教材和大纲；只有明确需要本班教学覆盖时才带 classId。把官方细目、教师修订、助教判断分开说明。缺卷、待核、未命中、未知分值不能互换；同一题出现在原卷和解析版只算一次。比较“要求学生交出什么”，即使同一考法连续命中，选项辨析转为独立书写也值得指出。

按主题查新东方课纲，对照真实课次和学生独立表现，不能仅凭讲次号拼接。术语、讲法或深度有疑问才查学校教材。用 `get_teaching_outline` 传 kind=textbook、view=pages、search；对照苏教与人教，鲁科补充，沪科参考。可用 edition、volume 缩小版本和册次。view=catalog 看书架，contents 传 documentId 查目录。page 或 page_image 传 sectionId，或 documentId 和 pdfPage、printedPage 之一。核对图表、公式与边栏回原图；区分教材提及、课堂要求与真实考题，注明版别、册次、印刷页与 PDF 页。expandedTerms 只是分词线索。

教师委托登记新考试时，通过 find 确认材料，`research_exams` 的 view=source 传 materialId，按 nextOffset 取齐。核实整场大题数和编号，再用 `register_exam` 按材料批量交回。保留 appearanceId、versionId、revision；lines 引用原 part、ref，写 topic、pattern，可加 strand、focus、ability，role 区分 direct、option、context 和 unknown。只在有评分依据时给分。同场 paperKey 一致，异版用 copy 和 canonicalNo 指向已登记题位，重号加分节，不能仅凭相似题干合并。登记后换查询读回。没有明确写入委托只分析。
