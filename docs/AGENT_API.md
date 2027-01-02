# 叶儿粑助教业务接口

## 用题回馈

实际用题后按教师常设委托复核并交回增量，明确只读除外。inspect 和 read_annotation_batch 的 pendingAdvice 是当前版本待审建议。使用 submit_annotation_candidates 和 submit_question_relations，按回执和读回核实，不能代批。可见的待核题沿用 find 的访问范围。检索仅将能定位原文的待审标签用于建议匹配，不计入教师正式词表。跨题关系保留方向，任一端版本变化或不可见时不再推荐。

## 录题和选题

题目保存后即在统一题库。使用时核验，未核验或缺答案也能检索、进篮、组卷。先核题面、图和共用条件，缺哪项就说明哪项。定稿、确认收录由教师决定，不要求教师先去维护页逐题审批。

提前备课时用 `student_track_research` 带班级与 targetLesson。即使尚未排课，仍可查看 `previousLesson`。同一班级的实际记录、待审逐字稿线索（pending）和共同材料（sharedPlan）分开，目标不唯一时不代选。受控备课可以先研究，不借用旧课次预览新教案。有目标课次后再用 `plan_lesson`。在备课步骤用 previousSessionId 读本班上次逐字稿或矩阵。逐题看 correctRateByGraded 与 independentCorrectRate，后者没有独立证据时比率为空。

核对题图时用 `inspect` 原样带回 `target`。`canPreview` 为真时用 `tool=preview` 取题面图，`previewIndex` 按返回顺序说明图片归属。`canPreviewAnswer` 为真时可单独用 `tool=answer_preview` 读取已收录版本的答案与解析配图。无法预览时读 `previewReason` 和 `teacherPath`。候选仍需教师共享选题并允许裁图。学生原答图另按作答记录定位。以上读取均不接受调用者指定文件、整页或任意图片 ID。

有全库读取权时，find 的 matches 按设问计，questionCount 按独立题计。普通选题的 query_questions.searchText、research_question_bank.fullText、课前教研 assets 按后者统计。显式筛选、作答分析和具体班级的先备条件仍生效。

收件回执只说明拿到文件。按卷报告已保存题数、可检索情况和具体缺项。desk 的 received 是已保存题数，delivered 是已交回整理结果数。formalWrites 为 0 仅表示助教没有执行教师确认。换会话用 find 和 inspect 读回，选用时向 paper_draft.recommend 传原样 target。不要把检索命中的小问数当成整题数。

## 找题与接续

用 `student_track_intake` 的 `find` 查可访问的题目，`inspect` 带回该条 `target` 看原题。结果的 `questionId` 跨修订稳定，`versionId` 对应选用的内容。来源类型仅说明出处。助教选入待核题时用 `paper_draft.recommend` 传回 `target`，取用时会重查原卷授权。题面已归档与教师核验分开，`formalWrites:0` 表示没有替教师确认。

收题时 `desk` 的 `review` 可连同 `expected` 交回 `groups`。用 `context` 保存原文块，`members` 按卷内标识排序，`uses` 指定要带的材料，省略时带全组材料。`dependsOn` 只指向同组前问，保留条件和设问，不携带答案。独立题直接交稿。按题交付和批量操作说明见[收题技能](../skills/yeerba-batch-intake/SKILL.md)。

已知操作名时给 `student_track_catalog` 传 `name`。不确定入口时传 `task`，选择 `grading` 批改、`papers` 组卷、`intake` 收题、`annotations` 标注、`classroom` 课堂、`feedback` 反馈或 `research` 研究。只返回当前连接可见的对应操作。完整目录用于排查，日常工作无需先调用。操作会因权限、模式和资料状态而变化，以下兼容清单以当前目录为准。

内置分析默认停用。反馈由助教起草。助教应按计划的可用下一步读取证据并交回候选。模型准备的候选与教师委托的事实录入有不同权限，快速评分、出勤及正式逐题作答等写入必须有明确授权。


叶儿粑通过本机 HTTP 提供业务入口 `/api/agent/v1`。它把现有课后业务 Service 组织成外部 agent 可以发现和恢复的操作，不复制教学规则。OpenClaw 等工具只要能向本机回环地址发 JSON 请求，就可以使用同一入口；MCP、CLI、Skill 和定时触发可以在此之上另行包装。

仓库内的 `bin/st-agent.mjs` 提供 CLI 和 stdio MCP 包装。`node bin/st-agent.mjs catalog` 列出操作，`node bin/st-agent.mjs catalog get_plan` 返回单个操作的请求 Schema，`node bin/st-agent.mjs call < request.json` 执行操作，`node bin/st-agent.mjs mcp` 启动 MCP 服务器。通过 `npm link` 可把 CLI 安装为本机 `st-agent` 命令。MCP 提供通用目录与调用工具，也提供收题、教研等任务入口，均调用同一本机 API。可复用的课后流程说明见 `skills/student-track-after-class/SKILL.md`；定时启动由外部 agent 宿主配置。

按任务查目录时，组卷入口只列全库搜索、试卷草稿和单题详情。精细标注、学情查询分别在 annotations 和 research 下。单项操作以 requestSchema 为准。MCP 会省略内容与 requestSchema.properties 完全相同的 input，命令行仍保留原字段。

## 独立组卷

教师委托交回试卷时，在常规 MCP 中查询 `student_track_catalog` 的 `paper_draft` 契约，再通过 `student_track_call` 操作草稿。无需课次。每套试卷独立保存，返回的 `url` 相对于当前 叶儿粑 入口。仅教师可确认、收录和导出正式卷。

- `list` 用 `search` 查标题或题干，`read` 按 `draftId` 返回最新可见修订。可指定 `revision` 回看。教师关闭共享后，旧修订也不再向 Agent 开放。
- `create` 提交标题、题目与 `requestKey`。已收录原题只需固定的 `questionId` 与 `versionId`。摘问、改编须带对应来源和卷内内容。新题及选项须能独立作答。用不同来源的 `part` 描述跨卷组题依据，分别填写 `answer`、`analysis` 和只给老师看的 `note`。未核实事项和缺图会在草稿中提示。
- `patch` 只交回需要调整的题，使用最新 `expectedRevision` 和 `itemId`。定点修改用 `edit`，整题更换用 `replace`。插入和移动用 `insert`、`move` 加 `afterId`，卷首用 null。删除用 `remove`。同一请求重试复用原键。版本冲突时重新读取，保留教师的手改。

```json
{"operation":"paper_draft","action":"create","requestKey":"test-composition-01","title":"合成随堂练习","minutes":5,"items":[{"kind":"original","title":"元素分类","stem":"写出一种金属元素的符号。","points":1,"lines":1,"answer":"例如 Fe"}]}
```

## 试卷批量录入

MCP 使用 `student_track_intake`。本机桥接器用 multipart 上传指定文件，不让模型转写字节，也不让服务器读取任意本机路径。由当前助教以 self 自主录卷。教师在材料页交接时，指定助教首次调用 desk 时带一次性 ticket，后续不再携带。参数与示例见 [收题技能](../skills/st-question-bank/SKILL.md)。本机文件的上传、解析卷配对和去重分别报告，重复原件不会给新连接开放旧草稿。WCG 沿用原有文件暂存，不访问会话正文。

