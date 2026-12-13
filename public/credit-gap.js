/**
 * 二课学分缺口纯计算模块（无 DOM 依赖，同时供 Node 离线单测与浏览器前端复用）
 * 仅依据用户按学期自行填写的 termGoals 计算缺口，绝不硬编码任何学校政策或修改既有类目键名
 */

/**
 * 计算各模块学分缺口
 * @param {Array<{key: string, name?: string, val?: number}>} modules
 * @param {Record<string, number|string>} termGoals
 * @returns {{ byKey: Record<string, {key: string, name: string, actual: number, target: number, gap: number}>, gaps: Array<{key: string, name: string, actual: number, target: number, gap: number}>, totalGap: number }}
 */
export function computeCreditGaps(modules = [], termGoals = {}) {
  const byKey = {};
  const gaps = [];
  let totalGap = 0;

  if (!termGoals || typeof termGoals !== 'object') {
    return { byKey, gaps, totalGap: 0 };
  }

  for (const mod of modules || []) {
    if (!mod || !mod.key) continue;
    const rawTarget = termGoals[mod.key];
    if (rawTarget === undefined || rawTarget === null || rawTarget === '') continue;
    const target = Number(rawTarget);
    if (!Number.isFinite(target) || target <= 0) continue;

    const actual = Number(mod.val) || 0;
    const gap = Math.max(0, Number((target - actual).toFixed(2)));
    const entry = {
      key: mod.key,
      name: String(mod.name || mod.key),
      actual,
      target,
      gap,
    };
    byKey[mod.key] = entry;
    if (gap > 0) {
      gaps.push(entry);
      totalGap = Number((totalGap + gap).toFixed(2));
    }
  }

  return { byKey, gaps, totalGap };
}

/**
 * 判断单个活动是否能补足当前某个有缺口的二课类目
 * @param {{hdlx?: string, hdmc?: string}} act
 * @param {{ gaps?: Array<{key: string, name: string, actual: number, target: number, gap: number}> }} gapResult
 */
export function matchActivityGap(act, gapResult) {
  const gaps = gapResult?.gaps;
  if (!act || !Array.isArray(gaps) || !gaps.length) return null;
  const hdlx = String(act.hdlx || '');
  if (!hdlx) return null;
  for (const g of gaps) {
    if (g.gap > 0 && (hdlx === g.name || hdlx.includes(g.name) || g.name.includes(hdlx))) {
      return g;
    }
  }
  return null;
}
