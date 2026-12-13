/**
 * 核心抢报引擎与名额回流探测
 * 抢报加固红线（禁止退化）：
 *  1. grabOnce 必带 token 头（绝不传 auth:false）并保持 1500ms 超时
 *  2. 登录互斥锁占用时开抢最多等待 3000ms；acctCache 过期最多等待 800ms
 *  3. 开抢前推送异步发出，绝不 await 阻塞抢报风暴
 *  4. notOpen 软状态绝不当终态 fatal；backflowIvSec 秒级最小钳制 5s
 */
import fs from 'fs';
import { makeSign } from '../core/clock.mjs';
import { filterSubAccountsForActivity } from '../school/accounts.mjs';

const defaultSleep = (ms) => new Promise((r) => setTimeout(r, ms));

// 报名响应状态三分类（对齐 contracts/school-api/signup-replies.json）
export const notOpen = (j) => /不在报名时间|尚未开始|未开始报名|报名未开始/.test(JSON.stringify(j || ''));
export const alreadyReg = (j) => /重复|已经报名|已报名/.test(JSON.stringify(j || ''));
export const isFull = (j) => /已满|人数满|名额满|满员/.test(JSON.stringify(j || ''));
export const fatal = (j) => /重复|已经报名|已报名|活动不存在|报名已结束|时间冲突/.test(JSON.stringify(j || ''));

/**
 * 统一响应分类器：success | notOpen | isFull | alreadyReg | fatal | transient
 */
export function classifyReply(j) {
  if (!j) return 'transient';
  if (j.code === 1) return 'success';
  if (notOpen(j)) return 'notOpen';
  if (isFull(j)) return 'isFull';
  if (/活动不存在|报名已结束|时间冲突/.test(JSON.stringify(j))) return 'fatal';
  if (alreadyReg(j)) return 'alreadyReg';
  if (fatal(j)) return 'fatal';
  return 'transient';
}

/**
 * 计算回流探测有效间隔（秒）
 * backflowProbeSec > 0 优先（最小钳制 5s），否则回落分钟档 × 60
 */
export function backflowIvSec(cfgLike = {}) {
  const s = Number(cfgLike?.backflowProbeSec) || 0;
  if (s > 0) return Math.max(5, s);
  const m = Number(cfgLike?.backflowProbeMin) || 3;
  return Math.max(1, m) * 60;
}

export function friendlyMsg(raw) {
  const s = String(raw || '');
  if (!s) return '未知响应';
  if (alreadyReg(s)) return '此前已报名';
  if (notOpen(s)) return '报名未开始';
  if (isFull(s)) return '名额已满';
  return s.slice(0, 80);
}

/**
 * 创建抢报引擎上下文
 */