`desk` 的 `draft` 用 `regions` 定位原题，可用 `figures` 将带名称的原页局部框绑定到题干、选项或表格中的图片引用。`review` 返回实际引用和图框，`preview` 可对照原题和局部图。新收 Word 同时保留原段落和可用的分页预览。`paper` 传 `view=word` 查段落和嵌图，没有分页时按段号定位。原件仍限获准的交付连接。外层 revision 填 materialRevision，改题另用该题 questionRevision 填 params.revision。draft 可只给原图范围，或传自由正文、分段 blocks、选项与可选 points。proof 会按已保存版本生成一题或一个片段的学生打印校样。详见[录卷指南](../skills/st-question-bank/PAPER-AGENT.md)。

检索入口统一使用 `student_track_intake` 的 `find` 和 `inspect`。日常本机入口的 `get_question_collection` 带 query 时查询统一题库当前版本。结果按 origin 区分 bank、candidate、inbox。totals 和 matched 按三类记录分列，matches 表示命中的设问数。收录过的同一出处不重复展示，同卷不同拆法仍可能重叠。传回完整 target 查证当前题目，版本或权限变化须重新查找。普通助教只能查题，整卷共享或操作授权仍需另外满足。未开启题库检索的实例仍只返回教师明确共享的材料候选。

在教师授权的题源内由助教按需读原件和页图。用 status 查看进度，按已保存题目接续。

macOS 源码版正式入口由 `bin/st-local.mjs student-track` 启动，WorkBuddy 和 Codex 共用同一实例。支持 `student_track_scope` 在当前库确认学期、班级、课次和学生。宿主更换环境后须重新取范围和业务引用，不沿用其他实例的 ID。切换前后都不把教师确认口令写入 MCP 配置。

### 使用时核对共享候选

本机按大题一次交回标注和必要的试解，逐题保存。没有收到有效试解时可继续整理，只补缺少的内容。明确留空的设问留待使用时核对。状态中的 `review.pendingSolutions`、`review.drafts`、`review.withheld` 分别列出待解答、有草稿和有留空的题号。同一大题允许部分留空。预标注完成不代表答案可靠。

检索结果的 `qualityFlags` 可同时包含“答案暂缺”“目前仍不可靠”“需要复核”。候选按这些提示词也能检索。`matchScope=question` 表示只匹配到整题上下文，返回的小问用于定位，不能据此推断其考法。授权范围内缺图或待补也能查，既有教师排除、隐私和正式使用限制不变。原答案和本机 AI 建议严格分开，外部只取到原文与核对提示。

`student_track_intake` 的 `find` 省略 materialId 时映射到 `get_question_collection` 的 query，跨卷按具体设问返回精简命中。带 materialId 时沿用原有单卷入口。跨卷结果按命中依据排序，同分沿用题源顺序，继续翻页需带同一 query、结果中的 revision 和 nextOffset 对应的 offset。search 保留原有的卷名和备注查询语义。

`inspect` 将单条命中的 target 原样传给 `get_question_collection`。服务每次核对持久共享范围、题号、源版本、设问引用和小问号。临时上传权限不跨进程，撤回共享即停止读取。返回核对文本、答案归属、教师修订标记和教师端相对链接，原页及文件资产仍留在本机。来源改变需重新检索。

教师委托修正时，`suggest` 通过 `work_question_intake` 将意见存入来源材料的待核区。同一小问同一字段不覆盖既有意见。重复提交同一请求返回原回执。建议不改变原题、答案、教师标注、共享范围或收录状态，也不作为检索证据。教师在材料页查看或关闭意见。

## 启用

入口默认关闭。运行 叶儿粑 的进程必须设置：

```text
STUDENT_TRACK_AGENT_ENABLED=1
STUDENT_TRACK_AGENT_TOKEN=<至少 32 字符的随机值>
```

重启进程后，agent 使用 `Authorization: Bearer <token>` 请求 `http://127.0.0.1:3000/api/agent/v1`。Token 只能放在请求头，不写入 URL、任务正文、日志或仓库。`GET` 返回当前能力目录；`POST` 接收一个 JSON 操作，且必须附 `X-ST-Agent-Data-Disclosure: acknowledged`。调用方在首次业务请求前应向教师说明：返回的学生资料或草案原文可能进入 agent 配置的外部模型，并可能离开本机；该请求头是调用方已完成说明的声明，并不证明教师实际看到了提示。缺失时业务请求被拒绝。接口仅在原有回环来源检查之后运行，不能作为公网接口部署。关闭入口只需移除启用变量或设置为 `0`，网页工作流继续使用原有 Service。

这个 Token 授权的是当前本机 Agent 入口的全部列出操作。配置它等于把相应课后事实、学生范围和反馈草稿委托给持有 Token 的本地 agent。当前网页的其他本地 API 仍沿用原有单机信任边界，Token 不是对整个 叶儿粑 的账户隔离。

CLI/MCP 从环境变量读取 `STUDENT_TRACK_AGENT_TOKEN`；可用 `STUDENT_TRACK_AGENT_URL` 指定本机回环的同一路径。调用业务操作前，宿主还须在完成上述教师说明后设置 `STUDENT_TRACK_AGENT_DATA_DISCLOSURE_ACKNOWLEDGED=1`。这个环境变量仅表示调用方已完成说明，不取代扫描或生成等操作要求的教师授权字段。正文通过 stdin 传入 CLI，不放在命令行参数。

## 操作

先 `GET` 能力目录，以返回的产品版本、操作名、`requestSchema` JSON Schema、状态含义、错误码及恢复提示为准。调用方可以直接用 `requestSchema` 构造和校验 `POST` 输入。当前操作如下：

