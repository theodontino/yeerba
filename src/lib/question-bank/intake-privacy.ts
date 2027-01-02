import { detectStudentAnswerLeakMarkers } from "./student-answer-markers";

export const safeIntakeContent = (v: string) =>
  !detectStudentAnswerLeakMarkers(v).length && !/姓名\s*[:：]\s*[\u3400-\u9fa5]{2,}|学号\s*[:：]\s*\w+/u.test(v);

export const permittedIntakeText = (s: string) =>
  safeIntakeContent(s) && !/[\w.-]+@[\w.-]+\.[a-z]+|\b1[3-9]\d{9}\b/i.test(s);
