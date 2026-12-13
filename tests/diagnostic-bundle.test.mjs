import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { DEFAULT_CFG } from '../src/core/storage.mjs';
import { buildDiagnosticBundle } from '../src/server/diagnostic.mjs';
import { createHttpServer } from '../src/server/routes.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

test('DEFAULT_CFG 开关默认值: advancedMode / showCine / showModwall 均为 false', () => {
  assert.equal(DEFAULT_CFG.advancedMode, false);
  assert.equal(DEFAULT_CFG.showCine, false);
  assert.equal(DEFAULT_CFG.showModwall, false);
});

test('buildDiagnosticBundle: 必须剥离所有敏感字段并对日志执行脱敏', () => {
  const FAKE_TOKEN = 'FAKE_XG_UNI_TOKEN_987654321';
  const FAKE_IDAAS_PWD = 'FAKE_IDAAS_SECRET_PWD_123';
  const FAKE_FEISHU_SECRET = 'FAKE_FEISHU_APP_SECRET_XYZ';
  const FAKE_WEBHOOK = 'https://oapi.dingtalk.com/robot/send?access_token=FAKE_HOOK_ABC';
  const FAKE_SECRET = 'FAKE_SIGN_SECRET_456';
  const FAKE_SUB_PWD = 'FAKE_SUB_ACCOUNT_PWD_789';
  const FAKE_USER = '2026999999';

  const stubStorage = {
    dataDir: ROOT,
    cfg: {
      webhookType: 'dingtalk',
      webhookUrl: FAKE_WEBHOOK,
      secret: FAKE_SECRET,
      idaasUser: FAKE_USER,
      idaasPwd: FAKE_IDAAS_PWD,
      feishuAppId: 'cli_FAKE_APP_ID',
      feishuAppSecret: FAKE_FEISHU_SECRET,
      accounts: [{ zjh: FAKE_USER, mm: FAKE_SUB_PWD, note: 'sub1', enabled: true }],
      pollIntervalSec: 30,
      advancedMode: false,
      showCine: false,
      showModwall: false,
    },
    logs: [
      `[12:00:00] Authorization: Bearer ${FAKE_TOKEN}`,
      `[12:00:01] token=${FAKE_TOKEN} password=${FAKE_IDAAS_PWD}`,
      `[12:00:02] push failed url=${FAKE_WEBHOOK}`,
      '[12:00:03] monitor ok',
    ],
    getToken: () => FAKE_TOKEN,
  };

  const bundle = buildDiagnosticBundle({
    storage: stubStorage,
    monitor: { getMonitorState: () => ({ running: true, known: 10, scheduled: 2 }) },
    clockOffset: -12,
    clockCalibratedAt: 1700000000000,
    routeCount: 65,
    appVersion: 'phase2-test',
  });

  assert.equal(bundle.redacted, true);
  assert.ok(bundle.generatedAt);
  assert.ok(bundle.runtime && bundle.runtime.node && bundle.runtime.platform);
  assert.equal(bundle.clock.offsetMs, -12);
  assert.deepEqual(bundle.monitorState, { running: true, known: 10, scheduled: 2 });
  assert.ok(bundle.safeConfig);
  assert.ok(Array.isArray(bundle.recentLogs));

  const serialized = JSON.stringify(bundle);
  for (const leaked of [
    FAKE_TOKEN,
    FAKE_IDAAS_PWD,
    FAKE_FEISHU_SECRET,
    FAKE_WEBHOOK,
    FAKE_SECRET,
    FAKE_SUB_PWD,
    FAKE_USER,
    'cli_FAKE_APP_ID',
  ]) {
    assert.ok(!serialized.includes(leaked), `诊断包泄漏了敏感值: ${leaked}`);
  }
});

test('远程会话访问 GET /api/diagnostic/export 必须返回 401 或 403', async () => {
  const stubStorage = {
    dataDir: ROOT,
    files: { account: path.join(ROOT, '__nonexistent_acc.json'), grabstats: path.join(ROOT, '__nonexistent_gs.jsonl') },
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
      schoolApi: { whoamiCached: async () => null, whoami: async () => null, api: async () => ({ status: 200, json: {} }), getUserStats: async () => null, getActivityDetail: async () => null, cancelSignUp: async () => ({ ok: false }) },
      accountsManager: { subTokens: new Map(), saveSubTokens: () => {}, getAcctCache: () => ({ ts: 0, accts: [] }), invalidateAcctCache: () => {}, buildAcctCache: async () => [], loginSubAccount: async () => null },
      grabEngine: { grabStatus: {}, getGrabActive: () => 0, runGrab: async () => false, cancelGrab: () => {} },
      monitor: { scheduledGrabs: new Map(), detailCache: new Map(), getDetail: async () => null, getActivities: () => [], isRunning: () => false, getLastPollAt: () => 0, getMonitorState: () => ({ running: false, known: 0, scheduled: 0 }), buildActNumbers: () => [], actNoOf: () => 0, buildScheduledList: () => [], resolveActNo: () => null, refreshActivities: async () => [], startMonitor: () => false, stopMonitor: () => false, scheduleGrab: () => false, cancelScheduled: () => false },
      pushService: { push: async () => false, pushMenu: async () => false, fetchQrDataUrl: async () => null },
      feishuBot: { startFeishuBot: () => false, checkFeishuApp: async () => ({ ok: false }), getStatus: () => ({ started: false, configured: false, tokenDenied: false }) },
      ocrClient: { hasOcr: async () => false },
      cdpManager: { autoLogin: async () => null, cdpTargets: async () => [], cdpConnect: async () => null },
      idaasUrp: { isSmsPending: () => false, submitSmsCode: () => false, idaasLogin: async () => ({ ok: false }), getIdaasStatus: async () => ({ ok: false }), fetchUrpProgress: async () => ({ ok: false }), fetchUrpTimetable: async () => ({ ok: false }), openXkPage: async () => ({ ok: false }), fetchMsgFile: async () => ({ ok: false }), setXkCapture: async () => ({ ok: false }), getXkStatus: async () => ({ ok: false }) },
      onShutdown: () => {},
    },
  });

  // 模拟来自非本机回环地址的远程请求
  const req = {
    method: 'GET',
    url: '/api/diagnostic/export',
    headers: { host: '192.168.1.50:8899' },
    socket: { remoteAddress: '192.168.1.100' },
    on: () => {},
  };
  let statusCode = 0;
  let body = '';
  const res = {
    writeHead: (code) => { statusCode = code; },
    setHeader: () => {},
    end: (chunk) => { body += String(chunk || ''); },
  };
  server.emit('request', req, res);
  await new Promise((r) => setTimeout(r, 20));
  assert.ok(statusCode === 401 || statusCode === 403, `预期非本机请求返回 401/403，实际 ${statusCode} body=${body}`);
});
