/**
 * 活动举办时间冲突检测（纯函数，支持零副作用离线单测）
 * 规则：
 *  - 与已报名或已预约活动举办时段 [hdkssj, hdjssj] 求交集（缺结束时间按 +2h 估算）
 *  - 首尾刚好相接（end === start）不算冲突
 *  - 同一活动 ID 不与自身冲突
 *  - 时间字段缺失或非法时安全返回 null
 */
import { parseCn } from '../school/api.mjs';

export function getActivityRange(act) {
  const start = parseCn(act?.hdkssj);
  if (!start) return null;
  const end = parseCn(act?.hdjssj) || (start + 2 * 3600_000);
  return { start, end };
}

/**
 * 检测目标活动是否与已报名或已预约活动举办时间重叠
 * @param {object} act 待检查活动
 * @param {Array<object>} [enrolledList=[]] 已报名活动列表
 * @param {Array<object>} [scheduledList=[]] 已预约抢报活动列表
 * @returns {object|null} 命中的冲突活动对象，无冲突返回 null
 */
export function findConflict(act, enrolledList = [], scheduledList = []) {
  const range = getActivityRange(act);
  if (!range) return null;
  const candidates = [...(Array.isArray(enrolledList) ? enrolledList : []), ...(Array.isArray(scheduledList) ? scheduledList : [])];
  for (const item of candidates) {
    const other = item?.act || item;
    if (!other || other.id === act?.id) continue;
    const oRange = getActivityRange(other);
    if (!oRange) continue;
    if (range.start < oRange.end && oRange.start < range.end) {
      return other;
    }
  }
  return null;
}