| 操作 | 必填输入 | 结果和下一步 |
|---|---|---|
| `list_semesters` | 无 | 可用学期与班级 ID；再调用 `list_work`。 |
| `get_semester` | `semesterId` | 学期信息及班级、正常课、检查点和在读人数。 |
| `get_class` | `classId` | 班级资料、归属学期、人数和课次数，以及资料修改指纹。 |
| `list_class_groups` | `semesterId` | 分页读取班级组名称、成员班级数和共同讲次数。 |
| `get_class_group` | `groupId` | 读取班级组成员及共同讲次摘要。 |
| `get_group_lesson` | `lessonId` | 按需读取一讲的公共材料、确认状态与真实课次关联。 |
| `create_class_group` | `requestKey`, `semesterId`, `group` | 以完整班级列表、名称和进度基准班建立组；同键同内容重试返回原组。 |
| `update_class_group` | `groupId`, `expectedUpdatedAt`, `group` | 用完整成员列表修改组名、成员和进度基准班；须先读取组的修订时间。 |
| `delete_empty_class_group` | `groupId`, `expectedUpdatedAt` | 创建并校验数据库备份后，只删除没有共同讲次且未变化的班级组。 |
| `create_group_lesson` | `groupId`, `requestKey`, `lesson` | 建立一讲共同课草稿；空材料时沿用同号学期材料库，重试保持同一讲。 |
| `update_group_lesson` | `lessonId`, `expectedUpdatedAt`, `changes` | 修改标题、讲次序号或材料草稿；已关联真实课次后不能改序号。 |
| `confirm_group_lesson` | `lessonId`, `expectedUpdatedAt` | 将非空材料草稿确认为可复用的不可变修订；同稿重试返回原修订。 |
| `reapply_group_lesson_material` | `lessonId`, `expectedUpdatedAt`, `replaceExisting` | 将学期材料库中同号材料重新套用到当前草稿；已有内容时明确传 `true`，同内容重试不重复写入。 |
| `delete_unconfirmed_group_lesson` | `lessonId`, `expectedUpdatedAt` | 创建并校验数据库备份后，只删除没有真实课次关联和确认修订的误建草稿。 |
| `get_session_group_progress` | `sessionId` | 按需读取课次当前或历史共同进度，并返回关联指纹。 |
| `set_session_group_progress` | `sessionId`, `groupLessonId`, `expectedLinkFingerprint` | 将课次关联到允许的共同讲次、在原历史组内调整，或传 `null` 解除；解除前创建并校验备份。 |
| `set_group_lesson_link_details` | `lessonId`, `expectedLinkFingerprint`, `link` | 明确保存真实课次的同步状态、差异说明和可比较性；同值重试不重复写入。 |
| `list_classes` | `semesterId` | 当前学期班级、人数和课次数；可用 `limit`、`cursor` 分页。 |
| `list_students` | `semesterId` | 在读学生的档案与班级归属；可用 `classId`、`scope: "all"`、`limit`、`cursor` 筛选分页。 |
| `get_student` | `semesterId`, `studentId` | 学生档案、当前学期归属与标签；正文和历史另按需查询。 |
| `get_student_metric_history` | `semesterId`, `studentId` | 分页读取该学期已有课次的评分修改历史；不把无课次的旧记录猜测归入学期。 |
| `get_script_library` | `semesterId` | 读取学期公共材料库和可选课次的推荐讲次。 |
| `get_transcript_workspace` | `sessionId` | 读取当前课次的逐字稿事实、草案和所选草案指纹。 |
| `analyze_transcript` | `sessionId`, `rawText`, `chunks`, `teacherAcknowledgedExternalProcessing: true` | 助教按分块原文提交候选并保留证据。只有启用备用模型时才可省略分块。 |
| `save_transcript_edits` | `sessionId`, `draftId`, `edits` | 用完整候选列表修订待复核逐字稿，采用现有内容并发保护。 |
| `review_transcript_draft` | `draftId`, `action`, `expectedFingerprint` | 根据原文与候选复核确认或拒绝；指纹变化时须重新读取。 |
| `get_teaching_summary` | `request` | 读取实时事实及仍有效的内部教学总结缓存。 |
| `generate_teaching_summary` | `request`, `teacherAcknowledgedExternalProcessing: true` | 仅在教师启用备用模型时可用。根据现有规则生成或复用教师内部教学解读。 |
| `create_semester` | `requestKey`, `name`, `startDate`, `endDate` | 建立学期；同一键和内容的重试返回原学期，不同内容返回冲突。 |
| `create_class` | `requestKey`, `semesterId`, `code` | 在学期内建立班级；可附 `name`，同键重试保持幂等。 |
| `create_student` | `requestKey`, `semesterId`, `classId`, `studentNumber`, `name`, `gender` | 原子建立跨学期学生档案及本学期班级归属；`studentNumber` 是业务学号，`gender` 为男、女或未知。 |
| `preview_student_roster_import` | `semesterId`, `rows` | 预览整批名单将新增的班级和学生、档案更新、转班及恢复在读，不写入数据；返回名单与当前状态指纹。 |
| `commit_student_roster_import` | `semesterId`, `rows`, 两个预览指纹, `teacherConfirmedPreview: true` | 教师确认预览后原子导入；名单或现有学生状态变化时拒绝旧预览，相同结果重试不重复创建。 |
| `update_semester` | `semesterId`, `expectedProfileFingerprint`, `changes` | 修改学期名称或起止日期，须先 `get_semester` 读取资料指纹。 |
| `update_class` | `classId`, `expectedProfileFingerprint`, `changes` | 修改班级编号或名称，须先 `get_class` 读取资料指纹。 |
| `update_student` | `semesterId`, `studentId`, `expectedUpdatedAt`, `changes` | 修改学生全局档案的姓名、业务学号或性别，须先 `get_student` 读取修订时间。 |
| `set_student_labels` | `semesterId`, `studentId`, `expectedUpdatedAt`, `labelNames` | 用完整标签名列表替换学生标签；空列表清空，须先 `get_student` 读取修订时间。 |
| `list_recycle_bin` | 无 | 查询 30 天回收站中的班级和学期。 |
| `preview_recycle_scope` | `kind`, `scopeId` | 读取班级或学期回收影响及 `impactFingerprint`。 |
| `recycle_scope` | `kind`, `scopeId`, `expectedImpactFingerprint` | 影响未变化时移入 30 天回收站；重复调用返回 `duplicate: true`。 |
| `restore_scope` | `kind`, `scopeId` | 在恢复期内恢复班级或学期；班级所属学期仍在回收站时须先恢复学期。 |
| `transfer_student` | `semesterId`, `studentId`, `classId`, `expectedClassId` | 只转移已有的本学期归属；当前班级已变化则要求重读。 |
| `set_student_roster_status` | `semesterId`, `studentId`, `status`, `expectedStatusEffectiveAt` | 将名单状态改为 `ACTIVE` 或 `INACTIVE`；使用读取时的状态生效时间防止旧状态覆盖。 |
| `list_sessions` | `semesterId` | 正常课与检查点；可用 `classId`、`type`、`limit`、`cursor` 筛选分页。 |
| `get_session` | `sessionId` | 课次结构、指标配置、共同课关联和事实条数，不返回事实正文。 |
| `preview_session_creation` | `semesterId` | 建课前的班级组进度选项；可用 `classId`、`date`。 |
| `create_session` | `semesterId`, `requestKey` | 按预览后的选择原子建立课次及初始名单；可用 `classId`、`date`、`groupProgressIntent`、`commonMaterialLessonNumber`、`config`。同一键重复请求返回原课次，内容不同则拒绝。 |
| `list_session_facts` | `sessionId`, `kind` | 分页读取已确认的 `scores`、`attendance`、`events` 或 `communications`；事件原文只在 `includeRawText: true` 时返回。 |
| `submit_quick_scores` | `sessionId`, `scores` | 原子写入评分、课堂备注和可选考勤；相同内容重试返回 `duplicate: true`，不会新增评分历史。 |
| `set_attendance` | `sessionId`, `updates` | 更新至少一名学生的考勤和衍生 D；相同内容重试返回 `duplicate: true`。 |
| `get_checkpoint_assessments` | `sessionId` | 分页读取检查点名单、原始成绩、状态和换算 A；需要历史时传 `includeHistory: true`。 |
| `save_checkpoint_assessments` | `sessionId`, `results` | 批量写入检查点原始成绩或未收集、缺考状态，由原有 Service 换算 A；相同内容重试返回 `duplicate: true`。 |
| `update_session_configuration` | `sessionId`, `expectedConfigFingerprint`, `config` | 修改课次类型、标签或指标配置，须先 `get_session` 读取配置指纹；已有事实和共同课绑定仍限制改类型。 |
| `list_drafts` | 无 | 按状态、学期、班级分页读取草案摘要；不包含原文，逐字稿草案走独立流程。 |
| `parse_classroom_text` | `sessionCode`, `rawText`, `requestKey`, `parsedResult`, `teacherAcknowledgedExternalProcessing: true` | 普通口述提交原文和结构化候选，STEP 结构化原文按原协议导入，仅保存待审稿。 |
| `get_draft` | `draftId` | 按需返回单份草案原文、结构化结果和内容指纹。 |
| `review_draft` | `draftId`, `action`, `expectedFingerprint` | 仅处理仍待复核、内容指纹未变化的草案；确认可附 `edits`，拒绝不得附修改。处理后先重读状态再决定后续动作。 |
| `list_observations` | 无 | 按学期、班级、学生或状态分页读取教师沟通观察及其已确认的来源证据。 |
| `get_observation` | `observationId` | 读取单条观察的证据、状态和 `statusChangedAt` 修订时间。 |
| `set_observation_status` | `observationId`, `status`, `expectedStatusChangedAt` | 仅在观察仍为读取时的修订时改为 `new`、`read`、`deferred`、`handled` 或 `ignored`；同状态重复请求返回 `duplicate: true`。 |
| `list_teacher_tasks` | 无 | 默认读取待办；可用 `semesterId`、`classId`、`status`、`limit`、`cursor` 筛选分页。 |
| `get_teacher_task` | `taskId` | 任务详情与 `updatedAt` 修订时间。 |
| `set_teacher_task_status` | `taskId`, `status`, `expectedUpdatedAt` | 在任务仍为所读修订时改为 `pending`、`completed` 或 `cancelled`；同状态重复请求返回 `duplicate: true`。 |
| `list_work` | `semesterId` | 最近的正常课、材料运行、计划状态及建议下一步；可选 `classId`、`sessionCode`、`limit`。 |
| `prepare_intake` | `sessionCode`, `source` | 从 `inbox` 或 `existing_facts` 准备材料运行；扫描收件箱时还需 `teacherAcknowledgedExternalProcessing: true`，可用 `runId` 重读或追加同课次运行。 |
| `get_intake` | `runId` | 材料状态、异常 ID/代码、已确认的反馈对象范围。 |
| `confirm_intake` | `runId`, `studentIds` | 仅在运行没有任何异常时，确认事实和明确指定的 ACTIVE 学生范围；相同范围的重复调用返回原状态，换范围拒绝。 |
| `create_plan` | `runId`, `requestKey`, `type`, `outputRequirement`, `generationApproach` | 从已确认运行建立或复用计划。`requestKey` 在重试时保持不变。 |
| `list_plans` | 无 | 按学期、班级、课次、学生、日期、状态、归档状态和类型分页查找计划摘要；不返回正文。 |
| `get_plan` | `planId` | 当前生成进度、各条目状态及下一步；需要可复核正文时附 `includeText: true`，轮询时默认不传正文。 |
| `update_plan_draft` | `planId`, `patch.expectedPlanRevision` | 生成前按计划修订号修改反馈范围、要求或生成设置；生成开始后冻结，不原位改动。 |
| `rename_plan` | `planId`, `expectedPlanRevision`, `displayName` | 按修订号重命名计划；同名重复请求返回 `duplicate: true`。 |
| `clone_plan_draft` | `planId`, `requestKey`, `expectedPlanRevision` | 按源计划的冻结事实和设置建立修正草稿，不复制正文、批准或导出；同键重试返回原草稿。 |
| `archive_plan` | `planId`, `expectedUpdatedAt` | 从活动历史隐藏计划，保留已生成、批准和导出记录；同状态重试不重复写入。 |
| `unarchive_plan` | `planId`, `expectedUpdatedAt` | 将归档计划恢复到活动历史；同状态重试不重复写入。 |
| `get_plan_item` | `itemId` | 按需读取单条反馈的正文、证据、结构、审核结果和 `itemRevision`，供 Agent 组织复核。 |
| `get_wcg_draft_package` | `planId` | 仅 Full 版从教师已批准个人反馈生成现有 WCG no-send 草稿包；可限定 `itemIds`，不发送。 |
| `prepare_wecom_prefill` | `planId` | 仅核验 叶儿粑 草稿包就绪状态（`packageStatus`: `package_ready`/`blocked_unapproved`/`blocked_empty_text`），不把草稿就绪冒充为 WCG 已填入（`prefillStatus: "unknown"`、`deliveryStatus: "unknown"`）；未批准或空稿返回可复制手工文案兜底，绝不伪造批准。 |
| `list_confirmed_preferences` | `studentIds` 或 `classIds` | 只读查询已确认的 `CommunicationPreference` 与 `TeachingMemory`（不返回未确认候选或已回收范围）。 |
| `edit_plan_item` | `itemId`, `patch.expectedItemRevision` | 在条目仍为所读修订且未受 `teacher_edited` 保护时修改正文或结构并重新核验；不修改已批准、已导出的原文。结果须重读审核状态。 |
| `ingest_source_material` | `title`, `mimeType`, `contentBase64` | 录入真实试卷或图片原件（Base64，禁止占位符顶替），自动去重并解析题号定位，不暴露宿主路径。 |
| `capture_question` | `materialId` | 从已录入材料按题号或区域抽取干净题面与出处定位；自动识别不可靠时返回 `needs_manual_region` 草案。 |
| `confirm_capture_region` | `draftId`, `regions` | 一次圈选跨页或局部区域，完成手动收题并生成干净题目版本与出处。 |
| `revise_question_version` | `questionId`, `changeKind`, `expectedVersionId` | 新增题目修订版本；历史作答仍保留其各自对应的原题版本引用。 |
| `annotate_question` | `questionId`, `dimension`, `tag` | 添加 `source: "ai"` 题目结构化候选标注（Agent 不可写入或替代 `teacher` 标注）。 |
| `batch_annotate_questions` | `items` | 幂等批量写入 `source: "ai"` 候选标注；严格跳过已有活跃 `teacher` 锁定的同维度同标签标注。 |
| `list_question_annotations` | `questionId` | 按维度、来源与活跃状态读取题目标注列表。 |
| `record_question_responses` | `items` | 按幂等键批量记录四层分离作答（首答、提示过程、修订后作答；评分；模型诊断；教师意见），无需创建 `FeedbackPlan`。 |
| `get_lesson_context` | `targetSessionId` | 读取班级名单、校内进度、近期作答、上次教学与缺失条件；可传 `responseId` 或 `selectionSnapshotId`，并在 `suggestedRequest` 中沿传来源引用。 |
| `plan_lesson` | `targetSessionId`, `action` | 按修订号（首次 `0`）`preview`/`save`/`read` 版本化教案，支持题目/模块锁定（局部更新保留历史记忆/证据/来源并对已锁定失效槽位给出 `staleSlots` 提示）、持久化 `entryOptions`（含 `alternativeVersionId`）与 `backupCandidates`、替换与 `walkMinutes`/`carryMinutes` 预留；`save` 须附 `requestKey`，同步课未确认先备范围时禁止保存交付。 |
| `review_lesson` | `targetSessionId`, `revision`, `action` | 读取（`get`）或经调用方声明教师已确认（`confirm`、`teacherConfirmed: true`、`requestKey`）一次性记录逐题实际使用、跳过或换题；`teacherConfirmed: true` 仅为调用方声明标记而非独立真人身份凭据，宿主须先取得真实教师确认后再调用；学生作答另走 `record_question_responses`。 |
| `prepare_lesson` | `targetSessionId`, `semesterGoal`, `focusTags` | 只读备课建议，可传互斥的 `responseId` 或 `selectionSnapshotId`（按目标课次校验并写入 `origin` 与 `evidence`），返回班级历史证据、已确认学期记忆、按分钟分配的题目及备选提交参数。默认排除已见题，仅采用教师核验的前置知识；`sync` 模式自然语言进度不充当结构化先备范围，`avoidMasteredTypes` 仅在全体所选学生均稳定掌握且无同日反例时排除题型。 |
| `get_fixed_report` | `reportKind` | 提供 viewId 时按收藏视图解析，类型须一致。可选 format 导出。 |
| `query_questions` | 无（按需传筛选条件） | 无计划、无内部 LLM 直接检索题库；支持 `materialIds`、`requiredTags`、`excludedKnowledgeTags` 硬排除、前置知识校验（显式返回 `unverifiedQuestions`）、`targetCount` 缺口说明（`shortfall`）及出处/作答证据位置。 |
| `get_question_detail` | `questionId` | 读取题目当前版与历史版本、全部出处、按来源隔离的标注、四层作答及受控资产 ID。 |
| `shortlist_question` | `targetSessionId`, `questionId` | 将题目加入未来课次备选清单（自动追加 `sortOrder`）并返回谁见过此题；不增加实际授课使用次数。 |
| `get_session_shortlist` | `targetSessionId` | 按 `sortOrder` 读取目标课次的备选清单与学生已见/未查到记录状态。 |
| `remove_shortlist_item` | `targetSessionId`, `questionId` | 从备选清单撤销题目；不删除原题、原答或历史记录。 |
| `reorder_shortlist` | `targetSessionId`, `orderedQuestionIds` | 原子重排目标课次有效备选清单的 `sortOrder`（`1..N`），不增加实际授课使用次数。 |
| `replace_shortlist_item` | `targetSessionId`, `removeQuestionId`, `newQuestionId` | 在原 `sortOrder` 槽位将旧备选题标为 `removed` 并换入新题；不删除原题/作答，不增加实际使用次数。 |
| `get_question_matrix` | 按需筛选，取单条证据时传 classIds、sessionIds 与 evidence | 分开返回答对 / 已判分、独立答对 / 已确认独立作答、独立性未知和未判分人数。evidence 传 responseId 和 attempt（initial 或 revised），只取筛选范围内该条作答的文字、已有裁图与判分。 |
| `create_report_selection` | 无（按需传 `filters` 等） | 为当前报表选区生成可复制的 `sel_...` 短引用与数据指纹快照。 |
| `resolve_report_selection` | `selectionId` | 在授权范围内解析 `sel_...` 引用，返回原快照、当前矩阵与自快照以来的变更摘要。 |
| `find_duplicate_questions` | 无（可传 `questionId`、`materialId`） | 基于归一化题干与选项计算相似度并并排返回候选重复题对；绝不静默合并，自动排除已标记 `kept_separate` 或已有父子改编关系的题对。 |
| `resolve_duplicate_question` | `keepQuestionId`, `mergeQuestionId`, `decision`, `teacherConfirmed: true` | 在教师确认后执行无损重复题处理（`link_as_adaptation` 关联为改编题、`keep_separate` 标记为独立题）。 |
| `create_adapted_question` | `parentQuestionId`, `stemText` | 基于原题创建独立的改编新题（`parentQuestionId` 指向原题，`changeKind: "adaptation"`），与原题严格区分。 |
| `get_question_lineage` | `questionId` | 沿 `parentQuestionId` 向上追溯至根原题（`rootOriginal`）并列出全部祖先、同级、后代改编题及各自出处与使用记录，支持从改编题取回原题。 |
| `batch_edit_annotations` | `questionIds`（及新增或停用项） | 批量新增或停用多道题目的 `ai` 结构化标注，返回逐题回执；Agent 仅限 `source: "ai"`，绝不创建、覆盖或停用已有活跃 `teacher` 标注。 |

