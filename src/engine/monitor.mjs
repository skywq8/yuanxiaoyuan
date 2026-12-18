/**
 * 监控循环、活动定时预约与抢跑调度
 */
import { calibrateClock } from '../core/clock.mjs';
import { parseCn } from '../school/api.mjs';
import { findConflict } from './conflict.mjs';

const defaultSleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * 创建监控调度上下文
 */
export function createMonitor({
  storage,
  schoolApi,
  grabEngine,
  accountsManager,
  getClockOffset = () => 0,
  pushFn = async () => {},
  onActivitiesUpdated = () => {},
  sleepFn = defaultSleep,
  calibrateClockFn = calibrateClock,
  clockIntervalMs = 10 * 60_000,
} = {}) {
  const scheduledGrabs = new Map(); // id -> { act, timer, atMs, preTimer, cancelled }
  const detailCache = new Map(); // id -> { cap, xf, zb, hdjssj, lng, lat, raw }
  const notifiedIds = new Set();
  const preNotified = new Set();
  const actNoMap = new Map(); // no -> act.id
  let activitiesCache = [];
  let monitorRunning = false;
  let pollTimer = null;
  let clockTimer = null;
  let lastPollAt = 0;

  function shouldAutoGrab(a) {
    if (!a || a.bmzt === 1) return false;
    const kwHit = (storage.cfg.autoGrab || []).some((k) => k && (a.hdmc || '').includes(k));
    if (storage.cfg.autoGrabAll === false && !kwHit) return false;
    if ((storage.cfg.grabTypes || []).length && !storage.cfg.grabTypes.includes(a.hdlx)) return false;
    if ((storage.cfg.blockKeywords || []).some((k) => k && (a.hdmc || '').includes(k))) return false;
    return true;
  }

  function buildActNumbers() {
    actNoMap.clear();
    const now = Date.now() + getClockOffset();
    const cand = activitiesCache
      .filter((a) => a.bmzt !== 1 && !storage.fullSet.has(a.id) && (!parseCn(a.bmjssj) || parseCn(a.bmjssj) > now))
      .sort((x, y) => (parseCn(x.bmkssj) || 0) - (parseCn(y.bmkssj) || 0));
    cand.forEach((a, i) => actNoMap.set(i + 1, a.id));
    return cand;
  }

  function actNoOf(id) {
    for (const [n, aid] of actNoMap) if (aid === id) return n;
    return 0;
  }

  function resolveActNo(input) {
    const m = String(input || '').trim().match(/^#(\d{1,3})$/);
    if (!m) return null;
    const id = actNoMap.get(Number(m[1]));
    return id ? (activitiesCache.find((a) => a.id === id) || null) : null;
  }

  function cancelScheduled(id, reason = '已取消预约') {
    const entry = scheduledGrabs.get(id);
    if (!entry) return false;
    if (entry.timer) clearTimeout(entry.timer);
    if (entry.preTimer) clearTimeout(entry.preTimer);
    scheduledGrabs.delete(id);
    storage.log(`🛑 取消预约: ${entry.act?.hdmc || id} (${reason})`);
    storage.addHistory('cancel', `取消预约: ${entry.act?.hdmc || id}`);
    return true;
  }

  async function runGrabAt(act, entry) {
    if (entry && !scheduledGrabs.has(act.id)) return;
    scheduledGrabs.delete(act.id);

    // 开抢前预热：校准时钟与子账号缓存（不阻断超过 3s）
    const warmStart = Date.now();
    await Promise.race([
      Promise.allSettled([
        calibrateClockFn({ tokenFn: storage.getToken, logFn: storage.log }),
        accountsManager ? accountsManager.buildAcctCache() : Promise.resolve([]),
      ]),
      sleepFn(3000),
    ]);
    storage.log(`🔥 开抢预热完成 (${Date.now() - warmStart}ms): ${act.hdmc}`);
    await grabEngine.runGrab(act);
  }

  function scheduleGrab(act, force = false) {
    if (!act?.id || scheduledGrabs.has(act.id)) return false;
    const openMs = parseCn(act.bmkssj);
    if (!openMs) return false;

    if (storage.cfg.conflictWarn !== false && !force) {
      const enrolled = activitiesCache.filter((a) => a.bmzt === 1);
      const conflict = findConflict(act, enrolled, [...scheduledGrabs.values()]);
      if (conflict) {
        storage.log(`⚠️ 冲突预警暂停自动预约: 「${act.hdmc}」与「${conflict.hdmc}」时间重叠`);
        storage.addHistory('conflict', `冲突拦截: ${act.hdmc} vs ${conflict.hdmc}`);
        return false;
      }
    }

    const earlyMs = Math.max(300, Math.min(5000, Number(storage.cfg.grabEarlyMs) || 2000));
    const targetMs = openMs - earlyMs;
    const waitMs = targetMs - (Date.now() + getClockOffset());
    const entry = { act, atMs: targetMs, openMs, timer: null, preTimer: null };
    scheduledGrabs.set(act.id, entry);

    if (waitMs <= 0) {
      storage.log(`⚡ 立即触发追抢: ${act.hdmc}`);
      runGrabAt(act, entry).catch(() => {});
    } else {
      entry.timer = setTimeout(() => {
        runGrabAt(act, entry).catch(() => {});
      }, Math.min(waitMs, 2147483640));
      if (typeof entry.timer.unref === 'function') entry.timer.unref();
      storage.log(`⏰ 已预约抢报: ${act.hdmc}（${act.bmkssj}，提前 ${earlyMs}ms）`);
    }
    return true;
  }

  async function refreshActivities() {
    const list = await schoolApi.listActivities();
    activitiesCache = list;
    buildActNumbers();
    onActivitiesUpdated(list);
    return list;
  }

  async function monitorCycle() {
    if (!monitorRunning) return;
    lastPollAt = Date.now();
    try {
      const list = await refreshActivities();
      const now = Date.now() + getClockOffset();
      const chaseMs = Math.max(1, Number(storage.cfg.chaseWindowMin) || 2) * 60_000;

      for (const a of list) {
        if (!notifiedIds.has(a.id)) {
          notifiedIds.add(a.id);
          if (a.bmzt !== 1) {
            storage.addHistory('new', `发现活动: ${a.hdmc}`);
          }
        }
        if (!shouldAutoGrab(a) || storage.fullSet.has(a.id) || scheduledGrabs.has(a.id)) continue;
        const openMs = parseCn(a.bmkssj);
        const closeMs = parseCn(a.bmjssj);
        if (!openMs) continue;
        if (closeMs && closeMs <= now) continue;

        // 报名前倒计时提醒
        for (const min of (storage.cfg.preNotifyMinutes || [])) {
          const key = `${a.id}:${min}`;
          const diff = openMs - now;
          if (!preNotified.has(key) && diff > 0 && diff <= min * 60_000) {
            preNotified.add(key);
            pushFn(`⏳ 报名前 ${min} 分钟提醒`, `**${a.hdmc}**\n> 开始: ${a.bmkssj}`).catch(() => {});
          }
        }

        if (openMs > now || (now - openMs <= chaseMs)) {
          scheduleGrab(a);
        }
      }
    } catch (e) {
      storage.log('监控轮询失败:', e.message);
    }
  }

  function startMonitor() {
    if (monitorRunning) return false;
    monitorRunning = true;
    const ivSec = Math.max(8, Number(storage.cfg.pollIntervalSec) || 30);
    storage.log(`🟢 监控已启动（每 ${ivSec}s 轮询）`);
    // 对齐原版 38b777a（2B）：启动监控即校准一次时钟，并每 10 分钟定时重校
    Promise.resolve(calibrateClockFn({ tokenFn: storage.getToken, logFn: storage.log })).catch(() => {});
    clockTimer = setInterval(
      () => Promise.resolve(calibrateClockFn({ tokenFn: storage.getToken, logFn: storage.log })).catch(() => {}),
      clockIntervalMs,
    );
    if (typeof clockTimer.unref === 'function') clockTimer.unref();
    monitorCycle().catch(() => {});
    pollTimer = setInterval(() => monitorCycle().catch(() => {}), ivSec * 1000);
    if (typeof pollTimer.unref === 'function') pollTimer.unref();
    return true;
  }

  function stopMonitor() {
    monitorRunning = false;
    if (pollTimer) {
      clearInterval(pollTimer);
      pollTimer = null;
    }
    if (clockTimer) {
      clearInterval(clockTimer);
      clockTimer = null;
    }
    for (const entry of scheduledGrabs.values()) {
      if (entry.timer) clearTimeout(entry.timer);
      if (entry.preTimer) clearTimeout(entry.preTimer);
    }
    scheduledGrabs.clear();
    storage.log('⏹️ 监控已停止');
    return true;
  }

  async function getDetail(id) {
    if (!id) return null;
    if (detailCache.has(id)) return detailCache.get(id);
    try {
      const d = await schoolApi.getActivityDetail(id);
      if (d) {
        const entry = {
          id,
          cap: d.rsxz ?? d.cap ?? null,
          xf: d.xf ?? null,
          zb: d.zbdw || d.zb || null,
          hdjssj: d.hdjssj || null,
          lng: parseFloat(d.dkdjd) || null,
          lat: parseFloat(d.dkdwd) || null,
          raw: d,
        };
        detailCache.set(id, entry);
        return entry;
      }
    } catch { /* ignore */ }
    return null;
  }

  function buildScheduledList() {
    return [...scheduledGrabs.entries()]
      .filter(([, e]) => e && !e.cancelled && e.act)
      .map(([id, e]) => ({
        id,
        hdmc: e.act.hdmc,
        bmkssj: e.act.bmkssj,
        hdlx: e.act.hdlx,
        hdjssj: e.act.hdjssj || null,
      }));
  }

  function getMonitorState() {
    return {
      running: monitorRunning,
      known: notifiedIds.size,
      scheduled: scheduledGrabs.size,
    };
  }

  function getEnrolledStats() {
    const enrolled = activitiesCache.filter((a) => a.bmzt === 1);
    let credits = 0;
    for (const a of enrolled) {
      const det = detailCache.get(a.id);
      const val = parseFloat(det?.xf ?? a.xf) || 0;
      credits += val;
    }
    return { enrolledCount: enrolled.length, credits };
  }

  return {
    scheduledGrabs,
    detailCache,
    getDetail,
    getActivities: () => activitiesCache,
    isRunning: () => monitorRunning,
    getLastPollAt: () => lastPollAt,
    getMonitorState,
    getEnrolledStats,
    buildScheduledList,
    buildActNumbers,
    actNoOf,
    resolveActNo,
    shouldAutoGrab,
    scheduleGrab,
    cancelScheduled,
    refreshActivities,
    runGrabAt,
    startMonitor,
    stopMonitor,
    findConflict: (act) => {
      const enrolled = activitiesCache.filter((a) => a.bmzt === 1);
      return findConflict(act, enrolled, [...scheduledGrabs.values()]);
    },
  };
}
