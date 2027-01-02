import {DEFAULT_MAX_NEAREST_DISTANCE_DAYS,pickNearestWithinDistance} from "@/lib/session-date-match";
export * from "@/lib/session-date-match";
import type { PrismaClient } from "@/generated/prisma/client";

/**
 * 通过日期 + 班级匹配课次的小工具。
 * 设计前提：ClassSession.code 格式 YYYYMMDDNN，date 与 code 1:1 对应；
 * 同一班级同一天通常只有 1 节课（NN=01），少数情况下 1 天多节。
 *
 * 调用方按"先取最早一节"或"取唯一一节"语义使用，避免 LLM 介入选课次。
 */

export interface SessionByDateAndClass {
  classId: string;
  date: string; // YYYY-MM-DD
}

export interface SessionInRangeAndClass {
  classId: string;
  fromDate: string; // YYYY-MM-DD（含）
  toDate: string; // YYYY-MM-DD（含）
}

/**
 * 查"指定班级 + 指定日期"的课次 code。同一天该班级有 1~N 节课时取最早一节
 * （按 `code` 字典序最小，即 NN=01 排在前）；没课次返回 null。
 */
export async function findSessionByDateAndClass(
  prisma: PrismaClient,
  query: SessionByDateAndClass,
): Promise<string | null> {
  const session = await prisma.classSession.findFirst({
    where: { classId: query.classId, date: query.date, semester: { deletedAt: null }, class: { deletedAt: null } },
    // date asc + code asc：date asc 处理跨日，code asc 解决同日多节时稳定取第一节。
    orderBy: [{ date: "asc" }, { code: "asc" }],
    select: { code: true },
  });
  return session?.code ?? null;
}

/**
 * 批量查"指定班级在 [fromDate, toDate] 范围内"的最早一节课 code。
 * 返回 classId → code 的 Map，调用方用 `map.get(classId)` 取某班的命中结果。
 *
 * 已按 `date asc, code asc` 排序，每个 classId 首次出现的 code 即为该班范围内
 * 最早一节；同日多节时 NN 较小的（早排）会被优先选中。
 */
export async function buildClassEarliestSessionMap(
  prisma: PrismaClient,
  range: { fromDate: string; toDate: string },
): Promise<Map<string, string>> {
  const result = new Map<string, string>();
  if (range.fromDate > range.toDate) return result;
  const sessions = await prisma.classSession.findMany({
    where: {
      date: { gte: range.fromDate, lte: range.toDate },
      classId: { not: null },
      semester: { deletedAt: null },
      class: { deletedAt: null },
    },
    select: { code: true, classId: true, date: true },
    orderBy: [{ date: "asc" }, { code: "asc" }],
  });
  for (const session of sessions) {
    if (!session.classId) continue;
    if (!result.has(session.classId)) {
      result.set(session.classId, session.code);
    }
  }
  return result;
}

/**
 * 批量查"以 `anchorDate` 为锚点，距其最近一节课"按 classId 索引的 Map。
 * 调用方对每个班级 `map.get(classId)` 即可拿到该班匹配到的那节。
 *
 * 默认搜索范围：同学期（用 `semesterId` 限定）。`searchAllSemesters` 为 true
 * 时跨学期搜（兜底历史数据）。`maxDistanceDays` 限定距离上限（默认 30 天），
 * 超过上限视为"该班无法匹配"，map 中不会包含该 classId。
 */
export async function buildClassNearestSessionMap(
  prisma: PrismaClient,
  args: {
    anchorDate: string;
    semesterId?: string;
    searchAllSemesters?: boolean;
    maxDistanceDays?: number;
  },
): Promise<Map<string, string>> {
  const result = new Map<string, string>();
  if (!args.anchorDate) return result;
  const maxDistance = args.maxDistanceDays ?? DEFAULT_MAX_NEAREST_DISTANCE_DAYS;
  const sessions = await prisma.classSession.findMany({
    where: {
      classId: { not: null },
      semester: { deletedAt: null },
      class: { deletedAt: null },
      ...(args.searchAllSemesters || !args.semesterId ? {} : { semesterId: args.semesterId }),
    },
    select: { code: true, classId: true, date: true },
  });
  // 按 classId 分组后逐个找最近一节。
  const grouped = new Map<string, Array<{ code: string; date: string }>>();
  for (const session of sessions) {
    if (!session.classId) continue;
    const list = grouped.get(session.classId);
    if (list) list.push({ code: session.code, date: session.date });
    else grouped.set(session.classId, [{ code: session.code, date: session.date }]);
  }
  for (const [classId, list] of grouped) {
    const nearest = pickNearestWithinDistance(list, args.anchorDate, maxDistance);
    if (nearest) result.set(classId, nearest);
  }
  return result;
}
