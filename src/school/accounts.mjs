/**
 * 多账号缓存、独立策略过滤与子账号登录管理
 */
import fs from 'fs';
import { STU, parseCn } from './api.mjs';

const defaultSleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * 纯函数：按子账号有效性、类型偏好（types）与黑名单（block）过滤参与活动的子账号
 * 返回项保留原字段并附加 skipped / skipReason
 */
export function filterSubAccountsForActivity(subs, act) {
  const list = Array.isArray(subs) ? subs : [];
  const hdlx = act?.hdlx || '';
  const hdmc = act?.hdmc || '';
  return list.map((s) => {
    let skipReason = s?.valid ? '' : '登录失效';
    if (!skipReason && Array.isArray(s?.types) && s.types.length && hdlx && !s.types.includes(hdlx)) {
      skipReason = '类型不在其偏好';
    }
    if (!skipReason && Array.isArray(s?.block) && s.block.length && s.block.some((k) => hdmc.includes(k))) {
      skipReason = '命中其黑名单';
    }
    return { ...s, skipped: Boolean(skipReason), skipReason };
  });
}

/**
 * 创建多账号管理上下文
 */
export function createAccountsManager({
  storage,
  schoolApi,
  getClockOffset = () => 0,
  getGrabActive = () => 0,
  getScheduledGrabs = () => new Map(),
  withLoginFlow = (fn) => fn(),
  cdpDeps = null,
  ocrFn = async () => '',
  cdpPort = 9222,
  sleepFn = defaultSleep,
} = {}) {
  const subTokFile = storage.files.subtokens;
  const subTokens = new Map(Object.entries(storage.readJson(subTokFile, {}) || {}));
  const saveSubTokens = () => {
    try {
      fs.writeFileSync(subTokFile, JSON.stringify(Object.fromEntries(subTokens), null, 2));
    } catch { /* ignore */ }
  };

  let acctCache = { ts: 0, accts: null };

  async function buildAcctCache() {
    const list = (storage.cfg.accounts || []).filter((a) => a.enabled !== false);
    const probes = await Promise.all(list.map(async (acc) => {
      const tk = subTokens.get(acc.zjh) || '';
      const info = await schoolApi.whoami(tk).catch(() => null);
      return {
        zjh: acc.zjh,
        note: acc.note || '',
        token: tk,
        valid: Boolean(info),
        xm: info?.xm || acc.note || '',
        types: acc.types || [],
        block: acc.block || [],
      };
    }));
    acctCache = { ts: Date.now(), accts: probes };
    return probes;
  }

  async function loginSubAccount(acc) {
    return withLoginFlow(() => loginSubAccountInner(acc));
  }

  async function loginSubAccountInner(acc) {
    if (!cdpDeps || typeof cdpDeps.runStuLoginFlow !== 'function') {
      storage.log('⚠️ 未配置统一 CDP 登录引擎 runStuLoginFlow，跳过子账号登录');
      return null;
    }
    storage.log(`子账号登录: ${acc.zjh}${acc.note ? '(' + acc.note + ')' : ''}`);

    // 抢报运行中禁止登录，最多排队等待 5 分钟
    const waitStart = Date.now();
    let waited = false;
    while (getGrabActive() > 0 && Date.now() - waitStart < 300_000) {
      if (!waited) {
        storage.log('⏳ 抢报运行中, 登录排队等待...');
        waited = true;
      }
      await sleepFn(5000);
    }
    if (getGrabActive() > 0) {
      storage.log('⛔ 抢报持续运行超 5 分钟, 放弃本次子账号登录');
      return null;
    }

    return cdpDeps.runStuLoginFlow({
      zjh: acc.zjh,
      mm: acc.mm,
      label: `子账号 ${acc.zjh}`,
      clearExisting: true,
      budgetMs: 90_000,
      maxAttempts: 6,
      ocrFn,
      onSuccessToken: (tk, info) => {
        subTokens.set(acc.zjh, tk);
        saveSubTokens();
        storage.log(`✅ 子账号 ${acc.zjh} 登录成功: ${info?.xm || acc.note || acc.zjh}`);
      },
    });
  }

  async function ensureSubAccountTokens() {
    const list = (storage.cfg.accounts || []).filter((a) => a.enabled !== false);
    if (!list.length) return 0;
    storage.log(`准备 ${list.length} 个子账号登录态...`);
    let ok = 0;
    for (const acc of list) {
      if (getGrabActive() > 0) {
        storage.log(`⏳ 抢报运行中, 跳过子账号 ${acc.zjh} 登录(巡检稍后重试)`);
        continue;
      }
      const now = Date.now() + getClockOffset();
      const soon = [...getScheduledGrabs().values()].some((e) => {
        const t = parseCn(e.act?.bmkssj);
        return t && t > now && t - now < 300_000;
      });
      if (soon) {
        storage.log(`⏳ 5 分钟内有预约抢报, 跳过子账号 ${acc.zjh} 登录`);
        continue;
      }
      const tk = subTokens.get(acc.zjh) || '';
      if (await schoolApi.whoami(tk)) {
        ok += 1;
        continue;
      }
      const info = await loginSubAccount(acc).catch(() => null);
      if (info) ok += 1;
      else storage.log(`⚠️ 子账号 ${acc.zjh} 登录失败, 抢报时将显式标注为「未参与」`);
    }
    storage.log(`子账号就绪: ${ok}/${list.length}`);
    return ok;
  }

  return {
    subTokens,
    saveSubTokens,
    getAcctCache: () => acctCache,
    invalidateAcctCache: () => { acctCache = { ts: 0, accts: null }; },
    buildAcctCache,
    loginSubAccount,
    ensureSubAccountTokens,
    filterSubAccountsForActivity,
  };
}
