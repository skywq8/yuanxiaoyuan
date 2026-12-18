/**
 * Phase 3 交叉审查收口返工契约测试（纯离线，不联网、不读取真实凭据）
 * 锁死：
 *  1. GET /api/precheck（含 allOk）与 GET /api/sysinfo 完整字段契约
 *  2. POST /api/accounts action='retry' 分支
 *  3. 2A 手机路由零撞车（phoneLocalRoutes 无 POST /api/phone/stop，桌面走 /api/phone/toggle）
 *  4. GET /api/report 实机核实的 8 个二课官方中文维度名及与 credit-gap 联动匹配
 *  5. 主/子账号统一 CDP 登录核心（runStuLoginFlow + 页面提示日志 + 点图刷新验证码）
 *  6. 1A 飞书 SDK 通用探测（YXY_LARK_SDK_PATH / homedir）与 optionalDependencies 声明
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { createHttpServer } from '../src/server/routes.mjs';
import { createCdpManager } from '../src/browser/cdp.mjs';
import { loadLark } from '../src/integrations/feishu-bot.mjs';
import { computeCreditGaps, matchActivityGap } from '../public/credit-gap.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

function buildStubDeps(overrides = {}) {
  const retried = [];
  const cancelledGrabs = [];
  const stubStorage = {
    dataDir: ROOT,
    files: {
      account: path.join(ROOT, '__nonexistent_account.json'),
      grabstats: path.join(ROOT, '__nonexistent_gs.jsonl'),
      config: path.join(ROOT, '__nonexistent_cfg.json'),
    },
    logs: ['[00:00:00] boot'],
    log: () => {},
    getHistory: () => [],
    cfg: {
      webhookType: 'wecom',
      webhookUrl: 'https://example.invalid/hook',
      autoTune: true,
      grabIntervalMs: 200,
      backflowProbeSec: 15,
      accounts: [{ zjh: '20260002', mm: 'dummy', note: '子号', enabled: true }],
    },
    maskCfg: () => ({ accounts: [] }),
    fullSet: new Set(),
    msgDetailCache: new Map(),
    getToken: () => 'fake-tk',
    readJson: () => null,
    saveCfg: () => {},
    saveMsgDetail: () => {},
    ...(overrides.storage || {}),
  };

  const deps = {
    storage: stubStorage,
    schoolApi: {
      whoamiCached: async () => ({ xh: '20260001', xm: '测试', bj: '软工1', xy: '软件学院' }),
      whoami: async () => ({ xh: '20260001', xm: '测试', bj: '软工1', xy: '软件学院' }),
      api: async (pathname) => {
        if (pathname === '/upms/term/api/now') return { status: 200, json: { code: 1, data: { xn: '2026-2027', xq: '第一学期' } } };
        if (pathname === '/rjySjcj/detail') {
          return {
            status: 200,
            json: {
              code: 1,
              data: {
                sxcz: 1.0, sxczJg: '不合格',
                sjxx: 2.0, sjxxJg: '合格',
                jycy: 0.5, jycyJg: '不合格',
                sswh: 0.0, sswhJg: '不合格',
                ydjk: 1.0, ydjkJg: '合格',
                jshj: 0.0, jshjJg: '合格',
                zttg: 0.5, zttgJg: '合格',
                xqzj: 0.0, xqzjJg: '合格',
                zf: 5.0,
              },
            },
          };
        }
        return { status: 200, json: { code: 1, data: {} } };
      },
      getUserStats: async () => ({ cycs: 3 }),
      getActivityDetail: async () => null,
      cancelSignUp: async () => ({ ok: true, msg: 'ok' }),
      ...(overrides.schoolApi || {}),
    },
    accountsManager: {
      subTokens: new Map(),
      saveSubTokens: () => {},
      getAcctCache: () => ({ ts: Date.now(), accts: [] }),
      invalidateAcctCache: () => {},
      buildAcctCache: async () => [],
      loginSubAccount: async (acc) => { retried.push(acc.zjh); return { xh: acc.zjh }; },
      ...(overrides.accountsManager || {}),
    },
    grabEngine: {
      grabStatus: {},
      getGrabActive: () => 0,
      runGrab: async () => false,
      cancelGrab: (id) => { cancelledGrabs.push(id); },
      ...(overrides.grabEngine || {}),
    },
    monitor: {
      scheduledGrabs: new Map(),
      detailCache: new Map(),
      getDetail: async () => null,
      getActivities: () => [],
      isRunning: () => true,
      getLastPollAt: () => 1,
      getMonitorState: () => ({ running: true, known: 2, scheduled: 0 }),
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
      ...(overrides.monitor || {}),
    },
    pushService: { push: async () => true, pushMenu: async () => true, fetchQrDataUrl: async () => null },
    feishuBot: {
      startFeishuBot: () => true,
      checkFeishuApp: async () => ({ ok: true }),
      getStatus: () => ({ started: true, configured: true, tokenDenied: false }),
    },
    ocrClient: { hasOcr: async () => true, ...(overrides.ocrClient || {}) },
    cdpManager: { autoLogin: async () => null, cdpTargets: async () => [], cdpConnect: async () => null },
    idaasUrp: {
      isSmsPending: () => false, submitSmsCode: () => true, idaasLogin: async () => ({ ok: true }),
      getIdaasStatus: async () => ({ ok: true }), fetchUrpProgress: async () => ({ ok: true }),
      fetchUrpTimetable: async () => ({ ok: true }), openXkPage: async () => ({ ok: true }),
      fetchMsgFile: async () => ({ ok: false }), setXkCapture: async () => ({ ok: true }), getXkStatus: async () => ({ ok: true }),
    },
    onShutdown: () => {},
  };

  return { deps, retried, cancelledGrabs };
}

test('GET /api/precheck 与 /api/sysinfo 契约: 补齐 allOk 与完整系统仪表盘字段', async () => {
  const { deps } = buildStubDeps({ ocrClient: { hasOcr: async () => false } });
  const { server } = createHttpServer({ appDir: ROOT, htmlDesktop: '<html/>', htmlMobile: '<html/>', port: 0, deps });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const port = server.address().port;
    const pc = await (await fetch(`http://127.0.0.1:${port}/api/precheck`)).json();
    assert.equal(pc.ok, true);
    assert.ok(Array.isArray(pc.checks) && pc.checks.length >= 5);
    assert.equal(typeof pc.allOk, 'boolean', '/api/precheck 必须返回布尔值 allOk');
    assert.equal(pc.allOk, false, 'OCR 不可用时 allOk 应为 false');

    const sys = await (await fetch(`http://127.0.0.1:${port}/api/sysinfo`)).json();
    assert.equal(sys.ok, true);
    for (const k of ['monitor', 'backflow', 'feishu', 'autoTune', 'phone', 'files', 'grabAgg', 'grabList', 'memMb', 'uptimeMin', 'ocr', 'clock', 'wsOk']) {
      assert.ok(k in sys, `/api/sysinfo 缺少前端必需字段: ${k}`);
    }
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('POST /api/accounts action=retry 契约: 触发指定子账号重登并拒绝未知学号', async () => {
  const { deps, retried } = buildStubDeps();
  const { server } = createHttpServer({ appDir: ROOT, htmlDesktop: '<html/>', htmlMobile: '<html/>', port: 0, deps });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const port = server.address().port;
    const okRes = await (await fetch(`http://127.0.0.1:${port}/api/accounts`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'retry', zjh: '20260002' }),
    })).json();
    assert.equal(okRes.ok, true, '已知子账号 retry 应返回 ok: true');
    assert.deepEqual(retried, ['20260002'], 'retry 必须触发 loginSubAccount');

    const missRes = await (await fetch(`http://127.0.0.1:${port}/api/accounts`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'retry', zjh: '99999999' }),
    })).json();
    assert.equal(missRes.ok, false, '未知学号 retry 应返回 ok: false');
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('2A 手机路由零撞车契约: phoneLocalRoutes 禁含 POST /api/phone/stop 且桌面改走 /api/phone/toggle', async () => {
  const { deps, cancelledGrabs } = buildStubDeps();
  const { phoneService, routes } = createHttpServer({ appDir: ROOT, htmlDesktop: '<html/>', htmlMobile: '<html/>', port: 0, deps });

  assert.equal('POST /api/phone/stop' in phoneService.phoneLocalRoutes, false, 'phoneLocalRoutes 不得与 phoneRoutes 撞车 POST /api/phone/stop');
  assert.equal('POST /api/phone/stop' in phoneService.phoneRoutes, true, 'phoneRoutes 必须保留远程单场停抢 POST /api/phone/stop');
  assert.equal('POST /api/phone/toggle' in routes, true, 'routes 必须保留桌面开关隧道 POST /api/phone/toggle');
  assert.equal('POST /api/phone/new-code' in routes, false, 'routes 不应残留与 phoneLocalRoutes 重复的 POST /api/phone/new-code');

  await phoneService.phoneRoutes['POST /api/phone/stop']({ id: 'act-42' });
  assert.deepEqual(cancelledGrabs, ['act-42']);

  const indexHtml = fs.readFileSync(path.join(ROOT, 'public', 'index.html'), 'utf8');
  assert.match(indexHtml, /\/api\/phone\/toggle/, '桌面端关闭手机访问必须走 /api/phone/toggle');
  assert.doesNotMatch(indexHtml, /\/api\/phone\/stop/, '桌面端不得再调用 /api/phone/stop');
});

test('GET /api/report 二课 8 维官方名称契约: 与学校实机完全一致并可精准联动 credit-gap', async () => {
  const { deps } = buildStubDeps();
  const { server } = createHttpServer({ appDir: ROOT, htmlDesktop: '<html/>', htmlMobile: '<html/>', port: 0, deps });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const port = server.address().port;
    const rep = await (await fetch(`http://127.0.0.1:${port}/api/report`)).json();
    assert.equal(rep.ok, true);
    const byKey = Object.fromEntries(rep.modules.map((m) => [m.key, m.name]));
    assert.deepEqual(byKey, {
      sxcz: '思想成长',
      sjxx: '实践学习',
      jycy: '就业创业',
      sswh: '宿舍文化',
      ydjk: '运动健康',
      jshj: '竞赛获奖',
      zttg: '主题投稿',
      xqzj: '学期总结',
    });

    const gapRes = computeCreditGaps(rep.modules, { sxcz: 3, sswh: 2 });
    assert.equal(matchActivityGap({ hdlx: '思想成长' }, gapRes)?.key, 'sxcz');
    assert.equal(matchActivityGap({ hdlx: '宿舍文化' }, gapRes)?.key, 'sswh');
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('统一 CDP 登录契约: 导出 runStuLoginFlow、保留页面报错提示与刷新验证码且子账号不再重复实现', () => {
  const { deps } = buildStubDeps();
  const mgr = createCdpManager({ storage: deps.storage, schoolApi: deps.schoolApi, ocrClient: deps.ocrClient });
  assert.equal(typeof mgr.runStuLoginFlow, 'function', 'cdpManager 必须导出共享登录引擎 runStuLoginFlow');

  const cdpSrc = fs.readFileSync(path.join(ROOT, 'src', 'browser', 'cdp.mjs'), 'utf8');
  assert.match(cdpSrc, /页面提示/, 'cdp.mjs 必须保留页面报错提示日志');
  assert.match(cdpSrc, /本校学生在线登录/, 'cdp.mjs 必须保留入口卡片点击');
  assert.match(cdpSrc, /nv !== oldCap/, 'cdp.mjs 必须保留失败后点击刷新验证码并等待新图');

  const acctSrc = fs.readFileSync(path.join(ROOT, 'src', 'school', 'accounts.mjs'), 'utf8');
  assert.match(acctSrc, /runStuLoginFlow/, 'accounts.mjs 必须复用 cdpDeps.runStuLoginFlow');
  assert.doesNotMatch(acctSrc, /uni-input-input/, 'accounts.mjs 不得残留重复的 CDP 填表循环');
});

test('1A 飞书 SDK 通用探测与依赖白名单契约: 支持 YXY_LARK_SDK_PATH 且无 Users\\WQ 硬编码', () => {
  const botSrc = fs.readFileSync(path.join(ROOT, 'src', 'integrations', 'feishu-bot.mjs'), 'utf8');
  assert.match(botSrc, /YXY_LARK_SDK_PATH/);
  assert.match(botSrc, /homedir/);
  assert.doesNotMatch(botSrc, /users[\\/]+wq|\.workbuddy/i, 'feishu-bot.mjs 严禁硬编码本机用户名或 workbuddy 路径');

  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  assert.ok(pkg.optionalDependencies && pkg.optionalDependencies['@larksuiteoapi/node-sdk'], 'package.json 必须声明 optionalDependencies["@larksuiteoapi/node-sdk"]');

  // 使用临时 mock 模块验证 YXY_LARK_SDK_PATH 探测生效
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'yxy-lark-'));
  const fakeMod = path.join(tmpDir, 'fake-lark.cjs');
  fs.writeFileSync(fakeMod, 'module.exports = { __fakeLark: true };', 'utf8');
  const prev = process.env.YXY_LARK_SDK_PATH;
  process.env.YXY_LARK_SDK_PATH = fakeMod;
  try {
    const loaded = loadLark();
    assert.ok(loaded, '配置 YXY_LARK_SDK_PATH 时 loadLark() 应返回模块');
  } finally {
    if (prev === undefined) delete process.env.YXY_LARK_SDK_PATH;
    else process.env.YXY_LARK_SDK_PATH = prev;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('runStuLoginFlow 行为契约(1): 登录页固定静态文案「我已阅读并同意 《隐私协议》」绝不得提前打断登录', async () => {
  const logs = [];
  let ocrCalls = 0;
  let refreshClicks = 0;
  let pollAfterSubmit = 0;
  const fakeCap = 'data:image/png;base64,' + Buffer.from('fake-png-1').toString('base64');

  const { deps } = buildStubDeps({
    storage: { log: (...a) => logs.push(a.join(' ')) },
    schoolApi: {
      whoami: async (tk) => (tk === 'valid-tok-1' ? { xh: '20260001', xm: '测试' } : null),
    },
  });

  const mgr = createCdpManager({
    storage: deps.storage,
    schoolApi: deps.schoolApi,
    ocrClient: { ocr: async () => { ocrCalls += 1; return 'AB12'; } },
    sleepFn: async () => {},
    ensureCdpBrowserFn: async () => [{ type: 'page', url: 'https://xg.tjise.edu.cn/stu/#/mainPages/login?userType=2', webSocketDebuggerUrl: 'ws://mock' }],
    cdpConnectFn: async () => ({
      close: () => {},
      eval: async (expr) => {
        if (expr.includes('HTMLInputElement.prototype')) return { result: { result: { value: 'ok' } } };
        if (expr.includes('tail:')) {
          pollAfterSubmit += 1;
          // 前 5 次轮询（含 w=2..4）仅返回页面底部固定静态文案，第 6 次才返回 token
          const tk = pollAfterSubmit >= 6 ? 'valid-tok-1' : '';
          return {
            result: {
              result: {
                value: JSON.stringify({
                  url: 'https://xg.tjise.edu.cn/stu/#/mainPages/login?userType=2',
                  tk,
                  tail: '学生登录 我已阅读并同意 《隐私协议》 立即登录',
                }),
              },
            },
          };
        }
        if (expr.includes('img.click()')) {
          refreshClicks += 1;
          return { result: { result: { value: 1 } } };
        }
        if (expr.includes('input.uni-input-input')) {
          return {
            result: {
              result: {
                value: JSON.stringify({
                  url: 'https://xg.tjise.edu.cn/stu/#/mainPages/login?userType=2',
                  n: 3,
                  cap: fakeCap,
                  tk: '',
                }),
              },
            },
          };
        }
        return { result: { result: { value: '' } } };
      },
    }),
  });

  let savedTok = '';
  const info = await mgr.runStuLoginFlow({
    zjh: '20260001',
    mm: 'DummyPass',
    label: '主账号',
    maxAttempts: 3,
    onSuccessToken: (tk) => { savedTok = tk; },
  });

  assert.equal(info?.xh, '20260001', '静态隐私协议文案下首轮应等到 token 返回并成功');
  assert.equal(savedTok, 'valid-tok-1');
  assert.equal(ocrCalls, 1, '首轮应一次成功，不应被静态文案打断重试');
  assert.equal(refreshClicks, 0, '首轮成功不应触发点图刷新验证码');
  assert.equal(logs.some((l) => l.includes('页面提示')), false, '静态文案不应记入页面报错提示日志');
});

test('runStuLoginFlow 行为契约(2): 出现真实「验证码错误」时记录页面提示、刷新验证码并在次轮成功', async () => {
  const logs = [];
  let ocrCalls = 0;
  let refreshClicks = 0;
  let attemptIdx = 0;
  let pollInAttempt = 0;
  const cap1 = 'data:image/png;base64,' + Buffer.from('cap-one').toString('base64');
  const cap2 = 'data:image/png;base64,' + Buffer.from('cap-two').toString('base64');
  let currentCap = cap1;

  const { deps } = buildStubDeps({
    storage: { log: (...a) => logs.push(a.join(' ')) },
    schoolApi: {
      whoami: async (tk) => (tk === 'valid-tok-2' ? { xh: '20260001', xm: '测试' } : null),
    },
  });

  const mgr = createCdpManager({
    storage: deps.storage,
    schoolApi: deps.schoolApi,
    ocrClient: { ocr: async () => { ocrCalls += 1; return ocrCalls === 1 ? 'BAD1' : 'OK22'; } },
    sleepFn: async () => {},
    ensureCdpBrowserFn: async () => [{ type: 'page', url: 'https://xg.tjise.edu.cn/stu/#/mainPages/login?userType=2', webSocketDebuggerUrl: 'ws://mock' }],
    cdpConnectFn: async () => ({
      close: () => {},
      eval: async (expr) => {
        if (expr.includes('HTMLInputElement.prototype')) {
          attemptIdx += 1;
          pollInAttempt = 0;
          return { result: { result: { value: 'ok' } } };
        }
        if (expr.includes('tail:')) {
          pollInAttempt += 1;
          if (attemptIdx === 1) {
            return {
              result: {
                result: {
                  value: JSON.stringify({
                    url: 'https://xg.tjise.edu.cn/stu/#/mainPages/login?userType=2',
                    tk: '',
                    tail: '学生登录 验证码错误 我已阅读并同意 《隐私协议》 立即登录',
                  }),
                },
              },
            };
          }
          return {
            result: {
              result: {
                value: JSON.stringify({
                  url: 'https://xg.tjise.edu.cn/stu/#/mainPages/login?userType=2',
                  tk: pollInAttempt >= 2 ? 'valid-tok-2' : '',
                  tail: '学生登录 我已阅读并同意 《隐私协议》 立即登录',
                }),
              },
            },
          };
        }
        if (expr.includes('img.click()')) {
          refreshClicks += 1;
          currentCap = cap2;
          return { result: { result: { value: 1 } } };
        }
        if (expr.includes('return img?img.src:""')) {
          return { result: { result: { value: JSON.stringify(currentCap) } } };
        }
        if (expr.includes('input.uni-input-input')) {
          return {
            result: {
              result: {
                value: JSON.stringify({
                  url: 'https://xg.tjise.edu.cn/stu/#/mainPages/login?userType=2',
                  n: 3,
                  cap: currentCap,
                  tk: '',
                }),
              },
            },
          };
        }
        return { result: { result: { value: '' } } };
      },
    }),
  });

  const info = await mgr.runStuLoginFlow({
    zjh: '20260001',
    mm: 'DummyPass',
    label: '主账号',
    maxAttempts: 3,
  });

  assert.equal(info?.xh, '20260001');
  assert.equal(ocrCalls, 2, '首轮验证码错误后应进入第 2 轮识别');
  assert.equal(refreshClicks, 1, '首轮失败后应点击刷新验证码');
  assert.ok(logs.some((l) => l.includes('页面提示') && l.includes('验证码错误')), '应打印真实页面报错提示');
});

test('配置导出/导入往返契约: 兼容前端 { cfg: exported } 载荷、返回 msg 且不污染 cfg 顶层', async () => {
  const { deps } = buildStubDeps({
    storage: {
      cfg: {
        pollIntervalSec: 30,
        grabEarlyMs: 2000,
        idaasPwd: 'keep-secret',
        secret: 'keep-hook-secret',
        feishuAppSecret: 'keep-fs-secret',
        accounts: [{ zjh: '20260002', mm: 'keep-sub-pwd', enabled: true }],
      },
      maskCfg() {
        return {
          pollIntervalSec: 45,
          grabEarlyMs: 2500,
          idaasPwd: '••••••',
          secret: '••••••',
          feishuAppSecret: '••••••',
          accounts: [{ zjh: '20260002', mm: '••••••', enabled: true }],
        };
      },
    },
  });
  const { server } = createHttpServer({ appDir: ROOT, htmlDesktop: '<html/>', htmlMobile: '<html/>', port: 0, deps });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const port = server.address().port;
    const exported = await (await fetch(`http://127.0.0.1:${port}/api/config/export`)).json();
    // 复刻 public/index.html importCfg() 发送的 { cfg: j.cfg || j } 载荷
    const imp = await (await fetch(`http://127.0.0.1:${port}/api/config/import`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ cfg: exported }),
    })).json();
    assert.equal(imp.ok, true);
    assert.ok(typeof imp.msg === 'string' && imp.msg.length > 0, '导入接口必须返回可供前端展示的非空 msg');
    assert.equal(deps.storage.cfg.pollIntervalSec, 45, '导入的普通配置字段应生效');
    assert.equal(deps.storage.cfg.grabEarlyMs, 2500);
    assert.equal('cfg' in deps.storage.cfg, false, '不得把外层 cfg 当成脏键写入 storage.cfg');
    assert.equal('ok' in deps.storage.cfg, false, '不得把导出包裹的 ok 写入 storage.cfg');
    assert.equal(deps.storage.cfg.idaasPwd, 'keep-secret', '敏感密码字段不得被导入覆盖');
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('sysinfo 子结构、诊断版本号、HTML 转义与 lockfile/守卫一致性契约', async () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  const lock = fs.readFileSync(path.join(ROOT, 'package-lock.json'), 'utf8');
  assert.match(lock, /@larksuiteoapi\/node-sdk/, 'package-lock.json 必须与 package.json 的 optionalDependencies 同步');

  const checkSrc = fs.readFileSync(path.join(ROOT, 'tools', 'code_shape', 'check.mjs'), 'utf8');
  assert.match(checkSrc, /optionalDependencies/, 'code_shape/check.mjs 必须同时检查 optionalDependencies 白名单');

  const indexHtml = fs.readFileSync(path.join(ROOT, 'public', 'index.html'), 'utf8');
  assert.match(indexHtml, /esc\(f\.f\)/, 'public/index.html sysFiles 必须对文件名执行 esc(f.f) 转义');

  const { deps } = buildStubDeps();
  const { server } = createHttpServer({ appDir: ROOT, htmlDesktop: '<html/>', htmlMobile: '<html/>', port: 0, deps });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const port = server.address().port;
    const sys = await (await fetch(`http://127.0.0.1:${port}/api/sysinfo`)).json();
    assert.ok(Array.isArray(sys.files) && sys.files.length > 0 && 'f' in sys.files[0] && 'kb' in sys.files[0]);
    for (const k of ['n', 'winRate', 'medFirstHit', 'medLat']) {
      assert.ok(k in sys.grabAgg, `sysinfo.grabAgg 缺少字段: ${k}`);
    }
    assert.ok(Array.isArray(sys.grabList));

    const diag = await (await fetch(`http://127.0.0.1:${port}/api/diagnostic/export`)).json();
    assert.equal(diag.ok, true);
    assert.equal(diag.appVersion, pkg.version, 'diagnostic/export 的 appVersion 应与 package.json 一致而非硬编码 phase2');
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});