`type` 使用现有 `class_update`、`event_micro`、`stage_trend`、`course_end`；`generationApproach` 只能是 `restricted` 或 `free`。`confirm_intake` 不接受 agent 自行解决冲突：材料身份、评分、考勤或 PDF 有异常时返回 `needs_attention`，由教师在现有页面复核。如果事实确认已成功而反馈对象范围仍未确认，响应会保留已完成状态并提示重读运行后继续，不能把已写入的事实当作失败重做。创建计划时使用该运行已确认的学生范围；不得把另一班学生加入计划。

列表操作的 `cursor` 是上一页返回的 `nextCursor`，只适用于相同筛选条件。`requestKey` 应由调用方为一次建课意图生成并在网络重试时保持不变；新课次使用新键。`get_student`、`get_session` 先只提供定位和状态，需要详细历史或事实时继续使用后续模块操作，不把简略资源当作完整业务记录。

创建学期、班级或学生时也必须为每个新建意图生成独立 `requestKey`，网络重试保持原键；同类型复用该键提交不同内容会返回冲突。`create_student.studentNumber` 是展示用的唯一业务学号，其他操作的 `studentId` 是内部稳定 ID。转班前从 `get_student.enrollment.classId` 读取 `expectedClassId`；修改名单状态前从 `get_student.enrollment.statusEffectiveAt` 读取 `expectedStatusEffectiveAt`。转班不改变名单状态或旧课次，状态修改不转班。

