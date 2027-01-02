import { sheetEvidence } from "./grading";
import { prisma } from "@/lib/prisma";
import { evidenceImages } from "./evidence-images";
import type { QuestionResponseMatrixResult } from "./question-matrix-service";
import { ServiceError } from "./service-error";

const denied = () => new ServiceError("该证据不在当前题目或作答范围内，请刷新后核对。", 403);

export async function answerEvidence(matrix: QuestionResponseMatrixResult,
  choice: { responseId: string; attempt: "initial" | "revised" }) {
  for (const row of matrix.rows) {
    const cell = Object.values(row.cells).find(c => c.responseId === choice.responseId);
    if (!cell || cell.submissionStatus !== "submitted") continue;
    const original = cell.originalLayer;
    const revised = choice.attempt === "revised";
    const id = revised ? original.revisedImageAssetId : original.initialImageAssetId;
    const sheet=!revised&&!id?await sheetEvidence(prisma,choice.responseId,true):null;
    const answerText = revised ? original.revisedAnswerText : original.initialAnswerText;
    return {
      ...choice, questionId: cell.questionId, versionId: cell.questionVersionId,
      sessionId: cell.sessionId, answerText, assistLevel: cell.assistLevel,
      prompts: original.prompts, grading: cell.gradingLayer,
      ...(id ? { content: await evidenceImages([id], row.studentId) } : sheet ? {
        sheet:sheet.info,content:[{type:"image" as const,mimeType:"image/jpeg",data:(await sheet.image()).toString("base64")}],
      } : {}),
      note: "仅返回选定作答，判分属于整条记录。仅有选项不能推断解题过程。",
    };
  }
  throw denied();
}
