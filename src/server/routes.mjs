/**
 * HTTP 路由表与请求分发器（仅绑定 127.0.0.1 回环，远程请求严格限制在 phoneRoutes 白名单）
 * 已对齐 HEAD:yxy-server.mjs 全部 65 个路由、/api/msg-file 与完整 /api/state 结构
 * 保留 /api/report 既有 sxcz/sjxx/sswh 映射（Phase 2 实机核实后再调整）
 */
import fs from 'fs';
import http from 'http';
import path from 'path';
import { getClockCalibratedAt, getClockOffset, calibrateClock } from '../core/clock.mjs';
import { encryptSecret, decryptSecret, stripTags } from '../core/security.mjs';
import { DEFAULT_CFG, isMask, lanUrl } from '../core/storage.mjs';
import { STU } from '../school/api.mjs';
import { createPhoneService, DENIED_REMOTE } from './phone.mjs';
import { createCampusRoutes } from './routes-campus.mjs';
import { buildDiagnosticBundle, buildPrecheck, buildSysinfo } from './diagnostic.mjs';

/**
 * 创建 HTTP 服务器
 */
export function createHttpServer({
  appDir = process.cwd(),
  htmlDesktop,
  htmlMobile,
  port = 8899,
  deps,
} = {}) {
  const {
    storage,
    schoolApi,
    accountsManager,
    grabEngine,
    monitor,
    pushService,
    feishuBot,
    ocrClient,
    cdpManager,
    idaasUrp,
    onShutdown = () => process.exit(0),
  } = deps;

  const bootId = 'b' + Date.now().toString(36);
  let appVersion = '1.0.0';
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(appDir, 'package.json'), 'utf8'));
    if (pkg?.version) appVersion = String(pkg.version);
  } catch { /* ignore */ }
  let statsCache = null;

  async function getReport() {
    const tk = storage.getToken();
    let xn = '2026-2027';
    let xq = '第一学期';
    try {
      const r = await schoolApi.api('/upms/term/api/now', { tk });
      if (r.json?.code === 1 && r.json.data) {
        xn = r.json.data.xn || xn;
        xq = r.json.data.xq || xq;
      }
    } catch { /* ignore */ }
    const xh = (await schoolApi.whoami())?.xh || '';
    const out = { xn, xq, modules: [], total: null, bonus: [], minus: [], types: [] };
    try {
      const r = await schoolApi.api('/rjySjcj/detail', { method: 'POST', body: { xq, xn, xh }, tk });
      const d = r.json?.data || {};
      // 已于学校「二课成绩单」与「学分申请」实机交叉核实官方 8 维中文名称
      const names = {
        sxcz: '思想成长',
        sjxx: '实践学习',
        jycy: '就业创业',
        sswh: '宿舍文化',
        ydjk: '运动健康',
        jshj: '竞赛获奖',
        zttg: '主题投稿',
        xqzj: '学期总结',
      };
      out.modules = Object.keys(names).map((k) => ({ key: k, name: names[k], val: parseFloat(d[k]) || 0, grade: d[k + 'Jg'] || '-' }));
      out.total = parseFloat(d.zf) || 0;
      out.xm = stripTags(d.xm);
      out.gsmc = stripTags(d.gsmc);
      out.xzb = stripTags(d.xzb);
    } catch { /* ignore */ }
    try {
      const r = await schoolApi.api('/rjySjcj/listScoreSituation', { method: 'POST', body: { xq, xn, xh }, tk });
      if (r.json?.code === 1 && r.json.data) {
        out.bonus = r.json.data.bonusList || [];
        out.minus = r.json.data.minusList || [];
      }
    } catch { /* ignore */ }
    try {
      const r = await schoolApi.api('/rjyHdCyr/countHdlx', { method: 'POST', body: {}, tk });
      if (r.json?.code === 1) out.types = r.json.data || [];
    } catch { /* ignore */ }
    try {
      const r = await schoolApi.api('/rjyWg/countWg', { method: 'POST', body: { xn, xq }, tk });
      if (r.json?.code === 1) out.wg = r.json.data;
    } catch { /* ignore */ }
    return { ok: true, ...out };
  }

  const phoneService = createPhoneService({
    appDir,
    storage,
    monitor,
    grabEngine,
    schoolApi,
    cdpManager,
    idaasUrp,
    port,
    getReport,
  });

  const campusRoutes = createCampusRoutes({
    storage,
    schoolApi,
    monitor,
    cdpManager,
    idaasUrp,
  });

  const routes = {
    ...campusRoutes,
    ...phoneService.phoneLocalRoutes,

    'GET /api/state': async () => {
      const info = await schoolApi.whoamiCached();
      const rawActs = monitor.getActivities();
      const detailCache = monitor.detailCache || new Map();
      if (typeof monitor.getDetail === 'function') {
        rawActs.filter((a) => !detailCache.has(a.id)).slice(0, 10).forEach((a) => { monitor.getDetail(a.id).catch(() => {}); });
      }
      if (typeof monitor.buildActNumbers === 'function') monitor.buildActNumbers();

      const acts = rawActs.map((a) => {
        const det = detailCache.get(a.id);
        const sch = monitor.scheduledGrabs.get(a.id);
        return {
          id: a.id,
          hdmc: stripTags(a.hdmc),
          hdlx: stripTags(a.hdlx),
          hddd: stripTags(a.hddd),
          bmkssj: a.bmkssj,
          bmjssj: a.bmjssj,
          hdkssj: a.hdkssj,
          hdjssj: a.hdjssj || det?.hdjssj || null,
          bmzt: a.bmzt,
          cap: det?.cap ?? null,
          xf: det?.xf ?? null,
          zb: det?.zb ?? null,
          no: (typeof monitor.actNoOf === 'function' ? monitor.actNoOf(a.id) : null) || null,
          full: storage.fullSet.has(a.id),
          grab: grabEngine.grabStatus[a.id] || null,
          scheduled: Boolean(sch && !sch.cancelled),
        };
      });

      const scheduledList = typeof monitor.buildScheduledList === 'function'
        ? monitor.buildScheduledList()
        : [...monitor.scheduledGrabs.entries()].filter(([, e]) => !e.cancelled).map(([id, e]) => ({
          id,
          hdmc: e.act?.hdmc || '',
          bmkssj: e.act?.bmkssj || '',
          hdlx: e.act?.hdlx || '',
          hdjssj: e.act?.hdjssj || null,
        }));

      const actIds = new Set(acts.map((a) => a.id));
      for (const [id, e] of monitor.scheduledGrabs.entries()) {
        if (e.cancelled || actIds.has(id) || !e.act) continue;
        const a = e.act;
        acts.push({
          id,
          hdmc: stripTags(a.hdmc),
          hdlx: stripTags(a.hdlx || '预约活动'),
          hddd: stripTags(a.hddd || ''),
          bmkssj: a.bmkssj,
          bmjssj: a.bmjssj || null,
          hdkssj: a.hdkssj || a.bmkssj,
          hdjssj: a.hdjssj || null,
          bmzt: a.bmzt || 0,
          cap: a.cap ?? null,
          xf: a.xf ?? null,
          zb: a.zb ?? null,
          full: false,
          grab: grabEngine.grabStatus[id] || null,
          scheduled: true,
        });
      }

      const types = [...new Set(rawActs.map((a) => a.hdlx).filter(Boolean))];
      if (!statsCache || Date.now() - statsCache.ts > 60_000) {
        const es = typeof monitor.getEnrolledStats === 'function'
          ? monitor.getEnrolledStats()
          : (() => {
            const enrolled = rawActs.filter((a) => a.bmzt === 1);
            const credits = enrolled.reduce((acc, a) => acc + (parseFloat(detailCache.get(a.id)?.xf ?? a.xf) || 0), 0);
            return { enrolledCount: enrolled.length, credits };
          })();
        const s = await schoolApi.getUserStats().catch(() => null);
        statsCache = { ts: Date.now(), enrolledCount: es.enrolledCount, credits: es.credits, cycs: s?.cycs ?? null };
      }

      const monState = typeof monitor.getMonitorState === 'function'
        ? monitor.getMonitorState()
        : { running: monitor.isRunning(), known: rawActs.length, scheduled: monitor.scheduledGrabs.size };
      const fsStatus = feishuBot.getStatus() || {};
      const off = getClockOffset();
      const calAt = getClockCalibratedAt();

      return {
        ok: true,
        bootId,
        user: info ? { xh: info.xh, xm: stripTags(info.xm), bj: stripTags(info.bj), xy: stripTags(info.xy) } : null,
        hasAccount: Boolean(storage.readJson(storage.files.account, null)?.zjh),
        ocrReady: await ocrClient.hasOcr(),
        config: storage.maskCfg(),
        consoleUrl: lanUrl(port),
        monitor: { running: Boolean(monState.running), known: monState.known || 0, scheduled: monState.scheduled || 0 },
        feishuBot: {
          started: Boolean(fsStatus.started ?? fsStatus.status === 'on'),
          configured: Boolean(fsStatus.configured ?? (storage.cfg.feishuAppId && storage.cfg.feishuAppSecret)),
          tokenDenied: Boolean(fsStatus.tokenDenied),
        },
        clock: { offsetMs: off, ok: Boolean(calAt), at: calAt },
        wsOk: typeof WebSocket !== 'undefined',
        activities: acts,
        scheduledList,
        types,
        subs: {
          ready: accountsManager.getAcctCache()?.accts || [],
          raw: (storage.cfg.accounts || []).map((a) => ({ zjh: a.zjh, note: a.note || '', enabled: a.enabled !== false })),
        },
        stats: statsCache,
        history: storage.getHistory().slice(-30),
        logs: storage.logs.slice(-150),
        smsPending: idaasUrp.isSmsPending(),
      };
    },

    'GET /api/detail': async (_b, q) => {
      const id = q?.get('id');
      const a = monitor.getActivities().find((x) => x.id === id);
      if (!a) return { ok: false, error: '活动不存在或未刷新列表' };
      const det = typeof monitor.getDetail === 'function' ? await monitor.getDetail(id) : null;
      return {
        ok: true,
        act: { id: a.id, hdmc: stripTags(a.hdmc), hdlx: stripTags(a.hdlx), hddd: stripTags(a.hddd), bmkssj: a.bmkssj, bmjssj: a.bmjssj, hdkssj: a.hdkssj, bmzt: a.bmzt },
        det: det || {},
        link: `${STU}#/secondClassroom/student/activity/studentActivity/activityDetails?activityId=${a.id}&from=acList`,
      };
    },

    'POST /api/sms-code': async (b) => ({ ok: idaasUrp.submitSmsCode(b?.code) }),
    'POST /api/idaas/login': async () => idaasUrp.idaasLogin({ headed: false }),
    'POST /api/idaas-headed': async () => idaasUrp.idaasLogin({ headed: true }),
    'GET /api/idaas/status': async () => idaasUrp.getIdaasStatus(),
    'POST /api/push-menu': async () => ({ ok: await pushService.pushMenu() }),
    'POST /api/test-push': async () => ({ ok: await pushService.push('🤖 元小元控制台', '测试消息: 通道畅通! 新活动/报名提醒/抢报结果会推到这里。') }),
    'POST /api/feishu-check': async () => feishuBot.checkFeishuApp(),

    'GET /api/precheck': async () => buildPrecheck({
      storage,
      schoolApi,
      monitor,
      ocrClient,
      clockOffset: getClockOffset(),
      clockCalibratedAt: getClockCalibratedAt(),
      stripTagsFn: stripTags,
    }),

    'POST /api/refresh': async () => {
      const list = await monitor.refreshActivities();
      return { ok: true, count: list.length };
    },
    'POST /api/monitor': async (b) => {
      if (b?.action === 'start') {
        if (!(await schoolApi.whoami())) return { ok: false, error: '登录状态无效, 请先点「重新登录」' };
        monitor.startMonitor();
        await monitor.refreshActivities().catch(() => {});
      } else {
        monitor.stopMonitor();
      }
      return { ok: true, monitor: monitor.isRunning() };
    },
    'POST /api/login': async () => {
      cdpManager.autoLogin().then(() => monitor.refreshActivities()).catch((e) => storage.log('重登失败:', e.message));
      return { ok: true };
    },
    'POST /api/relogin': async () => {
      cdpManager.autoLogin().then(() => monitor.refreshActivities()).catch((e) => storage.log('重登失败:', e.message));
      return { ok: true };
    },
    'POST /api/calibrate': async () => ({ ok: true, ...(await calibrateClock({ tokenFn: storage.getToken, logFn: storage.log })) }),
    'POST /api/grab': async (b) => {
      const kw = String(b?.keyword || b?.id || '').trim();
      const target = monitor.resolveActNo(kw) || monitor.getActivities().find((a) => String(a.id) === kw || (a.hdmc || '').includes(kw));
      if (!target) return { ok: false, error: `未找到匹配活动: ${kw}` };
      grabEngine.runGrab(target).catch(() => {});
      return { ok: true, target: { id: target.id, hdmc: stripTags(target.hdmc) } };
    },
    'POST /api/cancel-grab': async (b) => {
      if (b?.id) {
        grabEngine.cancelGrab(b.id);
        monitor.cancelScheduled(b.id, '控制台取消');
      }
      return { ok: true };
    },
    'POST /api/cancel-enroll': async (b) => schoolApi.cancelSignUp(b?.id),
    'GET /api/report': getReport,
    'GET /api/stats': async () => {
      const detailCache = monitor.detailCache || new Map();
      const es = typeof monitor.getEnrolledStats === 'function'
        ? monitor.getEnrolledStats()
        : (() => {
          const enrolled = monitor.getActivities().filter((a) => a.bmzt === 1);
          const credits = enrolled.reduce((s, a) => s + (parseFloat(detailCache.get(a.id)?.xf ?? a.xf) || 0), 0);
          return { enrolledCount: enrolled.length, credits };
        })();
      const u = await schoolApi.getUserStats();
      statsCache = { ts: Date.now(), enrolledCount: es.enrolledCount, credits: es.credits, cycs: u?.cycs ?? null };
      return { ok: true, ...statsCache };
    },
    'GET /api/grabstats': async () => {
      const rows = [];
      try {
        if (fs.existsSync(storage.files.grabstats)) {
          for (const line of fs.readFileSync(storage.files.grabstats, 'utf8').split('\n').filter(Boolean).slice(-30)) {
            try { rows.push(JSON.parse(line)); } catch { /* ignore */ }
          }
        }
      } catch { /* ignore */ }
      return { ok: true, rows: rows.slice().reverse(), list: rows.slice().reverse() };
    },
    'POST /api/account': async (b) => {
      const cur = storage.readJson(storage.files.account, {}) || {};
      const zjh = b?.zjh && !/\(已保存/.test(b.zjh) ? b.zjh : cur.zjh;
      const mm = b?.mm && !isMask(b.mm) ? b.mm : decryptSecret(cur.mm, storage.log);
      if (!zjh || !mm) return { ok: false, error: '学号和密码不能为空(首次填写需两项都填)' };
      fs.writeFileSync(storage.files.account, JSON.stringify({ zjh, mm: encryptSecret(mm, storage.log) }, null, 2));
      storage.log('账号信息已更新');
      return { ok: true };
    },
    'GET /api/accounts': async () => {
      const cache = accountsManager.getAcctCache();
      if (!(Date.now() - cache.ts < 60_000 && cache.accts)) accountsManager.buildAcctCache().catch(() => {});
      return {
        ok: true,
        accounts: cache.accts || [],
        raw: (storage.cfg.accounts || []).map((a) => ({ ...a, mm: a.mm ? '••••••' : '' })),
      };
    },
    'POST /api/accounts': async (b) => {
      const list = storage.cfg.accounts || [];
      if (b?.action === 'add') {
        if (!b.zjh || !b.mm) return { ok: false, error: '学号和密码不能为空' };
        if (list.some((a) => a.zjh === b.zjh)) return { ok: false, error: '该学号已存在' };
        const acc = {
          zjh: b.zjh,
          mm: b.mm,
          note: b.note || '',
          enabled: true,
          types: String(b.types || '').split(/[,，]/).map((x) => x.trim()).filter(Boolean),
          block: String(b.block || '').split(/[,，]/).map((x) => x.trim()).filter(Boolean),
        };
        storage.cfg.accounts = [...list, acc];
        storage.saveCfg();
        accountsManager.invalidateAcctCache();
        accountsManager.loginSubAccount(acc).catch(() => {});
        return { ok: true };
      }
      if (b?.action === 'policy') {
        const a = list.find((x) => x.zjh === b.zjh);
        if (!a) return { ok: false, error: '该学号不存在' };
        a.types = String(b.types || '').split(/[,，]/).map((x) => x.trim()).filter(Boolean);
        a.block = String(b.block || '').split(/[,，]/).map((x) => x.trim()).filter(Boolean);
        storage.saveCfg();
        accountsManager.invalidateAcctCache();
        return { ok: true };
      }
      if (b?.action === 'remove') {
        storage.cfg.accounts = list.filter((a) => a.zjh !== b.zjh);
        accountsManager.subTokens.delete(b.zjh);
        accountsManager.saveSubTokens();
        storage.saveCfg();
        accountsManager.invalidateAcctCache();
        return { ok: true };
      }
      if (b?.action === 'toggle') {
        const a = list.find((x) => x.zjh === b.zjh);
        if (a) { a.enabled = a.enabled === false; storage.saveCfg(); accountsManager.invalidateAcctCache(); }
        return { ok: true };
      }
      if (b?.action === 'retry') {
        const a = list.find((x) => x.zjh === b.zjh);
        if (!a) return { ok: false, error: '该学号不存在' };
        accountsManager.invalidateAcctCache();
        accountsManager.loginSubAccount(a).then(() => accountsManager.buildAcctCache()).catch(() => {});
        return { ok: true };
      }
      return { ok: false, error: '未知操作' };
    },
    'POST /api/config': async (b) => {
      if (!b || typeof b !== 'object') return { ok: false, error: '无效配置' };
      for (const [k, v] of Object.entries(b)) {
        if (k === 'accounts' || isMask(v)) continue;
        storage.cfg[k] = v;
      }
      storage.saveCfg();
      if ('feishuAppId' in b || 'feishuAppSecret' in b) feishuBot.startFeishuBot();
      return { ok: true, cfg: storage.maskCfg() };
    },
    'GET /api/config/export': async () => {
      const out = storage.maskCfg();
      delete out.idaasPwd;
      delete out.feishuAppSecret;
      delete out.secret;
      if (Array.isArray(out.accounts)) out.accounts = out.accounts.map(({ mm: _mm, ...rest }) => rest);
      return { ok: true, data: out };
    },
    'POST /api/config/import': async (b) => {
      // 3A 加固：拒绝数组载荷、仅允许 DEFAULT_CFG 已知非敏感键，显式拦截原型链污染键
      if (!b || typeof b !== 'object' || Array.isArray(b)) return { ok: false, error: '无效配置 JSON' };
      const raw = Object.hasOwn(b, 'cfg') ? b.cfg : (Object.hasOwn(b, 'data') ? b.data : b);
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { ok: false, error: '无效配置 JSON' };
      const candidate = Object.hasOwn(raw, 'data') ? raw.data : raw;
      if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)) return { ok: false, error: '无效配置 JSON' };
      const skip = new Set(['idaasPwd', 'feishuAppSecret', 'secret', 'accounts', '__proto__', 'constructor', 'prototype']);
      for (const [k, v] of Object.entries(candidate)) {
        if (!Object.hasOwn(candidate, k) || skip.has(k) || !Object.hasOwn(DEFAULT_CFG, k) || isMask(v)) continue;
        storage.cfg[k] = v;
      }
      storage.saveCfg();
      return { ok: true, msg: '配置已导入（密码等敏感字段未覆盖）' };
    },
    'POST /api/qrcode': async () => (typeof pushService.fetchQrPayload === 'function'
      ? pushService.fetchQrPayload()
      : { ok: true, data: await pushService.fetchQrDataUrl(), dataUrl: '', ts: Date.now() }),
    'GET /api/qrcode': async () => (typeof pushService.fetchQrPayload === 'function'
      ? pushService.fetchQrPayload()
      : { ok: true, data: await pushService.fetchQrDataUrl(), dataUrl: '', ts: Date.now() }),
    'POST /api/xk/capture': async (b) => idaasUrp.setXkCapture(Boolean(b?.on)),
    'GET /api/xk/status': async () => idaasUrp.getXkStatus(),
    'POST /api/xk/courses': async (b) => {
      storage.cfg.xkCourses = Array.isArray(b?.courses) ? b.courses.slice(0, 20) : String(b?.text || '').split(/\r?\n/).map((x) => x.trim()).filter(Boolean).slice(0, 20);
      storage.saveCfg();
      return { ok: true, courses: storage.cfg.xkCourses };
    },
    'POST /api/debug/rehearsal': async (b) => {
      const id = b?.id || 'rehearsal-' + Date.now();
      grabEngine.grabStatus[id] = { state: 'success', msg: '演练完成（未发真实请求）', ts: Date.now() };
      return { ok: true, id, dry: true };
    },
    'GET /api/diagnostic/export': async () => ({
      ok: true,
      ...buildDiagnosticBundle({
        storage,
        monitor,
        clockOffset: getClockOffset(),
        clockCalibratedAt: getClockCalibratedAt(),
        routeCount: Object.keys(routes).length,
        appVersion,
      }),
    }),
    'GET /api/sysinfo': async () => buildSysinfo({
      fsModule: fs,
      storage,
      monitor,
      grabEngine,
      feishuBot,
      ocrClient,
      phoneService,
      clockOffset: getClockOffset(),
      clockCalibratedAt: getClockCalibratedAt(),
    }),
    'POST /api/phone/toggle': async (b) => {
      if (b?.on === false || (b?.on === undefined && phoneService.PHONE.on)) {
        phoneService.phoneStop('控制台关闭');
        return { ok: true, on: false };
      }
      return phoneService.phoneStart();
    },
    'POST /api/shutdown': async () => {
      setTimeout(() => onShutdown(), 200);
      return { ok: true };
    },
  };

  const server = http.createServer(async (req, res) => {
    const u = new URL(req.url || '/', `http://127.0.0.1:${port}`);
    const key = `${req.method} ${u.pathname}`;
    const local = phoneService.isLocalReq(req);

    if (req.method !== 'GET' && req.method !== 'HEAD' && !phoneService.originOk(req)) {
      res.writeHead(403, { 'content-type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: false, error: 'CSRF Origin 校验失败' }));
      return;
    }

    if (!local && u.pathname.startsWith('/api/')) {
      const publicPhone = key === 'GET /api/phone/pair-state' || key === 'POST /api/phone/pair';
      if (!publicPhone && !phoneService.checkSession(req)) {
        res.writeHead(401, { 'content-type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify(DENIED_REMOTE));
        return;
      }
      if (!phoneService.phoneRoutes[key]) {
        res.writeHead(403, { 'content-type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: false, error: '远程会话无权访问该接口' }));
        return;
      }
    }

    // 学校消息附件下载（保留 tjise.edu.cn 域名白名单，杜绝半开放代理）
    if (u.pathname === '/api/msg-file' && req.method === 'GET') {
      try {
        res.setHeader('content-type', 'application/json; charset=utf-8');
        const fileUrl = u.searchParams.get('u') || '';
        const fname = (u.searchParams.get('name') || '附件').replace(/[\\/:*?"<>|]/g, '_');
        if (!/^(https:\/\/)([a-z0-9-]+\.)*tjise\.edu\.cn(\/|$)/i.test(fileUrl)) {
          res.end(JSON.stringify({ ok: false, error: '仅允许 tjise.edu.cn 域内附件' }));
          return;
        }
        const r = await idaasUrp.fetchMsgFile(fileUrl);
        if (!r.ok) {
          res.end(JSON.stringify({ ok: false, error: r.error || '取文件失败' }));
          return;
        }
        res.setHeader('content-type', r.mime);
        res.setHeader('content-disposition', `attachment; filename*=UTF-8''${encodeURIComponent(fname)}`);
        res.end(Buffer.from(r.b64, 'base64'));
      } catch (e) {
        try { res.end(JSON.stringify({ ok: false, error: e.message })); } catch { /* ignore */ }
      }
      return;
    }

    if (u.pathname === '/manifest.webmanifest' && req.method === 'GET') {
      res.writeHead(200, { 'content-type': 'application/manifest+json; charset=utf-8', 'cache-control': 'public, max-age=3600' });
      res.end(JSON.stringify({
        name: '元小元活动助手', short_name: '元小元', start_url: '/', scope: '/',
        display: 'standalone', background_color: '#0d0906', theme_color: '#0d0906',
        icons: [
          { src: '/icons/icon-192.png', sizes: '192x192', type: 'image/png' },
          { src: '/icons/icon-512.png', sizes: '512x512', type: 'image/png', purpose: 'any maskable' },
        ],
      }));
      return;
    }
    if (req.method === 'GET' && u.pathname.startsWith('/icons/')) {
      const nm = u.pathname.slice(7).replace(/[^a-zA-Z0-9._-]/g, '');
      try {
        const buf = fs.readFileSync(path.join(appDir, 'icons', nm));
        res.writeHead(200, { 'content-type': 'image/png', 'cache-control': 'public, max-age=604800' });
        res.end(buf);
      } catch { res.writeHead(404); res.end(); }
      return;
    }
    if (req.method === 'GET' && (u.pathname === '/credit-gap.js' || u.pathname.startsWith('/public/'))) {
      const publicDir = path.resolve(appDir, 'public');
      const rel = u.pathname === '/credit-gap.js' ? 'credit-gap.js' : u.pathname.slice(8);
      const mimeMap = {
        '.html': 'text/html; charset=utf-8',
        '.js': 'application/javascript; charset=utf-8',
        '.css': 'text/css; charset=utf-8',
        '.svg': 'image/svg+xml',
        '.png': 'image/png',
        '.webp': 'image/webp',
        '.woff2': 'font/woff2',
      };
      const ext = path.extname(rel).toLowerCase();
      const target = path.resolve(publicDir, rel);
      if (!mimeMap[ext] || (!target.startsWith(publicDir + path.sep) && target !== publicDir)) {
        res.writeHead(403); res.end(); return;
      }
      try {
        res.writeHead(200, { 'content-type': mimeMap[ext], 'cache-control': 'no-cache' });
        res.end(fs.readFileSync(target));
      } catch { res.writeHead(404); res.end(); }
      return;
    }

    if (req.method === 'GET' && u.pathname.startsWith('/cine/')) {
      const nm = u.pathname.slice(6).replace(/[^a-zA-Z0-9._-]/g, '');
      try {
        const buf = fs.readFileSync(path.join(appDir, 'assets', 'cine', nm));
        res.writeHead(200, { 'content-type': 'image/webp', 'cache-control': 'public, max-age=604800' });
        res.end(buf);
      } catch { res.writeHead(404); res.end(); }
      return;
    }

    const handler = local ? (routes[key] || phoneService.phoneRoutes[key]) : phoneService.phoneRoutes[key];
    if (handler) {
      let body = '';
      req.on('data', (c) => (body += c));
      req.on('end', async () => {
        try {
          const out = await handler(body ? JSON.parse(body) : {}, u.searchParams, req, res);
          if (out && out.__raw !== undefined) {
            res.writeHead(200, { 'content-type': out.__type || 'text/plain; charset=utf-8' });
            res.end(out.__raw);
            return;
          }
          res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify(out));
        } catch (e) {
          storage.log('接口出错:', key, e.message);
          res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ ok: false, error: e.message }));
        }
      });
      return;
    }

    if (u.pathname === '/' || u.pathname === '/index.html') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(local ? htmlDesktop : htmlMobile);
      return;
    }
    res.writeHead(404);
    res.end();
  });

  return { server, phoneService, routes };
}
