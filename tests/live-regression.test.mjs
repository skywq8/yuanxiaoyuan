/**
 * 实机回归 4 处 Bug 修复与 3A 防污染契约测试（纯离线，不联网、不读取真实凭据）
 * 覆盖：
 *  1. 一码通：POST /scholarXs/getQrCode + qrcode.toDataURL -> { ok, data, dataUrl, ts } / 失败 { ok: false, error }
 *  2. 手机配对面板：GET /api/phone/panel 返回数字型 expire 与 paired（兼容保留 pairExpire/sessions）
 *  3. 监控时钟校准（2B）：startMonitor() 立即校准 + 定时重校，stopMonitor() 清理定时器
 *  4. 配置导入防污染（3A）：拒数组、仅允许 DEFAULT_CFG 已知非敏感键、过滤 __proto__/constructor/prototype
 *  5. 前端契约：loadMore 失败解锁 _moreLoaded[k]、登录态就绪重置 _moreLoaded、#phonePanel 含 trycloudflare.com 提示
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { createPushService } from '../src/integrations/push.mjs';
import { createMonitor } from '../src/engine/monitor.mjs';
import { createPhoneService } from '../src/server/phone.mjs';
import { createHttpServer } from '../src/server/routes.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

function makeServerDeps(overrides = {}) {
  const storage = {
    dataDir: ROOT,
    files: {
      account: path.join(ROOT, '__nonexistent_account.json'),
      grabstats: path.join(ROOT, '__nonexistent_gs.jsonl'),
      config: path.join(ROOT, '__nonexistent_cfg.json'),
    },
    logs: [],
    log: () => {},
    addHistory: () => {},
    getHistory: () => [],
    cfg: {
      webhookType: 'wecom',
      webhookUrl: '',
      pollIntervalSec: 30,
      grabEarlyMs: 2000,
      idaasPwd: 'keep-idaas',
      secret: 'keep-secret',
      feishuAppSecret: 'keep-fs',
      accounts: [{ zjh: '20260002', mm: 'keep-sub', enabled: true }],
    },
    maskCfg: () => ({ pollIntervalSec: 30, accounts: [] }),
    fullSet: new Set(),
    msgDetailCache: new Map(),
    getToken: () => 'fake-tk',
    readJson: () => null,
    saveCfg: () => {},
    saveMsgDetail: () => {},
    ...(overrides.storage || {}),
  };

  const schoolApi = {
    whoamiCached: async () => ({ xh: '20260001', xm: '测试', bj: '软工1', xy: '软件学院' }),
    whoami: async () => ({ xh: '20260001', xm: '测试', bj: '软工1', xy: '软件学院' }),
    api: async () => ({ status: 200, json: { code: 1, data: {} } }),
    listActivities: async () => [],
    getUserStats: async () => ({ cycs: 1 }),
    getActivityDetail: async () => null,
    cancelSignUp: async () => ({ ok: true, msg: 'ok' }),
    ...(overrides.schoolApi || {}),
  };

  const pushService = overrides.pushService || createPushService({ storage, schoolApi, appDir: ROOT });

  return {
    storage,
    schoolApi,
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
      scheduledGrabs: new Map(),
      detailCache: new Map(),
      getDetail: async () => null,
      getActivities: () => [],
      isRunning: () => false,
      getLastPollAt: () => 0,
      getMonitorState: () => ({ running: false, known: 0, scheduled: 0 }),
      buildActNumbers: () => [],
      actNoOf: () => 0,
      buildScheduledList: () => [],
      resolveActNo: () => null,
      refreshActivities: async () => [],
      startMonitor: () => true,
      stopMonitor: () => true,
      scheduleGrab: () => true,
      cancelScheduled: () => true,
      getEnrolledStats: () => ({ enrolledCount: 0, credits: 0 }),
    },
    pushService,
    feishuBot: {
      startFeishuBot: () => false,
      checkFeishuApp: async () => ({ ok: false }),
      getStatus: () => ({ started: false, configured: false, tokenDenied: false }),
    },
    ocrClient: { hasOcr: async () => true },
    cdpManager: { autoLogin: async () => null, cdpTargets: async () => [], cdpConnect: async () => null },
    idaasUrp: {
      isSmsPending: () => false, submitSmsCode: () => false, idaasLogin: async () => ({ ok: false }),
      getIdaasStatus: async () => ({ ok: true }), fetchUrpProgress: async () => ({ ok: false }),
      fetchUrpTimetable: async () => ({ ok: false }), openXkPage: async () => ({ ok: false }),
      fetchMsgFile: async () => ({ ok: false }), setXkCapture: async () => ({ ok: true }), getXkStatus: async () => ({ ok: true }),
    },
    onShutdown: () => {},
  };
}

test('一码通契约: POST /scholarXs/getQrCode 成功返回 dataUrl 与 ts，失败返回 ok:false', async () => {
  const calls = [];
  let mode = 'ok';
  const deps = makeServerDeps({
    schoolApi: {
      api: async (pathname, opts) => {
        calls.push({ pathname, method: opts?.method });
        if (pathname === '/scholarXs/getQrCode') {
          if (mode === 'ok') return { status: 200, json: { code: 1, data: 'TJISE-QR-TEST-TOKEN-2026' } };
          return { status: 200, json: { code: 0, message: '登录态已失效' } };
        }
        return { status: 200, json: { code: 0, message: 'unexpected path' } };
      },
    },
  });

  const payload = await deps.pushService.fetchQrPayload();
  assert.equal(payload.ok, true);
  assert.equal(payload.data, 'TJISE-QR-TEST-TOKEN-2026');
  assert.match(payload.dataUrl, /^data:image\/png;base64,/, '应由 qrcode 生成 PNG dataUrl');
  assert.equal(typeof payload.ts, 'number');

  const { server } = createHttpServer({ appDir: ROOT, htmlDesktop: '<html/>', htmlMobile: '<html/>', port: 0, deps });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const port = server.address().port;
    const okRes = await (await fetch(`http://127.0.0.1:${port}/api/qrcode`)).json();
    assert.equal(okRes.ok, true);
    assert.equal(okRes.data, 'TJISE-QR-TEST-TOKEN-2026');
    assert.match(okRes.dataUrl, /^data:image\/png;base64,/);
    assert.equal(typeof okRes.ts, 'number');

    mode = 'fail';
    const failRes = await (await fetch(`http://127.0.0.1:${port}/api/qrcode`)).json();
    assert.equal(failRes.ok, false);
    assert.ok(failRes.error && failRes.error.includes('登录态已失效'));
    assert.ok(calls.every((c) => c.pathname === '/scholarXs/getQrCode' && c.method === 'POST'));
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('手机配对面板契约: GET /api/phone/panel 返回数字型 expire 与 paired 且保留兼容字段', async () => {
  const deps = makeServerDeps();
  const { server } = createHttpServer({ appDir: ROOT, htmlDesktop: '<html/>', htmlMobile: '<html/>', port: 0, deps });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const port = server.address().port;
    const r = await (await fetch(`http://127.0.0.1:${port}/api/phone/panel`)).json();
    assert.equal(r.ok, true);
    assert.equal(typeof r.expire, 'number', '必须提供数字型 r.expire，避免前端倒计时 NaN');
    assert.equal(Number.isNaN(r.expire), false);
    assert.equal(typeof r.paired, 'number', '必须提供数字型 r.paired 显示已配对设备数');
    assert.equal(r.expire, r.pairExpire);
    assert.equal(r.paired, r.sessions);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('监控时钟校准契约(2B): startMonitor 立即校准并周期重校，stopMonitor 后不再触发', async () => {
  let calCalls = 0;
  const deps = makeServerDeps();
  const mon = createMonitor({
    storage: deps.storage,
    schoolApi: deps.schoolApi,
    grabEngine: deps.grabEngine,
    accountsManager: deps.accountsManager,
    calibrateClockFn: async () => { calCalls += 1; return { offsetMs: 12 }; },
    clockIntervalMs: 30,
  });

  assert.equal(calCalls, 0, '未启动监控前不应自动校准（遵守 2B）');
  mon.startMonitor();
  assert.equal(calCalls, 1, 'startMonitor() 应立即触发一次时钟校准');

  await new Promise((r) => setTimeout(r, 85));
  assert.ok(calCalls >= 2, `定时重校应已再次触发，实际仅 ${calCalls} 次`);

  mon.stopMonitor();
  const afterStop = calCalls;
  await new Promise((r) => setTimeout(r, 85));
  assert.equal(calCalls, afterStop, 'stopMonitor() 后必须清理 clockTimer，不再继续校准');
});

test('配置导入防污染契约(3A): 拒绝数组载荷、过滤未知键与原型链污染键', async () => {
  const deps = makeServerDeps();
  const { server } = createHttpServer({ appDir: ROOT, htmlDesktop: '<html/>', htmlMobile: '<html/>', port: 0, deps });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const port = server.address().port;

    const arrRes = await (await fetch(`http://127.0.0.1:${port}/api/config/import`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify([1, 2, 3]),
    })).json();
    assert.equal(arrRes.ok, false, '顶层数组载荷必须拒绝');

    const nestedArrRes = await (await fetch(`http://127.0.0.1:${port}/api/config/import`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ cfg: ['bad'] }),
    })).json();
    assert.equal(nestedArrRes.ok, false, '嵌套数组 cfg 载荷必须拒绝');

    const dirtyRaw = '{"cfg":{"pollIntervalSec":22,"unknownInjectedKey":"evil","__proto__":{"polluted":true},"constructor":{"bad":1},"prototype":{"bad":2},"idaasPwd":"hacked"}}';
    const imp = await (await fetch(`http://127.0.0.1:${port}/api/config/import`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: dirtyRaw,
    })).json();

    assert.equal(imp.ok, true);
    assert.equal(deps.storage.cfg.pollIntervalSec, 22, 'DEFAULT_CFG 合法字段应正常写入');
    assert.equal('unknownInjectedKey' in deps.storage.cfg, false, '不在 DEFAULT_CFG 的未知键必须丢弃');
    assert.equal(Object.prototype.polluted, undefined, '不得触发原型链污染');
    assert.equal(Object.hasOwn(deps.storage.cfg, 'constructor'), false);
    assert.equal(Object.hasOwn(deps.storage.cfg, 'prototype'), false);
    assert.equal(deps.storage.cfg.idaasPwd, 'keep-idaas', '敏感密码字段不得被覆盖');
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('前端更多页解锁与手机隧道提示契约: 失败解锁 _moreLoaded、登录态就绪重置且含 trycloudflare.com 提示', () => {
  const html = fs.readFileSync(path.join(ROOT, 'public', 'index.html'), 'utf8');
  assert.match(html, /delete _moreLoaded\[k\]/, 'loadMore() 必须在加载失败或异常时解锁 _moreLoaded[k]');
  assert.match(html, /_moreLoaded\s*=\s*\{\}/, '登录态从未登录变为已登录时必须重置 _moreLoaded');
  assert.match(html, /trycloudflare\.com/, '#phonePanel 必须提供 trycloudflare.com 网络/系统浏览器使用提示');
});

test('手机隧道双模式契约: 默认 cloudflared(http2+tlsmlkem=0+边缘状态) 且支持 SSH 备用与 Host 安全隔离', async () => {
  const deps = makeServerDeps();
  const calls = [];
  const fakeSpawn = (cmd, args, opts) => {
    calls.push({ cmd, args, env: opts?.env });
    const proc = new EventEmitter();
    proc.stdout = new EventEmitter();
    proc.stderr = new EventEmitter();
    proc.kill = () => {};
    setImmediate(() => {
      if (args.includes('nokey@localhost.run')) {
        // 模拟真实 localhost.run 单块输出：开头 URL + 8KB ASCII 字符画二维码，验证不会被 800B tail 截断
        proc.stdout.emit('data', Buffer.from('demo999.app.lhr.life tunneled with tls termination, https://demo999.app.lhr.life\n' + '█'.repeat(8000) + '\n'));
      } else {
        proc.stderr.emit('data', Buffer.from('https://demo-cf.trycloudflare.com\nRegistered tunnel connection connIndex=0\n'));
      }
    });
    return proc;
  };
  const ps = createPhoneService({
    appDir: ROOT,
    storage: deps.storage,
    monitor: deps.monitor,
    grabEngine: deps.grabEngine,
    schoolApi: deps.schoolApi,
    cdpManager: deps.cdpManager,
    idaasUrp: deps.idaasUrp,
    port: 8899,
    spawnFn: fakeSpawn,
    sshExe: 'ssh',
  });

  // 默认模式应为 cloudflared（带 --protocol http2 与 GODEBUG tlsmlkem=0）
  if (fs.existsSync(ps.PHONE.exe)) {
    const cf = await ps.phoneStart();
    assert.equal(cf.ok, true);
    assert.equal(cf.provider, 'cloudflared');
    assert.equal(cf.url, 'https://demo-cf.trycloudflare.com');
    assert.ok(cf.expire > Date.now(), '开启后 expire 必须大于当前时间');
    assert.ok(calls[0].args.includes('http2'), 'cloudflared 应使用 --protocol http2');
    assert.match(String(calls[0].env?.GODEBUG || ''), /tlsmlkem=0/, 'cloudflared 应设置 GODEBUG=tlsmlkem=0');
    ps.phoneStop('切换单测');
  }

  // 显式切换 SSH 备用模式
  const ssh = await ps.phoneStart({ provider: 'ssh' });
  assert.equal(ssh.ok, true);
  assert.equal(ssh.provider, 'ssh');
  assert.equal(ssh.url, 'https://demo999.app.lhr.life');
  assert.ok(ssh.expire > Date.now());

  // 安全红线：隧道转发进来的请求 socket 为 127.0.0.1 且可能无 x-forwarded-for，必须凭 Host 判为远程
  assert.equal(ps.isLocalReq({ headers: { host: 'demo999.app.lhr.life' }, socket: { remoteAddress: '127.0.0.1' } }), false);
  assert.equal(ps.isLocalReq({ headers: { host: 'demo-cf.trycloudflare.com' }, socket: { remoteAddress: '127.0.0.1' } }), false);
  assert.equal(ps.isLocalReq({ headers: { host: 'localhost:8899' }, socket: { remoteAddress: '127.0.0.1' } }), true);
  assert.equal(ps.isLocalReq({ headers: { host: '127.0.0.1:8899' }, socket: { remoteAddress: '127.0.0.1' } }), true);
  ps.phoneStop('单测清理');
});
