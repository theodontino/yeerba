"""Print a checked ST paper locally. No Word conversion or online assets."""
import base64
from html import escape
from io import BytesIO
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import tempfile

from PIL import Image
from bank_pdf_formula import write_formatted_text

STYLE = """
@page { size:A4; margin:17mm 18mm 19mm;
  @bottom-center { content:counter(page) "  /  " counter(pages); color:#495564; font:9pt Arial; } }
body { margin:0; font:11pt/1.65 "Arial","Songti SC","SimSun","Noto Serif CJK SC",serif;
       color:#141b22; overflow-wrap:anywhere }
header { break-after:avoid; margin-bottom:7mm; border-bottom:1pt solid #263b50; padding-bottom:4mm }
h1 { margin:0 0 3mm; font:600 17pt/1.5 "PingFang SC","Microsoft YaHei",sans-serif; text-align:center }
.meta, h2, b { font-family:"PingFang SC","Microsoft YaHei",sans-serif; color:#223f57 }
.meta { font-size:10pt; display:flex; justify-content:space-between }
section { break-inside:avoid; margin-bottom:6mm }
h2 { font-size:11pt; margin:0 0 1mm; break-after:avoid }
p { margin:0; white-space:pre-wrap; orphans:2; widows:2 }
sub, sup { font-size:75%; line-height:0 }
img { display:block; margin:2mm auto; max-width:100%; max-height:155mm; object-fit:contain; break-inside:avoid }
table { width:100%; border-collapse:collapse; margin:2mm 0; font-size:10pt; table-layout:fixed }
td, th { border:0.5pt solid #596573; padding:1mm 2mm }
tr { break-inside:avoid }
.option { margin-left:5mm; break-inside:avoid }
.key { margin-top:2mm; padding-left:3mm; border-left:1.4pt solid #59768e; font-size:10.5pt }
.key b { float:left; margin-right:3mm; line-height:inherit }
.teacher { line-height:1.48 }
.teacher header { margin-bottom:5mm }
.teacher section { margin-bottom:4mm }
.teacher img { max-width:108mm; margin:1.5mm auto }
.space { height:27mm; break-before:avoid }
.row-area { break-before:avoid; margin-top:1.8mm }
.answer-row { height:8mm }
.answer-row.line { border-bottom:.4pt solid #99a6b2 }
.answer-row.grid { border:solid #afbbc6; border-width:0 0 .3pt; background:repeating-linear-gradient(90deg,#afbbc6 0 .3pt,transparent .3pt 8mm) }
.answer-row.grid:first-child { border-top:.3pt solid #afbbc6 }
.opt { display:grid; column-gap:4mm; margin-bottom:1mm }
.opt .option {margin:0;min-width:0}
.source {font:8.7pt/1.32 "PingFang SC","Microsoft YaHei",sans-serif;color:#43596d;margin-top:1.2mm}
.points {float:right;font-size:9.5pt;font-weight:400}
h3 {font-size:12pt;break-after:avoid;margin:0 0 2mm;border-bottom:.5pt solid #748899}
body.composed section {margin-bottom:4mm}
body.composed .key b {float:left;margin-right:2mm}
"""

SCRIPTS = str.maketrans("₀₁₂₃₄₅₆₇₈₉₊₋⁰¹²³⁴⁵⁶⁷⁸⁹⁺⁻", "0123456789+−0123456789+−")


def plain(text):
    # CJK fallback fonts can give a single subscript the width of a full Chinese character.
    safe = re.sub(r"[₀-₉₊₋]+", lambda m: "<sub>"+m[0].translate(SCRIPTS)+"</sub>", escape(text))
    return re.sub(r"[⁰¹²³⁴⁵⁶⁷⁸⁹⁺⁻]+", lambda m: "<sup>"+m[0].translate(SCRIPTS)+"</sup>", safe)