整批名单导入使用结构化行，必填业务学号、姓名和班级编号，可附性别和班级名称。先向教师展示 `preview_student_roster_import` 的变更摘要；`commit_student_roster_import` 必须原样带回同一批行、`rowsFingerprint` 和 `previewFingerprint`，并声明教师已经确认。导入会沿用网页现有规则建立缺失班级和学期归属、更新明确提供的学生档案、执行转班并把名单中已有的停读学生恢复为在读；这些变化都会在预览中单独列出。重复行、同一学号多班、姓名或性别冲突以及回收站班级会阻断整批写入。

修改学期或班级前，分别从 `get_semester` 或 `get_class` 读取 `profileFingerprint`；修改学生档案或标签前从 `get_student` 读取 `updatedAt`。修改后指纹或时间不匹配会返回冲突。标签调用提交完整列表，不能只提交增量；内部关注标签仍不得进入家长反馈。回收操作必须先调用 `preview_recycle_scope`，让 agent 呈现受影响记录数量，并带回 `impactFingerprint`；范围或数量变化时须重新预览。回收只是 30 天内可恢复的软删除；这里不提供永久清除。

班级组创建使用独立 `requestKey`；修改和删除前用 `get_class_group.updatedAt` 复核。修改须提交完整成员列表；直接删除只适用于没有共同讲次的组，并在删除前创建及校验数据库备份。组内班级的历史课次不会因为换组而改写。

共同课创建也使用独立 `requestKey`。修改、重套用、确认或删除前先读取 `get_group_lesson.updatedAt`；确认只冻结当前材料草稿，后续修改仍须建立新的确认修订，不能回写已经使用旧修订的反馈计划。重套用仅改当前草稿，已有内容需明确 `replaceExisting: true`，自动标题可以随材料库主题更新，自定义标题保留。删除只适用于未关联且从未确认的误建草稿，并在删除前创建和校验数据库备份。

调整真实课次的共同进度前，从 `get_session.groupLessonLinkFingerprint` 或 `get_session_group_progress.linkFingerprint` 读取当前关联指纹。若关联或同步信息已变化，须重新读取。历史课次只能在原班级组内调整共同讲次；解除不搬移评分、考勤、事件或反馈正文，并在执行前创建和校验数据库备份。
同步状态修改使用 `set_group_lesson_link_details` 和同一关联指纹；状态不是 `synced` 时需填写差异说明。已关联的历史课次即使班级后来离组，仍可修订该原关联的同步信息。

修改教师任务前先读取 `get_teacher_task`，将其 `updatedAt` 原样作为 `expectedUpdatedAt` 传回。如果教师或另一个 agent 已修改任务，接口返回冲突，调用方重新读取后再决定；任务状态变化会沿用现有反馈计划的审核失效规则。