export function createGrabEngine({
  storage,
  schoolApi,
  accountsManager,
  getClockOffset = () => 0,
  isLoginBusy = () => false,
  pushFn = async () => {},
  sleepFn = defaultSleep,
} = {}) {
  const grabRunningIds = new Set();
  const grabCancelSet = new Set();
  const grabStatus = {};
  const backflowTimers = new Map();
  let grabActive = 0;
  let backflowRot = 0;
  let lastAutoTuneAt = 0;

  function recordGrabStats(entry) {
    try {
      fs.appendFileSync(storage.files.grabstats, JSON.stringify(entry) + '\n');
    } catch { /* ignore */ }
  }

  function autoTuneIfNeeded(avgLatMs) {
    if (storage.cfg.autoTune === false) return;
    if (Date.now() - lastAutoTuneAt < 3600_000) return;
    if (!Number.isFinite(avgLatMs) || avgLatMs <= 0) return;
    lastAutoTuneAt = Date.now();
    const cur = Number(storage.cfg.grabIntervalMs) || 200;
    let next = cur;
    if (avgLatMs > 600 && cur < 260) next = Math.min(260, cur + 30);
    else if (avgLatMs < 180 && cur > 150) next = Math.max(150, cur - 15);
    if (next !== cur) {
      storage.cfg.grabIntervalMs = next;
      try { storage.saveCfg(); } catch { /* ignore */ }
      storage.log(`⚙️ 自适应调参: 平均延迟 ${Math.round(avgLatMs)}ms → grabIntervalMs ${cur}ms → ${next}ms`);
    }
  }

  async function grabOnce(id, tk) {
    const t0 = Date.now();
    // 绝不传 auth:false — 必须携带 token 头；保持 1500ms 超时
    const r = await schoolApi.api('/rjyHdCyr/signUp/' + makeSign(id, Date.now() + getClockOffset()), {
      tk,
      timeoutMs: 1500,
    });
    return {
      ok: r.json?.code === 1,
      msg: r.json?.message || (r.err === 'timeout' ? '请求超时' : 'HTTP ' + r.status),
      raw: r.json,
      ms: Date.now() - t0,
    };
  }

  function scheduleBackflow(act) {
    if (!act?.id || backflowTimers.has(act.id)) return;
    const ivSec = backflowIvSec(storage.cfg);
    storage.log(`♻️ 「${act.hdmc}」已满员，启动名额回流探测（每 ${ivSec}s 一次）`);
    const timer = setInterval(async () => {
      if (grabCancelSet.has(act.id) || !storage.fullSet.has(act.id)) {
        clearInterval(timer);
        backflowTimers.delete(act.id);
        return;
      }
      const pool = [{ label: '我', tk: storage.getToken() }];
      const cached = accountsManager?.getAcctCache()?.accts || [];
      for (const s of filterSubAccountsForActivity(cached, act)) {
        if (!s.skipped && s.token) pool.push({ label: s.note || s.zjh, tk: s.token });
      }
      const probe = pool[backflowRot++ % pool.length];
      if (!probe?.tk) return;
      const res = await grabOnce(act.id, probe.tk).catch(() => ({ ok: false, msg: '异常', raw: null }));
      const kind = classifyReply(res.raw);
      if (kind === 'success' || kind === 'alreadyReg') {
        storage.fullSet.delete(act.id);
        storage.saveFullSet();
        clearInterval(timer);
        backflowTimers.delete(act.id);
        storage.log(`🎉 回流补抢命中: 「${act.hdmc}」(${probe.label})`);
        storage.addHistory('grab', `回流补抢成功: ${act.hdmc} (${probe.label})`);
        pushFn('🎉 回流补抢成功', `**${act.hdmc}**\n> 账号: ${probe.label}`).catch(() => {});
      }
    }, ivSec * 1000);
    if (typeof timer.unref === 'function') timer.unref();
    backflowTimers.set(act.id, timer);
  }

  async function runGrab(act, durationSec) {
    if (grabRunningIds.has(act.id)) {
      storage.log(`⏭️ 「${act.hdmc}」已在抢报中, 忽略重复触发`);
      grabStatus[act.id] = grabStatus[act.id] || { state: 'running', msg: '已在抢报中(去重)', ts: Date.now() };
      return false;
    }
    grabRunningIds.add(act.id);
    grabCancelSet.delete(act.id);
    try {
      // 登录流程占用互斥锁时最多等待 3000ms，超时直接开抢
      if (isLoginBusy()) {
        const t0 = Date.now();
        while (isLoginBusy() && Date.now() - t0 < 3000) await sleepFn(200);
        if (isLoginBusy()) storage.log('⚠️ 登录流程占用中, 放弃等待, 直接开抢');
      }
      grabActive += 1;
      try {
        return await runGrabInner(act, durationSec);
      } finally {
        grabActive -= 1;
      }
    } finally {
      grabRunningIds.delete(act.id);
    }
  }

  async function runGrabInner(act, durationSec) {
    const dur = durationSec || storage.cfg.grabDurationSec || 180;
    const FAST = Math.max(120, storage.cfg.grabIntervalMs || 180);
    const STORM_GAP = 90;
    const stormRounds = Math.max(2, Math.min(10, Math.round((Number(storage.cfg.grabBurst) || 3) * 2.5)));
    const DIRTY = Math.max(1, Math.min(12, Math.round(Number(storage.cfg.grabDirtyShots) || 1)));

    const accts = [{
      zjh: 'me', label: '我', tk: storage.getToken(),
      done: false, ok: false, already: false, msg: '', skipped: false, skipReason: '', notOpen: false,
    }];

    // 开抢路径零阻塞：acctCache 过期最多等待 800ms
    const cached = accountsManager?.getAcctCache();
    let subs = (cached && Date.now() - cached.ts < 300_000 && cached.accts) ? cached.accts : null;
    if (!subs && accountsManager) {
      const buildP = accountsManager.buildAcctCache().catch(() => []);
      subs = await Promise.race([buildP, sleepFn(800).then(() => accountsManager.getAcctCache()?.accts || [])]);
    }
    for (const s of filterSubAccountsForActivity(subs || [], act)) {
      accts.push({
        zjh: s.zjh, label: s.note || s.zjh, tk: s.token,
        done: false, ok: false, already: false, msg: '',
        skipped: s.skipped, skipReason: s.skipReason, notOpen: false,
      });
    }

    const partN = accts.filter((a) => !a.skipped).length;
    const skipN = accts.length - partN;
    storage.log(`>>> 开始抢: ${act.hdmc} (账号 ${accts.length} 个: 参与 ${partN}${skipN ? ', 未参与 ' + skipN : ''}, 黄金风暴模式)`);
    storage.grabLog(`START ${act.id} ${act.hdmc} part=${partN} dirty=${DIRTY} storm=${stormRounds}`);
    grabStatus[act.id] = { state: 'running', msg: `抢报中(参与${partN}${skipN ? '/未参与' + skipN : ''})...`, ts: Date.now() };

    const snap = () => {
      grabStatus[act.id].accts = accts.map((a) => ({
        label: a.label,
        ok: a.ok,
        skipped: Boolean(a.skipped),
        msg: a.skipped
          ? `⛔ 未参与(${a.skipReason})`
          : a.done
            ? (a.ok ? (a.already ? '☑ 此前已报名' : '✅ 已抢到') : friendlyMsg(a.msg))
            : (a.msg ? friendlyMsg(a.msg) + ' (重试中)' : '排队中'),
      }));
    };
    snap();

    // 开抢推送异步发出，绝不 await 阻塞抢报风暴
    pushFn('⚡ 开始抢报', `**${act.hdmc}**\n> 参与账号: ${partN}/${accts.length}`).catch(() => {});

    const stats = { start: Date.now(), rounds: 0, firstHitMs: 0, hitRound: 0, lat: [] };
    const maxInFlight = Math.max(8, DIRTY * Math.max(1, partN));
    let inFlight = 0;
    const deadline = Date.now() + dur * 1000;
    let sawFull = false;

    const fireAccount = async (a) => {
      if (a.skipped || a.done) return;
      if (a.zjh === 'me') a.tk = storage.getToken();
      if (!a.tk) {
        a.msg = '无有效登录态';
        return;
      }
      if (inFlight >= maxInFlight) return;
      inFlight += 1;
      try {
        const res = await grabOnce(act.id, a.tk);
        stats.lat.push(res.ms);
        a.msg = res.msg;
        const kind = classifyReply(res.raw);
        if (kind === 'success' || kind === 'alreadyReg') {
          a.done = true;
          a.ok = true;
          a.already = kind === 'alreadyReg';
          if (!stats.firstHitMs) {
            stats.firstHitMs = Date.now() - stats.start;
            stats.hitRound = stats.rounds;
          }
          storage.grabLog(`HIT ${act.id} ${a.label} round=${stats.rounds} ms=${res.ms} already=${a.already}`);
        } else if (kind === 'isFull') {
          sawFull = true;
          a.done = true;
          storage.grabLog(`FULL ${act.id} ${a.label} ${res.msg}`);
        } else if (kind === 'fatal') {
          a.done = true;
          storage.grabLog(`FATAL ${act.id} ${a.label} ${res.msg}`);
        } else if (kind === 'notOpen') {
          // 软状态：绝不当终态 fatal，继续预热重试
          a.notOpen = true;
        }
      } catch (e) {
        a.msg = e.message || '请求异常';
      } finally {
        inFlight -= 1;
      }
    };

    while (Date.now() < deadline && !grabCancelSet.has(act.id)) {
      const pending = accts.filter((a) => !a.skipped && !a.done);
      if (!pending.length) break;
      stats.rounds += 1;
      const shots = stats.rounds === 1 ? DIRTY : 1;
      const tasks = [];
      for (const a of pending) {
        for (let s = 0; s < shots; s++) tasks.push(fireAccount(a));
      }
      await Promise.allSettled(tasks);
      snap();
      if (accts.every((a) => a.skipped || a.done)) break;
      await sleepFn(stats.rounds < stormRounds ? STORM_GAP : FAST);
    }

    const okCount = accts.filter((a) => a.ok).length;
    const cancelled = grabCancelSet.has(act.id);
    grabStatus[act.id].state = okCount > 0 ? 'ok' : (cancelled ? 'cancelled' : (sawFull ? 'full' : 'done'));
    grabStatus[act.id].msg = okCount > 0
      ? `成功 ${okCount}/${partN}`
      : (cancelled ? '已手动停止' : (sawFull ? '名额已满（已转回流探测）' : '本轮结束未命中'));
    grabStatus[act.id].ts = Date.now();
    snap();

    if (sawFull && okCount === 0 && !cancelled) {
      storage.fullSet.add(act.id);
      storage.saveFullSet();
      scheduleBackflow(act);
    }

    const avgLat = stats.lat.length ? stats.lat.reduce((x, y) => x + y, 0) / stats.lat.length : 0;
    recordGrabStats({
      ts: new Date().toISOString(),
      id: act.id,
      title: act.hdmc,
      rounds: stats.rounds,
      firstHitMs: stats.firstHitMs,
      hitRound: stats.hitRound,
      avgLatMs: Math.round(avgLat),
      okCount,
      partN,
    });
    autoTuneIfNeeded(avgLat);

    const summary = accts.map((a) => `- ${a.label}: ${a.skipped ? `未参与(${a.skipReason})` : a.ok ? (a.already ? '此前已报名' : '已抢到') : friendlyMsg(a.msg)}`).join('\n');
    storage.addHistory('grab', `${act.hdmc}: ${grabStatus[act.id].msg}`);
    pushFn(okCount > 0 ? '✅ 抢报完成' : '⚠️ 抢报结束', `**${act.hdmc}**\n${summary}`).catch(() => {});
    return okCount > 0;
  }

  return {
    grabRunningIds,
    grabCancelSet,
    grabStatus,
    getGrabActive: () => grabActive,
    grabOnce,
    runGrab,
    runGrabInner,
    scheduleBackflow,
    cancelGrab: (id) => { grabCancelSet.add(id); },
    stopAllBackflow: () => {
      for (const timer of backflowTimers.values()) clearInterval(timer);
      backflowTimers.clear();
    },
  };
}
