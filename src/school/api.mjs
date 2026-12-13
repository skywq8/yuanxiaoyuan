/**
 * 学校「智慧元小元」基础 API 封装
 * 支持外部注入 tokenFn / fetchImpl 便于离线单测
 */
import { makeSign } from '../core/clock.mjs';

export const BASE = 'https://xg.tjise.edu.cn/dr/api';
export const STU = 'https://xg.tjise.edu.cn/stu/';

export function parseCn(s) {
  const m = s && String(s).match(/(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2}):(\d{2})/);
  return m ? new Date(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]).getTime() : null;
}

/**
 * 创建学校 API 客户端
 */
export function createSchoolApi({
  tokenFn = () => '',
  fetchImpl = globalThis.fetch,
  baseUrl = BASE,
  getClockOffset = () => 0,
} = {}) {
  let _whoCache = { ts: 0, info: null, pending: null, lastGood: null, lastGoodTs: 0 };

  async function api(pathname, { method = 'GET', body, auth = true, tk, timeoutMs } = {}) {
    let res;
    try {
      const effectiveToken = tk || tokenFn();
      res = await fetchImpl(baseUrl + pathname, {
        method,
        headers: {
          'content-type': 'application/json',
          ...((auth && effectiveToken) ? { token: effectiveToken } : {}),
        },
        body: body ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(timeoutMs || 8000),
      });
    } catch (e) {
      const isTimeout = /timeout|abort|timed out/i.test(String(e?.message || e) + String(e?.cause || ''));
      return { status: 0, json: null, err: isTimeout ? 'timeout' : String(e?.message || e) };
    }
    let j = null;
    try {
      j = await res.json();
    } catch { /* ignore */ }
    return { status: res.status, json: j };
  }

  async function listActivities() {
    const out = [];
    const seen = new Set();
    for (let p = 1; p <= 4; p++) {
      const r = await api('/rjyHd/listActivity', { method: 'POST', body: { pageNum: p, pageSize: 50 } });
      if (r.json?.code !== 1) {
        if (p === 1) throw new Error('活动列表失败: ' + JSON.stringify(r.json || r.status));
        break;
      }
      const list = r.json.data?.list || [];
      for (const a of list) {
        if (!seen.has(a.id)) {
          seen.add(a.id);
          out.push(a);
        }
      }
      if (list.length < 50) break;
    }
    return out;
  }

  async function whoami(tk = tokenFn()) {
    try {
      const r = await fetchImpl(baseUrl + '/auth/info', {
        method: 'POST',
        headers: { 'content-type': 'application/json', token: tk },
        body: '{}',
        signal: AbortSignal.timeout(2000),
      });
      const j = await r.json();
      if (j?.code === 1 && j?.data?.xh) return j.data;
    } catch { /* ignore */ }
    return null;
  }

  // 10s TTL + stale-while-error（60s 内沿用上次成功结果，避免 UI 闪「未登录」）
  function whoamiCached() {
    if (Date.now() - _whoCache.ts < 10_000) return Promise.resolve(_whoCache.info);
    if (!_whoCache.pending) {
      _whoCache.pending = whoami()
        .then((i) => {
          if (i) {
            _whoCache.lastGood = i;
            _whoCache.lastGoodTs = Date.now();
          }
          _whoCache = {
            ts: Date.now(),
            info: i,
            pending: null,
            lastGood: _whoCache.lastGood,
            lastGoodTs: _whoCache.lastGoodTs,
          };
          return i;
        })
        .catch(() => {
          _whoCache = {
            ts: Date.now(),
            info: null,
            pending: null,
            lastGood: _whoCache.lastGood,
            lastGoodTs: _whoCache.lastGoodTs,
          };
          return null;
        });
    }
    const p = _whoCache.pending;
    return p.then((i) => i || (Date.now() - _whoCache.lastGoodTs < 60_000 ? _whoCache.lastGood : null));
  }

  async function getActivityDetail(id, tk = tokenFn()) {
    const r = await api(`/rjyHd/getInfo/${id}`, { tk });
    return r.json?.code === 1 ? r.json.data : null;
  }

  async function getUserStats(tk = tokenFn()) {
    try {
      const r = await api('/rjyHdCyr/getJoinInfo', { method: 'POST', body: {}, tk });
      if (r.json?.code === 1) return r.json.data;
    } catch { /* ignore */ }
    return null;
  }

  async function cancelSignUp(id, tk = tokenFn()) {
    const r = await api('/rjyHdCyr/cancel/' + makeSign(id, Date.now() + getClockOffset()), { tk });
    return { ok: r.json?.code === 1, msg: r.json?.message || 'HTTP ' + r.status };
  }

  return {
    api,
    listActivities,
    whoami,
    whoamiCached,
    getActivityDetail,
    getUserStats,
    cancelSignUp,
    resetWhoCache: () => { _whoCache = { ts: 0, info: null, pending: null, lastGood: null, lastGoodTs: 0 }; },
  };
}
