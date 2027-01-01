---
name: st-class-review
description: 收课、核对实授与 STEP 录音、批改手写答题卡、查看漏页和个别作答，给下一讲留下复测依据。
---

# 课后复核与接班 · v1.0.0

已有 finish 的复盘先用，按缺口看 get_collection_status。名单、录音、手填分数和扫描件分别核对。STEP 已归档事实不重录；已确认的教师更正优先。缺录不说明没讲，刷卡不证明发言，课堂跟画不算独立掌握。

按实际布置批改。先读 grade_papers read 的教学范围、重扫和异常。submitted 含缺页交卡，recorded 仅指整份已入库。分清缺勤、到课未交、缺页、跳题、留白、字迹不清。选做按实际作答。换题依照实授与对应框，不按旧印刷题判。缺证据不记零，也不跨分母排名。

横看全班同题用 by_question，传 batchId、no，part 只定位小问分。按 imageNumber 对图，nextOffset 和 expectedRevision 续页。共框保留整框。先读笔迹再判，按页交回，只处理尚缺内容。受控 Skill 内只读，保存使用独立授权入口。

向老师说清实收、已判、待补和最影响下次课的一处差别。让下个助教知道上次讲到哪、给过什么提示、下次撤掉提示问哪一题。已交 recap 先查版本；有变化才更新。收课不自动写家长反馈。

需要扫描、判分、修订和抽查时用 student_track_skills 取 topic=cards；录音、巡堂及课堂事实取 topic=step。实际用题时核对原题、小问、版本与 pendingAdvice。按教师常设委托只交回有依据的新建议并读回；明确只读时不写。