修改教师沟通观察前先读取 `get_observation`，将其 `statusChangedAt` 原样作为 `expectedStatusChangedAt` 传回。另一处修改后接口返回冲突，调用方须重读证据和状态再决定。观察只来自已确认沟通及相关事实；这里的状态不是对家长的发送指令。

`list_session_facts` 的 `kind` 一次只查一类事实，`cursor` 仅用于同一课次和类别。`submit_quick_scores` 的每个 `scores` 条目至少要有评分或备注；A/B/C 的有效范围及检查点只读规则继续由原有 Service 校验。评分、备注和考勤的同值重试不会反复生成历史或使反馈计划失效；实际内容变化仍会触发原有失效规则。

检查点原始成绩的 `results.studentId` 使用 叶儿粑 内部学生 ID；`RECORDED` 必须有 `rawScore` 与 `maxScore`，`NOT_COLLECTED` 和 `ABSENT` 不得填分数。接口不接受直接写换算 A，且只允许当前学期班级的 ACTIVE 学生提交。`get_checkpoint_assessments` 的 `cursor` 是上一页的 `nextCursor`，未传 `includeHistory` 时不返回评分历史。修改课次配置前应调用 `get_session`，将其 `configFingerprint` 原样作为 `expectedConfigFingerprint`；如果配置已经变化，接口拒绝基于旧状态的修改。

`review_draft` 前必须调用 `get_draft` 并复核原文与解析结果，再原样传回 `fingerprint`。普通草案确认后重发相同请求不会再次写入；接口返回当前已处理状态，调用方应重新读取。确认产生的 `warnings` 会使状态变为 `needs_attention`，不能把部分写入当作完全成功。企微草案仍受 Full 版能力限制；逐字稿草案和课堂文本解析仍有独立入口，不能用此操作替代。

普通课堂口述先调用 `parse_classroom_text` 建立草案。`requestKey` 标识一次教师导入意图，网络重试须保持同一键和原文；同键换原文会被拒绝。解析会使用当前课次可见学生名单修正姓名并补齐考勤候选，但只有后续 `review_draft` 经教师复核确认后才形成评分、考勤、事件或沟通事实。

逐字稿走独立的 `get_transcript_workspace`、`analyze_transcript`、`save_transcript_edits` 和 `review_transcript_draft`。调用方须先显示原文、引用和学生匹配，再使用读取到的草案指纹确认或拒绝；分析失败不代表课堂事实已写入。教学总结只供教师内部使用，不进入家长反馈正文。

反馈生成后，从 `get_plan.items[].id` 取得条目 ID，再用 `get_plan_item` 按需读取证据、审核问题和正文。`edit_plan_item` 与 `submit_feedback_drafts` 使用条目的 `itemRevision`，严格拒绝覆盖教师已手改（`teacher_edited`）或已批准/导出的条目（不接受 `allowOverwriteTeacherEdit`）；修订号已变化时返回冲突，调用方重新读取后再决定。修改正文会重新运行现有程序核验；它不是批准，也不产生导出或家长发送。准备向 WCG 呈递草稿前可调用 `prepare_wecom_prefill` 诚实核验 `packageStatus`（`package_ready` / `blocked_unapproved` / `blocked_empty_text`），同时明确标注 `prefillStatus: "unknown"` 与 `deliveryStatus: "unknown"`（叶儿粑 本身不确认 WCG 已填入或已发送）；未批准条目仅提供可复制的手工发送文本，不会伪造 `approved`。

`list_plans` 的 `cursor` 只用于相同筛选条件，默认只列未归档计划。归档或取消归档前从 `get_plan.updatedAt` 取得修订时间；计划已变化时返回冲突，调用方重新读取。归档不删除正文或历史，生成中的计划仍按现有规则先暂停并等待完成。

草稿配置修改使用 `get_plan.planRevision`，`patch` 与现有反馈计划草稿结构相同。可调整反馈要求、类型、生成偏好和冻结事实范围内的学生对象；新增不在冻结事实范围内的学生须新建计划。启动生成后配置被冻结，需要修订时另建计划；只修改名称使用 `rename_plan`。

`clone_plan_draft` 使用源计划当前 `planRevision` 和独立 `requestKey`。网络重试保持原键及输入；同键改换来源、名称或生成方式会返回冲突。复制沿用冻结事实但不复制已生成正文、批准和导出状态；复制旧生成方式计划时必须指定 `generationApproach` 为 `restricted` 或 `free`。

调用方在扫描收件箱前，必须向教师显示“材料或学生反馈上下文可能交给当前配置的外部模型，数据可能离开本机”，得到授权后才传 `teacherAcknowledgedExternalProcessing: true`。这个字段记录调用方已完成提示的声明；叶儿粑 不接管外部 agent 的界面，也不代替教师判断材料是否适合提交。

每次调用返回 `operation`、`state`（`completed`、`needs_attention` 或 `blocked`）、`resource`、`next` 和 `retryable`。资源使用稳定的 `runId`、`planId`、`sessionCode`。`next` 中的 `teacher_review` 表示需要教师在网页中复核，不是可调用操作。HTTP 错误还返回 `error.code`、`error.message` 和 `error.retryable`；调用方应按 ID 重读状态再决定重试。反馈由外部助教交回，旧生成命令已移除。业务操作来源以 `agent.*` 写入本机 SystemLog，日志不保存正文或 Token；日志写入失败不改变已经成功的业务结果。

示例请求体：

```json
{"operation":"list_work","semesterId":"test-semester-1","classId":"test-class-1"}
```

## 边界

此入口尚无批准、Excel 导出、WCG 发送和定时调度操作。生成的正文可由 Agent 按需读取和修订，仍需教师按现有工作流审核与批准；`get_wcg_draft_package` 只生成已批准正文的现有 no-send JSON 包，不表示填入或发送。跨仓 JSON、授权或发送语义如需改变，先通过 `protocol-st-wcg` 的 Issue/RFC 治理。Agent 入口不开放 STEP 直连或 Core 禁用的 Full 能力。

`capture_question` 和 `confirm_capture_region` 返回 `integrity=incomplete` 时须按原因补齐材料，不能将已保存的原件或草稿视为收题完成。可用同一原件和按页排序的 `pageImagesBase64` 重新调用 `ingest_source_material`。修订前读取当前版本作为 `expectedVersionId`，Agent 不能指定教师署名。作答重试必须保持内容一致，逐项核对 `conflict` 回执。

`preview_reward` 按 `classId`、`period`（YYYY-MM）、`ruleVersion` 读取当月试算或已冻结结算。用 `get_class_rewards`、`list_rewards` 查账，入账和冲正由教师在本机终端复核。

题库与逐题矩阵操作（`ingest_source_material` 至 `batch_edit_annotations`）独立于反馈计划运行，不强制创建 `FeedbackPlan`，也不要求 叶儿粑 配置内部 LLM 密钥。`ingest_source_material` 必须传入真实原件的 Base64 内容，禁止用占位符代替试卷；识别纠错或内容修订通过 `revise_question_version` 形成新版本，历史作答继续指向当时版本。Agent 标注入口仅支持写入 `source: "ai"` 候选标注，绝不能伪造或停用 `teacher` 标注；教师确认标注转正仅通过本地 `/questions/library` 界面与 `/api/questions/[id]/annotations` 执行。`find_duplicate_questions` 只并排展示候选重复题，绝不静默合并；仅在教师确认（`teacherConfirmed: true`）后通过 `resolve_duplicate_question` 执行无损决策（`link_as_adaptation` 关联为改编题或 `keep_separate` 标记为独立题，不删除任何题目、出处、作答或选集）。改编新题通过 `create_adapted_question` 独立建题并由 `get_question_lineage` 追溯 `rootOriginal`（支持从改编题取回原题）。`record_question_responses` 保留首次作答、提示与修订，不把提示后答对合并为独立答对。报表与对话通过 `create_report_selection` 生成受控 `sel_...` 引用，`resolve_report_selection` 由服务端限制访问范围，不接受调用方提供的授权列表。所有返回均不暴露 `relativeLocator` 或本机绝对路径，图片统一通过 `/api/question-assets/<id>/content` 受控读取。


