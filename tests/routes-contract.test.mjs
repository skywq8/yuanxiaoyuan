import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { createHttpServer } from '../src/server/routes.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

function readServerSources() {
  const parts = ['src/server/routes.mjs', 'src/server/routes-campus.mjs', 'src/server/phone.mjs'];
  return parts
    .map((p) => {
      const full = path.join(ROOT, p);
      return fs.existsSync(full) ? fs.readFileSync(full, 'utf8') : '';
    })
    .join('\n');
}

function extractRouteKeys(src) {
  const re = /'((?:GET|POST|PUT|DELETE) \/api\/[^']+)'\s*:/g;
  return [...new Set([...src.matchAll(re)].map((m) => m[1]))].sort();
}

function extractFrontendCalls(htmlSrc) {
  const re = /["'`](\/api\/[a-zA-Z0-9_\/-]+)(?:\?|["'`])/g;
  return [...new Set([...htmlSrc.matchAll(re)].map((m) => m[1]))].sort();
}

test('路由等价契约: 冻结基线全部 65 个原路由必须在 src/server/ 中完整存在', () => {
  const baselinePath = path.join(ROOT, 'contracts', 'school-api', 'routes-baseline.json');
  const baseline = JSON.parse(fs.readFileSync(baselinePath, 'utf8'));
  const origRoutes = baseline.routes || [];
  const newRoutes = extractRouteKeys(readServerSources());
  const missing = origRoutes.filter((r) => !newRoutes.includes(r));

  assert.equal(baseline.count, 65, `预期基线 count=65，实际 ${baseline.count}`);
  assert.equal(origRoutes.length, 65, `预期原版 65 个路由，实际 ${origRoutes.length}`);
  assert.deepEqual(missing, [], `缺失原版路由（${missing.length} 个）：\n${missing.join('\n')}`);
});

test('直判路径契约: /api/msg-file 与 /api/calendar.ics 必须存在于 src/server/', () => {
  const serverSrc = readServerSources();
  assert.ok(serverSrc.includes('/api/msg-file'), '缺失 /api/msg-file 附件下载路由');
  assert.ok(serverSrc.includes('/api/calendar.ics'), '缺失 /api/calendar.ics 日历订阅路由');
});

test('前端调用覆盖契约: public/ 前端（未抽离前兜底 yxy-server.mjs）全部 /api/* 调用必须被后端路由覆盖', () => {
  const publicFiles = ['public/index.html', 'public/phone.html', 'public/credit-gap.js']
    .map((p) => path.join(ROOT, p))
    .filter((p) => fs.existsSync(p));
  const feSrc = publicFiles.length
    ? publicFiles.map((p) => fs.readFileSync(p, 'utf8')).join('\n')
    : fs.readFileSync(path.join(ROOT, 'yxy-server.mjs'), 'utf8');
  const feCalls = extractFrontendCalls(feSrc);
  const serverSrc = readServerSources();
  const newRoutePaths = new Set([
    ...extractRouteKeys(serverSrc).map((k) => k.split(' ')[1]),
    ...(serverSrc.includes('/api/msg-file') ? ['/api/msg-file'] : []),
    ...(serverSrc.includes('/api/calendar.ics') ? ['/api/calendar.ics'] : []),
  ]);
  const uncovered = feCalls.filter((p) => !newRoutePaths.has(p));

  assert.ok(feCalls.length >= 59, `预期前端至少 59 处 /api/* 调用，实际 ${feCalls.length}`);
  assert.deepEqual(uncovered, [], `前端调用未被后端覆盖（${uncovered.length} 个）：\n${uncovered.join('\n')}`);
});

test('GET /api/state 契约: 返回 JSON 包含原版全部顶层及关键嵌套字段', async () => {
  const stubStorage = {
    dataDir: ROOT,
    files: { account: path.join(ROOT, '__nonexistent_account.json'), grabstats: path.join(ROOT, '__nonexistent_gs.jsonl') },
    logs: ['[00:00:00] boot'],
    log: () => {},
    getHistory: () => [{ ts: '00:00:00', type: 'sys', text: 'ok' }],
    cfg: { accounts: [{ zjh: '20260001', note: '测试', enabled: true }], feishuAppId: 'app', feishuAppSecret: 'sec' },
    maskCfg: () => ({ accounts: [], feishuAppId: 'app', feishuAppSecret: '••••••' }),
    fullSet: new Set(),
    msgDetailCache: new Map(),
    getToken: () => 'fake-tk',
    readJson: () => ({ zjh: '20260001' }),
    saveCfg: () => {},
    saveMsgDetail: () => {},
  };

  const { server } = createHttpServer({
    appDir: ROOT,
    htmlDesktop: '<html>desktop</html>',
    htmlMobile: '<html>mobile</html>',
    port: 0,
    deps: {
      storage: stubStorage,
      schoolApi: {
        whoamiCached: async () => ({ xh: '20260001', xm: '测试', bj: '软工1', xy: '软件学院' }),
        whoami: async () => ({ xh: '20260001', xm: '测试', bj: '软工1', xy: '软件学院' }),
        api: async () => ({ status: 200, json: { code: 1, data: {} } }),
        getUserStats: async () => ({ cycs: 5 }),
        getActivityDetail: async () => null,
        cancelSignUp: async () => ({ ok: true, msg: 'ok' }),
      },
      accountsManager: {
        subTokens: new Map(),
        saveSubTokens: () => {},
        getAcctCache: () => ({ ts: Date.now(), accts: [] }),
        invalidateAcctCache: () => {},
        buildAcctCache: async () => [],
        loginSubAccount: async () => null,
      },
      grabEngine: {
        grabStatus: {},
        getGrabActive: () => 0,
        runGrab: async () => false,
        cancelGrab: () => {},
      },
      monitor: {
        scheduledGrabs: new Map([['a1', { act: { id: 'a1', hdmc: '测试活动', bmkssj: '2026-12-20 10:00:00', hdlx: '实践学习' }, atMs: 1 }]]),
        detailCache: new Map(),
        getDetail: async () => null,
        getActivities: () => [{ id: 'a1', hdmc: '测试活动', hdlx: '实践学习', hddd: 'A101', bmkssj: '2026-12-20 10:00:00', bmjssj: '2026-12-21 10:00:00', hdkssj: '2026-12-22 10:00:00', hdjssj: '2026-12-22 12:00:00', bmzt: 0 }],
        isRunning: () => true,
        getLastPollAt: () => 1,
        getMonitorState: () => ({ running: true, known: 3, scheduled: 1 }),
        buildActNumbers: () => [],
        actNoOf: () => 1,
        buildScheduledList: () => [{ id: 'a1', hdmc: '测试活动', bmkssj: '2026-12-20 10:00:00', hdlx: '实践学习', hdjssj: null }],
        resolveActNo: () => null,
        refreshActivities: async () => [],
        startMonitor: () => true,
        stopMonitor: () => true,
        scheduleGrab: () => true,
        cancelScheduled: () => true,
      },
      pushService: {
        push: async () => true,
        pushMenu: async () => true,
        fetchQrDataUrl: async () => null,
      },
      feishuBot: {
        startFeishuBot: () => true,
        checkFeishuApp: async () => ({ ok: true }),
        getStatus: () => ({ started: true, configured: true, tokenDenied: false, status: 'on', error: '' }),
      },
      ocrClient: { hasOcr: async () => true },
      cdpManager: { autoLogin: async () => null, cdpTargets: async () => [], cdpConnect: async () => null },
      idaasUrp: {
        isSmsPending: () => false,
        submitSmsCode: () => true,
        idaasLogin: async () => ({ ok: true }),
        getIdaasStatus: async () => ({ ok: true }),
        fetchUrpProgress: async () => ({ ok: true }),
        fetchUrpTimetable: async () => ({ ok: true }),
        openXkPage: async () => ({ ok: true }),
        fetchMsgFile: async () => ({ ok: false }),
        setXkCapture: async () => ({ ok: true }),
        getXkStatus: async () => ({ ok: true }),
      },
      onShutdown: () => {},
    },
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const port = server.address().port;
    const res = await fetch(`http://127.0.0.1:${port}/api/state`);
    assert.equal(res.status, 200);
    const body = await res.json();

    const requiredTopKeys = [
      'ok', 'bootId', 'user', 'hasAccount', 'ocrReady', 'config', 'consoleUrl',
      'monitor', 'feishuBot', 'clock', 'wsOk', 'activities', 'scheduledList',
      'types', 'subs', 'stats', 'history', 'logs', 'smsPending',
    ];
    for (const k of requiredTopKeys) {
      assert.ok(k in body, `GET /api/state 缺少顶层字段: ${k}`);
    }

    for (const uk of ['xh', 'xm', 'bj', 'xy']) {
      assert.ok(uk in body.user, `user 缺少字段: ${uk}`);
    }
    for (const mk of ['running', 'known', 'scheduled']) {
      assert.ok(mk in body.monitor, `monitor 缺少字段: ${mk}`);
    }
    for (const fk of ['started', 'configured', 'tokenDenied']) {
      assert.ok(fk in body.feishuBot, `feishuBot 缺少字段: ${fk}`);
    }
    for (const ck of ['offsetMs', 'ok', 'at']) {
      assert.ok(ck in body.clock, `clock 缺少字段: ${ck}`);
    }
    for (const sk of ['ready', 'raw']) {
      assert.ok(sk in body.subs, `subs 缺少字段: ${sk}`);
    }
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('学分统计口径契约: 列表缺 xf 但 detailCache 含 xf 时 /api/state 与 /api/stats 返回一致且非 0', async () => {
  const detailCache = new Map([['e1', { id: 'e1', xf: '1.5' }], ['e2', { id: 'e2', xf: 0.5 }]]);
  const rawActs = [
    { id: 'e1', hdmc: '讲座A', bmzt: 1 },
    { id: 'e2', hdmc: '讲座B', bmzt: 1 },
    { id: 'e3', hdmc: '未报C', bmzt: 0 },
  ];
  const stubStorage = {
    dataDir: ROOT,
    files: { account: path.join(ROOT, '__nonexistent_account.json'), grabstats: path.join(ROOT, '__nonexistent_gs.jsonl') },
    logs: [],
    log: () => {},
    getHistory: () => [],
    cfg: { accounts: [] },
    maskCfg: () => ({ accounts: [] }),
    fullSet: new Set(),
    msgDetailCache: new Map(),
    getToken: () => 'fake-tk',
    readJson: () => null,
    saveCfg: () => {},
    saveMsgDetail: () => {},
  };

  const { server } = createHttpServer({
    appDir: ROOT,
    htmlDesktop: '<html>desktop</html>',
    htmlMobile: '<html>mobile</html>',
    port: 0,
    deps: {
      storage: stubStorage,
      schoolApi: {
        whoamiCached: async () => ({ xh: '20260001', xm: '测试', bj: '软工1', xy: '软件学院' }),
        whoami: async () => ({ xh: '20260001', xm: '测试', bj: '软工1', xy: '软件学院' }),
        api: async () => ({ status: 200, json: { code: 1, data: {} } }),
        getUserStats: async () => ({ cycs: 5 }),
        getActivityDetail: async () => null,
        cancelSignUp: async () => ({ ok: true }),
      },
      accountsManager: {
        subTokens: new Map(),
        saveSubTokens: () => {},
        getAcctCache: () => ({ ts: Date.now(), accts: [] }),
        invalidateAcctCache: () => {},
        buildAcctCache: async () => [],
        loginSubAccount: async () => null,
      },
      grabEngine: { grabStatus: {}, getGrabActive: () => 0, runGrab: async () => false, cancelGrab: () => {} },
      monitor: {
        scheduledGrabs: new Map(),
        detailCache,
        getDetail: async () => null,
        getActivities: () => rawActs,
        isRunning: () => false,
        getLastPollAt: () => 0,
        getMonitorState: () => ({ running: false, known: 3, scheduled: 0 }),
        buildActNumbers: () => [],
        actNoOf: () => 0,
        buildScheduledList: () => [],
        resolveActNo: () => null,
        refreshActivities: async () => rawActs,
        startMonitor: () => true,
        stopMonitor: () => true,
        scheduleGrab: () => true,
        cancelScheduled: () => true,
      },
      pushService: { push: async () => true, pushMenu: async () => true, fetchQrDataUrl: async () => null },
      feishuBot: { startFeishuBot: () => false, checkFeishuApp: async () => ({ ok: false }), getStatus: () => ({ started: false, configured: false, tokenDenied: false }) },
      ocrClient: { hasOcr: async () => false },
      cdpManager: { autoLogin: async () => null, cdpTargets: async () => [], cdpConnect: async () => null },
      idaasUrp: {
        isSmsPending: () => false, submitSmsCode: () => false, idaasLogin: async () => ({ ok: false }),
        getIdaasStatus: async () => ({ ok: true }), fetchUrpProgress: async () => ({ ok: false }),
        fetchUrpTimetable: async () => ({ ok: false }), openXkPage: async () => ({ ok: false }),
        fetchMsgFile: async () => ({ ok: false }), setXkCapture: async () => ({ ok: true }), getXkStatus: async () => ({ ok: true }),
      },
      onShutdown: () => {},
    },
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const port = server.address().port;
    const state = await (await fetch(`http://127.0.0.1:${port}/api/state`)).json();
    const stats = await (await fetch(`http://127.0.0.1:${port}/api/stats`)).json();
    const state2 = await (await fetch(`http://127.0.0.1:${port}/api/state`)).json();

    assert.equal(state.stats.enrolledCount, 2);
    assert.equal(state.stats.credits, 2);
    assert.equal(stats.enrolledCount, 2);
    assert.equal(stats.credits, 2);
    assert.equal(state2.stats.credits, 2, '调用 /api/stats 后不应把共享 statsCache.credits 覆盖为 0');
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});
