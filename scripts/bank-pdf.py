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
import xml.etree.ElementTree as ET

from bank_pdf_formula import write_formatted_text

STYLE = """
@page { size:A4; margin:17mm 18mm 19mm;
  @bottom-center { content:counter(page) "  /  " counter(pages); color:#495564; font:9pt Arial; } }
body { margin:0; font:11pt/1.65 "Arial","Songti SC","SimSun","Noto Serif CJK SC",serif;
       color:#141b22; overflow-wrap:anywhere }
header { break-inside:avoid; break-after:avoid; margin-bottom:7mm; border-bottom:1pt solid #263b50; padding-bottom:4mm }
h1 { margin:0 0 3mm; font:600 17pt/1.5 "PingFang SC","Microsoft YaHei",sans-serif; text-align:center }
.meta, h2, b { font-family:"PingFang SC","Microsoft YaHei",sans-serif; color:#223f57 }
.meta { font-size:10pt; display:flex; justify-content:space-between }
section { break-inside:avoid; margin-bottom:6mm }
section.long { break-inside:auto; line-height:1.46 }
.teacher section.long { line-height:1.39 }
section.long .source { break-before:avoid; break-inside:avoid }
section.long .key { break-after:avoid }
section.long p.diagram:has(img) { line-height:1.1 }
section.long p.diagram img {margin-block:1mm}
section.long:has(p.diagram ~ p.diagram ~ p.diagram) p.diagram img {max-height:43mm}
section.long > p { break-inside:avoid }
section.long > p:has(+ .line + .diagram),
section.long > p:has(+ .diagram + .line),
section.long > p:has(+ .line + .row-area),
section.long > p:has(+ .line + .key),
section.long > p:has(+ .row-area),
section.long > p:has(+ .key) { break-after:avoid }
section .opt, .key, .row-area { break-inside:avoid }
section .key { break-before:avoid }
section .line > img, section .diagram > img { width:var(--print-width,auto) }
section .opt .option img { max-width:100%; max-height:36mm }
section .opt .option {align-items:center}
section .opt .option:has(img)>div {line-height:1.25}
section .opt .option:has(img)>div>p {text-wrap:pretty}
section:first-of-type { break-inside:auto }
section > p:has(+p.diagram) { break-after:avoid }
section > p.diagram { break-inside:avoid; break-after:avoid }
section > p.diagram img { max-height:100mm; margin-block:1.5mm }
/* A scan is the entire exercise. Keep its text readable at worksheet scale. */
section.scan > p.diagram img { width:100%; max-width:100%; max-height:195mm }
section.scan > p.diagram:has(+ p.diagram) { break-after:auto }
section > p.line img { display:inline-block; vertical-align:middle; max-width:52%; max-height:26mm; margin:0.7mm 0.5mm }
section > p.line:has(img) { break-inside:avoid }
section > p.line:has(math :is(mover,munder,munderover,mfrac)) { padding-block:1mm }
h2 { font-size:11pt; margin:0 0 1mm; break-after:avoid }
p { margin:0; white-space:pre-wrap; orphans:2; widows:2 }
sub, sup { font-size:75%; line-height:0 }
img { display:block; margin:2mm auto; max-width:100%; max-height:155mm; object-fit:contain; break-inside:avoid }
table { width:100%; border-collapse:collapse; margin:2mm 0; font-size:10pt; table-layout:auto }
th { min-width:2.1em; white-space:normal }
td, th { border:0.5pt solid #596573; padding:1mm 2mm }
tr { break-inside:avoid }
.option { margin-left:5mm; break-inside:avoid; display:grid; grid-template-columns:max-content minmax(0,1fr);
          column-gap:.22em; align-items:baseline }
.option:has(img) { align-items:center }
.option:has(math :is(mover, munder, munderover, mfrac)) { padding-block:1.2mm }
.option>div { min-width:0 }
.key { margin-top:2mm; padding-left:3mm; border-left:1.4pt solid #59768e; font-size:10.5pt }
.key b { float:left; margin-right:3mm; line-height:inherit }
.teacher { line-height:1.48 }
.teacher header { margin-bottom:5mm }
.teacher section { margin-bottom:4mm }
.teacher img { max-width:min(108mm,100%); margin:1.5mm auto }
math {font-size:1.05em}
.option img, td img, th img {display:inline-block;vertical-align:middle;max-width:100%;max-height:48mm;margin:1mm auto}
.option img {width:var(--print-width,auto)}
td, th {white-space:pre-wrap;overflow-wrap:anywhere}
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


def picture(key, images):
    payload = images.get(key)
    if not payload:
        raise ValueError("题图未能匹配")
    if isinstance(payload, dict):
        # The local server verified the digest and decoded the image with Sharp.
        mime, pixels, density = payload["mime"], payload["width"], payload.get("density")
        payload = payload["data"]
        base64.b64decode(payload, validate=True)
    else:
        # Plain base64 only comes from an older server already in memory.
        from PIL import Image
        with Image.open(BytesIO(base64.b64decode(payload, validate=True))) as img:
            mime, pixels = Image.MIME.get(img.format), img.width
            dpi = img.info.get("dpi")
            density = dpi[0] if isinstance(dpi, (tuple, list)) and dpi else None
            img.verify()
    if mime not in {"image/png", "image/jpeg", "image/webp", "image/gif"}:
        raise ValueError("题图格式无法打印")
    # Respect source density for high-resolution symbols embedded in choices.
    style = ""
    if isinstance(density, (int, float)) and 120 <= density <= 600:
        width = max(14.0, pixels * 25.4 / density)
        style = f' style="--print-width:{width:.2f}mm"'
    elif pixels >= 120:
        # A rendered source page is normally rasterized at two pixels per pt.
        # In the absence of DPI metadata keep small symbols legible at 1x.
        style = f' style="--print-width:{max(30.0, pixels * 25.4 / 144):.2f}mm"'
    return f'<img src="data:{mime};base64,{payload}" alt=""{style}>'


MATH_TAGS = frozenset(("math mrow mn mo mi mtext mspace mstyle mfrac msqrt mroot msup msub msubsup "
                       "mover munder munderover mtable mtr mtd mpadded mphantom menclose "
                       "mmultiscripts mprescripts mnone").split())


def math_markup(value):
    # Accept only the presentation MathML subset generated by the local typesetter.
    if "<!" in value or "<?" in value:
        raise ValueError("公式格式错误")
    root = ET.fromstring(value)
    ns = "{http://www.w3.org/1998/Math/MathML}"
    if root.tag != ns + "math":
        raise ValueError("公式格式错误")
    for node in root.iter():
        if not node.tag.startswith(ns) or node.tag[len(ns):] not in MATH_TAGS:
            raise ValueError("公式标签错误")
        if any(not re.fullmatch("[a-z]+", k) or k.startswith("on") or
               k in {"style", "href", "src", "id", "class"} for k in node.attrib):
            raise ValueError("公式属性错误")
    return value


def inline(runs, images):
    for run in runs:
        kind, value = run["kind"], run["value"]
        if kind == "text":
            yield escape(value)
        elif kind in ("sub", "sup"):
            yield f"<{kind}>{escape(value)}</{kind}>"
        elif kind == "image":
            yield picture(value, images)
        elif kind == "math":
            yield math_markup(value)
        else:
            raise ValueError("未知题面片段")


# A previously launched local server can still send strings until the
# teacher next starts the app. Current callers only send typed blocks.
def legacy_body(text, images):
    def rich(s):
        parts = re.split(r"!\[[^\]]*\]\(([^)\s]+)\)", s)
        return "".join(picture(t, images) if i % 2 else math_text(t) for i, t in enumerate(parts))
    for chunk in re.split(r"((?:^[ \t]*\|[^\n]+\|[ \t]*(?:\n|$)){2,})", text, flags=re.M):
        if not chunk.strip():
            continue
        rows = [line.strip()[1:-1].split("|") for line in chunk.strip().splitlines()]
        if (chunk.strip().startswith("|") and len(rows) >= 2 and "\\|" not in chunk
                and len(rows[0]) > 1 and all(len(r) == len(rows[0]) for r in rows)):
            yield "<table>"
            for i, cells in enumerate(rows):
                if i == 1 and all(re.fullmatch(r":?-{2,}:?", cell.strip()) for cell in cells):
                    continue
                tag = "td" if i else "th"
                yield "<tr>" + "".join(f"<{tag}>{rich(c.strip())}</{tag}>" for c in cells) + "</tr>"
            yield "</table>"
        else:
            yield "<p>" + rich(chunk.strip()) + "</p>"


def legacy_stem(text, options):
    stem = re.sub(r"^[ \t]*[1-9]\d{0,2}(?:[．、]|\.(?=[ \t]))(?![ \t]*[\d０-９])[ \t]*", "", text)
    keys = [o["key"] for o in options]
    if len(keys) < 2 or not all(keys) or len(set(keys)) != len(keys):
        return stem
    lines = stem.rstrip().splitlines()
    if len(lines) <= len(options):
        return stem
    for row, option in zip(lines[-len(options):], options):
        m = re.fullmatch(r"([A-Za-z])\s*[.．、)）]\s*(.+)", row.strip())
        if not m or m[1] != option["key"] or m[2] != option["text"].strip():
            return stem
    return "\n".join(lines[:-len(options)]).rstrip() or stem


def paragraph_lines(runs):
    line = []
    for run in runs:
        if run["kind"] != "text" or "\n" not in run["value"]:
            line.append(run)
            continue
        for index, value in enumerate(run["value"].split("\n")):
            if index:
                yield line
                line = []
            if value:
                line.append({"kind": "text", "value": value})
    if line:
        yield line


def body(blocks, images):
    if isinstance(blocks, str):
        yield from legacy_body(blocks, images)
        return
    for block in blocks:
        if block["kind"] == "paragraph":
            for line in paragraph_lines(block["runs"]):
                standalone = line and all(r["kind"] == "image" or not r["value"].strip() for r in line)
                yield '<p class="diagram">' if standalone else '<p class="line">'
                yield from inline(line, images)
                yield "</p>"
        elif block["kind"] == "table":
            yield "<table>"
            for i, cells in enumerate(block["rows"]):
                tag = "th" if i == 0 else "td"
                yield "<tr>"
                for cell in cells:
                    yield f"<{tag}>"
                    yield from inline(cell, images)
                    yield f"</{tag}>"
                yield "</tr>"
            yield "</table>"
        else:
            raise ValueError("未知题面结构")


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
    if data.get("proof"):
        yield '<style>@page { @bottom-left { content:"草稿校样 · 仅供核对"; color:#79543e; font:9pt sans-serif } }</style>'
        label += " · 草稿校样"
    composed = "total" in data
    style = data["mode"] + (" composed" if composed else "")
    provisional = "暂定 " if any(i.get("provisionalPoints") for i in data["items"]) else ""
    info = f'　{provisional}{data["total"]} 分　r{data["revision"]}' if composed else ""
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
        yield from body(data["instructions"], {})
    yield f'<div class="meta"><span>{label}　共 {len(data["items"])} 题{info}</span>'
    yield "<span>参考答案与解析</span>" if teacher else "<span>班级 __________　姓名 __________　日期 __________</span>"
    yield "</div></header>"
    for number, item in enumerate(data["items"], 1):
        images, options = item["images"], item["options"]
        stem = item["stem"]
        if isinstance(stem, str):
            stem = legacy_stem(stem, options)
        # Avoid fragmenting short questions. Let full-page problems break at
        # their own line boundaries instead of stranding a header on a page.
        line_count = sum(1 + sum(run["value"].count("\n") for run in b.get("runs", []) if run["kind"] == "text")
                         for b in stem if isinstance(b, dict))
        page_break = ' style="break-before:page"' if item.get("pageBreak") else ""
        flow = ' class="long"' if not options and (line_count > 6 or (images and line_count > 3)) else ""
        if images and not options and isinstance(stem, list) and stem and all(
            block["kind"] == "paragraph" and all(
                run["kind"] == "image" or (run["kind"] == "text" and not run["value"].strip())
                for run in block["runs"]
            ) for block in stem
        ):
            flow = ' class="scan"'
        yield f'<section{flow}{page_break}>'
        if item.get("section"):
            yield "<h3>" + escape(item["section"]) + "</h3>"
        scores = " + ".join(map(str,item.get("partPoints",[])))
        prefix = "暂定 " if item.get("provisionalPoints") else ""
        points = f'<span class="points">{prefix}{item["points"]} 分' + ("（"+scores+"）" if scores else "") + "</span>" if composed else ""
        activity = activities[number-1] if activities else None
        tag = f'　{escape(activity["role"])} · {activity["minutes"]} 分钟' if activity else ""
        yield f'<h2>{points}{number}．{escape(str(item["q_type"]))}{tag}</h2>'
        if teacher and item.get("topNote"):
            yield '<div class="source">教法备注　'
            yield from body(item["topNote"], images)
            yield "</div>"
        yield from body(stem, images)
        if composed and options:
            yield f'<div class="opt" style="grid-template-columns:repeat({int(item["columns"])},minmax(0,1fr))">'
        for option in options:
            key = option["key"]
            prefix = escape(key) + "．" if key else ""
            yield f'<div class="option"><span>{prefix}</span><div>'
            yield from body(option["text"], images)
            yield '</div></div>'
        if composed and options:
            yield "</div>"
        if teacher:
            if activity and activity.get("instruction"):
                yield "<p>【教学提示】" + plain(activity["instruction"]) + "</p>"
            yield '<div class="key"><b>参考答案</b>'
            yield from body(item.get("answer") or "（答案待补）", images)
            if item.get("analysis"):
                yield "<b>解析</b>"
                yield from body(item["analysis"], images)
            yield "</div>"
            if item.get("note"):
                yield '<div class="source">教法备注　'
                yield from body(item["note"], images)
                yield "</div>"
            if item.get("source"):
                yield '<p class="source">' + escape(item["source"]) + "</p>"
        elif composed:
            if item["lines"]:
                row = f'<div class="answer-row {item["spaceStyle"]}"></div>'
                yield '<div class="row-area">' + row*item["lines"] + "</div>"
        elif not data.get("proof"):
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
        # This is a disposable, offline profile. On macOS touching the login
        # keychain can also stall Chrome's teardown after a successful print.
        profile_options = ["--use-mock-keychain"] if sys.platform == "darwin" else []
        subprocess.run([browser, *profile_options, "--headless", "--disable-extensions", "--disable-sync",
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