## 智能备课试用

向已有 Agent 入口提交以下操作。把示例课次和标签替换为目标班级的真实课次和题库标签。

```json
{"operation":"prepare_lesson","targetSessionId":"test-session","semesterGoal":"能独立分析氧化还原反应","focusTags":["价态推导"],"schoolProgress":"已学氧化还原，尚未学电化学","coveredPrerequisites":["氧化还原"],"excludedKnowledgeTags":["电化学"],"minutes":45,"targetCount":3}
```

1. 先调用 `get_lesson_context`（传 `targetSessionId`，可选 `responseId`、`selectionSnapshotId`、`materialIds`）读取名单、校内进度、近期作答与缺失条件；`suggestedRequest` 会保留 `responseId` 或 `selectionSnapshotId`。再调用 `prepare_lesson`（支持互斥的 `responseId` 或 `selectionSnapshotId`，按目标课次的班级、学期、日期、学生范围与学科校验并写入 `origin` 与 `evidence`）：把目标转为需同时匹配的 `focusTags`，已学范围转为 `coveredPrerequisites` 或用 `excludedKnowledgeTags` 排除未学内容；可按需设置 `lessonMode`（`sync` 或 `preview`）、`progressByStudent`（按学生覆写 `coveredPrerequisites`）及 `avoidMasteredTypes`。自然语言 `schoolProgress` 与 `TeachingMemory.schoolProgress` 仅作上下文，不能确立结构化前置知识范围：在 `sync` 模式下若所选题带有前置知识要求且未传 `coveredPrerequisites`/`progressByStudent`，`prepare_lesson` 会标注 `prerequisite_scope_unconfirmed`、`unconfirmedPrerequisites` 与 `deliverable: false`，而无前置知识依赖（`checked_none`）的同步课无需手动填标签即可继续；在 `preview` 模式下允许保存与导出，返回 `introducedPrerequisites` 并显式标注 `"先备搭桥·新知引入"`（单题新概念）或 `"先备搭桥"`（多题）。`avoidMasteredTypes` 仅作备课初筛启发式规则，不构成完整熟练度模型：仅当每位所选学生对该题型的最新有效作答均为 `independent_correct` 且同一最新作答日期无非 `independent_correct` 反例时才在初筛中排除该题型，否则保留候选并返回 `proposal.typeMasteryEvidence`；同时每位学生的证据均附带 `independentCount` 与 `singleOrStale`（`independentCount < 2` 或最近一次作答早于目标课次 `session.date` 30 天以上），用于提示教师复核单次或陈旧独立作答。
2. 检查 `confirmedMemories`、`evidence`、`origin`、`proposal.issues`、`proposal.typeMasteryEvidence` 和 `shortfall`。记忆只读取同学期、已确认、指定 `semesterKey` 的记录；历史限目标课次日期之前本学期本班最近 500 条相关提交（来源 `sourceResponseIds` 也会并入 `evidence`），候选限首 200 道。缺记录不能推断学情；可按需调用 `get_question_detail` 查看完整题面，并用 `omitQuestionIds` 排除不合适的题后重算。
3. 使用 `plan_lesson` 生成和迭代版本化教案：`action: "preview"` 预演（返回 `previewHash` 与 `deliverable`），`action: "save"` 带 `revision`（首次 `0`）和唯一 `requestKey` 落盘，`action: "read"` 读取已保存修订（完整恢复 `origin`、含 `alternativeVersionId` 的 `entryOptions`、最多 5 条带触发条件的 `backupCandidates`、`backupCandidatesSource` 与 `staleSlots`）。局部修改可通过 `edits` 按原题号 `number` 设置 `lock`（`none`/`question`/`module`）、`replacement`、`minutes`、`role`、`instruction`、`remove`，通过 `add` 追加模块，并用 `walkMinutes` / `carryMinutes` 预留巡堂与旧题讲评时间；局部更新保留历史 `memoryIds`、`evidenceIds`、`origin` 与锁定槽位原 `annotationIds`，并依据当前候选池重算 `backupCandidates`（快照标记 `backupCandidatesSource: "recomputed_from_current_pool"`），而 `action: "read"` 读取历史修订时原样保留该修订保存时的快照。已锁定槽位仍会在 `plan_lesson` 与导出时按锁定版本 `(questionId, versionId)` 重新核查材料范围、`excludedKnowledgeTags`、整题先备核查（`prerequisite_check` / 图意 / 公式占位符）与已学前置范围；只有通过全部锁定版本核查、仅因后续改版或滑出 200 题候选窗而不在当前池中时才写入 `staleSlots` 提示复核，任一核查失效（含锁定槽位）或未锁定槽位失效均以 409 返回具体 `slotConflicts`（fail closed）。`sync` 模式未确认先备范围时 `save` 拒绝落盘（409）。若只维护课次备选，仍可采纳 `shortlistRequest` 并用 `get_session_shortlist`、`reorder_shortlist`、`replace_shortlist_item` 调整。
4. 运行 `npm run bank -- lesson-pdf student|teacher <output.pdf> <sessionId> [revision]` 导出已保存教案的学生版或教师版（导出前会对全部槽位的锁定版本重跑上述核查，任一槽位失效或同步课未确认先备范围时均拒绝导出并返回 409；备选清单另用 `shortlist-word`）。学生讲义导出受严格资产与公式边界约束：`image_semantics` 仅用于核查题图在讲义中的可读性与图意（不用于对学生手写答卷做 OCR 扫描），学生版讲义拒绝嵌入 `response_crop`、`page_raster`、`source_material` 等作答裁剪或整页原卷资产，也拒绝未经教师核验或标为 `unreadable_diagram` 的题图以及 `[IMAGE]`/`[原图]`/`[SEE_IMAGE]`/`[OCR待补]` 等未解析占位符；公式方面直接阻断 `[FORMULA]`/`[UNRECOVERABLE_FORMULA]`，Word 排版仅解析由 `$...$`、`$$...$$`、`\( ... \)`、`\[ ... \]` 显式定界的 LaTeX/mhchem 公式，遇到未闭合定界符、悬空 `\)`/`\]`、未闭合花括号或不支持的命令时直接以 400 失败（fail closed），未加定界符的裸/歧义 LaTeX 片段不会被启发式猜成公式（需显式定界，若含悬空定界符或占位符同样触发阻断）。教案保存与导出均不代表已上课；课后需先用 `review_lesson`（`action: "get"`）核对计划槽位，再在宿主实际取得教师确认后用 `action: "confirm"`（必须提供 `teacherConfirmed: true`、`items` 和 `requestKey`；`teacherConfirmed: true` 为调用方声明而非独立真人身份凭据）一次性记录实际使用、跳过或换题，学生作答另走 `record_question_responses`。

本机 HTTP 和 Agent 共用单教师权限。get_fixed_report 提供 viewId 时使用收藏范围，不能用临时 filters 缩小授权。受限服务调用拒绝冻结快照和不能安全重算的实时视图。