def math_text(text):
    if "$" not in text and "\\" not in text:
        return plain(text)
    parts, stats = [], {}
    def emit(value, sub, sup):
        tag = "sub" if sub else "sup" if sup else None
        parts.append(f"<{tag}>{escape(value)}</{tag}>" if tag else plain(value))
    write_formatted_text(emit, text, stats=stats)
    # Preserve unfamiliar notation verbatim rather than losing the rest of the line.
    return plain(text) if stats.get("unrendered_formulas") else "".join(parts)


def rich(text, images):
    pieces = re.split(r"!\[[^\]]*\]\(([^)\s]+)\)", text)
    for i in range(1, len(pieces), 2):
        payload = images.get(pieces[i])
        if not payload:
            raise ValueError("题图未能匹配")
        with Image.open(BytesIO(base64.b64decode(payload, validate=True))) as img:
            mime = Image.MIME.get(img.format)
            if mime not in {"image/png", "image/jpeg", "image/webp", "image/gif"}:
                raise ValueError("题图格式无法打印")
            img.verify()
        pieces[i] = f'<img src="data:{mime};base64,{payload}" alt="">'
    return "".join(s if i % 2 else math_text(s) for i, s in enumerate(pieces))


def body(text, images):
    # Only interpret rectangular pipe tables with a Markdown separator.
    chunks = re.split(r"((?:^\s*\|[^\n]+\|[ \t]*(?:\n|$)){2,})", text, flags=re.M)
    for chunk in chunks:
        if not chunk.strip():
            continue
        rows = [line.strip()[1:-1].split("|") for line in chunk.strip().splitlines()]
        if (chunk.strip().startswith("|") and len(rows) >= 3 and "\\|" not in chunk
                and all(len(row) == len(rows[0]) for row in rows)
                and all(re.fullmatch(r":?-{3,}:?", cell.strip()) for cell in rows[1])):
            yield "<table>"
            for idx, row in enumerate(rows):
                if idx == 1:
                    continue
                tag = "th" if idx == 0 else "td"
                yield "<tr>" + "".join(f"<{tag}>{rich(c.strip(), images)}</{tag}>" for c in row) + "</tr>"
            yield "</table>"
        else:
            yield "<p>" + rich(chunk.strip(), images) + "</p>"


