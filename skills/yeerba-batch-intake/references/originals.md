## 教师把卷子交给你时

用 `student_track_intake` 直接收本次指定的空白卷和配套答案。按授权文件路径或 `inbox` 返回的目录交接副本，WCG 只使用教师所选的 `file-stage` 副本。宿主接收的内容可能进入其模型，先说明范围。学生作答走批改。

- 大批量请先用 `{"action":"guide"}` 读内置的 `yeerba-batch-intake` Skill。三套起会主动提示。分次交接可传 `batch:true`。一两套可精细录入小问、选项、图表、原答案、解析、考法和方法。按教师委托取舍，缺答案可先存。
- 使用 `{"action":"import","mode":"self","paths":["原卷.pdf"],"answer":"答案.pdf"}`。没有配套答案时省略 answer。已有网页委托时按教师给的 desk 请求领取，后续省略 ticket。
- 自己收题时用 `{"action":"desk","materialId":"回执中的编号","tool":"help"}` 查看工具。每次用 `tool` 和 `params` 交互。写入带上最近回执最外层的 `materialRevision` 作为 `revision`，修订单题另在 `params` 内带上 `review` 给的该题 `questionRevision`。用 `paper` 或 `key` 读原件，`review` 自定清单，`draft` 交回条目，`preview` 核图，`proof` 看学生实际校样，`deliver` 保存简述及印刷答案。不凭题号强行归并。按 `find` 和 `inspect` 抽查实际保存结果。不得替教师审批。
- Word 文本模式按原文段号交回。paper 不传参数可读全文，传 image 可查嵌图。题面与原答案使用各自的段号。
- 碰到没有合适模板的题，保留整题或原页片段，说明疑点后继续。旧工具不再启用。
