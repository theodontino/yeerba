const LEAK_LINE_RE = /^(?:【\s*(?:学生作答|学生答案|我的答案|手写作答|批改|批改记录|订正|学生姓名)\s*】|(?:学生作答|学生答案|我的答案|手写作答|批改记录|订正结果|学生得分)\s*[：:])/;
const LEAK_INLINE_RE = /\[STUDENT_RESPONSE\][\s\S]*?(?:\[\/STUDENT_RESPONSE\]|(?=\n\n)|$)/g;

export function detectStudentAnswerLeakMarkers(text: string): string[] {
  const found: string[] = [];
  for (const match of text.matchAll(LEAK_INLINE_RE)) {
    found.push(match[0].slice(0, 40));
  }
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    const match = trimmed.match(LEAK_LINE_RE);
    if (match) found.push(match[0]);
  }
  return found;
}

export function sanitizeStudentAnswerLeak(text: string): { cleanText: string; leakedMarkers: string[] } {
  const leakedMarkers: string[] = [];
  let working = text.replace(LEAK_INLINE_RE, (full) => {
    leakedMarkers.push(full.slice(0, 40));
    return "";
  });
  const keptLines: string[] = [];
  for (const line of working.split(/\r?\n/)) {
    const match = line.trim().match(LEAK_LINE_RE);
    if (match) {
      leakedMarkers.push(match[0]);
      continue;
    }
    keptLines.push(line);
  }
  working = keptLines.join("\n").replace(/\n{3,}/g, "\n\n").trim();
  return { cleanText: working, leakedMarkers };
}

// An imported answer field is legitimate. A visible answer key on a student page is not.
export function unsafeStudentText(text:string) {
  return detectStudentAnswerLeakMarkers(text).length>0 ||
    /【\s*(?:参考答案|答案|解析|教师批注|学生姓名|教师提示|学生作答|学生答案|批改记录)\s*】|(?:^|[\s。！？])(?:参考答案|答案|解析|教师批注|学生姓名|教师提示)\s*[:：]/.test(text);
}
