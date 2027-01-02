import katex from "katex";
import "katex/contrib/mhchem";

// Both the teacher view and the offline printer consume these same runs.
// A string from a paper is never itself markup, a file name or a URL.
export type InlineRun = {
  kind: "text" | "sub" | "sup" | "image" | "math";
  value: string;
};

const low = "₀₁₂₃₄₅₆₇₈₉₊₋";
const high = "⁰¹²³⁴⁵⁶⁷⁸⁹⁺⁻";
const digits = "0123456789+−";
const starts = /!\[[^\]\n]*\]\(([^)\s]+)\)|\\\(|\\\[|\${1,2}|\\(?:ce|pu|(?:d|t)?frac|mathrm|sqrt)\s*(?=\{)|[₀-₉₊₋]+|[⁰¹²³⁴⁵⁶⁷⁸⁹⁺⁻]+|[_^]\{[ \t]*([A-Za-z0-9+\-−＋－\p{Script=Han}]+)[ \t]*\}/gu;
const close: Record<string, string> = { "\\(": "\\)", "\\[": "\\]", "$": "$", "$$": "$$" };

// Do not let array or text commands in untrusted input issue requests, register
// global macros, or produce active HTML. Unsupported notation stays verbatim.
function mathML(tex: string): string | undefined {
  if (!tex.trim() || tex.length > 4096 || /\\(?:href|url|includegraphics|html\w*|def|gdef|global|newcommand|renewcommand|require)\b/i.test(tex))
    return;
  try {
    const markup = katex.renderToString(tex, {
      output: "mathml", strict: "ignore", trust: false, throwOnError: true,
      maxExpand: 500, maxSize: 10, macros: {},
    });
    // Only the non-interactive MathML presentation subtree is needed. Leave
    // original TeX in the editable model, not in the student's visible text.
    const m = markup.match(/<math[^>]*><semantics>([\s\S]*?)<annotation encoding="application\/x-tex">/);
    if (!m || /<(?!\/?m(?:ath|row|n|o|i|text|space|style|frac|sqrt|root|sup|sub|subsup|over|under|underover|table|tr|td|padded|phantom|enclose|multiscripts|prescripts|none)\b)/.test(m[1])) return;
    if (/<[^>]*\s(?:on\w+|style|href|src|id|class)\s*=/i.test(m[1])) return;
    // Chromium treats KaTeX's relative padding as an absolute width. This can
    // clip the second character of a condition above a reaction arrow.
    const body = m[1].replace(/<mpadded width="\+0\.6em" lspace="0\.3em">/g, "<mpadded>")
      .replace(/<mo>([↑↓])<\/mo>/g, '<mo stretchy="false">$1</mo>');
    // Keep element symbols upright and searchable when authors use plain TeX.
    // An explicitly selected math font still takes precedence.
    const upright = /\\math(?:it|bf|sf|cal|bb|scr|frak)\b/.test(tex) ? body
      : body.replace(/<mi>([A-Za-z])<\/mi>/g, '<mi mathvariant="normal">$1</mi>');
    const display = upright.includes("<mfrac>") ? ' displaystyle="true"' : "";
    return '<math xmlns="http://www.w3.org/1998/Math/MathML"' + display + ">" + upright + "</math>";
  } catch {
    return;
  }
}

function formulaEnd(text: string, start: number, opener: string) {
  const delimiter = close[opener];
  if (delimiter) {
    let i = start;
    while (i < text.length && i - start <= 4096) {
      if (text.startsWith(delimiter, i)) return { end: i + delimiter.length, tex: text.slice(start, i) };
      i += text[i] === "\\" ? 2 : 1;
    }
    return;
  }
  let levels = 0, groups = opener.includes("frac") ? 2 : 1;
  for (let i = start; i < text.length && i - start <= 4096; i++) {
    if (text[i] === "\\") { i++; continue; }
    if (text[i] === "{") levels++;
    if (text[i] === "}" && --levels === 0 && --groups === 0)
      return { end: i + 1, tex: opener + text.slice(start, i + 1) };
    if (!levels && !/[\s}]/.test(text[i])) return;
  }
}

function scriptDigits(token:string, alphabet:string) {
  return [...token].map(t => digits[alphabet.indexOf(t)]).join("");
}

export function inlineContent(text: string): InlineRun[] {
  const out: InlineRun[] = [];
  const tokens = new RegExp(starts);
  let pos = 0;
  const plain = (value: string) => { if (value) out.push({ kind: "text", value }); };
  for (let m = tokens.exec(text); m; m = tokens.exec(text)) {
    const [token, image, script] = m;
    plain(text.slice(pos, m.index));
    if (image) out.push({ kind: "image", value: image });
    else if (script) out.push({ kind: token[0] === "_" ? "sub" : "sup", value: script.replace(/[-－]/g, "−").replace(/＋/g, "+") });
    else if (low.includes(token[0]) || high.includes(token[0])) {
      const down = low.includes(token[0]);
      const value = scriptDigits(token,down?low:high);
      // Two adjacent numeric indices BEFORE a symbol share a column. Keep
      // ordinary quantities, charges and indices after a symbol independent.
      const left = down && /^\d+$/.test(value) && !/[A-Za-z0-9)]/.test(text[m.index-1]??"")
        ? /^([⁰¹²³⁴⁵⁶⁷⁸⁹]+)([A-Z][a-z]?)/.exec(text.slice(tokens.lastIndex)) : null;
      const pair = left && mathML("{}_{"+value+"}^{"+scriptDigits(left[1],high)+"}\\mathrm{"+left[2]+"}");
      if (left && pair) {
        out.push({kind:"math",value:pair});
        tokens.lastIndex += left[0].length;
      } else out.push({ kind: down ? "sub" : "sup", value });
    } else {
      const expr = formulaEnd(text, tokens.lastIndex, token);
      if (!expr || expr.tex.includes("![")) plain(token);
      else {
        const value = mathML(expr.tex);
        if (value) out.push({ kind: "math", value });
        else plain(text.slice(m.index, expr.end));
        tokens.lastIndex = expr.end;
      }
    }
    pos = tokens.lastIndex;
  }
  plain(text.slice(pos));
  return out;
}
