## 教师把卷子交给你时

用 `student_track_intake` 直接收本次指定的空白卷和配套答案。按授权文件路径或 `inbox` 返回的目录交接副本，WCG 只使用教师所选的 `file-stage` 副本。宿主接收的内容可能进入其模型，先说明范围。学生作答走批改。

- 大批量请先用 `{"action":"guide"}` 读内置的 `yeerba-batch-intake` Skill。三套起会主动提示。分次交接可传 `batch:true`。一两套可精细录入小问、选项、图表、原答案、解析、考法和方法。按教师委托取舍，缺答案可先存。
- 教师指定千问时用 `{"action":"import","mode":"qwen","paths":["原卷.pdf"],"answer":"答案.pdf"}`。用 `status` 看回执，`pause` 暂停，`local` 只委托千问自主续做。未指定时由当前助教用 `mode:self` 自主整理，不暗中改派模型。
- 自己收题时用 `{"action":"desk","materialId":"回执中的编号","tool":"help"}` 查看工具。每次用 `tool` 和 `params` 交互。写入带上最近回执最外层的 `revision`，修订单题另在 `params` 内带上 `review` 给的该题版本。用 `paper` 或 `key` 读原件，`review` 自定清单，`draft` 交回条目，`preview` 核图，`deliver` 保存简述及印刷答案。不凭题号强行归并。按 `find` 和 `inspect` 抽查实际保存结果。不得替教师审批。
- Word 文本模式按原文段号交回。paper 不传参数可读全文，传 image 可查嵌图。题面与原答案使用各自的段号。
- 基础识别和按号自动派工已移除，每次重新启用都要先征得教师同意。保留已有结果，缺件时说明受影响的题目。