def content(data):
    if data["mode"] == "sheets":
        # All variable text is escaped by drawCard. No paper, answer key or analysis enters this payload.
        yield """<!doctype html><html lang="zh-CN"><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'">
<title>统一答题卡</title><style>@page {size:A4;margin:0}body {margin:0}
body>svg {width:210mm;height:296.8mm;display:block;break-after:page}
body>svg:last-child {break-after:auto}</style><body>"""
        yield from data["sheets"]
        yield "</body></html>"
        return
    teacher = data["mode"] == "teacher"
    label = "教师版" if teacher else "学生版"
    lesson = data.get("lesson") or {}
    title = escape(lesson.get("title") or data.get("paperTitle") or "化学练习")
    activities = lesson.get("activities", []) if teacher else []
    yield """<!doctype html><html lang="zh-CN"><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src 'unsafe-inline'">"""
    composed = "total" in data
    style = data["mode"] + (" composed" if composed else "")
    info = f'　{data["total"]} 分　r{data["revision"]}' if composed else ""
    if data.get("minutes"):
        info += f'　{data["minutes"]} 分钟'
    yield f'<title>{title} · {label}</title><style>{STYLE}</style><body class="{style}"><header><h1>{title}</h1>'
    if activities:
        times = [(f"第{i}题", a["minutes"]) for i, a in enumerate(activities, 1)]
        times += [(label, lesson[k]) for k, label in (("walkMinutes","巡堂"),("carryMinutes","处理遗留")) if k in lesson]
        total = sum(n for _, n in times)
        yield "<p>【教学目标】" + plain(lesson["goal"]) + "</p>"
        yield f"<p>【课堂安排 · {total} 分钟】" + "　".join(f"{label} {n} 分" for label, n in times) + "</p>"
    if data.get("instructions"):
        yield "<p>" + math_text(data["instructions"]) + "</p>"
    yield f'<div class="meta"><span>{label}　共 {len(data["items"])} 题{info}</span>'
    yield "<span>参考答案与解析</span>" if teacher else "<span>班级 __________　姓名 __________　日期 __________</span>"
    yield "</div></header>"
    for number, item in enumerate(data["items"], 1):
        images, options = item["images"], item["options"]
        stem = re.sub(r"^\s*\d{1,3}\s*[．.、]\s*", "", item["stem"])
        yield '<section style="break-before:page">' if item.get("pageBreak") else "<section>"
        if item.get("section"):
            yield "<h3>" + escape(item["section"]) + "</h3>"
        scores = " + ".join(map(str,item.get("partPoints",[])))
        points = f'<span class="points">{item["points"]} 分' + ("（"+scores+"）" if scores else "") + "</span>" if composed else ""
        activity = activities[number-1] if activities else None
        tag = f'　{escape(activity["role"])} · {activity["minutes"]} 分钟' if activity else ""
        yield f'<h2>{points}{number}．{escape(str(item["q_type"]))}{tag}</h2>'
        if teacher and item.get("topNote"):
            yield '<p class="source">教法备注　' + rich(item["topNote"],images) + "</p>"
        yield from body(stem, images)
        if composed and options:
            yield f'<div class="opt" style="grid-template-columns:repeat({int(item["columns"])},minmax(0,1fr))">'
        for option in options:
            key = option["key"]
            if key and re.search(r"(?m)^\s*" + re.escape(key) + r"\s*[.．、)）]", stem):
                continue
            prefix = escape(key) + "．" if key else ""
            yield f'<p class="option">{prefix}{rich(option["text"],images)}</p>'
        if composed and options:
            yield "</div>"
        if teacher:
            if activity and activity.get("instruction"):
                yield "<p>【教学提示】" + plain(activity["instruction"]) + "</p>"
            yield '<div class="key"><b>参考答案</b>'
            yield from body((item.get("answer") or "").strip() or "（答案待补）", images)
            if (item.get("analysis") or "").strip():
                yield "<b>解析</b>"
                yield from body(item["analysis"], images)
            yield "</div>"
            if item.get("note"):
                yield '<p class="source">教法备注　' + rich(item["note"],images) + "</p>"
            if item.get("source"):
                yield '<p class="source">' + escape(item["source"]) + "</p>"
        elif composed:
            if item["lines"]:
                row = f'<div class="answer-row {item["spaceStyle"]}"></div>'
                yield '<div class="row-area">' + row*item["lines"] + "</div>"
        else:
            yield '<p>作答　____________</p>' if options else '<div class="space"></div>'
        yield "</section>"
    yield "</body></html>"


def print_pdf(data):
    candidates = ["/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
                  "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
                  "google-chrome", "chromium", "chromium-browser", "msedge"]
    browser = next((p for name in candidates if (p := shutil.which(name))), None)
    if not browser:
        raise ValueError("本机未找到可用于保存 PDF 的 Chrome、Edge 或 Chromium")
    with tempfile.TemporaryDirectory(prefix="st-paper-") as tmp:
        source, result = Path(tmp) / "paper.html", Path(tmp) / "paper.pdf"
        source.write_text("".join(content(data)), encoding="utf-8")
        subprocess.run([browser, "--headless", "--disable-extensions", "--disable-sync",
                        "--no-first-run", "--disable-background-networking", "--no-pdf-header-footer",
                        "--user-data-dir=" + str(Path(tmp) / "profile"), "--print-to-pdf=" + str(result),
                        source.as_uri()], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, check=True, timeout=40)
        doc = result.read_bytes()
        if not doc.startswith(b"%PDF-") or b"%%EOF" not in doc[-1024:]:
            raise ValueError("浏览器未生成完整的 PDF")
        return doc


if __name__ == "__main__":
    try:
        sys.stdout.buffer.write(print_pdf(json.load(sys.stdin)))
    except subprocess.TimeoutExpired:
        sys.exit("本机排版超时，试卷已保留，请重试")
    except (OSError, subprocess.SubprocessError):
        sys.exit("排版未完成，请检查题图和本机浏览器后重试")
