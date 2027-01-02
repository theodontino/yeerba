/**
 * 在已加载的课次列表中，按指定 `date` 筛出当日第一节课 code。
 * 调用方通常是前端缓存了 `item.sessions`，需要从消息 `occurredAt.min` 反查。
 * 没匹配到返回 `null`；同日多节时按 `code` 字典序最小取 NN=01。
 */
export function findFirstSessionOnDateInList<
  T extends { code: string; date: string },
>(
  sessions: readonly T[],
  date: string,
): string | null {
  let best: T | null = null;
  for (const session of sessions) {
    if (session.date !== date) continue;
    if (!best || session.code < best.code) best = session;
  }
  return best?.code ?? null;
}

/**
 * 计算两个 `YYYY-MM-DD` 字符串之间的整天数差（`to - from`，可负）。
 * 输入必须为合法的日历日期字符串（不校验完整性，依赖上游保证）。
 * 不区分时区，纯粹按日历日计算。
 */
export function dayDelta(fromDate: string, toDate: string): number {
  const from = Date.parse(`${fromDate}T00:00:00Z`);
  const to = Date.parse(`${toDate}T00:00:00Z`);
  if (Number.isNaN(from) || Number.isNaN(to)) return Number.POSITIVE_INFINITY;
  return Math.round((to - from) / 86_400_000);
}

/**
 * 在已加载的课次列表中，按 `anchorDate`（消息最早日）锚点选"最近一节"。
 * 距离相同时取较早的一节（`date asc, code asc`）；空列表返回 `null`。
 *
 * 排序键：
 * 1. `abs(session.date - anchorDate)` 升序（距离近的优先）
 * 2. `session.date` 升序（同距高取早的）
 * 3. `session.code` 升序（同距同日多节时稳定取 NN=01）
 */
export function findNearestSessionByDateInList<
  T extends { code: string; date: string },
>(
  sessions: readonly T[],
  anchorDate: string,
): string | null {
  if (sessions.length === 0) return null;
  let best: T | null = null;
  let bestDistance = Number.POSITIVE_INFINITY;
  for (const session of sessions) {
    const distance = Math.abs(dayDelta(anchorDate, session.date));
    if (distance > bestDistance) continue;
    const sameDistance = distance === bestDistance;
    const isBetter = !best
      || distance < bestDistance
      || (sameDistance && (session.date < best.date
        || (session.date === best.date && session.code < best.code)));
    if (isBetter) {
      best = session;
      bestDistance = distance;
    }
  }
  return best?.code ?? null;
}

/**
 * 默认锚点匹配距离上限（天）。超过这个距离视为"过远"，调用方决定是
 * 拒绝还是转人工。改这个值需要同步改协议和测试。
 */
export const DEFAULT_MAX_NEAREST_DISTANCE_DAYS = 30;

/**
 * 在已加载的课次列表中按 anchorDate 取最近一节，超过 maxDistanceDays 返回 null。
 * 排序键与 `findNearestSessionByDateInList` 一致：近的优先、同距取早。
 * 单独抽出来便于上层（含 UI 按钮）复用同样的语义。
 */
export function pickNearestWithinDistance<
  T extends { code: string; date: string },
>(
  sessions: readonly T[],
  anchorDate: string,
  maxDistanceDays: number,
): string | null {
  if (sessions.length === 0) return null;
  let best: T | null = null;
  let bestDistance = Number.POSITIVE_INFINITY;
  for (const session of sessions) {
    const distance = Math.abs(dayDelta(anchorDate, session.date));
    if (distance > bestDistance) continue;
    const sameDistance = distance === bestDistance;
    const isBetter = !best
      || distance < bestDistance
      || (sameDistance && (session.date < best.date
        || (session.date === best.date && session.code < best.code)));
    if (isBetter) {
      best = session;
      bestDistance = distance;
    }
  }
  if (!best || bestDistance > maxDistanceDays) return null;
  return best.code;
}

/**
 * 把消息 sentAt 数组归一成 { min, max } YYYY-MM-DD 范围。
 * 全部消息无 sentAt 时返回 null。
 */
export function summarizeMessageDateRange(
  sentAtValues: Array<string | null | undefined>,
): { min: string; max: string } | null {
  const dates = sentAtValues
    .map(shanghaiCalendarDate)
    .filter((value): value is string => value !== null)
    .sort();
  if (dates.length === 0) return null;
  return { min: dates[0], max: dates.at(-1)! };
}

/**
 * 企业微信时间以中国教学日历解释。不能用 toISOString()，否则凌晨消息会被
 * 换算到前一天，进而错误绑定课次。非法时间只返回 null，由调用方走人工处理。
 */
export function shanghaiCalendarDate(value: string | null | undefined): string | null {
  if (!value) return null;
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return null;
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Shanghai",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(date);
  const year = parts.find((part) => part.type === "year")?.value;
  const month = parts.find((part) => part.type === "month")?.value;
  const day = parts.find((part) => part.type === "day")?.value;
  return year && month && day ? `${year}-${month}-${day}` : null;
}