## 批改与课堂分析

课堂答题卡用 grade_papers。issue 接收共享 draftId、expectedRevision、classId，可选 sessionId 和 spares。直接返回批次、题号及本机 pdfPath，同一版本、班级和课次复用。无需教师定稿。student_track_intake 的 sheets 接收答卷，read 读取任务与报告，page 取题框，submit 提交评分。automatic 批次无疑点的完整卷自动入库，未交不记零。sample 传 batchId 和 results 中的 pageId，仅回看已归档题框及判分理由。未共享、已撤回批次不可访问。原教师批次沿用原设置。

课堂临时跳题或换题，先按老师交代或课堂记录核对，再在首次判分前用 grade_papers scope 设定本班本批的 teaching。basis 写依据，skip 列未布置题号，replace 写实际任务和原框号 box，多题可共用一框。需要逐项看涂点时用 inspectChoices。保留印刷卷与原卡。课堂批次整题空白或无法辨认，可传 unscored 为 blank 或 unclear、score 为 null，注明原因。分母不同时按题报告，不排总分。考勤另看课堂证据，不能单凭未交推断缺席。

grade_papers page 指定 no 时只返回该道题的作答框和共框说明，不附姓名栏、分数或参考答案。grade_papers read 汇合本班考勤、录音引用、重扫页和原答结果。resolve_scans 按原件对比后只排除重复副页；correct 对已归档的课堂卡逐题修订，原图和改前判分保留。grade_papers recap 保存课堂提示、摘要和复测建议，有本地 PDF 时改用 student_track_intake 的 sheet_report 一并交回。传最新 expectedRevision 和 reviewRevision。备课通过 previousLesson.grading 接续，已撤回共享的批次不返回。详见[统一答题卡与批改](../skills/st-question-bank/SKILL.md#统一答题卡与批改)。

默认使用外部助教。录音只转写后使用 read_recording_chunk 和 submit_recording_analysis。口述原文可附 parsedResult，逐字稿可附 chunks。反馈使用 get_feedback_items 和 submit_feedback_drafts。教师未启用兼容备用时，涉及内置生成的旧请求返回引导，不应重试。

### 从查题到老师的常驻试题篮

按教学委托用 `student_track_intake` 的 `find` 查真实题源，借助 `inspect` 区分整题与小问。候选简述是检索线索，不写进学生题面。用 `paper_draft` 的 `basket` 读取当前版本，`recommend` 会在既有顺序后追加并按来源去重。每项使用检索返回的原始 target，或指定正式题 questionId 和 versionId。摘问还要传 excerpt 为 true。reason 是选题理由。一次最多 100 项，按请求键幂等。篮子有新修订时先读取，保留老师修改。教师没有开放的篮子不返回内容。

```json
{"operation":"paper_draft","action":"basket"}
{"operation":"paper_draft","action":"recommend","expectedRevision":0,"requestKey":"test-tray-01","title":"合成练习","picks":[{"questionId":"test-q","versionId":"test-v","reason":"检验先备知识"}]}
```

推荐成功后将返回的相对链接交给老师。生成题集、清空、恢复与确认均在教师工作台完成。助教可以按原有 list、read 和 patch 操作接续已共享的题集。试卷编号与批次码各自独立，答题卡二维码按批次定位定稿版本。

## 从接班到交接

每次接手教学工作先读 student_track_skills({}) 的 handoff，对照老师刚交代的时间、已建课次、待办及最近停点。只展开相关班级。没建课不等于没课，未核销不等于没做。

备课当天就检查答题卡。用 paper_draft read 对照 classroomCards、讲义修订、班级和课次；同版同班同课直接复用。约定使用扫码批改时，以实际题序和分值备好判分依据，缺卡用 grade_papers issue 按班生成并核对人数、备用卡和页数。尚无排课或缺少依据在备课时说明，旧版已有作答不替换。仅讨论、只读或指定不发卡时不写入。

用 grade_papers by_question 传 batchId、no 横看同题，按 imageNumber 对图，按 nextOffset 和 expectedRevision 接续。part 从 1 起，只定位小问分，共框保留原笔迹。先看 read 的未认领、重扫、缺页；只交回需要批改的页。

动笔前读 get_feedback_items 的 contactBackground，按本班近几次出勤和待办，结合 WCG 中按学号及姓名同时查到的本家各窗口核对请假、常用联系人和上次托付。长期缺勤、关系不明或不宜打扰的家庭先单列给教师。没查到消息不能当作没请假。家校消息默认只交草稿。“发吧”“可以发了”指备稿，已授权预填时只填空白框。到此停手，不按发送键，不借桌面工具代发或补附件。只在教师明确说明已发送后按实际范围核销。

一轮工作结束，若还有交接需要并获委托留存，用原 jobId 的 get_checkpoint 读回，save_checkpoint 写结果引用、版本、待补及下一步。已完成事项只补新证据，不把草稿算成交付。

### 未建课的备课安排

按上海日期用 `save_checkpoint` 在 `prep:YYYY-MM-DD` 保存当天的 `snapshot.expectedLessons`。每一项包含班级 `classId`、讲次 `lessonNumber`，可另给 `start`（HH:mm）、`minutes`、`needsCards`。先用 `get_checkpoint` 核对最新修订，合并已知安排后提交完整列表；取消所有安排时保存空列表。不会创建课次、发卡、登记考勤。显式 `student_track_skills({})` 的 `handoff.preparation` 对照未来一周的安排与实际课次，只报告可见的共享卡。

无反馈计划也能按一节课用 `get_collection_status` 的 `includeContactBackground:true` 取在读名单、近期出勤和托付。仅为家校反馈读取。课后复核和课后助教的班课 Skill 允许 `grade_papers` 的 `by_question`，限本课已共享批次，不能经此途径判分写入、跨班读取或从单人范围拉整班。

### 教学秘书和预设

用原有 `student_track_skills`。空参数看交接、五个预设和参考目录。已知任务可直接传 `routine`，按需加 `sessionIds`，无需先开运行记录。prepare 准备一节课，finish 结束一节课，feedback 课后反馈，tutor 个辅接班，research 阶段教研。带课次时按班返回可见材料计数和必要摘要；未带课次时给出近期交接。不要求按固定顺序执行，不能代替行动授权。

例如 `{"routine":"prepare","sessionIds":["example-session"]}`。同版卡先复用。收课不自动写反馈，家校只交草稿。交付时记录实际成果，不推断已发送。细节用 `{"topic":"cards"}` 等目录内主题单独读取，不能传本机路径。旧宿主可走 `student_track_call`，request 使用 `operation:"list_teaching_skills"` 和相同参数。已有组合、范围和接续操作保留。

## 考情与学校教材

普通助教用 research_exams 查已登记样本。view 可选 summary、rows、knowledge、source，前三者支持学年结束年区间、地区、年级学期、考试类型、试卷、考查方式、关键词和可选班级；source 传 materialId。任务内不开放写操作。教师委托登记时在普通入口用 register_exam 交回一个来源的题位与考法，具体参数见实时目录。重复登记保留历史，版本变化先读回。跨卷统计不能把同场副本当新考试。

学校教材沿用 get_teaching_outline。kind=textbook，view=catalog 获取书架，contents 查目录，pages 跨版本搜索，page 读单页，page_image 取得单页图像。图像作为 MCP 图片返回。仅当前共享页可读；检索与翻页结果是资料，不扩展权限。原有大纲和讲稿仍按 search、sectionId 查询。
