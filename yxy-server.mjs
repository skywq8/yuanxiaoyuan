#!/usr/bin/env node
/**
 * 元小元 · 本地控制台 (Web UI 版 v5)
 * 启动: node yxy-server.mjs   然后浏览器打开 http://localhost:8899
 *
 *  - 全自动登录: 无需手输账号/验证码 (ddddocr 本地识别 + 浏览器自动填表)
 *  - 自动抢全部: 监控开启后, 预约所有即将开报的活动, 校准服务器时钟到点开抢
 *  - UI 配置一切: 账号/推送/监控/抢报参数/类型筛选/黑名单, 不用动文件
 *  - 机器人互通: 钉钉/企业微信/飞书, 支持菜单卡片、结果回传
 */
import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import http from 'http';
import os from 'os';
import { spawn, spawnSync } from 'child_process';
import { createRequire } from 'module';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const F = {
  token: path.join(__dirname, 'yxy-token.txt'),
  account: path.join(__dirname, 'yxy-account.json'),
  config: path.join(__dirname, 'yxy-monitor.json'),
  state: path.join(__dirname, 'yxy-monitor-state.json'),
  profile: path.join(__dirname, '.chrome-profile'),
};
const BASE = 'https://xg.tjise.edu.cn/dr/api';
const STU = 'https://xg.tjise.edu.cn/stu/';
const AES_KEY = Buffer.from('PrWHFY6wDrmtr5TM');
const RUNLOCK = path.join(__dirname, '.yxy-running'); // v33.0: 运行锁 — 启动写入/干净退出删除; 存在且端口失联 = 上次异常崩溃(watchdog 据此自动拉起)
const PORT = 8899;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------- 日志 (必须最先初始化——启动自检等模块都会调用它) ----------
const logs = [];
function log(...a) {
  const line = `[${new Date().toTimeString().slice(0, 8)}] ${a.join(' ')}`;
  try { logs.push(line); if (logs.length > 500) logs.shift(); } catch { /* 初始化前调用也不崩 */ }
  console.log(line);
}
// v31.6 (D): 抢报事件落盘 — 控制台窗口日志关掉就没了, 抢报关键事件写 grab-live.log 供事后复盘 (1MB 轮转)
const GRABLOG_FILE = path.join(__dirname, 'grab-live.log');
function grabLog(...a) {
  try {
    if (fs.existsSync(GRABLOG_FILE) && fs.statSync(GRABLOG_FILE).size > 1_000_000) fs.renameSync(GRABLOG_FILE, GRABLOG_FILE + '.old');
    fs.appendFileSync(GRABLOG_FILE, `[${new Date().toISOString().slice(11, 23)}] ${a.join(' ')}\n`);
  } catch { /* ignore */ }
}

// 守护: 任何未捕获异常都不让服务器进程崩掉 (长期挂机稳定性)
// 启动自检: WebSocket 全局变量需要 Node 21+ (22 稳定), 低版本下统一认证/课表链路不可用
const WS_OK = typeof WebSocket !== 'undefined';
if (!WS_OK) {
  log('⛔⚠️ 当前 Node ' + process.versions.node + ' 没有内置 WebSocket — 统一认证自动登录/课表功能不可用!');
  log('⛔⚠️ 解决: 用 start-console.bat 启动(已固定 Node 22 路径), 不要用系统旧版 node');
} else {
  log('✅ Node ' + process.versions.node + ' | WebSocket 可用');
}
process.on('uncaughtException', (e) => log('⚠️ 未捕获异常(已忽略):', String(e && e.stack || e).slice(0, 300)));
process.on('unhandledRejection', (e) => log('⚠️ 未处理的Promise异常(已忽略):', String(e).slice(0, 300)));
// Ctrl+C / 任务管理器结束: 先停监控关浏览器再退出
process.on('SIGINT', () => { try { stopMonitor(); phoneStop('程序退出'); } catch { /* ignore */ } try { if (chromeChild) { try { chromeChild.kill(); } catch { /* ignore */ } chromeChild = null; } } catch { /* ignore */ } try { fs.existsSync(RUNLOCK) && fs.unlinkSync(RUNLOCK); } catch { /* ignore */ } process.exit(0); });
process.on('exit', () => { try { if (fs.existsSync(RUNLOCK) && fs.readFileSync(RUNLOCK, 'utf8').trim() === String(process.pid)) fs.unlinkSync(RUNLOCK); } catch { /* ignore */ } });
const read = (f, d) => (fs.existsSync(f) ? fs.readFileSync(f, 'utf8').trim() : d);
const BOOT_ID = 'b' + Date.now().toString(36); // 本次进程标识: 页面据此自动重载, 杜绝旧页面假死
const readJson = (f, d) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return d; } };
// v18.0 (A4/二阶XSS): 所有来自学校接口的文本(活动名/类型/地点/详情/历史)在数据入口统一去掉标签,
// 页面拼 innerHTML 的 20 多处拼接点从此安全 — 比逐处转义更不易漏
const stripTags = (s) => String(s ?? '').replace(/<\/?[a-zA-Z][^>]*>/g, '').slice(0, 5000);
// ---------- DPAPI 密码加密 (v19.0 P2-14, 借鉴 campus-activity-assistant) ----------
// Windows 当前用户加密: 密文只在本机本用户可解, 换机/换用户/文件拷走都解不开, 密钥管理零负担。
// 落盘格式 'dpapi:v1:<base64>'; 内存中始终是解密态明文(与掩码逻辑解耦)。密码经 stdin 传入, 不进命令行。
// ⚠️ 必须定义在 cfg 加载之前 — cfg 载入即调 decryptSecret, 放后面会 TDZ 报错(已踩坑)
const DPAPI_PREFIX = 'dpapi:v1:';
let dpapiBroken = false;
function dpapiCall(mode, text) {
  const ps = 'Add-Type -AssemblyName System.Security;' +
    "$in=[Console]::In.ReadToEnd().TrimEnd();" +
    "$e=[Text.Encoding]::UTF8.GetBytes('yxy-yuanxiaoyuan-v1');" +
    (mode === 'protect'
      ? "$out=[Convert]::ToBase64String([System.Security.Cryptography.ProtectedData]::Protect([Text.Encoding]::UTF8.GetBytes($in),$e,[System.Security.Cryptography.DataProtectionScope]::CurrentUser));"
      : "$out=[Text.Encoding]::UTF8.GetString([System.Security.Cryptography.ProtectedData]::Unprotect([Convert]::FromBase64String($in),$e,[System.Security.Cryptography.DataProtectionScope]::CurrentUser));") +
    '[Console]::Out.Write($out)';
  const r = spawnSync('powershell', ['-NoProfile', '-NonInteractive', '-Command', ps], { input: text, encoding: 'utf8', timeout: 15000, windowsHide: true });
  if (r.status !== 0) throw new Error('DPAPI ' + mode + ' 失败: ' + String(r.stderr || '').slice(0, 120));
  return String(r.stdout || '').trim();
}
function encryptSecret(v) {
  if (v == null || v === '' || String(v).startsWith(DPAPI_PREFIX)) return v;
  if (process.platform !== 'win32') return v;
  try { return DPAPI_PREFIX + dpapiCall('protect', String(v)); }
  catch (e) { if (!dpapiBroken) { dpapiBroken = true; log('⚠️ DPAPI 不可用, 密码暂以明文保存: ' + e.message); } return v; }
}
function decryptSecret(v) {
  if (typeof v !== 'string' || !v.startsWith(DPAPI_PREFIX)) return v;
  try { return dpapiCall('unprotect', v.slice(DPAPI_PREFIX.length)); }
  catch { log('⚠️ DPAPI 解密失败(换机/换用户?), 该密码按无效处理, 请重新填写'); return ''; }
}
// v18.0 (A4): 通知富文本白名单净化 — 只保留段落/加粗等无属性标签, <img>/<a>/<iframe> 及一切事件属性全部剥除。
// 原来只删 <script>, <img onerror=...> 一样能执行 → 学校平台一条恶意消息即可在控制台页执行 JS
const sanitizeNoticeHtml = (s) => String(s ?? '')
  .replace(/<script[\s\S]*?<\/script>/gi, '')
  .replace(/<style[\s\S]*?<\/style>/gi, '')
  .replace(/<iframe[\s\S]*?<\/iframe>/gi, '')
  .replace(/<(?!\/?(p|br|strong|b|em|i|u|span|div)\b)[a-zA-Z][^>]*(?:\/?>|$)/gi, '')
  .replace(/<([a-zA-Z]+)\s[^>]*>/g, '<$1>')
  .slice(0, 60000);

// ---------- 历史记录 (持久化) ----------
const HIST_FILE = path.join(__dirname, 'yxy-history.jsonl');
let history = readJson(HIST_FILE, []) || [];
try { if (fs.existsSync(HIST_FILE)) history = fs.readFileSync(HIST_FILE, 'utf8').split('\n').filter(Boolean).map((l) => { try { const o = JSON.parse(l); if (o && !o.date) { const dt = new Date(o.ts); if (!isNaN(dt)) { o.date = dt.toISOString().slice(0, 10); o.ts = dt.toTimeString().slice(0, 8); } } return o; } catch { return null; } }).filter(Boolean).slice(-200); } catch { /* ignore */ }
function addHistory(type, text) {
  history.push({ ts: new Date().toTimeString().slice(0, 8), date: new Date().toISOString().slice(0, 10), type, text: stripTags(text) });
  if (history.length > 200) history = history.slice(-200);
  try { fs.appendFileSync(HIST_FILE, JSON.stringify({ ts: new Date().toISOString(), type, text }) + '\n'); } catch { /* ignore */ }
}

// ---------- 配置 ----------
const DEFAULT_CFG = {
  webhookType: 'wecom', webhookUrl: '', secret: '', atAll: false,
  pollIntervalSec: 30, preNotifyMinutes: [10, 1], preAtAll: false,
  autoGrabAll: true, autoGrab: [], grabTypes: [], blockKeywords: [],
  grabIntervalMs: 200, grabDurationSec: 180, grabBurst: 3,
  grabDirtyShots: 6, // v33.8: 开门散弹 — 第 1 轮每账号并发发数(1=单发, 上限12), 服务器只认第一个成功的
  grabEarlyMs: 2000, // v33.9: 抢跑深度毫秒 — 提前这么多起跑预热齐射(学校对「报名未开始」零成本拒绝), 11-17 实测服务器早开 >300ms, 300ms 已不够
  chaseWindowMin: 2, // 追抢窗口(分钟): 开抢后多久内被发现仍会追抢; 新发现的活动不受此限(发布即报名中的必须立即抢)
  feishuAppId: '', feishuAppSecret: '', dailyBrief: true,
  activityReminderMin: 30, pushNewMsg: true,
  notifyTimes: ['12:00', '20:00'],
  idaasUser: '', idaasPwd: '',
  accounts: [], // 多账号: [{zjh, mm, note, enabled}]  (v19.0: mm 落盘为 DPAPI 密文)
  feishuAllowUsers: [], // v19.0: 飞书验证码白名单(open_id/姓名子串), 空=任何成员都可发验证码(旧行为)
  backflowProbeMin: 2, // v32.0: 名额回流补抢探测间隔(分钟) — 满员活动低频试探 signUp, 命中即占位
  backflowProbeSec: 15, // v33.8: 回流秒级探测间隔(最小5s) — >0 优先于分钟档; 别人退了秒级插队
  conflictWarn: true, // v32.0: 报名冲突预警 — 与已报名活动时间重叠时暂停自动抢, 需手动确认才抢
  autoTune: true, // v33.0: 抢报参数自适应 — 依据战报数据自动微调 grabIntervalMs(至多每小时一次)
  qrPushTimes: [], // v33.0: 一码通定时推送时间(HH:MM 列表) — 到点把最新二维码推到群里
  termStart: '2026-08-31', // v33.4: 本学期第一周周一(YYYY-MM-DD) — 课表「本周」按日期推算当前教学周
  xkCourses: [], // v33.6: 选课目标课程名列表(一行一门) — 选课页出现课程名即推送提醒
};
// v33.6: 选课助手运行时状态 — xkCaptureOn=手动开启的抓包监听(快抢课时才开, 非常驻); _xkHookTs=hook 注入时间
let xkCaptureOn = false;
let _xkHookTs = 0;
// v33.6b: 选课抓包 hook (sessionStorage 持久化版) — 记录跨页面跳转保留(旧版存 window 内存, 提交后页面一刷新记录全丢);
// 过滤页面自身导航 GET(/courseSelect/courseSelect/index), 只留真实业务请求
const XK_HOOK_JS = `(()=>{const K='__xkLogs',S=window.sessionStorage;const get=()=>{try{return JSON.parse(S.getItem(K)||'[]')}catch(e){return []}};const add=x=>{try{const a=get();a.push(x);S.setItem(K,JSON.stringify(a.slice(-40)))}catch(e){}};if(window.__xkHooked)return 1;window.__xkHooked=1;const oo=XMLHttpRequest.prototype.open,os=XMLHttpRequest.prototype.send,of=window.fetch;XMLHttpRequest.prototype.open=function(m,u){this.__u=u;this.__m=m;return oo.apply(this,arguments)};XMLHttpRequest.prototype.send=function(b){try{const u=this.__u||'';if(/courseSelect|xsxk/i.test(u)&&!/\\.(js|css|png)/.test(u)&&!(/^GET$/i.test(this.__m||'GET')&&/courseSelect\\/courseSelect\\/index/.test(u)))add({via:'xhr',m:this.__m||'GET',u:String(u).slice(0,220),b:String(b||'').slice(0,500)})}catch(e){}return os.apply(this,arguments)};window.fetch=function(u,o){try{const url=typeof u==='string'?u:(u&&u.url)||'';const m=((o&&o.method)||'GET').toUpperCase();const b=(o&&o.body)||'';if(/courseSelect|xsxk/i.test(url)&&!/\\.(js|css|png)/.test(url)&&!(m==='GET'&&/courseSelect\\/courseSelect\\/index/.test(url)))add({via:'fetch',m,u:String(url).slice(0,220),b:String(b).slice(0,500)})}catch(e){}return of.apply(this,arguments)};return 2})()`;
const XK_READ_JS = `JSON.stringify((()=>{try{return JSON.parse(sessionStorage.getItem('__xkLogs')||'[]')}catch(e){return []}})().slice(-30))`;
let cfg = { ...DEFAULT_CFG, ...readJson(F.config, {}) };
// v19.0 (P2-14): 载入即解密 — 内存保持明文供登录使用, saveCfg 落盘前重新加密
cfg.idaasPwd = decryptSecret(cfg.idaasPwd);
if (Array.isArray(cfg.accounts)) cfg.accounts = cfg.accounts.map((a) => ({ ...a, mm: decryptSecret(a.mm) }));
// v31.5 (P0-2b): 一次性迁移 — v19 之前的 yxy-account.json 是明文落盘, 启动时重加密写回
try {
  const legacyAcc = readJson(F.account, null);
  if (legacyAcc && typeof legacyAcc.mm === 'string' && legacyAcc.mm && !legacyAcc.mm.startsWith(DPAPI_PREFIX)) {
    fs.writeFileSync(F.account, JSON.stringify({ zjh: legacyAcc.zjh, mm: encryptSecret(legacyAcc.mm) }, null, 2));
    log('🔒 账号文件已迁移为 DPAPI 加密存储 (旧版明文已消除)');
  }
} catch { /* ignore */ }
const saveCfg = () => {
  const out = { ...cfg, idaasPwd: encryptSecret(cfg.idaasPwd), accounts: (cfg.accounts || []).map((a) => ({ ...a, mm: encryptSecret(a.mm) })) };
  fs.writeFileSync(F.config, JSON.stringify(out, null, 2));
};
// v18.0 (A3/P0-2): API 返回面脱敏 — 密码/密钥字段回传掩码; 收到掩码值的写请求直接丢弃该字段
// (原来 /api/state 把 idaasPwd/feishuAppSecret/secret/accounts[].mm 明文整包回传, /api/accounts raw 同样)
const MASK = '••••••';
const isMask = (v) => v === MASK;
const maskCfg = (c) => {
  const o = { ...c };
  for (const k of ['idaasPwd', 'feishuAppSecret', 'secret']) if (o[k]) o[k] = MASK;
  if (Array.isArray(o.accounts)) o.accounts = o.accounts.map((a) => ({ ...a, mm: a.mm ? MASK : '' }));
  return o;
};

function lanUrl() {
  // v18.0 (A1): 服务只绑 127.0.0.1, 控制台地址统一回环 — 局域网地址已不可达, 不再误导
  return `http://localhost:${PORT}`;
}

// ---------- 基础 API ----------
const token = () => read(F.token, '');
async function api(pathname, { method = 'GET', body, auth = true, tk, timeoutMs } = {}) {
  // v17.0: 增加超时(AbortSignal.timeout) — 原先无超时, undici 默认 300s, 学校瞬时打满时一次挂起就废掉整个黄金窗口
  let res;
  try {
    res = await fetch(BASE + pathname, {
      method,
      headers: { 'content-type': 'application/json', ...((auth && (tk || token())) ? { token: tk || token() } : {}) },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(timeoutMs || 8000),
    });
  } catch (e) {
    const t = /timeout|abort|timed out/i.test(String(e.message || e) + String(e.cause || ''));
    return { status: 0, json: null, err: t ? 'timeout' : String(e.message || e) };
  }
  let j = null; try { j = await res.json(); } catch { /* ignore */ }
  return { status: res.status, json: j };
}
const parseCn = (s) => {
  const m = s && s.match(/(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2}):(\d{2})/);
  return m ? new Date(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]).getTime() : null;
};
async function listActivities() {
  // v22.1: 翻页拉全 — 学校接口默认只给第一页 50 条, 排序靠后的活动(比如今天即将开报的)会被挤掉
  const out = [];
  const seen = new Set();
  for (let p = 1; p <= 4; p++) {
    const r = await api('/rjyHd/listActivity', { method: 'POST', body: { pageNum: p, pageSize: 50 } });
    if (r.json?.code !== 1) { if (p === 1) throw new Error('活动列表失败: ' + JSON.stringify(r.json || r.status)); break; }
    for (const a of (r.json.data.list || [])) { if (!seen.has(a.id)) { seen.add(a.id); out.push(a); } }
    if (!r.json.data.list || r.json.data.list.length < 50) break;
  }
  return out;
}
// v31.5 (P2-19): 10s TTL 缓存 — UI 每 3s 轮询 /api/state, 裸调 whoami = 每分钟 ~20 次学校请求 → 6 次
// v31.6 (F): stale-while-error — 学校瞬时限流/风控时 /auth/info 可能连续失败几秒,
//        60s 内沿用上次成功结果, 避免 UI 顶栏"主账号未登录"闪现 (11-17 抢报后实证)
let _whoCache = { ts: 0, info: null, pending: null, lastGood: null, lastGoodTs: 0 };
function whoamiCached() {
  if (Date.now() - _whoCache.ts < 10_000) return Promise.resolve(_whoCache.info);
  if (!_whoCache.pending) {
    _whoCache.pending = whoami()
      .then((i) => {
        if (i) { _whoCache.lastGood = i; _whoCache.lastGoodTs = Date.now(); }
        _whoCache = { ts: Date.now(), info: i, pending: null, lastGood: _whoCache.lastGood, lastGoodTs: _whoCache.lastGoodTs };
        return i;
      })
      .catch(() => {
        _whoCache = { ts: Date.now(), info: null, pending: null, lastGood: _whoCache.lastGood, lastGoodTs: _whoCache.lastGoodTs };
        return null;
      });
  }
  const p = _whoCache.pending;
  // 校验失败但 60s 内有过成功 → 给 UI 返回上次结果, 不闪"未登录"
  return p.then((i) => i || (Date.now() - _whoCache.lastGoodTs < 60_000 ? _whoCache.lastGood : null));
}
async function whoami(tk = token()) {
  try {
    // v17.0: 2s 超时 — whoami 会被账号组探测在开抢路径上调用, 不能让它挂死
    const r = await fetch(BASE + '/auth/info', { method: 'POST', headers: { 'content-type': 'application/json', token: tk }, body: '{}', signal: AbortSignal.timeout(2000) });
    const j = await r.json();
    if (j?.code === 1 && j?.data?.xh) return j.data;
  } catch { /* ignore */ }
  return null;
}

// ---------- 多账号 ----------
const SUBTOK_FILE = path.join(__dirname, 'yxy-subtokens.json');
const subTokens = new Map(Object.entries(readJson(SUBTOK_FILE, {}))); // zjh -> token
const saveSubTokens = () => fs.writeFileSync(SUBTOK_FILE, JSON.stringify(Object.fromEntries(subTokens), null, 2));
// 学校消息详情缓存(持久化): 消息链接里的 code 是一次性凭证, 成功提取过就必须存盘, 否则重启后重取会得到『未找到该数据或数据已删除』
const MSGDETAIL_FILE = path.join(__dirname, 'yxy-msgdetail.json');
const msgDetailCache = new Map(Object.entries(readJson(MSGDETAIL_FILE, {})));
const saveMsgDetail = () => { try { fs.writeFileSync(MSGDETAIL_FILE, JSON.stringify(Object.fromEntries(msgDetailCache))); } catch { /* ignore */ } };
// v31.5 (P3-20): subAccountsReady 死代码已删 — 无任何引用, buildAcctCache 取代
// v17.0 (P0-04): 账号组缓存 — 并发探测 + 5 分钟 TTL。原来 runGrab 开抢前串行 whoami 每个账号一次 RTT,
// 3 个子账号白送 0.5-1s, 正好落在黄金风暴窗口里。现在只在预热阶段构建, runGrab 只读缓存。
let acctCache = { ts: 0, accts: null };
async function buildAcctCache() {
  const list = (cfg.accounts || []).filter((a) => a.enabled !== false);
  const probes = await Promise.all(list.map(async (acc) => {
    const tk = subTokens.get(acc.zjh) || '';
    const info = await whoami(tk).catch(() => null);
    return { zjh: acc.zjh, note: acc.note || '', token: tk, valid: !!info, xm: info?.xm || acc.note || '', types: acc.types || [], block: acc.block || [] };
  }));
  acctCache = { ts: Date.now(), accts: probes };
  return probes;
}
async function loginSubAccount(acc) {
  // P0-1: 多个子账号在同一浏览器里串行登录, 与主账号/统一认证登录互斥
  return withLoginFlow(() => loginSubAccountInner(acc));
}
async function loginSubAccountInner(acc) {
  log(`子账号登录: ${acc.zjh}${acc.note ? '(' + acc.note + ')' : ''}`);
  // v17.0 (P1-08): 抢报运行中禁止登录 — 登录会重启 CDP 浏览器/切换账号, 可能干扰正在进行的抢报; 最多等 5 分钟
  {
    const t0 = Date.now();
    let waited = false;
    while (grabActive > 0 && Date.now() - t0 < 300_000) { if (!waited) { log('⏳ 抢报运行中, 登录排队等待...'); waited = true; } await sleep(5000); }
    if (grabActive > 0) { log('⛔ 抢报持续运行超 5 分钟, 放弃本次子账号登录'); return null; }
  }
  let headless = true;
  // v18.0 (B3/P1-09): 单账号登录总预算 90s — 原来 6 次重试 × 长等待最坏 5-8 分钟,
  // ensureSubAccountTokens 串行 3 个子账号能占住登录锁十几分钟, 手动重登只能无限干等
  const loginBudget = Date.now() + 90_000;
  for (const mode of ['headless', 'headed']) {
    if (Date.now() > loginBudget) { log(`⏳ 子账号 ${acc.zjh} 登录预算 90s 耗尽, 放弃(监控巡检稍后会再试)`); return null; }
    try {
      let targets = await ensureCdpBrowser(CDP_PORT, headless, mode === 'headed');
      let page = targets.find((x) => x.type === 'page' && /xg\.tjise\.edu\.cn/.test(x.url));
      // 没有 xg 页面就开一个(否则后续 eval 打在空白页上会拿不到任何字段)
      if (!page) {
        await fetch(`http://127.0.0.1:${CDP_PORT}/json/new?` + encodeURIComponent('https://xg.tjise.edu.cn/stu/'), { method: 'PUT' }).catch(() => {});
        await sleep(5000);
        targets = await cdpTargets(CDP_PORT) || [];
        page = targets.find((x) => x.type === 'page' && /xg\.tjise\.edu\.cn/.test(x.url));
      }
      if (!page) throw new Error('无法打开学工页面');
      const cdp = await cdpConnect(page.webSocketDebuggerUrl);
  // 页签引导链: 清过期 token → 导航登录页 → 关『身份验证失败』弹窗 → 点『本校学生在线登录』→ 等表单就绪
  try {
    await cdp.eval(`(async()=>{
      try{localStorage.removeItem('xgUniToken')}catch(e){};
      if(!/#\/mainPages\/login/.test(location.href)){location.href=${JSON.stringify(STU + '#/mainPages/login?userType=2')};await new Promise(r=>setTimeout(r,3000))}
      for(let w=0;w<12;w++){
        await new Promise(r=>setTimeout(r,900));
        const reBtn=[...document.querySelectorAll('uni-button,button,a,div')].filter(e=>e.offsetParent!==null&&/重新登录/.test(e.innerText||'')&&e.innerText.trim().length<10).pop();
        if(reBtn){reBtn.click();await new Promise(r=>setTimeout(r,1200))}
        const stuBtn=[...document.querySelectorAll('uni-button,button,a,div')].filter(e=>e.offsetParent!==null&&/本校学生在线登录/.test(e.innerText||'')).sort((a,b)=>a.innerText.length-b.innerText.length)[0];
        if(stuBtn){
          // uni-app 的卡片需要真实坐标事件序列, 合成 .click() 无效
          const r=stuBtn.getBoundingClientRect();
          const cx=r.x+r.width/2, cy=r.y+r.height/2;
          const el=document.elementFromPoint(cx,cy)||stuBtn;
          const o={bubbles:true,cancelable:true,clientX:cx,clientY:cy,view:window,detail:1};
          el.dispatchEvent(new MouseEvent('mousedown',o));
          el.dispatchEvent(new MouseEvent('mouseup',o));
          el.dispatchEvent(new MouseEvent('click',o));
          stuBtn.dispatchEvent(new MouseEvent('click',o));
          await new Promise(r=>setTimeout(r,3000));
        }
        const ins=[...document.querySelectorAll('input')].filter(i=>i.offsetParent!==null).length;
        if(ins>=3)break;
      }
      return 'ready';
    })()`);
    await sleep(13000);
  } catch { /* ignore */ }
      try {
        for (let attempt = 1; attempt <= 6; attempt++) {
          if (Date.now() > loginBudget) { log(`⏳ 子账号 ${acc.zjh} 登录预算 90s 耗尽(第${attempt}次尝试前), 放弃`); return null; }
          let st = null;
          for (let i = 0; i < 20; i++) {
            const r = await cdp.eval(`JSON.stringify((()=>{
              try{
                const is=[...document.querySelectorAll('input.uni-input-input')];
                const img=[...document.querySelectorAll('img')].filter(e=>e.src&&e.src.startsWith('data:image/png')&&e.src.length>2000&&e.width>=e.height*1.8).pop();
                return {url:location.href,n:is.length,cap:img?img.src:'',token:localStorage.getItem('xgUniToken')||''};
              }catch(e){return {url:location.href,n:0,cap:'',token:'',err:String(e.message||e)}}
            })())`);
            st = JSON.parse(r?.result?.result?.value || '{}');
            if (st.token) {
              const info = await whoami(st.token);
              if (info && info.xh === acc.zjh) { subTokens.set(acc.zjh, st.token); saveSubTokens(); return info; }
              if (info) {
                // 登录的是别的账号(上个子账号/主账号): 清掉登录态刷新, 否则会一直卡在这里
                log(`  子账号 ${acc.zjh}: 检测到其他账号(${info.xh})登录态, 清除后重新登录`);
                await cdp.eval(`localStorage.removeItem('xgUniToken');location.reload();`);
                await sleep(4000);
                continue;
              }
            }
            if ((st.url || '').includes('login') && st.n >= 3 && st.cap) break;
            await sleep(700);
          }
          if (!st || !st.cap) { log(`  子账号 ${acc.zjh} 第${attempt}次: 登录页未就绪(${(st && st.err) || '无验证码图片'}), 重试...`); continue; }
          const code = (await ocr(Buffer.from(st.cap.split(',')[1], 'base64'))).toUpperCase();
          log(`  子账号 ${acc.zjh} 第${attempt}次: 验证码 = ${code[0] || '*'}**${code.slice(-1)}`); // v31.5 (P0-4): 脱敏, 保留首尾供人工核对
          await cdp.eval(`(()=>{
            const set=(inp,val)=>{const s=Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype,'value').set;s.call(inp,val);inp.dispatchEvent(new Event('input',{bubbles:true}));inp.dispatchEvent(new Event('change',{bubbles:true}))};
            const is=[...document.querySelectorAll('input.uni-input-input')];
            set(is[0],${JSON.stringify(acc.zjh)});set(is[1],${JSON.stringify(acc.mm)});set(is[2],${JSON.stringify(code)});
            if(!window.__cbTicked){const cb=document.querySelector('.uni-checkbox-input');if(cb){cb.click();window.__cbTicked=true}}
            const btn=[...document.querySelectorAll('uni-button')].find(e=>e.innerText.includes('登录'));if(btn)btn.click();
            return 'ok';
          })()`);
          // v17.0 (P2-18): 删除从未赋值的 done 变量与不可达的 if(done)break — 状态由 return/break 明确表达
          for (let i = 0; i < 10; i++) {
            await sleep(800);
            const r = await cdp.eval(`JSON.stringify((()=>({url:location.href,token:localStorage.getItem('xgUniToken')||'',tail:document.body.innerText.slice(-80)}))())`);
            const o = JSON.parse(r?.result?.result?.value || '{}');
            if (o.token) {
              const info = await whoami(o.token);
              if (info && info.xh === acc.zjh) { subTokens.set(acc.zjh, o.token); saveSubTokens(); return info; }
              if (info) break;
            }
            if (/验证码|密码|账号|勾选|失败|错误/.test(o.tail || '') && i >= 4) break;
          }
          // v17.0 (P1-07): 验证码刷新必须用与检测/等待一致的筛选器 — 原来 querySelector 取第一个 png
          // (很可能是 logo/头像), 点了不刷新 → 6 次重试全用同一张过期码 → 登录必失败
          await cdp.eval(`(()=>{const img=[...document.querySelectorAll('img')].filter(e=>e.src&&e.src.startsWith('data:image/png')&&e.src.length>2000&&e.width>=e.height*1.8).pop();if(img)img.click();return img?1:0})()`);
          const oldCap = st.cap;
          for (let i = 0; i < 10; i++) {
            await sleep(400);
            const r = await cdp.eval(`JSON.stringify((()=>{const img=[...document.querySelectorAll('img')].filter(e=>e.src&&e.src.startsWith('data:image/png')&&e.src.length>2000&&e.width>=e.height*1.8).pop();return img?img.src:''})())`);
            const nv = JSON.parse(r?.result?.result?.value || '""');
            if (nv && nv !== oldCap) break;
          }
        }
      } finally { cdp.close(); }
    } catch (e) { log('子账号登录出错(' + mode + '):', e.message); }
    headless = false;
  }
  return null;
}
async function ensureSubAccountTokens() {
  const list = (cfg.accounts || []).filter((a) => a.enabled !== false);
  if (!list.length) return 0;
  log(`准备 ${list.length} 个子账号登录态...`);
  let ok = 0;
  for (const acc of list) {
    // v18.0 (B3): 抢报运行中/临近开抢不再串行占锁登录 — 交给 30min 巡检的错峰重登
    if (grabActive > 0) { log(`⏳ 抢报运行中, 跳过子账号 ${acc.zjh} 登录(巡检稍后重试)`); continue; }
    const now = Date.now() + clockOffset;
    const soon = [...scheduledGrabs.values()].some((e) => { const t = parseCn(e.act.bmkssj); return t && t > now && t - now < 300_000; });
    if (soon) { log(`⏳ 5 分钟内有预约抢报, 跳过子账号 ${acc.zjh} 登录`); continue; }
    const tk = subTokens.get(acc.zjh) || '';
    if (await whoami(tk)) { ok++; continue; }
    const info = await loginSubAccount(acc).catch(() => null);
    if (info) ok++; else log(`⚠️ 子账号 ${acc.zjh} 登录失败, 抢报时将显式标注为「未参与」`);
  }
  log(`子账号就绪: ${ok}/${list.length}`);
  return ok;
}

// ---------- 推送 ----------
async function push(title, mdText, atAll = false, extra = {}) {
  if (!cfg.webhookUrl || cfg.webhookUrl.includes('在这里粘贴')) { log('[推送跳过]', title, '(未配置 webhook)'); return false; }
  try {
    let url = cfg.webhookUrl, body;
    if (cfg.webhookType === 'wecom') {
      body = { msgtype: 'markdown', markdown: { content: mdText } };
      if (atAll) body.markdown.mentioned_list = ['@all'];
    } else if (cfg.webhookType === 'dingtalk') {
      if (cfg.secret) {
        const ts = Date.now();
        const sign = encodeURIComponent(crypto.createHmac('sha256', cfg.secret).update(`${ts}\n${cfg.secret}`).digest('base64'));
        url += `&timestamp=${ts}&sign=${sign}`;
      }
      if (extra.__actionCard) {
        const { text, btns } = extra.__actionCard;
        body = { msgtype: 'actionCard', actionCard: { title, text, btnOrientation: '1', btns }, at: { isAtAll: atAll } };
      } else {
        body = { msgtype: 'markdown', markdown: { title, text: mdText }, at: { isAtAll: atAll } };
      }
    } else if (cfg.webhookType === 'feishu') {
      const elements = [{ tag: 'markdown', content: extra.__card ? extra.__card.text : mdText }];
      if (extra.__card) elements.push({ tag: 'action', actions: extra.__card.buttons.map((b) => ({ tag: 'button', text: { tag: 'plain_text', content: b.title }, type: 'default', url: b.url })) });
      else if (atAll) elements.push({ tag: 'markdown', content: '<at id=all></at>' });
      body = { msg_type: 'interactive', card: { config: { wide_screen_mode: true }, header: { title: { tag: 'plain_text', content: title }, template: 'blue' }, elements } };
      if (cfg.secret) {
        // 飞书签名校验: key = "timestamp\nsecret", 空消息
        const ts = Math.floor(Date.now() / 1000);
        body.timestamp = String(ts);
        body.sign = crypto.createHmac('sha256', `${ts}\n${cfg.secret}`).update('').digest('base64');
      }
    } else return false;
    // v31.5 (P1-09): 8s 超时 — webhook 挂起不再拖住 grabFinish / monitorCycle
    const res = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(8000) });
    const txt = await res.text();
    const ok = /"errcode":0|"StatusCode":0|"code":0/i.test(txt);
    log(ok ? '[已推送]' : '[推送失败]', title, ok ? '' : txt.slice(0, 160));
    return ok;
  } catch (e) { log('[推送异常]', title, e.message); return false; }
}

async function pushMenu() {
  const base = lanUrl();  const btns = [
    { title: '📋 活动列表', url: base + '/#acts' },
    { title: '⚡ 抢报任务', url: base + '/#dash' },
    { title: '⚙️ 设置', url: base + '/#set' },
    { title: '📜 运行日志', url: base + '/#logs' },
  ];
  const text = `**元小元活动助手 · 控制台菜单**\n> 点击按钮直达对应功能页面\n> (需与电脑同一局域网)\n> ${base}`;
  if (cfg.webhookType === 'dingtalk') return push('📖 控制台菜单', text, false, { __actionCard: { text, btns } });
  if (cfg.webhookType === 'feishu') return push('📖 控制台菜单', text, false, { __card: { text, buttons: btns } });
  const md = `**📖 控制台菜单** (需与电脑同一局域网)\n>[📋 活动列表](${base}/#acts)\n>[⚡ 抢报任务](${base}/#dash)\n>[⚙️ 设置](${base}/#set)\n>[📜 运行日志](${base}/#logs)`;
  return push('📖 控制台菜单', md);
}

// ---------- v33.0: 一码通定时推送 ----------
async function fetchQrDataUrl() {
  const r = await api('/scholarXs/getQrCode', { method: 'POST', body: {}, tk: token() });
  if (!(r.json?.code === 1 && r.json.data)) return null;
  try {
    const req = createRequire(import.meta.url);
    const QR = req(path.join(__dirname, 'node_modules/qrcode'));
    return await QR.toDataURL(r.json.data, { width: 220, margin: 1 });
  } catch { return ''; }
}
async function pushQr(hint) {
  // 二维码图片推送: 企业微信原生支持 image(base64+md5); 飞书先经 App 上传拿 image_key 再走 webhook;
  // 钉钉自定义机器人不支持图片, 退化为文字提醒
  const dataUrl = await fetchQrDataUrl();
  if (!dataUrl) { log('[一码通推送] 获取二维码失败 (' + hint + ')'); return false; }
  const b64 = String(dataUrl).split(',')[1] || '';
  try {
    if (cfg.webhookType === 'wecom') {
      const md5 = crypto.createHash('md5').update(Buffer.from(b64, 'base64')).digest('hex');
      const res = await fetch(cfg.webhookUrl, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ msgtype: 'image', image: { base64: b64, md5 } }), signal: AbortSignal.timeout(8000) });
      const txt = await res.text();
      const ok = /errcode":0/.test(txt);
      log(ok ? '[已推送·一码通]' : '[一码通推送失败]', hint, ok ? '' : txt.slice(0, 120));
      return ok;
    }
    if (cfg.webhookType === 'feishu') {
      let imageKey = '';
      if (cfg.feishuAppId && cfg.feishuAppSecret && larkClient) {
        try {
          const buf = Buffer.from(b64, 'base64');
          const up = await larkClient.im.image.create({ data: { image: new Blob([buf], { type: 'image/png' }) } });
          imageKey = up?.data?.image_key || '';
        } catch (e) { log('飞书图片上传失败, 退化为文字提醒:', e.message); }
      }
      if (imageKey) {
        const res = await fetch(cfg.webhookUrl, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ msg_type: 'image', content: { image_key: imageKey } }), signal: AbortSignal.timeout(8000) });
        const ok = /code":0/.test(await res.text());
        log(ok ? '[已推送·一码通]' : '[一码通推送失败]', hint);
        return ok;
      }
      await push('🎫 一码通已刷新 (' + hint + ')', '二维码图片推送需要配置飞书应用凭证(App ID/Secret), 当前只能提醒:\n> 请打开控制台「工作台」点「生成二维码」现刷现用');
      return true;
    }
    await push('🎫 一码通已刷新 (' + hint + ')', '钉钉机器人不支持发图片, 请打开控制台「工作台」点「生成二维码」现刷现用');
    return true;
  } catch (e) { log('[一码通推送异常]', hint, e.message); return false; }
}

// ---------- 飞书双向消息 (长连接, 群里发指令回显) ----------
let larkClient = null;
let larkStarted = false;
let feishuTokenDenied = false; // 21001: 平台策略拒绝(常见于企业未认证)
function feishuDeniedOnce() {
  if (feishuTokenDenied) return;
  feishuTokenDenied = true;
  log('⚠️ 飞书取 token 被平台策略拒绝(21001): 最常见原因是「企业未认证」(个人体验版组织) — 长连接在线但双向回复暂不可用, webhook 推送不受影响');
}
function loadLark() {
  const req = createRequire(import.meta.url);
  const tries = [
    '@larksuiteoapi/node-sdk',
    'C:/Users/WQ/.workbuddy/node_modules/@larksuiteoapi/node-sdk',
    'C:/Users/WQ/node_modules/@larksuiteoapi/node-sdk',
    'C:/Users/WQ/.workbuddy/binaries/node/workspace/node_modules/@larksuiteoapi/node-sdk',
    path.join(__dirname, 'node_modules/@larksuiteoapi/node-sdk'),
  ];
  for (const p of tries) { try { return req(p); } catch { /* next */ } }
  return null;
}
async function replyText(chatId, text) {
  if (!larkClient) return;
  try {
    await larkClient.im.message.create({
      params: { receive_id_type: 'chat_id' },
      data: { receive_id: chatId, msg_type: 'text', content: JSON.stringify({ text }) },
    });
    feishuTokenDenied = false;
  } catch (e) {
    if (/21001|platform policy/i.test(String(e.message))) feishuDeniedOnce();
    else log('飞书回复失败:', e.message);
  }
}
async function replyCard(chatId, title, md) {
  if (!larkClient) return;
  try {
    await larkClient.im.message.create({
      params: { receive_id_type: 'chat_id' },
      data: {
        receive_id: chatId, msg_type: 'interactive',
        content: JSON.stringify({
          config: { wide_screen_mode: true },
          header: { title: { tag: 'plain_text', content: title }, template: 'blue' },
          elements: [{ tag: 'markdown', content: md }],
        }),
      },
    });
    feishuTokenDenied = false;
  } catch (e) {
    if (/21001|platform policy/i.test(String(e.message))) feishuDeniedOnce();
    else log('飞书回复失败:', e.message);
  }
}
async function handleFeishuCommand(chatId, raw, senderId) {
  const text = (raw || '').replace(/@_user_\d+/g, '').replace(/@\S+\s?/, '').trim();
  if (!text) return;
  const t = text.toLowerCase();
  // 短信二次认证码中转: 引擎等待时, 用户把手机收到的验证码发到群里即可
  // v19.0: 配置了 feishuAllowUsers(逗号分隔 open_id/姓名)时, 只有白名单成员的 4-8 位消息才算验证码 —
  // 否则群里任何成员随手发个数字都会吃掉等待中的验证码
  const smsNorm = t.replace(/[\uFF10-\uFF19]/g, (d) => String.fromCharCode(d.charCodeAt(0) - 65248)).replace(/[^0-9A-Za-z]/g, '');
  const wl = cfg.feishuAllowUsers || [];
  const senderOk = !wl.length || (senderId && wl.some((u) => String(senderId).includes(u))) || wl.some((u) => raw.includes(u));
  // v31.5 (P2-14): 写指令门控 — 「抢/取消抢/取消报名/启动监控/停止监控」改状态, 白名单非空时仅白名单成员可发;
  // 读指令(活动/状态/统计/成绩/历史/帮助)任何人可看。白名单为空 = 保持旧行为, 但首次提示一次
  let feishuWriteHintDone = handleFeishuCommand._writeHint || false;
  if (/^(抢\b|取消抢|取消预约|取消报名|启动监控|开启监控|停止监控|关闭监控)/.test(t) && wl.length && !senderOk) {
    return replyText(chatId, '⛔ 该操作仅限白名单成员 (设置 → 飞书 AllowUsers)');
  }
  if (/^(抢\b|取消抢|取消预约|取消报名|启动监控|开启监控|停止监控|关闭监控)/.test(t) && !wl.length && !feishuWriteHintDone) {
    handleFeishuCommand._writeHint = true;
    log('⚠️ 飞书写指令未配置白名单: 群内任何成员都可「抢/取消报名/停止监控」。配置 feishuAllowUsers 后即开启门控');
  }
  if (/^[0-9A-Za-z]{4,8}$/.test(smsNorm) && smsWaiter && senderOk) { const w = smsWaiter; smsWaiter = null; w(smsNorm); return replyText(chatId, '📩 收到验证码, 正在自动提交...'); }
  const list = activitiesCache.length ? activitiesCache : await refreshActivities().catch(() => []);
  if (/^(帮助|菜单|help|指令)/.test(t)) {
    return replyCard(chatId, '📖 指令菜单', [
      '**「活动」** — 查看报名中/即将开报的活动',
      '**「详情 关键词」** — 查看某活动完整信息',
      '**「已报」** — 查看我的已报名活动',
      '**「抢 关键词」** — 立即抢指定活动 (如: 抢 键指如飞)',
      '**「取消抢 关键词」** — 取消预约的任务',
      '**「取消报名 关键词」** — 退出已报名的活动',
      '**「状态」** — 监控/预约/登录状态',
      '**「统计」** — 已报名数/学分/参与次数',
      '**「成绩」** — 二课学分构成',
      '**「历史」** — 最近抢报/登录动态',
      '**「简报」** — 立即获取今日简报',
      '**「启动监控」/「停止监控」** — 远程开关',
    ].join('\n'));
  }
  if (/^(活动|看看|最新|有什么)/.test(t)) {
    const now = Date.now() + clockOffset;
    const T = (s) => { const m = String(s).match(/(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2}):(\d{2})/); return m ? new Date(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]).getTime() : 0; };
    const show = list.filter((a) => {
      if (a.bmzt === 1 || fullSet.has(a.id)) return false;
      const end = T(a.bmjssj);
      return !end || now < end;
    }).slice(0, 8);
    if (!show.length) return replyText(chatId, '当前没有可报名的活动。');
    const md = show.map((a) => `**${a.hdmc}**\n📝报名 ${a.bmkssj}${T(a.bmkssj) > now ? ' (还剩 ' + Math.round((T(a.bmkssj) - now) / 60000) + ' 分钟)' : ' · 报名中'}\n📍${a.hddd || '待定'}`).join('\n---\n');
    return replyCard(chatId, `📋 可报名活动 (${show.length})`, md);
  }
  if (/^(已报|我的报名|我的活动)/.test(t)) {
    const mine = list.filter((a) => a.bmzt === 1);
    if (!mine.length) return replyText(chatId, '还没有已报名的活动。');
    const md = mine.map((a) => `**${a.hdmc}**\n🕒${a.hdkssj} @${a.hddd || '待定'}`).join('\n---\n');
    return replyCard(chatId, `✅ 我的已报名 (${mine.length})`, md);
  }
  const mGrab = text.match(/^(?:抢|grab)\s+(.+)/);
  if (mGrab) {
    const kwRaw = mGrab[1].trim();
    const force = /确认|强制/.test(kwRaw); // v32.0: 冲突强制抢需带「确认」
    const kw = kwRaw.replace(/确认|强制/g, '').trim();
    const act = resolveActNo(kw) || (kw.startsWith('#') ? null : list.find((a) => a.hdmc.includes(kw)));
    if (!act) return replyText(chatId, `没找到包含「${kw}」的活动, 先发「活动」看看列表, 或用编号「抢 #N」`);
    if (cfg.conflictWarn !== false && !force) {
      const cf = findConflict(act);
      if (cf) return replyText(chatId, `⏰ 「${act.hdmc}」与已报名「${cf.hdmc}」时间冲突。\n确认仍要抢请发: 抢 ${kw} 确认`);
    }
    runGrab(act, cfg.grabDurationSec || 120);
    return replyText(chatId, `⚡ 已在后台开始抢「${act.hdmc}」${force ? '(强制)' : ''}, 结果会推送到群里`);
  }
  const mCancel = text.match(/^(?:取消抢|取消预约)\s+(.+)/);
  if (mCancel) {
    const kw = mCancel[1].trim();
    const hit = [...scheduledGrabs.entries()].find(([, e]) => e.act.hdmc.includes(kw));
    if (!hit) return replyText(chatId, `预约列表里没有匹配「${kw}」的任务`);
    hit[1].cancelled = true;
    scheduledGrabs.delete(hit[0]);
    delete monitor.state.notified[hit[0] + ':grab'];
    saveMState();
    return replyText(chatId, `🚫 已取消预约「${hit[1].act.hdmc}」`);
  }
  if (/^状态/.test(t)) {
    return replyCard(chatId, '🩺 当前状态', [
      `> 登录: ${((await whoami()) || {}).xh || '❌ 无效'}`,
      `> 监控: ${monitor.running ? '🟢 运行中' : '⛔ 已停止'}`,
      `> 预约任务: ${scheduledGrabs.size} 个`,
      `> 抢报模式: ${cfg.autoGrabAll !== false ? '全部活动' : '关键词'}`,
      `> 控制台: ${lanUrl()}`,
    ].join('\n'));
  }
  if (/^统计/.test(t)) {
    const enrolled = list.filter((a) => a.bmzt === 1);
    let xf = 0;
    for (const a of enrolled) { const d = detailCache.get(a.id); if (d?.xf) xf += +d.xf || 0; }
    const s = await getStats();
    return replyCard(chatId, '📊 我的统计', `> 已报名: **${enrolled.length} 场**\n> 已报名学分: **${xf} 分**\n> 累计参与: **${s?.cycs ?? '?'} 次**`);
  }
  if (/^简报/.test(t)) {
    const todayStart = new Date(); todayStart.setHours(0, 0, 0, 0);
    const bmToday = list.filter((a) => { const x = parseCn(a.bmkssj); return x && x >= todayStart.getTime() && x < todayStart.getTime() + 86400000; });
    const md = bmToday.length ? bmToday.map((a) => `**${a.hdmc}**\n📝${a.bmkssj.slice(11)} 开报`).join('\n---\n') : '今天没有活动开报。';
    return replyCard(chatId, `🌅 今日开报 (${bmToday.length})`, md);
  }
  const mDetail = text.match(/^(?:详情|查看)\s+(.+)/);
  if (mDetail) {
    const kw = mDetail[1].trim();
    const act = list.find((a) => a.hdmc.includes(kw));
    if (!act) return replyText(chatId, `没找到包含「${kw}」的活动`);
    const det = await getDetail(act.id);
    const md = [
      `**${act.hdmc}**`,
      `> 类型: ${act.hdlx} | 地点: ${act.hddd || '待定'}`,
      `> 主办: ${det?.zb || '-'}`,
      `> 报名: ${act.bmkssj} ~ ${act.bmjssj}`,
      `> 活动: ${act.hdkssj}`,
      `> 上限: ${det?.cap ?? '?'} 人 | 学分: ${det?.xf ?? '?'} 分`,
      det?.qdkssj ? `> 签到: ${det.qdkssj} ~ ${det.qdjssj || '?'}` : '',
      det?.hdms ? `\n${det.hdms}` : '',
    ].filter(Boolean).join('\n');
    return replyCard(chatId, '📋 活动详情', md);
  }
  const mCancelEnroll = text.match(/^取消报名\s+(.+)/);
  if (mCancelEnroll) {
    const kw = mCancelEnroll[1].trim();
    const act = list.find((a) => a.hdmc.includes(kw) && a.bmzt === 1);
    if (!act) return replyText(chatId, `没有已报名且匹配「${kw}」的活动`);
    if (!/^(确认|确定|yes|y)/i.test(kw) && !/确认取消/.test(text)) {
      return replyText(chatId, `即将取消报名「${act.hdmc}」。\n⚠️ 确认请发: 取消报名 ${kw} 确认`);
    }
    const r = await cancelSignUp(act.id);
    if (r.ok) { const a = list.find((x) => x.id === act.id); if (a) a.bmzt = 0; addHistory('cancel', `🚫 已取消报名「${act.hdmc}」(飞书指令)`); return replyText(chatId, `✅ 已取消报名「${act.hdmc}」`); }
    return replyText(chatId, '❌ 取消失败: ' + r.msg);
  }
  if (/^(成绩|学分)$/.test(t)) {
    try {
      const xh = (await whoami())?.xh || '';
      let xn = '2026-2027', xq = '第一学期';
      try { const r = await api('/upms/term/api/now', {}); if (r.json?.code === 1) { xn = r.json.data.xn || xn; xq = r.json.data.xq || xq; } } catch { /* ignore */ }
      const r = await api('/rjySjcj/detail', { method: 'POST', body: { xq, xn, xh } });
      const d = r.json?.data || {};
      const names = { sxcz: '实践操作', sjxx: '思想修行', jycy: '就业创业', sswh: '社团文化', ydjk: '运动健康', jshj: '技术活动', zttg: '主题活动', xqzj: '学期总结' };
      const md = `> 总分: **${d.zf ?? '?'} 分**\n` + Object.keys(names).map((k) => `> ${names[k]}: ${d[k] ?? 0} (${d[k + 'Jg'] || '-'})`).join('\n');
      return replyCard(chatId, '🎓 二课学分构成', md);
    } catch (e) { return replyText(chatId, '查询失败: ' + e.message); }
  }
  if (/^(历史|记录)/.test(t)) {
    const lines = history.slice(-10).reverse().map((h) => `> [${h.date} ${h.ts}] ${h.text}`);
    return replyCard(chatId, '📜 最近动态', lines.join('\n') || '> 暂无记录');
  }
  if (/^(启动监控|开启监控)/.test(t)) { if (!monitor.running) startMonitor(); return replyText(chatId, monitor.running ? '🟢 监控已启动' : '启动失败, 查看日志'); }
  if (/^(停止监控|关闭监控)/.test(t)) { stopMonitor(); return replyText(chatId, '⛔ 监控已停止'); }
  // 未识别: 轻提示(仅私聊/被@时才回, 群里普通聊天不回)
}
async function startFeishuBot(force = false) {
  if (larkStarted && !force) return;
  if (force) { larkStarted = false; larkClient = null; } // v33.6f: 凭证更换后强制重建长连接(否则 larkStarted 残留, 检测通过也不换新应用)
  if (!cfg.feishuAppId || !cfg.feishuAppSecret) return;
  const lark = loadLark();
  if (!lark) { log('飞书 SDK 未安装, 双向消息不可用'); return; }
  let attempts = 0;
  const tryOnce = async () => {
    attempts++;
    try {
      larkClient = new lark.Client({ appId: cfg.feishuAppId, appSecret: cfg.feishuAppSecret });
      const wsClient = new lark.WSClient({ appId: cfg.feishuAppId, appSecret: cfg.feishuAppSecret, loggerLevel: 'warn' });
      const dispatcher = new lark.EventDispatcher({});
      dispatcher.register({
        'im.message.receive_v1': async (data) => {
          try {
            const msg = data?.message || {};
            if (msg.message_type !== 'text') return;
            const content = JSON.parse(msg.content || '{}');
            const chatId = msg.chat_id;
            const mentions = (msg.mentions || []).map((m) => m.key).join('|');
            let text = content.text || '';
            if (msg.chat_type === 'group' && mentions && !text.includes('@')) return; // 群里只响应被@
            await handleFeishuCommand(chatId, text, msg.sender_id);
          } catch (e) { log('飞书消息处理出错:', e.message); }
        },
      });
      await wsClient.start({ eventDispatcher: dispatcher });
      larkStarted = true;
      log('🤖 飞书双向消息已上线: 群里 @机器人 或私聊发「帮助」试试');
      return true;
    } catch (e) {
      const m = String(e.message || e);
      if (/21001|platform policy/i.test(m)) log(`飞书连接被拒(第${attempts}次): 应用未发布或未启用机器人/权限未开通 — 请到开放平台完成「版本管理与发布」, 将每60秒自动重试`);
      else log(`飞书长连接失败(第${attempts}次):`, m);
      larkClient = null;
      return false;
    }
  };
  if (await tryOnce()) return;
  // 自动重试 (应用发布后自动接上)
  const retry = setInterval(async () => {
    if (larkStarted || !(cfg.feishuAppId && cfg.feishuAppSecret)) { clearInterval(retry); return; }
    if (await tryOnce()) clearInterval(retry);
  }, 60_000);
}

// ---------- 报名详情/状态 ----------
const detailCache = new Map();
// v31.5 (P2-18): fullSet 落盘 — 重启不再丢失「已满」记忆, 不对满员活动空转试探
const FULLSET_FILE = path.join(__dirname, 'yxy-fullset.json');
const fullSet = new Set(readJson(FULLSET_FILE, []));
const saveFullSet = () => { try { fs.writeFileSync(FULLSET_FILE, JSON.stringify([...fullSet])); } catch { /* ignore */ } };
// v32.0: 名额回流补抢 — backflowRot=探测账号轮转指针(主账号优先, 子账号轮替)
let backflowRot = 0;
const grabLeaks = new Set(); // v23: 捡漏去重 — 同一活动只挂一个捡漏轮
// v33.8: 回流探测有效间隔(秒) — backflowProbeSec>0 优先(最小 5s), 否则沿用分钟档×60
function backflowIvSec() {
  const s = Number(cfg.backflowProbeSec) || 0;
  return s ? Math.max(5, s) : Math.max(1, Number(cfg.backflowProbeMin) || 3) * 60;
}
function scheduleLeak(id, name, endsAt) {
  // v32.0 升级(v23 原版: 5min×6 次跑完整风暴, 吵且 30 分钟就停):
  //   低频静默探测 signUp — 探测即补抢(命中=占位, 不用再跑风暴); 账号轮转避开单账号时间冲突;
  //   报名截止/活动开始自动停止; 全程只在命中时推送, 不刷「开始抢」
  // v33.8 (回流加密): 默认 15s 一次 — 别人手慢退了名额, 我们秒级插队占位
  if (grabLeaks.has(id)) return;
  grabLeaks.add(id);
  const iv = backflowIvSec() * 1000;
  let tries = 0;
  const t = setInterval(async () => {
    tries++;
    const nowBf = Date.now() + clockOffset;
    if (!monitor.running) { clearInterval(t); grabLeaks.delete(id); return; }
    if (endsAt && nowBf > endsAt) {
      clearInterval(t); grabLeaks.delete(id); fullSet.delete(id); saveFullSet();
      grabStatus[id] = { state: 'fail-full', msg: '⛔ 报名截止, 停止回流监控', ts: Date.now() };
      log(`🔍 回流监控结束(报名截止): ${name}`);
      return;
    }
    const subs = (Date.now() - acctCache.ts < 300_000 && acctCache.accts) ? acctCache.accts.filter((s) => s.valid) : [];
    const pool = [{ tk: token(), label: '我' }, ...subs.map((s) => ({ tk: s.token, label: s.note || s.zjh }))];
    const probe = pool[backflowRot++ % pool.length];
    grabStatus[id] = { state: 'watch', msg: `⏳ 名额回流监控中(第${tries}次探测 · ${probe.label})`, ts: Date.now() };
    const r = await grabOnce(id, probe.tk).catch(() => null);
    if (r && (r.ok || alreadyReg(r.raw))) {
      clearInterval(t); grabLeaks.delete(id); fullSet.delete(id); saveFullSet();
      grabStatus[id] = { state: 'success', msg: `🎉 名额回流·补抢成功 (${probe.label})`, ts: Date.now() };
      addHistory('grab', `🎉 名额回流补抢成功「${name}」(${probe.label}, 第${tries}次探测命中)`);
      await push('🎉 名额回流·补抢成功', `**${name}**\n> 有人退出名额回流, 已由 **${probe.label}** 自动补抢占用 (第 ${tries} 次探测命中)\n> 记得按时参加与签到`, true).catch(() => {});
    } else if (r && fatal(r.raw) && !isFull(r.raw)) {
      // 非满员类终态: 活动不存在/已结束 → 停止; 时间冲突 → 轮换到其他账号继续(只有一个账号时放弃)
      if (!/时间冲突/.test(r.msg || '') || pool.length <= 1) {
        clearInterval(t); grabLeaks.delete(id); fullSet.delete(id); saveFullSet();
        grabStatus[id] = { state: 'fail', msg: friendlyMsg(r.msg), ts: Date.now() };
        log(`🔍 回流监控结束(${r.msg}): ${name}`);
      }
    }
  }, iv);
}
const grabStatus = {}; // id -> {state, msg, ts}
async function getDetail(id) {
  const c = detailCache.get(id);
  if (c && Date.now() - c.ts < 10 * 60_000) return c;
  try {
    const r = await api('/rjyHd/getInfo/' + id);
    if (r.json?.code === 1) {
      const d = r.json.data;
      const info = {
        cap: d.bmrssx, xf: d.cyrysjfs, zb: stripTags(d.zbbmmc), mxfw: d.mxfw, ts: Date.now(),
        hdjssj: d.hdjssj || null, // v20.0: 活动结束时间(学校给就带, 冲突检测用)
        qdkssj: d.qdkssj, qdjssj: d.qdjssj, // 签到时间窗
        lng: parseFloat(d.dkdjd) || null, lat: parseFloat(d.dkdwd) || null, // v33.0: 活动地点经纬度(足迹地图用)
        hdms: stripTags(d.hdms).slice(0, 300), zzr: stripTags(d.hdzzr),
      };
      detailCache.set(id, info);
      return info;
    }
  } catch { /* ignore */ }
  return null;
}

// ---------- 统计 / 取消报名 / 签到 ----------
async function getStats() {
  try {
    const r = await api('/rjyHdCyr/countCyqk', { method: 'POST', body: {} });
    if (r.json?.code === 1) return r.json.data; // {cycs: 参与次数, zzcs: 自主次数}
  } catch { /* ignore */ }
  return null;
}
async function cancelSignUp(id) {
  const r = await api('/rjyHdCyr/cancel/' + makeSign(id, Date.now()));
  return { ok: r.json?.code === 1, msg: r.json?.message || 'HTTP ' + r.status };
}

let clockOffset = 0;
let clockCalibratedAt = 0; // v20.0: 最近一次校准成功的时间(0=从未校准), UI 顶栏显示校准徽标
async function calibrateClock() {
  // v31.6: ① offset 改 NTP 标准式(−rtt/2) — 原来写成 +rtt/2, serverNow 虚大一个 rtt, 开枪系统性偏早(拥塞时放大到 100-300ms)
  //        ② fetch 加 3s 超时 + 单样本容错 — 本函数被 runGrabAt 预热 await(开抢前 ~10s 关键路径), 原来裸 fetch 无超时最坏卡 300s 错过开抢
  // v31.6 (E2): 秒跳变沿检测 — 连续快采 Date 头, 相邻两次响应秒数 +1 时, 服务器秒 (sec)*1000 的起点必然发生在
  //        本地 (prev.t .. t) 区间内 → offset ≈ sec*1000 − (prev.t+t)/2, 精度 ±(间隔/2+rtt/2) ≈ ±60ms,
  //        突破秒中点采样的 ±500ms 量化天花板(抢跑 300ms 需要这个精度托底); 无跳变沿时退回旧式秒中点采样中位数
  const samples = [];
  const edges = [];
  let prev = null;
  for (let i = 0; i < 14 && edges.length < 3; i++) {
    try {
      const t0 = Date.now();
      const r = await fetch(BASE + '/rjyHd/listActivity', {
        method: 'POST', headers: { 'content-type': 'application/json', token: token() },
        body: JSON.stringify({ pageNum: 1, pageSize: 1 }),
        signal: AbortSignal.timeout(2500),
      });
      const rtt = Date.now() - t0;
      const d = r.headers.get('date');
      if (d) {
        const sec = Math.floor(new Date(d).getTime() / 1000);
        samples.push({ offset: sec * 1000 + 500 - rtt / 2 - t0, rtt });
        if (prev && sec === prev.sec + 1) edges.push(sec * 1000 - (prev.t + t0) / 2);
        prev = { sec, t: t0 };
      }
      // v33.9: 样本间加 120ms 间隔 — 原来零间隔 12 连发只覆盖 ~1s, 服务器秒沿最多撞上 1 个(实测长期跳变沿×1 无中位数保护);
      // 拉长到 ~2.5s 采样窗稳定抓 2-3 个沿, 单沿扭曲风险大降 (慢窗口挂死由调用方的硬截止兜底)
      if (i < 13 && edges.length < 3) await sleep(120);
    } catch { /* 学校挂起/超时: 丢样本不卡关键路径, clockOffset 沿用上次值 */ }
  }
  let best = null, how = '';
  if (edges.length) {
    edges.sort((a, b) => a - b);
    best = edges[Math.floor(edges.length / 2)];
    how = `跳变沿×${edges.length}`;
  } else if (samples.length) {
    samples.sort((a, b) => a.offset - b.offset);
    best = samples[Math.floor(samples.length / 2)].offset;
    how = `秒中点×${samples.length}`;
  }
  if (best !== null) {
    // v33.9 (P1-6): 校准防污染 — 慢窗口里单个跳变沿可能被延迟样本扭曲(11-17 实测: 慢窗口期间独立测得 -813ms
    // 与常规窗口一致的假象可能反转; 服务器突发挂死 4s+ 时秒中点样本 rtt 补偿失效)。与现值差 >150ms 且非首次校准
    // → 疑似污染, 拒绝采信沿用上次值, 下次巡检/下次预热再校
    const prevOff = clockCalibratedAt ? clockOffset : null;
    if (prevOff !== null && Math.abs(best - prevOff) > 150) {
      log(`⚠️ 时钟校准疑似污染: 新值 ${Math.round(best)}ms 与现值 ${prevOff}ms 相差 >150ms, 拒绝采信沿用现值 (${how})`);
      return;
    }
    clockOffset = Math.round(best);
    clockCalibratedAt = Date.now();
    log(`服务器时钟校准: 偏差 ${clockOffset}ms (${how})`);
  }
}

// ---------- 统一认证(IDAAS) 自动登录: 账号密码 + 图形验证码OCR ----------
const IDAAS_LOGIN_URL = 'https://idaas.webvpn.tjise.edu.cn/frontend/login#/login';
const CDP_PORT = 9222;
function idaasFillExpr(user, pwd) {
  return `(async()=>{
    try{
      const txt=document.body.innerText||'';
      if(/我的应用|我的账户/.test(txt)&&!/账号登录/.test(txt)) return JSON.stringify({ok:true,loggedIn:true});
      const els=[...document.querySelectorAll('*')].filter(e=>e.children.length===0&&['账号登录','手机号登录'].includes((e.innerText||'').trim()));
      const acc=els.find(e=>e.innerText.includes('账号登录')); if(acc) acc.click();
      await new Promise(r=>setTimeout(r,600));
      const set=(el,v)=>{const s=Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype,'value').set;s.call(el,v);el.dispatchEvent(new Event('input',{bubbles:true}));el.dispatchEvent(new Event('change',{bubbles:true}))};
      const ins=[...document.querySelectorAll('input')].filter(i=>i.offsetParent!==null);
      if(ins.length<3) return JSON.stringify({ok:false,error:'登录表单未就绪'});
      set(ins[0], ${JSON.stringify(user)});
      set(ins[1], ${JSON.stringify(pwd)});
      // 验证码图片是异步加载的: 轮询等待(尺寸范围放宽到 50-160 x 15-60, 优先最接近 80x26 的)
      let capSrc='';
      for(let w=0;w<8&&!capSrc;w++){
        const cands=[...document.querySelectorAll('img')].filter(e=>e.offsetParent!==null&&e.src.startsWith('data:image')&&e.width>=50&&e.width<=160&&e.height>=15&&e.height<=45&&e.width>=e.height*1.8);
        if(cands.length){cands.sort((a,b)=>Math.abs(a.width-80)-Math.abs(b.width-80));capSrc=cands[0].src;}
        else await new Promise(r=>setTimeout(r,500));
      }
      return JSON.stringify({ok:true,capSrc});
    }catch(e){return JSON.stringify({ok:false,error:String(e.message||e)})}
  })()`;
}
function idaasSubmitExpr(cap) {
  return `(async()=>{
    const set=(el,v)=>{const s=Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype,'value').set;s.call(el,v);el.dispatchEvent(new Event('input',{bubbles:true}));el.dispatchEvent(new Event('change',{bubbles:true}))};
    const ins=[...document.querySelectorAll('input')].filter(i=>i.offsetParent!==null);
    if(ins.length>=3) set(ins[2], ${JSON.stringify(cap)});
    const btns=[...document.querySelectorAll('button')].filter(b=>b.offsetParent!==null&&b.innerText.trim()==='登录');
    if(btns.length) btns[btns.length-1].click();
    return 'submitted';
  })()`;
}
async function cdpEvalOnTarget(t, expr) {
  const ws = new WebSocket(t.webSocketDebuggerUrl);
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = () => rej(new Error('CDP 连接失败')); });
  try {
    return await new Promise((res, rej) => {
      const timer = setTimeout(() => rej(new Error('CDP 超时')), 25000);
      ws.onmessage = (ev) => {
        const m = JSON.parse(ev.data);
        if (m.id !== 1) return;
        clearTimeout(timer);
        const ex = m.result?.exceptionDetails;
        if (ex) rej(new Error(ex.exception?.description || ex.text || '页面脚本出错'));
        else res(m.result?.result?.value);
      };
      ws.send(JSON.stringify({ id: 1, method: 'Runtime.evaluate', params: { expression: expr, awaitPromise: true, returnByValue: true } }));
    });
  } finally { try { ws.close(); } catch { /* ignore */ } }
}
async function reopenUrp() {
  // v33.3 修复: 原来导航到 index 后只等 7s 假设 SSO 自动续登 — webvpn 应用层会话过期时会被拦到
  // surp-443/login(应用层登录页), 课表永远「教务会话已失效」。现在: 轮询确认; 落在登录页则自动从
  // idaas enduser 门户抓「综合教务(学生端)」SSO 卡片链接补跳, 走完整 SSO 直到 URL 离开 /login
  const urpPage = () => (cdpTargets(CDP_PORT) || []).then((ts) => (ts || []).find((x) => x.type === 'page' && String(x.url).includes(URP_TAB)));
  try {
    const t = await urpPage();
    if (t) { try { await cdpEvalOnTarget(t, `location.href='https://${URP_TAB}/index'`); } catch { /* 导航中断页面上下文, 预期 */ } }
    else await fetch(`http://127.0.0.1:${CDP_PORT}/json/new?` + encodeURIComponent(`https://${URP_TAB}/index`), { method: 'PUT' });
    for (let i = 0; i < 6; i++) {
      await sleep(2000);
      const cur = await urpPage();
      if (cur && !/\/login|sso\/login|cas\/login/i.test(cur.url)) { log('🔗 URP 会话已续上 (SSO 自动跳转完成)'); return; }
    }
    log('🔗 URP 直连落到登录页, 改走 idaas 门户 SSO…');
    const iT = (await cdpTargets(CDP_PORT) || []).find((x) => x.type === 'page' && String(x.url).includes('idaas.webvpn'));
    if (!iT) { log('⚠️ idaas 门户页签不在, SSO 续登跳过'); return; }
    const ssoRaw = await cdpEvalOnTarget(iT, `JSON.stringify((()=>{const a=[...document.querySelectorAll('a')].find(x=>x.offsetParent!==null&&/综合教务|教务系统/.test(x.innerText||''));return a?a.href:''})())`);
    const href = JSON.parse(ssoRaw || '""');
    if (!href) { log('⚠️ idaas 门户未找到「综合教务」入口, SSO 续登跳过'); return; }
    const uT = await urpPage();
    if (uT) { try { await cdpEvalOnTarget(uT, `location.href=${JSON.stringify(href)}`); } catch { /* 导航中断, 预期 */ } }
    else await fetch(`http://127.0.0.1:${CDP_PORT}/json/new?` + encodeURIComponent(href), { method: 'PUT' });
    for (let i = 0; i < 15; i++) {
      await sleep(2000);
      const cur = await urpPage();
      if (cur && !/\/login/i.test(cur.url) && /surp-443/.test(cur.url)) { log('🔗 URP 会话已续上 (门户 SSO 完成)'); return; }
    }
    log('⚠️ URP 门户 SSO 30s 未完成, 下次课表请求会再试');
  } catch { /* ignore */ }
}
// 手动登录模式: 弹出可见浏览器由用户操作, 自动登录暂停
let headedMode = 0; // epoch ms 截止时间
// 短信二次认证码等待器(飞书回复中转)
let smsWaiter = null;
let idaasBusy = false; // 登录流程互斥: 防止多实例并发导致重复发短信/抢验证码
let idaasSmsCooldownUntil = 0;
// OCR 常驻服务自愈: 端口 8898 没有监听时自动拉起 ocr-server.py (60s 限流)
let _ocrSidecarLastTry = 0;
function ensureOcrSidecar(reason) {
  const now = Date.now();
  if (now - _ocrSidecarLastTry < 60_000) return false;
  _ocrSidecarLastTry = now;
  try {
    const py = fs.existsSync(PY) ? PY : 'python';
    const child = spawn(py, [path.join(__dirname, 'ocr-server.py')], { detached: true, stdio: 'ignore', windowsHide: true });
    child.unref();
    log('🚀 已自动拉起 OCR 常驻服务(' + (reason || '定期检查') + '), 端口 8898');
    return true;
  } catch (e) { log('⚠️ OCR 常驻服务拉起失败: ' + e.message); return false; }
} // 短信通道冷却: 多次未收到短信后暂停自动重试, 避免长时间占用登录锁+轰炸手机
// ---------- 全局登录互斥锁 (P0-1: 单一浏览器后, 主账号/子账号/统一认证登录必须串行) ----------
let flowBusy = false;
const flowQueue = [];
async function acquireLoginFlow() {
  if (flowBusy) await new Promise((r) => flowQueue.push(r));
  else flowBusy = true;
}
function releaseLoginFlow() {
  const next = flowQueue.shift();
  if (next) next(); // 所有权直接移交给下一个等待者
  else flowBusy = false;
}
async function withLoginFlow(fn) {
  await acquireLoginFlow();
  try { return await fn(); } finally { releaseLoginFlow(); }
}
// v17.0 (P1-10): 抢报活动计数 — runGrab 进出时增减; 登录流程/巡检据此避让, 不再与抢报互相踩踏
let grabActive = 0;
async function idaasLoginFlow() {
  if (idaasBusy) throw new Error('上一次统一认证登录仍在进行(等待短信验证码), 勿重复触发');
  if (Date.now() < headedMode) throw new Error('用户手动登录模式中(可见浏览器已弹出), 暂停自动登录');
  if (Date.now() < idaasSmsCooldownUntil) {
    throw new Error('统一认证短信通道冷却中(近期多次未收到验证码), 还剩 ' + Math.ceil((idaasSmsCooldownUntil - Date.now()) / 60000) + ' 分钟; 课表/统一认证请用「🖥 可见浏览器手动登录」');
  }
  // v18.0 (A5/死锁修复): 「未配置」检查移到置位之前; 初始化段(开浏览器/开页签)包 try-catch
  // 复位后 rethrow。原来四条抛错路径都不复位 → idaasBusy 永久 true, 统一认证登录锁死到重启。
  // 注意不能无脑 try/finally 包全函数: 短信验证码 5 分钟等待窗口本来就应保持 busy=true(互斥语义)
  if (!cfg.idaasUser || !cfg.idaasPwd) throw new Error('未配置统一认证账号/密码');
  idaasBusy = true;
  let t = null; // v33.2 修复: t 必须声明在 try 块外 — v18 重构时 let t 落进 try 块级作用域, 登录循环里访问直接 ReferenceError: t is not defined (自动重登从未成功过)
  try {
    await ensureCdpBrowser(CDP_PORT, true);
    let tabs = await cdpTargets(CDP_PORT);
    t = (tabs || []).find((x) => x.type === 'page' && String(x.url).includes('idaas.webvpn.tjise.edu.cn'));
    if (!t) {
      await fetch(`http://127.0.0.1:${CDP_PORT}/json/new?` + encodeURIComponent(IDAAS_LOGIN_URL), { method: 'PUT' });
      await sleep(5000);
      tabs = await cdpTargets(CDP_PORT);
      t = (tabs || []).find((x) => x.type === 'page' && String(x.url).includes('idaas.webvpn.tjise.edu.cn'));
    }
    if (!t) throw new Error('无法打开统一认证页面');
  } catch (e) { idaasBusy = false; smsWaiter = null; throw e; }
  for (let attempt = 1; attempt <= 3; attempt++) {
    let st = {};
    try {
      st = JSON.parse(await cdpEvalOnTarget(t, `JSON.stringify({url:location.href,txt:document.body.innerText.slice(0,300)})`));
    } catch { /* ignore */ }
    if (/enduser/.test(st.url || '') && !/账号登录/.test(st.txt || '')) {
      // 页面可能在 enduser 和 second/auth 之间弹跳: 等 3 秒二次确认, 稳定才是真登录
      await sleep(3000);
      try { st = JSON.parse(await cdpEvalOnTarget(t, `JSON.stringify({url:location.href,txt:document.body.innerText.slice(0,300)})`)); } catch { /* ignore */ }
      if (/enduser/.test(st.url || '') && !/second\/auth/.test(st.url || '') && !/短信/.test(st.txt || '')) {
        idaasBusy = false; smsWaiter = null;
        return { ok: true, already: true };
      }
    }
    // 学校风控触发了短信二次认证: 通知用户, 把手机收到的验证码发到群里即可自动完成
    if (/短信认证码/.test(st.txt || '')) {
      log('🔐 学校要求短信二次认证, 已推送飞书等待验证码...');
      try { await cdpEvalOnTarget(t, `(()=>{const r=[...document.querySelectorAll('a,button,span,div')].find(e=>e.offsetParent!==null&&/重新发送/.test(e.innerText||''));if(r){r.click();return 'resent'}return 'no-link'})`); log('📨 已点击「重新发送」, 短信即将到达'); } catch { /* ignore */ }
      await push('🔐 需要短信验证码', '**统一认证触发了短信二次认证**\n> 查看你的手机短信, 把收到的验证码**直接发到群里**\n> 系统会自动填入并完成登录 (5 分钟内有效)', true);
      const code = await new Promise((res) => { smsWaiter = res; setTimeout(() => { if (smsWaiter === res) smsWaiter = null; res(''); }, 300000); });
      if (!code) {
        // 短信未到达: 触发冷却(30 分钟), 防止 URP 保活循环反复触发 15 分钟短信等待长期霸占登录锁
        idaasSmsCooldownUntil = Date.now() + 30 * 60_000;
        log('⏳ 短信验证码 5 分钟未收到, 本次登录放弃; 短信通道冷却 30 分钟(期间课表保活自动暂停)');
        try { push('🔐 统一认证', '短信验证码多次未收到, 已暂停自动重试 30 分钟。\n> 如需课表: 设置页点「🖥 可见浏览器手动登录」或检查学校短信网关'); } catch { /* ignore */ }
        continue;
      }
      try {
        // v33.2 修复: 短信页是 6 个单字符输入框(无提交按钮, 需键盘事件触发提交) —
        // 旧脚本把整段码塞进第 1 格且不派键盘事件 → 永远「未通过」。现在逐位填 + 最后一格派 Enter 触发提交
        await cdpEvalOnTarget(t, `(async()=>{const set=(el,v)=>{const s=Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype,'value').set;s.call(el,v);el.dispatchEvent(new Event('input',{bubbles:true}));el.dispatchEvent(new Event('change',{bubbles:true}))};const fire=(el,type,key)=>el.dispatchEvent(new KeyboardEvent(type,{key,bubbles:true,cancelable:true}));const ins=[...document.querySelectorAll('input')].filter(i=>i.offsetParent!==null);const code=${JSON.stringify(code)};if(ins.length>=6){code.split('').forEach((ch,i)=>{if(ins[i])set(ins[i],ch)});const last=ins[5];fire(last,'keydown','Enter');fire(last,'keypress','Enter');fire(last,'keyup','Enter')}else if(ins.length){set(ins[0],code);fire(ins[0],'keydown','Enter');fire(ins[0],'keyup','Enter')}await new Promise(r=>setTimeout(r,800));const btns=[...document.querySelectorAll('button,a,span,div')].filter(b=>b.offsetParent!==null&&/登录|提交|确定/.test(b.innerText||'')&&!/重新发送/.test(b.innerText||''));if(btns.length)btns[btns.length-1].click();return 'filled-'+ins.length})()`);
      } catch { /* ignore */ }
      await sleep(5000);
      let after2 = {};
      try { after2 = JSON.parse(await cdpEvalOnTarget(t, `JSON.stringify({url:location.href,txt:document.body.innerText.slice(0,200)})`)); } catch { /* ignore */ }
      if (/enduser/.test(after2.url || '') || /我的应用/.test(after2.txt || '') && !/短信/.test(after2.txt || '')) {
        log('✅ 短信二次认证成功, 统一认证登录完成');
        addHistory('login', '🔑 统一认证登录成功(含短信二次认证)');
        await reopenUrp();
        return { ok: true };
      }
      await push('❌ 短信验证码未通过', '提交后未成功(可能过期或输错), 稍后会再次尝试并重新通知你');
      continue;
    }
    if (!/login/.test(st.url || '')) {
      try { await cdpEvalOnTarget(t, `location.href='${IDAAS_LOGIN_URL}'`); } catch { /* ignore */ }
      await sleep(4500);
    }
    let fill = {};
    try { fill = JSON.parse(await cdpEvalOnTarget(t, idaasFillExpr(cfg.idaasUser, cfg.idaasPwd))); }
    catch (e) { fill = { ok: false, error: e.message }; }
    if (fill.loggedIn) {
      idaasBusy = false; smsWaiter = null;
      return { ok: true, already: true };
    }
    if (!fill.ok) { log('统一认证表单未就绪:', fill.error || ''); await sleep(2000); continue; }
    let cap = '';
    log('🔍 调试: fill=' + JSON.stringify({ok: fill.ok, loggedIn: !!fill.loggedIn, capLen: (fill.capSrc || '').length, err: fill.error || ''}));
    if (fill.capSrc) { try { cap = (await ocr(Buffer.from(String(fill.capSrc).split(',')[1] || '', 'base64'))).toUpperCase(); } catch (e) { log('🔍 调试: OCR 异常: ' + e.message); } }
    log(`统一认证自动登录 第${attempt}次 (验证码: ${cap || '无'})`);
    try { await cdpEvalOnTarget(t, idaasSubmitExpr(cap)); } catch { /* ignore */ }
    await sleep(4500);
    let after = {};
    try { after = JSON.parse(await cdpEvalOnTarget(t, `JSON.stringify({url:location.href,txt:document.body.innerText.slice(0,300)})`)); } catch { /* ignore */ }
    if (/enduser/.test(after.url || '') || (/我的应用/.test(after.txt || '') && !/请输入密码/.test(after.txt || ''))) {
      log('✅ 统一认证自动登录成功');
      addHistory('login', '🔑 统一认证自动登录成功(账号密码)');
      await reopenUrp();
      idaasBusy = false; smsWaiter = null;
      return { ok: true };
    }
  }
  idaasBusy = false; smsWaiter = null; throw new Error('自动登录失败(验证码可能识别错误), 请在浏览器手动登录一次');
}
// 带全局锁的统一认证登录: 与主/子账号登录互斥, 不会在同一个浏览器里打架
const idaasLoginFlowLocked = () => withLoginFlow(idaasLoginFlow);

// ---------- 教务(URP) 数据: 复用浏览器已登录会话 ----------
async function cdpEvalInTab(urlPart, expr) {
  let list = [];
  try { list = await (await fetch(`http://127.0.0.1:${CDP_PORT}/json`, { signal: AbortSignal.timeout(3000) })).json(); } catch { list = []; }
  if (!Array.isArray(list) || !list.length) {
    // CDP 浏览器没在运行(被关闭/崩溃): 自动拉起同 profile 的 headless 实例
    try { list = (await ensureCdpBrowser(CDP_PORT, true)) || []; } catch (e) { throw new Error('调试浏览器未就绪: ' + e.message); }
  }
  let t = Array.isArray(list) ? list.find((x) => x.type === 'page' && String(x.url).includes(urlPart)) : undefined;
  // 教务页签被关掉时自动补开(SSO 自动带登录态), 不再直接报错
  if (!t) {
    try { await fetch(`http://127.0.0.1:${CDP_PORT}/json/new?` + encodeURIComponent('https://' + urlPart + '/index'), { method: 'PUT' }); } catch { /* ignore */ }
    await sleep(9000);
    list = await (await fetch(`http://127.0.0.1:${CDP_PORT}/json`)).json();
    t = list.find((x) => x.type === 'page' && String(x.url).includes(urlPart));
    if (t && /idaas\.webvpn/.test(t.url)) throw new Error('统一认证会话已失效, 请点「立即自动登录」重新认证');
  }
  if (!t) throw new Error('未找到教务系统页面, 请先打开并登录统一认证(https://idaas.webvpn.tjise.edu.cn)');
  const ws = new WebSocket(t.webSocketDebuggerUrl);
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = () => rej(new Error('无法连接浏览器调试端口')); });
  try {
    return await new Promise((res, rej) => {
      const timer = setTimeout(() => rej(new Error('教务页面响应超时')), 20000);
      ws.onmessage = (ev) => {
        const m = JSON.parse(ev.data);
        if (m.id !== 1) return;
        clearTimeout(timer);
        const ex = m.result?.exceptionDetails;
        if (ex) rej(new Error(ex.exception?.description || ex.text || '页面脚本出错'));
        else res(m.result?.result?.value);
      };
      ws.send(JSON.stringify({ id: 1, method: 'Runtime.evaluate', params: { expression: expr, awaitPromise: true, returnByValue: true } }));
    });
  } finally { try { ws.close(); } catch { /* ignore */ } }
}
const URP_TAB = 'surp-443.webvpn.tjise.edu.cn';
const SECTION_TIMES = ['08:20-09:05', '09:15-10:00', '10:20-11:05', '11:15-12:00', '14:00-14:45', '14:55-15:40', '16:00-16:45', '16:55-17:40', '18:30-19:15', '19:25-20:10'];
function urpTimetableExpr(week, fbWeek) {
  // v33.4: 当前周抓取改页面内轮询(最多 3s) — SSO 刚跳回 index 时页面未渲染完, 单次抓「第X周」会落空回退第 1 周;
  // 再叠一层服务端记忆周次(fbWeek, 上次抓到的周次+天数推算)兜底
  return `(async()=>{
    try{
      let cur=null;
      for(let i=0;i<6&&!cur;i++){ cur=(document.body.innerText.match(/第(\\d+)周/)||[])[1]; if(!cur) await new Promise(r=>setTimeout(r,500)); }
      const fb=${fbWeek ? `'${fbWeek}'` : 'null'};
      const w=${week ? `'${week}'` : 'cur||fb||"1"'};
      const r=await fetch('/student/courseSelect/thisSemesterCurriculum/ajaxStudentSchedule/weekLySchedule/callback/'+w,{credentials:'include'});
      const txt=await r.text();
      let j; try{ j=JSON.parse(txt); }catch(e){ return JSON.stringify({ok:false,needLogin:true,error:'教务会话已失效, 请在浏览器重新登录'}); }
      const slots=[];
      for(const grp of (j.xkxx||[])){
        for(const k of Object.keys(grp)){
          const c=grp[k];
          for(const t of (c.timeAndPlaceList||[])){
            slots.push({day:t.classDay,start:t.classSessions,span:t.continuingSession||1,name:c.courseName,teacher:(c.attendClassTeacher||'').replace(/\\*\\s*$/,'').trim(),room:((t.teachingBuildingName||'')+(t.classroomName||'')),weeks:t.weekDescription||''});
          }
        }
      }
      const user=(document.body.innerText.match(/欢迎您，\\s*\\n?\\s*(\\S+)/)||[])[1]||'';
      const term=(document.body.innerText.match(/(20\\d\\d-20\\d\\d)\\s*(秋|春)/)||[]).join(' ');
      return JSON.stringify({ok:true,week:Number(w),currentWeek:cur?Number(cur):null,allUnits:j.allUnits,user,term,slots});
    }catch(e){ return JSON.stringify({ok:false,error:String(e.message||e)}); }
  })()`;
}

// ---------- 抢报名 ----------
function makeSign(activityId, ts) {
  const d = crypto.createCipheriv('aes-128-ecb', AES_KEY, null);
  d.setAutoPadding(true);
  return Buffer.concat([d.update(`${activityId},${ts}`), d.final()]).toString('hex').toUpperCase();
}
// v17.0 (P0-01): 状态三分类 —
//   notOpen  报名尚未开放(软状态): 绝不算失败, 预热重试等它开放。原来「不在报名时间」被 fatal 误判成终态,
//            开门瞬间首轮请求必中此雷 → 全账号 done 直接收工(枪法越准越容易空枪后收工)
//   fatal    真正不可逆的终态: 重复/已报名、活动不存在、报名已结束、时间冲突
const notOpen = (j) => /不在报名时间|尚未开始|未开始报名|报名未开始/.test(JSON.stringify(j || ''));
const fatal = (j) => /重复|已经报名|已报名|活动不存在|报名已结束|时间冲突/.test(JSON.stringify(j || ''));
const alreadyReg = (j) => /重复|已经报名|已报名/.test(JSON.stringify(j || ''));
const isFull = (j) => /已满|人数满|名额满|满员/.test(JSON.stringify(j || ''));
async function grabOnce(id, tk) {
  // 签名时间戳用校准后的服务器时间, 避免本地钟偏差
  // ⚠️ 不能传 auth:false — api() 里 auth:false 会把 token 头整个去掉 → 学校一直返回 404 (千古谜团真相)
  // v17.0 (P0-03): 1500ms 超时 — 学校开抢瞬间最容易被瞬时打满, 一个请求挂住就会阻塞整轮风暴
  // v32.0: 计时返回 ms — 供抢报战报统计「开抢→命中」真实耗时与学校响应延迟
  const t0 = Date.now();
  const r = await api('/rjyHdCyr/signUp/' + makeSign(id, Date.now() + clockOffset), { tk, timeoutMs: 1500 });
  return { ok: r.json?.code === 1, msg: r.json?.message || (r.err === 'timeout' ? '请求超时' : 'HTTP ' + r.status), raw: r.json, ms: Date.now() - t0 };
}
// v18.0 (B4): 同一活动去重 — 手动抢/群聊抢/监控预约到点三路触发无去重, 撞车会对同一活动齐射双份风暴
const grabRunningIds = new Set();
const grabCancelSet = new Set(); // v19.0: 手动停止钩子 — 手机端/控制台可叫停正在跑的抢报
async function runGrab(act, durationSec) {
  if (grabRunningIds.has(act.id)) { log(`⏭️ 「${act.hdmc}」已在抢报中, 忽略重复触发`); grabStatus[act.id] = grabStatus[act.id] || { state: 'running', msg: '已在抢报中(去重)', ts: Date.now() }; return false; }
  grabRunningIds.add(act.id);
  try {
    // v17.0 (P1-10): 登录流程占用登录锁时最多等 3s, 超时用现有 token 硬上 — 宁可少一个号, 不可错过开门
    if (flowBusy) {
      const t0 = Date.now();
      while (flowBusy && Date.now() - t0 < 3000) await sleep(200);
      if (flowBusy) log('⚠️ 登录流程占用中, 放弃等待, 直接开抢');
    }
    grabActive++;
    try { return await runGrabInner(act, durationSec); }
    finally { grabActive--; }
  } finally { grabRunningIds.delete(act.id); }
}
async function runGrabInner(act, durationSec) {
  durationSec = durationSec || cfg.grabDurationSec || 180;
  // token 修复后恢复毫秒级攻击节奏; 404 自适应退避兜底(若学校对认证请求也限流)
  const FAST = Math.max(120, cfg.grabIntervalMs || 180);   // 常规全速间隔
  const STORM_GAP = 90;                                     // 开门黄金风暴间隔
  // v17.0 (P2-12/13): 让 cfg.grabBurst 真正生效(原来硬编码 const burst=4 且全文件未引用, 页面设置是假开关)
  // grabBurst 1-5 → 风暴轮数 3-12, 上限 10 轮; 当前 grabBurst=4 → 10 轮, 与历史行为一致
  const stormRounds = Math.max(2, Math.min(10, Math.round((Number(cfg.grabBurst) || 3) * 2.5)));
  // v33.8 (密集脏请求流): 开门第一轮每账号并发发 DIRTY 发散弹 — 服务器只认第一个成功的,
  // 对冲"单发先手运气"(10:00 查寝场: 名额 450ms 内耗尽, 单发输了就是输了); 1=单发, 上限 12
  const DIRTY = Math.max(1, Math.min(12, Math.round(Number(cfg.grabDirtyShots) || 1)));
  // v17.0 (P0-04): 账号组只读缓存(预热阶段已并发探测), 绝不在开抢路径上串行 whoami
  // v17.0 (P0-05): 失效子账号不再被静默剔除 — 保留在 accts 标记 skipped, 推送时显式区分「参与/未参与」
  const accts = [{ zjh: 'me', label: '我', tk: token(), done: false, ok: false, msg: '', skipped: false, skipReason: '', notOpen: false }];
  // v33.9 (P0-1): 开抢路径零阻塞 — 原来缓存过期时裸 await buildAcctCache()(最坏 whoami 2s×N + 重登)落在第一发散弹之前,
  // 11-17 实证: 服务 09:59:14 冷启动、10:00:00 开抢, 登录态未备好 → 开枪晚 ~1s。现在缓存新鲜直接用; 过期最多等 800ms
  // (与「宁可少一个号, 不可错过开门」原则一致), 超时用现有数据硬上, 重建转后台供后续场使用
  let subs = (Date.now() - acctCache.ts < 300_000 && acctCache.accts) ? acctCache.accts : null;
  if (!subs) {
    const buildP = buildAcctCache().catch(() => []);
    subs = await Promise.race([buildP, sleep(800).then(() => acctCache.accts || [])]);
  }
  // v33.5: 子账号独立策略 — types(只抢这些类型) / block(黑名单不抢); 未配置的子账号跟随全局, 全部参与
  for (const s of subs) {
    let skip = s.valid ? '' : '登录失效';
    if (!skip && s.types && s.types.length && act.hdlx && !s.types.includes(act.hdlx)) skip = '类型不在其偏好';
    if (!skip && s.block && s.block.length && s.block.some((k) => (act.hdmc || '').includes(k))) skip = '命中其黑名单';
    accts.push({ zjh: s.zjh, label: s.note || s.zjh, tk: s.token, done: false, ok: false, msg: '', skipped: !!skip, skipReason: skip, notOpen: false });
  }
  const partN = accts.filter((a) => !a.skipped).length;
  const skipN = accts.length - partN;
  log(`>>> 开始抢: ${act.hdmc} (账号 ${accts.length} 个: 参与 ${partN}${skipN ? ', 未参与 ' + skipN : ''}, 黄金风暴模式)`);
  grabStatus[act.id] = { state: 'running', msg: `抢报中(参与${partN}${skipN ? '/未参与' + skipN : ''})...`, ts: Date.now() };
  // 实时快照每个账号的抢报状态 → 页面「抢报详情」
  const snap = () => { grabStatus[act.id].accts = accts.map((a) => ({ label: a.label, ok: a.ok, skipped: !!a.skipped, msg: a.skipped ? `⛔ 未参与(${a.skipReason})` : a.done ? (a.ok ? (a.already ? '☑ 此前已报名' : '✅ 已抢到') : friendlyMsg(a.msg)) : (a.msg ? friendlyMsg(a.msg) + ' (重试中)' : '排队中') })); };
  snap();
  // v32.0: 抢报战报 — 记录轮次/命中耗时/学校响应延迟, 落盘 yxy-grabstats.jsonl 供「系统」页复盘调参
  const stats = { start: Date.now(), rounds: 0, firstHitMs: 0, hitRound: 0, lat: [] };
  // v31.6 (A): 开抢推送不阻塞 — 之前 await 在风暴前, 飞书限流(9499)会把开枪拖住最多 8s (11-17 女生场实证)
  push('🎯 开始抢报名', `**${act.hdmc}**\n账号 ${accts.length} 个, 正在抢...`).catch(() => {});
  grabLog('START', act.hdmc, '账号' + accts.length + '个(参与' + partN + ')');
  let deadline = Date.now() + durationSec * 1000;
  // v17.0 (P0-02): 硬上限 — 常规延期最多 +5min(一次性); 404 等学校开放单独允许到 25min。杜绝原来每轮+3min的活锁
  const hardMs = Date.now() + (durationSec + 300) * 1000;
  const notFoundMs = Date.now() + 25 * 60_000;
  // v31.5 (P2-13): 在途请求上限 8 — 90ms 间隔下单轮耗时超 90ms 时轮次会重叠, 无 cap 最坏 10 轮×账号数并发齐射;
  // 两个账号日常最多 2 个在途, 触发不到上限, 纯兜底防雪崩(账号数多时排队而不丢轮次)
  let inflight = 0;
  // v33.8: 并发上限随散弹规模自适应 — max(8, 发数×参与账号数), 仍是防雪崩兜底
  const CAP = Math.max(8, DIRTY * partN);
  const grabCapped = async (id, tk) => {
    while (inflight >= CAP) await sleep(15);
    inflight++;
    try { return await grabOnce(id, tk); }
    catch (e) { return { ok: false, msg: e.message, raw: null }; }
    finally { inflight--; }
  };
  const round = async (label, n, shots = 1) => {
    // 一轮: 所有未完成且未跳过的账号各发 shots 次(并发)
    // v31.4: 主账号每轮实时读 token() — 若开抢瞬间正好在自动重登, 重登完成后的下一轮立刻用上新 token,
    //        主账号中途"复活"回到风暴, 而不是整场拿着过期 token 白打
    stats.rounds++;
    const todo = accts.filter((a) => !a.done && !a.skipped);
    const calls = [];
    for (const a of todo) for (let s = 0; s < shots; s++) calls.push(grabCapped(act.id, a.zjh === 'me' ? token() : a.tk).then((r) => ({ a, r })));
    const res = await Promise.all(calls);
    // v33.8: 同账号多発归组裁决 — 任意一发成功即成功(服务器只认第一个), 失败结果不覆盖成功态
    const byAcct = new Map();
    for (const { a, r } of res) {
      a.attempts = (a.attempts || 0) + 1;
      if (r.ms) stats.lat.push(r.ms);
      if (r.ok && !stats.firstHitMs) { stats.firstHitMs = Date.now() - stats.start; stats.hitRound = n; }
      if (!byAcct.has(a)) byAcct.set(a, []);
      byAcct.get(a).push(r);
    }
    for (const [a, rs] of byAcct) {
      // v33.9 (P1-5): 多发裁决取「最优语义」而非数组第一发 — 服务器早开+瞬时回滚时第一发可能已满而后续发未开放,
      // 原逻辑被第一发误判死亡。优先级: 成功 > 已报名 > 未开放 > 已满 > 其余(HTTP错/超时取第一发)
      const okR = rs.find((x) => x.ok);
      const regR = !okR && rs.find((x) => alreadyReg(x.raw));
      const openR = (!okR && !regR) && rs.find((x) => notOpen(x.raw));
      const fullR = (!okR && !regR && !openR) && rs.find((x) => isFull(x.raw));
      const pick = okR || regR || openR || fullR || rs[0];
      a.msg = pick.msg;
      if (okR) { a.ok = true; a.done = true; }
      else if (regR) { a.ok = true; a.done = true; a.already = true; a.msg = '此前已报名'; }
      // v17.0 (P0-01): 「不在报名时间」= 软状态, 标记 notOpen 继续预热重试, 绝不判死
      else if (notOpen(pick.raw)) { a.msg = '报名未开放'; a.notOpen = true; }
      // v33.9 (P1-4): 「名额已满」30s 内不判死 — 开抢头几秒服务器常有排队回滚/瞬间退报(11-17 实测: 第 1 轮即满
      // 直接收工, 黄金窗口全靠 15s 回流探测错过)。30s 内保持风暴节奏重试, 之后才转终态交回流探测
      else if (isFull(pick.raw)) {
        if (Date.now() - stats.start < 30_000) { a.msg = '名额已满(回滚重试中)'; a.notOpen = false; }
        else { a.done = true; a.msg = '名额已满'; a.notOpen = false; }
      }
      else if (fatal(pick.raw)) { a.done = true; a.notOpen = false; }
      else { a.notOpen = false; }
      for (const r of rs) {
        log(`  ${label} [${a.label}]:`, r.ok ? (a.already ? '☑ 此前已报名' : '✅ 成功') : r.msg);
        grabLog('ROUND', label, a.label, r.ok ? '成功' : r.msg); // v31.6 (D): 学校原始响应落盘
      }
    }
    snap();
    return res;
  };
  const burstRounds = (label, times, gap) => Promise.all(Array.from({ length: times }, async (_, i) => { if (i) await sleep(gap); if (!accts.every((a) => a.done || a.skipped) && !grabCancelSet.has(act.id)) await round(label, i); }));
  // ⚡ 黄金风暴: 开门后毫秒级倾泻 (名额最新鲜的窗口)
  // v33.8: 第 1 轮 = 开门散弹齐射(每账号 DIRTY 发并发), 之后风暴轮回归单发 90ms 节奏
  await round('开门散弹', 1, DIRTY);
  await burstRounds('风暴', stormRounds - 1, STORM_GAP);
  if (accts.every((a) => a.done || a.skipped)) { await grabFinish(act, accts, stats); return true; }
  if (grabCancelSet.has(act.id)) { grabCancelSet.delete(act.id); grabStatus[act.id] = { state: 'cancelled', msg: '已手动停止', accts: grabStatus[act.id]?.accts || [], ts: Date.now() }; log(`⏹ 已手动停止抢报: ${act.hdmc}`); return false; }
  let n = 0;
  let consecutive404 = 0;
  let wait = FAST;
  let extended = false;          // 常规延期一次性
  let extended404 = false;       // 404 延期一次性
  let notOpenSince = 0;          // 「报名未开放」累计起点
  while (Date.now() < deadline && !accts.every((a) => a.done || a.skipped) && !grabCancelSet.has(act.id)) {
    await round('尝试#' + (++n), n);
    if (grabCancelSet.has(act.id)) { grabCancelSet.delete(act.id); grabStatus[act.id] = { state: 'cancelled', msg: '已手动停止', accts: grabStatus[act.id]?.accts || [], ts: Date.now() }; log(`⏹ 已手动停止抢报: ${act.hdmc}`); return false; }
    const live = accts.filter((a) => !a.done && !a.skipped);
    if (!live.length) break;
    // v17.0 (P0-01): 全员「未开放」→ 80ms 预热重试; 累计 60s 仍没开放才放弃(防止对根本没开放的活动空转)
    if (live.every((a) => a.notOpen)) {
      if (!notOpenSince) notOpenSince = Date.now();
      if (Date.now() - notOpenSince > 60_000) { live.forEach((a) => { a.done = true; a.msg = '报名始终未开放'; }); log('⛔ 60s 内报名始终未开放, 放弃等待'); break; }
      wait = 80;
    } else {
      notOpenSince = 0;
      // v17.0 (P2-16): 404 判定只统计未完成账号 + 计入请求超时 — 原来被已 done 账号污染, 退避彻底失效
      const all404 = live.every((a) => /HTTP 404|请求超时|HTTP 0|fetch failed|网络/.test(a.msg));
      consecutive404 = all404 ? consecutive404 + 1 : 0;
      // 自适应: 连续 404 → 指数退避(1.6 倍递增, 上限 3s); 一旦有真实响应 → 立刻回全速
      if (consecutive404 >= 3) {
        wait = Math.min(3000, Math.round(wait * 1.6) || 300);
        if (consecutive404 === 3 && !extended404) { extended404 = true; deadline = Math.max(deadline, Math.min(notFoundMs, Date.now() + 25 * 60_000)); log('⚠️ 连续网络异常/404: 断网、接口未就绪或被限流 — 降速等待网络恢复后继续抢(一次性延期, 上限 25 分钟)'); }
        if (consecutive404 === 40) log('⏳ 仍在等待学校开放, 引擎保持巡逻...');
        grabStatus[act.id] = { state: 'running', msg: `自适应巡逻中(404×${consecutive404})`, ts: Date.now() };
      } else {
        wait = FAST;
        // v17.0 (P0-02): 原来 consecutive404===0 && n>3 每轮 +3min → 永不退出; 现在只允许延期一次且有硬上限
        if (consecutive404 === 0 && n > 3 && !extended) {
          extended = true;
          deadline = Math.min(hardMs, Math.max(deadline, Date.now() + 3 * 60_000));
          log('⏳ 报名窗口内未出结果, 延长一轮(+3min, 仅此一次)');
        }
      }
    }
    if (!accts.every((a) => a.done || a.skipped)) await sleep(wait);
  }
  await grabFinish(act, accts, stats);
  return accts.some((a) => a.ok);
}
// 把底层报错翻译成人话: 已满/时间冲突/接口未就绪 等 (模块级, 抢报详情也用)
const friendlyMsg = (m) => {
  if (!m) return '等待中';
  if (/HTTP 404/.test(m)) return '接口未就绪或被限流';
  if (/已满|人数满|名额满|满员/.test(m)) return '⛔ 名额已满';
  if (/时间冲突/.test(m)) return '⏰ 时间冲突';
  if (/不在报名时间|尚未开始|未开始/.test(m)) return '⏳ 报名未开始';
  if (/报名已结束|已结束/.test(m)) return '⌛ 报名已结束';
  if (/重复|已经报名|已报名/.test(m)) return '✅ 之前已报名';
  if (/失效|登录/.test(m)) return '🔑 登录已失效';
  return m;
};
const GRABSTATS_FILE = path.join(__dirname, 'yxy-grabstats.jsonl'); // v32.0: 抢报战报 (JSONL, 每行一场)
// v33.0: 抢报参数自适应 — 近几场战报的命中轮次/学校延迟 → 自动微调 grabIntervalMs (至多每小时一次, 只动间隔不动并发数)
let _lastTune = 0;
async function tuneGrabParams() {
  if (cfg.autoTune === false) return;
  if (Date.now() - _lastTune < 3600_000) return;
  let rows = [];
  try { rows = fs.readFileSync(GRABSTATS_FILE, 'utf8').split('\n').filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter((r) => r && r.firstHitMs > 0).slice(-10); } catch { return; }
  if (rows.length < 3) return; // 数据不足不下结论
  _lastTune = Date.now();
  const lat = rows.map((r) => r.latAvg).filter((x) => x > 0).sort((a, b) => a - b);
  const medLat = lat.length ? lat[Math.floor(lat.length / 2)] : 0;
  const hits = rows.map((r) => (r.hitRound == null ? 99 : r.hitRound));
  const avgHit = hits.reduce((s, x) => s + x, 0) / hits.length;
  const cur = Math.max(120, Number(cfg.grabIntervalMs) || 200);
  let msg = '';
  if (medLat >= 800 && cur < 400) {
    cfg.grabIntervalMs = Math.min(400, Math.round(cur * 1.25));
    msg = `学校响应偏慢(P50 ${medLat}ms), 抢报间隔 ${cur}→${cfg.grabIntervalMs}ms 降噪`;
  } else if (medLat > 0 && medLat <= 400 && avgHit <= 0.6 && cur > 150) {
    cfg.grabIntervalMs = Math.max(150, Math.round(cur * 0.85));
    msg = `响应快且几乎首轮命中, 抢报间隔 ${cur}→${cfg.grabIntervalMs}ms 提速`;
  }
  if (msg) { saveCfg(); log('🎛️ ' + msg + ' (自适应, 近 ' + rows.length + ' 场战报)'); }
}
async function grabFinish(act, accts, stats) {
  const friendly = friendlyMsg;
  // v17.0 (P0-05): 三段式统计 — 成功 / 参与 / 未参与(原因)。原来失效账号被剔除后分母缩水, 推送谎报「全部成功」
  const parts = accts.filter((a) => !a.skipped);
  const skippedL = accts.filter((a) => a.skipped);
  const okL = accts.filter((a) => a.ok && !a.already).map((a) => a.label);
  const alreadyL = accts.filter((a) => a.already).map((a) => a.label);
  const winL = [...okL, ...alreadyL];
  const failL = parts.filter((a) => !a.ok).map((a) => `${a.label}(${friendly(a.msg)})`);
  const fullHit = parts.some((a) => /已满|人数满|名额满|满员/.test(a.msg || ''));
  const conflictHit = parts.some((a) => /时间冲突/.test(a.msg || ''));
  const acctDetail = accts.map((a) => ({ label: a.label, ok: a.ok, skipped: !!a.skipped, msg: a.skipped ? '⛔ 未参与(' + a.skipReason + ')' : a.ok ? (a.already ? '☑ 此前已报名' : '✅ 已抢到') : friendly(a.msg) }));
  const summary = `成功 ${winL.length} / 参与 ${parts.length}${skippedL.length ? ' / 未参与 ' + skippedL.length : ''}`;
  grabLog('FINISH', act.hdmc, summary, '明细:', acctDetail.map((a) => a.label + '=' + a.msg).join(' | ')); // v31.6 (D)
  const skippedNote = skippedL.length ? `\n> ⛔ 未参与 ${skippedL.length} 个: ${skippedL.map((a) => a.label + '(' + a.skipReason + ')').join('、')}` : '';
  // v32.0: 战报落盘 — 「系统」页战报统计用 (轮次/命中耗时/学校响应延迟)
  if (stats) {
    const lat = [...stats.lat].sort((x, y) => x - y);
    const rec = {
      ts: new Date().toISOString(), act: act.hdmc, okN: winL.length, partN: parts.length,
      rounds: stats.rounds, hitRound: stats.firstHitMs ? stats.hitRound : null, firstHitMs: stats.firstHitMs || null,
      durSec: Math.round((Date.now() - stats.start) / 100) / 10,
      latAvg: lat.length ? Math.round(lat.reduce((s, x) => s + x, 0) / lat.length) : null,
      latP50: lat.length ? lat[Math.floor(lat.length / 2)] : null, latMax: lat.length ? lat[lat.length - 1] : null,
    };
    try { fs.appendFileSync(GRABSTATS_FILE, JSON.stringify(rec) + '\n'); } catch { /* ignore */ }
    tuneGrabParams().catch(() => {}); // v33.0: 战报落盘后触发参数自适应(限流每小时一次)
  }
  addHistory('grab', `${winL.length ? '✅ ' + (okL.length ? okL.join('、') : '') + (okL.length && alreadyL.length ? '、' : '') + alreadyL.map((x) => x + '(已报)').join('') + ' 抢到' : '❌ 未抢到'}「${act.hdmc}」${failL.length ? ' (未成功: ' + failL.join('; ') + ')' : ''}${skippedL.length ? ' (未参与: ' + skippedL.map((a) => a.label + ':' + a.skipReason).join('、') + ')' : ''}`);
  if (parts.length && winL.length === parts.length) {
    grabStatus[act.id] = { state: 'success', msg: `全部 ${parts.length} 个参与账号报名成功 (${summary})`, accts: acctDetail, ts: Date.now() };
    await push('✅ 报名成功!', `**${act.hdmc}**\n${parts.length} 个参与账号全部成功: ${winL.join('、')}\n> ${summary}${skippedNote}\n${acctDetail.map((x) => '> ' + x.label + ': ' + x.msg).join('\n')}`, true);
  } else if (winL.length) {
    grabStatus[act.id] = { state: 'success', msg: `${winL.length}/${parts.length} 成功 (${summary})`, accts: acctDetail, ts: Date.now() };
    await push('🟡 部分成功', `**${act.hdmc}**\n成功: ${winL.join('、')}\n未成功: ${failL.join('; ')}\n> ${summary}${skippedNote}\n${acctDetail.map((x) => '> ' + x.label + ': ' + x.msg).join('\n')}`, true);
  } else {
    const allFull = parts.length > 0 && parts.every((a) => /满/.test(a.msg));
    if (allFull) { fullSet.add(act.id); saveFullSet(); grabStatus[act.id] = { state: 'fail-full', msg: '⛔ 名额已满', accts: acctDetail, ts: Date.now() }; await push('🔴 名额已满', `**${act.hdmc}**\n所有参与账号均返回名额已满, 无法再报\n> ${summary}${skippedNote}`); scheduleLeak(act.id, act.hdmc, parseCn(act.bmjssj) || 0); }
    else {
      grabStatus[act.id] = { state: 'fail', msg: friendly(parts[0]?.msg || '全部账号未参与'), accts: acctDetail, ts: Date.now() };
      const head = conflictHit ? '⏰ 时间冲突' : (fullHit ? '⛔ 名额已满' : '⚠️ 抢报结束');
      await push(head, `**${act.hdmc}**\n${failL.join('; ') || (skippedL.length ? '所有账号均未参与抢报' : '')}\n> ${conflictHit ? '和已报名的活动时间撞了, 如需要请先退掉冲突的那场再来抢' : '可到控制台「活动列表」查看详情'}${skippedNote}`);
    }
  }
}

// ---------- 监控循环 ----------
const monitor = { running: false, clockTimer: null, state: readJson(F.state, { knownIds: [], notified: {} }) };
const saveMState = () => fs.writeFileSync(F.state, JSON.stringify(monitor.state));
// v31.6 (B1): 手动取消防重抢 — 11-17 实证: 用户取消女生查寝预约后, 监控因 grabFinished 含 'cancelled'
// 把它当"已完成可重新预约", 30s 内又自动补抢了一次。取消时记入 manualCancel 集合(落盘),
// 调度循环跳过; 用户手动「立即抢/补抢/重新预约」时清除
const manualCancelSet = new Set(monitor.state.manualCancel || []);
const saveManualCancel = () => { monitor.state.manualCancel = [...manualCancelSet]; saveMState(); };
// v31.5 (P2-17): notified 过期清理 — 旧版 value=1 永不清理会无限膨胀;
// 改为写入时间戳, 启动时 + 每 6h 清一次 >7 天的 key (旧数字 1 顺带迁移为当前时间)
function cleanNotified() {
  const nt = monitor.state.notified || {};
  const now = Date.now();
  let n = 0;
  for (const k of Object.keys(nt)) {
    let v = nt[k];
    if (v === 1) { nt[k] = v = now; continue; }
    if (typeof v === 'number' && now - v > 7 * 24 * 3600 * 1000) { delete nt[k]; n++; }
  }
  if (n) { saveMState(); log(`🧹 通知去重表清理: 移除 ${n} 个过期 key (7 天)`); }
}
const scheduledGrabs = new Map(); // id -> {act, cancelled}

function grabEligible(a, ignoreWin) {
  if (a.bmzt === 1 || fullSet.has(a.id)) return false;
  const bmT = parseCn(a.bmkssj), bmEnd = parseCn(a.bmjssj);
  if (!bmT) return false;
  const now = Date.now() + clockOffset;
  if (bmEnd && now > bmEnd) return false;
  // 追抢窗口(可配置); ignoreWin=新发现的活动豁免——发布即报名中的场景必须立即抢
  const win = (Number(cfg.chaseWindowMin) > 0 ? Number(cfg.chaseWindowMin) : 2) * 60_000;
  if (!ignoreWin && now - bmT > win) return false;
  return true;
}
function shouldGrab(a, ignoreWin) {
  if (!grabEligible(a, ignoreWin)) return false;
  const kwHit = (cfg.autoGrab || []).some((k) => a.hdmc.includes(k));
  if (cfg.autoGrabAll === false && !kwHit) return false;
  if ((cfg.grabTypes || []).length && !cfg.grabTypes.includes(a.hdlx)) return false;
  if ((cfg.blockKeywords || []).some((k) => a.hdmc.includes(k))) return false;
  return true;
}

// v32.0: 报名冲突检测 — 与已报名(bmzt=1)活动的时间段 [hdkssj, hdjssj] 求交集; 缺结束时间按 +2h 估算
function findConflict(act) {
  const s = parseCn(act.hdkssj);
  if (!s) return null;
  const e = parseCn(act.hdjssj) || s + 2 * 3600_000;
  for (const b of activitiesCache) {
    if (b.bmzt !== 1 || b.id === act.id) continue;
    const bs = parseCn(b.hdkssj);
    if (!bs) continue;
    const be = parseCn(b.hdjssj) || bs + 2 * 3600_000;
    if (s < be && bs < e) return b;
  }
  return null;
}

// v32.0: 编号快抢 — 可抢活动按开报时间排序编号(#1 #2…), 群聊/控制台发「抢 #N」直达, 免打关键词免重名误匹配
const actNoMap = new Map(); // no -> 活动id (每次 /api/state 重建, 3s 轮询保持新鲜)
function actNoOf(id) { for (const [n, aid] of actNoMap) if (aid === id) return n; return 0; }
function buildActNumbers() {
  actNoMap.clear();
  const now = Date.now() + clockOffset;
  const cand = activitiesCache
    .filter((a) => a.bmzt !== 1 && !fullSet.has(a.id) && (!parseCn(a.bmjssj) || parseCn(a.bmjssj) > now))
    .sort((x, y) => (parseCn(x.bmkssj) || 0) - (parseCn(y.bmkssj) || 0));
  cand.forEach((a, i) => actNoMap.set(i + 1, a.id));
  return cand;
}
function resolveActNo(input) {
  const m = String(input || '').trim().match(/^#(\d{1,3})$/);
  if (!m) return null;
  const id = actNoMap.get(Number(m[1]));
  return id ? (activitiesCache.find((a) => a.id === id) || null) : null;
}

function fmtAct(a) {
  const bmT = parseCn(a.bmkssj);
  const left = bmT ? bmT - (Date.now() + clockOffset) : 0;
  const leftStr = left > 0 ? `**${Math.floor(left / 60000)} 分钟后开始**` : '**已开始**';
  const det = detailCache.get(a.id);
  const no = actNoOf(a.id); // v32.0: 推送带编号, 群里直接「抢 #N」
  const link = `${STU}#/secondClassroom/student/activity/studentActivity/activityDetails?activityId=${a.id}&from=acList`;
  return `**${no ? '#' + no + ' ' : ''}${a.hdmc}**\n> 类型: ${a.hdlx} | 地点: ${a.hddd || '待定'}\n> 报名: ${a.bmkssj} ~ ${a.bmjssj} (${leftStr})\n> 活动时间: ${a.hdkssj}` + (det ? `\n> 上限: ${det.cap ?? '?'} 人 | 学分: ${det.xf ?? '?'} 分` : '') + `\n> 🔗 [手机点此查看活动](${link})`;
}

async function monitorCycle(firstRound) {
  const list = await listActivities();
  const now = Date.now() + clockOffset;
  const fresh = list.filter((a) => !monitor.state.knownIds.includes(a.id));
  const freshSet = new Set(fresh.map((a) => a.id)); // 新发现的活动: 追抢窗口豁免(发布即报名中的必须立即抢)
  if (firstRound) log(`监控基线建立: ${list.length} 条活动`);
  else {
    for (const a of fresh) {
      const bmT = parseCn(a.bmkssj);
      const alreadyLive = bmT && now >= bmT && a.bmzt !== 1 && parseCn(a.bmjssj) > now; // 发现时已在报名期
      const late = shouldGrab(a) ? (alreadyLive ? '(报名进行中, 已自动开抢!)' : '(已列入自动抢)') : (grabEligible(a) ? '(报名已开始!)' : '');
      // 发现时已在报名期 → 强提醒(@全体); 平时普通提醒
      await push(alreadyLive ? '🔔 发现新活动(报名进行中!)' : '🔔 发现新活动', fmtAct(a) + (late ? `\n> ${late}` : ''), alreadyLive);
    }
  }
  const grabKeys = new Set(); // v22.2: 同名同场次去重 — 学校重复上架同一活动只抢第一条, 避免开抢瞬间双倍请求
  for (const a of list) {
    // 重启后恢复: 之前标记过 :grab 但任务不在内存且抢报未完成 → 清除标记允许重新预约
    const gs = grabStatus[a.id];
    const grabFinished = gs && ['success', 'fail', 'fail-full', 'timeout', 'cancelled'].includes(gs.state);
    if (monitor.state.notified[a.id + ':grab'] && !scheduledGrabs.has(a.id) && !grabFinished) {
      delete monitor.state.notified[a.id + ':grab'];
    }
    if (monitor.state.notified[a.id + ':grab'] || scheduledGrabs.has(a.id)) continue;
    const bmT = parseCn(a.bmkssj);
    if (!bmT || a.bmzt === 1 || fullSet.has(a.id)) continue;
    if (manualCancelSet.has(a.id)) continue; // v31.6 (B1): 用户手动取消过的活动, 不再自动重抢
    const diff = bmT - now;
    // ⓪ 报名冲突预警 (v32.0): 与已报名活动时间重叠 → 暂停自动抢并推送一次; 冲突解除后自动恢复预约
    const willGrab = (diff <= 0 && shouldGrab(a, freshSet.has(a.id))) || (diff > 0 && shouldGrab(a, false));
    if (willGrab && cfg.conflictWarn !== false) {
      const cf = findConflict(a);
      if (cf) {
        if (!monitor.state.notified[a.id + ':conflict']) {
          monitor.state.notified[a.id + ':conflict'] = 1;
          saveMState();
          grabStatus[a.id] = { state: 'conflict', msg: `⏰ 与已报名「${cf.hdmc}」时间冲突, 自动抢已暂停`, ts: Date.now() };
          addHistory('conflict', `⏰ 「${a.hdmc}」与已报名「${cf.hdmc}」时间冲突, 已暂停自动抢`);
          await push('⏰ 报名冲突预警', `**${a.hdmc}**\n> 与已报名 **「${cf.hdmc}」** 时间重叠, 已暂停自动抢\n> 冲突解除后自动恢复; 确认要抢: 控制台点「抢」后确认强制, 或群里发「抢 ${a.hdmc.slice(0, 10)}… 确认」`, true).catch(() => {});
        }
        continue;
      } else if (monitor.state.notified[a.id + ':conflict']) delete monitor.state.notified[a.id + ':conflict'];
    }
    // ① 已开始(2分钟内): 立即抢
    if (diff <= 0 && shouldGrab(a, freshSet.has(a.id))) { // 新发现的活动豁免追抢窗口
      const gk = a.hdmc + '|' + a.bmkssj;
      if (grabKeys.has(gk)) { monitor.state.notified[a.id + ':grab'] = 1; log('⏭️ 同名同场次已有任务在抢, 去重跳过: ' + a.hdmc); continue; }
      grabKeys.add(gk);
      monitor.state.notified[a.id + ':grab'] = 1;
      grabStatus[a.id] = { state: 'running', msg: '报名已开始, 立即开抢', ts: Date.now() };
      runGrab(a).catch((e) => log('抢报任务出错:', e.message));
      continue;
    }
    // ② 未开始: 预约到点自动抢
    if (diff > 0 && shouldGrab(a, false)) {
      const gk = a.hdmc + '|' + a.bmkssj;
      if (grabKeys.has(gk)) { monitor.state.notified[a.id + ':grab'] = 1; log('⏭️ 同名同场次已预约过, 去重跳过: ' + a.hdmc); continue; }
      grabKeys.add(gk);
      const entry = { act: a, cancelled: false };
      scheduledGrabs.set(a.id, entry);
      grabStatus[a.id] = { state: 'scheduled', msg: `已预约: ${new Date(bmT).toTimeString().slice(0, 8)} 到点自动抢`, ts: Date.now() };
      log(`⏱ 预约自动抢: ${a.hdmc} (${(diff / 1000).toFixed(0)}s 后)`);
      runGrabAt(a, entry).catch((e) => log('预约抢报出错:', e.message));
      continue;
    }
    // ③ 报名前提醒
    for (const min of cfg.preNotifyMinutes || []) {
      const key = a.id + ':pre' + min;
      if (diff <= min * 60_000 && diff > min * 60_000 - 45_000 && !monitor.state.notified[key]) {
        monitor.state.notified[key] = 1;
        await push(`⏳ ${min} 分钟后开始报名`, fmtAct(a), (min <= 1) && (cfg.preAtAll !== false));
      }
    }
    // ④ 已报名活动的签到提醒
    if (a.bmzt === 1) {
      const det = await getDetail(a.id);
      if (det && det.qdkssj) {
        const qdT = parseCn(det.qdkssj), qdEnd = parseCn(det.qdjssj);
        if (qdT) {
          const qdDiff = qdT - now;
          const k1 = a.id + ':qd10';
          if (qdDiff <= 10 * 60_000 && qdDiff > 0 && !monitor.state.notified[k1]) {
            monitor.state.notified[k1] = 1;
            await push('📝 签到提醒', `**${a.hdmc}**\n将在 **${Math.ceil(qdDiff / 60000)} 分钟后**开放签到 (${det.qdkssj})\n地点: ${a.hddd || '待定'}\n记得按时签到!`, true);
          }
          const k2 = a.id + ':qdnow';
          if (qdDiff <= 0 && (!qdEnd || now < qdEnd) && !monitor.state.notified[k2]) {
            monitor.state.notified[k2] = 1;
            await push('📝 现在可以签到了', `**${a.hdmc}**\n签到窗口: ${det.qdkssj} ~ ${det.qdjssj || '?'}\n请尽快签到!`, true);
          }
        }
      }
      // ④b 活动开始前提醒 (默认提前30分钟)
      const actRemindMin = cfg.activityReminderMin ?? 30;
      const hdT = parseCn(a.hdkssj);
      if (actRemindMin > 0 && hdT) {
        const hdDiff = hdT - now;
        const k3 = a.id + ':act' + actRemindMin;
        if (hdDiff <= actRemindMin * 60_000 && hdDiff > actRemindMin * 60_000 - 45_000 && !monitor.state.notified[k3]) {
          monitor.state.notified[k3] = 1;
          await push('⏰ 活动即将开始', `**${a.hdmc}**\n**${Math.ceil(hdDiff / 60000)} 分钟后开始** (${a.hdkssj})\n地点: ${a.hddd || '待定'}\n记得按时参加!`, actRemindMin <= 5);
        }
      }
    }
  }
  // ⑤ 每日简报 (每天 08:00 左右)
  if (cfg.dailyBrief !== false) {
    const today = new Date(now + 8 * 3600_000).toISOString().slice(0, 10); // 按东八区日期
    const briefKey = 'brief:' + today;
    const hour = new Date(now).getHours();
    if (hour >= 8 && !monitor.state.notified[briefKey]) {
      monitor.state.notified[briefKey] = 1;
      saveMState();
      const todayStart = new Date(now); todayStart.setHours(0, 0, 0, 0);
      const tEnd = todayStart.getTime() + 86_400_000;
      const bmToday = list.filter((a) => { const t = parseCn(a.bmkssj); return t && t >= todayStart.getTime() - clockOffset && t < tEnd - clockOffset; });
      const hdToday = list.filter((a) => { const t = parseCn(a.hdkssj); return t && t >= todayStart.getTime() - clockOffset && t < tEnd - clockOffset; });
      const mine = list.filter((a) => a.bmzt === 1);
      let md = `**📅 今日简报**\n> 今日开报: ${bmToday.length} 场 | 今日活动: ${hdToday.length} 场\n`;
      if (bmToday.length) md += '> **今日开报:**\n' + bmToday.map((a) => `> - ${a.hdmc} (${a.bmkssj.slice(11)})`).join('\n') + '\n';
      if (hdToday.length) md += '> **今日活动:**\n' + hdToday.map((a) => `> - ${a.hdmc} (${a.hdkssj.slice(11)} @${a.hddd || ''})`).join('\n') + '\n';
      if (mine.length) md += `> 已报名未参加: ${mine.length} 场`;
      await push('🌅 元小元每日简报', md);
    }
  }
  // ⑥ 新消息推送 (学校通知/公示等)
  if (cfg.pushNewMsg !== false) {
    try {
      const r = await api('/mc/mcMsg/mine?pageNum=1&pageSize=5', { tk: token() });
      if (r.json?.code === 1) {
        const list = r.json.data?.list || [];
        const newest = list[0]?.id;
        const lastSeen = monitor.state.lastMsgId;
        if (newest && lastSeen && newest !== lastSeen) {
          for (const m of list) {
            if (m.id === lastSeen) break;
            if (m.readFlag === 1) continue;
            const c = m.textCard || {};
            const t = c.title || (m.text ? String(m.text).slice(0, 60) : '');
            if (!t && !c.desc) continue;
            await push('📬 ' + t, `> ${c.desc || ''}` + (c.url ? `\n> [点击查看](${c.url})` : ''));
          }
        }
        if (newest) { monitor.state.lastMsgId = newest; saveMState(); }
      }
    } catch { /* ignore */ }
  }
  // ⑦ 新宣讲会推送
  if (cfg.pushXjh !== false) {
    try {
      const r = await api('/jyXjh/list', { method: 'POST', body: { pageNum: 1, pageSize: 10 }, tk: token() });
      if (r.json?.code === 1) {
        const list = (r.json.data?.list || []).filter((x) => x.xjkssj && !/^\d$/.test(x.xjzt || ''));
        monitor.state.xjhIds = monitor.state.xjhIds || [];
        const fresh = list.filter((x) => !monitor.state.xjhIds.includes(x.xjhId));
        if (monitor.state.xjhIds.length) {
          for (const x of fresh.slice(0, 3)) {
            await push('🎤 新宣讲会', `**${x.xjzt}**\n> 时间: ${x.xjkssj} ~ ${x.xjjssj}\n> 地点: ${x.xjdd || '待定'}`);
          }
          if (fresh.length) log(`宣讲会新增 ${fresh.length} 场, 已推送`);
        }
        monitor.state.xjhIds = [...new Set([...monitor.state.xjhIds, ...list.map((x) => x.xjhId)])].slice(-100);
      }
    } catch { /* ignore */ }
  }
  // ⑧ 教务会话保活 (每20分钟轻请求一次, 尽量不让会话过期)
  if (!monitor.state.lastUrpPing || now - monitor.state.lastUrpPing > 20 * 60_000) {
    monitor.state.lastUrpPing = now;
    try { await cdpEvalInTab(URP_TAB, `(async()=>{const r=await fetch('/main/queryStudent/img',{credentials:'include'});return r.status})()`); }
    catch { /* 教务页不在或已关闭, 忽略 */ }
  }
  // ⑨ 选课开放监控 (每5分钟探测教务选课通道, 状态变化即推送)
  if (!monitor.state.lastXkCheck || now - monitor.state.lastXkCheck > 5 * 60_000) {
    monitor.state.lastXkCheck = now;
    try {
      const r = await cdpEvalInTab(URP_TAB, `(async()=>{
        try{
          const r=await fetch('/student/courseSelect/courseSelect/index?mobile=false',{credentials:'include'});
          const html=await r.text();
          const t=(new DOMParser().parseFromString(html,'text/html').body.innerText||'').replace(/\\s+/g,'');
          const closed=/未开放|不在选课时间|暂时不能|已关闭|没有权限/.test(t);
          const hasCourse=/课程|选课/.test(t)&&t.length>300;
          return JSON.stringify({status:r.status,open:!closed&&hasCourse,hint:t.slice(0,100)});
        }catch(e){return JSON.stringify({open:false,error:String(e.message||e)})}
      })()`);
      const j = JSON.parse(r || '{}');
      if (typeof j.open === 'boolean') {
        const prev = monitor.state.xkOpen;
        if (prev !== undefined && prev !== j.open) {
          await push(j.open ? '🟢 选课已开放!' : '🟡 选课通道已关闭', j.open
            ? '教务系统选课通道已打开\n> 需要抓取提交格式时: 控制台「选课」Tab → 🎯 开启记录 → 去选课页实际提交一门课'
            : '教务系统选课入口已关闭', j.open);
          addHistory('xk', j.open ? '🟢 教务选课通道开放' : '🟡 教务选课通道关闭');
        }
        monitor.state.xkOpen = j.open;
        // v33.6c: 抓包收集只在手动开启(xkCaptureOn)时跑 — 通道开放绝不自动抓, 想抓的时候在「选课」Tab 点「开启记录」
        if (xkCaptureOn) {
          try {
            if (Date.now() - _xkHookTs > 10 * 60_000) {
              await cdpEvalInTab(URP_TAB, `location.href='/student/courseSelect/courseSelect/index?mobile=false';1`).catch(() => {});
              await sleep(5000);
              await cdpEvalInTab(URP_TAB, XK_HOOK_JS);
              _xkHookTs = Date.now();
            }
            const cap = await cdpEvalInTab(URP_TAB, XK_READ_JS).catch(() => '[]');
            const arr = JSON.parse(cap || '[]');
            if (arr.length > (routes._xkCapN || 0)) {
              fs.writeFileSync(path.join(__dirname, 'yxy-xk-api.json'), JSON.stringify(arr, null, 2));
              const hasPost = arr.some((x) => /POST/i.test(x.m || ''));
              log(`✅ 选课请求捕获 ${arr.length} 条(新增 ${arr.length - (routes._xkCapN || 0)}), 已保存 yxy-xk-api.json${hasPost ? ' — 含 POST 提交格式!' : ''}`);
              await push('🎓 选课请求捕获', `新增 ${arr.length - (routes._xkCapN || 0)} 条(共 ${arr.length})${hasPost ? ', **包含 POST 提交请求 — 选课引擎已可用!**' : ''}`).catch(() => {});
            }
            routes._xkCapN = arr.length;
          } catch { /* 选课页签不在, 忽略 */ }
          // 目标课程出现提醒 — 配置的课程名出现在选课页时推送(每课每天一次)
          if ((cfg.xkCourses || []).length) {
            try {
              const pageTxt = await cdpEvalInTab(URP_TAB, `document.body.innerText.slice(0,20000)`).catch(() => '');
              const xkDayS = new Date(now + 8 * 3600_000).toISOString().slice(0, 10);
              for (const cn of cfg.xkCourses) {
                if (!cn || !pageTxt.includes(cn)) continue;
                const key = 'xkc:' + xkDayS + ':' + cn;
                if (monitor.state.notified[key]) continue;
                monitor.state.notified[key] = 1;
                saveMState();
                addHistory('xk', '📚 选课目标出现: ' + cn);
                await push('📚 选课目标出现!', `**${cn}** 已出现在选课页\n> 快去教务选课页选择提交!`).catch(() => {});
              }
            } catch { /* 选课页不在 */ }
          }
        }
      }
    } catch { /* ignore */ }
  }
  // ⑩ 定时提醒 (按设置的时间点推送战况摘要)
  const times = cfg.notifyTimes || [];
  if (times.length) {
    const cur = new Date(now).toTimeString().slice(0, 5);
    for (const t of times) {
      const key = 'notify:' + t;
      if (cur === t && !monitor.state.notified[key]) {
        monitor.state.notified[key] = 1;
        saveMState();
        const liveN = list.filter((a) => a.bmzt !== 1 && !fullSet.has(a.id) && parseCn(a.bmkssj) <= now && parseCn(a.bmjssj) > now).length;
        const soonN = list.filter((a) => { const x = parseCn(a.bmkssj); return x && x > now && x < now + 86_400_000; }).length;
        const nextGrab = [...scheduledGrabs.values()].map((e) => e.act).sort((a, b) => parseCn(a.bmkssj) - parseCn(b.bmkssj))[0];
        let md = `**定时提醒**\n> 报名中: ${liveN} 场 | 24h 内开报: ${soonN} 场\n`;
        if (nextGrab) md += `> 下次开抢: ${nextGrab.hdmc} @ ${nextGrab.bmkssj}`;
        await push('⏰ 定时提醒', md);
      }
    }
  }
  // ⑪ 投稿截止提醒 (进行中的征稿, 截止前3天/1天)
  if (!monitor.state.lastMsCheck || now - monitor.state.lastMsCheck > 4 * 3600_000) {
    monitor.state.lastMsCheck = now;
    try {
      const r = await api('/rjyWgzj/listMine', { method: 'POST', body: { pageNum: 1, pageSize: 15 }, tk: token() });
      if (r.json?.code === 1) {
        for (const x of (r.json.data?.list || [])) {
          if (x.zjzt !== '进行中' || !x.jzrq) continue;
          const dl = parseCn(x.jzrq.slice(0, 10) + ' 23:59:59');
          if (!dl) continue;
          const days = Math.ceil((dl - now) / 86400_000);
          if (days > 3) continue;
          const key = 'ms:' + x.id + ':' + days;
          if (monitor.state.notified[key]) continue;
          monitor.state.notified[key] = 1;
          await push('✍ 投稿截止提醒', `**${x.wgzt}**\n> 类型: ${x.ztfl} | 学分: ${x.tgxf}\n> **${days <= 0 ? '今天截止!' : days + ' 天后截止'}** (${x.jzrq})\n> 记得按时提交作品!`, days <= 1);
          addHistory('remind', `✍ 投稿截止提醒: ${x.wgzt} (${days}天)`);
        }
      }
    } catch { /* ignore */ }
  }
  // ⑫ 一码通定时推送 (v33.0): 配置的 HH:MM 到点把最新二维码推到群里(现刷现用, 有时效)
  if (Array.isArray(cfg.qrPushTimes) && cfg.qrPushTimes.length) {
    const cur = new Date(now).toTimeString().slice(0, 5);
    for (const t of cfg.qrPushTimes) {
      const key = 'qrdone:' + new Date(now + 8 * 3600_000).toISOString().slice(0, 10) + ':' + t;
      if (cur === t && !monitor.state.notified[key]) {
        monitor.state.notified[key] = 1;
        saveMState();
        addHistory('sys', '🎫 一码通定时推送 (' + t + ')');
        await pushQr(t).catch(() => {});
      }
    }
  }
  monitor.state.knownIds = list.map((a) => a.id);
  saveMState();
  return list;
}
async function runGrabAt(act, entry) {
  const bmT = parseCn(act.bmkssj);
  // v31.6 (C): 抢跑 — 风暴提前起跑, 学校回「不在报名时间」由 notOpen 80ms 预热兜底,
  // 开门瞬间我们的包已在途/立即重发, 消除"第一发比对手晚一个 RTT"的先手劣势
  // v33.9 (P0-2): 300→2000ms (可配 grabEarlyMs) — 11-17 查寝场实测: 散弹 T-265ms 到达服务器已「名额已满」,
  // 真实开放点早于名义 bmkssj 至少 300ms; 学校对「报名未开始」零成本拒绝(剧本杀场 457 连发容忍实证),
  // 提前 2s 起跑 80ms 预热齐射完全覆盖早开窗口与慢窗口
  const EARLY = Math.max(300, Math.min(5000, Math.round(Number(cfg.grabEarlyMs) || 2000)));
  const serverNow = () => Date.now() + clockOffset;
  const wait = () => Math.max(0, bmT - EARLY - serverNow());
  let warmed = false;
  let hotPinged = false;
  // 长等待分段: 临近时重新校准时钟 + 连接预热 + 毫秒级对齐
  while (true) {
    const w = wait();
    if (w <= 0) break;
    if (w > 60_000) { await sleep(Math.min(w - 30_000, 120_000)); if (w > 90_000) await calibrateClock(); }
    else if (w > 12_000) { await sleep(w - 10_000); }
    else if (!warmed) {
      // 开抢前 ~14s: 连接预热 (完成 TCP+TLS 握手, 复用 keep-alive) + 账号组探测 + 精校时钟
      // v17.0 (P0-04): 账号组在这里构建, runGrab 只读缓存 — 开抢路径上零探测延迟
      // v33.9 (P0-1): 预热硬截止 bmT-4s — 学校慢窗口实测把请求挂死 4s+(独立基准测试 15 连发全超时),
      // 原来裸 await buildAcctCache/calibrateClock 最坏拖 30s 直接吃掉开枪窗口; 全部 race 截止, 最后 4s 只留给保温+自旋
      warmed = true;
      log(`🔥 连接预热: ${act.hdmc}`);
      const deadMs = Math.max(0, bmT - 4000 - Date.now());
      const raced = (p) => Promise.race([p.catch(() => {}), sleep(deadMs)]);
      await Promise.all([
        raced(api('/auth/info', { method: 'POST', body: '{}', timeoutMs: 3000 })),
        raced(api('/rjyHd/listActivity', { method: 'POST', body: { pageNum: 1, pageSize: 1 }, timeoutMs: 3000 })),
        raced(api('/rjyHd/listActivity', { method: 'POST', body: { pageNum: 1, pageSize: 1 }, timeoutMs: 3000 })),
        raced(buildAcctCache()),
        raced(calibrateClock()),
      ]);
    } else {
      // v33.7 (关键缺口): undici keep-alive 空闲 4s 就关连接 — 大预热到开枪时已凉,
      // 开枪瞬间重新握手(冷连接实测贵 ~100ms)。开枪前轻预热刷新连接, 保证齐射瞬间连接是热的
      if (!hotPinged && w <= 3000) {
        hotPinged = true;
        // v33.9 (P0-3): 保温条数对齐散弹规模 — 固定 4 条时 12 发散弹里 8 发现场握手(实测整轮 p50 149ms);
        // 全保温实测 p50 120ms。条数 = 散弹总发数 + 2 余量, 上限 32
        const DIRTY = Math.max(1, Math.min(12, Math.round(Number(cfg.grabDirtyShots) || 1)));
        const estAccts = 1 + (cfg.accounts || []).filter((a) => a.enabled !== false).length;
        const warmN = Math.min(32, Math.max(6, DIRTY * estAccts + 2));
        log(`🔥 连接保温: ${act.hdmc} (×${warmN})`);
        for (let i = 0; i < warmN; i++) api('/rjyHd/listActivity', { method: 'POST', body: { pageNum: 1, pageSize: 1 }, timeoutMs: 2500 }).catch(() => {});
      }
      await sleep(Math.min(w, 2_000));
    }
    if (entry.cancelled) break;
  }
  // 最后 <2s: 自旋对齐 (不阻塞事件循环)
  while (!entry.cancelled && bmT - EARLY - serverNow() > 0) {
    if (bmT - EARLY - serverNow() > 30) await new Promise((r) => setImmediate(r));
  }
  if (entry.cancelled) { log(`已取消预约: ${act.hdmc}`); scheduledGrabs.delete(act.id); return; }
  if (!monitor.running) { log(`监控已停止, 取消预约: ${act.hdmc}`); scheduledGrabs.delete(act.id); return; }
  monitor.state.notified[act.id + ':grab'] = 1;
  await runGrab(act);
  scheduledGrabs.delete(act.id);
}

function startMonitor() {
  if (monitor.running) return;
  monitor.running = true;
  calibrateClock();
  monitor.clockTimer = setInterval(() => calibrateClock(), 10 * 60_000);
  cleanNotified(); // v31.5 (P2-17): 启动即清一次过期通知 key, 之后每 6h 一次
  monitor.notifiedTimer = setInterval(cleanNotified, 6 * 3600_000);
  // 子账号登录态准备(后台进行, 不阻塞监控)
  if ((cfg.accounts || []).some((a) => a.enabled !== false)) {
    ensureSubAccountTokens().then((n) => { if (n) log(`多账号抢报就绪: 主账号 + ${n} 个子账号`); }).catch(() => {});
  }
  // v17.0 (P0-06): 子账号 token 30 分钟巡检续期 — 原来只在启动时准备一次, 监控跨夜后 token 全过期、
  // 抢报静默少号且无告警。巡检会避开抢报窗口(抢报运行中或 5 分钟内有预约时跳过)
  monitor.subTokTimer = setInterval(() => {
    (async () => {
      const list = (cfg.accounts || []).filter((a) => a.enabled !== false);
      if (!list.length) return;
      const now = Date.now() + clockOffset;
      const soonGrab = [...scheduledGrabs.values()].some((e) => { const t = parseCn(e.act.bmkssj); return t && t > now && t - now < 300_000; });
      if (grabActive > 0 || soonGrab) { log('⏳ 临近抢报/抢报运行中, 本轮子账号巡检跳过'); return; }
      const probes = await buildAcctCache();
      const bad = probes.filter((p) => !p.valid);
      if (!bad.length) return;
      log(`🔄 子账号巡检: ${bad.map((b) => b.zjh).join('、')} 登录态失效, 尝试重登...`);
      for (const b of bad) {
        const acc = cfg.accounts.find((a) => a.zjh === b.zjh);
        if (!acc) continue;
        const info = await loginSubAccount(acc).catch(() => null);
        if (info) log(`✅ 子账号 ${b.zjh} 重登成功 (${info.xm})`);
        else {
          log(`⚠️ 子账号 ${b.zjh} 重登失败`);
          await push('🔑 子账号登录失效', `**${acc.note || acc.zjh}** 的登录态已过期且自动重登失败, 下次抢报该账号将缺席。可到控制台「子账号」重新登录`).catch(() => {});
        }
      }
      await buildAcctCache();
    })().catch(() => {});
  }, 30 * 60_000);
  let first = !monitor.state.knownIds.length;
  // 启动摘要: 每次启动监控都推一份当前战况, 杜绝停机期间漏掉的提醒
  (async () => {
    try {
      await sleep(3500);
      const list = activitiesCache.length ? activitiesCache : await refreshActivities();
      const now = Date.now() + clockOffset;
      const T = (s) => parseCn(s);
      const live = list.filter((a) => a.bmzt !== 1 && !fullSet.has(a.id) && T(a.bmkssj) <= now && T(a.bmjssj) > now);
      const upcoming = list.filter((a) => a.bmzt !== 1 && !fullSet.has(a.id) && T(a.bmkssj) > now).sort((a, b) => T(a.bmkssj) - T(b.bmkssj)).slice(0, 5);
      let md = `**监控已启动**\n> 报名中: ${live.length} 场 | 即将开报: ${list.filter((a) => T(a.bmkssj) > now).length} 场\n`;
      if (live.length) md += '> **现在就能抢:**\n' + live.map((a) => `> - ${a.hdmc} (截止 ${a.bmjssj.slice(11)})`).join('\n') + '\n';
      if (upcoming.length) md += '> **即将开报:**\n' + upcoming.map((a) => `> - ${a.hdmc} @ ${a.bmkssj.slice(5)}`).join('\n');
      await push('📋 当前战况', md);
    } catch { /* ignore */ }
  })();
  const loop = async () => {
    while (monitor.running) {
      try { await monitorCycle(first); first = false; }
      catch (e) {
        const m = String(e.message || e);
        if (/失效|登录|token|401|unauthor/i.test(m) && !monitor.relogging) {
          monitor.relogging = true;
          log('检测到登录态可能失效:', m, '— 自动重新登录...');
          try {
            await autoLogin();
            await refreshActivities();
            addHistory('login', '🔑 监控中检测到 token 失效, 已自动重新登录');
            log('重登录完成, 监控继续');
          } catch (e2) { log('自动重登录失败:', e2.message, '(会继续尝试, 也可在网页点「一键重新登录」)'); }
          monitor.relogging = false;
        } else log('监控轮询出错:', m);
      }
      await sleep(Math.max(8, cfg.pollIntervalSec || 30) * 1000);
    }
  };
  loop();
  log(`监控已启动 (自动抢全部即将开报的活动${(cfg.grabTypes || []).length ? ', 类型: ' + cfg.grabTypes.join('/') : ''})`);
  push('🟢 监控已启动', `将实时推送新活动/报名提醒, 并自动抢**全部**即将开报的活动。`);
  pushMenu();
}
function stopMonitor() {
  monitor.running = false;
  if (monitor.clockTimer) { clearInterval(monitor.clockTimer); monitor.clockTimer = null; }
  if (monitor.subTokTimer) { clearInterval(monitor.subTokTimer); monitor.subTokTimer = null; }
  if (monitor.notifiedTimer) { clearInterval(monitor.notifiedTimer); monitor.notifiedTimer = null; }
  log('监控已停止');
}

// ---------- OCR ----------
const PY = 'C:/Users/WQ/.workbuddy/binaries/python/envs/default/Scripts/python.exe';
async function ocr(buf) {
  // ① 常驻 OCR 服务 (由 start-console.bat 拉起, 模型常驻内存, 与本进程环境无关)
  try {
    const r = await fetch('http://127.0.0.1:8898/ocr', { method: 'POST', body: buf, signal: AbortSignal.timeout(10000) });
    const t = (await r.text()).trim();
    if (t) return t;
  } catch {
    // sidecar 掉线: 自动拉起并等 3 秒再试一次
    if (ensureOcrSidecar('识别时发现掉线')) {
      await sleep(3000);
      try {
        const r2 = await fetch('http://127.0.0.1:8898/ocr', { method: 'POST', body: buf, signal: AbortSignal.timeout(15000) });
        const t2 = (await r2.text()).trim();
        if (t2) return t2;
      } catch { /* 仍失败 → 走回退 */ }
    }
  }
  const exe = fs.existsSync(PY) ? PY : 'python';
  let lastErr = '';
  for (let i = 0; i < 3; i++) {
    const r = spawnSync(exe, [path.join(__dirname, 'ocr.py')], { input: buf, timeout: 30000, encoding: 'utf8', windowsHide: true });
    if (r.status === 0 && (r.stdout || '').trim()) return r.stdout.trim();
    lastErr = 'status=' + r.status + ' stderr=' + String(r.stderr || '').slice(0, 100);
    const t = Date.now(); while (Date.now() - t < 1200);
  }
  throw new Error('OCR 失败(重试3次): ' + lastErr);
}
// v18.0 (B1/P1-5): hasOcr 加 TTL 缓存 + spawnSync 移出请求路径。
// 原来 /api/state(UI 每 3s 轮询)每次都探: sidecar 掉线时 20s fetch + 3×spawnSync(30s) 同步阻塞 ≈ 113s,
// 轮询连环排队把整个进程卡死。现在: 成功缓存 60s / 失败 10s; 健康检查超时 20s→3s;
// spawnSync 深度探测只在后台做, 期间直接返回 false 不阻塞任何请求
let ocrCache = { ts: 0, ok: null, pending: null };
function probeOcrBg() {
  const env = { ...process.env, CUDA_VISIBLE_DEVICES: '-1' };
  const r = spawnSync(fs.existsSync(PY) ? PY : 'python', ['-c', 'import ddddocr'], { timeout: 30000, windowsHide: true, env });
  const ok = r.status === 0;
  if (!ok) log('⚠️ OCR 深度探测失败: status=' + r.status + ' stderr=' + String(r.stderr || '').slice(0, 120));
  ocrCache = { ts: Date.now(), ok, pending: null };
  return ok;
}
async function hasOcr() {
  const ttl = ocrCache.ok ? 60_000 : 10_000;
  if (ocrCache.ok !== null && Date.now() - ocrCache.ts < ttl) return ocrCache.ok;
  if (!ocrCache.pending) {
    ocrCache.pending = (async () => {
      try {
        const r = await fetch('http://127.0.0.1:8898/ocr-ready', { signal: AbortSignal.timeout(3000) });
        if (r.ok) { ocrCache = { ts: Date.now(), ok: true, pending: null }; return true; }
      } catch { /* sidecar 未就绪 */ }
      // 后台深度探测(不阻塞本请求), 完成后更新缓存
      setTimeout(() => { try { probeOcrBg(); } catch { ocrCache = { ts: Date.now(), ok: false, pending: null }; } }, 0);
      ocrCache = { ts: Date.now(), ok: false, pending: null };
      return false;
    })();
  }
  return ocrCache.pending;
}

// ---------- CDP 浏览器自动登录 (P0-1: 全项目共用一个实例/一个端口, 靠页签区分系统) ----------
let chromeChild = null;
// v31.5 (P3-20): chromeMode 死代码已删 — 只写不读
async function cdpTargets(port) {
  try { return await (await fetch(`http://127.0.0.1:${port}/json`, { signal: AbortSignal.timeout(2000) })).json(); } catch { return null; }
}
// 检测运行中的实例是否 headless (通过 /json/version 的 UA: HeadlessChrome)
async function browserIsHeadless(port) {
  try {
    const v = await (await fetch(`http://127.0.0.1:${port}/json/version`, { signal: AbortSignal.timeout(2000) })).json();
    return /headless/i.test(v['User-Agent'] || '');
  } catch { return null; }
}
// 通过浏览器级 CDP 连接关闭实例 (用于关闭非本进程启动的浏览器)
async function cdpBrowserClose(port) {
  try {
    const v = await (await fetch(`http://127.0.0.1:${port}/json/version`, { signal: AbortSignal.timeout(2000) })).json();
    if (!v.webSocketDebuggerUrl) return false;
    const ws = new WebSocket(v.webSocketDebuggerUrl);
    await new Promise((res) => { ws.onopen = res; ws.onerror = res; });
    ws.send(JSON.stringify({ id: 1, method: 'Browser.close' }));
    await sleep(1000);
    try { ws.close(); } catch { /* ignore */ }
    return true;
  } catch { return false; }
}
// v31.5 (P1-08): eval 加 30s 超时 + ws 断开/出错时 reject 全部 pending —
// 页签卡死/导航中断时 Promise 永不落地会挂死登录流程并占着登录锁(90s 预算救不了 await 卡死)
// v31.6: pending 改存 {res, rej, timer} — 原来存的是 resolver 包装, failAll 调用实为 resolve(Error对象),
//        断连时 eval 不抛错而是拿到 Error 当结果; 现在断连/超时都真正 reject, 登录流程按"本次尝试失败"重试, 语义与注释一致
function cdpConnect(wsUrl) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl);
    const pending = new Map();
    let seq = 0;
    const failAll = (why) => { for (const p of pending.values()) { clearTimeout(p.timer); p.rej(new Error('CDP 连接中断(' + why + ')')); } pending.clear(); };
    ws.onopen = () => resolve({
      eval: async (expr, timeoutMs = 30000) => {
        const id = ++seq;
        ws.send(JSON.stringify({ id, method: 'Runtime.evaluate', params: { expression: expr, awaitPromise: true, returnByValue: true } }));
        return new Promise((res, rej) => {
          const timer = setTimeout(() => { pending.delete(id); rej(new Error('CDP eval 超时(' + timeoutMs / 1000 + 's)')); }, timeoutMs);
          pending.set(id, { res, rej, timer });
        });
      },
      close: () => ws.close(),
    });
    ws.onerror = (e) => { failAll('error'); reject(e); };
    ws.onclose = () => failAll('close');
    ws.onmessage = (ev) => { const m = JSON.parse(ev.data); if (m.id && pending.has(m.id)) { const p = pending.get(m.id); pending.delete(m.id); clearTimeout(p.timer); p.res(m); } };
  });
}
async function ensureCdpBrowser(port, headless, forceMode = false) {
  let t = await cdpTargets(port);
  if (t) {
    // forceMode: headless/headed 模式不匹配时重启切换; 只允许切换本进程启动的实例, 外部浏览器只复用不动
    const running = await browserIsHeadless(port);
    if (!forceMode || running === null || running === headless || !chromeChild) return t;
    log(`浏览器当前为${running ? 'headless' : 'headed'}模式, 切换为${headless ? 'headless' : 'headed'}...`);
    try { chromeChild.kill(); } catch { /* ignore */ } chromeChild = null;
    await sleep(1500);
    t = null;
  }
  const exes = ['C:/Program Files/Google/Chrome/Application/chrome.exe', 'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe', 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'];
  const exe = exes.find((p) => fs.existsSync(p));
  if (!exe) throw new Error('未找到 Chrome/Edge');
  const args = [`--remote-debugging-port=${port}`, `--user-data-dir=${F.profile}`, '--no-first-run', '--no-default-browser-check', '--window-size=430,860', STU + '#/mainPages/login?userType=2'];
  if (headless) args.splice(1, 0, '--headless=new', '--hide-scrollbars', '--user-agent=Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/155.0.0.0 Safari/537.36');
  chromeChild = spawn(exe, args, { stdio: 'ignore' });
  for (let i = 0; i < 40; i++) {
    await sleep(500);
    t = await cdpTargets(port);
    if (t) return t;
  }
  throw new Error('浏览器启动超时');
}
// v31.5 (P1-11): 等锁上限 60s — 不再无限等待(与 runGrab 的 3s 短等互补, 这里是给"调用方确实要等结果"的场景兜底)
async function autoLogin() {
  if (flowBusy) {
    const t0 = Date.now();
    while (flowBusy && Date.now() - t0 < 60_000) await sleep(500);
    const info = await whoami();
    if (info) return info;
    throw new Error('登录进行中(等待锁 60s 超时), 请稍后重试');
  }
  return withLoginFlow(autoLoginInner);
}
async function autoLoginInner() {
  // v31.5 (P1-11): 总预算 180s — headless→headed 两轮兜底也不能无限占锁
  const BUDGET = Date.now() + 180_000;
  const left = () => BUDGET - Date.now();
  if (Date.now() < headedMode) throw new Error('用户手动登录模式中');
  const acc = readJson(F.account, null);
  if (acc) acc.mm = decryptSecret(acc.mm); // v19.0: DPAPI 解密
  if (!acc?.zjh || !acc?.mm) throw new Error('尚未配置学号密码, 请在「账号」里填写');
  log('全自动登录启动 (浏览器 + 本地验证码识别, 总预算 180s)...');
  let headless = true;
  for (const mode of ['headless', 'headed']) {
    if (left() < 20_000) { log('登录预算不足, 跳过 ' + mode + ' 轮'); break; }
    try {
      const info = await autoLoginOnce(CDP_PORT, acc, headless, mode === 'headed');
      if (info) return info;
      log(mode + ' 模式未成功, 切换模式重试...');
    } catch (e) { log(mode + ' 模式出错:', e.message); }
    headless = false;
  }
  if (left() <= 0) throw new Error('登录总预算 180s 耗尽');
  throw new Error('多次尝试后仍未登录成功');
}
async function autoLoginOnce(PORT_CDP, acc, headless, forceMode = false) {
  const targets = await ensureCdpBrowser(PORT_CDP, headless, forceMode);
  let page = targets.find((x) => x.type === 'page' && /xg\.tjise\.edu\.cn/.test(x.url));
  // 浏览器被其他系统(IDaaS等)先占用时没有学工页签: 补开一个再连, 否则 eval 打在 undefined 上
  if (!page) {
    await fetch(`http://127.0.0.1:${PORT_CDP}/json/new?` + encodeURIComponent('https://xg.tjise.edu.cn/stu/'), { method: 'PUT' }).catch(() => {});
    await sleep(5000);
    page = ((await cdpTargets(PORT_CDP)) || []).find((x) => x.type === 'page' && /xg\.tjise\.edu\.cn/.test(x.url));
  }
  if (!page) throw new Error('无法打开学工页面');
  const cdp = await cdpConnect(page.webSocketDebuggerUrl);
  // 页签引导链: 清过期 token → 导航登录页 → 关『身份验证失败』弹窗 → 点『本校学生在线登录』→ 等表单就绪
  try {
    await cdp.eval(`(async()=>{
      try{localStorage.removeItem('xgUniToken')}catch(e){};
      if(!/#\/mainPages\/login/.test(location.href)){location.href=${JSON.stringify(STU + '#/mainPages/login?userType=2')};await new Promise(r=>setTimeout(r,3000))}
      for(let w=0;w<12;w++){
        await new Promise(r=>setTimeout(r,900));
        const reBtn=[...document.querySelectorAll('uni-button,button,a,div')].filter(e=>e.offsetParent!==null&&/重新登录/.test(e.innerText||'')&&e.innerText.trim().length<10).pop();
        if(reBtn){reBtn.click();await new Promise(r=>setTimeout(r,1200))}
        const stuBtn=[...document.querySelectorAll('uni-button,button,a,div')].filter(e=>e.offsetParent!==null&&/本校学生在线登录/.test(e.innerText||'')).sort((a,b)=>a.innerText.length-b.innerText.length)[0];
        if(stuBtn){
          // uni-app 的卡片需要真实坐标事件序列, 合成 .click() 无效
          const r=stuBtn.getBoundingClientRect();
          const cx=r.x+r.width/2, cy=r.y+r.height/2;
          const el=document.elementFromPoint(cx,cy)||stuBtn;
          const o={bubbles:true,cancelable:true,clientX:cx,clientY:cy,view:window,detail:1};
          el.dispatchEvent(new MouseEvent('mousedown',o));
          el.dispatchEvent(new MouseEvent('mouseup',o));
          el.dispatchEvent(new MouseEvent('click',o));
          stuBtn.dispatchEvent(new MouseEvent('click',o));
          await new Promise(r=>setTimeout(r,3000));
        }
        const ins=[...document.querySelectorAll('input')].filter(i=>i.offsetParent!==null).length;
        if(ins>=3)break;
      }
      return 'ready';
    })()`);
    await sleep(13000);
  } catch { /* ignore */ }
  try {
    for (let attempt = 1; attempt <= 6; attempt++) {
      let st = null;
      for (let i = 0; i < 20; i++) {
        const r = await cdp.eval(`JSON.stringify((()=>{
          const is=[...document.querySelectorAll('input.uni-input-input')];
          const img=[...document.querySelectorAll('img')].filter(e=>e.src&&e.src.startsWith('data:image/png')&&e.src.length>2000&&e.width>=e.height*1.8).pop();
          return {url:location.href,n:is.length,cap:img?img.src:'',token:localStorage.getItem('xgUniToken')||''};
        })())`);
        st = JSON.parse(r?.result?.result?.value || '{}');
        if (st.token) {
          const info = await whoami(st.token);
          if (info && info.xh === acc.zjh) {
            // v20.0 修复: 浏览器里已有本人有效登录态时, 原来直接 return 不落盘, 重启后 token 文件仍是旧的
            try { if (token() !== st.token) { fs.writeFileSync(F.token, st.token); log('✅ 已把浏览器中的有效 token 写回文件'); } } catch { /* ignore */ }
            log('已有有效登录态, 直接取到 token (学号 ' + info.xh + ')'); return info;
          }
          if (info) {
            // 页面里是别的账号(如子账号)的登录态: 清掉再登主账号, 否则表单提交会一直失败
            log(`检测到其他账号(${info.xh})登录态, 清除后为主账号 ${acc.zjh} 重新登录`);
            await cdp.eval(`localStorage.removeItem('xgUniToken');location.reload();`);
            await sleep(4000);
            continue;
          }
        }
        if (st.url.includes('login') && st.n >= 3 && st.cap) break;
        await sleep(700);
      }
      if (!st || !st.cap) { log(`第${attempt}次: 表单未就绪, 重试`); continue; }
      const code = (await ocr(Buffer.from(st.cap.split(',')[1], 'base64'))).toUpperCase();
      log(`第${attempt}次尝试: 验证码识别 = ${code[0] || '*'}**${code.slice(-1)}`); // v31.5 (P0-4): 脱敏
      await cdp.eval(`(()=>{
        const set=(inp,val)=>{const s=Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype,'value').set;s.call(inp,val);inp.dispatchEvent(new Event('input',{bubbles:true}));inp.dispatchEvent(new Event('change',{bubbles:true}))};
        const is=[...document.querySelectorAll('input.uni-input-input')];
        set(is[0],${JSON.stringify(acc.zjh)});set(is[1],${JSON.stringify(acc.mm)});set(is[2],${JSON.stringify(code)});
        if(!window.__cbTicked){const cb=document.querySelector('.uni-checkbox-input');if(cb){cb.click();window.__cbTicked=true}}
        const btn=[...document.querySelectorAll('uni-button')].find(e=>e.innerText.includes('登录'));if(btn)btn.click();
        return 'ok';
      })()`);
      for (let i = 0; i < 10; i++) {
        await sleep(800);
        const r = await cdp.eval(`JSON.stringify({url:location.href,token:localStorage.getItem('xgUniToken')||'',tail:document.body.innerText.slice(-100)})`);
        const o = JSON.parse(r?.result?.result?.value || '{}');
        if (o.token) {
          const info = await whoami(o.token);
          if (info) {
            fs.writeFileSync(F.token, o.token);
            log('✅ 全自动登录成功 (学号 ' + info.xh + ' ' + (info.xm || '') + '), token 已更新');
            addHistory('login', `🔑 全自动登录成功 (${info.xh} ${info.xm || ''})`);
            return info;
          }
        }
        if (/验证码|密码|账号|勾选|失败|错误/.test(o.tail || '') && i >= 4) { log('  页面提示:', (o.tail || '').replace(/\n/g, ' ').slice(-60)); break; }
      }
      await cdp.eval(`(()=>{const c=document.querySelector('img[src^=\"data:image/png\"]');if(c)c.click();return 1})()`);
      const oldCap = st.cap;
      for (let i = 0; i < 10; i++) {
        await sleep(400);
        const r = await cdp.eval(`JSON.stringify((()=>{const img=[...document.querySelectorAll('img')].filter(e=>e.src&&e.src.startsWith('data:image/png')&&e.src.length>2000&&e.width>=e.height*1.8).pop();return img?img.src:''})())`);
        const nv = JSON.parse(r?.result?.result?.value || '""');
        if (nv && nv !== oldCap) break;
      }
    }
    return null;
  } finally {
    cdp.close();
    if (chromeChild) { try { spawnSync('taskkill', ['/PID', String(chromeChild.pid), '/T', '/F'], { stdio: 'ignore' }); } catch { /* ignore */ } chromeChild = null; }
  }
}

// ---------- HTTP ----------
let activitiesCache = [];
async function refreshActivities() {
  try {
    const list = await listActivities();
    // v18.0 (A4): 入口清洗 — 学校返回的活动名/类型/地点可能携带富文本, 统一去标签
    for (const a of list) { a.hdmc = stripTags(a.hdmc); a.hdlx = stripTags(a.hdlx); a.hddd = stripTags(a.hddd); }
    activitiesCache = list;
    // v24.1: 活动列表刷新后统计缓存立即失效 — 避免重启登录回填期间手机页成绩单大数字停留在 0
    try { if (routes._stats) routes._stats = null; } catch { /* 模块初始化早期 routes 尚未就绪 */ }
  } catch { /* ignore */ }
  return activitiesCache;
}
const routes = {
  'GET /api/state': async () => {
    const info = await whoamiCached(); // v31.5 (P2-19): 10s 缓存
    activitiesCache.filter((a) => !detailCache.has(a.id)).slice(0, 10).forEach((a) => { getDetail(a.id).catch(() => {}); });
    buildActNumbers(); // v32.0: 编号快抢 — 每次刷新重建 #N 映射
    const noOf = new Map([...actNoMap].map(([n, id]) => [id, n]));
    const acts = activitiesCache.map((a) => {
      const det = detailCache.get(a.id);
      const sch = scheduledGrabs.get(a.id);
      return {
        id: a.id, hdmc: a.hdmc, hdlx: a.hdlx, hddd: a.hddd,
        bmkssj: a.bmkssj, bmjssj: a.bmjssj, hdkssj: a.hdkssj, hdjssj: a.hdjssj || det?.hdjssj || null, bmzt: a.bmzt,
        cap: det?.cap ?? null, xf: det?.xf ?? null, zb: det?.zb ?? null,
        no: noOf.get(a.id) || null, // v32.0: 编号快抢
        full: fullSet.has(a.id),
        grab: grabStatus[a.id] || null,
        scheduled: !!(sch && !sch.cancelled),
      };
    });
    const scheduledList = [...scheduledGrabs.entries()].filter(([, e]) => !e.cancelled).map(([id, e]) => ({ id, hdmc: e.act.hdmc, bmkssj: e.act.bmkssj, hdlx: e.act.hdlx, hdjssj: e.act.hdjssj || null }));
    // v22.1: 学校列表分页可能漏掉已预约的活动 — 把预约里的补进来, 保证时刻表/倒计时/冲突检测看得到它
    const actIds = new Set(acts.map((a) => a.id));
    for (const [id, e] of scheduledGrabs.entries()) {
      if (e.cancelled || actIds.has(id) || !e.act) continue;
      const a = e.act;
      acts.push({
        id, hdmc: a.hdmc, hdlx: a.hdlx || '预约活动', hddd: a.hddd || '',
        bmkssj: a.bmkssj, bmjssj: a.bmjssj || null, hdkssj: a.hdkssj || a.bmkssj, hdjssj: a.hdjssj || null, bmzt: a.bmzt || 0,
        cap: a.cap ?? null, xf: a.xf ?? null, zb: a.zb ?? null,
        full: false, grab: grabStatus[id] || null, scheduled: true,
      });
    }
    const types = [...new Set(activitiesCache.map((a) => a.hdlx))];
    // 统计 (60s 缓存)
    if (!routes._stats || Date.now() - routes._stats.ts > 60_000) {
      const enrolled = activitiesCache.filter((a) => a.bmzt === 1);
      let xf = 0;
      for (const a of enrolled) { const d = detailCache.get(a.id); if (d?.xf) xf += +d.xf || 0; }
      const s = await getStats();
      routes._stats = { ts: Date.now(), enrolledCount: enrolled.length, credits: xf, cycs: s?.cycs ?? null };
    }
    return {
      ok: true,
      bootId: BOOT_ID,
      user: info ? { xh: info.xh, xm: info.xm, bj: info.bj, xy: info.xy } : null,
      hasAccount: !!readJson(F.account, null)?.zjh,
      ocrReady: await hasOcr(),
      config: maskCfg(cfg),
      consoleUrl: lanUrl(),
      monitor: { running: monitor.running, known: monitor.state.knownIds.length, scheduled: scheduledGrabs.size },
      feishuBot: { started: larkStarted, configured: !!(cfg.feishuAppId && cfg.feishuAppSecret), tokenDenied: feishuTokenDenied },
      clock: { offsetMs: clockOffset, ok: !!clockCalibratedAt, at: clockCalibratedAt }, // v20.0: 顶栏时钟校准徽标
      wsOk: WS_OK, // v31.5 (P3-16): 顶栏黄牌提示 — Node 版本过低没有内置 WebSocket 时统一认证/课表不可用
      activities: acts, scheduledList, types,
      // v31.3: 工作台多账号卡片 — 子账号就绪状态(后台探测缓存, 不阻塞) + 全部配置(含停用)
      subs: { ready: acctCache.accts || [], raw: (cfg.accounts || []).map((a) => ({ zjh: a.zjh, note: a.note || '', enabled: a.enabled !== false })) },
      stats: routes._stats,
      history: history.slice(-30),
      logs: logs.slice(-150),
      smsPending: !!smsWaiter,
    };
  },
  'POST /api/sms-code': async (b) => {
    const c = String(b.code || '').trim().replace(/[\uFF10-\uFF19]/g, (d) => String.fromCharCode(d.charCodeAt(0) - 65248)).replace(/[^0-9A-Za-z]/g, '');
    if (!/^[0-9A-Za-z]{4,8}$/.test(c)) return { ok: false, error: '请输入短信里的 4-8 位验证码' };
    if (!smsWaiter) return { ok: false, error: '当前没有等待验证码的登录任务' };
    const w = smsWaiter; smsWaiter = null; w(c);
    return { ok: true, msg: '已提交, 正在完成登录...' };
  },
  'POST /api/idaas-headed': async () => {
    headedMode = Date.now() + 15 * 60_000;
    idaasBusy = false; smsWaiter = null; // 重置卡住的自动登录流程
    // 等进行中的登录流程收尾(最多10s), 避免杀浏览器时打断它
    for (let i = 0; i < 20 && flowBusy; i++) await sleep(500);
    let t = await cdpTargets(CDP_PORT);
    const runningHeadless = t ? await browserIsHeadless(CDP_PORT) : null;
    // P0-1: 已有实例若是 headless(被自动流程拉起)必须换成可见的, 否则"弹出可见浏览器"用户什么都看不到
    if (t && runningHeadless !== false) {
      if (chromeChild) { try { chromeChild.kill(); } catch { /* ignore */ } chromeChild = null; }
      else await cdpBrowserClose(CDP_PORT);
      await sleep(1500);
      t = null;
    }
    if (!t) {
      const exes = ['C:/Program Files/Google/Chrome/Application/chrome.exe', 'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe', 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', 'C:/Program Files/Microsoft/Edge/Application/msedge.exe'];
      const exe = exes.find((p) => fs.existsSync(p));
      if (!exe) return { ok: false, error: '未找到 Chrome/Edge' };
      const args = ['--remote-debugging-port=' + CDP_PORT, '--user-data-dir=' + F.profile, '--no-first-run', '--no-default-browser-check', IDAAS_LOGIN_URL];
      const { spawn } = await import('child_process');
      chromeChild = spawn(exe, args, { stdio: 'ignore' });
    } else {
      const idaas = t.find((x) => x.type === 'page' && String(x.url).includes('idaas'));
      const tgt = idaas || t.find((x) => x.type === 'page');
      if (tgt) await fetch('http://127.0.0.1:' + CDP_PORT + '/json/new?' + encodeURIComponent(IDAAS_LOGIN_URL), { method: 'PUT' }).catch(() => {});
    }
    await sleep(4000);
    return { ok: true, msg: '已在屏幕上弹出可见浏览器, 请直接在该窗口完成登录(含短信验证码), 15 分钟内自动登录暂停' };
  },
  'POST /api/push-menu': async () => ({ ok: await pushMenu() }),
  'GET /api/precheck': async () => {
    const checks = [];
    const info = await whoami();
    checks.push({ name: '登录状态', ok: !!info, info: info ? info.xh + ' ' + info.xm : '❌ 无效, 请点「一键重新登录」' });
    checks.push({ name: '监控运行', ok: monitor.running, info: monitor.running ? '运行中' : '⛔ 已停止, 请点「启动监控」' });
    const _ocrOk = await hasOcr();
    checks.push({ name: '验证码识别', ok: _ocrOk, info: _ocrOk ? '可用' : '未安装 ddddocr' });
    checks.push({ name: '推送通道', ok: !!(cfg.webhookUrl && !cfg.webhookUrl.includes('在这里粘贴')), info: cfg.webhookUrl ? cfg.webhookType : '未配置 webhook' });
    const off = Math.abs(clockOffset);
    checks.push({ name: '时钟校准', ok: off < 5000, info: `偏差 ${clockOffset}ms` + (off >= 5000 ? ' (过大, 将在下次校准)' : '') });
    // 未来24h内可抢活动是否全部已预约
    const now = Date.now() + clockOffset;
    const list = activitiesCache.length ? activitiesCache : await refreshActivities().catch(() => []);
    const upcoming = list.filter((a) => { const t = parseCn(a.bmkssj); return t && t > now && t < now + 86_400_000 && shouldGrab(a); });
    const missing = upcoming.filter((a) => !scheduledGrabs.has(a.id) && !['success', 'running'].includes(grabStatus[a.id]?.state || ''));
    checks.push({ name: '未来24h抢报覆盖', ok: missing.length === 0, info: missing.length ? '❌ 未预约: ' + missing.map((a) => a.hdmc).join('、') : upcoming.length ? `✅ ${upcoming.length} 场已全部预约` : '24h 内暂无开报活动' });
    const next = [...scheduledGrabs.values()].map((e) => parseCn(e.act.bmkssj)).filter(Boolean).sort((a, b) => a - b)[0];
    return {
      ok: true, allOk: checks.every((c) => c.ok),
      checks,
      nextGrab: next ? { time: new Date(next).toTimeString().slice(0, 8), left: Math.round((next - now) / 60000) } : null,
      sleepWarn: next ? '⚠️ 请确保开抢时间点电脑处于唤醒状态(设置电源→睡眠=从不)' : '',
    };
  },
  // ---------- 教务(URP) 课表 ----------
  'GET /api/urp/progress': async () => {
    try {
      const raw = await cdpEvalInTab(URP_TAB, `(async()=>{
        try{
          const r=await fetch('/student/integratedQuery/planCompletion/index?mobile=false',{credentials:'include'});
          const html=await r.text();
          const doc=new DOMParser().parseFromString(html,'text/html');
          const t=(doc.body.innerText||'').replace(/\\s+/g,' ');
          const num=(re)=>{const m=t.match(re);return m?parseFloat(m[1]):null};
          const plans=[...doc.querySelectorAll('.tab-pane, .panel, table')].length;
          return JSON.stringify({ok:true,
            totalCourses:num(/([\\d.]+)\\s*总门数/), totalUnits:num(/([\\d.]+)\\s*总学分/), totalHours:num(/([\\d.]+)\\s*总课时/),
            studied:num(/([\\d.]+)\\s*方案内修读课程门数/), passRate:num(/([\\d.]+)%/),
            text:t.slice(0,400)});
        }catch(e){return JSON.stringify({ok:false,error:String(e.message||e)})}
      })()`);
      return JSON.parse(raw || '{}');
    } catch (e) { return { ok: false, error: e.message }; }
  },
  // ---------- 统一认证 / 教务(URP) ----------
  'GET /api/idaas/status': async () => {
    try {
      const tabs = await cdpTargets(CDP_PORT);
      const t = (tabs || []).find((x) => x.type === 'page' && String(x.url).includes('idaas.webvpn.tjise.edu.cn'));
      if (!t) return { ok: true, loggedIn: false, tab: false, configured: !!(cfg.idaasUser && cfg.idaasPwd) };
      const st = JSON.parse(await cdpEvalOnTarget(t, `JSON.stringify({url:location.href,txt:document.body.innerText.slice(0,200)})`));
      const loggedIn = /enduser/.test(st.url || '') && !/账号登录/.test(st.txt || '');
      return { ok: true, loggedIn, tab: true, configured: !!(cfg.idaasUser && cfg.idaasPwd), url: st.url };
    } catch (e) { return { ok: false, error: e.message }; }
  },
  'POST /api/idaas/login': async () => {
    try { const r = await idaasLoginFlowLocked(); return { ok: true, ...r }; }
    catch (e) { return { ok: false, error: e.message }; }
  },
  'GET /api/urp/timetable': async (b, q) => {
    const week = q.get('week');
    // v33.4: 当前周三层兜底 — ①学期第一周日期推算(termStart, 最可靠) ②上次抓到的周次+天数推算 ③页面文本轮询(urpTimetableExpr 内)
    const fbWeek = (() => {
      if (cfg.termStart) {
        const t0 = parseCn(cfg.termStart + ' 00:00:00');
        if (t0) { const wk = Math.floor((Date.now() + clockOffset - t0) / 604800000) + 1; if (wk >= 1 && wk <= 30) return wk; }
      }
      const m = monitor.state.urpCurWeek;
      if (!m || !m.week) return null;
      return Math.min(30, m.week + Math.floor((Date.now() - m.ts) / 86400000));
    })();
    const run = async () => {
      const raw = await cdpEvalInTab(URP_TAB, urpTimetableExpr(week, week ? null : fbWeek));
      let j = null;
      try { j = JSON.parse(raw); } catch { return { ok: false, error: '教务页面返回异常' }; }
      return j;
    };
    try {
      let j = await run();
      // 会话失效时自动用账号密码重登一次(无需短信)
      if (!j.ok && j.needLogin && cfg.idaasUser && cfg.idaasPwd) {
        log('教务会话失效, 尝试统一认证自动重登...');
        await idaasLoginFlowLocked().catch((e) => log('自动重登失败:', e.message));
        j = await run().catch(() => j);
      }
      if (j.ok) { routes._urpWeek = j.currentWeek; j.sectionTimes = SECTION_TIMES; }
      // v33.4: 记忆真实当前周(页面轮询抓到的才可信), 变化才落盘
      if (j.ok && j.currentWeek) {
        const m = monitor.state.urpCurWeek;
        if (!m || m.week !== j.currentWeek) { monitor.state.urpCurWeek = { week: j.currentWeek, ts: Date.now() }; saveMState(); }
        else m.ts = Date.now();
      }
      return j;
    } catch (e) { return { ok: false, needBrowser: true, error: e.message }; }
  },
  // ---------- 一码通 / 课表 / 宣讲会 / 勤工岗位 ----------
  // ---------- 投稿记录 ----------
  'GET /api/manuscripts': async () => {
    const r = await api('/rjyWgzj/listMine', { method: 'POST', body: { pageNum: 1, pageSize: 15 }, tk: token() });
    if (r.json?.code !== 1) return { ok: false, error: '投稿数据拉取失败' };
    const list = (r.json.data?.list || []).map((x) => ({
      id: x.id, title: x.wgzt, type: x.ztfl, credit: x.tgxf, promise: x.cnxf,
      deadline: x.jzrq, status: x.zjzt,
    }));
    return { ok: true, list };
  },
  'GET /api/venues': async () => {
    const me = (await whoami())?.xh || '';
    const r = await api('/stu/cdyy/listYy', { method: 'POST', body: { pageSize: 100, pageNum: 1, shzt: '', cdhfqk: '', syzt: null, search: '', cdId: '', sysj: [], sykssj: '', syjssj: '' }, tk: token() });
    if (r.json?.code !== 1) return { ok: false, error: '场地预约数据拉取失败' };
    const mine = (r.json.data?.list || []).filter((x) => x.sqrGh === me);
    return { ok: true, list: mine.map((x) => ({ id: x.id, cdmc: x.cdmc, kssj: x.hdkssj, jssj: x.hdjssj, shzt: x.shzt, time: x.createTime })) };
  },
  'GET /api/qrcode': async () => {
    try {
      const r = await api('/scholarXs/getQrCode', { method: 'POST', body: {}, tk: token() });
      if (r.json?.code === 1 && r.json.data) {
        const req = createRequire(import.meta.url);
        let dataUrl = '';
        try {
          const QR = req(path.join(__dirname, 'node_modules/qrcode'));
          dataUrl = await QR.toDataURL(r.json.data, { width: 220, margin: 1 });
        } catch { /* 退化返回原始内容 */ }
        return { ok: true, data: r.json.data, dataUrl, ts: Date.now() };
      }
      return { ok: false, error: r.json?.message || '获取失败' };
    } catch (e) { return { ok: false, error: e.message }; }
  },
  'GET /api/timetable': async (b, q) => {
    const week = q.get('week') ? new Date(q.get('week')) : new Date();
    const day = (week.getDay() + 6) % 7; // 周一为0
    const start = new Date(week); start.setDate(start.getDate() - day); start.setHours(0, 0, 0, 0);
    const end = new Date(start); end.setDate(end.getDate() + 6); end.setHours(23, 59, 59);
    const fmt = (d) => d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
    const r = await api('/jyJyzdXxkc/kbList', { method: 'POST', body: { kssj: fmt(start), jssj: fmt(end) }, tk: token() });
    return { ok: r.json?.code === 1, start: fmt(start), end: fmt(end), list: r.json?.data || [] };
  },
  'GET /api/xjh': async () => {
    const r = await api('/jyXjh/list', { method: 'POST', body: { pageNum: 1, pageSize: 20 }, tk: token() });
    if (r.json?.code !== 1) return { ok: false, error: '宣讲会拉取失败' };
    const now = Date.now();
    const list = (r.json.data?.list || [])
      .map((x) => ({ id: x.xjhId, title: x.xjzt, place: x.xjdd, start: x.xjkssj, end: x.xjjssj }))
      .filter((x) => x.start && !/^\d$/.test(x.title || ''))
      .sort((a, b) => (a.start > b.start ? -1 : 1));
    return { ok: true, count: r.json.data?.count ?? list.length, upcoming: list.filter((x) => parseCn(x.start + ':00') > now).slice(0, 8), past: list.filter((x) => parseCn(x.start + ':00') <= now).slice(0, 5) };
  },
  'GET /api/jobs': async () => {
    const r = await api('/stu/stuSupportJob/getMyList?pageNum=1&pageSize=20', { tk: token() });
    if (r.json?.code !== 1) return { ok: false, error: '岗位数据拉取失败' };
    const rows = (r.json.data?.list || r.json.data || []);
    const list = Array.isArray(rows) ? rows : [];
    return { ok: true, list: list.map((x) => ({ gwmc: x.gwmc || x.gwmcName || x.gwdj || '', gznr: x.gznr || x.gzap || '', time: x.kssj || x.tjsj || '', zt: x.sqzt || x.zt || '' })) };
  },
  // ---------- 工资单 / 消息中心 / 宿舍考勤 ----------
  'GET /api/payrollTrend': async () => {
    if (routes._trend && Date.now() - routes._trend.ts < 10 * 60_000) return routes._trend.data;
    try {
      const months = (await api('/rjyXngzd/getMonthList', { tk: token() })).json?.data || [];
      const trend = [];
      for (const m of months.slice(0, 12)) {
        try {
          const r = await api('/rjyXngzd/getMonth', { method: 'POST', body: { month: m }, tk: token() });
          if (r.json?.code === 1 && r.json.data) trend.push({ month: m, sfgz: parseFloat(r.json.data.sfgz) || 0, jbgz: parseFloat(r.json.data.jbgz) || 0 });
        } catch { /* skip */ }
      }
      trend.reverse();
      routes._trend = { ts: Date.now(), data: { ok: true, trend } };
      return routes._trend.data;
    } catch (e) { return { ok: false, error: e.message }; }
  },
  'GET /api/payroll': async (b, q) => {
    const months = (await api('/rjyXngzd/getMonthList', { tk: token() })).json?.data || [];
    const month = q.get('month') || months[0] || new Date().toISOString().slice(0, 7);
    const r = await api('/rjyXngzd/getMonth', { method: 'POST', body: { month }, tk: token() });
    const d = r.json?.code === 1 ? r.json.data : null;
    return {
      ok: true, months, month,
      detail: d ? {
        sfgz: d.sfgz, jbgz: d.jbgz, gzjx: d.gzjx, wxyj: d.wxyj, qqj: d.qqj, psbx: d.psbx, sxkk: d.sxkk,
        xm: d.xm, gsmc: d.gsmc, xzb: d.xzb,
      } : null,
    };
  },
  'GET /api/messages': async () => {
    const r = await api('/mc/mcMsg/mine?pageNum=1&pageSize=30', { tk: token() });
    if (r.json?.code !== 1) return { ok: false, error: '消息拉取失败' };
    const txtOf = (v) => (typeof v === 'string' ? v : (v && v.text) || '');
    const list = (r.json.data?.list || []).map((m) => ({
      id: m.id,
      title: stripTags((m.textCard && m.textCard.title) || txtOf(m.text).slice(0, 60) || (m.title || '(消息)')).slice(0, 80),
      desc: stripTags((m.textCard && m.textCard.desc) || '').slice(0, 200),
      url: (m.textCard && m.textCard.url) || '',
      read: m.readFlag === 1,
      ts: m.createTime || 0,
      time: m.createTime ? new Date(m.createTime).toTimeString().slice(0, 5) + ' ' + new Date(m.createTime).toISOString().slice(5, 10) : '',
    })).sort((a, b) => b.ts - a.ts); // 最新消息排在最上面
    return { ok: true, count: r.json.data?.count ?? list.length, unread: list.filter((x) => !x.read).length, list };
  },
  // 消息详情: 用 CDP 浏览器(已登录)打开消息链接, 内嵌渲染详情与附件 — 免跳转登录
  'GET /api/messages/detail': async (b, q) => {
    const id = q.get('id') || '';
    const url = q.get('url') || '';
    if (!url || !/^https:\/\//.test(url)) return { ok: false, error: '该消息没有可打开的详情链接' };
    if (msgDetailCache.has(id)) return { ok: true, cached: true, ...msgDetailCache.get(id) };
    // ① 首选: 通知详情有直连 API(/stu/stuNotice/info/{id}), 无需打开页面、无一次性链接问题、秒回
    const idMatch = url.match(/[?&]id=([0-9A-Za-z]+)/);
    if (idMatch) {
      try {
        const r2 = await api('/stu/stuNotice/info/' + idMatch[1], { tk: token() });
        if (r2.json?.code === 1) {
          const d = r2.json.data || {};
          const html = String(d.tznr || '').replace(/<script[\s\S]*?<\/script>/gi, '');
          if (/未找到该数据|数据已删除/.test(html)) throw new Error('该通知数据已在服务器端删除');
          const atts = [];
          for (const mm of html.matchAll(/<a[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi)) {
            const h = mm[1], n = mm[2].replace(/<[^>]+>/g, '').trim();
            if (/downloadFile|dms\/file|fileServer|\/file\/|attachment|\.(doc|docx|pdf|xls|xlsx|ppt|pptx|zip|rar|jpg|png)(\?|$)/i.test(h)) {
              atts.push({ name: (n || '附件').slice(0, 70), href: h });
            }
          }
          const fbsj = d.fbsj ? (() => { const t = new Date(Number(d.fbsj) || d.fbsj); return t.toTimeString().slice(0, 5) + ' ' + t.toISOString().slice(5, 10); })() : '';
          // v18.0 (A4): 附件提取用完整 html(能抓 a href), 页面渲染用净化后的白名单子集
          const out = { html: sanitizeNoticeHtml(html), text: stripTags(d.bt) + '\n' + html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim(), attachments: atts, pageUrl: url, fbr: stripTags(d.fbr), fbsj };
          msgDetailCache.set(id, out);
          saveMsgDetail();
          return { ok: true, html: out.html, ...out };
        }
      } catch (e) { if (String(e.message).includes('一次性') || String(e.message).includes('已删除')) return { ok: false, error: e.message }; }
      // API 不适用(非通知类消息) → 走 CDP 页面提取
    }
    // ② 回退: CDP 页面渲染提取 (适用于文稿征集等无直连 API 的消息)
    const r = await withLoginFlow(async () => {
      const targets = await ensureCdpBrowser(CDP_PORT, true);
      let page = targets.find((x) => x.type === 'page' && /xg\.tjise\.edu\.cn/.test(x.url));
      if (!page) {
        await fetch(`http://127.0.0.1:${CDP_PORT}/json/new?` + encodeURIComponent('https://xg.tjise.edu.cn/stu/'), { method: 'PUT' }).catch(() => {});
        await sleep(6000);
        page = ((await cdpTargets(CDP_PORT)) || []).find((x) => x.type === 'page' && /xg\.tjise\.edu\.cn/.test(x.url));
      }
      if (!page) throw new Error('无法打开学工页面');
      const ws = new WebSocket(page.webSocketDebuggerUrl);
      await new Promise((res, rej) => { ws.onopen = res; ws.onerror = () => rej(new Error('CDP 连接失败')); });
      let mid = 0;
      const evalP = (expr) => new Promise((res, rej) => {
        const myId = ++mid;
        const timer = setTimeout(() => rej(new Error('页面响应超时')), 30000);
        ws.onmessage = (ev) => {
          const m = JSON.parse(ev.data);
          if (m.id !== myId) return;
          clearTimeout(timer);
          if (m.result?.exceptionDetails) rej(new Error(m.result.exceptionDetails.exception?.description || '页面脚本出错'));
          else res(m.result?.result?.value);
        };
        ws.send(JSON.stringify({ id: myId, method: 'Runtime.evaluate', params: { expression: expr, awaitPromise: true, returnByValue: true } }));
      });
      try {
        await evalP(`location.href=${JSON.stringify(url)};1`);
        await sleep(9000);
        const raw = await evalP(`(async()=>{
          await new Promise(r=>setTimeout(r,1200));
          const txt=(document.body.innerText||'').replace(/[ \\t]+/g,' ').split('\\n').map(x=>x.trim()).filter(Boolean).join('\\n').slice(0,5000);
          const atts=[];
          [...document.querySelectorAll('a')].filter(a=>a.offsetParent!==null&&a.href&&!a.href.startsWith('javascript')&&!a.href.includes('#/')).forEach(a=>{
            const h=a.href; const n=(a.innerText||'').trim()||decodeURIComponent((h.split('/').pop()||'附件').split('?')[0]);
            if(/\\.(doc|docx|pdf|xls|xlsx|ppt|pptx|zip|rar|7z|jpg|jpeg|png|gif|txt|mp4|mp3)(\\?|$)/i.test(h)||/附件|下载/.test(n)||/downloadFile|dms\\/file|fileServer|\\/file\\/|attachment/i.test(h)) atts.push({name:n.slice(0,70),href:h});
          });
          const seen=new Set();
          return JSON.stringify({text:txt,atts:atts.filter(a=>!seen.has(a.href)&&seen.add(a.href)).slice(0,12),url:location.href.slice(0,130)});
        })()`);
        const data = JSON.parse(raw);
        if (/idaas\.webvpn|\/login/.test(data.url)) throw new Error('登录会话已失效, 请先点「立即自动登录」');
        // 一次性链接已被用过时, 学校页面会渲染『未找到该数据或数据已删除』——识别出来, 不要把错误页当详情缓存
        if (/未找到该数据|数据已删除/.test(data.text || '')) {
          throw new Error('该通知的一次性链接已失效(可能被其他设备用过或已过期), 无法再次提取详情');
        }
        const out = { text: data.text, attachments: data.atts || [], pageUrl: data.url };
        msgDetailCache.set(id, out);
        saveMsgDetail();
        return { ok: true, ...out };
      } finally { try { ws.close(); } catch { /* ignore */ } }
    });
    return r;
  },
  'GET /api/dorm': async (b, q) => {
    const month = q.get('month') || new Date().toISOString().slice(0, 7);
    const r = await api('/dorm/dormCheckInRecord/stuCheckInCalendar?month=' + month, { tk: token() });
    if (r.json?.code !== 1) return { ok: false, error: '考勤数据拉取失败' };
    const recs = (r.json.data || []).map((d) => ({
      date: d.kqrq, zdkzt: d.zdkzt, zdksj: d.zdksj, zdkzxzt: d.zdkzxzt,
      wdkzt: d.wdkzt, wdksj: d.wdksj, wdkzxzt: d.wdkzxzt,
    }));
    const zd = recs.filter((x) => x.zdkzt === 1).length;
    const wd = recs.filter((x) => x.wdkzt === 1).length;
    return { ok: true, month, days: recs.length, zdCount: zd, wdCount: wd, records: recs };
  },
  'GET /api/rank': async () => {    const month = new Date().toISOString().slice(0, 7);
    const out = { month, count: null, gz: null, avgGz: null, credit: null, avgCredit: null };
    try { const r = await api('/rjyRankShow/countStu', { tk: token() }); if (r.json?.code === 1) out.count = r.json.data; } catch { /* ignore */ }
    try { const r = await api('/rjyRankShow/getMineGzSort?month=' + month, { tk: token() }); if (r.json?.code === 1) out.gz = r.json.data; } catch { /* ignore */ }
    try { const r = await api('/rjyRankShow/avgGz?month=' + month, { tk: token() }); if (r.json?.code === 1) out.avgGz = Math.round(parseFloat(r.json.data) || 0); } catch { /* ignore */ }
    try {
      const r = await api('/rjyRankShow/getCreditSortVO', { method: 'POST', body: { month }, tk: token() });
      if (r.json?.code === 1 && r.json.data) out.credit = r.json.data;
      const r2 = await api('/rjyRankShow/avgCredit', { method: 'POST', body: { month }, tk: token() });
      if (r2.json?.code === 1 && r2.json.data != null) out.avgCredit = Math.round(parseFloat(r2.json.data) * 10) / 10;
    } catch { /* ignore */ }
    return out;
  },
  'GET /api/detail': async (b, q) => {
    const id = q.get('id');
    const a = activitiesCache.find((x) => x.id === id);
    if (!a) return { ok: false, error: '活动不存在或未刷新列表' };
    const det = await getDetail(id);
    return {
      ok: true,
      act: { id: a.id, hdmc: a.hdmc, hdlx: a.hdlx, hddd: a.hddd, bmkssj: a.bmkssj, bmjssj: a.bmjssj, hdkssj: a.hdkssj, bmzt: a.bmzt },
      det: det || {},
      link: STU + '#/secondClassroom/student/activity/studentActivity/activityDetails?activityId=' + a.id + '&from=acList',
    };
  },
  'POST /api/feishu-check': async () => {    if (!cfg.feishuAppId || !cfg.feishuAppSecret) return { ok: false, error: '尚未填写 App ID / App Secret' };
    try {
      // v33.6e: 双接口对比诊断 — internal(仅自建应用) vs 标准(自建/第三方通用);
      // internal 拒而标准通 = 应用类型/企业策略限制; 双双 21001 = IP 白名单/租户管控
      const body = JSON.stringify({ app_id: cfg.feishuAppId, app_secret: cfg.feishuAppSecret });
      const probe = async (url) => {
        const r = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body });
        const j = await r.json();
        return { code: j.code, msg: j.msg || '', ok: j.code === 0 && !!j.tenant_access_token };
      };
      const internal = await probe('https://open.feishu.cn/open-apis/auth/v3/tenant_access_token/internal');
      const standard = await probe('https://open.feishu.cn/open-apis/auth/v3/tenant_access_token');
      const anyOk = internal.ok || standard.ok;
      let diag;
      if (anyOk && !internal.ok) diag = '标准接口通, internal 被策略拦 → 企业开放平台策略限制了 internal 路径; 双向已用标准接口凭证恢复';
      else if (anyOk) diag = '✅ 凭证有效, 双接口都通';
      else if (internal.code === 21001 && standard.code === 21001) diag = '❌ 双接口都被 21001 平台策略拦 → 查开发者后台「安全设置」的 IP 白名单(当前出口 36.106.254.86) + 应用是否已发布+可用范围';
      else diag = '❌ 详见 internal/standard 的 code/msg';
      if (anyOk) startFeishuBot(true);
      return { ok: anyOk, msg: diag, internal, standard, error: anyOk ? '' : diag + ' | internal: code=' + internal.code + ' ' + internal.msg + ' | standard: code=' + standard.code + ' ' + standard.msg };
    } catch (e) { return { ok: false, error: e.message }; }
  },
  'GET /api/report': async () => {
    const tk = token();
    let xn = '2026-2027', xq = '第一学期';
    try { const r = await api('/upms/term/api/now', { tk }); if (r.json?.code === 1) { xn = r.json.data.xn || xn; xq = r.json.data.xq || xq; } } catch { /* ignore */ }
    const xh = (await whoami())?.xh || '';
    const out = { xn, xq, modules: [], total: null, bonus: [], minus: [], types: [] };
    try {
      const r = await api('/rjySjcj/detail', { method: 'POST', body: { xq, xn, xh }, tk });
      const d = r.json?.data || {};
      const names = { sxcz: '实践操作', sjxx: '思想修行', jycy: '就业创业', sswh: '社团文化', ydjk: '运动健康', jshj: '技术活动', zttg: '主题活动', xqzj: '学期总结' };
      out.modules = Object.keys(names).map((k) => ({ key: k, name: names[k], val: parseFloat(d[k]) || 0, grade: d[k + 'Jg'] || '-' }));
      out.total = parseFloat(d.zf) || 0;
      out.xm = d.xm; out.gsmc = d.gsmc; out.xzb = d.xzb;
    } catch { /* ignore */ }
    try {
      const r = await api('/rjySjcj/listScoreSituation', { method: 'POST', body: { xq, xn, xh }, tk });
      if (r.json?.code === 1) { out.bonus = r.json.data.bonusList || []; out.minus = r.json.data.minusList || []; }
    } catch { /* ignore */ }
    try {
      const r = await api('/rjyHdCyr/countHdlx', { method: 'POST', body: {}, tk });
      if (r.json?.code === 1) out.types = r.json.data || [];
    } catch { /* ignore */ }
    try {
      const r = await api('/rjyWg/countWg', { method: 'POST', body: { xn, xq }, tk });
      if (r.json?.code === 1) out.wg = r.json.data;
    } catch { /* ignore */ }
    // v24.1: 补 ok 字段 — 手机端前端以 r.ok 判成败, 缺失会被误判为「拉取失败」
    return { ok: true, ...out };
  },
  // v17.0 (P0-04 附带): 页面刷新读 60s 内缓存, 不再每次串行 whoami 所有子账号导致卡顿
  // v18.0 (A3): raw 不再回传子账号明文密码
  // v31.2: 探测改为后台刷新不阻塞渲染 — 列表渲染以 raw(全部配置含停用)为准, accounts 只做就绪状态标记;
  //        之前 renderAccounts 只画 accounts, 停用的子账号直接从列表消失 → 用户「添加后看不到」
  'GET /api/accounts': async () => {
    if (!(Date.now() - acctCache.ts < 60_000 && acctCache.accts)) buildAcctCache().catch(() => {});
    return { ok: true, accounts: acctCache.accts || [], raw: (cfg.accounts || []).map((a) => ({ ...a, mm: a.mm ? MASK : '' })) };
  },
  'POST /api/accounts': async (b) => {
    if (b.action === 'add') {
      if (!b.zjh || !b.mm) return { ok: false, error: '学号和密码不能为空' };
      if ((cfg.accounts || []).some((a) => a.zjh === b.zjh)) return { ok: false, error: '该学号已存在' };
      // v33.5: 子账号可带独立策略(类型偏好/黑名单)
      const acc = { zjh: b.zjh, mm: b.mm, note: b.note || '', enabled: true, types: String(b.types || '').split(/[,，]/).map((x) => x.trim()).filter(Boolean), block: String(b.block || '').split(/[,，]/).map((x) => x.trim()).filter(Boolean) };
      cfg.accounts = [...(cfg.accounts || []), acc];
      saveCfg();
      acctCache = { ts: 0, accts: null };
      log(`新增子账号: ${b.zjh}${acc.types.length ? ' (偏好: ' + acc.types.join('/') + ')' : ''}${acc.block.length ? ' (黑名单: ' + acc.block.join('/') + ')' : ''}`);
      loginSubAccount(cfg.accounts.find((a) => a.zjh === b.zjh)).then((info) => {
        if (info) { log(`✅ 子账号 ${b.zjh} 登录成功 (${info.xm})`); push('👥 子账号已就绪', `**${info.xm}** (${b.zjh}) 登录成功, 抢报时会一起抢`); }
        else log(`⚠️ 子账号 ${b.zjh} 登录失败, 稍后在监控启动时会重试`);
      }).catch(() => {});
      return { ok: true };
    }
    if (b.action === 'policy') {
      // v33.5: 更新子账号独立策略(类型偏好/黑名单), 不触发重新登录
      const a = (cfg.accounts || []).find((x) => x.zjh === b.zjh);
      if (!a) return { ok: false, error: '该学号不存在' };
      a.types = String(b.types || '').split(/[,，]/).map((x) => x.trim()).filter(Boolean);
      a.block = String(b.block || '').split(/[,，]/).map((x) => x.trim()).filter(Boolean);
      saveCfg();
      acctCache = { ts: 0, accts: null };
      log(`子账号 ${b.zjh} 策略已更新: 偏好=${a.types.join('/') || '-'} 黑名单=${a.block.join('/') || '-'}`);
      return { ok: true };
    }
    if (b.action === 'remove') {
      cfg.accounts = (cfg.accounts || []).filter((a) => a.zjh !== b.zjh);
      subTokens.delete(b.zjh); saveSubTokens(); saveCfg();
      log(`移除子账号: ${b.zjh}`);
      return { ok: true };
    }
    if (b.action === 'toggle') {
      const a = (cfg.accounts || []).find((x) => x.zjh === b.zjh);
      if (a) {
        a.enabled = a.enabled === false;
        // v17.0 (P2-17): 禁用即清 token — 原来禁用后残留 32 字符凭证在 yxy-subtokens.json, 扩大泄露面
        if (a.enabled === false && subTokens.has(b.zjh)) { subTokens.delete(b.zjh); saveSubTokens(); log(`子账号 ${b.zjh} 已禁用, 残留 token 已清除`); }
        saveCfg();
        acctCache = { ts: 0, accts: null };
      }
      return { ok: true };
    }
    // v31.2: 真正的「重试登录」 — 之前重试按钮误绑 toggle, 点一下反而把账号禁用藏没了
    if (b.action === 'retry') {
      const acc = (cfg.accounts || []).find((x) => x.zjh === b.zjh);
      if (!acc) return { ok: false, error: '未找到该学号' };
      if (acc.enabled === false) { acc.enabled = true; saveCfg(); }
      acctCache = { ts: 0, accts: null };
      log(`子账号 ${acc.zjh} 手动重试登录...`);
      loginSubAccount(acc).then(async (info) => {
        if (info) { log(`✅ 子账号 ${acc.zjh} 重试登录成功 (${info.xm})`); push('👥 子账号已就绪', `**${info.xm}** (${acc.zjh}) 重试登录成功, 抢报时会一起抢`); }
        else log(`⚠️ 子账号 ${acc.zjh} 重试登录失败, 稍后可再试或看日志`);
        await buildAcctCache().catch(() => {});
      }).catch(() => {});
      return { ok: true };
    }
    return { ok: false, error: '未知操作' };
  },
  'POST /api/login': async () => { const info = await autoLogin(); return { ok: true, user: { xh: info.xh, xm: info.xm } }; },
  // ---- 手机访问面板 (仅本机: 远程会话只能调 /api/phone/*, 这三个不在白名单 → 天然受限) ----
  'POST /api/phone/start': async () => { await phoneStart(); const p = await phonePanelData(); return { ok: true, ...p }; },
  'POST /api/phone/stop': async () => { phoneStop('手动关闭'); return { ok: true }; },
  'POST /api/phone/newcode': async () => { if (!PHONE.on) return { ok: false, error: '手机访问未开启' }; phoneNewPairCode(); return { ok: true }; },
  'GET /api/phone/panel': async () => ({ ok: true, ...(await phonePanelData()) }),
  'POST /api/config': async (b) => {
    if (b.preNotifyMinutes) b.preNotifyMinutes = String(b.preNotifyMinutes).split(',').map((x) => +x.trim()).filter(Boolean);
    if (typeof b.qrPushTimes === 'string') b.qrPushTimes = b.qrPushTimes.split(/[,，]/).map((x) => x.trim()).filter((x) => /^\d{1,2}:\d{2}$/.test(x));
    if (typeof b.autoGrab === 'string') b.autoGrab = b.autoGrab.split(/[,，]/).map((x) => x.trim()).filter(Boolean);
    if (typeof b.grabTypes === 'string') b.grabTypes = b.grabTypes.split(/[,，]/).map((x) => x.trim()).filter(Boolean);
    if (typeof b.blockKeywords === 'string') b.blockKeywords = b.blockKeywords.split(/[,，]/).map((x) => x.trim()).filter(Boolean);
    // v18.0 (A3): 丢弃掩码值 — 页面上未修改的密码/密钥输入框会原样回传 '••••••', 不拦截就会把掩码写进真实配置
    for (const k of Object.keys(b)) if (b[k] === MASK) delete b[k];
    const feishuChanged = (b.feishuAppId && b.feishuAppId !== cfg.feishuAppId) || (b.feishuAppSecret && b.feishuAppSecret !== cfg.feishuAppSecret);
    cfg = { ...cfg, ...b };
    saveCfg();
    log('配置已更新:', JSON.stringify({ webhookType: cfg.webhookType, autoGrabAll: cfg.autoGrabAll, grabTypes: cfg.grabTypes, blockKeywords: cfg.blockKeywords, grabIntervalMs: cfg.grabIntervalMs, grabBurst: cfg.grabBurst }));
    if (feishuChanged && !larkStarted) startFeishuBot();
    return { ok: true };
  },
  'POST /api/account': async (b) => {
    // v18.0 (A3+P2): zjh 占位符 / mm 掩码 = "本次没改这半边", 沿用磁盘上现值, 不再真实提交占位文本
    const cur = readJson(F.account, {});
    const zjh = b.zjh && !/\(已保存/.test(b.zjh) ? b.zjh : cur.zjh;
    const mm = b.mm && !isMask(b.mm) ? b.mm : decryptSecret(cur.mm);
    if (!zjh || !mm) return { ok: false, error: '学号和密码不能为空(首次填写需两项都填)' };
    fs.writeFileSync(F.account, JSON.stringify({ zjh, mm: encryptSecret(mm) }, null, 2));
    log('账号信息已更新');
    return { ok: true };
  },
  'POST /api/monitor': async (b) => {
    if (b.action === 'start') {
      if (!(await whoami())) return { ok: false, error: '登录状态无效, 请先点「重新登录」' };
      startMonitor(); await refreshActivities();
    } else stopMonitor();
    return { ok: true };
  },
  'POST /api/test-push': async () => ({ ok: await push('🤖 元小元控制台', '测试消息: 通道畅通! 新活动/报名提醒/抢报结果会推到这里。') }),
  // 总开关: 干净退出 (停监控 → 关浏览器 → 存状态 → 退出进程), 避免僵尸进程占端口导致下次启动异常
  'POST /api/shutdown': async () => {
    log('🛑 收到关闭指令: 正在保存状态并退出...');
    try { stopMonitor(); } catch { /* ignore */ }
    try { addHistory('sys', '🛑 程序已通过总开关关闭'); } catch { /* ignore */ }
    try { phoneStop('总开关关闭'); } catch { /* ignore */ } // v33.0: 关掉隧道并撤销重启意图, 看门狗不会把服务拉回来
    try { if (chromeChild) { try { chromeChild.kill(); } catch { /* ignore */ } chromeChild = null; } } catch { /* ignore */ }
    try { await cdpBrowserClose(CDP_PORT); } catch { /* ignore */ }
    try { fs.existsSync(RUNLOCK) && fs.unlinkSync(RUNLOCK); } catch { /* ignore */ } // v33.0: 干净退出删运行锁, 看门狗据此不拉起
    setTimeout(() => { try { server.close(); } catch { /* ignore */ } process.exit(0); }, 900);
    return { ok: true, msg: '程序正在关闭, 可以关闭此页面了' };
  },
  'POST /api/refresh': async () => { const list = await refreshActivities(); return { ok: true, count: list.length }; },
  'POST /api/grab': async (b) => {
    const kw = (b.keyword || '').trim();
    const list = activitiesCache.length ? activitiesCache : await refreshActivities();
    // v32.0: 支持「#N」编号快抢(编号见 /api/state, 按开报时间排序)
    const act = resolveActNo(kw) || (kw.startsWith('#') ? null : (list.find((a) => a.id === kw) || list.find((a) => a.hdmc.includes(kw))));
    if (!act) return { ok: false, error: '未找到匹配活动(可用「#N」编号, 见开报日历)' };
    if (!(await whoami())) return { ok: false, error: '登录状态无效, 请先重新登录' };
    // v32.0: 冲突预警 — 默认拦截并要求确认, force=true 才放行
    if (cfg.conflictWarn !== false && !b.force) {
      const cf = findConflict(act);
      if (cf) return { ok: false, needForce: true, conflictName: cf.hdmc, error: `与已报名「${cf.hdmc}」时间冲突` };
    }
    runGrab(act, b.duration || cfg.grabDurationSec || 120);
    manualCancelSet.delete(act.id); saveManualCancel(); // v31.6 (B1): 手动抢 = 解除取消防重抢
    return { ok: true, msg: `已在后台开始抢「${act.hdmc}」, 结果会推送到群里并记录在日志` };
  },

  'POST /api/cancel-grab': async (b) => {
    const e = scheduledGrabs.get(b.id);
    if (!e) return { ok: false, error: '该活动不在预约列表' };
    e.cancelled = true;
    scheduledGrabs.delete(b.id);
    delete monitor.state.notified[b.id + ':grab'];
    manualCancelSet.add(b.id); saveManualCancel(); // v31.6 (B1): 手动取消 → 监控不再自动重抢
    grabStatus[b.id] = { state: 'cancelled', msg: '已取消预约', ts: Date.now() };
    log(`已取消预约: ${e.act.hdmc} (该活动不再自动抢, 手动「立即抢」可恢复)`);
    return { ok: true };
  },
  'GET /api/stats': async () => {
    const list = activitiesCache.length ? activitiesCache : await refreshActivities();
    const enrolled = list.filter((a) => a.bmzt === 1);
    let xf = 0;
    for (const a of enrolled) { const d = detailCache.get(a.id); if (d?.xf) xf += +d.xf || 0; }
    const stat = await getStats();
    return { ok: true, enrolledCount: enrolled.length, credits: xf, cycs: stat?.cycs ?? null, zzcs: stat?.zzcs ?? null };
  },
  'POST /api/cancel-enroll': async (b) => {
    if (!(await whoami())) return { ok: false, error: '登录状态无效' };
    const r = await cancelSignUp(b.id);
    if (r.ok) {
      log('已取消报名:', b.id);
      const a = activitiesCache.find((x) => x.id === b.id);
      addHistory('cancel', `🚫 已取消报名「${a ? a.hdmc : b.id}」`);
      if (a) a.bmzt = 0;
      fullSet.delete(b.id);
      delete monitor.state.notified[b.id + ':grab'];
    }
    return r;
  },

  // ---------- v32.0: 战报统计 / 系统状态 / iCal 订阅 / 配置迁移 ----------
  'GET /api/grabstats': async () => {
    let rows = [];
    try {
      rows = fs.readFileSync(GRABSTATS_FILE, 'utf8').split('\n').filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean).slice(-200);
    } catch { /* 无数据 */ }
    const list = rows.slice(-20).reverse();
    const fh = rows.map((r) => r.firstHitMs).filter((x) => x > 0).sort((a, b) => a - b);
    const la = rows.map((r) => r.latAvg).filter((x) => x > 0).sort((a, b) => a - b);
    const agg = {
      n: rows.length,
      winRate: rows.length ? Math.round(rows.filter((r) => r.okN > 0).length / rows.length * 100) : null,
      medFirstHit: fh.length ? fh[Math.floor(fh.length / 2)] : null,
      avgFirstHit: fh.length ? Math.round(fh.reduce((s, x) => s + x, 0) / fh.length) : null,
      medLat: la.length ? la[Math.floor(la.length / 2)] : null,
    };
    return { ok: true, agg, list };
  },
  // ---------- v33.6: 选课助手 ----------
  'POST /api/xk/capture': async (b) => {
    // 手动抓包监听开关: on=跳选课页+注入 hook+持续收集(会话级); off=停止
    const on = !!(b && b.on);
    if (on) {
      try {
        await cdpEvalInTab(URP_TAB, `location.href='/student/courseSelect/courseSelect/index?mobile=false';1`).catch(() => {});
        await sleep(5000);
        await cdpEvalInTab(URP_TAB, XK_HOOK_JS);
        _xkHookTs = Date.now();
        xkCaptureOn = true;
        log('🎯 选课记录已开启 (手动): 页内请求将被记录, 直到手动关闭');
        return { ok: true, msg: '记录已开启: 现在去打开的教务选课页实际选一门课提交, 提交格式会被记录' };
      } catch (e) { return { ok: false, error: e.message + ' (需先完成统一认证登录)' }; }
    }
    xkCaptureOn = false;
    log('⏹ 选课记录已停止');
    return { ok: true, msg: '记录已停止' };
  },
  'GET /api/xk/status': async () => {
    let reqs = [];
    try { reqs = JSON.parse(fs.readFileSync(path.join(__dirname, 'yxy-xk-api.json'), 'utf8') || '[]'); } catch { /* 无数据 */ }
    const posts = reqs.filter((x) => /POST/i.test(x.m || ''));
    return {
      ok: true, on: xkCaptureOn, open: monitor.state.xkOpen === true,
      n: reqs.length, hasPost: posts.length > 0, posts: posts.length,
      requests: reqs.slice(-5), courses: cfg.xkCourses || [],
    };
  },
  'POST /api/xk/courses': async (b) => {
    const lines = String((b && b.courses) || '').split('\n').map((x) => x.trim()).filter(Boolean);
    cfg.xkCourses = lines.slice(0, 20);
    saveCfg();
    log('选课目标课程已保存: ' + (cfg.xkCourses.join(' / ') || '(空)'));
    return { ok: true, n: cfg.xkCourses.length, msg: '已保存 — 选课页出现这些课程名时会立刻推送提醒' };
  },
  'POST /api/xk/openpage': async () => {
    try {
      await cdpEvalInTab(URP_TAB, `location.href='/student/courseSelect/courseSelect/index?mobile=false';1`).catch(() => {});
      await sleep(4000);
      return { ok: true, msg: '已在自动化浏览器打开选课页' };
    } catch (e) { return { ok: false, error: e.message + ' (需先完成统一认证登录)' }; }
  },
  'GET /api/footprint': async () => {
    // v33.0: 活动足迹 — 分页拉全部已报名(bmzt=1)活动, 经纬度走 detail 缓存, 按地点聚合
    if (routes._fp && Date.now() - routes._fp.ts < 10 * 60_000) return routes._fp.data;
    const out = { ok: true, total: 0, points: [], list: [] };
    try {
      const seen = new Set();
      for (let p = 1; p <= 8; p++) {
        const r = await api('/rjyHd/listActivity', { method: 'POST', body: { pageNum: p, pageSize: 50 }, timeoutMs: 8000 });
        if (r.json?.code !== 1) break;
        const rows = r.json.data?.list || [];
        rows.filter((a) => a.bmzt === 1 && !seen.has(a.id)).forEach((a) => { seen.add(a.id); out.list.push({ id: a.id, hdmc: a.hdmc, hdkssj: a.hdkssj, hddd: a.hddd || '' }); });
        if (rows.length < 50 || (r.json.data?.count || 0) <= p * 50) break;
        await sleep(150);
      }
      out.total = out.list.length; // 参加总数(filter 前计)
      // 详情分批拉(5 个一批): 22 个并发打详情接口容易被学校限流, 全军覆没会导致坐标全空
      for (let i = 0; i < Math.min(out.list.length, 150); i += 5) {
        let got = 0;
        await Promise.all(out.list.slice(i, i + 5).map((x) => getDetail(x.id).then((d) => { if (d) { got++; x.lng = d.lng; x.lat = d.lat; } })));
        log(`🗺️ 足迹详情批${Math.floor(i / 5) + 1}: 详情命中 ${got}/${Math.min(5, out.list.length - i)}`);
        if (i + 5 < out.list.length) await sleep(200);
      }
      out.list = out.list.filter((x) => x.lng && x.lat);
      const byLoc = new Map();
      for (const x of out.list) {
        const k = x.lng + ',' + x.lat;
        const o = byLoc.get(k) || { lng: x.lng, lat: x.lat, n: 0, name: x.hddd || String(x.lng), last: '' };
        o.n++;
        if (x.hdkssj > o.last) { o.last = x.hdkssj; o.name = x.hddd || o.name; }
        byLoc.set(k, o);
      }
      out.points = [...byLoc.values()].sort((a, b) => b.n - a.n);
    } catch (e) { out.ok = false; out.error = e.message; }
    routes._fp = { ts: Date.now(), data: out };
    return out;
  },
  'GET /api/sysinfo': async () => {
    const mu = process.memoryUsage();
    const files = ['yxy-token.txt', 'yxy-account.json', 'yxy-monitor.json', 'yxy-monitor-state.json', 'yxy-history.jsonl', 'yxy-subtokens.json', 'yxy-msgdetail.json', 'yxy-fullset.json', 'yxy-grabstats.jsonl']
      .map((f) => { try { return { f, kb: Math.round(fs.statSync(path.join(__dirname, f)).size / 102.4) / 10 }; } catch { return { f, kb: 0 }; } });
    const gs = await routes['GET /api/grabstats']();
    return {
      ok: true,
      node: process.version, wsOk: WS_OK,
      uptimeMin: Math.round(process.uptime() / 60),
      memMb: Math.round(mu.rss / 1048576),
      clock: { offsetMs: clockOffset, calibratedAt: clockCalibratedAt },
      ocr: await hasOcr(),
      monitor: { running: monitor.running, scheduled: scheduledGrabs.size },
      feishu: { started: larkStarted, configured: !!(cfg.feishuAppId && cfg.feishuAppSecret) },
      phone: { on: PHONE.on, url: PHONE.url || '', pairing: PHONE.pairExpire > Date.now(), restarts: PHONE.restarts },
      autoTune: { on: cfg.autoTune !== false, intervalMs: cfg.grabIntervalMs },
      backflow: { watching: grabLeaks.size, fullKnown: fullSet.size, probeSec: backflowIvSec() },
      files, grabAgg: gs.agg, grabList: gs.list.slice(0, 10),
    };
  },
  'GET /api/calendar.ics': async () => {
    // v32.0: 手机日历订阅 — 已报名活动 + 签到窗口, VALARM 提前提醒; 不带鉴权(仅含活动名/时间/地点)
    const esc = (s) => String(s || '').replace(/([,;\\])/g, '\\$1').replace(/\n/g, '\\n');
    const utc = (ms) => { const d = new Date(ms); return d.getUTCFullYear() + String(d.getUTCMonth() + 1).padStart(2, '0') + String(d.getUTCDate()).padStart(2, '0') + 'T' + String(d.getUTCHours()).padStart(2, '0') + String(d.getUTCMinutes()).padStart(2, '0') + String(d.getUTCSeconds()).padStart(2, '0') + 'Z'; };
    const evs = [];
    for (const a of activitiesCache.filter((x) => x.bmzt === 1)) {
      const s = parseCn(a.hdkssj);
      if (!s) continue;
      const e = parseCn(a.hdjssj) || s + 2 * 3600_000;
      evs.push({ uid: a.id + '-hd@yxy', s, e, title: '【活动】' + a.hdmc, loc: a.hddd || '', alarm: 30 });
      const det = detailCache.get(a.id);
      if (det?.qdkssj) {
        const qs = parseCn(det.qdkssj);
        if (qs) evs.push({ uid: a.id + '-qd@yxy', s: qs, e: parseCn(det.qdjssj) || qs + 1800_000, title: '【签到】' + a.hdmc, loc: a.hddd || '', alarm: 10 });
      }
    }
    const L = ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//yxy-helper//CN', 'CALSCALE:GREGORIAN', 'X-WR-CALNAME:元小元 · 已报名活动', 'X-WR-TIMEZONE:Asia/Shanghai'];
    for (const ev of evs) {
      L.push('BEGIN:VEVENT', 'UID:' + ev.uid, 'DTSTAMP:' + utc(Date.now()), 'DTSTART:' + utc(ev.s), 'DTEND:' + utc(ev.e), 'SUMMARY:' + esc(ev.title), 'LOCATION:' + esc(ev.loc), 'BEGIN:VALARM', 'TRIGGER:-PT' + ev.alarm + 'M', 'ACTION:DISPLAY', 'DESCRIPTION:' + esc(ev.title), 'END:VALARM', 'END:VEVENT');
    }
    L.push('END:VCALENDAR');
    return { __raw: L.join('\r\n'), __type: 'text/calendar; charset=utf-8' };
  },
  'GET /api/config/export': async () => {
    // v32.0: 配置导出 — 密码类字段一律置空不出本机(DPAPI 只在原机有效)
    const c = { ...cfg };
    c.idaasPwd = ''; c.feishuAppSecret = ''; c.secret = '';
    c.accounts = (c.accounts || []).map((a) => ({ zjh: a.zjh, mm: '', note: a.note || '', enabled: a.enabled !== false }));
    return { ok: true, exportedAt: new Date().toISOString(), cfg: c };
  },
  'POST /api/config/import': async (b) => {
    const inc = (b && b.cfg) || {};
    const skip = new Set(['accounts', 'idaasPwd', 'feishuAppSecret', 'secret']);
    const patch = {};
    for (const k of Object.keys(DEFAULT_CFG)) if (inc[k] !== undefined && !skip.has(k)) patch[k] = inc[k];
    if (Array.isArray(inc.accounts)) patch.accounts = inc.accounts.filter((a) => a && a.zjh).map((a) => ({ zjh: String(a.zjh), mm: '', note: String(a.note || ''), enabled: a.enabled !== false }));
    cfg = { ...cfg, ...patch };
    saveCfg();
    log('配置已导入: ' + Object.keys(patch).join(', '));
    return { ok: true, applied: Object.keys(patch).length, msg: '已导入配置。密码类字段不随导出, 请在设置页重新填写' };
  },
};

// 学校消息附件下载: 在已登录的学工页签里 fetch 文件 → base64 回传
routes._msgFileFetch = async (fileUrl) => {
  const targets = await ensureCdpBrowser(CDP_PORT, true);
  let page = targets.find((x) => x.type === 'page' && /xg\.tjise\.edu\.cn/.test(x.url));
  if (!page) return { ok: false, error: '学工页面未就绪, 请先刷新一次学校消息' };
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = () => rej(new Error('CDP 连接失败')); });
  let mid = 0;
  const evalP = (expr) => new Promise((res, rej) => {
    const myId = ++mid;
    const timer = setTimeout(() => rej(new Error('页面响应超时')), 60000);
    ws.onmessage = (ev) => {
      const m = JSON.parse(ev.data);
      if (m.id !== myId) return;
      clearTimeout(timer);
      if (m.result?.exceptionDetails) rej(new Error(m.result.exceptionDetails.exception?.description || '页面脚本出错'));
      else res(m.result?.result?.value);
    };
    ws.send(JSON.stringify({ id: myId, method: 'Runtime.evaluate', params: { expression: expr, awaitPromise: true, returnByValue: true } }));
  });
  try {
    const raw = await evalP(`(async()=>{
      const r = await fetch(${JSON.stringify(fileUrl)}, { credentials: 'include' });
      if (!r.ok) return JSON.stringify({ ok: false, error: 'HTTP ' + r.status });
      const bl = await r.blob();
      if (bl.size > 25 * 1024 * 1024) return JSON.stringify({ ok: false, error: '文件超过 25MB, 请到元小元 App 下载' });
      const b64 = await new Promise((res) => { const fr = new FileReader(); fr.onload = () => res(String(fr.result).split(',')[1] || ''); fr.readAsDataURL(bl); });
      return JSON.stringify({ ok: true, mime: bl.type || 'application/octet-stream', size: bl.size, b64 });
    })()`);
    const data = JSON.parse(raw);
    return data;
  } finally { try { ws.close(); } catch { /* ignore */ } }
};

// ---------- 会话与 CSRF (v18.0 A2/P0-3) ----------
// 本机(127.0.0.1 直连)全放行; 经隧道/代理的远程请求必须持有效会话 cookie;
// 所有写请求 Origin 逐字同源校验 — 恶意网页 no-cors POST 从此打不进来。
// 注意: 绑定 127.0.0.1 防不了 CSRF(浏览器从本机发起照样可达), 必须靠 Origin 校验, 两者缺一不可。
const sessions = new Map(); // sid -> {ts, remote}
const SESSION_TTL = 8 * 3600_000;
const newSession = (remote) => { const sid = crypto.randomBytes(32).toString('hex'); sessions.set(sid, { ts: Date.now(), remote }); return sid; };
const checkSession = (req) => {
  const m = /(?:^|;\s*)yxy_sess=([a-f0-9]{64})/.exec(req.headers.cookie || '');
  const s = m && sessions.get(m[1]);
  if (!s) return null;
  if (Date.now() - s.ts > SESSION_TTL) { sessions.delete(m[1]); return null; }
  return m[1]; // 校验不刷新寿命: 8 小时硬过期, 与会话只存内存(停服务即失效)配合
};
const isLocalReq = (req) => {
  if (req.headers['cf-connecting-ip'] || req.headers['x-forwarded-for']) return false; // 经隧道/代理 = 远程
  const ra = req.socket.remoteAddress || '';
  return ra === '127.0.0.1' || ra === '::1' || ra === '::ffff:127.0.0.1';
};
const originOk = (req) => {
  const o = req.headers.origin;
  if (!o) return true; // 非浏览器客户端(curl/飞书回调/本机工具)没有 Origin
  return o === 'http://' + (req.headers.host || '') || o === 'https://' + (req.headers.host || '');
};
const DENIED_REMOTE = { ok: false, error: '远程访问未配对: 请在电脑上开启「手机访问」并用配对码绑定会话' };

// ---------- 手机访问 (v19.0 批3, 参考 campus-activity-assistant PHONE_ACCESS 设计) ----------
// cloudflared 快速隧道 + 6 位一次性配对码(5min/一码一次/连错限速) + 8 项受限操作白名单。
// 默认关闭: 不开启不跑任何隧道进程。远程会话只能调 phoneRoutes, config/shutdown/账号等高危接口不可达。
const PHONE = {
  on: false, url: '', proc: null, starting: false, // starting: 防止下载/启动期间重复点击造成并发挂起
  want: false, restarts: 0, lastAlert: 0, // v33.0: 隧道自愈 — want=用户意图开启; restarts=重连次数(成功清零); lastAlert=上次告警时间
  pairCode: '', pairExpire: 0,
  pairFails: [], // {ip, ts} 60s 窗口连错限速
  exe: path.join(__dirname, 'bin', 'cloudflared.exe'),
  // 下载源列表: 直连 GitHub 在国内常见 12KB/s 级龟速甚至挂死, 镜像可达 MB/s 级; 逐个尝试, 谁先用谁
  mirrors: [
    'https://gh-proxy.com/https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-windows-amd64.exe',
    'https://ghfast.top/https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-windows-amd64.exe',
    'https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-windows-amd64.exe',
  ],
};
function phoneNewPairCode() {
  PHONE.pairCode = String(crypto.randomInt(0, 1000000)).padStart(6, '0');
  PHONE.pairExpire = Date.now() + 5 * 60_000;
}
function phoneStop(reason) {
  PHONE.want = false; // v33.0: 手动关闭撤销重启意图 — 看门狗/自动重连不再拉起
  if (PHONE.proc) { try { PHONE.proc.kill(); } catch { /* ignore */ } PHONE.proc = null; }
  const hadSessions = sessions.size > 0;
  sessions.clear(); // 撤销全部远程会话(本机不依赖会话, 不受影响)
  PHONE.on = false; PHONE.url = ''; PHONE.pairCode = ''; PHONE.pairExpire = 0;
  log(`📱 手机访问已关闭${reason ? '(' + reason + ')' : ''}${hadSessions ? ', 已配对的手机会话全部撤销' : ''}`);
}
// v33.0: 隧道断线自愈 — cloudflared 意外退出时按指数退避自动重连(用户意图 want=true 才拉起), 成功即清零并推送
function scheduleTunnelRestart(reason) {
  PHONE.on = false; PHONE.url = ''; PHONE.proc = null;
  if (!PHONE.want) { log('📱 手机访问已关闭(' + reason + ')'); return; }
  const hadSessions = sessions.size > 0;
  sessions.clear();
  PHONE.pairCode = ''; PHONE.pairExpire = 0;
  PHONE.restarts++;
  const delay = Math.min(600_000, 5000 * Math.pow(2, Math.min(PHONE.restarts, 8)));
  log(`📱 隧道断线(${reason}), ${Math.round(delay / 1000)}s 后自动重连(第 ${PHONE.restarts} 次)${hadSessions ? ', 已撤销配对会话' : ''}`);
  setTimeout(async () => {
    if (!PHONE.want) return;
    try {
      await phoneStart();
      await push('🌐 手机隧道已自动重连', `> ${PHONE.url}\n> 断线原因: ${reason} · 第 ${PHONE.restarts} 次重连成功\n> 配对码已刷新, 需要重新配对`).catch(() => {});
    } catch (e) {
      if (PHONE.restarts >= 5 && Date.now() - PHONE.lastAlert > 30 * 60_000) {
        PHONE.lastAlert = Date.now();
        await push('📱 手机隧道反复断线', `已自动重试 ${PHONE.restarts} 次仍未成功: ${e.message}\n> 会继续低频重试; 也可到控制台「手机访问」手动检查`).catch(() => {});
      }
      scheduleTunnelRestart('重连失败');
    }
  }, delay);
}
async function phoneStart() {
  if (PHONE.on) return;
  if (PHONE.starting) throw new Error('手机访问正在启动中, 请等当前操作完成');
  PHONE.starting = true;
  try {
    const exe = PHONE.exe;
    if (!fs.existsSync(exe)) {
      log('📥 首次启用手机访问: 下载 cloudflared(约 55MB, 只需一次)...');
      fs.mkdirSync(path.dirname(exe), { recursive: true });
      // 逐源尝试: 单源 180s 硬超时(AbortSignal), 避免慢源把请求无限挂死
      let lastErr = null;
      for (const src of PHONE.mirrors) {
        try {
          log('⬇️ 尝试下载源: ' + (src.split('/https://')[0] || src));
          const r = await fetch(src, { redirect: 'follow', signal: AbortSignal.timeout(180_000) });
          if (!r.ok) throw new Error('HTTP ' + r.status);
          const buf = Buffer.from(await r.arrayBuffer());
          if (buf.length < 10 * 1024 * 1024) throw new Error('文件不完整(' + buf.length + 'B)'); // cloudflared 实际 ~55MB, 防镜像返回错误页
          fs.writeFileSync(exe, buf);
          lastErr = null;
          break;
        } catch (e) { lastErr = e; log('⚠️ 该下载源失败: ' + e.message); }
      }
      if (lastErr) throw new Error('cloudflared 各下载源均失败(最后: ' + lastErr.message + '); 可手动下载 exe 放到 bin\\cloudflared.exe');
      log('✅ cloudflared 已就绪: ' + exe);
    }
    PHONE.proc = spawn(exe, ['tunnel', '--url', `http://127.0.0.1:${PORT}`, '--no-autoupdate'], { windowsHide: true });
    PHONE.url = await new Promise((resolve, reject) => {
      let buf = '';
      const onData = (d) => {
        buf += d.toString();
        const m = buf.match(/https:\/\/[a-z0-9][a-z0-9-]*\.trycloudflare\.com/i);
        if (m) { cleanup(); resolve(m[0]); }
      };
      const timer = setTimeout(() => { cleanup(); reject(new Error('隧道启动超时(60s), 检查网络后重试')); }, 60_000);
      const onExit = (code) => { cleanup(); if (!PHONE.url) reject(new Error(`cloudflared 提前退出(code=${code})` + (buf.trim() ? ', 输出: ' + buf.trim().split(/\r?\n/).slice(-2).join(' | ').slice(0, 200) : ''))); };
      const cleanup = () => { clearTimeout(timer); try { PHONE.proc.stdout.off('data', onData); } catch { /* */ } try { PHONE.proc.stderr.off('data', onData); } catch { /* */ } };
      PHONE.proc.stdout.on('data', onData);
      PHONE.proc.stderr.on('data', onData);
      PHONE.proc.on('exit', onExit);
    });
    PHONE.proc.on('exit', () => { if (PHONE.on) scheduleTunnelRestart('隧道进程退出'); }); // v33.0: 断线自愈
    PHONE.on = true;
    PHONE.restarts = 0; // v33.0: 重连成功清零
    PHONE.want = true;
    phoneNewPairCode();
    log('📱 手机访问已开启: ' + PHONE.url + ' (配对码 5 分钟内有效)');
  } finally {
    PHONE.starting = false;
  }
}
const phonePairGuard = (ip) => {
  const now = Date.now();
  PHONE.pairFails = PHONE.pairFails.filter((f) => now - f.ts < 60_000);
  const mine = PHONE.pairFails.filter((f) => f.ip === ip);
  if (mine.length >= 5) {
    const left = Math.max(1, Math.ceil((mine[0].ts + 60_000 - now) / 1000));
    throw new Error('配对码错误次数过多, 已临时锁定 ' + left + ' 秒');
  }
};
const phoneRoutes = {
  // 公开(无会话): 手机页判断隧道是否在线
  'GET /api/phone/pair-state': async () => ({ ok: true, on: PHONE.on, url: PHONE.url }),  // 公开: 配对 — 6 位码, 5 分钟有效, 一码一次, 连错限速
  'POST /api/phone/pair': async (b, q, req, res) => {
    const ip = req.headers['cf-connecting-ip'] || req.socket.remoteAddress || '?';
    try { phonePairGuard(String(ip)); } catch (e) { return { ok: false, error: e.message }; }
    const code = String(b.code || '').trim();
    const valid = PHONE.on && PHONE.pairCode && code === PHONE.pairCode && Date.now() < PHONE.pairExpire;
    if (!valid) { PHONE.pairFails.push({ ip, ts: Date.now() }); return { ok: false, error: '配对码错误或已过期' }; }
    PHONE.pairCode = ''; PHONE.pairExpire = 0; // 一码一次
    const sid = newSession(true);
    res.setHeader('set-cookie', `yxy_sess=${sid}; HttpOnly; SameSite=Strict; Path=/; Max-Age=28800`);
    log(`📱 手机已配对 (${String(ip).slice(0, 20)})`);
    return { ok: true, msg: '配对成功' };
  },
  // ---- 以下 8 项受限操作(须会话) ----
  'GET /api/phone/state': async () => {
    // v24.1: 手机端时刻表保鲜 — 45s TTL 自动同步学校最新活动列表 (此前只读缓存, 手机上会一直显示旧数据)
    if (!routes._actsTs || Date.now() - routes._actsTs > 45_000) { routes._actsTs = Date.now(); await refreshActivities(); }
    const info = await whoami();
    const now = Date.now() + clockOffset;
    const acts = activitiesCache
      .filter((a) => a.bmzt !== 1 || !fullSet.has(a.id))
      .sort((a, b) => parseCn(a.bmkssj) - parseCn(b.bmkssj)).slice(0, 30)
      .map((a) => ({ id: a.id, hdmc: a.hdmc, hdlx: a.hdlx, bmkssj: a.bmkssj, bmjssj: a.bmjssj, bmzt: a.bmzt, full: fullSet.has(a.id), grab: grabStatus[a.id] ? { state: grabStatus[a.id].state, msg: grabStatus[a.id].msg, accts: grabStatus[a.id].accts || [] } : null, scheduled: !!scheduledGrabs.get(a.id) }));
    const clean = (l) => String(l).replace(/https?:\/\/\S+/g, '[链接]').replace(/[A-Z]:\\[^\s"']+/gi, '[路径]');
    // v24: 手机页成绩单 — 复用 60s 统计缓存
    if (!routes._stats || Date.now() - routes._stats.ts > 60_000) {
      const enrolled = activitiesCache.filter((a) => a.bmzt === 1);
      let xf = 0;
      for (const a of enrolled) { const d = detailCache.get(a.id); if (d?.xf) xf += +d.xf || 0; }
      const s = await getStats();
      routes._stats = { ts: Date.now(), enrolledCount: enrolled.length, credits: xf, cycs: s?.cycs ?? null };
    }
    return {
      ok: true, phoneOn: PHONE.on,
      user: info ? { xm: info.xm, xh: info.xh } : null,
      ocrReady: await hasOcr(),
      monitor: { running: monitor.running, scheduled: scheduledGrabs.size },
      smsPending: !!smsWaiter,
      running: Object.entries(grabStatus).filter(([, g]) => g.state === 'running').map(([id, g]) => ({ id, msg: g.msg, accts: g.accts || [] })),
      sch: [...scheduledGrabs.entries()].filter(([, e]) => !e.cancelled).map(([id, e]) => ({ id, hdmc: e.act.hdmc, bmkssj: e.act.bmkssj })), // v20.0: 手机页点阵屏
      acts, logs: logs.slice(-40).map(clean),
      stats: { enrolledCount: routes._stats.enrolledCount, credits: routes._stats.credits, cycs: routes._stats.cycs },
      enrolledList: activitiesCache.filter((a) => a.bmzt === 1).slice(0, 40).map((a) => ({ id: a.id, hdmc: a.hdmc, hdlx: a.hdlx || '', bmkssj: a.bmkssj, xf: a.xf ?? null })),
      clockOff: Math.round(clockOffset),
      sys: { // v33.1: 手机页「挂机状态」卡 — 只读运行概览(不含文件/路径等敏感信息)
        clockOk: !!clockCalibratedAt,
        backflow: grabLeaks.size, backflowSec: backflowIvSec(),
        intervalMs: cfg.grabIntervalMs, autoTune: cfg.autoTune !== false,
        memMb: Math.round(process.memoryUsage().rss / 1048576),
        uptimeMin: Math.round(process.uptime() / 60),
        node: process.version,
      },
      now,
    };
  },
  // v24: 手机端远程启停监控 (受限白名单内, 其余高危接口仍不可达)
  'POST /api/phone/monitor': async (b) => {
    if (b.action === 'start') {
      if (!(await whoami())) return { ok: false, error: '登录状态无效, 请在电脑端重新登录' };
      startMonitor(); await refreshActivities();
    } else stopMonitor();
    log(b.action === 'start' ? '📱 手机端: 监控已启动' : '📱 手机端: 监控已停止');
    return { ok: true };
  },
  // v24: 手机端按需拉取详细成绩单 (打开成绩单页时才调用)
  'GET /api/phone/report': async () => routes['GET /api/report'](),
  'POST /api/phone/grab': async (b) => {
    const kw = String(b.id || b.keyword || '').trim();
    const list = activitiesCache.length ? activitiesCache : await refreshActivities();
    const act = list.find((a) => a.id === kw) || list.find((a) => a.hdmc.includes(kw));
    if (!act) return { ok: false, error: '未找到匹配活动' };
    if (!(await whoami())) return { ok: false, error: '登录状态无效, 请先在电脑端重新登录' };
    if (grabRunningIds.has(act.id)) return { ok: false, error: '该活动已在抢报中' };
    runGrab(act, cfg.grabDurationSec || 120);
    return { ok: true, msg: `已在后台开始抢「${act.hdmc}」` };
  },
  'POST /api/phone/stop': async (b) => {
    const id = String(b.id || '');
    if (!grabRunningIds.has(id)) return { ok: false, error: '该活动不在抢报中' };
    grabCancelSet.add(id);
    return { ok: true, msg: '停止指令已发出, 引擎将在本轮结束后退出' };
  },
  'POST /api/phone/cancel': async (b) => {
    const e = scheduledGrabs.get(b.id);
    if (!e) return { ok: false, error: '该活动不在预约列表' };
    e.cancelled = true; scheduledGrabs.delete(b.id);
    delete monitor.state.notified[b.id + ':grab']; saveMState();
    grabStatus[b.id] = { state: 'cancelled', msg: '已取消预约', ts: Date.now() };
    log(`已取消预约: ${e.act.hdmc}`);
    return { ok: true };
  },
  'GET /api/phone/logs': async () => ({ ok: true, logs: logs.slice(-80) }),
  // v24.2: 手机端活动列表 — 全量活动 (时刻表只给 30 场), ?refresh=1 强制同步学校
  'GET /api/phone/acts': async (b, q) => {
    if (q && q.get('refresh') === '1') { await refreshActivities(); routes._actsTs = Date.now(); }
    else if (!routes._actsTs || Date.now() - routes._actsTs > 45_000) { routes._actsTs = Date.now(); await refreshActivities(); }
    const acts = activitiesCache.map((a) => {
      const det = detailCache.get(a.id);
      const sch = scheduledGrabs.get(a.id);
      return {
        id: a.id, hdmc: a.hdmc, hdlx: a.hdlx, hddd: a.hddd,
        bmkssj: a.bmkssj, bmjssj: a.bmjssj, hdkssj: a.hdkssj, bmzt: a.bmzt,
        cap: det?.cap ?? null, xf: det?.xf ?? null,
        full: fullSet.has(a.id),
        grab: grabStatus[a.id] ? { state: grabStatus[a.id].state, msg: grabStatus[a.id].msg } : null,
        scheduled: !!(sch && !sch.cancelled),
      };
    });
    return { ok: true, count: acts.length, types: [...new Set(activitiesCache.map((a) => a.hdlx))].filter(Boolean), acts };
  },
  // v24.2: 手机端手动预约 — 到点自动抢 (与监控预约同一套 runGrabAt 通道)
  'POST /api/phone/schedule': async (b) => {
    const id = String(b.id || '').trim();
    const list = activitiesCache.length ? activitiesCache : await refreshActivities();
    const act = list.find((a) => a.id === id);
    if (!act) return { ok: false, error: '未找到该活动' };
    if (!(await whoami())) return { ok: false, error: '登录状态无效, 请先在电脑端重新登录' };
    if (act.bmzt === 1) return { ok: false, error: '该活动已报名, 无需预约' };
    if (fullSet.has(act.id)) return { ok: false, error: '该活动已满员' };
    if (scheduledGrabs.has(act.id)) return { ok: false, error: '该活动已在预约列表' };
    const bmT = parseCn(act.bmkssj);
    if (!bmT) return { ok: false, error: '开报时间无法解析' };
    if (bmT <= Date.now() + clockOffset) return { ok: false, error: '报名已开始, 请直接抢' };
    const entry = { act, cancelled: false };
    scheduledGrabs.set(act.id, entry);
    manualCancelSet.delete(act.id); saveManualCancel(); // v31.6 (B1): 手机重新预约 = 解除取消防重抢
    grabStatus[act.id] = { state: 'scheduled', msg: `已预约: ${new Date(bmT).toTimeString().slice(0, 8)} 到点自动抢`, ts: Date.now() };
    log(`📱 手机端预约自动抢: ${act.hdmc} (${((bmT - Date.now() - clockOffset) / 1000).toFixed(0)}s 后)`);
    runGrabAt(act, entry).catch((e) => log('预约抢报出错:', e.message));
    return { ok: true, msg: `已预约「${act.hdmc}」, ${new Date(bmT).toTimeString().slice(0, 8)} 到点自动抢` };
  },
  // v33.9: 抢报引擎全链路演练 — 假活动+虚拟开报时刻走一遍 runGrabAt 全流程(预热硬截止/保温/抢跑/散弹/裁决),
  // 服务器对不存在/未开放的活动只会拒绝, 零风险; 有抢报运行中或 3 分钟内有真实预约时拒绝演练(避免请求互扰)
  'POST /api/debug/rehearsal': async (b) => {
    if (grabActive > 0 || grabRunningIds.size) return { ok: false, error: '有抢报运行中, 拒绝演练' };
    const soon = [...scheduledGrabs.values()].some((e) => { const t = parseCn(e.act.bmkssj); return t && t - Date.now() - clockOffset < 180_000; });
    if (soon) return { ok: false, error: '3 分钟内有真实预约, 拒绝演练(避免请求互扰)' };
    const inSec = Math.max(20, Math.min(120, Math.round(Number(b?.inSec) || 45)));
    const T = new Date(Date.now() + clockOffset + inSec * 1000);
    const pad = (n) => String(n).padStart(2, '0');
    const bmkssj = `${T.getFullYear()}-${pad(T.getMonth() + 1)}-${pad(T.getDate())} ${pad(T.getHours())}:${pad(T.getMinutes())}:${pad(T.getSeconds())}`;
    const act = { id: 'd' + crypto.randomBytes(15).toString('hex'), hdmc: `【演练】抢报引擎全链路 (${inSec}s 后虚拟开报)`, hdlx: '演练', bmkssj };
    const entry = { act, cancelled: false };
    scheduledGrabs.set(act.id, entry);
    log(`🧪 演练开始: 虚拟开报时刻 ${bmkssj} (${inSec}s 后), 全程约 ${(inSec + 70).toFixed(0)}s`);
    runGrabAt(act, entry).catch((e) => log('演练出错:', e.message));
    return { ok: true, msg: `演练已启动, ${inSec}s 后虚拟开报; 看日志验证: 连接预热→保温×N→T-2s 抢跑散弹→开放后风暴` };
  },
  'POST /api/phone/sms': async (b) => {
    const c = String(b.code || '').trim().replace(/[\uFF10-\uFF19]/g, (d) => String.fromCharCode(d.charCodeAt(0) - 65248)).replace(/[^0-9A-Za-z]/g, '');
    if (!/^[0-9A-Za-z]{4,8}$/.test(c)) return { ok: false, error: '验证码格式不对(4-8 位字母数字)' };
    if (!smsWaiter) return { ok: false, error: '当前没有等待验证码的登录流程' };
    const w = smsWaiter; smsWaiter = null; w(c);
    return { ok: true, msg: '验证码已提交, 请留意结果推送' };
  },
  'POST /api/phone/relogin': async () => {
    if (grabActive > 0) return { ok: false, error: '抢报运行中, 稍后再重登' };
    autoLogin().then(() => { push('✅ 手机端重登成功', '主账号登录态已恢复'); }).catch((e) => { push('❌ 手机端重登失败', e.message); });
    return { ok: true, msg: '重登已在后台开始, 结果会推送到群里' };
  },
  'POST /api/phone/unpair': async (b, q, req) => {
    const sid = checkSession(req);
    if (sid) sessions.delete(sid);
    return { ok: true, msg: '本设备会话已撤销' };
  },
};
async function phonePanelData() {
  const base = { on: PHONE.on, url: PHONE.url, pairCode: PHONE.pairCode, expire: PHONE.pairExpire, paired: [...sessions.values()].length };
  if (PHONE.on && PHONE.url) {
    try {
      const require_ = createRequire(import.meta.url);
      const QR = require_(path.join(__dirname, 'node_modules/qrcode'));
      base.qr = await QR.toDataURL(PHONE.url, { width: 220, margin: 1 });
    } catch { /* qrcode 未安装, 页面显示地址让手机手动打开 */ }
  }
  return base;
}

const server = http.createServer(async (req, res) => {
  res.setHeader('cache-control', 'no-store, must-revalidate');
  const u = new URL(req.url, 'http://localhost');
  const key = req.method + ' ' + u.pathname;
  const local = isLocalReq(req);
  // 写请求一律校验 Origin(含本机): 恶意网页的 cross-origin POST 在这里被拦下
  if (req.method !== 'GET' && req.method !== 'HEAD' && !originOk(req)) {
    log('⛔ 已拒绝跨源写请求:', u.pathname, 'Origin=' + (req.headers.origin || '(无)'));
    res.writeHead(403, { 'content-type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ ok: false, error: '跨源请求已拒绝' }));
    return;
  }
  // 远程请求(隧道/代理): 会话感知放行 —
  //   无会话: 只允许手机页本体 + 配对接口
  //   有会话: 只允许 /api/phone/* 白名单(8 项受限操作), 高危接口(config/account/shutdown/monitor...)永远不可达
  if (!local) {
    const sid = checkSession(req);
    const isPhoneApi = /^\/api\/phone\//.test(u.pathname);
    const isPhonePublic = isPhoneApi && ['POST /api/phone/pair', 'GET /api/phone/pair-state'].includes(key);
    const isPhonePage = (u.pathname === '/' || u.pathname === '/index.html') && req.method === 'GET';
    const isCineAsset = /^\/cine\/[A-Za-z0-9._-]+\.webp$/.test(u.pathname) && req.method === 'GET'; // v24: 手机页开场花园素材 (只读 webp)
    // v32.0: PWA 与日历订阅的公开资源 — manifest/图标无敏感数据; ics 只含已报名活动的名称/时间/地点
    const isPublicAsset = (u.pathname === '/manifest.webmanifest' || u.pathname.startsWith('/icons/') || u.pathname === '/api/calendar.ics') && req.method === 'GET';
    if (!sid && !(isPhonePublic || isPhonePage || isCineAsset || isPublicAsset)) {
      res.writeHead(401, { 'content-type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(DENIED_REMOTE));
      return;
    }
    if (sid && !(isPhoneApi || isPhonePage || isCineAsset)) {
      res.writeHead(403, { 'content-type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: false, error: '远程会话为受限白名单, 此接口仅限本机控制台' }));
      return;
    }
  }
  // 学校消息附件下载: 经 CDP 页内 fetch(带登录态)取文件流, 浏览器端无需再登录
  if (u.pathname === '/api/msg-file' && req.method === 'GET') {
    try {
      res.setHeader('content-type', 'application/json; charset=utf-8');
      const fileUrl = u.searchParams.get('u') || '';
      const fname = (u.searchParams.get('name') || '附件').replace(/[\\/:*?"<>|]/g, '_');
      // v31.5 (P0-5): 域名白名单 — 学校消息附件只可能来自教务域, 杜绝半开放代理
      if (!/^(https:\/\/)([a-z0-9-]+\.)*tjise\.edu\.cn(\/|$)/i.test(fileUrl)) {
        res.end(JSON.stringify({ ok: false, error: '仅允许 tjise.edu.cn 域内附件' })); return;
      }
      const r = await routes._msgFileFetch(fileUrl);
      if (!r.ok) { res.end(JSON.stringify({ ok: false, error: r.error || '取文件失败' })); return; }
      res.setHeader('content-type', r.mime);
      res.setHeader('content-disposition', `attachment; filename*=UTF-8''${encodeURIComponent(fname)}`);
      res.end(Buffer.from(r.b64, 'base64'));
    } catch (e) { try { res.end(JSON.stringify({ ok: false, error: e.message })); } catch { /* ignore */ } }
    return;
  }
  // v32.0: PWA — 应用清单与图标 (手机「添加到主屏幕」)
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
      const buf = fs.readFileSync(path.join(__dirname, 'icons', nm));
      res.writeHead(200, { 'content-type': 'image/png', 'cache-control': 'public, max-age=604800' });
      res.end(buf);
    } catch { res.writeHead(404); res.end(); }
    return;
  }
  // v26: 开场滚动电影素材 (本地文件, 离线可用; 只允许读 assets/cine 下的 webp)
  if (req.method === 'GET' && u.pathname.startsWith('/cine/')) {
    const nm = u.pathname.slice(6).replace(/[^a-zA-Z0-9._-]/g, '');
    try {
      const buf = fs.readFileSync(path.join(__dirname, 'assets', 'cine', nm));
      res.writeHead(200, { 'content-type': 'image/webp', 'cache-control': 'public, max-age=604800' });
      res.end(buf);
    } catch {
      res.writeHead(404); res.end();
    }
    return;
  }
  const handler = routes[key] || phoneRoutes[key];
  if (handler) {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', async () => {
      try {
        const out = await handler(body ? JSON.parse(body) : {}, u.searchParams, req, res);
        // v32.0: 非JSON原始响应(iCal 订阅) — handler 返回 {__raw, __type} 时直出
        if (out && out.__raw !== undefined) {
          res.writeHead(200, { 'content-type': out.__type || 'text/plain; charset=utf-8' });
          res.end(out.__raw);
          return;
        }
        res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify(out));
      } catch (e) {
        log('接口出错:', key, e.message);
        res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: false, error: e.message }));
      }
    });
    return;
  }
  if (u.pathname === '/' || u.pathname === '/index.html') {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    // v19.0: 远程(经隧道)访问根路径返回受限手机页; 本机返回完整控制台
    res.end(local ? HTML : PHONE_HTML);
    return;
  }
  res.writeHead(404); res.end();
});

// ---------- UI ----------
const HTML = `<!DOCTYPE html>
<html lang="zh" data-theme="dark">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="theme-color" content="#0d0906">
<meta name="apple-mobile-web-app-capable" content="yes">
<meta name="apple-mobile-web-app-status-bar-style" content="black-translucent">
<link rel="manifest" href="/manifest.webmanifest">
<link rel="apple-touch-icon" href="/icons/icon-192.png">
<link rel="icon" type="image/png" href="/icons/icon-192.png">
<title>元小元活动助手</title>
<style>
@import url('https://fonts.googleapis.com/css2?family=Italiana&family=Limelight&family=Manrope:wght@300;400;500;600&display=swap');

/* ========== v25 · HiJOY editorial (黑场 + 纸白 #f5f2ec + Italiana 展示字) ========== */
:root{
  --bg:#000; --paper:#f5f2ec; --ink:#f5f2ec;
  --surface:#0b0b0a; --surface-2:#111110; --surface-3:#161614;
  --sub:rgba(245,242,236,.52); --faint:rgba(245,242,236,.32);
  --line:rgba(245,242,236,.14); --line-strong:rgba(245,242,236,.42);
  --ok:#a7d9b6; --warn:#efd09a; --err:#ff8264; --acc:#f5f2ec;
  --serif:"Italiana",Georgia,"Songti SC","SimSun",serif;
  --body:"Manrope",ui-sans-serif,-apple-system,"PingFang SC","Microsoft YaHei",sans-serif;
  --logo:"Limelight",Georgia,serif;
}
/* ========== v32.0 · 花园主题 (暗夜温室 — 取自植物铜版画: 近黑暖底/勃艮第红/芥末金/橄榄绿/象牙纸字) ========== */
html[data-theme="botanical"]{
  --bg:#0d0805; --paper:#e9dcbe; --ink:#efe3cf;
  --surface:#161006; --surface-2:#1c1308; --surface-3:#231a0e;
  --sub:rgba(233,220,190,.55); --faint:rgba(233,220,190,.34);
  --line:rgba(212,165,90,.20); --line-strong:rgba(212,165,90,.5);
  --ok:#9db878; --warn:#d9a441; --err:#c76b62; --acc:#d4a53a;
}
html[data-theme="botanical"] .side{background:linear-gradient(180deg,#170d04,#0d0805 42%)}
html[data-theme="botanical"] .card{border-color:var(--line)}
html[data-theme="botanical"] ::selection{background:var(--acc);color:#1a0f02}
/* 花园主题的植物线稿角饰: 卡片右上角一枝半透明叶脉 */
html[data-theme="botanical"] .card{position:relative;background-image:url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='120' height='120' viewBox='0 0 120 120'%3E%3Cg fill='none' stroke='%23d4a53a' stroke-opacity='.13' stroke-width='1'%3E%3Cpath d='M118 4C96 22 84 44 80 72'/%3E%3Cpath d='M104 26c-8-2-14-7-16-15M96 40c-8-1-15-5-19-13M90 56c-8 0-16-4-21-11M86 72c-7 1-15-2-21-8'/%3E%3C/g%3E%3C/svg%3E");background-repeat:no-repeat;background-position:top right}
html[data-theme="botanical"] .brand-mark{background:var(--acc);color:#1a0f02}
/* v32.0: 「系统」页组件 — 温室仪表 / 植物分隔线 / 金色衬线数字 */
.orn{display:flex;align-items:center;gap:12px;margin:2px 0 16px;color:var(--acc)}
.orn::before,.orn::after{content:'';flex:1;height:1px;background:linear-gradient(90deg,transparent,var(--line-strong),transparent)}
.orn svg{width:20px;height:20px;fill:none;stroke:currentColor;stroke-width:1.2;stroke-linecap:round;flex:none}
.orn b{font-family:var(--serif);font-weight:400;font-size:14px;letter-spacing:.22em}
.sysgrid{display:grid;grid-template-columns:repeat(auto-fill,minmax(148px,1fr));gap:10px}
.statbox{border:1px solid var(--line);border-radius:14px;padding:12px 14px;background:var(--surface)}
.statbox .k{font-size:9.5px;letter-spacing:.18em;color:var(--faint);text-transform:uppercase}
.statbox .v{font-family:var(--serif);font-size:21px;color:var(--ink);margin-top:6px;line-height:1.2;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.statbox.good .v{color:var(--acc)}
.statbox.bad{border-color:rgba(199,107,98,.4)}
.statbox.bad .v{color:var(--err)}
.statbox .s{font-size:10.5px;color:var(--sub);margin-top:4px}
.mini-table table{width:100%;border-collapse:collapse;font-size:12px}
.mini-table td,.mini-table th{padding:6px 8px;border-bottom:1px solid var(--line);text-align:left;color:var(--sub)}
.mini-table td:first-child{color:var(--ink)}
*{box-sizing:border-box;margin:0;padding:0}
html{scroll-behavior:smooth;-webkit-text-size-adjust:100%;color-scheme:dark}
body{background:var(--bg);color:var(--ink);min-height:100vh;font:13.5px/1.65 var(--body);-webkit-font-smoothing:antialiased;letter-spacing:.01em}
body::after{content:'';position:fixed;inset:0;pointer-events:none;z-index:1;opacity:.5;
  background-image:url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='140' height='140'%3E%3Cfilter id='n'%3E%3CfeTurbulence type='fractalNoise' baseFrequency='.85' numOctaves='3'/%3E%3CfeColorMatrix type='saturate' values='0'/%3E%3C/filter%3E%3Crect width='140' height='140' filter='url(%23n)' opacity='.055'/%3E%3C/svg%3E")}
::selection{background:var(--paper);color:#000}
::-webkit-scrollbar{width:9px;height:9px}
::-webkit-scrollbar-thumb{background:rgba(245,242,236,.18);border-radius:99px}
::-webkit-scrollbar-track{background:transparent}

@keyframes chIn{0%{opacity:0;filter:blur(6px);transform:translateY(.6em)}to{opacity:1;filter:none;transform:none}}
@keyframes lineIn{0%{opacity:0;transform:translateY(8px)}to{opacity:1;transform:none}}
@keyframes pop{0%{opacity:0;transform:scale(.94)}to{opacity:1;transform:none}}
@keyframes blink{0%,49%{opacity:1}50%,100%{opacity:.2}}
@keyframes drift1{0%,100%{transform:translate(-4%,2%) scale(1)}50%{transform:translate(5%,-3%) scale(1.1)}}
@keyframes drift2{0%,100%{transform:translate(3%,-2%) scale(1.06)}50%{transform:translate(-5%,4%) scale(.96)}}
@keyframes glowPulse{0%,100%{opacity:.55}50%{opacity:1}}
@keyframes dotP{0%,60%,to{opacity:.25}30%{opacity:1}}
@keyframes tick{from{transform:translateX(0)}to{transform:translateX(-50%)}}
@keyframes mwUp{from{transform:translateY(0)}to{transform:translateY(-50%)}}
@keyframes mwDown{from{transform:translateY(-50%)}to{transform:translateY(0)}}

/* ---- 布局 ---- */
.app{display:flex;min-height:100vh;position:relative;z-index:2}
.side{width:236px;flex:none;border-right:1px solid var(--line);padding:26px 16px 20px;display:flex;flex-direction:column;position:sticky;top:0;height:100vh;background:linear-gradient(180deg,#040403,#000 42%)}
.brand{display:flex;gap:12px;align-items:center;padding:2px 6px 26px}
.brand-mark{width:38px;height:38px;border-radius:50%;background:var(--paper);color:#000;display:grid;place-items:center;font:22px/1 var(--serif);flex:none;animation:pop .5s cubic-bezier(.2,.8,.2,1) both}
.brand-txt b{font-family:var(--serif);font-size:19px;letter-spacing:.14em;display:block;line-height:1.15;font-weight:400}
.brand-txt span{display:block;font-size:9px;letter-spacing:.26em;text-transform:uppercase;color:var(--faint);margin-top:5px}
nav{display:flex;flex-direction:column;gap:2px}
nav button{display:flex;align-items:center;gap:11px;width:100%;padding:10px 14px;border:1px solid transparent;background:transparent;border-radius:999px;color:var(--sub);font:inherit;font-size:12.5px;letter-spacing:.04em;cursor:pointer;text-align:left;transition:color .25s ease,border-color .25s ease,background-color .25s ease}
nav button:hover{color:var(--ink);border-color:var(--line)}
nav button.on{background:var(--paper);color:#000;border-color:var(--paper)}
nav button svg{width:15px;height:15px;fill:none;stroke:currentColor;stroke-width:1.5;stroke-linecap:round;flex:none;opacity:.9}
.side-foot{margin-top:auto;display:flex;flex-wrap:wrap;gap:6px;padding:16px 4px 0;border-top:1px solid var(--line)}
.side-note{width:100%;font-size:9.5px;letter-spacing:.06em;color:var(--faint);line-height:1.7;padding-top:4px}
.badge{padding:4px 11px;border-radius:999px;font-size:10px;font-weight:500;letter-spacing:.05em;border:1px solid var(--line);display:inline-block;color:var(--sub);background:transparent}
.b-ok{color:var(--ok);border-color:rgba(167,217,182,.35)}
.b-err{color:var(--err);border-color:rgba(255,130,100,.32)}
.b-warn{color:var(--warn);border-color:rgba(239,208,154,.32)}
.dot{width:6px;height:6px;border-radius:50%;background:var(--faint);display:inline-block;flex:none;animation:dotP 1.6s infinite}
.dot.ok{background:var(--ok)} .dot.sub{background:var(--faint)}
.main{flex:1;min-width:0;padding:34px 40px 80px;max-width:1180px;margin:0 auto}
.topbar h1{font-family:var(--serif);font-weight:400;font-size:clamp(30px,3.6vw,46px);line-height:1.12;letter-spacing:.005em}
.topbar h1 em{font-style:italic;letter-spacing:.01em}
.sub{font-size:10.5px;letter-spacing:.18em;text-transform:uppercase;color:var(--faint);margin-top:10px}
.spacer{flex:1}

/* ---- 跑马灯 ---- */
.ticker{position:relative;overflow:hidden;border-top:1px solid var(--line);border-bottom:1px solid var(--line);height:34px;display:flex;align-items:center;margin:20px 0 22px;animation:lineIn .5s .1s ease both}
.ticker::before,.ticker::after{content:'';position:absolute;top:0;bottom:0;width:90px;z-index:2;pointer-events:none}
.ticker::before{left:0;background:linear-gradient(90deg,#000,transparent)}
.ticker::after{right:0;background:linear-gradient(-90deg,#000,transparent)}
.ticker-track{display:flex;gap:42px;padding-left:20px;white-space:nowrap;animation:tick 46s linear infinite;font-size:9.5px;letter-spacing:.22em;text-transform:uppercase;color:var(--faint);will-change:transform}
.ticker:hover .ticker-track{animation-play-state:paused}
.ticker-track>span{display:flex;gap:42px;align-items:center;flex:none}
.ticker-track b{color:var(--sub);font-weight:500}
.tsep{color:rgba(245,242,236,.18);font-style:normal;font-size:7px}

/* ---- 卡片 ---- */
.card{background:linear-gradient(180deg,#080807,#050504);border:1px solid var(--line);border-radius:20px;padding:20px;transition:border-color .4s cubic-bezier(.2,.8,.2,1),box-shadow .5s cubic-bezier(.2,.8,.2,1),transform .5s cubic-bezier(.2,.8,.2,1);animation:chIn .7s cubic-bezier(.2,.7,.2,1) both}
.card:hover{border-color:rgba(245,242,236,.28);box-shadow:0 30px 60px -40px rgba(245,242,236,.35)}
.card h3{font-size:11px;font-weight:500;letter-spacing:.16em;text-transform:uppercase;margin-bottom:14px;display:flex;align-items:center;gap:9px;color:var(--ink)}
.hint{font-size:11px;color:var(--sub);line-height:1.7;font-weight:300}
.kv{display:flex;justify-content:space-between;gap:12px;padding:8px 0;font-size:12.5px;border-bottom:1px solid var(--line)}
.kv:last-child{border-bottom:none}
.kv>span:first-child{color:var(--sub);font-size:11.5px;letter-spacing:.03em}
.kv b{font-weight:500;font-variant-numeric:tabular-nums;text-align:right}
.row{display:flex;gap:8px;align-items:flex-end;flex-wrap:wrap}
.searchrow{display:flex;gap:8px;margin-bottom:10px}
.searchrow input{flex:1}
.grid2{display:grid;grid-template-columns:1fr 1fr;gap:16px;margin-top:16px}
.wb{display:grid;grid-template-columns:1.62fr 1fr;gap:16px;margin-top:16px;align-items:start}
.plan{display:flex;flex-direction:column;gap:16px}

/* ---- 表单 / 按钮 ---- */
input,select{background:transparent;border:1px solid var(--line);border-radius:999px;padding:9px 16px;font:inherit;font-size:12.5px;color:var(--ink);outline:none;transition:border-color .25s ease,background-color .25s ease}
input:focus,select:focus{border-color:var(--line-strong);background:rgba(245,242,236,.04)}
input::placeholder{color:rgba(245,242,236,.28)}
label{display:block;font-size:9.5px;letter-spacing:.16em;text-transform:uppercase;color:var(--faint);margin-bottom:6px}
input[type=checkbox]{width:14px;height:14px;accent-color:#f5f2ec;padding:0}
button{font-family:inherit}
.btn{appearance:none;white-space:nowrap;flex:none;border:1px solid var(--paper);background:var(--paper);color:#000;border-radius:999px;padding:10px 22px;font:inherit;font-size:11px;letter-spacing:.14em;text-transform:uppercase;font-weight:500;cursor:pointer;transition:background-color .3s ease,color .3s ease,border-color .3s ease,transform .3s ease;text-decoration:none;display:inline-block}
.btn:hover{background:transparent;color:var(--paper);border-color:var(--paper)}
.btn:active{transform:scale(.98)}
.btn.sm{padding:7px 15px;font-size:9.5px;letter-spacing:.12em}
.btn.ghost{background:transparent;color:var(--ink);border-color:var(--line-strong)}
.btn.ghost:hover{background:var(--paper);color:#000;border-color:var(--paper)}
.btn.gray{background:transparent;color:var(--sub);border-color:var(--line)}
.btn.gray:hover{color:var(--ink);border-color:var(--line-strong);background:transparent}
.btn.red{background:var(--err);color:#000;border-color:var(--err)}
.btn.red:hover{background:transparent;color:var(--err);border-color:var(--err)}
.btn:disabled{opacity:.28;pointer-events:none}

/* ---- hero: 电影感黑场 + 极光花瓣层 ---- */
.hero{position:relative;overflow:hidden;border:1px solid var(--line);border-radius:26px;padding:26px 30px 30px;margin-top:18px;background:#000;isolation:isolate}
.hero-stage{position:absolute;inset:-6%;z-index:0;pointer-events:none;overflow:hidden;transform:translate3d(var(--px,0px),var(--py,0px),0);transition:transform .8s cubic-bezier(.2,.7,.2,1)}
.hero-stage i{position:absolute;display:block;border-radius:50%;filter:blur(56px);opacity:.5;will-change:transform}
.hero-stage .b1{width:60%;height:150%;left:-12%;top:-40%;background:radial-gradient(circle,rgba(245,242,236,.22),rgba(245,242,236,0) 66%);animation:drift1 26s ease-in-out infinite}
.hero-stage .b2{width:46%;height:120%;right:-8%;top:-25%;background:radial-gradient(circle,rgba(245,242,236,.17),rgba(245,242,236,0) 68%);animation:drift2 32s ease-in-out infinite}
.hero-stage .b3{width:70%;height:90%;left:18%;bottom:-55%;background:radial-gradient(circle,rgba(255,235,210,.10),rgba(0,0,0,0) 70%);animation:drift1 38s ease-in-out infinite reverse}
.hero-stage .orbit{position:absolute;left:50%;top:52%;width:min(58vw,560px);aspect-ratio:1;transform:translate(-50%,-50%);border:1px solid rgba(245,242,236,.09);border-radius:50%;filter:none;opacity:1}
.hero-stage .orbit2{position:absolute;left:50%;top:52%;width:min(42vw,400px);aspect-ratio:1;transform:translate(-50%,-50%);border:1px solid rgba(245,242,236,.07);border-radius:50%;filter:none;opacity:1}
/* v30: hero 花园边框 — 玫瑰冠/鸢尾冠/花环/草丛/枝叶/罂粟/眼藤/手/驻足蝴蝶 (压暗 + 轻微摆动, 随 hero-stage 指针视差) */
.hero-garden{position:absolute;inset:0;z-index:0;pointer-events:none}
.hero-garden img{position:absolute;left:var(--x);top:var(--y);width:var(--w);transform:translate(-50%,-50%) rotate(var(--r,0deg));filter:brightness(var(--b,.62)) saturate(.92);will-change:transform}
.hero-garden img.sway{animation:gSway var(--sd,9s) ease-in-out infinite alternate}
.hero-garden img.flap{animation:gFlap var(--fd,6.5s) ease-in-out infinite}
@keyframes gSway{from{transform:translate(-50%,-50%) rotate(var(--r,0deg))}to{transform:translate(-50%,-50%) rotate(calc(var(--r,0deg) + 2.4deg)) translateY(-7px)}}
@keyframes gFlap{0%,100%{transform:translate(-50%,-50%) rotate(var(--r,0deg)) scaleX(var(--fx,1))}50%{transform:translate(-50%,-50%) rotate(calc(var(--r,0deg) + 5deg)) scaleX(calc(var(--fx,1)*.72))}}
@media (prefers-reduced-motion: reduce){.hero-garden img.sway,.hero-garden img.flap{animation:none}}
.hero-top,.led,.led-meta{position:relative;z-index:2}
.hero-top{display:flex;align-items:center;justify-content:space-between;gap:10px}
.hero-chip{display:inline-block;font-size:8.5px;letter-spacing:.3em;text-transform:uppercase;font-weight:500;color:var(--paper);border:1px solid var(--line-strong);padding:5px 14px;border-radius:999px}
.led{display:block;text-align:left;font-family:var(--serif);font-size:clamp(52px,8.4vw,104px);line-height:1.06;letter-spacing:.03em;color:var(--paper);padding:18px 0 6px;margin:0;font-variant-numeric:tabular-nums;user-select:none;background:none;text-shadow:0 0 42px rgba(245,242,236,.18);overflow:visible}
.led::before,.led::after{display:none}
.led.live{color:#ff9d7e;text-shadow:0 0 46px rgba(255,130,100,.4);animation:glowPulse 2.4s ease-in-out infinite}
.led.idle{color:rgba(245,242,236,.22);text-shadow:none}
.led .col{animation:blink 1s step-end infinite}
.led-meta{margin-top:8px;text-align:left}
.hero-cta{position:relative;z-index:2;margin-top:24px;display:flex;gap:14px;align-items:center;flex-wrap:wrap}
.hero-cta .mini{font-size:8.5px;letter-spacing:.24em;text-transform:uppercase;color:var(--faint)}
.hero-name{font-size:10.5px;letter-spacing:.14em;text-transform:uppercase;color:var(--faint);overflow:hidden;text-overflow:ellipsis;white-space:nowrap;display:block}

/* ---- 时刻表 ---- */
.morefilter{margin:4px 0 10px}
.morefilter:not(.open){display:none}
.chips{margin-bottom:4px}
.chip{display:inline-block;padding:5px 13px;border-radius:999px;border:1px solid var(--line);background:transparent;font-size:10.5px;letter-spacing:.06em;color:var(--sub);cursor:pointer;transition:background-color .25s ease,border-color .25s ease,color .25s ease;margin:0 6px 6px 0;user-select:none}
.chip:hover{border-color:var(--line-strong);color:var(--ink)}
.chip.on{background:var(--paper);color:#000;border-color:var(--paper)}
.grp-h{display:flex;align-items:center;gap:10px;margin:22px 0 10px;font-size:9.5px;letter-spacing:.2em;text-transform:uppercase;color:var(--sub)}
.grp-h::before{content:'';width:5px;height:5px;background:var(--paper);border-radius:50%;flex:none}
.grp-h b{font-weight:500;color:var(--ink);letter-spacing:.18em}
.act-card{position:relative;background:rgba(245,242,236,.02);border:1px solid var(--line);border-radius:18px;padding:15px 17px;display:flex;gap:14px;align-items:flex-start;justify-content:space-between;transition:border-color .35s ease,background-color .35s ease,transform .45s cubic-bezier(.2,.8,.2,1);margin-bottom:9px;overflow:hidden}
.act-card::before{content:'';position:absolute;left:0;top:0;bottom:0;width:1px;background:linear-gradient(180deg,transparent,rgba(245,242,236,.5),transparent);opacity:0;transition:opacity .4s ease}
.act-card:hover{border-color:rgba(245,242,236,.32);background:rgba(245,242,236,.04);transform:translateY(-2px)}
.act-card:hover::before{opacity:1}
.act-card.dead{opacity:.4}
.act-title{font-size:13.5px;font-weight:500;line-height:1.55;letter-spacing:.01em}
.act-meta{font-size:10.5px;color:var(--sub);margin-top:7px;display:flex;flex-wrap:wrap;gap:5px 16px;line-height:1.7;letter-spacing:.05em}
.act-side{text-align:right;flex:none}
.act-state{font-size:9.5px;font-weight:500;letter-spacing:.14em;text-transform:uppercase}
.st-ok{color:var(--ok)} .st-err{color:var(--err)} .st-warn{color:var(--warn)} .st-sub{color:var(--sub)} .st-acc{color:var(--paper)}
.tag{display:inline-block;padding:3px 10px;border-radius:999px;font-size:9.5px;letter-spacing:.08em;border:1px solid var(--line);background:transparent;color:var(--sub);vertical-align:1px;margin-right:2px}
.conflict-tag{display:inline-block;position:relative;color:var(--err);font-size:9.5px;letter-spacing:.08em;border:1px solid rgba(255,130,100,.4);background:rgba(255,130,100,.08);border-radius:999px;padding:3px 11px;cursor:help;vertical-align:1px}
.conflict-tip{display:none;position:absolute;z-index:30;top:calc(100% + 10px);left:-8px;width:308px;background:#0a0a09;border:1px solid var(--line-strong);border-radius:16px;padding:16px;box-shadow:0 40px 80px -30px rgba(0,0,0,.9);text-align:left;cursor:default}
.conflict-tag:hover .conflict-tip{display:block;animation:lineIn .3s ease both}
.conflict-tip h5{font-size:10px;letter-spacing:.16em;text-transform:uppercase;margin-bottom:10px;color:var(--err);font-weight:500}
.timebar{position:relative;height:8px;background:rgba(245,242,236,.07);border-radius:99px;margin-top:6px;overflow:hidden}
.timebar .bar{position:absolute;top:2px;bottom:2px;border-radius:99px}
.timebar .bar.a{background:var(--paper)}
.timebar .bar.b{background:var(--err)}

/* ---- 报名计划任务 ---- */
.plan-task{background:rgba(245,242,236,.035);border:1px solid var(--line);border-radius:14px;padding:12px 14px;margin-bottom:8px;transition:background-color .3s ease,border-color .3s ease}
.plan-task:hover{background:rgba(245,242,236,.06);border-color:rgba(245,242,236,.24)}
.pt-top{display:flex;justify-content:space-between;gap:10px;align-items:center;font-size:12.5px}
.pt-name{font-weight:500;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.pt-meta{font-size:10px;letter-spacing:.05em;color:var(--sub);margin-top:5px;display:flex;gap:12px;flex-wrap:wrap}
.pt-cd{color:var(--paper);font-family:var(--serif);font-size:15px;letter-spacing:.05em;font-variant-numeric:tabular-nums}
.statmini{display:flex;gap:8px;margin-top:14px}
.sb{flex:1;border:1px solid var(--line);border-radius:14px;padding:12px 8px;text-align:center}
.sb b{display:block;font-family:var(--serif);font-size:22px;font-weight:400;letter-spacing:.02em;font-variant-numeric:tabular-nums}
.sb span{font-size:9px;letter-spacing:.14em;text-transform:uppercase;color:var(--faint)}

/* ---- 手风琴 ---- */
.tnode{padding:10px 8px}
.tnode+.tnode{border-top:1px solid var(--line)}
.tnode-head{display:flex;align-items:center;gap:10px;font-size:12.5px;font-weight:500;letter-spacing:.03em;cursor:pointer;padding:7px 2px;border-radius:10px;user-select:none;transition:color .25s ease}
.tnode-head:hover{color:var(--paper)}
.tarrow{display:inline-block;transition:transform .3s cubic-bezier(.2,.8,.2,1);color:var(--faint);font-size:10px}
.tnode.open>.tnode-head .tarrow{transform:rotate(90deg)}
.tn-meta{margin-left:auto}
.tnode-body{display:none;padding:14px 4px 4px}
.tnode.open>.tnode-body{display:block;animation:lineIn .4s cubic-bezier(.2,.7,.2,1) both}

/* ---- 表格 ---- */
table{width:100%;border-collapse:collapse;font-size:12px}
thead th{text-align:left;font-size:9px;text-transform:uppercase;letter-spacing:.16em;color:var(--faint);font-weight:500;padding:8px;border-bottom:1px solid var(--line)}
tbody tr{transition:background-color .25s ease}
tbody tr:hover{background:rgba(245,242,236,.03)}
tbody td{padding:8px;border-bottom:1px solid rgba(245,242,236,.07);font-variant-numeric:tabular-nums;color:var(--sub)}
.rank-grid{display:grid;gap:9px}
.rank-grid .lbl{display:flex;justify-content:space-between;font-size:10.5px;letter-spacing:.05em;color:var(--sub)}
.rank-grid .v{height:6px;background:rgba(245,242,236,.08);border-radius:99px;overflow:hidden;position:relative}
.rank-grid .v i{position:absolute;left:0;top:0;bottom:0;background:var(--paper);border-radius:99px;transition:width .8s cubic-bezier(.2,.8,.2,1)}
.rank-box{border:1px solid var(--line);border-radius:14px;padding:13px 15px;font-size:12px;margin-top:8px;background:rgba(245,242,236,.02)}

/* ---- 日志 ---- */
#logs{background:#050505;border:1px solid var(--line);color:rgba(245,242,236,.78);font:11px/1.85 ui-monospace,Consolas,"SF Mono",monospace;border-radius:14px;padding:15px 17px;max-height:520px;overflow:auto;white-space:pre-wrap;word-break:break-all;letter-spacing:.01em}

/* ---- 弹层 ---- */
.modal-mask{position:fixed;inset:0;background:rgba(0,0,0,.72);backdrop-filter:blur(10px);-webkit-backdrop-filter:blur(10px);z-index:50;display:none;align-items:flex-start;justify-content:center;padding:7vh 16px 16px;overflow:auto}
.modal-mask.show{display:flex}
.modal{background:#080807;border-radius:22px;padding:26px;max-width:640px;width:100%;animation:chIn .4s cubic-bezier(.2,.8,.2,1) both;border:1px solid var(--line-strong)}
.modal h4{font-family:var(--serif);font-size:24px;font-weight:400;letter-spacing:.01em;margin-bottom:12px}
.terms-tabs{display:flex;gap:6px;margin:14px 0}
.terms-tabs button{border:1px solid var(--line);background:transparent;color:var(--sub);border-radius:999px;padding:6px 16px;font:inherit;font-size:10.5px;letter-spacing:.1em;cursor:pointer;transition:.25s ease}
.terms-tabs button.on{background:var(--paper);color:#000;border-color:var(--paper)}
.terms-body{border:1px solid var(--line);border-radius:14px;padding:16px;font-size:12px;line-height:1.9;color:var(--sub);max-height:44vh;overflow:auto;white-space:pre-wrap;background:rgba(245,242,236,.02)}
.terms-foot{display:flex;align-items:center;gap:10px;margin-top:16px;flex-wrap:wrap}
.toast{position:fixed;left:50%;bottom:30px;transform:translate(-50%,16px);background:var(--paper);color:#000;padding:12px 22px;border-radius:999px;font-size:11.5px;letter-spacing:.06em;opacity:0;transition:.35s cubic-bezier(.2,.8,.2,1);pointer-events:none;max-width:82%;z-index:60;box-shadow:0 30px 60px -20px rgba(0,0,0,.9)}
.toast.show{opacity:1;transform:translate(-50%,0)}

/* ---- 入场节奏 ---- */
.plan>.card:nth-child(2){animation-delay:.08s}
.plan>.card:nth-child(3){animation-delay:.16s}
.plan>.card:nth-child(4){animation-delay:.24s}
.grid2>.card:nth-child(2){animation-delay:.1s}

/* ---- 开报日历 ---- */
.cal-day{display:flex;gap:16px;padding:12px 0;border-bottom:1px solid var(--line);align-items:flex-start}
.cal-day:last-child{border-bottom:none}
.cal-date{flex-shrink:0;width:66px;text-align:center;border:1px solid var(--line);border-radius:999px;padding:9px 4px;background:transparent}
.cal-date b{display:block;font-family:var(--serif);font-size:17px;font-weight:400;letter-spacing:.02em;color:var(--ink)}
.cal-date span{display:block;font-size:8.5px;color:var(--faint);letter-spacing:.16em;margin-top:2px;text-transform:uppercase}
.cal-date.today{background:var(--paper);border-color:var(--paper)}
.cal-date.today b,.cal-date.today span{color:#000}
.cal-items{flex:1;min-width:0;display:flex;flex-direction:column;gap:6px}
.cal-item{display:flex;align-items:center;gap:12px;font-size:12px;padding:8px 14px;border:1px solid var(--line);border-radius:999px;background:transparent;transition:border-color .3s ease,background-color .3s ease}
.cal-item:hover{border-color:rgba(245,242,236,.3);background:rgba(245,242,236,.03)}
.cal-item .t{font-variant-numeric:tabular-nums;color:var(--faint);flex-shrink:0;font-size:10.5px;letter-spacing:.08em}
.cal-item .nm{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;flex:1;min-width:0;color:var(--ink)}
.cal-item .st{flex-shrink:0;font-size:9px;letter-spacing:.12em;text-transform:uppercase;padding:3px 10px;border-radius:999px;border:1px solid var(--line)}
.cal-item .st.open{color:var(--ok);border-color:rgba(167,217,182,.36)}
.cal-item .st.done{color:var(--faint);border-color:var(--line)}
.cal-item .st.miss{color:var(--warn);border-color:rgba(239,208,154,.34)}
.cal-item .st.full{color:var(--err);border-color:rgba(255,130,100,.34)}
.cal-item .st.sched{color:var(--paper);border-color:rgba(245,242,236,.42)}

/* ---- 模块墙 ---- */
.modwall{margin-top:16px;border:1px solid var(--line);border-radius:26px;background:#000;position:relative;overflow:hidden}
.modwall .mw-clip{display:flex;gap:10px;height:300px;padding:14px;overflow:hidden;
  mask-image:linear-gradient(180deg,transparent,#000 16%,#000 84%,transparent);
  -webkit-mask-image:linear-gradient(180deg,transparent,#000 16%,#000 84%,transparent)}
.mw-col{flex:1;min-width:0;display:flex;flex-direction:column;gap:10px;animation:mwUp var(--d,28s) linear infinite;animation-delay:var(--dl,0s)}
.mw-col.rev{animation-name:mwDown}
.modwall:hover .mw-col{animation-play-state:paused}
.mw-tile{flex-shrink:0;border:1px solid var(--line);border-radius:16px;background:rgba(245,242,236,.02);padding:15px;cursor:pointer;transition:border-color .35s ease,background-color .35s ease,transform .35s ease;text-align:left;font:inherit;color:var(--ink)}
.mw-tile:hover{border-color:var(--paper);background:rgba(245,242,236,.05);transform:translateY(-2px)}
.mw-tile .ic{width:32px;height:32px;border-radius:50%;display:grid;place-items:center;font-size:15px;margin-bottom:11px;background:transparent;border:1px solid var(--line-strong)}
.mw-tile b{display:block;font-size:12px;font-weight:500;letter-spacing:.06em}
.mw-tile span{display:block;font-size:9.5px;letter-spacing:.05em;color:var(--faint);margin-top:5px;line-height:1.6}
.mw-art{flex-shrink:0;border-radius:16px;display:grid;place-items:center;overflow:hidden}
.mw-art.sans{background:#f5f2ec;color:#000;font-family:var(--serif);font-style:italic;font-size:19px;letter-spacing:.06em;letter-spacing:.02em;min-height:100px;
  background-image:radial-gradient(circle at 1px 1px,rgba(0,0,0,.16) 1px,transparent 1.5px);background-size:12px 12px}
.mw-art.dark{background:rgba(245,242,236,.03);border:1px solid var(--line);min-height:80px}
.mw-art.dark i{font-style:normal;color:var(--ink);font-size:10px;letter-spacing:.2em;text-transform:uppercase;background:transparent;border:1px solid var(--line-strong);padding:8px 18px;border-radius:999px}
.mw-art.word{background:var(--paper);min-height:92px}
.mw-art.word b{font-family:var(--serif);font-size:17px;font-weight:400;color:#000;letter-spacing:.02em;line-height:1.3;text-align:center;padding:0 10px;white-space:normal}
.mw-art.word b i{font-style:italic;font-weight:400}
.mw-pill{position:absolute;left:50%;top:50%;transform:translate(-50%,-50%);background:var(--paper);color:#000;font-size:9.5px;letter-spacing:.2em;text-transform:uppercase;font-weight:500;padding:12px 26px;border-radius:999px;box-shadow:0 20px 50px rgba(0,0,0,.8);pointer-events:none;z-index:3}
.mw-hint{position:absolute;right:18px;top:14px;font-size:8.5px;letter-spacing:.24em;text-transform:uppercase;color:var(--faint);z-index:3;background:#000;border:1px solid var(--line);border-radius:999px;padding:5px 13px}

/* ---- 滚动浮现 ---- */
.reveal{opacity:0;transform:translateY(26px);filter:blur(6px);transition:opacity .9s cubic-bezier(.2,.7,.2,1),transform .9s cubic-bezier(.2,.7,.2,1),filter .9s ease}
.reveal.in{opacity:1;transform:none;filter:none}

@media(max-width:960px){
  .app{flex-direction:column}
  .side{position:static;width:100%;height:auto;flex-direction:row;align-items:center;flex-wrap:wrap;padding:14px;border-right:none;border-bottom:1px solid var(--line);gap:6px;background:#000}
  .brand{padding:0 10px 0 0}
  .side-foot{margin-top:0;border-top:none;padding:0 0 0 6px}
  .side-note{display:none}
  nav{flex-direction:row;flex:1;gap:2px;flex-wrap:wrap}
  nav button{width:auto;padding:8px 12px}
  .main{padding:22px 16px 60px}
  .wb,.grid2{grid-template-columns:1fr}
  .topbar h1{font-size:30px}
  .hero{padding:22px 20px 24px;border-radius:22px}
  .led{font-size:clamp(44px,12vw,64px)}
  .conflict-tip{position:fixed;left:12px;right:12px;top:auto;bottom:20px;width:auto}
  .modwall .mw-clip{height:250px}
  .mw-tile span{display:none}
  .cal-date{width:54px;border-radius:14px}
}
@media(prefers-reduced-motion:reduce){
  *{animation-duration:.01ms!important;transition-duration:.01ms!important;scroll-behavior:auto!important}
  .mw-col{animation:none!important}
  .reveal{opacity:1;transform:none;filter:none}
}
/* ===== v26 · 开场滚动电影 (cine) ===== */
.cine{position:relative;height:248svh;margin:0 -40px 18px;border:1px solid var(--line);border-radius:26px;background:#000;overflow:clip;isolation:isolate}
.cine-stick{position:sticky;top:0;height:100svh;overflow:hidden;display:flex;align-items:center;justify-content:center}
.cine-garden{position:absolute;inset:0;z-index:1;pointer-events:none}
.cine-garden img{position:absolute;left:var(--x);top:var(--y);width:var(--w);transform:translate(-50%,-50%) rotate(var(--r,0deg));will-change:transform;filter:brightness(var(--b,.9))}
.cine-eye{position:absolute;left:50%;top:50%;width:min(78vw,118vh);aspect-ratio:713/743;transform:translate(-50%,-50%) scale(.24);opacity:0;z-index:2;pointer-events:none;will-change:transform,opacity}
.cine-eye img{width:100%;height:100%;object-fit:cover}
.cine-eye .shade{position:absolute;inset:0;background:radial-gradient(circle at center,rgba(0,0,0,.36),rgba(0,0,0,0) 66%)}
.cine-veil{position:absolute;inset:0;z-index:3;pointer-events:none;background:radial-gradient(ellipse at 50% 52%,rgba(0,0,0,.18),rgba(0,0,0,.88) 80%)}
.cine-black{position:absolute;inset:0;z-index:6;background:#000;opacity:0;pointer-events:none}
.cine-copy{position:relative;z-index:5;width:100%;padding:0 6%;text-align:center}
.cine-brand{display:inline-block;font-family:var(--logo);font-size:11px;letter-spacing:.34em;color:rgba(245,242,236,.72);margin-bottom:clamp(16px,3vh,32px);padding-bottom:10px;border-bottom:1px solid rgba(245,242,236,.42);will-change:opacity}
.cine-h1{font-family:var(--serif);font-weight:400;font-size:clamp(38px,6.2vw,84px);line-height:1.03;letter-spacing:.02em;color:var(--paper);will-change:transform,opacity;transform-origin:50% 50%}
.cine-p{margin-top:clamp(14px,2.2vh,24px);font-size:10.5px;letter-spacing:.2em;color:rgba(245,242,236,.7);text-transform:uppercase;will-change:opacity}
.cine-stats{margin-top:clamp(22px,4.2vh,44px);display:flex;justify-content:center;gap:clamp(18px,3.6vw,58px);flex-wrap:wrap;will-change:opacity,transform}
.cine-stats i{display:block;font-style:normal;font-size:8.5px;letter-spacing:.26em;text-transform:uppercase;color:rgba(245,242,236,.55)}
.cine-stats b{display:block;margin-top:9px;font-family:var(--serif);font-size:clamp(22px,2.7vw,34px);font-weight:400;font-variant-numeric:tabular-nums;color:var(--paper);letter-spacing:.04em}
.cine-stats b.live{color:#ff9d7e;text-shadow:0 0 30px rgba(255,130,100,.4)}
.cine-skip{position:absolute;right:20px;bottom:22px;z-index:7;font-size:9px;letter-spacing:.22em;text-transform:uppercase;color:rgba(245,242,236,.55);border:1px solid var(--line);border-radius:999px;padding:8px 15px;cursor:pointer;background:rgba(0,0,0,.35);backdrop-filter:blur(10px);transition:color .3s,background-color .3s,border-color .3s,opacity .4s}
.cine-skip:hover{color:#000;background:var(--paper);border-color:var(--paper)}
.cine-enter{position:absolute;left:50%;bottom:15%;z-index:7;transform:translateX(-50%) translateY(10px);opacity:0;pointer-events:none;font-size:9.5px;letter-spacing:.28em;text-transform:uppercase;color:rgba(245,242,236,.75);border:1px solid rgba(245,242,236,.3);border-radius:999px;padding:11px 22px;background:rgba(0,0,0,.4);backdrop-filter:blur(10px);cursor:pointer;transition:background-color .4s,color .4s,border-color .4s,top .3s}
.cine-hint{position:absolute;left:50%;bottom:26px;transform:translateX(-50%);z-index:7;font-size:8px;letter-spacing:.32em;text-transform:uppercase;color:rgba(245,242,236,.42);will-change:opacity}
html.cine-off .cine{display:none}
.hero.reveal-h{opacity:0;transform:translateY(30px);transition:opacity 1s ease,transform 1.1s cubic-bezier(.2,.7,.2,1)}
.hero.reveal-h.in{opacity:1;transform:none}
@media(max-width:960px){
  .cine{height:210svh;margin:0 -16px 14px;border-radius:22px}
  .cine-h1{font-size:clamp(32px,9.6vw,54px)}
  .cine-eye{width:118vw}
  .cine-stats{gap:14px 22px}
  .cine-stats b{font-size:19px}
  .cine-skip{right:12px;bottom:12px;padding:7px 12px;font-size:8.5px}
}
@media(prefers-reduced-motion:reduce){
  .cine{height:104svh}
  .cine-eye{display:none}
}

/* ===== v27 · 控制台舞台化: 花园背景 + 玻璃面板 + 章节化模块 ===== */
.stage-bg{position:fixed;inset:0;z-index:0;pointer-events:none;opacity:0;transition:opacity 1.3s ease;overflow:hidden}
.stage-bg.on{opacity:1}
.stage-bg img{position:absolute;left:var(--x);top:var(--y);width:var(--w);transform:translate(-50%,-50%) rotate(var(--r,0deg));filter:brightness(.42) saturate(.85) blur(1.5px);will-change:transform}
.stage-bg::after{content:'';position:absolute;inset:0;background:radial-gradient(ellipse at 50% 40%,rgba(0,0,0,.42),rgba(0,0,0,.94) 74%)}
.ch-eyebrow{display:flex;align-items:center;gap:12px;font-size:9px;letter-spacing:.3em;text-transform:uppercase;color:var(--faint);margin-bottom:16px}
.ch-eyebrow b{font-family:var(--serif);font-size:12px;letter-spacing:.1em;color:var(--paper);border:1px solid var(--line-strong);border-radius:999px;padding:3px 11px;font-weight:400}
.ch-eyebrow::after{content:'';height:1px;flex:1;max-width:200px;background:linear-gradient(90deg,var(--line-strong),transparent)}
.ch-h{display:flex;align-items:flex-end;gap:16px;margin:2px 0 22px;border-bottom:1px solid var(--line);padding-bottom:16px}
.ch-h .no{font-family:var(--serif);font-size:clamp(26px,2.8vw,40px);line-height:1;color:rgba(245,242,236,.24)}
.ch-h h2{font-family:var(--serif);font-weight:400;font-size:clamp(23px,2.5vw,34px);letter-spacing:.01em;line-height:1}
.ch-h .en{margin-left:auto;font-size:9px;letter-spacing:.28em;text-transform:uppercase;color:var(--faint);padding-bottom:4px}
.card{background:linear-gradient(180deg,rgba(12,12,10,.88),rgba(5,5,4,.76));backdrop-filter:blur(16px) saturate(.9);-webkit-backdrop-filter:blur(16px)}
.hero{min-height:calc(100svh - 160px);display:flex;flex-direction:column;justify-content:center}
.wipe{position:fixed;inset:0;z-index:80;background:#000;opacity:0;pointer-events:none;transition:opacity .24s ease}
.wipe.on{opacity:1}
.tab-enter>*{animation:chIn .85s cubic-bezier(.2,.75,.2,1) both}
.tab-enter>*:nth-child(2){animation-delay:.09s}
.tab-enter>*:nth-child(3){animation-delay:.18s}
.tab-enter>*:nth-child(4){animation-delay:.27s}
.tab-enter>*:nth-child(5){animation-delay:.36s}
@media(max-width:960px){
  .tab-deco{left:0}
  .hero{min-height:auto}
  .ch-h{margin-bottom:16px}
  .ch-h .en{display:none}
}
@media(prefers-reduced-motion:reduce){
  .stage-bg{transition:none}
  .tab-enter>*{animation:none}
}

/* v27.1 首屏章节: 玻璃壳 + 更大的报时数字 */
.hero{background:rgba(8,8,7,.46);backdrop-filter:blur(14px) saturate(.95);-webkit-backdrop-filter:blur(14px);border-color:rgba(245,242,236,.16)}
.hero .led{font-size:clamp(56px,9.6vw,132px);letter-spacing:.05em}

/* v27.2 首屏章: 居中海报式排版 */
.hero{min-height:calc(100svh - 230px);align-items:center;text-align:center}
.hero .hero-top{justify-content:center;width:100%;gap:16px}
.hero .led{text-align:center;width:100%}
.hero .led-meta{text-align:center;padding:0 4%}
.hero .hero-cta{justify-content:center}
.hero .led.idle{color:rgba(245,242,236,.34)}

/* ===== v28 · 模块电影化: 滚动视差 + 进场 + 章节装饰 + 眼睛转场 ===== */
#tab-wb,#tab-report,#tab-more,#tab-sys,#tab-xk,#tab-set,#tab-logs{position:relative;min-height:calc(100svh - 40px)}
.tab-deco{position:fixed;left:236px;right:0;top:0;bottom:0;z-index:-1;pointer-events:none;opacity:0;transition:opacity 1.4s ease}
.tab-deco.on{opacity:1}
.tab-deco img{position:absolute;left:var(--x);top:var(--y);width:var(--w);filter:brightness(.5) blur(1.6px) saturate(.85);opacity:.5;will-change:transform}
.tab-deco .d1{}
.card{translate:0 var(--py,0px)}
html.js-rv .card{animation:none;opacity:0;filter:blur(9px)}
html.js-rv .card.rv-in{opacity:1;filter:none;transition:opacity .9s ease,filter 1.1s ease}
.bloom{position:fixed;left:50%;top:50%;width:min(86vw,110vh);aspect-ratio:713/743;transform:translate(-50%,-50%) scale(.4);opacity:0;pointer-events:none;z-index:79;background:url(/cine/eye.webp) center/contain no-repeat;mix-blend-mode:screen;will-change:transform,opacity}
.bloom.go{animation:bloomGo .95s cubic-bezier(.2,.7,.2,1)}
@keyframes bloomGo{0%{opacity:0;transform:translate(-50%,-50%) scale(.5)}26%{opacity:.26}100%{opacity:0;transform:translate(-50%,-50%) scale(1.45)}}
@media(prefers-reduced-motion:reduce){.tab-deco{transition:none}.bloom{display:none}html.js-rv .card{opacity:1;filter:none}}

/* 列表条目入场: 每次渲染都轻轻浮起 */
.act-card{animation:actIn .42s cubic-bezier(.2,.8,.2,1)}
.act-card:nth-child(2){animation-delay:.03s}
.act-card:nth-child(3){animation-delay:.06s}
.act-card:nth-child(4){animation-delay:.09s}
.act-card:nth-child(5){animation-delay:.12s}
.grp-h{animation:lineIn .5s ease both}
@keyframes actIn{from{opacity:0;transform:translateY(7px)}to{opacity:1;transform:none}}

/* ===== v29 · 全局蝴蝶群 (fixed 常驻, 飞在内容之上 / 弹窗之下) ===== */
.gflies{position:fixed;inset:0;z-index:45;pointer-events:none;opacity:0;transition:opacity 1.8s ease .5s}
.gflies.on{opacity:1}
.gflies img{position:absolute;left:0;top:0;width:30px;will-change:transform;transform:translate3d(-200px,-200px,0);filter:brightness(1.06)}
</style>
</head>
<body>

<div class="stage-bg" id="stage-bg" aria-hidden="true">
  <img src="/cine/rose-canopy.webp" alt="" style="--x:2%;--y:-4%;--w:52%;--r:-10deg" data-d="1.2" data-r="-10">
  <img src="/cine/iris-canopy.webp" alt="" style="--x:98%;--y:-6%;--w:54%;--r:9deg" data-d="1" data-r="9">
  <img src="/cine/garden-left.webp" alt="" style="--x:-4%;--y:78%;--w:46%;--r:-6deg" data-d=".8" data-r="-6">
  <img src="/cine/garden-right.webp" alt="" style="--x:104%;--y:82%;--w:44%;--r:7deg" data-d=".9" data-r="7">
  <img src="/cine/bottom.webp" alt="" style="--x:50%;--y:104%;--w:64%;--r:-3deg" data-d=".6" data-r="-3">
</div>
<div class="gflies" id="gflies" aria-hidden="true"></div>
<div id="smsBar" style="display:none;position:fixed;top:0;left:0;right:0;z-index:60;background:#f5f2ec;color:#000;padding:10px 16px;font-size:13.5px;box-shadow:0 10px 30px -10px rgba(0,0,0,.4)">🔐 学校要求短信验证码完成统一认证登录 — 查看手机短信:
  <input id="smsInput" inputmode="numeric" placeholder="短信验证码" style="width:118px;padding:5px 9px;border:1px solid rgba(0,0,0,.2);border-radius:999px;font-size:14px;margin:0 6px;background:#fff;color:#000" onkeydown="if(event.key==='Enter')submitSms()">
  <button class="btn sm" style="background:#000;color:#f5f2ec;border-color:#000" onclick="submitSms()">提交</button>
  <span class="hint" style="color:rgba(255,255,255,.7)">(也可在飞书群里直接发验证码)</span>
</div>

<div class="app">
  <aside class="side">
    <div class="brand">
      <div class="brand-mark">元</div>
      <div class="brand-txt"><b>元小元</b><span>activity assistant</span></div>
    </div>
    <nav>
      <button data-tab="wb" class="on"><svg viewBox="0 0 24 24"><rect x="3" y="3" width="7.5" height="7.5" rx="2.2"/><rect x="13.5" y="3" width="7.5" height="7.5" rx="2.2"/><rect x="3" y="13.5" width="7.5" height="7.5" rx="2.2"/><rect x="13.5" y="13.5" width="7.5" height="7.5" rx="2.2"/></svg><span>工作台</span></button>
      <button data-tab="report"><svg viewBox="0 0 24 24"><path d="M4 20V11M10 20V4m6 16v-6m4 6H2"/></svg><span>成绩单</span></button>
      <button data-tab="more"><svg viewBox="0 0 24 24"><path d="M12 3 3 7.8l9 4.8 9-4.8L12 3Z"/><path d="m3 12.2 9 4.8 9-4.8"/><path d="m3 16.6 9 4.8 9-4.8"/></svg><span>工资 · 消息 · 考勤</span></button>
      <button data-tab="sys"><svg viewBox="0 0 24 24"><path d="M4 20C9 18 14 13 16 4"/><path d="M9 15c2.5-.5 5-2.5 6-6"/><path d="m12.5 9.5 3 1M10.6 13.4l2.6 1.8"/></svg><span>系统</span></button>
      <button data-tab="xk"><svg viewBox="0 0 24 24"><path d="M12 3v18M5 7l7-4 7 4M3 21h18"/><circle cx="12" cy="12" r="3.2"/></svg><span>选课</span></button>
      <button data-tab="set"><svg viewBox="0 0 24 24"><path d="M4 7h8m4 0h4M4 17h4m4 0h8"/><circle cx="15" cy="7" r="2.2"/><circle cx="9" cy="17" r="2.2"/></svg><span>设置</span></button>
      <button data-tab="logs"><svg viewBox="0 0 24 24"><rect x="3" y="4" width="18" height="16" rx="3"/><path d="m7 9.5 2.6 2.5L7 14.5M13 15h4"/></svg><span>日志</span></button>
    </nav>
    <div class="side-foot">
      <span id="userBadge" class="badge b-err">未登录</span>
      <span id="clockBadge" class="badge b-err" title="开抢用的是校准后的服务器时钟, 不依赖你电脑的时间">🕐 时钟未校准</span>
      <span id="wsBadge" class="badge b-warn" style="display:none" title="当前 Node 版本过低、没有内置 WebSocket: 统一认证自动登录/课表功能不可用。请用 yxy-launcher.bat / start-console.bat 启动(已固定 Node 22)">⚠️ Node 版本过低</span>
      <button id="themeBtn" class="badge" style="cursor:pointer;background:transparent;font:inherit" onclick="toggleTheme()" title="循环切换: 深色 → 浅色 → 花园(暗夜温室)">❀ 花园</button>
      <div class="side-note">计划由这台电脑执行 · 结果以学校为准</div>
    </div>
  </aside>

  <main class="main">
    <!-- ===== v26 开场: 滚动电影 (花园飞入 → 巨字穿屏 → 眼睛放大 → 黑场 → 倒计时登场) ===== -->
    <section class="cine" id="cine" aria-label="开场">
      <div class="cine-stick">
        <div class="cine-garden" aria-hidden="true">
          <img src="/cine/garden-left.webp" alt="" style="--x:-8%;--y:76%;--w:48%;--r:-6deg;--b:0.86" data-d="0.9">
          <img src="/cine/garden-right.webp" alt="" style="--x:106%;--y:80%;--w:44%;--r:6deg;--b:0.8" data-d="0.8">
          <img src="/cine/rose-canopy.webp" alt="" style="--x:14%;--y:-8%;--w:50%;--r:-12deg;--b:0.92" data-d="1.1">
          <img src="/cine/iris-canopy.webp" alt="" style="--x:88%;--y:-12%;--w:52%;--r:12deg;--b:0.92" data-d="1.1">
          <img src="/cine/garland.webp" alt="" style="--x:50%;--y:114%;--w:76%;--r:-3deg;--b:0.9" data-d="0.7">
          <img src="/cine/left-centr.webp" alt="" style="--x:5%;--y:50%;--w:28%;--r:-3deg;--b:0.8" data-d="0.82">
          <img src="/cine/3left-top.webp" alt="" style="--x:-3%;--y:16%;--w:24%;--r:-6deg;--b:0.86" data-d="1.28">
          <img src="/cine/3left-bot.webp" alt="" style="--x:3%;--y:92%;--w:30%;--r:3deg;--b:0.84" data-d="0.96">
          <img src="/cine/3right.webp" alt="" style="--x:97%;--y:38%;--w:29%;--r:4deg;--b:0.86" data-d="1.22">
          <img src="/cine/left-top.webp" alt="" style="--x:4%;--y:27%;--w:26%;--r:-5deg;--b:0.9" data-d="1.34">
          <img src="/cine/right-top.webp" alt="" style="--x:97%;--y:23%;--w:28%;--r:5deg;--b:0.9" data-d="1.34">
          <img src="/cine/bottom.webp" alt="" style="--x:52%;--y:112%;--w:56%;--r:-4deg;--b:0.86" data-d="1">
          <img src="/cine/poppy.webp" alt="" style="--x:11%;--y:57%;--w:13%;--r:-12deg;--b:0.86" data-d="1.16">
          <img src="/cine/vine.webp" alt="" style="--x:87%;--y:64%;--w:14%;--r:6deg;--b:0.84" data-d="1.05">
          <img src="/cine/hand.webp" alt="" style="--x:13%;--y:80%;--w:26%;--r:-8deg;--b:0.84" data-d="1.46">
          <img src="/cine/left-bot.webp" alt="" style="--x:6%;--y:96%;--w:25%;--r:-5deg;--b:0.8" data-d="1.12">
          <img src="/cine/right-bot.webp" alt="" style="--x:98%;--y:92%;--w:23%;--r:7deg;--b:0.8" data-d="1.06">
          <img class="cfly" src="/cine/butterfly.webp" alt="" style="--x:76%;--y:24%;--w:10%;--r:16deg;--b:.92" data-d="1.6" data-flight="1" data-phase=".2">
          <img class="cfly" src="/cine/butterfly.webp" alt="" style="--x:21%;--y:72%;--w:7.5%;--r:-18deg;--b:.88" data-d="1.9" data-flight="-1.15" data-phase="4.1">
          <img class="cfly" src="/cine/butterfly.webp" alt="" style="--x:89%;--y:64%;--w:6%;--r:14deg;--b:.84" data-d="1.72" data-flight=".8" data-phase="2.3">
        </div>
        <div class="cine-eye" aria-hidden="true">
          <img src="/cine/eye.webp" alt="">
          <span class="shade"></span>
        </div>
        <div class="cine-veil" aria-hidden="true"></div>
        <div class="cine-black" aria-hidden="true"></div>
        <div class="cine-copy">
          <span class="cine-brand">YUAN ACTIVE</span>
          <h2 class="cine-h1">抢下每一个<br>想去的活动</h2>
          <p class="cine-p">实时监控 · 时钟校准 · 多账号并发 · 一环不漏</p>
          <div class="cine-stats">
            <div><i>下一场开报</i><b id="cineCd">--:--</b></div>
            <div><i>已预约自动抢</i><b id="cineSch">0</b></div>
            <div><i>已报名</i><b id="cineEnr">-</b></div>
            <div><i>实践学分</i><b id="cineXf">-</b></div>
          </div>
        </div>
        <div class="cine-hint">Scroll · 向下</div>
        <button class="cine-enter" id="cineEnter" type="button">进入工作台 ↓</button>
        <button class="cine-skip" id="cineSkip" type="button">跳过开场 ↓</button>
      </div>
    </section>


    <!-- ============ 工作台 ============ -->
    <div id="tab-wb">
    <div class="topbar">
      <div>
        <div class="ch-eyebrow"><b>01</b><span>报时台 · LIVE</span></div>
        <h1>把想报的<em>活动</em>排进时刻表</h1>
        <p class="sub">到点自动提交 · 每场单独出结果 · 时钟已对齐服务器</p>
      </div>
      <div class="spacer"></div>
    </div>

<section class="hero reveal-h">
        <div class="hero-stage" aria-hidden="true">
          <div class="hero-garden">
            <!-- 左上: 玫瑰冠 + 枝叶双叠 -->
            <img src="/cine/rose-canopy.webp" alt="" style="--x:-2%;--y:-7%;--w:40%;--r:-14deg;--b:.74;--sd:9s" class="sway">
            <img src="/cine/left-top.webp" alt="" style="--x:1%;--y:15%;--w:20%;--r:-6deg;--b:.66;--sd:11s" class="sway">
            <img src="/cine/3left-top.webp" alt="" style="--x:-2%;--y:3%;--w:17%;--r:-8deg;--b:.6;--sd:8.2s" class="sway">
            <!-- 右上: 鸢尾冠 + 热气球侧花丛 -->
            <img src="/cine/iris-canopy.webp" alt="" style="--x:102%;--y:-9%;--w:42%;--r:14deg;--b:.74;--sd:10s" class="sway">
            <img src="/cine/right-top.webp" alt="" style="--x:99%;--y:13%;--w:21%;--r:6deg;--b:.66;--sd:9.6s" class="sway">
            <img src="/cine/3right.webp" alt="" style="--x:102%;--y:27%;--w:17%;--r:8deg;--b:.6;--sd:11.4s" class="sway">
            <!-- 左右中景: 花丛 + 罂粟枝 + 眼睛藤 -->
            <img src="/cine/left-centr.webp" alt="" style="--x:-4%;--y:47%;--w:17%;--r:-4deg;--b:.56;--sd:8.8s" class="sway">
            <img src="/cine/poppy.webp" alt="" style="--x:4%;--y:62%;--w:9%;--r:-12deg;--b:.62;--sd:7.6s" class="sway">
            <img src="/cine/vine.webp" alt="" style="--x:96%;--y:59%;--w:10%;--r:6deg;--b:.56;--sd:9.2s" class="sway">
            <!-- 底部: 花环 + 草丛 + 左右花园 + 手 -->
            <img src="/cine/garland.webp" alt="" style="--x:50%;--y:109%;--w:62%;--r:-3deg;--b:.6;--sd:10.6s" class="sway">
            <img src="/cine/bottom.webp" alt="" style="--x:52%;--y:114%;--w:44%;--r:-4deg;--b:.62;--sd:9.8s" class="sway">
            <img src="/cine/garden-left.webp" alt="" style="--x:-8%;--y:88%;--w:30%;--r:-6deg;--b:.58;--sd:11.8s" class="sway">
            <img src="/cine/garden-right.webp" alt="" style="--x:107%;--y:90%;--w:28%;--r:6deg;--b:.58;--sd:10.2s" class="sway">
            <img src="/cine/3left-bot.webp" alt="" style="--x:0%;--y:90%;--w:16%;--r:3deg;--b:.55;--sd:8.4s" class="sway">
            <img src="/cine/left-bot.webp" alt="" style="--x:6%;--y:97%;--w:18%;--r:-5deg;--b:.58;--sd:9.4s" class="sway">
            <img src="/cine/right-bot.webp" alt="" style="--x:96%;--y:96%;--w:16%;--r:7deg;--b:.58;--sd:10.8s" class="sway">
            <img src="/cine/hand.webp" alt="" style="--x:12%;--y:84%;--w:15%;--r:-8deg;--b:.62;--sd:12s" class="sway">
            <!-- 驻足蝴蝶三只 (停在各花丛上, 缓慢扇翅) -->
            <img src="/cine/butterfly.webp" alt="" style="--x:22%;--y:17%;--w:4.5%;--r:-18deg;--b:.8;--fx:1;--fd:6s" class="flap">
            <img src="/cine/butterfly.webp" alt="" style="--x:84%;--y:19%;--w:4%;--r:16deg;--b:.76;--fx:1;--fd:7.4s" class="flap">
            <img src="/cine/butterfly.webp" alt="" style="--x:18%;--y:77%;--w:3.5%;--r:12deg;--b:.7;--fx:-1;--fd:5.6s" class="flap">
          </div>
          <i class="b1" data-depth="26"></i><i class="b2" data-depth="18"></i><i class="b3" data-depth="12"></i>
          <i class="orbit" data-depth="8"></i><i class="orbit orbit2" data-depth="14"></i>
        </div>
        <div class="hero-top"><span class="hero-chip">Next Grab</span><span class="hint" id="heroLabel">下次开抢倒计时</span></div>
        <div id="heroCd" class="led idle">--:--:--</div>
        <div class="led-meta"><span class="hero-name" id="heroName">暂无预约任务 — 启动监控后自动预约全部即将开报的活动</span></div>
        <div class="hero-cta"><a class="btn" href="#calCard">查看时刻表 ↗</a><span class="mini">Scroll · 向下看全部模块</span></div>
      </section>

    <div class="ticker" aria-hidden="true"><div class="ticker-track">
      <span><b>AUTO GRAB ENGINE</b> 抢报引擎就绪 <i class="tsep">◆</i> <b>CLOCK SYNC</b> 服务器时钟校准 <i class="tsep">◆</i> <b>MULTI-ACCOUNT</b> 多账号并发 <i class="tsep">◆</i> <b>REMOTE CONTROL</b> 手机遥控 <i class="tsep">◆</i> <b>BOT PUSH</b> 机器人实时推送 <i class="tsep">◆</i> <b>CONFLICT GUARD</b> 举办时间冲突检测 <i class="tsep">◆</i> <b>OCR LOGIN</b> 验证码全自动识别 <i class="tsep">◆</i></span>
      <span><b>AUTO GRAB ENGINE</b> 抢报引擎就绪 <i class="tsep">◆</i> <b>CLOCK SYNC</b> 服务器时钟校准 <i class="tsep">◆</i> <b>MULTI-ACCOUNT</b> 多账号并发 <i class="tsep">◆</i> <b>REMOTE CONTROL</b> 手机遥控 <i class="tsep">◆</i> <b>BOT PUSH</b> 机器人实时推送 <i class="tsep">◆</i> <b>CONFLICT GUARD</b> 举办时间冲突检测 <i class="tsep">◆</i> <b>OCR LOGIN</b> 验证码全自动识别 <i class="tsep">◆</i></span>
    </div></div>

            <!-- 模块墙: 漂浮瓷砖, 悬停停住, 点击进入对应模块 (baked.design 墙面手法) -->
      <section class="modwall" aria-label="模块导航">
        <span class="mw-hint">Modules · 点击进入</span>
        <div class="mw-clip">
          <div class="mw-col" style="--d:26s;--dl:-2s">
            <button class="mw-tile" data-go="wb"><i class="ic">01</i><b>工作台</b><span>时刻表 · 倒计时 · 报名计划</span></button>
            <div class="mw-art sans" aria-hidden="true">元小元</div>
            <button class="mw-tile" data-go="report"><i class="ic">02</i><b>成绩单</b><span>学分 · 实践统计 · 折线</span></button>
            <button class="mw-tile" data-go="wb"><i class="ic">01</i><b>工作台</b><span>时刻表 · 倒计时 · 报名计划</span></button>
            <div class="mw-art sans" aria-hidden="true">元小元</div>
            <button class="mw-tile" data-go="report"><i class="ic">02</i><b>成绩单</b><span>学分 · 实践统计 · 折线</span></button>
          </div>
          <div class="mw-col rev" style="--d:34s;--dl:-9s">
            <div class="mw-art dark" aria-hidden="true"><i>go grab</i></div>
            <button class="mw-tile" data-go="more"><i class="ic">03</i><b>工资 · 消息 · 考勤</b><span>打卡流水 · 站内消息 · 考勤</span></button>
            <button class="mw-tile" data-go="set"><i class="ic">04</i><b>设置</b><span>账号 · 机器人 · 抢报参数</span></button>
            <div class="mw-art dark" aria-hidden="true"><i>go grab</i></div>
            <button class="mw-tile" data-go="more"><i class="ic">03</i><b>工资 · 消息 · 考勤</b><span>打卡流水 · 站内消息 · 考勤</span></button>
            <button class="mw-tile" data-go="set"><i class="ic">04</i><b>设置</b><span>账号 · 机器人 · 抢报参数</span></button>
          </div>
          <div class="mw-col" style="--d:24s;--dl:-14s">
            <button class="mw-tile" data-go="logs"><i class="ic">05</i><b>日志</b><span>实时运行日志 · 历史记录</span></button>
            <div class="mw-art word" aria-hidden="true"><b>auto <i>grab</i></b></div>
            <button class="mw-tile" data-go="report"><i class="ic">02</i><b>成绩单</b><span>学分 · 实践统计 · 折线</span></button>
            <button class="mw-tile" data-go="logs"><i class="ic">05</i><b>日志</b><span>实时运行日志 · 历史记录</span></button>
            <div class="mw-art word" aria-hidden="true"><b>auto <i>grab</i></b></div>
            <button class="mw-tile" data-go="report"><i class="ic">02</i><b>成绩单</b><span>学分 · 实践统计 · 折线</span></button>
          </div>
          <div class="mw-col rev" style="--d:31s;--dl:-5s">
            <button class="mw-tile" data-go="set"><i class="ic">06</i><b>手机遥控</b><span>配对后在手机上实时遥控</span></button>
            <button class="mw-tile" data-go="wb"><i class="ic">07</i><b>活动时刻表</b><span>按开报时间分组 · 冲突检测</span></button>
            <div class="mw-art sans" aria-hidden="true">next grab</div>
            <button class="mw-tile" data-go="set"><i class="ic">06</i><b>手机遥控</b><span>配对后在手机上实时遥控</span></button>
            <button class="mw-tile" data-go="wb"><i class="ic">07</i><b>活动时刻表</b><span>按开报时间分组 · 冲突检测</span></button>
            <div class="mw-art sans" aria-hidden="true">next grab</div>
          </div>
          <div class="mw-col" style="--d:29s;--dl:-19s">
            <button class="mw-tile" data-go="logs"><i class="ic">05</i><b>日志</b><span>实时运行日志 · 历史记录</span></button>
            <div class="mw-art dark" aria-hidden="true"><i>book a grab</i></div>
            <button class="mw-tile" data-go="more"><i class="ic">03</i><b>工资 · 消息 · 考勤</b><span>打卡流水 · 站内消息 · 考勤</span></button>
            <button class="mw-tile" data-go="logs"><i class="ic">05</i><b>日志</b><span>实时运行日志 · 历史记录</span></button>
            <div class="mw-art dark" aria-hidden="true"><i>book a grab</i></div>
            <button class="mw-tile" data-go="more"><i class="ic">03</i><b>工资 · 消息 · 考勤</b><span>打卡流水 · 站内消息 · 考勤</span></button>
          </div>
        </div>
        <span class="mw-pill">选择模块 ↓</span>
      </section>

      <div class="wb">
        <!-- 左: 活动时刻表 -->
        <div class="card">
          <h3>活动时刻表 <span class="hint">按报名开放时间分组 · 只列还能报的, 以及你已报名还没结束的</span>
            <span style="flex:1"></span>
            <button class="btn ghost sm" onclick="refresh()">刷新</button>
          </h3>
          <div class="searchrow">
            <input id="actSearch" placeholder="搜索活动名称…" oninput="render()">
            <button class="btn gray sm" id="mfBtn" onclick="toggleMoreFilter()">更多筛选 ▾</button>
          </div>
          <div class="morefilter" id="moreFilter">
            <div class="chips" id="actChips"></div>
            <div class="chips" id="typeChips"></div>
          </div>
          <div id="actList"></div>
        </div>

        <!-- 右: 报名计划面板 -->
        <div class="plan">
          <div class="card">
            <h3>报名计划 <span class="hint">到点自动提交 · 每场单独出结果</span></h3>
            <div class="kv"><span>监控状态</span><b id="monStat">-</b></div>
            <div class="kv"><span>已预约自动抢</span><b id="monSch">0 个</b></div>
            <div class="kv"><span>自动抢模式</span><b id="monAll">-</b></div>
            <div id="taskBody" style="margin-top:8px"><p class="hint">暂无预约任务</p></div>
            <div class="row" style="margin-top:12px">
              <button class="btn" id="monBtn" onclick="toggleMon()">启动监控</button>
              <button class="btn ghost sm" onclick="askNotify()">🔔 桌面提醒</button>
            </div>
            <div class="searchrow" style="margin-top:10px;margin-bottom:0">
              <input id="grabKw" placeholder="按关键词或编号补抢, 如: 键指如飞 / #3">
              <button class="btn red sm" onclick="grab()">补抢</button>
            </div>
            <p class="hint" style="margin-top:10px">计划由这台电脑执行: 运行期间别关机、睡眠或关掉程序; 结果以学校为准, 看到「待核对」去学校页面确认一下。</p>
          </div>
          <div class="card">
            <h3>每账号抢报详情 <span class="hint">最近 6 场</span></h3>
            <div id="grabDetail" class="hint">暂无抢报记录</div>
          </div>
          <div class="card">
            <h3>登录状态</h3>
            <div class="kv"><span>当前用户</span><b id="uName">-</b></div>
            <div class="kv"><span>班级 / 学院</span><b id="uClass">-</b></div>
            <div class="kv"><span>验证码识别</span><b id="ocrStat">-</b></div>
            <div class="row" style="margin-top:12px">
              <button class="btn" onclick="relogin()">🔓 一键重新登录</button>
              <button class="btn ghost" onclick="testPush()">📨 测试推送</button>
            </div>
            <div class="statmini">
              <div class="sb"><b id="stEnrolled">-</b><span>已报名</span></div>
              <div class="sb"><b id="stXf">-</b><span>实践学分</span></div>
              <div class="sb"><b id="stCycs">-</b><span>参与次数</span></div>
            </div>
          </div>
          <div class="card">
            <h3>多账号战况 <span class="hint">主 / 子账号分开显示 · 管理去 设置 → 登录与账号</span></h3>
            <div id="maList" class="hint">加载中...</div>
          </div>
          <div class="card">
            <h3>一码通 <span class="hint">进出宿舍 / 校园扫码用</span></h3>
            <div id="qrBox" style="min-height:100px;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:8px"><button class="btn sm" onclick="loadQr()">生成二维码</button></div>
          </div>
        </div>
      </div>

      <!-- 开报日历: 未来 7 天排期总览 -->
      <section class="card" id="calCard">
        <h3>开报日历 <span class="hint">未来 7 天按天分组 · 含已报名与已错过的场次</span></h3>
        <div id="calBody" class="hint">暂无数据</div>
      </section>

      <div class="grid2">
        <div class="card">
          <h3>开抢前自检 <button class="btn ghost sm" style="margin-left:auto" onclick="precheck()">▶ 开始自检</button></h3>
          <div id="pcList" class="hint">点击「开始自检」检查登录 / 监控 / 预约覆盖 / 推送 / 时钟等是否就绪。</div>
        </div>
        <div class="card">
          <h3>最近动态</h3>
          <div id="histList" class="hint"></div>
        </div>
      </div>
    </div>

    <!-- ============ 成绩单 ============ -->
    <div id="tab-report" style="display:none">
      <div class="grid2">
        <div class="card">
          <h3>二课学分构成<span class="hint" id="rpMeta"></span></h3>
          <div class="kv"><span>总分</span><b id="rpTotal" style="font-size:20px;font-variant-numeric:tabular-nums">-</b></div>
          <div id="rpBars" style="margin-top:12px"></div>
          <div id="rankBox" style="margin-top:8px"></div>
        </div>
        <div class="card">
          <h3>教务学分进度<span class="hint" id="progMeta"></span></h3>
          <div id="progBody" class="hint">加载中...</div>
        </div>
      </div>
      <div class="card">
        <h3>活动类型分布</h3>
        <div id="rpTypes"></div>
      </div>
      <div class="card">
        <h3>得分明细</h3>
        <div id="rpBonus"></div>
      </div>
    </div>

    <!-- ============ 更多 ============ -->
    <div id="tab-more" style="display:none">
      <div class="card" style="padding:6px 16px">
        <div class="tnode" data-panel="pay">
          <div class="tnode-head" onclick="moreShow('pay')"><span class="tarrow">▶</span>我的工资单<span class="tn-meta hint" id="payMeta"></span></div>
          <div class="tnode-body">
            <select id="payMonth" onchange="loadPayroll()" style="width:auto;font-size:12px;padding:6px 10px;margin-bottom:8px"></select>
            <div class="card"><div id="payBody" class="hint">加载中...</div></div>
          </div>
        </div>
        <div class="tnode" data-panel="dorm">
          <div class="tnode-head" onclick="moreShow('dorm')"><span class="tarrow">▶</span>宿舍考勤<span class="tn-meta hint" id="dormMeta"></span></div>
          <div class="tnode-body">
            <select id="dormMonth" onchange="loadDorm()" style="width:auto;font-size:12px;padding:6px 10px;margin-bottom:8px"></select>
            <div class="card"><div id="dormBody" class="hint">加载中...</div></div>
          </div>
        </div>
        <div class="tnode" data-panel="msg">
          <div class="tnode-head" onclick="moreShow('msg')"><span class="tarrow">▶</span>学校消息<span class="tn-meta hint" id="msgMeta"></span></div>
          <div class="tnode-body"><div id="msgBody" class="hint">加载中...</div></div>
        </div>
        <div class="tnode" data-panel="venue">
          <div class="tnode-head" onclick="moreShow('venue')"><span class="tarrow">▶</span>我的场地预约</div>
          <div class="tnode-body"><div id="venBody" class="hint">加载中...</div></div>
        </div>
        <div class="tnode" data-panel="urp">
          <div class="tnode-head" onclick="moreShow('urp')"><span class="tarrow">▶</span>课表<span class="tn-meta hint" id="urpMeta"></span>
            <span style="flex:1"></span>
            <button class="btn gray sm" onclick="event.stopPropagation();shiftUrp(-1)">← 上周</button>
            <button class="btn gray sm" onclick="event.stopPropagation();shiftUrp(0)">本周</button>
            <button class="btn gray sm" onclick="event.stopPropagation();shiftUrp(1)">下周 →</button>
          </div>
          <div class="tnode-body"><div id="urpBody" class="hint">加载中...</div></div>
        </div>
        <div class="tnode" data-panel="ms">
          <div class="tnode-head" onclick="moreShow('ms')"><span class="tarrow">▶</span>投稿记录<span class="tn-meta hint" id="msMeta"></span></div>
          <div class="tnode-body"><div id="msBody" class="hint">加载中...</div></div>
        </div>
        <div class="tnode" data-panel="xjh">
          <div class="tnode-head" onclick="moreShow('xjh')"><span class="tarrow">▶</span>宣讲会<span class="tn-meta hint" id="xjhMeta"></span></div>
          <div class="tnode-body"><div id="xjhBody" class="hint">加载中...</div></div>
        </div>
        <div class="tnode" data-panel="job">
          <div class="tnode-head" onclick="moreShow('job')"><span class="tarrow">▶</span>我的勤工岗位</div>
          <div class="tnode-body"><div id="jobBody" class="hint">加载中...</div></div>
        </div>
      </div>
    </div>

    <!-- ============ 设置 ============ -->
    <div id="tab-sys" style="display:none">
      <div class="card">
        <div class="orn"><svg viewBox="0 0 24 24"><path d="M4 20C9 18 14 13 16 4"/><path d="M9 15c2.5-.5 5-2.5 6-6"/><path d="m12.5 9.5 3 1M10.6 13.4l2.6 1.8"/></svg><b>GREENHOUSE · 温室仪表</b></div>
        <div class="sysgrid" id="sysGrid"><p class="hint">载入中...</p></div>
        <p class="hint" style="margin-top:10px">每次进入本页自动刷新。校准值大 = 本机时钟偏差, 引擎开抢时已自动补偿, 不影响准点。</p>
      </div>
      <div class="card">
        <div class="orn"><svg viewBox="0 0 24 24"><path d="M4 20C9 18 14 13 16 4"/><path d="M9 15c2.5-.5 5-2.5 6-6"/><path d="m12.5 9.5 3 1M10.6 13.4l2.6 1.8"/></svg><b>BATTLE LOG · 抢报战报</b></div>
        <div class="sysgrid" id="gsAgg"><p class="hint">暂无战报 — 每场抢报自动记录</p></div>
        <div class="mini-table" id="gsList" style="margin-top:12px"></div>
        <p class="hint" style="margin-top:8px">命中中位 = 开抢→抢到的真实耗时; 学校延迟 = signUp 请求往返。调 grabBurst / 抢报间隔前先看这里。</p>
      </div>
      <div class="card">
        <div class="orn"><svg viewBox="0 0 24 24"><path d="M4 20C9 18 14 13 16 4"/><path d="M9 15c2.5-.5 5-2.5 6-6"/><path d="m12.5 9.5 3 1M10.6 13.4l2.6 1.8"/></svg><b>FOOTPRINT · 活动足迹</b></div>
        <div id="fpMap"><p class="hint">载入中...</p></div>
        <div class="mini-table" id="fpList" style="margin-top:10px"></div>
      </div>
      <div class="card">
        <div class="orn"><svg viewBox="0 0 24 24"><path d="M4 20C9 18 14 13 16 4"/><path d="M9 15c2.5-.5 5-2.5 6-6"/><path d="m12.5 9.5 3 1M10.6 13.4l2.6 1.8"/></svg><b>DISK · 磁盘档案</b></div>
        <div class="mini-table" id="sysFiles"><p class="hint">载入中...</p></div>
      </div>
      <div class="card">
        <div class="orn"><svg viewBox="0 0 24 24"><path d="M4 20C9 18 14 13 16 4"/><path d="M9 15c2.5-.5 5-2.5 6-6"/><path d="m12.5 9.5 3 1M10.6 13.4l2.6 1.8"/></svg><b>SUBSCRIBE · 订阅与迁移</b></div>
        <p class="hint" style="margin-bottom:8px">📱 手机日历订阅 — 复制链接到系统日历「添加订阅的日历」, 已报名活动与签到窗口自动进日历(活动前30分钟/签到前10分钟提醒), 不依赖推送:</p>
        <div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center">
          <input id="icsUrl" readonly onclick="this.select()" style="flex:2;min-width:200px;background:var(--surface-2);border:1px solid var(--line);border-radius:999px;padding:8px 14px;color:var(--ink);font:12px var(--body)">
          <button class="btn ghost" style="padding:8px 16px" onclick="copyIcs()">复制</button>
          <a class="btn ghost" style="padding:8px 16px" download="yxy-calendar.ics" href="/api/calendar.ics">下载 .ics</a>
        </div>
        <div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center;margin-top:16px">
          <button class="btn ghost" style="padding:8px 16px" onclick="exportCfg()">⬇ 导出配置</button>
          <button class="btn ghost" style="padding:8px 16px" onclick="document.getElementById('cfgFile').click()">⬆ 导入配置</button>
          <input type="file" id="cfgFile" accept="application/json,.json" style="display:none" onchange="importCfg(this)">
          <span class="hint">换机迁移用 · 密码不出本机: 导出文件不含任何密码, 导入后需在「设置」重新填写</span>
        </div>
      </div>
    </div>
    <!-- ============ 选课助手 ============ -->
    <div id="tab-xk" style="display:none">
      <div class="card">
        <div class="orn"><svg viewBox="0 0 24 24"><path d="M12 3v18M5 7l7-4 7 4M3 21h18"/><circle cx="12" cy="12" r="3.2"/></svg><b>COURSE PICK · 选课助手</b></div>
        <div class="sysgrid" id="xkGrid"><p class="hint">载入中...</p></div>
        <p class="hint" style="margin-top:10px">流程: <b>①开启记录</b> → <b>②去打开的选课页实际选一门课提交</b>(格式被记录) → <b>③保存课程名单</b> → 通道开放+课程出现时自动推送提醒。</p>
        <div style="display:flex;gap:8px;flex-wrap:wrap;margin-top:12px">
          <button class="btn" id="xkCapBtn" onclick="toggleXkCapture()">🎯 开启记录</button>
          <button class="btn ghost" onclick="openXkPage()">🖥 打开选课页</button>
        </div>
      </div>
      <div class="card">
        <div class="orn"><svg viewBox="0 0 24 24"><path d="M12 3v18M5 7l7-4 7 4M3 21h18"/><circle cx="12" cy="12" r="3.2"/></svg><b>WATCHLIST · 抢课名单</b></div>
        <p class="hint" style="margin-bottom:8px">一行一门课(最长 20 门)。选课页出现这些课程名时会<b>立刻推送提醒</b>; 通道开放 + 名单非空 + 提交格式已记录后, 毫秒级自动抢课引擎将自动启用。</p>
        <textarea id="xkCourses" rows="5" placeholder="高等数学（一）&#10;大学英语（二）" style="width:100%;background:var(--surface-2);border:1px solid var(--line);border-radius:10px;padding:10px 12px;color:var(--ink);font:13px var(--body)"></textarea>
        <div style="margin-top:10px"><button class="btn" onclick="saveXkCourses()">💾 保存名单</button></div>
      </div>
      <div class="card">
        <div class="orn"><svg viewBox="0 0 24 24"><path d="M12 3v18M5 7l7-4 7 4M3 21h18"/><circle cx="12" cy="12" r="3.2"/></svg><b>CAPTURE · 已记录请求</b></div>
        <div class="mini-table" id="xkReqs"><p class="hint">暂无记录 — 点「开启记录」后去选课页实际提交一次</p></div>
      </div>
    </div>
    <div id="tab-set" style="display:none">
      <div class="card" style="padding:6px 16px">
        <div class="tnode open" data-grp="login">
          <div class="tnode-head" onclick="setShow('login')"><span class="tarrow">▶</span>登录与账号</div>
          <div class="tnode-body">
            <div class="card">
              <h3>主账号</h3>
              <div class="row">
                <div><label>学号</label><input id="accZjh" data-set></div>
                <div><label>密码 <span class="hint">保存后 Windows 当前用户加密, 只有这台电脑能解开</span></label><input id="accPwd" type="password" data-set></div>
                <div style="flex:0"><button class="btn" onclick="saveAccount()">保存</button></div>
              </div>
            </div>
            <div class="card">
              <h3>统一认证（教务系统）<span id="idaasStat" class="badge b-err">未检测</span></h3>
              <div class="row">
                <div><label>账号（手机号 / 学号 / 邮箱）</label><input id="iaUser" data-set placeholder="2650316203"></div>
                <div><label>密码</label><input id="iaPwd" type="password" data-set></div>
                <div style="flex:0"><button class="btn" onclick="saveIdaas()">保存</button></div>
                <div style="flex:0"><button class="btn ghost" onclick="testIdaas()">立即自动登录</button></div>
                <div style="flex:0"><button class="btn gray" onclick="idaasHeaded()">🖥 可见浏览器</button></div>
              </div>
              <p class="hint" style="margin-top:10px">填了账号密码后，教务课表 / 选课会话过期时会<b>自动用账号密码 + 验证码识别重登</b>。密码仅保存在本机。学校若强制短信二次验证则自动登录可能失败，届时手动登录一次即可。</p>
            </div>
            <div class="card">
              <h3>多账号（帮同学一起抢）</h3>
              <div id="accList"></div>
              <div class="row" style="margin-top:12px">
                <div><label>学号</label><input id="subZjh" placeholder="同学学号"></div>
                <div><label>密码</label><input id="subPwd" type="password" placeholder="同学密码"></div>
                <div><label>备注</label><input id="subNote" placeholder="如: 张三"></div>
                <div style="flex:0"><button class="btn" onclick="addAccount()">添加</button></div>
              </div>
              <div class="row" style="margin-top:10px">
                <div style="flex:0"><label>账号</label><select id="polZjh" style="width:auto;min-width:120px"></select></div>
                <div><label>TA 想要的类型 (逗号分隔, 留空=跟随全局)</label><input id="polTypes" placeholder="运动健康, 社团文化"></div>
                <div><label>TA 的黑名单</label><input id="polBlock" placeholder="讲座, 志愿"></div>
                <div style="flex:0"><button class="btn ghost" onclick="savePolicy()">保存偏好</button></div>
              </div>
              <p class="hint" style="margin-top:10px">⚠️ 多账号一起抢会占用更多名额，请务必先征得同学同意。密码仅保存在本机。每个子账号可设独立偏好：抢报时只参与符合 TA 偏好的活动。</p>
            </div>
          </div>
        </div>

        <div class="tnode" data-grp="push">
          <div class="tnode-head" onclick="setShow('push')"><span class="tarrow">▶</span>群机器人推送</div>
          <div class="tnode-body">
            <div class="card">
              <h3>群机器人推送</h3>
              <div class="row">
                <div style="flex:0;min-width:150px"><label>平台</label>
                  <select id="wType" data-set><option value="wecom">企业微信</option><option value="dingtalk">钉钉</option><option value="feishu">飞书</option></select>
                </div>
                <div style="flex:3"><label>Webhook 地址</label><input id="wUrl" data-set placeholder="粘贴群机器人的 Webhook 地址"></div>
              </div>
              <div class="row" style="margin-top:10px">
                <div><label>签名密钥 (钉钉 = 加签密钥 / 飞书 = 签名校验密钥 / 企业微信留空)</label><input id="wSec" data-set></div>
                <div><label>重要提醒 @全体</label><select id="cAtAll" data-set><option value="1">开启</option><option value="0">关闭</option></select></div>
                <div style="flex:0"><button class="btn" onclick="savePush()">保存</button></div>
                <div style="flex:0"><button class="btn ghost" onclick="testPush()">测试推送</button></div>
                <div style="flex:0"><button class="btn ghost" onclick="pushMenu()">发送菜单</button></div>
              </div>
              <p class="hint" style="margin-top:10px">
                📍 Webhook 获取方法：<b>企业微信</b> 群右键 → 添加群机器人 → 创建后复制 Webhook；<b>钉钉</b> 群设置 → 机器人 → 添加「自定义」机器人（安全设置建议选「加签」，把密钥填到上面）；<b>飞书</b> 群设置 → 群机器人 → 添加「自定义机器人」（若开启「签名校验」把密钥填到上面）。
              </p>
            </div>
            <div class="card">
              <h3>飞书双向对话<span id="fsBotStat" class="badge b-err">未启用</span></h3>
              <div class="row">
                <div><label>App ID</label><input id="fsAppId" data-set placeholder="cli_xxxxxxxx"></div>
                <div><label>App Secret</label><input id="fsSecret" type="password" data-set></div>
                <div style="flex:0"><button class="btn" onclick="saveFeishuApp()">保存并连接</button></div>
                <div style="flex:0"><button class="btn ghost" onclick="checkFeishu()">测试应用凭证</button></div>
              </div>
              <p class="hint" style="margin-top:10px">
                让机器人在群里<b>双向对话</b>(发「活动」「抢 xx」「状态」等指令它回你)——需在
                <b>飞书开放平台(open.feishu.cn) → 开发者后台 → 创建企业自建应用</b>：
                ①添加「机器人」能力 ②权限管理里开通 <b>im:message(接收与发送消息)</b> 相关权限
                ③事件订阅选择「使用长连接接收事件」，订阅 <b>接收消息 im.message.receive_v1</b>
                ④创建版本并发布 → 把 App ID / App Secret 填到这里 → 把机器人拉进群。
              </p>
              <p class="hint" style="margin-top:8px">⚠️ 收到 <b>code: 21001 / Access denied due to platform policy</b> 时按此排查：<br>
                ① 应用是否已「创建版本」并<b>发布成功</b>(注意发布的是含最新权限的版本)②「应用功能 → 机器人」是否启用 ③「权限管理」里的 im:message:* 是否已申请并包含在发布版本中 ④「可用范围」是否包含你自己 ⑤ 确认填写的 App ID 就是这个已发布的应用(别填成别的应用)</p>
            </div>
          </div>
        </div>

        <div class="tnode" data-grp="grab">
          <div class="tnode-head" onclick="setShow('grab')"><span class="tarrow">▶</span>自动抢报与提醒</div>
          <div class="tnode-body">
            <div class="card">
              <h3>自动抢报名</h3>
              <div class="row">
                <div style="flex:0;display:flex;align-items:center;gap:8px"><input id="cAll" type="checkbox" data-set> <label style="margin:0">抢<b>全部</b>即将开报的活动</label></div>
                <div><label>类型筛选 (留空 = 全部类型)</label><input id="cTypes" data-set placeholder="实践学习,就业创业"></div>
                <div><label>黑名单关键词 (命中不抢)</label><input id="cBlock" data-set placeholder="讲座,志愿"></div>
              </div>
              <div class="row" style="margin-top:10px">
                <div><label>关键词模式 (自动抢全部关闭时生效)</label><input id="cKw" data-set placeholder="编程,CTF"></div>
                <div><label>抢报重试间隔 (毫秒, ≥150)</label><input id="cIv2" type="number" data-set></div>
                <div><label>抢报持续 (秒)</label><input id="cDur" type="number" data-set></div>
                <div><label>开抢瞬间并发 (1-5)</label><input id="cBurst" type="number" data-set></div>
                <div><label>开门散弹 (每账号并发发数, 1=单发)</label><input id="cDirty" type="number" data-set></div>
                <div><label>抢跑提前量 (毫秒, 300-5000)</label><input id="cEarly" type="number" data-set></div>
                <div><label>追抢窗口 (分钟)</label><input id="cChase" type="number" data-set></div>
              </div>
              <div class="row" style="margin-top:10px">
                <div style="flex:0"><button class="btn" onclick="saveGrab()">保存抢报设置</button></div>
                <span class="hint">修改后监控实时生效; 已预约的任务可到「工作台 → 报名计划」单独取消。</span>
              </div>
            </div>
            <div class="card">
              <h3>监控与提醒</h3>
              <div class="row">
                <div><label>轮询间隔 (秒, ≥8)</label><input id="cIv" type="number" data-set></div>
                <div><label>回流探测间隔 (秒, 0=分钟档)</label><input id="cBfSec" type="number" data-set></div>
                <div><label>报名前提醒 (分钟, 逗号分隔)</label><input id="cPre" data-set placeholder="10,1"></div>
                <div><label>定时提醒 (每天推送战况, HH:MM)</label><input id="cNotify" data-set placeholder="12:00,20:00"></div>
                <div><label>一码通定时推送 (HH:MM, 留空关闭)</label><input id="cQrPush" data-set placeholder="07:30,13:00"></div>
                <div><label>学期第一周周一 (YYYY-MM-DD, 课表「本周」用)</label><input id="cTerm" data-set placeholder="2026-08-31"></div>
                <div><label>活动开始前提醒 (分钟, 0=关)</label><input id="cActRemind" type="number" data-set placeholder="30"></div>
                <div><label>提醒 @全体</label><select id="cPreAtAll" data-set><option value="1">临近1分钟时@全体</option><option value="0">从不@全体</option></select></div>
                <div style="flex:0"><button class="btn" onclick="saveMonSet()">保存</button></div>
              </div>
            </div>
          </div>
        </div>

        <div class="tnode" data-grp="phone">
          <div class="tnode-head" onclick="setShow('phone')"><span class="tarrow">▶</span>手机访问</div>
          <div class="tnode-body">
            <div class="card">
              <div id="phoneBody">
                <p class="hint" style="margin:2px 0 10px">扫码遥控: 人在校外用手机查看进度 / 抢报 / 输验证码 / 重登。经 Cloudflare 临时隧道转发(自带 HTTPS), 手机无需装任何软件。开启后电脑上会显示二维码 + 6 位配对码, 手机扫码再输码即完成配对(会话 8 小时)。关闭后隧道与全部手机会话立即撤销。远程会话为<b>受限白名单</b>: 只能看状态 / 抢报 / 停止 / 取消预约 / 输验证码 / 重登, 改配置等高危操作仅限本机。</p>
                <button class="btn" id="phoneBtn" onclick="phoneToggle()">开启手机访问</button>
              </div>
              <div id="phonePanel" style="display:none">
                <div style="text-align:center;margin:8px 0"><img id="phoneQr" alt="二维码" style="max-width:190px;border-radius:14px;border:1px solid var(--line);background:#fff;padding:8px"></div>
                <p style="text-align:center;font-size:12px;word-break:break-all" id="phoneUrl"></p>
                <p style="text-align:center;font-size:13px;margin-top:8px">配对码: <b id="phoneCode" style="font-size:18px;letter-spacing:.24em;font-variant-numeric:tabular-nums"></b> <span class="hint">(<span id="phoneLeft"></span>内有效, 一码一次)</span></p>
                <div style="display:flex;gap:8px;margin-top:12px">
                  <button class="btn ghost" style="flex:1" onclick="phoneNewCode()">重新生成配对码</button>
                  <button class="btn red" style="flex:1" onclick="phoneToggle()">关闭手机访问</button>
                </div>
                <p class="hint" id="phoneStatus" style="margin-top:10px"></p>
              </div>
            </div>
          </div>
        </div>

        <div class="tnode" data-grp="prog">
          <div class="tnode-head" onclick="setShow('prog')"><span class="tarrow">▶</span>程序与条款</div>
          <div class="tnode-body">
            <div class="card" style="border-color:#f6d5d5;background:#fffbfb">
              <h3>程序总开关 <span class="hint">想退出时用这里, 干净关停不留僵尸进程</span></h3>
              <p class="hint" style="margin:2px 0 10px">点击后会: 停止监控 → 关闭自动化浏览器 → 保存全部状态 → 退出程序。下次用 start-console.bat 启动即可, 不会再出现端口占用 / 启动异常。重复双击启动会自动唤回已开着的窗口, 不会开第二份。</p>
              <button class="btn red" onclick="doShutdown()">⏻ 关闭程序</button>
              <span class="hint" id="sdMsg" style="margin-left:10px"></span>
            </div>
            <div class="card">
              <h3>条款与隐私</h3>
              <p class="hint" style="margin:2px 0 10px">《用户协议》和《隐私政策》全文可随时查阅; 条款升版后会请你重新同意一次。当前版本: <b id="termsVerLbl"></b></p>
              <button class="btn ghost" onclick="openTerms(true)">查阅条款全文</button>
              <button class="btn gray" onclick="reagreeTerms()" style="margin-left:8px">重新走一遍同意流程</button>
            </div>
          </div>
        </div>
      </div>
    </div>

    <!-- ============ 日志 ============ -->
    <div id="tab-logs" style="display:none">
      <div class="card"><h3>实时日志</h3><div id="logs"></div></div>
    </div>
  </main>
</div>

<!-- 活动详情 -->
<div class="modal-mask" id="modalMask" onclick="if(event.target===this)this.classList.remove('show')">
  <div class="modal">
    <h4 id="mdTitle">活动详情</h4>
    <div id="mdBody" class="hint">加载中...</div>
    <div class="row" style="margin-top:16px">
      <a class="btn ghost" id="mdLink" target="_blank" style="text-decoration:none;flex:1;text-align:center">在学校页面打开</a>
      <button class="btn gray" onclick="document.getElementById('modalMask').classList.remove('show')">关闭</button>
    </div>
  </div>
</div>

<!-- 条款门 -->
<div class="modal-mask" id="termsMask" style="z-index:55">
  <div class="modal" style="max-width:660px">
    <h4 id="termsTitle">欢迎使用元小元活动助手</h4>
    <div id="termsIntro" class="hint" style="margin-bottom:12px">首次使用前请完整阅读下面两份文档。这是非官方的个人作品，只服务你本人的账号；不同意也能看帮助和设置，但抢报/监控等操作会保持停用。</div>
    <div class="terms-tabs">
      <button id="tt-ua" class="on" onclick="termsTab('ua')">用户协议</button>
      <button id="tt-pp" onclick="termsTab('pp')">隐私政策</button>
    </div>
    <div class="terms-body" id="termsUa"></div>
    <div class="terms-body" id="termsPp" style="display:none"></div>
    <div class="terms-foot" id="termsAgreeRow">
      <label style="display:flex;align-items:center;gap:9px;margin:0;cursor:pointer;font-size:12.5px"><input type="checkbox" id="termsCk"> 我已完整阅读并同意《用户协议》和《隐私政策》</label>
      <span style="flex:1"></span>
      <button class="btn gray sm" onclick="closeTerms()">暂不同意, 仅浏览</button>
      <button class="btn" id="termsAgreeBtn" onclick="agreeTerms()">同意并继续</button>
    </div>
    <div class="terms-foot" id="termsReadRow" style="display:none">
      <span class="hint">当前版本: <b id="termsVerLbl2"></b> · 已同意</span>
      <span style="flex:1"></span>
      <button class="btn gray sm" onclick="closeTerms()">关闭 ×</button>
    </div>
  </div>
</div>

<div class="toast" id="toast"></div>

<script>
(function(){
  'use strict';
  var doc = document;
  /* 模块墙: 点击瓷砖进入对应模块 */
  doc.querySelectorAll('.modwall .mw-tile').forEach(function(t){
    t.addEventListener('click', function(){
      var b = doc.querySelector('nav button[data-tab="' + t.dataset.go + '"]');
      if (b) b.click();
    });
  });
  /* hero 指针视差 */
  var hero = doc.querySelector('.hero'), stage = doc.querySelector('.hero-stage');
  if (hero && stage) {
    hero.addEventListener('pointermove', function(e){
      var r = hero.getBoundingClientRect();
      var x = (e.clientX - r.left) / r.width - 0.5, y = (e.clientY - r.top) / r.height - 0.5;
      stage.style.setProperty('--px', (x * 22).toFixed(2) + 'px');
      stage.style.setProperty('--py', (y * 16).toFixed(2) + 'px');
    });
    hero.addEventListener('pointerleave', function(){
      stage.style.setProperty('--px', '0px'); stage.style.setProperty('--py', '0px');
    });
  }
})();
</script>
<script>
let st=null, dirty=new Set();
const $=id=>document.getElementById(id);
const esc=s=>String(s??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const T=s=>new Date(String(s||'').replace(' ','T')).getTime();
document.querySelectorAll('[data-set]').forEach(el=>el.addEventListener('input',()=>dirty.add(el.id)));
function toast(m){const t=$('toast');t.textContent=m;t.classList.add('show');clearTimeout(t._h);t._h=setTimeout(()=>t.classList.remove('show'),2500)}
async function api(p,body){const r=await fetch(p,{method:body?'POST':'GET',headers:{'content-type':'application/json'},body:body?JSON.stringify(body):undefined});return r.json()}

/* ---------- 条款门 (v20.0) ---------- */
const TERMS_VER='2026-11-13-r1';
const TERMS_UA=[
'【用户协议】版本 '+TERMS_VER+' · 生效日期 2026-11-13',
'',
'1. 工具性质。这是非官方的个人作品，只适用于本校学生端（智慧元小元），与学校及其系统运营方没有隶属、合作或授权关系。工具不声称合规，用不用、怎么用由你自己判断，请自行评估学校规定。',
'2. 只服务你本人的账号。不代他人报名，不做多账号批量占位。多账号功能用于经同学同意后帮同学一起抢，会占用额外名额，请谨慎使用。',
'3. 报名链路。报名默认「直接提交」：工具按你预约的场次，在报名开放那一刻短时间内向学校多次提交报名请求，先到先得。开放瞬间会在短时间内多次尝试（可在设置里调整间隔与并发），请保持合理频率，避免给学校服务器添堵或触发风控。',
'4. 登录与凭据。用本工具登录学校账号，可能让同一账号在别处的登录失效（学校按单点登录处理），也可能反过来被别处的登录顶掉；以学校的实际校验为准。选择保存的账号密码只用 Windows 当前用户加密存放在本机，换电脑或换用户后解不开；清除数据即全部删除。',
'5. 验证码识别。自动登录使用的验证码识别组件（ddddocr）完全在你电脑本地运行，验证码图片不会上传给任何第三方。识别失败或连续输错时会转人工。',
'6. 结果以学校为准。工具提交后学校返回的结果可能不明确（显示「待核对」），最终报名结果一律以学校系统为准。名额有限、先到先得，工具不保证报名成功。',
'7. 学校接口随时可能调整，工具不保证持续可用。因使用本工具造成的任何后果由你自己承担。'
].join('\\n');
const TERMS_PP=[
'【隐私政策】版本 '+TERMS_VER+' · 生效日期 2026-11-13',
'',
'本工具没有账号体系，没有遥测，不经过任何开发者的服务器。数据都只在你自己的电脑上。',
'',
'1. 存在哪。登录凭据、活动缓存、设置和运行记录都在本目录下（yxy-*.json 等文件）。删除这些文件即全部清除。',
'2. 对外通信只有四类：',
'  ① 学校系统——登录、拉活动、提交报名，都直接发给你学校的服务器；',
'  ② 网络授时服务——校准服务器时钟用（只发时间查询）；',
'  ③ GitHub——只在程序内访问文档/说明时（如有）；',
'  ④ 手机访问通道——你主动开启手机访问时，经 Cloudflare 临时隧道转发；这意味着手机和电脑之间的全部往来（包括你在手机上输入的验证码和账号密码）都会经过 Cloudflare 的服务器转发（有 HTTPS，但会经第三方）。关闭手机访问后隧道立即撤销。',
'3. 验证码识别在本机完成，不上传验证码图片。自动登录只在本地浏览器自动化中代你勾选学校登录页的《隐私协议》勾选框。',
'4. 手机配对记录只保存在本机。发给手机的运行记录会隐去学校网址与本机路径。',
'5. 工具不会自动上传任何数据，也不会在后台联网统计。'
].join('\\n');
const LS_TERMS='yxyTermsAgree';
function agreed(){try{return localStorage.getItem(LS_TERMS)===TERMS_VER}catch(e){return false}}
function needAgree(){if(agreed())return true;openTerms(false);toast('请先阅读并同意《用户协议》和《隐私政策》');return false}
function termsTab(k){$('tt-ua').classList.toggle('on',k==='ua');$('tt-pp').classList.toggle('on',k==='pp');$('termsUa').style.display=k==='ua'?'':'none';$('termsPp').style.display=k==='pp'?'':'none'}
function openTerms(readOnly){
  $('termsUa').textContent=TERMS_UA;$('termsPp').textContent=TERMS_PP;
  $('termsVerLbl2').textContent=TERMS_VER;
  $('termsAgreeRow').style.display=readOnly?'none':'flex';
  $('termsReadRow').style.display=readOnly?'flex':'none';
  $('termsIntro').style.display=readOnly?'none':'';
  $('termsTitle').textContent=readOnly?'条款与隐私':'欢迎使用元小元活动助手';
  $('termsMask').classList.add('show');
}
function closeTerms(){$('termsMask').classList.remove('show')}
function agreeTerms(){
  if(!$('termsCk').checked)return toast('请先勾选「我已完整阅读并同意」');
  try{localStorage.setItem(LS_TERMS,TERMS_VER)}catch(e){}
  closeTerms();toast('✅ 已同意, 抢报与监控已可用');
}
function reagreeTerms(){try{localStorage.removeItem(LS_TERMS)}catch(e){};openTerms(false)}
(function(){ // 条款升版 → 重新同意
  try{const v=localStorage.getItem(LS_TERMS);if(v&&v!==TERMS_VER){localStorage.removeItem(LS_TERMS);setTimeout(()=>{openTerms(false)},600)}else if(!v){setTimeout(()=>{openTerms(false)},600)}}catch(e){}
  const lbl=$('termsVerLbl');if(lbl)lbl.textContent=TERMS_VER;
})();

/* ---------- 基础 UI ---------- */
document.querySelectorAll('nav button').forEach(b=>b.onclick=()=>{
  document.querySelectorAll('nav button').forEach(x=>x.classList.remove('on'));b.classList.add('on');
  ['wb','report','more','sys','xk','set','logs'].forEach(t=>$('tab-'+t).style.display=t===b.dataset.tab?'':'none');
  if(b.dataset.tab==='report')loadReport();
  if(b.dataset.tab==='more')loadMore();
  if(b.dataset.tab==='sys')loadSys();
  if(b.dataset.tab==='xk')loadXkTab();
  if(b.dataset.tab==='set')renderPhonePanel();
  history.replaceState(null,'','#'+b.dataset.tab);
});
function setShow(k){ // 设置页手风琴: 同时只展开一个
  const node=document.querySelector('#tab-set .tnode[data-grp="'+k+'"]');if(!node)return;
  const was=node.classList.contains('open');
  document.querySelectorAll('#tab-set .tnode.open').forEach(n=>n.classList.remove('open'));
  if(!was)node.classList.add('open');
}
function toggleMoreFilter(){const mf=$('moreFilter');mf.classList.toggle('open');$('mfBtn').textContent=mf.classList.contains('open')?'收起筛选 ▴':'更多筛选 ▾'}
function fmtLeft(s){const t=T(s)-Date.now();if(t<0)return '已开始';const d=Math.floor(t/1000);const h=Math.floor(d/3600),m=Math.floor(d%3600/60),sec=d%60;return h>0?h+'时'+m+'分':(m>0?m+'分'+sec+'秒':sec+'秒')}
function fmtCd(ms){if(ms<=0)return '00:00';const s=Math.floor(ms/1000),h=Math.floor(s/3600),m=Math.floor(s%3600/60),x=s%60;return (h>0?h+':':String(m).padStart(2,'0'))+String(m).padStart(2,'0')+':'+String(x).padStart(2,'0')}
function applyTheme(t){const themes=['dark','light','botanical'];if(!themes.includes(t))t='dark';document.documentElement.dataset.theme=t;const b=document.getElementById('themeBtn');if(b)b.textContent=t==='light'?'☾ 深色':(t==='botanical'?'❀ 花园':'☀︎ 浅色')}
function toggleTheme(){const cur=document.documentElement.dataset.theme;const order=['dark','light','botanical'];const to=order[(order.indexOf(cur)+1)%order.length];try{localStorage.setItem('yxyTheme',to)}catch(e){};applyTheme(to)}
(function(){let t='dark';try{t=localStorage.getItem('yxyTheme')||'dark'}catch(e){};applyTheme(t)})();
function askNotify(){
  if(!window.Notification)return toast('此浏览器不支持桌面通知');
  Notification.requestPermission().then(p=>toast(p==='granted'?'已开启, 抢到/已满/错过会弹桌面通知':'未授权'));
}
function cardifyTables(){
  document.querySelectorAll('table').forEach(t=>{
    if(t.closest('#urpBody')||t.dataset.cardified)return;
    const th=[...t.querySelectorAll('thead th')].map(e=>(e.innerText||'').trim());
    if(!th.length)return;
    t.dataset.cardified=1;
    t.querySelectorAll('tbody tr').forEach(tr=>{[...tr.children].forEach((td,i)=>{if(th[i]&&th[i]!==''&&!td.dataset.l)td.dataset.l=th[i];});});
  });
}
new MutationObserver(()=>cardifyTables()).observe(document.body,{childList:true,subtree:true});

/* ---------- 冲突检测 (v20.0, 决策 016 对齐) ---------- */
function evRange(a){ // 举办时段 [开始, 结束]; 学校没给结束时间按 90 分钟估
  const s=T(a.hdkssj);if(!s)return null;
  let e=a.hdjssj?T(a.hdjssj):0;if(!e)e=s+90*60000;
  if(e<=s)e=s+90*60000;
  return {s,e};
}
function conflictsOf(a,ctx){ // 返回与 a 举办时间重叠的 已报名/已预约 场次
  const ra=evRange(a);if(!ra)return [];
  return ctx.filter(x=>x.id!==a.id&&x.hdkssj&&evRange(x)).filter(x=>{const rb=evRange(x);return ra.s<rb.e&&rb.s<ra.e});
}
function conflictTipHtml(a,cfs){ // 悬浮气泡: 双方时段时间条 + 解决办法
  if(!cfs.length)return '';
  const x=cfs[0];const ra=evRange(a),rb=evRange(x);
  const lo=Math.min(ra.s,rb.s),hi=Math.max(ra.e,rb.e),span=Math.max(1,hi-lo);
  const pct=v=>Math.max(0,Math.min(100,(v-lo)/span*100));
  return '<div class="conflict-tag">不可加入<div class="conflict-tip">'
    +'<h5>⏰ 与「'+esc(x.hdmc)+'」的举办时间重叠</h5>'
    +'<div style="font-size:11.5px;color:var(--sub)">'+esc(a.hdmc)+'<div class="timebar"><div class="bar a" style="left:'+pct(ra.s).toFixed(1)+'%;width:'+Math.max(2,pct(ra.e)-pct(ra.s)).toFixed(1)+'%"></div></div></div>'
    +'<div style="font-size:11.5px;color:var(--sub)">'+esc(x.hdmc)+'<div class="timebar"><div class="bar b" style="left:'+pct(rb.s).toFixed(1)+'%;width:'+Math.max(2,pct(rb.e)-pct(rb.s)).toFixed(1)+'%"></div></div></div>'
    +'<div class="hint" style="margin-top:6px">场次时间: '+esc(a.hdkssj)+' / '+esc(x.hdkssj)+'<br>想报这一场, 先到「工作台」取消时间重叠的那场报名(以学校复查为准)。</div>'
    +'</div></div>';
}

/* ---------- 抢报状态文案 ---------- */
function stChip(a){
  if(!a.grab)return '';
  const m={scheduled:['已预约','var(--warn)'],running:['抢报中','var(--acc)'],success:['已抢到','var(--ok)'],'fail-full':['已满','var(--err)'],fail:['未成功','var(--err)'],timeout:['错过了','var(--warn)'],cancelled:['你取消了这一场','var(--sub)'],watch:['⏳ 回流监控中','var(--acc)'],conflict:['⏰ 冲突暂停','var(--warn)']};
  const g=m[a.grab.state]||[a.grab.msg,'var(--sub)'];
  return '<span class="hint" style="color:'+g[1]+'">'+g[0]+'</span>';
}

/* ---------- 渲染 ---------- */
function renderCal(acts){
  const el=$('calBody');if(!el)return;
  const now=Date.now();
  const start=new Date();start.setHours(0,0,0,0);const st0=start.getTime();
  const end=st0+7*86400000;
  const wk=['周日','周一','周二','周三','周四','周五','周六'];
  const days=[];for(let i=0;i<7;i++)days.push({t:st0+i*86400000,items:[]});
  const sMap={};(st.scheduledList||[]).forEach(x=>{sMap[x.id]=1});
  for(const a of acts){
    const bm=T(a.bmkssj);
    const hd=a.hdjssj?T(a.hdjssj):null;
    const bmEnd=a.bmjssj?T(a.bmjssj):bm;
    const inWin=bm>=st0&&bm<end;
    const ongoing=(a.bmzt===1||sMap[a.id])&&hd&&hd>=st0&&hd<end;
    if(!inWin&&!ongoing)continue;
    const ref=inWin?bm:hd;
    const di=Math.min(6,Math.max(0,Math.floor((ref-st0)/86400000)));
    let cls='st done',txt='待开报';
    const g=a.grab;
    if(a.bmzt===1){cls='st done';txt='已报名'}
    else if(g&&g.state==='running'){cls='st open';txt='抢报中'}
    else if(g&&g.state==='watch'){cls='st open';txt='回流监控'}
    else if(g&&g.state==='conflict'){cls='st full';txt='冲突暂停'}
    else if(g&&g.state==='success'){cls='st done';txt='已抢到'}
    else if(g&&g.state==='fail-full'){cls='st full';txt='已满'}
    else if(sMap[a.id]&&bm>now){cls='st sched';txt='已预约'}
    else if(bm<=now&&bmEnd>=now){cls='st open';txt='开放中'}
    else if(bm<now&&bmEnd<now){cls='st miss';txt='已结束'}
    days[di].items.push('<div class="cal-item"><span class="t">'+String(a.bmkssj).slice(11,16)+'</span><span class="nm" title="'+esc(a.hdmc)+'">'+(a.no?'<b style="color:var(--acc)">#'+a.no+'</b> ':'')+esc(a.hdmc)+'</span><span class="'+cls+'">'+txt+'</span></div>');
  }
  let out='';
  for(const d of days){
    const dd=new Date(d.t);
    const isToday=d.t===st0;
    out+='<div class="cal-day"><div class="cal-date'+(isToday?' today':'')+'"><b>'+(dd.getMonth()+1)+'/'+dd.getDate()+'</b><span>'+(isToday?'今天':wk[dd.getDay()])+'</span></div>'
      +'<div class="cal-items">'+(d.items.join('')||'<p class="hint" style="margin:4px 0">无</p>')+'</div></div>';
  }
  const any=days.some(d=>d.items.length);
  el.innerHTML=any?out:'<p class="hint" style="padding:6px 0">未来 7 天没有活动开报 — 点「刷新」拉最新列表</p>';
}
function render(){
  if(!st)return;
  const sb=document.getElementById('smsBar');
  if(sb){if(st.smsPending){if(sb.style.display==='none'){sb.style.display='';try{if(window.Notification&&Notification.permission==='granted')new Notification('元小元: 需要短信验证码',{body:'查看手机短信, 在页面顶部或飞书群输入验证码'})}catch(e){}}}else{sb.style.display='none'}}
  const ub=$('userBadge');
  if(st.user){ub.textContent=st.user.xh+' '+st.user.xm;ub.className='badge b-ok';$('uName').textContent=st.user.xh+' '+st.user.xm;$('uClass').textContent=(st.user.xy||'')+' '+(st.user.bj||'');}
  else{ub.textContent='未登录';ub.className='badge b-err';$('uName').textContent='-';$('uClass').textContent='-';}
  // 时钟徽标
  const cb=$('clockBadge');
  if(st.clock&&st.clock.ok){const d=st.clock.offsetMs||0;cb.textContent='🕐 时钟已校准 ±'+Math.abs(d)+'ms';cb.className='badge '+(Math.abs(d)<1500?'b-ok':'b-warn');cb.title='开抢用的是校准后的服务器时钟(偏差 '+d+'ms), 不依赖你电脑的时间'}else{cb.textContent='🕐 时钟未校准';cb.className='badge b-err';cb.title='启动监控后会自动校准; 校准前不让开始报名, 免得掐错点'}
  const wsb=$('wsBadge');
  if(wsb)wsb.style.display=st.wsOk?'none':''; // v31.5 (P3-16): Node 版本黄牌 — 低版本无内置 WebSocket 时亮起
  $('ocrStat').textContent=st.ocrReady?'可用 (全自动登录)':'未安装 ddddocr';
  if(st.stats){$('stEnrolled').textContent=st.stats.enrolledCount;$('stXf').textContent=st.stats.credits+'分';$('stCycs').textContent=st.stats.cycs!=null?st.stats.cycs:'-';}
  renderMa(st);
  $('monStat').innerHTML=st.monitor.running?'<span class="dot ok"></span>运行中':'<span class="dot sub"></span>已停止';
  $('monSch').textContent=(st.monitor.scheduled||0)+' 个';
  $('monAll').textContent=st.config.autoGrabAll!==false?'全部活动':'按关键词: '+((st.config.autoGrab||[]).join('/')||'无');
  const mb=$('monBtn');
  if(mb){mb.textContent=st.monitor.running?'⏹ 停止监控':'▶ 启动监控';mb.className='btn'+(st.monitor.running?' red':'');}
  renderAccounts();
  // ---- 报名计划 ----
  const actsMap={};(st.activities||[]).forEach(x=>{actsMap[x.id]=x;});
  const tb=$('taskBody');
  const tasks=(st.scheduledList||[]).slice().sort((x,y)=>T(x.bmkssj)-T(y.bmkssj));
  if(!tasks.length)tb.innerHTML='<p class="hint">暂无预约任务 — 启动监控后自动预约全部即将开报的活动</p>';
  else tb.innerHTML=tasks.map(a=>{
    const g=actsMap[a.id]&&actsMap[a.id].grab;
    let state='<span style="color:var(--warn)">已预约</span>';
    if(g){
      const mm={running:['<span style="color:var(--acc)">抢报中…</span>'],success:['<span style="color:var(--ok)">已抢到 ✔</span>'],'fail-full':['<span style="color:var(--err)">已满</span>'],fail:['<span style="color:var(--err)">未成功</span>'],timeout:['<span style="color:var(--warn)">错过了</span>'],cancelled:['<span style="color:var(--sub)">你取消了这一场</span>']};
      if(mm[g.state])state=mm[g.state][0];
    }else if(T(a.bmkssj)<Date.now()-120000){state='<span style="color:var(--warn)">错过了</span>';}
    const left=T(a.bmkssj)>Date.now()?'<span class="pt-cd" data-cd="'+a.bmkssj+'">'+fmtLeft(a.bmkssj)+'</span>':'';
    return '<div class="plan-task"><div class="pt-top"><span class="pt-name" title="'+esc(a.hdmc)+'">'+esc(a.hdmc)+'</span>'+(left||state)+'</div>'
      +'<div class="pt-meta"><span>📝开报 '+a.bmkssj+'</span><span>'+a.hdlx+'</span>'+(left?state:'')+'</div>'
      +'<div style="margin-top:5px"><button class="btn gray sm" onclick="cancelGrab(\\''+a.id+'\\')">取消</button></div></div>';
  }).join('');
  renderGrabDetail(st);
  // ---- 时刻表 ----
  const acts=(st.activities||[]).slice().sort((x,y)=>T(x.bmkssj)-T(y.bmkssj));
  renderCal(acts);
  const now=Date.now();
  window._actInfo=window._actInfo||{};
  acts.forEach(a=>{
    let key;
    if(a.bmzt===1)key='ok';
    else if(a.full)key='full';
    else{const bmEnd=T(a.bmjssj),hdEnd=a.hdjssj?T(a.hdjssj):T(a.hdkssj);
      if(bmEnd&&now>bmEnd)key='ended';
      else if(hdEnd&&now>hdEnd)key='ended';
      else if(now<T(a.bmkssj))key='upcoming';
      else key='live';}
    window._actInfo[a.id]=key;
  });
  // 冲突上下文: 已报名 + 已预约(还在等开报的)
  const ctx=acts.filter(a=>a.bmzt===1||(a.scheduled&&!['success','fail-full','fail','timeout','cancelled'].includes(a.grab&&a.grab.state)));
  window._cfs={};acts.forEach(a=>{const c=conflictsOf(a,ctx);if(c.length)window._cfs[a.id]=c;});
  function actState(a){
    const k=window._actInfo[a.id];
    if(k==='ok')return '<span class="act-state st-ok">已报名</span>';
    if(k==='full')return '<span class="act-state st-err">已满</span>';
    if(k==='ended')return '<span class="act-state st-sub">已结束</span>';
    if(k==='upcoming')return '<span class="act-state st-warn">未开始</span>';
    return '<span class="act-state st-acc">报名进行中</span>';
  }
  // 筛选
  const counts={live:0,upcoming:0,ok:0,full:0,ended:0};
  acts.forEach(a=>counts[window._actInfo[a.id]]++);
  window.actFilter=window.actFilter||'open';
  const chipDefs=[['open','能报的 '+(counts.live+counts.upcoming)],['live','报名中 '+counts.live],['upcoming','未开始 '+counts.upcoming],['ok','已报名 '+counts.ok],['full','已满 '+counts.full],['ended','已结束 '+counts.ended],['all','全部 '+acts.length]];
  $('actChips').innerHTML=chipDefs.map(([k,l])=>'<span class="chip'+(window.actFilter===k?' on':'')+'" onclick="setFilter(\\''+k+'\\')">'+l+'</span>').join('');
  window.typeFilter=window.typeFilter||'';
  $('typeChips').innerHTML='<span class="chip'+(!window.typeFilter?' on':'')+'" onclick="setTypeFilter(\\'\\')">全部类型</span>'+((st.types||[]).map(t=>'<span class="chip'+(window.typeFilter===t?' on':'')+'" onclick="setTypeFilter(\\''+esc(t)+'\\')">'+esc(t)+'</span>').join(''));
  // 时刻表分组渲染 (固定顺序: 正在开放 → 今天/明天/后天/此后 → 已报名 → 结束与错过)
  const q=($('actSearch').value||'').trim().toLowerCase();
  let show=acts.filter(a=>{
    const k=window._actInfo[a.id];
    if(window.actFilter==='open'){if(k!=='live'&&k!=='upcoming')return false}
    else if(window.actFilter!=='all'&&k!==window.actFilter)return false;
    if(window.typeFilter&&a.hdlx!==window.typeFilter)return false;
    if(q&&String(a.hdmc).toLowerCase().indexOf(q)<0)return false;
    return true;
  });
  const ab=$('actList');ab.innerHTML='';
  if(!show.length){ab.innerHTML='<p class="hint" style="padding:14px 0">'+(q?'没有匹配「'+esc(q)+'」的活动':'该筛选下暂无活动 — 点「刷新」拉最新, 或把筛选切到「全部」')+'</p>';}
  // v33.6d: 这里绝不能 return — 之前活动为空时提前 return, 导致后面的日志/历史/桌面通知全部不再渲染(日志页空白)
  const dstr=d=>d.getFullYear()+'-'+String(d.getMonth()+1).padStart(2,'0')+'-'+String(d.getDate()).padStart(2,'0');
  const today=dstr(new Date()),tmr=dstr(new Date(Date.now()+86400000)),dat=dstr(new Date(Date.now()+172800000));
  function grpName(a){
    const k=window._actInfo[a.id];
    if(k==='ok')return '已报名 · 等你参加';
    if(k==='live')return '正在开放 · 现在就能报';
    if(k==='ended'||k==='full')return '结束与错过';
    const t=new Date(T(a.bmkssj));const ds=dstr(t);
    return ds===today?'今天开报':(ds===tmr?'明天开报':(ds===dat?'后天开报':'此后开报'));
  }
  const ORDER=['正在开放 · 现在就能报','今天开报','明天开报','后天开报','此后开报','已报名 · 等你参加','结束与错过'];
  const groups=ORDER.map(n=>({name:n,items:[]}));
  for(const a of show){const g=grpName(a);const grp=groups.find(x=>x.name===g);if(grp)grp.items.push(a);}
  for(const grp of groups){
    if(!grp.items.length)continue;
    const h=document.createElement('div');h.className='grp-h';
    h.innerHTML='<b>'+grp.name+'</b><span class="hint">'+grp.items.length+' 场</span>';
    ab.appendChild(h);
    for(const a of grp.items){
      const k=window._actInfo[a.id];
      const dead=k==='ended'||k==='full';
      const cfs=window._cfs[a.id]||[];
      const conflicted=cfs.length>0&&k!=='ok';
      const canGrab=!dead&&k!=='ok'&&!conflicted;
      const left=now<T(a.bmkssj)?'还剩 '+fmtLeft(a.bmkssj):(k==='live'?'报名截止 '+fmtLeft(a.bmjssj)+' 内':'');
      const d=document.createElement('div');
      d.className='act-card'+(k==='ended'?' dead':'');
      d.innerHTML='<div class="act-main">'
        +'<div class="act-title">'+(a.no?'<b style="color:var(--acc);font-family:var(--serif);font-size:14px">#'+a.no+'</b> ':'')+'<span class="tag">'+a.hdlx+'</span> <span style="cursor:pointer" onclick="showDetail(\\''+a.id+'\\')">'+a.hdmc+'</span> '+(cfs.length?conflictTipHtml(a,cfs):'')+'</div>'
        +'<div class="act-meta"><span>📍'+(a.hddd||'待定')+'</span><span>🏢'+(a.zb||'-')+'</span><span>🎓'+(a.xf!=null?(a.xf+'学分'):'奖励同步中')+'</span><span>👥上限 '+(a.full?'<b style="color:var(--err)">已满</b>':(a.cap??'未公布'))+'</span></div>'
        +'<div class="act-meta"><span>📅活动 '+a.hdkssj+(a.hdjssj?' ~ '+String(a.hdjssj).slice(11):'')+'</span><span>📝报名 '+a.bmkssj+(left?' · <b>'+left+'</b>':'')+'</span></div>'
        +'</div>'
        +'<div class="act-side">'+actState(a)+(stChip(a)?'<div style="margin-top:2px">'+stChip(a)+'</div>':'')+(a.grab&&a.grab.accts&&a.grab.accts.length>1?'<div class="hint" style="margin-top:2px;font-size:11px">'+a.grab.accts.map(x=>esc(x.label)+': '+esc(x.msg)).join('<br>')+'</div>':'')
        +'<div style="margin-top:6px">'+(k==='ok'
          ?'<button class="btn gray sm" onclick="cancelEnroll(\\''+a.id+'\\')">取消报名</button>'
          :'<button class="btn sm '+(canGrab?'red':'gray')+'" '+(canGrab?'':'disabled')+' onclick="grabId(\\''+a.id+'\\')">'+(k==='live'?'⚡ 立即抢':'到点抢')+'</button>')+'</div></div>';
      ab.appendChild(d);
    }
  }
  $('logs').textContent=(st.logs||[]).join('\\n');
  $('logs').scrollTop=999999;
  const hl=$('histList');if(hl)hl.innerHTML=(st.history||[]).slice().reverse().map(h=>'<div style="padding:3px 0;border-bottom:1px dashed var(--line)">['+h.date+' '+h.ts+'] '+esc(h.text)+'</div>').join('')||'暂无记录';
  // 桌面通知: 抢报状态变化时弹窗
  window._prevGrab=window._prevGrab||{};
  if(window.Notification&&Notification.permission==='granted'){
    (st.activities||[]).forEach(a=>{
      const s=a.grab&&a.grab.state;
      if(['success','fail-full','timeout'].includes(s)&&window._prevGrab[a.id]!==s){
        new Notification('元小元助手 · '+({success:'抢到了!', 'fail-full':'名额已满', timeout:'错过了 — 电脑睡眠时到了开放时间?'}[s]), {body:a.hdmc+' — '+(a.grab.msg||'')});
      }
      window._prevGrab[a.id]=s;
    });
  }
  fillSettings();
  document.querySelectorAll('[data-cd]').forEach(el=>{el.textContent=fmtLeft(el.getAttribute('data-cd'))});
}
function setFilter(k){window.actFilter=k;render()}
function setTypeFilter(t){window.typeFilter=t;render()}
function renderGrabDetail(st){
  const el=$('grabDetail');if(!el)return;
  const list=(st.activities||[]).filter(a=>a.grab&&a.grab.accts&&a.grab.accts.length)
    .sort((x,y)=>(y.grab.ts||0)-(x.grab.ts||0)).slice(0,6);
  if(!list.length){el.innerHTML='<p class="hint">暂无抢报记录 — 预约的活动到点自动开抢后, 这里会显示每个账号的详细结果</p>';return}
  el.innerHTML=list.map(a=>{
    const g=a.grab;
    const color=g.state==='success'?'var(--ok)':(g.state==='running'?'var(--acc)':'var(--err)');
    return '<div style="padding:8px 0;border-bottom:1px dashed var(--line)">'
      +'<div style="display:flex;justify-content:space-between;gap:10px;flex-wrap:wrap"><b style="font-size:13px">'+esc(a.hdmc)+'</b>'
      +'<span style="color:'+color+';font-size:12px;white-space:nowrap">'+esc(g.msg||g.state)+'</span></div>'
      +'<div style="margin-top:4px">'+g.accts.map(x=>'<div style="display:flex;justify-content:space-between;padding:2px 0;font-size:12.5px"><span>'+(x.label==='我'?'👑 我 (主账号)':('👤 '+esc(x.label)))+'</span><span style="color:'+(x.ok?'var(--ok)':(x.msg.includes('排队')||x.msg.includes('重试')?'var(--warn)':'var(--sub)'))+'">'+esc(x.msg)+'</span></div>').join('')+'</div>'
      +'</div>';
  }).join('');
}

/* ---------- 点阵屏倒计时 ---------- */
function tickHero(){
  const cd=$('heroCd');if(!cd)return;
  const tasks=(st&&st.scheduledList||[]).slice().sort((x,y)=>T(x.bmkssj)-T(y.bmkssj));
  const ng=tasks[0]||null;
  window._nextGrab=ng;
  if(!ng){cd.textContent='--:--:--';cd.className='led idle';$('heroLabel').textContent='点阵屏待机';$('heroName').textContent='暂无预约任务 — 启动监控后自动预约全部即将开报的活动';return}
  $('heroName').textContent='▶ '+ng.hdmc;
  const d=T(ng.bmkssj)-Date.now();
  if(d<=0){cd.textContent='GO GO GO';cd.className='led live';$('heroLabel').textContent='开抢中 — 正在向学校直接提交';return}
  cd.className='led';
  $('heroLabel').textContent='距「'+ng.hdmc.slice(0,18)+(ng.hdmc.length>18?'…':'')+'」开报';
  cd.innerHTML=fmtCd(d).split('').map(c=>c===':'?'<span class="col">:</span>':c).join('');
}
setInterval(tickHero,1000);

function submitSms(){const i=document.getElementById('smsInput');let v=(i.value||'').replace(/[\uFF10-\uFF19]/g,d=>String.fromCharCode(d.charCodeAt(0)-65248)).replace(/[^0-9A-Za-z]/g,'');i.value=v;if(!/^[0-9A-Za-z]{4,8}$/.test(v))return toast('验证码格式不对(收到 '+(v?v.length+' 位: '+v:'空')+') — 请输入短信里的 4-8 位数字');api('/api/sms-code',{code:v}).then(x=>{toast(x.ok?'已提交, 正在完成登录...':'❌ '+x.error);if(x.ok)i.value=''}).catch(e=>toast('提交失败: '+e.message))}
async function loadQr(){
  $('qrBox').innerHTML='<span class="hint">获取中...</span>';
  const r=await api('/api/qrcode');
  if(!r.ok){$('qrBox').innerHTML='<span style="color:var(--err)">❌ '+r.error+'</span><br><button class="btn sm" style="margin-top:8px" onclick="loadQr()">重试</button>';return}
  $('qrBox').innerHTML='';
  if(r.dataUrl){
    const img=new Image();img.src=r.dataUrl;img.style.width='180px';img.style.height='180px';
    $('qrBox').appendChild(img);
    const t=document.createElement('div');t.className='hint';t.textContent='刷新时间 '+new Date(r.ts).toTimeString().slice(0,8);$('qrBox').appendChild(t);
  }else{
    $('qrBox').innerHTML='<span class="hint">二维码组件未安装, 显示扫码内容:</span><p style="font-size:10px;word-break:break-all;max-width:260px">'+r.data+'</p>';
  }
  const btn=document.createElement('button');btn.className='btn ghost sm';btn.style.marginTop='8px';btn.textContent='🔄 刷新';btn.onclick=loadQr;
  $('qrBox').appendChild(document.createElement('br'));$('qrBox').appendChild(btn);
}
function fillSettings(){  if(!st)return;
  const c=st.config;
  const set=(id,val)=>{const el=$(id);if(el&&!dirty.has(id)&&String(el.value)!==String(val))el.value=val};
  set('accZjh',st.hasAccount&&$('accZjh').value===''?'(已保存, 可覆盖)':($('accZjh').value||''));
  set('wType',c.webhookType);set('wUrl',c.webhookUrl||'');set('wSec',c.secret||'');
  set('fsAppId',c.feishuAppId||'');set('fsSecret',c.feishuAppSecret||'');
  set('iaUser',c.idaasUser||'');set('iaPwd',c.idaasPwd||'');
  const fbs=$('fsBotStat');if(fbs){const fb=st.feishuBot||{};fbs.textContent=fb.started?(fb.tokenDenied?'🟡 在线但回复被平台限制(企业未认证?)':'🟢 双向对话已上线'):(fb.configured?'🟡 已配置待连接':'未启用');fbs.className='badge '+(fb.started&&!fb.tokenDenied?'b-ok':'b-err');}
  set('cAtAll',c.atAll?'1':'0');set('cIv',c.pollIntervalSec);set('cBfSec',c.backflowProbeSec??0);set('cPre',(c.preNotifyMinutes||[]).join(','));set('cNotify',(c.notifyTimes||[]).join(','));set('cQrPush',(c.qrPushTimes||[]).join(','));set('cTerm',c.termStart||'');set('cActRemind',c.activityReminderMin??30);
  set('cPreAtAll',c.preAtAll===false?'0':'1');
  set('cKw',(c.autoGrab||[]).join(','));set('cTypes',(c.grabTypes||[]).join(','));set('cBlock',(c.blockKeywords||[]).join(','));
  set('cIv2',c.grabIntervalMs);set('cDur',c.grabDurationSec);set('cBurst',c.grabBurst);set('cDirty',c.grabDirtyShots??1);set('cEarly',c.grabEarlyMs??2000);set('cChase',c.chaseWindowMin??2);
  const all=$('cAll');if(!dirty.has('cAll'))all.checked=c.autoGrabAll!==false;
}
async function sync(){
  try{
    st = await api('/api/state');
    try{
      if(st.bootId){
        const prev = localStorage.getItem('bootId');
        if(prev && prev !== st.bootId){ localStorage.setItem('bootId', st.bootId); location.reload(); return; }
        localStorage.setItem('bootId', st.bootId);
      }
    }catch(e){}
    render();
  }catch(e){}
  setTimeout(sync, 3000);
}
async function relogin(){if(!needAgree())return;toast('正在全自动登录, 请稍候...');const r=await api('/api/login',{});toast(r.ok?'✅ 登录成功 ('+(r.user?r.user.xm:'')+')':('❌ '+(r.error||'失败')))}
async function refresh(){await api('/api/refresh',{});toast('已刷新')}
async function toggleMon(){if(!needAgree())return;const r=await api('/api/monitor',{action:st.monitor.running?'stop':'start'});toast(r.ok?(st.monitor.running?'监控已停止':'监控已启动, 菜单已发群里'):('❌ '+r.error))}
async function testPush(){const r=await api('/api/test-push',{});toast(r.ok?'📨 已发送, 去群里看看':'❌ 发送失败, 检查 webhook 配置')}
async function doShutdown(){if(!confirm('确定关闭元小元程序吗？(监控/自动抢报将停止, 下次用 start-console.bat 重新启动)'))return;document.getElementById('sdMsg').textContent='正在关闭...';const r=await api('/api/shutdown',{});if(r.ok){document.getElementById('sdMsg').textContent='✅ 已关闭, 可以关掉所有相关窗口了';setTimeout(()=>{try{window.close()}catch(e){}},1500)}else{document.getElementById('sdMsg').textContent='❌ '+r.error}}
async function pushMenu(){const r=await api('/api/push-menu',{});toast(r.ok?'📖 菜单已发到群里':'❌ 发送失败, 检查 webhook')}
async function doGrab(kw,force){if(!needAgree())return;const r=await api('/api/grab',{keyword:kw,force:!!force});if(r.needForce){if(confirm('⚠️ '+r.error+'\\n\\n仍要抢这个活动吗?(活动时间可能撞车)'))return doGrab(kw,true);return}toast(r.ok?r.msg:('❌ '+r.error))}
async function grab(){if(!needAgree())return;const kw=$('grabKw')?$('grabKw').value.trim():'';if(!kw)return toast('请输入关键词或 #编号');return doGrab(kw)}
async function grabId(id){return doGrab(id)}
/* ---------- v32.0 「系统」页 ---------- */
async function loadSys(){
  try{
    const r=await api('/api/sysinfo');if(!r.ok)return;
    loadFp(); // v33.0: 足迹地图并行加载
    const ics=$('icsUrl');if(ics)ics.value=location.origin+'/api/calendar.ics';
    const g=(good)=>good?'good':'bad';
    const items=[
      ['登录', st&&st.user?(st.user.xh+' '+st.user.xm):'未登录', st&&st.user],
      ['服务器时钟', r.clock.calibratedAt?((r.clock.offsetMs>0?'+':'')+r.clock.offsetMs+'ms'):'未校准', !!r.clock.calibratedAt&&Math.abs(r.clock.offsetMs)<5000],
      ['OCR 识别', r.ocr?'就绪':'不可用', r.ocr],
      ['监控', r.monitor.running?('运行中 · 预约'+r.monitor.scheduled):'已停止', r.monitor.running],
      ['回流补抢', r.backflow.watching?('盯 '+r.backflow.watching+' 场 · '+r.backflow.probeSec+'s/次'):'空闲', true],
      ['进程', r.memMb+'MB · 运行'+r.uptimeMin+'min', true],
      ['飞书', r.feishu.started?'在线':(r.feishu.configured?'待连接':'未配置'), r.feishu.started],
      ['抢报间隔', r.autoTune.intervalMs+'ms'+(r.autoTune.on?' · 自适应':' · 手动'), true],
      ['手机隧道', r.phone.on?(r.phone.pairing?'已开启 · 配对有效':(r.phone.restarts?'重连中×'+r.phone.restarts:'已开启')):'关闭', r.phone.on&&r.phone.restarts===0],
      ['Node', r.node, r.wsOk],
    ];
    $('sysGrid').innerHTML=items.map(([k,v,ok])=>'<div class="statbox '+g(ok)+'"><div class="k">'+k+'</div><div class="v" title="'+esc(String(v))+'">'+esc(String(v))+'</div></div>').join('');
    $('sysFiles').innerHTML='<table><tbody>'+r.files.map(f=>'<tr><td>'+f.f+'</td><td style="text-align:right">'+(f.kb?(f.kb+' KB'):'—')+'</td></tr>').join('')+'</tbody></table>';
    const a=r.grabAgg||{};
    $('gsAgg').innerHTML=[['场次',a.n||0],['胜率',a.winRate==null?'—':a.winRate+'%'],['命中中位',a.medFirstHit==null?'—':a.medFirstHit+'ms'],['延迟P50',a.medLat==null?'—':a.medLat+'ms']].map(([k,v])=>'<div class="statbox good"><div class="k">'+k+'</div><div class="v">'+v+'</div></div>').join('');
    $('gsList').innerHTML=(r.grabList&&r.grabList.length)?('<table><thead><tr><th>时间</th><th>活动</th><th>结果</th><th>命中</th><th>轮次</th><th>延迟P50</th></tr></thead><tbody>'
      +r.grabList.map(x=>'<tr><td>'+String(x.ts||'').slice(5,16).replace('T',' ')+'</td><td title="'+esc(x.act)+'">'+esc(String(x.act||'').slice(0,16))+'</td><td>'+(x.okN?'✅ '+x.okN+'/'+x.partN:'❌ 0/'+x.partN)+'</td><td>'+(x.firstHitMs?('<b style="color:var(--acc)">'+x.firstHitMs+'ms</b>'):'—')+'</td><td>'+x.rounds+'</td><td>'+(x.latP50!=null?x.latP50+'ms':'—')+'</td></tr>').join('')+'</tbody></table>')
      :'<p class="hint">暂无战报 — 每场抢报结束后自动记录</p>';
  }catch(e){}
}
async function copyIcs(){const el=$('icsUrl');if(!el)return;try{await navigator.clipboard.writeText(el.value);toast('📋 已复制 — 去手机日历「添加订阅的日历」粘贴')}catch(e){el.select();document.execCommand('copy');toast('📋 已复制')}}
async function loadFp(){
  try{
    const r=await api('/api/footprint');if(!r.ok)return;
    const el=$('fpMap');if(!el)return;
    if(!r.points.length){el.innerHTML='<p class="hint">'+(r.total?('参加了 '+r.total+' 场, 但这些活动没有坐标数据'):'暂无已报名活动 — 报名并参加后这里会画出足迹')+'</p>';const fl=$('fpList');if(fl)fl.innerHTML='';return}
    const xs=r.points.map(p=>p.lng),ys=r.points.map(p=>p.lat);
    const minX=Math.min(...xs),maxX=Math.max(...xs),minY=Math.min(...ys),maxY=Math.max(...ys);
    const padX=Math.max(0.0005,(maxX-minX)*0.15),padY=Math.max(0.0005,(maxY-minY)*0.15);
    const W=560,H=320,P=28;
    const px=v=>P+((v-(minX-padX))/((maxX+padX)-(minX-padX)))*(W-2*P);
    const py=v=>H-P-((v-(minY-padY))/((maxY+padY)-(minY-padY)))*(H-2*P);
    const maxN=Math.max(...r.points.map(p=>p.n),1);
    let svg='<svg viewBox="0 0 '+W+' '+H+'" width="100%">';
    svg+='<rect x="1" y="1" width="'+(W-2)+'" height="'+(H-2)+'" rx="12" fill="var(--surface-2)" stroke="var(--line)"/>';
    for(let g=1;g<4;g++){svg+='<line x1="'+P+'" y1="'+(P+(H-2*P)*g/4).toFixed(1)+'" x2="'+(W-P)+'" y2="'+(P+(H-2*P)*g/4).toFixed(1)+'" stroke="var(--line)" stroke-dasharray="3 4"/><line x1="'+(P+(W-2*P)*g/4).toFixed(1)+'" y1="'+P+'" x2="'+(P+(W-2*P)*g/4).toFixed(1)+'" y2="'+(H-P)+'" stroke="var(--line)" stroke-dasharray="3 4"/>';}
    r.points.forEach(p=>{const cx=px(p.lng).toFixed(1),cy=py(p.lat).toFixed(1),rad=(6+p.n/maxN*10).toFixed(1);
      svg+='<circle cx="'+cx+'" cy="'+cy+'" r="'+(+rad+5)+'" fill="var(--acc)" opacity=".16"/><circle cx="'+cx+'" cy="'+cy+'" r="'+rad+'" fill="var(--acc)" stroke="var(--surface)" stroke-width="1.5"/>';
      svg+='<text x="'+cx+'" y="'+(+cy-rad-6).toFixed(1)+'" text-anchor="middle" style="fill:var(--ink);font:11px var(--body)">'+esc(p.name.slice(0,12))+(p.n>1?(' ×'+p.n):'')+'</text>';});
    svg+='<text x="'+P+'" y="'+(H-9)+'" style="fill:var(--faint);font:10px var(--body)">共 '+r.total+' 场 · '+r.points.length+' 个地点 (按已报名记录聚合)</text></svg>';
    el.innerHTML=svg;
    const fl=$('fpList');
    if(fl)fl.innerHTML='<table><tbody>'+r.points.map(p=>'<tr><td>'+esc(p.name)+'</td><td style="text-align:right">'+p.n+' 场'+(p.last?(' · 最近 '+String(p.last).slice(0,10)):'')+'</td></tr>').join('')+'</tbody></table>';
  }catch(e){}
}
async function exportCfg(){try{const r=await api('/api/config/export');const blob=new Blob([JSON.stringify(r,null,2)],{type:'application/json'});const a=document.createElement('a');a.href=URL.createObjectURL(blob);a.download='yxy-config-'+new Date().toISOString().slice(0,10)+'.json';a.click();URL.revokeObjectURL(a.href);toast('⬇ 配置已导出(不含密码)')}catch(e){toast('❌ '+e.message)}}
async function importCfg(input){try{const f=input.files&&input.files[0];if(!f)return;const j=JSON.parse(await f.text());const r=await api('/api/config/import',{cfg:j.cfg||j});toast(r.ok?('✅ '+r.msg):('❌ '+(r.error||'导入失败')));input.value=''}catch(e){toast('❌ 文件解析失败: '+e.message);input.value=''}}
async function cancelGrab(id){const r=await api('/api/cancel-grab',{id});toast(r.ok?'已取消预约, 到点不会再抢这一场':('❌ '+r.error))}
async function cancelEnroll(id){if(!confirm('确定取消报名吗？取消后名额可能被别人抢走, 结果以向学校复查为准。'))return;const r=await api('/api/cancel-enroll',{id});toast(r.ok?'✅ 你取消了这一场':'❌ '+(r.msg||r.error))}
// v31.3: 工作台多账号战况卡 — 主/子账号分开显示, 只读状态 + 快捷启停/重试
let maState=null;
function renderMa(st){
  const el=$('maList');
  if(!el)return;
  if(st)maState=st;
  st=st||maState;
  if(!st)return;
  const subs=st.subs||{ready:[],raw:[]};
  const ready={};(subs.ready||[]).forEach(function(a){ready[a.zjh]=!!a.valid});
  const main=st.user;
  let html='<div class="kv"><span>👑 <b>主账号</b> '+(main?main.xm+' · '+main.xh:'未登录')+'</span><span>'+(main?'<span class="tag">就绪</span>':'<span class="tag" style="background:#fdecea;color:var(--err)">未登录</span>')+'</span></div>';
  const rows=(subs.raw||[]).map(function(a){
    const dis=a.enabled===false, v=ready[a.zjh];
    const stTag=dis?'<span class="tag" style="background:#e8e6e0;color:#7a756c">已停用</span>':(v?'<span class="tag">就绪</span>':'<span class="tag" style="background:#fdecea;color:var(--err)">未就绪</span>');
    const btns=dis?'<button class="btn sm" onclick="toggleAccount(\\''+a.zjh+'\\')">启用</button>':'<button class="btn gray sm" onclick="disableAccount(\\''+a.zjh+'\\')">停用</button> <button class="btn gray sm" onclick="retryAccount(\\''+a.zjh+'\\')">重试登录</button>';
    return '<div class="kv"><span>👤 <b>'+(a.note||'子账号')+'</b> · '+a.zjh+'</span><span>'+stTag+' '+btns+'</span></div>';
  }).join('');
  html+=rows||'<p class="hint" style="margin:6px 0 0">暂无子账号 — 抢报只用主账号。添加: 设置 → 登录与账号</p>';
  if((subs.raw||[]).length&&!subs.raw.every(function(a){return a.enabled===false})){
    const ok=(subs.raw||[]).filter(function(a){return a.enabled!==false&&ready[a.zjh]}).length, tot=(subs.raw||[]).filter(function(a){return a.enabled!==false}).length;
    html+='<p class="hint" style="margin:8px 0 0">开抢时 '+ok+'/'+tot+' 个子账号参战, 与主账号同时并发、互不干扰; 每场结果看下面「每账号抢报详情」</p>';
  }
  el.innerHTML=html;
  el.className='';
}
async function renderAccounts(){  if(!$('accList'))return;
  const r=await api('/api/accounts');
  if(!r||!r.ok)return;
  // v31.2: 以 raw(全部配置, 含停用)渲染 — 之前只画 accounts(探测列表), 停用/未登录的账号直接消失
  const ready={};(r.accounts||[]).forEach(function(a){ready[a.zjh]=!!a.valid});
  const list=(r.raw||[]);
  $('accList').innerHTML=list.length?list.map(function(a){
    const dis=a.enabled===false, v=ready[a.zjh];
    const st=dis?'<span class="tag" style="background:#e8e6e0;color:#7a756c">已停用</span>':(v?'<span class="tag">就绪</span>':'<span class="tag" style="background:#fdecea;color:var(--err)">未就绪</span>');
    const btns=dis
      ?'<button class="btn sm" onclick="toggleAccount(\\''+a.zjh+'\\')">启用</button>'
      :'<button class="btn gray sm" onclick="disableAccount(\\''+a.zjh+'\\')">停用</button> <button class="btn gray sm" onclick="retryAccount(\\''+a.zjh+'\\')">重试登录</button>';
    const pol=(a.types&&a.types.length)?'<span class="hint" style="margin-left:8px">偏好: '+esc(a.types.join('/'))+'</span>':''+((a.block&&a.block.length)?'<span class="hint" style="margin-left:6px">黑名单: '+esc(a.block.join('/'))+'</span>':'');
    return '<div class="kv"><span>👤 '+(a.note?a.note+' · ':'')+a.zjh+' '+st+pol+'</span>'
      +'<span>'+btns+' <button class="btn red sm" onclick="removeAccount(\\''+a.zjh+'\\')">移除</button></span></div>';
  }).join(''):'<p class="hint">尚未添加子账号, 抢报名时只用自己的账号。</p>';
  // v33.5: 偏好编辑下拉 — 账号变更时刷新
  const sel=$('polZjh');
  if(sel){const cur=sel.value;sel.innerHTML=list.map(a=>'<option value="'+esc(a.zjh)+'">'+esc((a.note?a.note+' · ':'')+a.zjh)+'</option>').join('');if(list.some(a=>a.zjh===cur))sel.value=cur;
    const curAcc=list.find(a=>a.zjh===sel.value);if(curAcc){$('polTypes').value=(curAcc.types||[]).join(',');$('polBlock').value=(curAcc.block||[]).join(',');}
    if(!sel._hooked){sel._hooked=1;sel.addEventListener('change',()=>{const acc=(window._polRaw||[]).find(a=>a.zjh===sel.value);if(acc){$('polTypes').value=(acc.types||[]).join(',');$('polBlock').value=(acc.block||[]).join(',')}})}}
  window._polRaw=list;
}
async function addAccount(){if(!needAgree())return;const z=$('subZjh').value.trim(),p=$('subPwd').value,n=$('subNote').value.trim();if(!z||!p)return toast('学号密码必填');const ty=$('polTypes')&&$('subZjh').value.trim()===$('polZjh').value?$('polTypes').value:'',bl=$('subZjh').value.trim()===$('polZjh').value?$('polBlock').value:'';const r=await api('/api/accounts',{action:'add',zjh:z,mm:p,note:n,types:ty,block:bl});if(r.ok){$('subZjh').value='';$('subPwd').value='';$('subNote').value='';toast('✅ 已添加, 正在自动登录该账号, 成功后会推送通知')}else toast('❌ '+r.error);renderAccounts();setTimeout(renderAccounts,3000);setTimeout(renderAccounts,10000)}
async function savePolicy(){const z=$('polZjh').value;if(!z)return toast('没有可编辑的子账号');const r=await api('/api/accounts',{action:'policy',zjh:z,types:$('polTypes').value,block:$('polBlock').value});toast(r.ok?'✅ 偏好已保存 — '+z+' 抢报时按此参与':('❌ '+r.error));renderAccounts()}
/* ---------- v33.6 选课助手 ---------- */
var _xkTabTimer=null;
async function loadXkTab(){
  try{
    const r=await api('/api/xk/status');if(!r.ok)return;
    const grid=$('xkGrid');
    if(grid)grid.innerHTML=[
      ['选课通道', r.open?'🟢 开放':'⚪ 未开放', r.open],
      ['记录开关', r.on?'🟢 记录中':'未开启', r.on],
      ['已捕获请求', r.n+' 条', r.n>0],
      ['POST 提交格式', r.hasPost?('✅ '+r.posts+' 条'):'待抓取', r.hasPost],
    ].map(([k,v,ok])=>'<div class="statbox '+(ok?'good':'bad')+'"><div class="k">'+k+'</div><div class="v">'+esc(String(v))+'</div></div>').join('');
    const btn=$('xkCapBtn');
    if(btn){btn.textContent=r.on?'⏹ 停止记录':'🎯 开启记录';btn.className='btn'+(r.on?' red':'');}
    const ta=$('xkCourses');
    if(ta&&document.activeElement!==ta&&(r.courses||[]).length&&!ta.value.trim())ta.value=(r.courses||[]).join('\\n');
    const rq=$('xkReqs');
    if(rq)rq.innerHTML=(r.requests&&r.requests.length)?'<table><tbody>'+r.requests.map(x=>'<tr><td>'+(x.via||'').toUpperCase()+' '+(x.m||'GET')+'</td><td style="word-break:break-all">'+esc(String(x.u||'').slice(0,80))+(x.b?('<br><span class="hint">body: '+esc(String(x.b).slice(0,60))+'</span>'):'')+'</td></tr>').join('')+'</tbody></table>':'<p class="hint">暂无记录 — 点「开启记录」后去选课页实际提交一次</p>';
  }catch(e){}
  clearTimeout(_xkTabTimer);
  _xkTabTimer=setTimeout(()=>{if($('tab-xk')&&$('tab-xk').style.display!=='none')loadXkTab()},15000);
}
async function toggleXkCapture(){
  const on=!($('xkCapBtn').textContent.includes('停止'));
  const r=await api('/api/xk/capture',{on});
  toast(r.ok?r.msg:('❌ '+r.error));
  loadXkTab();
}
async function openXkPage(){const r=await api('/api/xk/openpage',{});toast(r.ok?r.msg:('❌ '+r.error))}
async function saveXkCourses(){const r=await api('/api/xk/courses',{courses:$('xkCourses').value});toast(r.ok?('✅ 已保存 '+r.n+' 门课程名单'):('❌ '+(r.error||'失败')))}
async function removeAccount(z){if(!confirm('确定移除该子账号？'))return;await api('/api/accounts',{action:'remove',zjh:z});renderAccounts()}
async function toggleAccount(z){await api('/api/accounts',{action:'toggle',zjh:z});renderAccounts()}
async function disableAccount(z){await api('/api/accounts',{action:'toggle',zjh:z});toast('已停用, 抢报时不再使用该账号');renderAccounts()}
async function retryAccount(z){const r=await api('/api/accounts',{action:'retry',zjh:z});toast(r.ok?'正在重试登录(最多 90 秒), 成功后会推送通知':'❌ '+(r.error||'失败'));setTimeout(renderAccounts,3000);setTimeout(renderAccounts,15000);setTimeout(renderAccounts,60000)}
async function precheck(){
  $('pcList').innerHTML='检查中...';
  const r=await api('/api/precheck');
  $('pcList').innerHTML=r.checks.map(c=>'<div style="padding:3px 0;border-bottom:1px dashed var(--line)"><span style="color:'+(c.ok?'var(--ok)':'var(--err)')+'">'+(c.ok?'✔':'✕')+'</span> <b>'+esc(c.name)+'</b>: '+esc(c.info)+'</div>').join('')
    +(r.nextGrab?'<div class="cd" style="margin-top:8px">⏱ 下次开抢: '+r.nextGrab.time+' (约 '+r.nextGrab.left+' 分钟后)</div>':'')
    +(r.nextGrab?'<div style="color:var(--warn);font-size:12px;margin-top:4px">'+esc(r.sleepWarn||'')+'</div>':'')
    +(r.allOk?'<div style="color:var(--ok);font-weight:600;margin-top:6px">全部就绪, 安心等开抢</div>':'');
}
async function showDetail(id){
  $('modalMask').classList.add('show');
  $('mdBody').textContent='加载中...';
  const r=await api('/api/detail?id='+id);
  if(!r.ok){$('mdBody').textContent='❌ '+(r.error||'加载失败');return}
  $('mdTitle').textContent=r.act.hdmc;
  $('mdLink').href=r.link;
  const d=r.det;
  $('mdBody').innerHTML=[
    '<div class="kv"><span>类型</span><b>'+esc(r.act.hdlx)+'</b></div>',
    '<div class="kv"><span>地点</span><b>'+esc(r.act.hddd||'待定')+'</b></div>',
    '<div class="kv"><span>主办</span><b>'+esc(d.zb||'-')+'</b></div>',
    '<div class="kv"><span>报名</span><b>'+esc(r.act.bmkssj)+' ~ '+esc(r.act.bmjssj)+'</b></div>',
    '<div class="kv"><span>活动时间</span><b>'+esc(r.act.hdkssj)+(r.act.hdjssj?' ~ '+esc(r.act.hdjssj):'')+'</b></div>',
    '<div class="kv"><span>人数上限</span><b>'+(d.cap??'?')+'</b></div>',
    '<div class="kv"><span>实践学分</span><b>'+(d.xf??'未公布')+'</b></div>',
    d.qdkssj?'<div class="kv"><span>签到窗口</span><b>'+esc(d.qdkssj)+' ~ '+esc(d.qdjssj||'?')+'</b></div>':'',
    d.hdms?'<p style="margin-top:8px;white-space:pre-wrap;font-size:13px;color:var(--ink)">'+esc(d.hdms)+'</p>':'',
  ].filter(Boolean).join('');
}
async function saveAccount(){const r=await api('/api/account',{zjh:$('accZjh').value.trim(),mm:$('accPwd').value});toast(r.ok?'✅ 账号已保存 (密码已 DPAPI 加密落盘)':('❌ '+r.error))}
// ---- 手机访问面板 ----
let phoneLeftTimer=null;
async function phoneToggle(){
  const turning=$('phonePanel').style.display!=='none';
  const btn=$('phoneBtn');
  btn.disabled=true;
  btn.textContent=turning?'关闭中…':'启动中… (首次需下载约55MB)';
  try{
    const r=await api(turning?'/api/phone/stop':'/api/phone/start',{});
    if(!r.ok){toast('❌ '+r.error);return}
    toast(turning?'📱 手机访问已关闭':'✅ 手机访问已开启');
  }catch(e){toast('❌ '+e.message)}
  finally{btn.disabled=false;btn.textContent='开启手机访问'}
  renderPhonePanel();
}
async function phoneNewCode(){try{const r=await api('/api/phone/newcode',{});if(r.ok)toast('✅ 已生成新配对码');else toast('❌ '+(r.error||'失败'));renderPhonePanel()}catch(e){toast('❌ '+e.message)}}
async function renderPhonePanel(){
  try{
    const r=await api('/api/phone/panel');
    if(r.on){
      $('phoneBody').style.display='none';$('phonePanel').style.display='block';
      if(r.qr){$('phoneQr').src=r.qr;$('phoneQr').style.display='inline-block'}else{$('phoneQr').style.display='none'}
      $('phoneUrl').textContent=r.url||'';
      $('phoneCode').textContent=r.pairCode||'(已配对或已过期)';
      $('phoneStatus').textContent=r.paired?('当前已配对设备: '+r.paired+' 台'):'尚未有设备配对';
      if(phoneLeftTimer)clearInterval(phoneLeftTimer);
      phoneLeftTimer=setInterval(()=>{
        const left=Math.max(0,r.expire-Date.now());
        if(left<=0){$('phoneLeft').textContent='已过期'}
        else{const m=Math.floor(left/60000),s=Math.floor(left%60000/1000);$('phoneLeft').textContent=m+'分'+String(s).padStart(2,'0')+'秒'}
        if(left<=0&&phoneLeftTimer){clearInterval(phoneLeftTimer);phoneLeftTimer=null}
      },1000);
    }else{
      $('phoneBody').style.display='block';$('phonePanel').style.display='none';
      if(phoneLeftTimer){clearInterval(phoneLeftTimer);phoneLeftTimer=null}
    }
  }catch(e){toast('❌ '+e.message)}
}
async function savePush(){await api('/api/config',{webhookType:$('wType').value,webhookUrl:$('wUrl').value.trim(),secret:$('wSec').value.trim(),atAll:$('cAtAll').value==='1'});['wType','wUrl','wSec','cAtAll'].forEach(i=>dirty.delete(i));toast('✅ 推送配置已保存')}
async function saveFeishuApp(){await api('/api/config',{feishuAppId:$('fsAppId').value.trim(),feishuAppSecret:$('fsSecret').value.trim()});['fsAppId','fsSecret'].forEach(i=>dirty.delete(i));toast('✅ 已保存, 正在建立长连接... 若30秒后仍显示未上线, 检查应用权限与发布状态')}
async function checkFeishu(){await api('/api/config',{feishuAppId:$('fsAppId').value.trim(),feishuAppSecret:$('fsSecret').value.trim()});const r=await api('/api/feishu-check',{});toast(r.ok?r.msg:('❌ '+r.error))}
async function saveIdaas(){await api('/api/config',{idaasUser:$('iaUser').value.trim(),idaasPwd:$('iaPwd').value});['iaUser','iaPwd'].forEach(i=>dirty.delete(i));toast('✅ 统一认证账号已保存, 以后自动登录');checkIdaas()}
async function idaasHeaded(){toast("正在弹出可见浏览器...");const r=await api("/api/idaas-headed",{});toast(r.ok?r.msg:("❌ "+r.error))}
async function testIdaas(){await api('/api/config',{idaasUser:$('iaUser').value.trim(),idaasPwd:$('iaPwd').value});['iaUser','iaPwd'].forEach(i=>dirty.delete(i));toast('正在自动登录...');const r=await api('/api/idaas/login',{});toast(r.ok?'✅ 登录成功'+(r.already?'(本来就在线)':''):('❌ '+r.error));checkIdaas()}
async function checkIdaas(){
  const el=$('idaasStat');if(!el)return;
  const r=await api('/api/idaas/status');
  if(!r.ok){el.textContent='检测失败';el.className='badge b-err';return}
  el.textContent=r.loggedIn?'🟢 已登录':(r.configured?(String(r.url||'').includes('second/auth')?'🟡 等待短信验证码(页面已就绪, 点「立即自动登录」)':'🟡 已过期, 有账号密码可自动登'):'⛔ 未配置');
  el.className='badge '+(r.loggedIn?'b-ok':'b-err');
}
async function saveGrab(){await api('/api/config',{autoGrabAll:$('cAll').checked,grabTypes:$('cTypes').value,blockKeywords:$('cBlock').value,autoGrab:$('cKw').value,grabIntervalMs:Math.max(150,+$('cIv2').value||200),grabDurationSec:Math.max(30,+$('cDur').value||180),grabBurst:Math.min(5,Math.max(1,+$('cBurst').value||3)),grabDirtyShots:Math.min(12,Math.max(1,+$('cDirty').value||1)),grabEarlyMs:Math.min(5000,Math.max(300,+$('cEarly').value||2000)),chaseWindowMin:Math.max(1,+$('cChase').value||2)});['cAll','cTypes','cBlock','cKw','cIv2','cDur','cBurst','cDirty','cEarly','cChase'].forEach(i=>dirty.delete(i));toast('抢报设置已保存, 监控实时生效')}
async function saveMonSet(){await api('/api/config',{pollIntervalSec:Math.max(8,+$('cIv').value||30),backflowProbeSec:Math.max(0,+$('cBfSec').value||0),preNotifyMinutes:$('cPre').value,preAtAll:$('cPreAtAll').value==='1',notifyTimes:$('cNotify').value,qrPushTimes:$('cQrPush')?$('cQrPush').value:'',termStart:$('cTerm')?$('cTerm').value.trim():'',activityReminderMin:+$('cActRemind').value||0});['cIv','cBfSec','cPre','cPreAtAll','cNotify','cQrPush','cTerm','cActRemind'].forEach(i=>dirty.delete(i));toast('✔ 监控参数已保存')}
// ---- 更多页: 手风琴 + 预取 ----
var _moreLoaded={};
function loadMore(){
  if(!_moreLoaded)_moreLoaded={};
  const loaders={pay:loadPayroll,dorm:loadDorm,msg:loadMessages,venue:loadVenues,urp:loadUrp,ms:loadMs,xjh:loadXjh,job:loadJobs};
  for(const k of Object.keys(loaders)){
    if(_moreLoaded[k])continue;
    _moreLoaded[k]=1;
    try{loaders[k]()}catch(e){console.error('预取模块失败:',k,e)}
  }
}
function moreShow(key){
  const node=document.querySelector('#tab-more .tnode[data-panel="'+key+'"]');
  if(!node)return;
  const wasOpen=node.classList.contains('open');
  document.querySelectorAll('#tab-more .tnode.open').forEach(n=>n.classList.remove('open'));
  if(!wasOpen)node.classList.add('open');
}
async function loadMs(){
  const r=await api('/api/manuscripts');
  if(!r.ok){$('msBody').textContent='拉取失败';return}
  $('msMeta').textContent='共 '+r.list.length+' 条';
  $('msBody').innerHTML=r.list.length?r.list.map(x=>'<div style="padding:6px 0;border-bottom:1px dashed var(--line)">'
    +'<b>'+esc(x.title)+'</b> <span class="tag">'+esc(x.type)+'</span> '+(x.status==='进行中'?'<span class="tag" style="background:rgba(180,83,9,.12);color:var(--warn)">进行中</span>':'<span class="tag">'+esc(x.status||'-')+'</span>')
    +'<br><span class="hint">学分 '+esc(x.credit)+' · 截止 '+esc(x.deadline||'-')+'</span></div>').join(''):'<p class="hint">暂无投稿记录</p>';
}
async function loadUrp(){  if(!window._urpLoaded){window._urpLoaded=1;checkIdaas()}
  const r=await api('/api/urp/timetable'+(window._urpWeek?'?week='+window._urpWeek:''));
  if(!r.ok){
    $('urpBody').innerHTML='<p class="hint">'+(r.needBrowser?'⚠️ 需要登录统一认证平台：<br>':'')
      +'<span style="color:var(--err)">'+esc(r.error||'')+'</span><br><br>'
      +'<button class="btn sm" onclick="testIdaas()">🔑 用账号密码自动登录</button> '
      +'<a class="btn ghost sm" style="text-decoration:none" href="https://idaas.webvpn.tjise.edu.cn/frontend/login#/login" target="_blank">手动登录</a></p>';
    return;
  }
  window._urpWeek=r.week; window._urpCur=r.currentWeek;
  $('urpMeta').textContent=(r.term?r.term+' · ':'')+'第'+r.week+'周'+(r.allUnits?' · 总学分 '+r.allUnits:'')+(r.currentWeek?' (当前第'+r.currentWeek+'周)':'');
  const S=12,D=7;
  const g=Array.from({length:S},()=>Array(D).fill(null));
  (r.slots||[]).forEach(s=>{
    const c=(s.day||0)-1,row=(s.start||0)-1;
    if(c<0||c>=D||row<0||row>=S)return;
    const span=Math.max(1,Math.min(s.span||1,S-row));
    g[row][c]={s,span};
    for(let k=1;k<span;k++)if(!g[row+k][c])g[row+k][c]={cov:true};
  });
  const dnames=['一','二','三','四','五','六','日'];
  const stt=r.sectionTimes||[];
  let html='<div style="overflow-x:auto"><table style="width:100%;border-collapse:collapse;font-size:11px;table-layout:fixed">';
  html+='<tr><th style="width:52px;border:1px solid var(--line);padding:3px">节次</th>'+dnames.map(d=>'<th style="border:1px solid var(--line);padding:3px">周'+d+'</th>').join('')+'</tr>';
  for(let row=0;row<S;row++){
    const tm=stt[row]||'';
    html+='<tr><td style="border:1px solid var(--line);text-align:center;color:var(--sub);padding:2px"><div>'+(row+1)+'</div><div style="font-size:9px">'+tm+'</div></td>';
    for(let c=0;c<D;c++){
      const cell=g[row][c];
      if(cell&&cell.cov)continue;
      if(cell&&cell.s){
        html+='<td rowspan="'+cell.span+'" style="border:1px solid var(--line);background:var(--acc2);padding:3px;vertical-align:top">'
          +'<div style="font-weight:600;line-height:1.25">'+esc(cell.s.name)+'</div>'
          +'<div style="color:var(--sub);font-size:10px;margin-top:2px">'+esc(cell.s.room+(cell.s.teacher?' · '+cell.s.teacher:''))+'</div></td>';
      }else{
        html+='<td style="border:1px solid var(--line);height:20px"></td>';
      }
    }
    html+='</tr>';
  }
  html+='</table></div>';
  if(!r.slots||!r.slots.length)html='<p class="hint">第 '+r.week+' 周没有排课</p>';
  $('urpBody').innerHTML=html;
}
function shiftUrp(n){
  if(n===0)window._urpWeek=window._urpCur||null; // v33.4: 「本周」直接跳到已知当前教学周(抓不到才走服务端推算)
  else{const base=window._urpWeek||window._urpCur||1;window._urpWeek=Math.max(1,Math.min(30,base+n));}
  loadUrp();
}
async function loadProgress(){
  const el=$('progBody');if(!el)return;
  const r=await api('/api/urp/progress');
  if(!r.ok){el.textContent='需要先登录统一认证';return}
  const pct=r.totalUnits?Math.min(100,Math.round((r.studied||0)/(r.totalCourses||1)*100)):0;
  $('progMeta').textContent=(r.passRate!=null?('及格率 '+r.passRate+'%'):'');
  el.innerHTML='<div class="kv"><span>培养方案总门数</span><b>'+(r.totalCourses??'-')+' 门</b></div>'
    +'<div class="kv"><span>总学分要求</span><b>'+(r.totalUnits??'-')+' 学分</b></div>'
    +'<div class="kv"><span>已修读</span><b>'+(r.studied??0)+' 门</b></div>'
    +'<div style="margin-top:6px"><div style="background:rgba(245,242,236,.1);border-radius:99px;height:7px"><div style="width:'+pct+'%;height:7px;border-radius:99px;background:var(--acc)"></div></div>'
    +'<div class="hint" style="margin-top:3px">修读进度 '+pct+'%</div></div>'
    +'<p class="hint" style="margin-top:6px">本学期成绩尚未发布 / 学年成绩查询关闭时这里会显示 0，出成绩后自动更新。</p>';
}
async function loadVenues(){
  const r=await api('/api/venues');
  if(!r.ok){$('venBody').textContent='拉取失败';return}
  const stt=['⏳ 审核中','✅ 已通过','❌ 未通过'];
  $('venBody').innerHTML=r.list.length?r.list.map(x=>'<div style="padding:6px 0;border-bottom:1px dashed var(--line)"><b>'+esc(x.cdmc||'场地')+'</b> <span class="tag">'+esc(stt[x.shzt]||('状态'+x.shzt))+'</span><br><span class="hint">🕐 '+esc(x.kssj)+' ~ '+esc(x.jssj)+'</span></div>').join(''):'<p class="hint">暂无场地预约记录</p>';
}
async function loadXjh(){
  const r=await api('/api/xjh');
  if(!r.ok){$('xjhBody').textContent='拉取失败';return}
  $('xjhMeta').textContent='共 '+r.count+' 场';
  const row=x=>'<div style="padding:6px 0;border-bottom:1px dashed var(--line)"><b>'+esc(x.title)+'</b><br><span class="hint">🕐 '+esc(x.start)+' ~ '+esc(x.end)+' · 📍'+esc(x.place||'待定')+'</span></div>';
  $('xjhBody').innerHTML=(r.upcoming.length?'<p class="hint" style="margin:0">即将举行:</p>'+r.upcoming.map(row).join(''):'')
    +(r.past.length?'<p class="hint" style="margin:6px 0 0">已结束:</p>'+r.past.map(row).join(''):'')
    +(!r.upcoming.length&&!r.past.length?'<p class="hint">暂无宣讲会</p>':'');
}
async function loadJobs(){
  const r=await api('/api/jobs');
  if(!r.ok){$('jobBody').textContent='拉取失败';return}
  $('jobBody').innerHTML=r.list.length?r.list.map(x=>'<div style="padding:6px 0;border-bottom:1px dashed var(--line)"><b>'+esc(x.gwmc||'岗位')+'</b>'+(x.zt?' <span class="tag">'+esc(x.zt)+'</span>':'')+'<br><span class="hint">'+esc(x.gznr||x.time||'')+'</span></div>').join(''):'<p class="hint">暂无岗位记录 — 新岗位发布时监控会推送提醒</p>';
}
async function loadPayroll(){
  const sel=$('payMonth');if(!sel.options.length){
    const m=await api('/api/payroll');
    sel.innerHTML=(m.months||[]).map(x=>'<option>'+x+'</option>').join('');
  }
  const r=await api('/api/payroll?month='+sel.value);
  if(!r.ok||!r.detail){$('payBody').innerHTML='暂无该月工资数据';$('payMeta').textContent='';return}
  const d=r.detail;
  $('payMeta').textContent=d.xm+' · '+(d.gsmc||'')+' · '+(d.xzb||'');
  const items=[['实发工资',d.sfgz],['基本工资',d.jbgz],['绩效',d.gzjx],['意外险',d.wxyj],['全勤奖',d.qqj],['其他奖扣',d.psbx+' / 扣'+d.sxkk]];
  $('payBody').innerHTML='<div class="rank-grid">'+items.map(i=>'<div class="rank-box"><div class="num">'+i[1]+'</div><div class="lbl">'+i[0]+'</div></div>').join('')+'</div>';
  const tr=await api('/api/payrollTrend');
  if(tr.ok&&tr.trend.length>1){
    const max=Math.max(...tr.trend.map(x=>x.sfgz),1);
    $('payBody').innerHTML+='<p class="hint" style="margin:10px 0 4px">📈 近一年实发工资趋势</p>'
      +'<div style="display:flex;align-items:flex-end;gap:4px;height:90px">'+tr.trend.map(x=>{
        const w=Math.max(2,Math.round(x.sfgz/max*80));
        return '<div style="flex:1;text-align:center" title="'+x.month+': '+x.sfgz+'元"><div style="font-size:9px;color:var(--sub)">'+x.sfgz+'</div><div style="background:var(--acc);border-radius:3px 3px 0 0;height:'+w+'px"></div><div style="font-size:9px;color:var(--sub);margin-top:2px">'+x.month.slice(5)+'</div></div>';
      }).join('')+'</div>';
  }
}
async function loadMessages(){
  const r=await api('/api/messages');
  if(!r.ok){$('msgBody').textContent='拉取失败';return}
  $('msgMeta').textContent='未读 '+r.unread+' / 共 '+r.count+' 条 · 点击消息直接看详情';
  const list=(r.list||[]).slice().sort((a,b)=>(b.ts||0)-(a.ts||0)).slice(0,20);
  window._msgs=list;
  $('msgBody').innerHTML=list.length?list.map((m,i)=>
    '<div style="padding:7px 0;border-bottom:1px dashed var(--line);cursor:pointer" onclick="toggleMsgDetail('+i+')">'
    +'<div style="display:flex;justify-content:space-between;gap:8px;flex-wrap:wrap"><span>'
    +(m.read?'':'<span class="tag" style="background:#fdecea;color:var(--err)">未读</span> ')
    +'<b>'+esc(m.title)+'</b></span><span class="hint" style="white-space:nowrap">'+esc(m.time)+'</span></div>'
    +(m.desc?'<div class="hint" style="margin-top:2px">'+esc(m.desc)+'</div>':'')
    +'<div id="md_'+i+'" style="display:none;margin-top:6px"></div>'
    +'</div>').join(''):'暂无消息';
}
var _msgLoading={};
async function toggleMsgDetail(i){
  if(!_msgLoading)_msgLoading={};
  const m=(window._msgs||[])[i];if(!m)return;
  const box=document.getElementById('md_'+i);if(!box)return;
  const opening=box.style.display==='none';
  box.style.display=opening?'':'none';
  if(!opening||box.dataset.loaded)return;
  if(!m.url){box.innerHTML='<div class="hint">该消息是纯通知, 没有详情页, 内容如上</div>';box.dataset.loaded=1;return}
  if(_msgLoading[i])return;_msgLoading[i]=1;
  box.innerHTML='<div class="hint">⏳ 正在用已登录的浏览器打开详情页并提取内容(约 10 秒, 只取一次)...</div>';
  const r=await api('/api/messages/detail?id='+encodeURIComponent(m.id)+'&url='+encodeURIComponent(m.url));
  delete _msgLoading[i];
  if(!r.ok){box.innerHTML='<div style="color:var(--err)">❌ '+esc(r.error)+'</div>';return}
  box.dataset.loaded=1;
  let html='<div style="max-height:380px;overflow:auto;border:1px solid var(--line);border-radius:8px;padding:10px 12px;background:var(--hover);font-size:13px;line-height:1.8">'
    +(r.html?r.html:esc(r.text||'(页面无可提取文本)'))
    +(r.fbr?'<div class="hint" style="margin-top:8px">发布人: '+esc(r.fbr)+(r.fbsj?' · '+esc(r.fbsj):'')+'</div>':'')
    +'</div>';
  if(r.attachments&&r.attachments.length){
    html+='<div style="margin-top:8px"><b style="font-size:12.5px">📎 附件 (点击直接下载, 无需登录)</b>';
    r.attachments.forEach((a,j)=>{html+='<div style="padding:3px 0"><a href="/api/msg-file?u='+encodeURIComponent(a.href)+'&name='+encodeURIComponent(a.name||('附件'+(j+1)))+'" style="color:var(--acc)">📥 '+esc(a.name||'附件'+(j+1))+'</a></div>'});
    html+='</div>';
  }
  html+='<div style="margin-top:6px"><span class="hint">原始链接(备用, 浏览器打开仍需登录): </span><a class="hint" href="'+m.url+'" target="_blank">打开 →</a></div>';
  box.innerHTML=html;
}
async function loadDorm(){
  const sel=$('dormMonth');
  if(!sel.options.length){
    const ms=[];const d=new Date();
    for(let i=0;i<6;i++){const x=new Date(d.getFullYear(),d.getMonth()-i,1);ms.push(x.toISOString().slice(0,7))}
    sel.innerHTML=ms.map(x=>'<option>'+x+'</option>').join('');
  }
  const r=await api('/api/dorm?month='+sel.value);
  if(!r.ok){$('dormBody').textContent='拉取失败';return}
  $('dormMeta').textContent=r.month+' · 共 '+r.days+' 天 · 早打卡 '+r.zdCount+' 次 · 晚打卡 '+r.wdCount+' 次';
  $('dormBody').innerHTML='<table><thead><tr><th>日期</th><th>早打卡</th><th>晚打卡</th></tr></thead><tbody>'
    +r.records.map(x=>'<tr><td>'+x.date+'</td>'
      +'<td>'+(x.zdksj?x.zdksj.slice(11)+' ('+(x.zdkzxzt||'')+')':'<span style="color:var(--sub)">未打卡</span>')+'</td>'
      +'<td>'+(x.wdksj?x.wdksj.slice(11)+' ('+(x.wdkzxzt||'')+')':'<span style="color:var(--sub)">未打卡</span>')+'</td></tr>').join('')
    +'</tbody></table>';
}
async function loadReport(){
  const r=await api('/api/report');
  const rk=await api('/api/rank');
  loadProgress();
  $('rpMeta').textContent=(r.xm||'')+' · '+(r.gsmc||'')+' · '+(r.xzb||'')+' · '+r.xn+' '+r.xq;
  $('rpTotal').textContent=r.total+' 分';
  const max=Math.max(...r.modules.map(m=>m.val),1);
  $('rpBars').innerHTML=r.modules.map(m=>{
    const w=Math.round(m.val/max*100);
    const color=m.grade==='合格'||m.grade==='-'?'var(--acc)':(m.val>0?'var(--ok)':'var(--err)');
    return '<div style="margin-bottom:8px"><div style="display:flex;justify-content:space-between;font-size:12px"><span>'+esc(m.name)+'</span><span><b>'+m.val+'</b> 分 · '+esc(m.grade)+'</span></div>'
      +'<div style="background:rgba(245,242,236,.1);border-radius:99px;height:7px;margin-top:3px"><div style="width:'+w+'%;height:7px;border-radius:99px;background:'+color+'"></div></div></div>';
  }).join('');
  let rankHtml='';
  if(rk.gz){
    rankHtml+='<h3 style="margin-top:4px">我的排位 <span class="hint">('+rk.month+' 虚拟工资)</span></h3>'
      +'<div class="rank-grid">'
      +'<div class="rank-box"><div class="num">'+rk.gz.bjpm+'</div><div class="lbl">班级排名</div></div>'
      +'<div class="rank-box"><div class="num">'+rk.gz.fgspm+'</div><div class="lbl">分公司排名</div></div>'
      +'<div class="rank-box"><div class="num">'+rk.gz.pm+'</div><div class="lbl">全校排名</div></div>'
      +'</div>'
      +'<div class="hint" style="margin-top:6px">全校共 '+rk.count+' 人 · 本月工资均值 '+rk.avgGz+' 元';
    if(rk.credit&&rk.credit.pm!=null)rankHtml+=' · 学分排名: 班级 '+rk.credit.bjpm+' / 全校 '+rk.credit.pm;
    rankHtml+='</div>';
  }
  $('rankBox').innerHTML=rankHtml||'<p class="hint">排名数据暂不可用</p>';
  $('rpTypes').innerHTML=(r.types&&r.types.length)?r.types.map(t=>{
    const total=r.types.reduce((s,x)=>s+x.cycs,0)||1;const w=Math.round(t.cycs/total*100);
    return '<div style="margin-bottom:8px"><div style="display:flex;justify-content:space-between;font-size:12px"><span>'+esc(t.hdlx)+'</span><span><b>'+t.cycs+'</b> 次 ('+w+'%)</span></div>'
      +'<div style="background:rgba(245,242,236,.1);border-radius:99px;height:7px;margin-top:3px"><div style="width:'+w+'%;height:7px;border-radius:99px;background:var(--ok)"></div></div></div>';
  }).join(''):'<p class="hint">暂无数据</p>';
  const rows=[...r.bonus,...r.minus];
  $('rpBonus').innerHTML=rows.length?'<table><thead><tr><th>活动</th><th>类型</th><th>得分</th></tr></thead><tbody>'
    +rows.map(x=>'<tr><td>'+esc(x.mc)+'</td><td><span class="tag">'+esc(x.lx)+'</span></td><td><b style="color:'+(x.sjdf-0>=0?'var(--ok)':'var(--err)')+'">'+x.sjdf+'</b></td></tr>').join('')
    +'</tbody></table>':'<p class="hint">暂无得分明细</p>';
  if(r.wg!=null){$('rpTypes').innerHTML+='<p class="hint" style="margin-top:6px">⚠️ 违规情况: 通报 '+((r.wg&&r.wg.tgcs)||0)+' 次 · 处分 '+((r.wg&&r.wg.cncs)||0)+' 次</p>';}
}
sync();

/* ================= v26 · 开场滚动电影 =================
   滚动映射: 0 → 花园飞入 / 巨字放大穿屏 / 眼睛膨胀 / 黑场 → 倒计时登场
   只在 cine 可见时跑 rAF; 会话内可跳过; prefers-reduced-motion 退化为静态海报 */
(function () {
  var root = document.documentElement;
  try { if (sessionStorage.getItem('yxy-cine-seen') === '1') root.classList.add('cine-off'); } catch (e) { /* 隐身模式 */ }
  var cine = document.getElementById('cine');
  if (!cine) return;
  var RM = false, FINE = false;
  try { RM = matchMedia('(prefers-reduced-motion: reduce)').matches; FINE = matchMedia('(pointer: fine)').matches; } catch (e) { /* ignore */ }

  var layers = [].slice.call(cine.querySelectorAll('.cine-garden img'));
  var eye = cine.querySelector('.cine-eye');
  var veil = cine.querySelector('.cine-veil');
  var black = cine.querySelector('.cine-black');
  var brand = cine.querySelector('.cine-brand');
  var h1 = cine.querySelector('.cine-h1');
  var sub = cine.querySelector('.cine-p');
  var stats = cine.querySelector('.cine-stats');
  var hint = cine.querySelector('.cine-hint');
  var skip = document.getElementById('cineSkip');
  var enterBtn = document.getElementById('cineEnter');

  var heap = layers.map(function (el) {
    var x = parseFloat(el.style.getPropertyValue('--x')) || 50;
    var y = parseFloat(el.style.getPropertyValue('--y')) || 50;
    return {
      el: el,
      d: parseFloat(el.getAttribute('data-d') || '.8'),
      dx: x < 50 ? -1 : 1,
      dy: y < 55 ? -1 : 1,
      r: parseFloat(el.style.getPropertyValue('--r')) || 0,
      f: el.getAttribute('data-flight') === null ? 0 : parseFloat(el.getAttribute('data-flight')),
      ph: parseFloat(el.getAttribute('data-phase') || '0')
    };
  });

  var p = 0, px = 0, py = 0, mx = 0, my = 0, raf = 0, last = 0, t0 = performance.now();

  function clamp(v) { return v < 0 ? 0 : v > 1 ? 1 : v; }
  function smooth(t) { t = clamp(t); return t * t * (3 - 2 * t); }

  function render(now) {
    var vh = window.innerHeight;
    var rect = cine.getBoundingClientRect();
    if (rect.bottom < -160 || rect.top > vh + 160) { raf = 0; return; }
    var dist = Math.max(1, cine.offsetHeight - vh);
    var target = clamp(-rect.top / dist);
    var dt = Math.min(64, last ? now - last : 16);
    last = now;
    p += (target - p) * (1 - Math.exp(-dt / 90));
    px += (mx * 22 - px) * (1 - Math.exp(-dt / 280));
    py += (my * 14 - py) * (1 - Math.exp(-dt / 280));

    if (!RM) {
      for (var k = 0; k < heap.length; k++) {
        var o = heap[k];
        var ip = smooth((now - t0 - k * 85) / 1150);
        var off = 1 - ip;
        var tx = o.dx * off * (90 + 150 * o.d) + o.dx * p * 36 * o.d + px * o.d * 9;
        var ty = o.dy * off * (60 + 130 * o.d) + o.dy * p * 30 * o.d + py * o.d * 7;
        var sc = 1 + p * 0.12 * o.d + off * 0.05;
        var rot = o.r + o.dx * off * 5;
        var wing = 1;
        if (o.f) {
          tx += Math.sin(now * 0.0012 * (o.f < 0 ? -1 : 1) + o.ph) * 11;
          ty += Math.cos(now * 0.0009 + o.ph) * 8;
          rot += Math.sin(now * 0.0013 + o.ph) * 5;
          wing = 0.4 + 0.6 * Math.abs(Math.sin(now * 0.0055 + o.ph));
        }
        o.el.style.transform = 'translate(-50%,-50%) translate3d(' + tx.toFixed(1) + 'px,' + ty.toFixed(1) + 'px,0) rotate(' + rot.toFixed(2) + 'deg) scale(' + sc.toFixed(3) + ')' + (o.f ? ' scaleX(' + wing.toFixed(3) + ')' : '');
      }
      var s1 = 1 + 1.35 * smooth((p - 0.06) / 0.4);
      h1.style.transform = 'scale(' + s1.toFixed(3) + ')';
      h1.style.opacity = (1 - smooth((p - 0.26) / 0.2)).toFixed(3);
      brand.style.opacity = (1 - smooth((p - 0.18) / 0.18)).toFixed(3);
      var out = 1 - smooth((p - 0.04) / 0.2);
      sub.style.opacity = out.toFixed(3);
      stats.style.opacity = out.toFixed(3);
      stats.style.transform = 'translateY(' + (smooth((p - 0.04) / 0.3) * 26).toFixed(1) + 'px)';

      eye.style.opacity = smooth((p - 0.3) / 0.16).toFixed(3);
      var es = 0.24 * Math.exp(Math.max(0, p - 0.34) * 3.9);
      eye.style.transform = 'translate(-50%,-50%) scale(' + Math.min(es, 3.4).toFixed(3) + ')';
      veil.style.opacity = (0.5 + 0.5 * smooth((p - 0.24) / 0.4)).toFixed(3);
      black.style.opacity = (smooth((p - 0.8) / 0.14) * 0.9).toFixed(3);
      if (enterBtn) {
        var ep = smooth((p - 0.78) / 0.1);
        enterBtn.style.opacity = ep.toFixed(3);
        enterBtn.style.transform = 'translateX(-50%) translateY(' + ((1 - ep) * 12).toFixed(1) + 'px)';
        enterBtn.style.pointerEvents = ep > 0.2 ? 'auto' : 'none';
      }
      hint.style.opacity = (1 - smooth(p / 0.12)).toFixed(3);
      if (skip) { var sop = 1 - smooth((p - 0.86) / 0.1); skip.style.opacity = sop.toFixed(3); skip.style.pointerEvents = sop > 0.3 ? 'auto' : 'none'; }
    }
    raf = requestAnimationFrame(render);
  }

  function wake() {
    if (raf) return;
    last = 0;
    raf = requestAnimationFrame(render);
  }

  try {
    new IntersectionObserver(function (es) {
      for (var i = 0; i < es.length; i++) if (es[i].isIntersecting) wake();
    }, { threshold: 0.01 }).observe(cine);
  } catch (e) { wake(); }

  if (FINE && !RM) {
    window.addEventListener('pointermove', function (e) {
      mx = (e.clientX / window.innerWidth - 0.5) * 2;
      my = (e.clientY / window.innerHeight - 0.5) * 2;
    }, { passive: true });
  }

  function goWork(remember) {
    if (remember) {
      try { sessionStorage.setItem('yxy-cine-seen', '1'); } catch (e) { /* ignore */ }
      root.classList.add('cine-off');
      if (raf) { cancelAnimationFrame(raf); raf = 0; }
    }
    var anchor2 = document.getElementById('tab-wb') || document.querySelector('.hero');
    if (anchor2) anchor2.scrollIntoView({ behavior: 'auto', block: 'start' });
  }
  if (skip) skip.addEventListener('click', function () {
    goWork(true);
    if (typeof toast === 'function') toast('开场已收起 · 本会话直接看工作台');
  });
  if (enterBtn) enterBtn.addEventListener('click', function () { goWork(false); });

  /* 真实数据注入: 下一场倒计时 / 预约数 / 已报名 / 学分 */
  var cdEl = document.getElementById('cineCd');
  var schEl = document.getElementById('cineSch');
  var enrEl = document.getElementById('cineEnr');
  var xfEl = document.getElementById('cineXf');
  function pick(id) {
    var n = document.getElementById(id);
    return n ? (n.textContent || '').replace(/\s+/g, '') : '';
  }
  function syncCine() {
    if (cdEl) {
      var v = pick('heroCd') || '--:--';
      var live = /\d/.test(v) && v !== '--:--:--' && v !== '--:--';
      cdEl.textContent = live ? v : '--:--';
      cdEl.className = live ? 'live' : '';
    }
    if (schEl) { var n1 = pick('monSch').replace(/[^0-9]/g, ''); schEl.textContent = n1 || '0'; }
    if (enrEl) { var m2 = (pick('stEnrolled') || '').match(/[0-9]+([.][0-9]+)?/); enrEl.textContent = m2 ? m2[0] : '-'; }
    if (xfEl) { var m3 = (pick('stXf') || '').match(/[0-9]+([.][0-9]+)?/); xfEl.textContent = m3 ? m3[0] : '-'; }
  }
  syncCine();
  setInterval(syncCine, 900);

  /* 倒计时登场: 首次滚到 hero 时淡入 */
  var heroEl = document.querySelector('.hero');
  if (heroEl) {
    try {
      var io2 = new IntersectionObserver(function (es) {
        for (var i = 0; i < es.length; i++) {
          if (es[i].isIntersecting) { es[i].target.classList.add('in'); io2.unobserve(es[i].target); }
        }
      }, { threshold: 0.15 });
      io2.observe(heroEl);
    } catch (e) { heroEl.classList.add('in'); }
  }
})();


/* ================= v27 · 功能模块章节化 =================
   花园背景常驻 + 玻璃面板 + 模块切换黑场过渡 */
(function () {
  var bg = document.getElementById('stage-bg');
  var wipe = document.createElement('div'); wipe.className = 'wipe'; document.body.appendChild(wipe);
  var bloom = document.createElement('div'); bloom.className = 'bloom'; document.body.appendChild(bloom);
  var layers = bg ? [].slice.call(bg.querySelectorAll("img")) : [];
  var raf = 0, last = 0, on = false;

  function loop(now) {
    last = now;
    var y = window.scrollY;
    for (var i = 0; i < layers.length; i++) {
      var el = layers[i];
      var d = parseFloat(el.getAttribute("data-d")) || 1;
      var ty = (-y * 0.035 * d).toFixed(1);
      var sc = (1 + Math.min(y, 5000) * 0.000012 * d).toFixed(4);
      el.style.transform = "translate(-50%,-50%) translate3d(0," + ty + "px,0) rotate(" + el.getAttribute("data-r") + "deg) scale(" + sc + ")";
    }
    if (raf) raf = requestAnimationFrame(loop);
  }
  function start() { if (!raf) { raf = requestAnimationFrame(loop); } }

  function showBg() { if (!bg || on) return; on = true; bg.classList.add("on"); start(); }

  var hero = document.querySelector(".hero");
  try {
    var io = new IntersectionObserver(function (es) {
      for (var i = 0; i < es.length; i++) if (es[i].isIntersecting) showBg();
    }, { threshold: 0.12 });
    if (hero) io.observe(hero);
  } catch (e) { showBg(); }
  if (document.documentElement.classList.contains("cine-off")) showBg();

  var meta = { report: ["02", "成绩单", "Transcript"], more: ["03", "工资 · 消息 · 考勤", "Campus ops"], set: ["04", "设置", "Settings"], logs: ["05", "日志", "Runtime log"] };
  Object.keys(meta).forEach(function (k) {
    var tab = document.getElementById("tab-" + k);
    if (!tab || tab.querySelector(".ch-h")) return;
    var h = document.createElement("div"); h.className = "ch-h";
    h.innerHTML = '<span class="no">' + meta[k][0] + '</span><h2>' + meta[k][1] + '</h2><span class="en">' + meta[k][2] + '</span>';
    tab.insertBefore(h, tab.firstChild);
  });

  var navBtns = document.querySelectorAll("nav button[data-tab]");
  [].forEach.call(navBtns, function (b) {
    b.addEventListener("click", function () {
      var t = b.getAttribute("data-tab");
      var tab = document.getElementById("tab-" + t);
      if (!tab) return;
      wipe.classList.add("on");
      setTimeout(function () {
        tab.classList.add("tab-enter");
        setTimeout(function () { tab.classList.remove("tab-enter"); }, 1350);
        var tcards = [].slice.call(tab.querySelectorAll(".card"));
        tcards.forEach(function (c) { c.classList.remove("rv-in"); c.style.transitionDelay = "0ms"; });
        setTimeout(function () {
          tcards.forEach(function (c, ci) { c.style.transitionDelay = (Math.min(ci, 5) * 75) + "ms"; c.classList.add("rv-in"); });
        }, 70);
        var top = tab.getBoundingClientRect().top + window.scrollY + 6;
        window.scrollTo({ top: Math.max(0, top), behavior: "instant" });
        wipe.classList.remove("on");
        bloom.classList.remove("go");
        void bloom.offsetWidth;
        bloom.classList.add("go");
        showBg();
      }, 180);
    });
  });
})();

/* ================= v28 · 模块电影化 =================
   卡片滚动视差 + 进场显现 + 章节装饰层 + 眼睛转场 */
(function () {
  var RM = false;
  try { RM = matchMedia('(prefers-reduced-motion: reduce)').matches; } catch (e) { /* ignore */ }
  var root = document.documentElement;
  root.classList.add('js-rv');

  var cards = [].slice.call(document.querySelectorAll('.card'));

  if (RM || !('IntersectionObserver' in window)) {
    cards.forEach(function (c) { c.classList.add('rv-in'); });
  } else {
    var io = new IntersectionObserver(function (es) {
      for (var i = 0; i < es.length; i++) {
        if (!es[i].isIntersecting) continue;
        var el = es[i].target;
        var sibs = [].slice.call(el.parentElement.children).filter(function (x) { return x.classList.contains('card'); });
        var idx = Math.max(0, sibs.indexOf(el));
        el.style.transitionDelay = (Math.min(idx, 4) * 90) + 'ms';
        el.classList.add('rv-in');
        io.unobserve(el);
      }
    }, { threshold: 0.06, rootMargin: '0px 0px -4% 0px' });
    cards.forEach(function (c) { io.observe(c); });
  }

  /* 章节装饰层 */
  var decoMap = {
    wb: [['poppy', -7, 8, 15, 1.1], ['vine', 98, 10, 12, 1.4]],
    report: [['3left-top', -6, 3, 19, .9], ['right-bot', 98, 76, 17, 1.2]],
    more: [['hand', -8, 58, 17, 1.3], ['3right', 98, 8, 19, 1]],
    set: [['left-centr', -7, 6, 17, 1.2], ['vine', 99, 64, 11, .9]],
    logs: [['poppy', 99, 4, 11, 1], ['3left-bot', -6, 80, 19, 1.3]]
  };
  Object.keys(decoMap).forEach(function (k) {
    var tab = document.getElementById('tab-' + k);
    if (!tab || tab.querySelector('.tab-deco')) return;
    var d = document.createElement('div');
    d.className = 'tab-deco';
    decoMap[k].forEach(function (it) {
      var im = document.createElement('img');
      im.src = '/cine/' + it[0] + '.webp';
      im.alt = '';
      im.style.setProperty('--x', it[1] + '%');
      im.style.setProperty('--y', it[2] + '%');
      im.style.setProperty('--w', it[3] + '%');
      im.setAttribute('data-d', it[4]);
      d.appendChild(im);
    });
    tab.insertBefore(d, tab.firstChild);
    requestAnimationFrame(function () { d.classList.add('on'); });
  });

  if (RM) return;

  var decoImgs = [].slice.call(document.querySelectorAll('.tab-deco img'));
  var raf = 0, last = 0;

  function tick(now) {
    if (now - last < 32) { raf = requestAnimationFrame(tick); return; }
    last = now;
    var vh = window.innerHeight;
    var i, r;

    for (i = 0; i < cards.length; i++) {
      var c = cards[i];
      if (c.offsetParent === null) continue;
      r = c.getBoundingClientRect();
      if (r.bottom < -160 || r.top > vh + 160) continue;
      c.style.setProperty('--py', (((r.top + r.height / 2 - vh / 2) / vh) * -24).toFixed(1) + 'px');
    }

    for (i = 0; i < decoImgs.length; i++) {
      var im = decoImgs[i];
      var host = im.parentElement && im.parentElement.parentElement;
      if (!host || host.offsetParent === null) continue;
      var d = parseFloat(im.getAttribute('data-d')) || 1;
      r = im.getBoundingClientRect();
      var off = (r.top - vh / 2) * -0.07 * d;
      im.style.transform = 'translate3d(0,' + off.toFixed(1) + 'px,0)';
    }
    raf = requestAnimationFrame(tick);
  }
  raf = requestAnimationFrame(tick);

  document.addEventListener('visibilitychange', function () {
    if (document.hidden) { cancelAnimationFrame(raf); raf = 0; }
    else if (!raf) { last = 0; raf = requestAnimationFrame(tick); }
  });
})();


/* ================= v29.2 · 全局蝴蝶群 (真实飞行 + 驻足) =================
   慢扇翅 + 可快可慢 + 随机驻足屏幕任意位置歇脚, 起飞冲刺 */
(function () {
  var layer = document.getElementById('gflies');
  if (!layer) return;
  var RM = false;
  try { RM = matchMedia('(prefers-reduced-motion: reduce)').matches; } catch (e) { /* ignore */ }

  /* [ax%(起点x), ay%(起点y), w(px), v(px/s 基速), fs(扇翅Hz), ph(相位), op, blur] */
  var CFG = [
    [8,  20, 64, 36, 2.6, .15, .95, 0],
    [30, 12, 46, 44, 3.0, 2.1, .9,  0],
    [55, 26, 76, 32, 2.2, 1.1, .92, 0],
    [80, 14, 40, 50, 3.2, 3.3, .84, 1.1],
    [90, 34, 56, 38, 2.4, .8,  .9,  0],
    [16, 46, 44, 46, 2.8, 4.2, .86, .5],
    [64, 52, 68, 34, 2.1, 2.7, .9,  0],
    [44, 36, 36, 54, 3.1, 1.6, .8,  1.3],
    [86, 66, 58, 40, 2.3, 3.8, .88, 0],
    [22, 72, 50, 44, 2.7, 4.9, .86, .4],
    [70, 80, 62, 36, 2.5, .3,  .9,  0]
  ];
  var TAU = 6.28318;
  function angDiff(t, a) { var d = (t - a) % TAU; if (d > 3.14159) d -= TAU; if (d < -3.14159) d += TAU; return d; }

  var flock = [];
  for (var i = 0; i < CFG.length; i++) {
    var c = CFG[i];
    var img = document.createElement('img');
    img.src = '/cine/butterfly.webp';
    img.alt = '';
    img.style.width = c[2] + 'px';
    img.style.opacity = c[6];
    if (c[7]) img.style.filter = 'blur(' + c[7] + 'px) brightness(1.06)';
    layer.appendChild(img);
    flock.push({
      el: img, w: c[2], v: c[3], fs: c[4], ph: c[5], st: 'fly',
      x: c[0] * innerWidth / 100, y: c[1] * innerHeight / 100,
      a: (Math.random() - 0.5) * TAU, ft: c[5] * TAU,
      ftT: 4 + Math.random() * 8, rt: 0, boost: 1, boostT: 0
    });
  }

  if (RM) {
    for (var j = 0; j < flock.length; j++) {
      var b = flock[j];
      b.el.style.transform = 'translate3d(' + (b.x - b.w / 2).toFixed(0) + 'px,' + (b.y - b.w / 2).toFixed(0) + 'px,0)';
    }
    layer.classList.add('on');
    return;
  }

  var last = 0;
  function tick(now) {
    var dt = Math.min(64, last ? now - last : 16) / 1000;
    last = now;
    var W = innerWidth, H = innerHeight, t0 = now * 0.001;
    var m = Math.min(W, H) * 0.12 + 50;
    for (var i = 0; i < flock.length; i++) {
      var b = flock[i];
      var dir, lean, flutter, bob, sx;

      if (b.st === 'rest') {
        /* ── 驻足: 翅膀缓慢开合, 偶尔小颤动, 位置基本不动 ── */
        b.rt -= dt;
        b.ft += dt * 0.55 * TAU;
        var wing = 0.5 + 0.5 * Math.sin(b.ft);
        sx = 0.55 + 0.34 * wing;
        bob = Math.sin(b.ft) * b.w * 0.018;
        if (Math.sin(t0 * 7.3 + b.ph * 11) > 0.985) { flutter = 2.5; b.ft += dt * 5 * TAU; }
        else flutter = 0;
        dir = Math.cos(b.a) >= 0 ? 1 : -1;
        lean = Math.sin(b.a) * 4 * dir;
        if (b.rt <= 0) {
          b.st = 'fly'; b.ftT = 6 + Math.random() * 10;
          b.boost = 1.6; b.boostT = 1.4;            /* 起飞冲刺 */
        }
      } else {
        /* ── 飞行: 可快可慢, 包络在悬停与冲刺之间连续变化 ── */
        b.boostT -= dt; if (b.boostT <= 0) b.boost = 1;
        var duty = 0.5 + 0.5 * Math.sin(t0 * 0.55 + b.ph * 2.4);
        var p = duty * duty * (3 - 2 * duty);
        var v = b.v * (0.10 + 0.9 * p) * b.boost;
        /* 航向随机游走: 三频噪声叠加, 轨迹不规则 */
        var wa = Math.sin(t0 * 1.1 + b.ph * 5.1) * 0.9 + Math.sin(t0 * 2.3 + b.ph * 8.7) * 0.6 + Math.sin(t0 * 0.37 + b.ph) * 0.5;
        b.a += wa * dt * 1.7;
        /* 边界回中: 靠边时平滑转向屏幕中部 */
        if (b.x < m || b.x > W - m || b.y < m * 0.75 || b.y > H - m * 0.85) {
          var home = Math.atan2(H * 0.44 - b.y, W * 0.5 - b.x);
          b.a += angDiff(home, b.a) * Math.min(1, dt * 2.4);
        }
        /* 扇翅(慢频): 冲刺时稍快; 上下颠簸与扇翅同步 */
        b.ft += dt * b.fs * (0.7 + 0.6 * p) * TAU;
        var flap = Math.abs(Math.sin(b.ft));
        bob = Math.sin(b.ft) * b.w * (0.10 + 0.13 * p);
        /* 前进 */
        b.x += Math.cos(b.a) * v * dt;
        b.y += Math.sin(b.a) * v * dt * 0.8;
        if (b.x < -80) b.x = -80; if (b.x > W + 80) b.x = W + 80;
        if (b.y < -70) b.y = -70; if (b.y > H + 70) b.y = H + 70;
        dir = Math.cos(b.a) >= 0 ? 1 : -1;
        lean = Math.sin(b.a) * 13 * dir;
        flutter = Math.sin(b.ft * 2) * 4;
        sx = 0.30 + 0.70 * flap;
        /* 驻足判定: 包络落到悬停段且到了随机时机 → 落在当前任意位置 */
        b.ftT -= dt;
        if (b.ftT <= 0) {
          if (p < 0.22) { b.st = 'rest'; b.rt = 2.5 + Math.random() * 5; }
          else b.ftT = 1.2 + Math.random() * 1.5;
        }
      }

      b.el.style.transform = 'translate3d(' + (b.x - b.w / 2).toFixed(1) + 'px,' + (b.y + bob - b.w / 2).toFixed(1) + 'px,0) rotate(' + (lean + flutter).toFixed(2) + 'deg) scaleX(' + (dir * sx).toFixed(3) + ')';
    }
    requestAnimationFrame(tick);
  }
  layer.classList.add('on');
  requestAnimationFrame(tick);
  document.addEventListener('visibilitychange', function () { last = 0; });
})();

</script>
</body>
</html>`;

// ---------- 手机页 (v24: 对标桌面端 — 黑底纸白 + 完整滚动电影开场 + 底部四标签 + 5 只蝴蝶) ----------
const PHONE_HTML = `<!DOCTYPE html>
<html lang="zh">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,maximum-scale=1,viewport-fit=cover">
<meta name="theme-color" content="#000000">
<title>元小元 · 手机遥控</title>
<style>
:root{
  --bg:#000; --paper:#f5f2ec; --sub:rgba(245,242,236,.52); --line:rgba(245,242,236,.15);
  --glass:rgba(245,242,236,.05); --glass2:rgba(245,242,236,.09);
  --ok:#63d68f; --warn:#ffb340; --err:#ff6a5e; --led-ink:#ffb340; --acc:#ff9d7e;
  --serif:Georgia,'Times New Roman','Songti SC',STSong,STZhongsong,SimSun,serif;
}
*{box-sizing:border-box;margin:0;padding:0;-webkit-tap-highlight-color:transparent}
html{background:#000}
body{
  background:#000;color:var(--paper);min-height:100vh;
  font:14px/1.65 Manrope,ui-sans-serif,-apple-system,'PingFang SC','Microsoft YaHei',sans-serif;
  -webkit-font-smoothing:antialiased;padding:0 14px calc(80px + env(safe-area-inset-bottom));
}
::selection{background:var(--paper);color:#000}
::-webkit-scrollbar{width:4px;height:4px}
::-webkit-scrollbar-thumb{background:rgba(245,242,236,.2);border-radius:99px}
@keyframes pgIn{0%{opacity:0;transform:translateY(8px)}to{opacity:1;transform:none}}
@keyframes chIn{0%{opacity:0;filter:blur(3px);transform:translateY(.5em)}to{opacity:1;filter:none;transform:none}}
@keyframes blink{0%,49%{opacity:1}50%,100%{opacity:.25}}
@keyframes dotP{0%,60%,to{opacity:.25}30%{opacity:1}}
@keyframes ledPulse{0%,100%{text-shadow:0 0 14px rgba(255,110,80,.6)}50%{text-shadow:0 0 26px rgba(255,110,80,.95)}}
@keyframes sweep{from{background-position:170% 0}to{background-position:-70% 0}}

/* ===== stage-bg · 花园常驻背景 (低亮度) ===== */
.stage-bg{position:fixed;inset:0;z-index:-1;pointer-events:none;overflow:hidden}
.stage-bg img{position:absolute;left:var(--x);top:var(--y);width:var(--w);transform:translate(-50%,-50%) rotate(var(--r,0deg));will-change:transform;filter:brightness(var(--b,.55)) saturate(.9);opacity:.6}
.stage-bg::after{content:'';position:absolute;inset:0;background:radial-gradient(ellipse at 50% 42%,transparent 30%,rgba(0,0,0,.62) 82%)}

/* ===== 全局蝴蝶 (5 只 · 慢扇翅 · 可驻足) ===== */
.gflies{position:fixed;inset:0;z-index:42;pointer-events:none;opacity:0;transition:opacity 1.8s ease .5s}
.gflies.on{opacity:1}
.gflies img{position:absolute;left:0;top:0;width:44px;will-change:transform;transform:translate3d(-200px,-200px,0);filter:brightness(1.06)}

/* ===== 开场滚动电影 (210svh) ===== */
.cine{position:relative;height:210svh;margin:0 -14px;background:#000;overflow:clip;isolation:isolate}
.cine-stick{position:sticky;top:0;height:100svh;overflow:hidden;display:flex;align-items:center;justify-content:center}
.cine-garden{position:absolute;inset:0;z-index:1;pointer-events:none}
.cine-garden img{position:absolute;left:var(--x);top:var(--y);width:var(--w);transform:translate(-50%,-50%) rotate(var(--r,0deg));will-change:transform;filter:brightness(var(--b,.9))}
.cine-eye{position:absolute;left:50%;top:50%;width:128vw;aspect-ratio:713/743;transform:translate(-50%,-50%) scale(.24);opacity:0;z-index:2;pointer-events:none;will-change:transform,opacity}
.cine-eye img{width:100%;height:100%;object-fit:cover}
.cine-eye .shade{position:absolute;inset:0;background:radial-gradient(circle at center,rgba(0,0,0,.36),rgba(0,0,0,0) 66%)}
.cine-veil{position:absolute;inset:0;z-index:3;pointer-events:none;background:radial-gradient(ellipse at 50% 52%,rgba(0,0,0,.18),rgba(0,0,0,.88) 80%)}
.cine-black{position:absolute;inset:0;z-index:6;background:#000;opacity:0;pointer-events:none}
.cine-copy{position:relative;z-index:5;width:100%;padding:0 7%;text-align:center}
.cine-brand{display:inline-block;font-size:10px;letter-spacing:.34em;color:rgba(245,242,236,.72);margin-bottom:16px;padding-bottom:8px;border-bottom:1px solid rgba(245,242,236,.42);will-change:opacity}
.cine-h1{font-family:var(--serif);font-weight:400;font-size:clamp(34px,11vw,58px);line-height:1.06;letter-spacing:.02em;color:var(--paper);will-change:transform,opacity;transform-origin:50% 50%}
.cine-p{margin-top:14px;font-size:9.5px;letter-spacing:.2em;color:rgba(245,242,236,.7);text-transform:uppercase;will-change:opacity}
.cine-stats{margin-top:24px;display:flex;justify-content:center;gap:16px 22px;flex-wrap:wrap;will-change:opacity,transform}
.cine-stats i{display:block;font-style:normal;font-size:8px;letter-spacing:.24em;text-transform:uppercase;color:rgba(245,242,236,.55)}
.cine-stats b{display:block;margin-top:8px;font-family:var(--serif);font-size:19px;font-weight:400;font-variant-numeric:tabular-nums;color:var(--paper);letter-spacing:.04em}
.cine-stats b.live{color:var(--acc);text-shadow:0 0 22px rgba(255,130,100,.4)}
.cine-skip{position:absolute;right:12px;bottom:calc(16px + env(safe-area-inset-bottom));z-index:7;font-size:9px;letter-spacing:.22em;text-transform:uppercase;color:rgba(245,242,236,.55);border:1px solid var(--line);border-radius:999px;padding:8px 14px;cursor:pointer;background:rgba(0,0,0,.35);backdrop-filter:blur(10px);-webkit-backdrop-filter:blur(10px);transition:opacity .4s}
.cine-enter{position:absolute;left:50%;bottom:14%;z-index:7;transform:translateX(-50%) translateY(10px);opacity:0;pointer-events:none;font-size:10px;letter-spacing:.26em;text-transform:uppercase;color:rgba(245,242,236,.75);border:1px solid rgba(245,242,236,.3);border-radius:999px;padding:11px 22px;background:rgba(0,0,0,.4);backdrop-filter:blur(10px);-webkit-backdrop-filter:blur(10px);cursor:pointer}
.cine-hint{position:absolute;left:50%;bottom:calc(22px + env(safe-area-inset-bottom));transform:translateX(-50%);z-index:7;font-size:8px;letter-spacing:.32em;text-transform:uppercase;color:rgba(245,242,236,.42);will-change:opacity}
html.cine-off .cine{display:none}
html.cine-off #app{display:block}
html.cine-off .tabbar{display:flex}
html:not(.cine-off) #app,html:not(.cine-off) .tabbar{display:none!important}
body.unpaired .pg,body.unpaired .tabbar{display:none!important}
body.unpaired #pair{display:block!important}
#pair{display:none}

/* ===== app 外壳 ===== */
.appbar{
  position:sticky;top:0;z-index:20;display:flex;align-items:center;gap:9px;
  margin:0 -14px 6px;padding:12px 14px 11px;
  background:rgba(0,0,0,.72);backdrop-filter:blur(16px);-webkit-backdrop-filter:blur(16px);
  border-bottom:1px solid var(--line);
}
.appbar h1{font-size:15px;font-weight:550;display:flex;align-items:center;gap:8px;letter-spacing:.01em}
.appbar .mark{width:28px;height:28px;border-radius:50%;display:grid;place-items:center;font-size:12.5px;font-weight:700;color:#000;background:var(--paper);font-family:var(--serif)}
.badge{padding:3px 10px;border-radius:999px;font-size:10.5px;font-weight:600;margin-left:auto;border:1px solid var(--line);color:var(--sub)}
.badge.b-ok{color:var(--ok);border-color:rgba(99,214,143,.35)}
.badge.b-err{color:var(--err);border-color:rgba(255,106,94,.35)}
.dot{width:8px;height:8px;border-radius:50%;background:rgba(245,242,236,.25);display:inline-block;flex:none;animation:dotP 1.6s infinite}
.dot.on{background:var(--ok);animation:none}

/* 章节头 */
.pg{display:none}
.pg.on{display:block;animation:pgIn .4s cubic-bezier(.2,.7,.2,1) both}
.ch-h{padding:16px 2px 6px;animation:chIn .55s cubic-bezier(.2,.7,.2,1) both}
.ch-eyebrow{display:flex;align-items:baseline;gap:10px;margin-bottom:10px}
.ch-eyebrow b{font-family:var(--serif);font-size:13px;color:var(--acc);letter-spacing:.14em}
.ch-eyebrow span{font-size:9px;letter-spacing:.3em;text-transform:uppercase;color:var(--sub)}
.ch-h h1{font-family:var(--serif);font-weight:400;font-size:clamp(26px,7.6vw,38px);line-height:1.14;letter-spacing:.01em}
.ch-h h1 em{font-style:normal;color:var(--acc)}
.ch-sub{margin-top:7px;font-size:10px;letter-spacing:.18em;text-transform:uppercase;color:var(--sub)}

/* 玻璃卡片 */
.card{
  background:var(--glass);border:1px solid var(--line);border-radius:20px;padding:16px;margin:12px 0;
  backdrop-filter:blur(14px);-webkit-backdrop-filter:blur(14px);
  animation:pgIn .5s cubic-bezier(.2,.7,.2,1) both;animation-delay:calc(var(--i,0)*.05s);
}
.card h2{font-size:9.5px;color:var(--sub);font-weight:700;margin-bottom:10px;letter-spacing:.2em;text-transform:uppercase;display:flex;align-items:center;gap:6px}
.card h2 .hint{text-transform:none;letter-spacing:0;font-weight:400}

/* LED 点阵屏 */
.led{
  display:block;text-align:center;font:700 32px/1.2 ui-monospace,Consolas,'SF Mono',monospace;
  letter-spacing:.05em;color:var(--led-ink);background:#101010;border:1px solid rgba(245,242,236,.1);
  border-radius:16px;padding:15px 16px;margin:2px 0 0;position:relative;overflow:hidden;
  text-shadow:0 0 14px rgba(255,179,64,.45);font-variant-numeric:tabular-nums;user-select:none;
}
.led::after{content:'';position:absolute;inset:0;background:repeating-linear-gradient(0deg,rgba(255,255,255,.05) 0 1px,transparent 1px 3px);pointer-events:none;border-radius:inherit}
.led::before{content:'';position:absolute;inset:0;border-radius:inherit;background:linear-gradient(115deg,transparent 32%,rgba(255,213,150,.14) 48%,rgba(255,228,185,.24) 52%,rgba(255,213,150,.14) 58%,transparent 72%);background-size:260% 100%;animation:sweep 3.8s ease-in-out infinite;pointer-events:none;mix-blend-mode:screen;z-index:1}
.led.live{color:#ff6a45;text-shadow:0 0 18px rgba(255,110,80,.7);animation:ledPulse 1.1s ease-in-out infinite}
.led.live::before{animation-duration:1.2s}
.led.idle{color:#5f5f5b;text-shadow:none}
.led .col{animation:blink 1s step-end infinite}
.hero-card{padding:14px 13px 15px;text-align:center}
.hero-name{font-size:12px;color:var(--sub);margin-top:10px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.hero-chip{display:inline-block;font-size:8.5px;letter-spacing:.18em;text-transform:uppercase;font-weight:700;color:#000;background:var(--paper);padding:4px 12px;border-radius:999px;margin-bottom:10px}

/* 行 / 列表 */
.row{display:flex;justify-content:space-between;gap:10px;padding:6px 0;font-size:13.5px;border-bottom:1px dashed rgba(245,242,236,.12)}
.row:last-child{border-bottom:none}
.row .k{color:var(--sub);flex:none;font-size:12.5px}
.row .v{text-align:right;word-break:break-all;font-weight:550}
.act{padding:11px 0;border-bottom:1px dashed rgba(245,242,236,.12)}
.act:last-child{border-bottom:none}
.act .nm{font-size:13.5px;font-weight:600;line-height:1.45}
.act .meta{font-size:11.5px;color:var(--sub);margin-top:3px;line-height:1.6}
.act .g{font-size:12px;margin-top:5px}
.tag{display:inline-block;padding:2px 10px;border-radius:999px;font-size:10.5px;font-weight:600;background:var(--glass2);color:var(--paper)}
.tag.ok{color:var(--ok);background:rgba(99,214,143,.12)}
.tag.warn{color:var(--warn);background:rgba(255,179,64,.12)}
.tag.err{color:var(--err);background:rgba(255,106,94,.12)}
.grp-h{display:flex;align-items:center;gap:8px;margin:15px 0 6px;font-size:12px}
.grp-h::before{content:'';width:7px;height:7px;background:var(--acc);border-radius:2px;flex:none}
.grp-h b{font-weight:650}
.grp-h .hint{font-size:10.5px;color:var(--sub)}
.cd{color:var(--acc);font-weight:700;font-variant-numeric:tabular-nums}

/* v24.2 活动列表 */
.ls-bar{display:flex;gap:8px;align-items:center}
.ls-bar input{margin-top:0;text-align:left;letter-spacing:.02em;font-size:13.5px;padding:10px 15px;flex:1;min-width:0}
.ls-bar button{width:auto;margin-top:0;padding:10px 15px;flex:none}
.ls-chips{display:flex;flex-wrap:wrap;gap:7px;margin-top:11px}
.ls-chips button{width:auto;margin-top:0;padding:6px 13px;font-size:12px;background:transparent;color:var(--sub);border-color:rgba(245,242,236,.2)}
.ls-chips button.on{background:var(--paper);color:#000;border-color:transparent;font-weight:650}
.ls-card{border:1px solid rgba(245,242,236,.13);border-radius:16px;padding:13px 15px;margin-top:10px;background:rgba(245,242,236,.045);animation:chIn .5s cubic-bezier(.2,.7,.2,1) both}
.ls-card .nm{font-size:14.5px;font-weight:600;line-height:1.45}
.ls-card .meta{font-size:11.5px;color:var(--sub);margin-top:5px;line-height:1.7}
.ls-card .g{font-size:12px;margin-top:5px}
.ls-card .rowbtn{display:flex;gap:8px;margin-top:9px}
.ls-card .rowbtn button{width:auto;flex:1;margin-top:0;padding:9px 12px;font-size:12.5px}
.ls-badge{float:right;font-size:10.5px;font-weight:650;letter-spacing:.06em;color:var(--acc);margin-left:8px}
.ls-badge.ok{color:var(--ok)}
.ls-badge.err{color:var(--err)}
.ls-badge.dim{color:var(--sub)}

/* 按钮 */
button{
  appearance:none;border:1px solid rgba(245,242,236,.4);border-radius:999px;padding:10px 16px;font:inherit;font-size:13.5px;font-weight:550;
  background:var(--paper);color:#000;width:100%;margin-top:9px;cursor:pointer;
  transition:transform .15s cubic-bezier(.4,0,1,1),background-color .15s ease-out,opacity .2s;
}
button:active{transform:scale(.97)}
button.ghost{background:transparent;color:var(--paper);border-color:rgba(245,242,236,.3)}
button.gray{background:var(--glass2);color:var(--paper);border-color:transparent}
button.danger{background:transparent;color:var(--err);border-color:rgba(255,106,94,.4)}
button:disabled{opacity:.4}
input{
  width:100%;background:var(--glass2);border:1px solid rgba(245,242,236,.2);border-radius:999px;color:var(--paper);
  padding:11px 16px;font:inherit;font-size:15px;margin-top:9px;letter-spacing:.14em;text-align:center;outline:none;
  transition:border-color .15s ease-out;
}
input:focus{border-color:var(--paper)}
input::placeholder{color:rgba(245,242,236,.3);letter-spacing:.06em}
#pair input{font-size:22px;letter-spacing:.3em}
.hint{font-size:12px;color:var(--sub);line-height:1.7}
.log{background:#0c0c0c;border:1px solid var(--line);color:#cfe0c2;font:10.5px/1.75 ui-monospace,Consolas,monospace;word-break:break-all;max-height:300px;overflow:auto;border-radius:14px;padding:10px 12px}

/* 成绩单大数字 */
.stat3{display:grid;grid-template-columns:repeat(3,1fr);gap:10px;margin:12px 0}
.stat3 div{background:var(--glass);border:1px solid var(--line);border-radius:18px;padding:14px 6px;text-align:center;backdrop-filter:blur(14px);-webkit-backdrop-filter:blur(14px)}
.stat3 b{display:block;font-family:var(--serif);font-weight:400;font-size:26px;color:var(--paper);font-variant-numeric:tabular-nums}
.stat3 span{display:block;margin-top:4px;font-size:8.5px;letter-spacing:.22em;text-transform:uppercase;color:var(--sub)}
.rp-bar{margin-bottom:10px}
.rp-bar .k{display:flex;justify-content:space-between;font-size:12.5px;color:var(--paper)}
.rp-bar .k i{font-style:normal;color:var(--sub)}
.rp-bar .track{background:rgba(245,242,236,.1);border-radius:99px;height:6px;margin-top:4px;overflow:hidden}
.rp-bar .track div{height:6px;border-radius:99px;background:var(--acc)}
.rp-total{text-align:center;padding:6px 0 14px}
.rp-total b{font-family:var(--serif);font-weight:400;font-size:44px;color:var(--paper)}
.rp-total span{display:block;font-size:9px;letter-spacing:.3em;text-transform:uppercase;color:var(--sub)}

/* 底部标签栏 */
.tabbar{
  position:fixed;left:0;right:0;bottom:0;z-index:30;display:none;align-items:stretch;gap:2px;
  padding:8px 10px calc(8px + env(safe-area-inset-bottom));
  background:rgba(0,0,0,.78);backdrop-filter:blur(18px);-webkit-backdrop-filter:blur(18px);
  border-top:1px solid var(--line);
}
.tabbar button{width:auto;flex:1;margin:0;padding:7px 2px 5px;background:transparent;border:none;color:var(--sub);font-size:10px;letter-spacing:.08em;border-radius:14px;display:flex;flex-direction:column;align-items:center;gap:2px}
.tabbar button i{font-style:normal;font-family:var(--serif);font-size:13px;color:inherit}
.tabbar button.on{color:var(--paper);background:var(--glass2)}
.tabbar button.on i{color:var(--acc)}

/* 短信验证码浮层 */
.sms-float{
  position:fixed;left:12px;right:12px;top:calc(8px + env(safe-area-inset-top));z-index:70;
  background:#141414;border:1px solid rgba(255,179,64,.4);border-radius:18px;padding:14px 16px;
  box-shadow:0 18px 50px -18px rgba(0,0,0,.9);animation:pgIn .4s cubic-bezier(.2,.8,.2,1) both;
}
.sms-float h3{font-size:12px;color:var(--warn);letter-spacing:.06em;margin-bottom:4px}
.sms-float .hint{font-size:11px}
.sms-float input{text-align:left;margin-top:8px}
.sms-float button{width:auto;display:inline-block;padding:8px 18px;font-size:12.5px}

/* 页面切换黑场 */
.wipe{position:fixed;inset:0;z-index:90;background:#000;opacity:0;pointer-events:none;transition:opacity .18s ease}
.wipe.show{opacity:1}

.toast{
  position:fixed;left:50%;bottom:calc(84px + env(safe-area-inset-bottom));transform:translate(-50%,14px) scale(.96);
  background:var(--paper);color:#000;padding:10px 20px;border-radius:999px;font-size:13px;font-weight:550;
  opacity:0;transition:.25s cubic-bezier(.2,.8,.2,1);pointer-events:none;max-width:88%;z-index:95;text-align:center;
}
.toast.show{opacity:1;transform:translate(-50%,0) scale(1)}
@media(prefers-reduced-motion:reduce){*{animation-duration:.01ms!important;transition-duration:.01ms!important}}
</style>
</head>
<body>

<div class="stage-bg" id="stage-bg" aria-hidden="true">
  <img src="/cine/rose-canopy.webp" alt="" style="--x:6%;--y:-6%;--w:72%;--r:-12deg;--b:.5" data-d="1.1">
  <img src="/cine/iris-canopy.webp" alt="" style="--x:96%;--y:-8%;--w:76%;--r:10deg;--b:.5" data-d="1">
  <img src="/cine/garden-left.webp" alt="" style="--x:-6%;--y:86%;--w:62%;--r:-8deg;--b:.45" data-d=".8">
  <img src="/cine/garden-right.webp" alt="" style="--x:106%;--y:90%;--w:60%;--r:8deg;--b:.45" data-d=".9">
  <img src="/cine/bottom.webp" alt="" style="--x:50%;--y:112%;--w:88%;--r:-3deg;--b:.5" data-d=".6">
</div>
<div class="gflies" id="gflies" aria-hidden="true"></div>

<!-- ===== 开场滚动电影 ===== -->
<section class="cine" id="cine" aria-label="开场">
  <div class="cine-stick">
    <div class="cine-garden" aria-hidden="true">
      <img src="/cine/garden-left.webp" alt="" style="--x:-8%;--y:76%;--w:48%;--r:-6deg;--b:0.86" data-d="0.9">
      <img src="/cine/garden-right.webp" alt="" style="--x:106%;--y:80%;--w:44%;--r:6deg;--b:0.8" data-d="0.8">
      <img src="/cine/rose-canopy.webp" alt="" style="--x:14%;--y:-8%;--w:50%;--r:-12deg;--b:0.92" data-d="1.1">
      <img src="/cine/iris-canopy.webp" alt="" style="--x:88%;--y:-12%;--w:52%;--r:12deg;--b:0.92" data-d="1.1">
      <img src="/cine/garland.webp" alt="" style="--x:50%;--y:114%;--w:76%;--r:-3deg;--b:0.9" data-d="0.7">
      <img src="/cine/left-centr.webp" alt="" style="--x:5%;--y:50%;--w:28%;--r:-3deg;--b:0.8" data-d="0.82">
      <img src="/cine/3left-top.webp" alt="" style="--x:-3%;--y:16%;--w:24%;--r:-6deg;--b:0.86" data-d="1.28">
      <img src="/cine/3left-bot.webp" alt="" style="--x:3%;--y:92%;--w:30%;--r:3deg;--b:0.84" data-d="0.96">
      <img src="/cine/3right.webp" alt="" style="--x:97%;--y:38%;--w:29%;--r:4deg;--b:0.86" data-d="1.22">
      <img src="/cine/left-top.webp" alt="" style="--x:4%;--y:27%;--w:26%;--r:-5deg;--b:0.9" data-d="1.34">
      <img src="/cine/right-top.webp" alt="" style="--x:97%;--y:23%;--w:28%;--r:5deg;--b:0.9" data-d="1.34">
      <img src="/cine/bottom.webp" alt="" style="--x:52%;--y:112%;--w:56%;--r:-4deg;--b:0.86" data-d="1">
      <img src="/cine/poppy.webp" alt="" style="--x:11%;--y:57%;--w:13%;--r:-12deg;--b:0.86" data-d="1.16">
      <img src="/cine/vine.webp" alt="" style="--x:87%;--y:64%;--w:14%;--r:6deg;--b:0.84" data-d="1.05">
      <img src="/cine/hand.webp" alt="" style="--x:13%;--y:80%;--w:26%;--r:-8deg;--b:0.84" data-d="1.46">
      <img src="/cine/left-bot.webp" alt="" style="--x:6%;--y:96%;--w:25%;--r:-5deg;--b:0.8" data-d="1.12">
      <img src="/cine/right-bot.webp" alt="" style="--x:98%;--y:92%;--w:23%;--r:7deg;--b:0.8" data-d="1.06">
      <img class="cfly" src="/cine/butterfly.webp" alt="" style="--x:76%;--y:24%;--w:16%;--r:16deg;--b:.92" data-d="1.6" data-flight="1" data-phase=".2">
      <img class="cfly" src="/cine/butterfly.webp" alt="" style="--x:21%;--y:72%;--w:12%;--r:-18deg;--b:.88" data-d="1.9" data-flight="-1.15" data-phase="4.1">
      <img class="cfly" src="/cine/butterfly.webp" alt="" style="--x:89%;--y:64%;--w:10%;--r:14deg;--b:.84" data-d="1.72" data-flight=".8" data-phase="2.3">
    </div>
    <div class="cine-eye" aria-hidden="true">
      <img src="/cine/eye.webp" alt="">
      <span class="shade"></span>
    </div>
    <div class="cine-veil" aria-hidden="true"></div>
    <div class="cine-black" aria-hidden="true"></div>
    <div class="cine-copy">
      <span class="cine-brand">YUAN ACTIVE</span>
      <h1 class="cine-h1">抢下每一个<br>想去的活动</h1>
      <p class="cine-p">实时监控 · 时钟校准 · 多账号并发 · 一环不漏</p>
      <div class="cine-stats">
        <div><i>下一场开报</i><b id="cineCd">--:--</b></div>
        <div><i>已预约自动抢</i><b id="cineSch">0</b></div>
        <div><i>已报名</i><b id="cineEnr">-</b></div>
        <div><i>实践学分</i><b id="cineXf">-</b></div>
      </div>
    </div>
    <div class="cine-hint">Scroll · 向下滑动</div>
    <button class="cine-enter" id="cineEnter" type="button">进入控制台 ↓</button>
    <button class="cine-skip" id="cineSkip" type="button">跳过开场 ↓</button>
  </div>
</section>

<!-- ===== 主应用 ===== -->
<div id="app">
  <div class="appbar"><h1><span class="mark">元</span>元小元 · 遥控<span class="dot" id="dot"></span></h1><span class="badge b-err" id="pairBadge">未配对</span></div>

  <!-- 配对 -->
  <div id="pair">
    <div class="card">
      <h2>首次使用 · 输入配对码</h2>
      <p class="hint">在电脑控制台「设置 → 📱 手机访问」查看 6 位配对码（5 分钟内有效）。配对成功后本浏览器会记住会话 8 小时。</p>
      <input id="code" inputmode="numeric" maxlength="6" placeholder="••••••">
      <button data-act="pair">配对</button>
      <button class="gray" data-act="refreshpair">重新检测</button>
      <p class="hint" id="pairLock" style="margin-top:9px;display:none;color:var(--warn)"></p>
    </div>
  </div>

  <!-- 01 报时台 -->
  <div class="pg on" id="pg-wb">
    <div class="ch-h">
      <div class="ch-eyebrow"><b>01</b><span>报时台 · LIVE</span></div>
      <h1>把想报的<em>活动</em><br>排进时刻表</h1>
      <p class="ch-sub">到点自动提交 · 每场单独出结果</p>
    </div>
    <div class="card hero-card" style="--i:1">
      <span class="hero-chip">Next Grab</span>
      <div class="led idle" id="heroCd">--:--:--</div>
      <div class="hero-name" id="heroName">点阵屏待机</div>
    </div>
    <div class="card" style="--i:2">
      <h2>监控</h2>
      <div class="row"><span class="k">登录</span><span class="v" id="stUser">-</span></div>
      <div class="row"><span class="k">监控</span><span class="v" id="stMon">-</span></div>
      <div class="row"><span class="k">已预约</span><span class="v" id="stSch">0</span></div>
      <button id="monBtn" data-act="mon">▶ 启动监控</button>
    </div>
    <div class="card" style="--i:3">
      <h2>挂机状态 <span class="hint">电脑端运行概览</span></h2>
      <div class="row"><span class="k">回流补抢</span><span class="v" id="hsBf">-</span></div>
      <div class="row"><span class="k">抢报间隔</span><span class="v" id="hsIv">-</span></div>
      <div class="row"><span class="k">进程</span><span class="v" id="hsProc">-</span></div>
      <div class="row"><span class="k">Node · 隧道</span><span class="v" id="hsNode">-</span></div>
    </div>
    <div class="card" id="runCard" style="--i:3;display:none">
      <h2>抢报进行中</h2>
      <div id="running">无</div>
    </div>
    <div class="card" style="--i:4">
      <h2>已预约 · 自动抢 <span class="hint">到点自动提交</span></h2>
      <div id="schList"></div>
    </div>
    <div class="card" style="--i:5">
      <h2>活动时刻表 <span class="hint">按开报时间分组 · 最新 30 场</span></h2>
      <div id="acts"></div>
    </div>
  </div>

  <!-- 02 活动列表 -->
  <div class="pg" id="pg-lists">
    <div class="ch-h">
      <div class="ch-eyebrow"><b>02</b><span>活动列表 · Catalog</span></div>
      <h1>全部活动<em>随心挑</em></h1>
      <p class="ch-sub">搜索 · 筛选 · 一键抢 / 预约</p>
    </div>
    <div class="card" style="--i:1">
      <div class="ls-bar">
        <input id="lsQ" placeholder="搜索活动名称…">
        <button class="gray" data-act="lsrefresh">⟳ 刷新</button>
      </div>
      <div class="ls-chips" id="lsChips"></div>
      <div class="ls-chips" id="lsTypes"></div>
    </div>
    <div id="lsBody"></div>
  </div>

  <!-- 03 成绩单 -->
  <div class="pg" id="pg-report">
    <div class="ch-h">
      <div class="ch-eyebrow"><b>03</b><span>成绩单 · Transcript</span></div>
      <h1>每一分都<em>落袋</em></h1>
      <p class="ch-sub">已报名 · 学分 · 报名结果</p>
    </div>
    <div class="stat3" style="--i:1">
      <div><b id="enrN">-</b><span>已报名</span></div>
      <div><b id="xfN">-</b><span>实践学分</span></div>
      <div><b id="cycN">-</b><span>创新创业</span></div>
    </div>
    <div class="card" style="--i:2">
      <h2>已报名活动 <span class="hint">本学期</span></h2>
      <div id="enrList"></div>
    </div>
    <div class="card" style="--i:3">
      <h2>详细成绩单 <span class="hint">从学校拉取, 约 2-4 秒</span></h2>
      <button class="ghost" id="rpBtn" data-act="rp">拉取详细成绩单</button>
      <div id="rpBody"></div>
    </div>
  </div>

  <!-- 03 日志 -->
  <div class="pg" id="pg-logs">
    <div class="ch-h">
      <div class="ch-eyebrow"><b>04</b><span>日志 · Runtime</span></div>
      <h1>全程<em>留痕</em></h1>
      <p class="ch-sub">每一步都有记录 · 出结果即可回看</p>
    </div>
    <div class="card" style="--i:1">
      <h2>系统状态</h2>
      <div class="row"><span class="k">OCR 常驻</span><span class="v" id="stOcr">-</span></div>
      <div class="row"><span class="k">时钟偏差</span><span class="v" id="stClock">-</span></div>
    </div>
    <div class="card" style="--i:2">
      <h2>运行日志 <span class="hint">近 80 条</span></h2>
      <div class="log" id="logs"></div>
    </div>
  </div>

  <!-- 04 设置 -->
  <div class="pg" id="pg-set">
    <div class="ch-h">
      <div class="ch-eyebrow"><b>05</b><span>设置 · Settings</span></div>
      <h1>会话与<em>账号</em></h1>
      <p class="ch-sub">登录 · 配对 · 通道</p>
    </div>
    <div class="card" style="--i:1">
      <h2>手机访问</h2>
      <div class="row"><span class="k">通道</span><span class="v" id="tunnelState">-</span></div>
      <div class="row"><span class="k">本页地址</span><span class="v" id="tunnelUrl" style="font-size:11px">-</span></div>
      <p class="hint" style="margin-top:8px">电脑端「设置 → 📱 手机访问」可开启/关闭通道、换配对码。远程会话只能操作白名单内的受限功能, 高危接口全部不可达。</p>
    </div>
    <div class="card" style="--i:2">
      <h2>账号</h2>
      <button class="ghost" data-act="relogin">🔑 重新登录主账号</button>
      <button class="danger" data-act="unpair">撤销本设备会话</button>
    </div>
  </div>
</div>

<!-- 底部标签栏 -->
<nav class="tabbar" id="tabbar">
  <button data-act="tab" data-pg="wb" class="on"><i>01</i><span>报时台</span></button>
  <button data-act="tab" data-pg="lists"><i>02</i><span>活动</span></button>
  <button data-act="tab" data-pg="report"><i>03</i><span>成绩单</span></button>
  <button data-act="tab" data-pg="logs"><i>04</i><span>日志</span></button>
  <button data-act="tab" data-pg="set"><i>05</i><span>设置</span></button>
</nav>

<!-- 短信验证码浮层 -->
<div class="sms-float" id="smsFloat" style="display:none">
  <h3>🔐 短信验证码</h3>
  <p class="hint">统一认证触发了短信二次认证, 电脑端正在等待。把手机收到的验证码填进来:</p>
  <input id="smsCode" inputmode="numeric" maxlength="8" placeholder="4-8 位">
  <button data-act="sms">提交验证码</button>
</div>

<div class="toast" id="toast"></div>
<div class="wipe" id="wipe"></div>

<script>
const $=id=>document.getElementById(id);
const esc=s=>String(s??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
let paired=false, timer=null, lastPg='wb';
function toast(m){const t=$('toast');t.textContent=m;t.classList.add('show');setTimeout(()=>t.classList.remove('show'),2600)}
async function api(path,body){
  const r=await fetch(path,{method:body?'POST':'GET',headers:{'content-type':'application/json'},body:body?JSON.stringify(body):undefined});
  if(r.status===401){showPair(true);throw new Error('未配对')}
  if(r.status===403){throw new Error('无权限')}
  return r.json();
}
function showPair(force){
  document.body.classList.toggle('unpaired',!!force);
  $('pairBadge').textContent=force?'未配对':'已配对';
  $('pairBadge').className='badge '+(force?'b-err':'b-ok');
  if(force){paired=false;if(timer){clearInterval(timer);timer=null}}
}
let lockTimer=null;
function showLock(msg){
  const el=$('pairLock');
  const m=String(msg||'').match(/锁定\\s*(\\d+)\\s*秒/);
  if(!m){el.style.display='none';if(lockTimer){clearInterval(lockTimer);lockTimer=null}return}
  let left=+m[1];el.style.display='block';
  const tick=()=>{if(left<=0){el.style.display='none';if(lockTimer){clearInterval(lockTimer);lockTimer=null}return}el.textContent='🔒 配对码连错过多, 已临时锁定 — 还剩 '+left+' 秒后可重试';left--};
  tick();if(lockTimer)clearInterval(lockTimer);lockTimer=setInterval(tick,1000);
}
async function refreshPair(){
  try{
    const r=await api('/api/phone/pair-state');
    if(r.on&&r.url){ if(!paired){showPair(true); toast('隧道在线, 请输入配对码')} else {showPair(false); poll(true)} }
    else toast('手机访问未开启(请在电脑端开启)');
  }catch(e){toast('无法连接隧道: '+e.message)}
}
async function pair(){
  const code=$('code').value.trim();
  if(!/^[0-9]{6}$/.test(code))return toast('请输入 6 位数字配对码');
  try{
    const r=await api('/api/phone/pair',{code});
    if(r.ok){paired=true;showPair(false);$('pairLock').style.display='none';toast('✅ 配对成功');poll(true)}
    else{toast(r.error||'配对失败');showLock(r.error)}
  }catch(e){toast(e.message)}
}
async function unpair(){try{await api('/api/phone/unpair',{})}catch(e){}paired=false;showPair(true)}
async function relogin(){if(!confirm('确认现在重新登录主账号?'))return;try{const r=await api('/api/phone/relogin',{});toast(r.ok?r.msg:r.error)}catch(e){toast(e.message)}}
async function submitSms(){const c=$('smsCode').value.trim();if(!c)return;try{const r=await api('/api/phone/sms',{code:c});toast(r.ok?r.msg:r.error);if(r.ok)$('smsCode').value=''}catch(e){toast(e.message)}}
async function grab(id,nm){if(!confirm('开始抢「'+nm+'」?'))return;try{const r=await api('/api/phone/grab',{id});toast(r.ok?r.msg:r.error);poll(true)}catch(e){toast(e.message)}}
async function stopGrab(id){if(!confirm('停止该活动的抢报?'))return;try{const r=await api('/api/phone/stop',{id});toast(r.ok?r.msg:r.error);poll(true)}catch(e){toast(e.message)}}
async function cancelSch(id){if(!confirm('取消该活动的预约?'))return;try{const r=await api('/api/phone/cancel',{id});toast(r.ok?'已取消预约':(r.error||'操作失败'));poll(true);if(lastPg==='lists')loadActs()}catch(e){toast(e.message)}}
async function schedule(id,nm){if(!confirm('预约「'+nm+'」到点自动抢?'))return;try{const r=await api('/api/phone/schedule',{id});toast(r.ok?r.msg:(r.error||'预约失败'));if(r.ok){loadActs();poll(true)}}catch(e){toast(e.message)}}
/* ===== v24.2 活动列表 ===== */
let actsCache=[],actsTypes=[],lsFilter='open',lsType='',lsLoading=false;
async function loadActs(force){
  if(lsLoading)return;lsLoading=true;
  const body=$('lsBody');
  if(force||!actsCache.length)body.innerHTML='<div class="hint" style="padding:8px 2px">⏳ 正在从学校拉取全部活动…</div>';
  try{
    const r=await api('/api/phone/acts'+(force?'?refresh=1':''));
    if(!r.ok){body.innerHTML='<div class="hint">❌ '+esc(r.error||'拉取失败')+'</div>';lsLoading=false;return}
    actsCache=r.acts||[];actsTypes=r.types||[];
    renderActs();poll(true);
  }catch(e){body.innerHTML='<div class="hint">❌ '+esc(e.message)+'</div>'}
  lsLoading=false;
}
function renderActs(){
  const now=Date.now(),q=($('lsQ').value||'').trim().toLowerCase();
  const T=s=>new Date(String(s).replace(' ','T')).getTime();
  const live=a=>a.bmzt!==1&&!a.full&&T(a.bmkssj)<=now&&T(a.bmjssj)>now;
  const upcoming=a=>a.bmzt!==1&&!a.full&&T(a.bmkssj)>now;
  const ended=a=>a.bmzt!==1&&(a.full||T(a.bmjssj)<=now);
  const FILTERS=[['open','能报的',a=>live(a)||upcoming(a)],['live','报名中',live],['up','未开始',upcoming],['ok','已报名',a=>a.bmzt===1],['sch','已预约',a=>a.scheduled],['end','已结束',ended],['all','全部',()=>true]];
  const counts={};FILTERS.forEach(f=>counts[f[0]]=actsCache.filter(a=>lsType?(f[2](a)&&a.hdlx===lsType):f[2](a)).length);
  $('lsChips').innerHTML=FILTERS.map(f=>'<button data-act="lschip" data-f="'+f[0]+'" class="'+(lsFilter===f[0]?'on':'')+'">'+f[1]+' '+counts[f[0]]+'</button>').join('');
  $('lsTypes').innerHTML='<button data-act="lschip" data-f="'+lsFilter+'" data-t="" class="'+(lsType===''?'on':'')+'">全部类型</button>'+actsTypes.map(t=>'<button data-act="lschip" data-f="'+lsFilter+'" data-t="'+esc(t)+'" class="'+(lsType===t?'on':'')+'">'+esc(t)+'</button>').join('');
  const fdef=FILTERS.find(f=>f[0]===lsFilter)||FILTERS[6];
  let items=actsCache.filter(a=>(lsType?a.hdlx===lsType:true)&&fdef[2](a));
  if(q)items=items.filter(a=>a.hdmc.toLowerCase().indexOf(q)>=0);
  items.sort((a,b)=>T(a.bmkssj)-T(b.bmkssj));
  const dstr=d=>d.getFullYear()+'-'+String(d.getMonth()+1).padStart(2,'0')+'-'+String(d.getDate()).padStart(2,'0');
  const today=dstr(new Date()),tmr=dstr(new Date(Date.now()+86400000));
  const grpOf=a=>{
    if(live(a))return '正在开放 · 现在就能抢';
    if(upcoming(a))return a.scheduled?'已预约 · 到点自动抢':(dstr(new Date(T(a.bmkssj)))===today?'今天开报':(dstr(new Date(T(a.bmkssj)))===tmr?'明天开报':'此后开报'));
    if(a.bmzt===1)return '已报名 · 等你参加';
    return '已结束 / 已满';
  };
  const ORDER=['正在开放 · 现在就能抢','今天开报','明天开报','此后开报','已预约 · 到点自动抢','已报名 · 等你参加','已结束 / 已满'];
  const groups={};ORDER.forEach(n=>groups[n]=[]);items.forEach(a=>{groups[grpOf(a)]&&groups[grpOf(a)].push(a)});
  let html='';
  ORDER.forEach(gn=>{
    const its=groups[gn];if(!its.length)return;
    html+='<div class="grp-h"><b>'+gn+'</b><span class="hint">'+its.length+' 场</span></div>';
    html+=its.map(a=>{
      const g=a.grab&&['running','scheduled'].indexOf(a.grab.state)<0?'<div class="g"><span class="tag '+(a.grab.state==='success'?'ok':(a.grab.state==='cancelled'?'':'err'))+'">'+esc(a.grab.msg||a.grab.state)+'</span></div>':'';
      let badge='',btns='';
      if(a.grab&&a.grab.state==='running'){badge='<span class="ls-badge">抢报中</span>';btns='<button class="gray" data-act="stop" data-id="'+esc(a.id)+'">⏹ 停止</button>';}
      else if(a.bmzt===1){badge='<span class="ls-badge ok">已报名</span>';}
      else if(a.full){badge='<span class="ls-badge dim">已满</span>';}
      else if(live(a)){badge='<span class="ls-badge">报名进行中</span>';btns='<button data-act="grab" data-id="'+esc(a.id)+'" data-nm="'+esc(a.hdmc)+'">⚡ 立即抢</button>';}
      else if(upcoming(a)){btns=a.scheduled?'<button class="gray" data-act="cancel" data-id="'+esc(a.id)+'">取消预约</button>':'<button data-act="sched" data-id="'+esc(a.id)+'" data-nm="'+esc(a.hdmc)+'">⏱ 预约到点抢</button>';}
      else if(ended(a)){badge='<span class="ls-badge dim">已结束</span>';}
      return '<div class="ls-card">'+badge+'<div class="nm">'+esc(a.hdmc)+'</div>'
        +'<div class="meta">'+esc(a.hdlx||'')+(a.xf!=null?' · '+a.xf+' 学分':'')+(a.cap!=null?' · 上限 '+a.cap:'')+(a.hddd?' · '+esc(a.hddd):'')
        +'<br>活动 '+esc((a.hdkssj||a.bmkssj||'').slice(5,16))+' · 报名 '+esc((a.bmkssj||'').slice(5,16))+' 截止 '+esc((a.bmjssj||'').slice(11,16))+'</div>'
        +(a.scheduled&&T(a.bmkssj)>now?'<div class="cd" style="margin-top:5px">⏱ '+fmtLeft(a.bmkssj)+'</div>':'')+g
        +(btns?'<div class="rowbtn">'+btns+'</div>':'')+'</div>';
    }).join('');
  });
  $('lsBody').innerHTML=html||'<div class="hint" style="padding:8px 2px">没有符合条件的活动</div>';
}
async function toggleMon(){
  const j=window._state||{};
  const to=j.monitor&&j.monitor.running?'stop':'start';
  if(to==='stop'&&!confirm('确认停止监控? 已预约任务仍会按计划执行'))return;
  try{const r=await api('/api/phone/monitor',{action:to});toast(r.ok?(to==='start'?'▶ 监控已启动':'⏹ 监控已停止'):(r.error||'操作失败'));poll(true)}catch(e){toast(e.message)}
}
async function loadReportDetail(){
  const b=$('rpBody');
  $('rpBtn').disabled=true;
  b.innerHTML='<div class="hint" style="margin-top:10px">⏳ 正在从学校拉取成绩单(约 2-4 秒)...</div>';
  try{
    const r=await api('/api/phone/report');
    if(!r.ok){b.innerHTML='<div class="hint">❌ '+esc(r.error||'拉取失败')+'</div>';return}
    const max=Math.max.apply(null,(r.modules||[]).map(m=>m.val).concat([1]));
    let html='<div class="rp-total"><b>'+(r.total!=null?r.total:'-')+'</b><span>总分</span></div>';
    html+=(r.modules||[]).map(m=>{
      const w=Math.round(m.val/max*100);
      return '<div class="rp-bar"><div class="k"><span>'+esc(m.name)+'</span><i>'+m.val+' 分 · '+esc(m.grade)+'</i></div><div class="track"><div style="width:'+w+'%"></div></div></div>';
    }).join('');
    b.innerHTML=html;
  }catch(e){b.innerHTML='<div class="hint">❌ '+esc(e.message)+'</div>'}
  $('rpBtn').disabled=false;
}
/* ===== 标签页切换 (黑场过渡) ===== */
function go(pg){
  if(pg===lastPg)return;
  lastPg=pg;
  const w=$('wipe');w.classList.add('show');
  setTimeout(function(){
    const ps=document.querySelectorAll('.pg');
    for(let i=0;i<ps.length;i++)ps[i].classList.remove('on');
    const el=$('pg-'+pg);if(el)el.classList.add('on');
    const bs=document.querySelectorAll('.tabbar button');
    for(let i=0;i<bs.length;i++)bs[i].classList.toggle('on',bs[i].getAttribute('data-pg')===pg);
    window.scrollTo(0,0);
    if(pg==='lists'&&!actsCache.length)loadActs();
    setTimeout(function(){w.classList.remove('show')},80);
  },190);
}
/* ===== 事件委托 ===== */
document.addEventListener('click',function(ev){
  const el=ev.target.closest('[data-act]');
  if(!el)return;
  const act=el.getAttribute('data-act'), id=el.getAttribute('data-id')||'', nm=(el.getAttribute('data-nm')||'').replace(/&#39;/g,'');
  if(act==='tab')go(el.getAttribute('data-pg'));
  else if(act==='pair')pair();
  else if(act==='refreshpair')refreshPair();
  else if(act==='sms')submitSms();
  else if(act==='mon')toggleMon();
  else if(act==='relogin')relogin();
  else if(act==='unpair')unpair();
  else if(act==='rp')loadReportDetail();
  else if(act==='grab')grab(id,nm);
  else if(act==='stop')stopGrab(id);
  else if(act==='cancel')cancelSch(id);
  else if(act==='sched')schedule(id,nm);
  else if(act==='lsrefresh')loadActs(true);
  else if(act==='lschip'){const t=el.getAttribute('data-t');if(t!==null){lsType=t;}else{lsFilter=el.getAttribute('data-f')||lsFilter;lsType='';}renderActs();}
});
$('lsQ').addEventListener('input',function(){if(actsCache.length)renderActs()});
/* ===== 点阵屏 + 开场数据同步 ===== */
function fmtLeft(s){const t=new Date(String(s).replace(' ','T'))-Date.now();if(t<0)return '已开始';const d=Math.floor(t/1000);const h=Math.floor(d/3600),m=Math.floor(d%3600/60),sec=d%60;return h>0?h+'时'+m+'分':(m>0?m+'分'+sec+'秒':sec+'秒')}
function tickHero(j){
  const cd=$('heroCd');
  const tasks=(j.sch||[]).slice().sort((a,b)=>new Date(a.bmkssj.replace(' ','T'))-new Date(b.bmkssj.replace(' ','T')));
  const ng=tasks[0]||null;
  window._nextGrab=ng;
  let cdText='--:--:--', cdCls='led idle', nm='点阵屏待机 — 无预约任务', cineText='--:--', cineLive=false;
  if(ng){
    const d=new Date(ng.bmkssj.replace(' ','T'))-Date.now();
    if(d<=0){cdText='GO GO GO';cdCls='led live';nm='开抢中 · '+ng.hdmc;cineText='GO';cineLive=true}
    else{
      cdCls='led';
      const s=Math.floor(d/1000),h=Math.floor(s/3600),m=Math.floor(s%3600/60),x=s%60;
      cdText=(h>0?h+':':'')+String(m).padStart(2,'0')+':'+String(x).padStart(2,'0');
      cineText=cdText;cineLive=true;
      nm='▶ '+ng.hdmc;
    }
  }
  cd.textContent=cdText;cd.className=cdCls;$('heroName').textContent=nm;
  cd.innerHTML=cd.textContent.split('').map(c=>c===':'?'<span class="col">:</span>':c).join('');
  const ccd=$('cineCd');
  if(ccd){ccd.textContent=cineText;ccd.className=cineLive?'live':''}
}
setInterval(()=>{const ng=window._nextGrab;if(ng&&!document.body.classList.contains('unpaired'))tickHero({sch:[ng]})},1000);
/* ===== 渲染 ===== */
function render(j){
  window._state=j;
  $('dot').className='dot'+(j.user?' on':'');
  $('stUser').textContent=j.user?(j.user.xm+' ('+j.user.xh+')'):'❌ 未登录';
  $('stMon').textContent=j.monitor.running?('🟢 运行中 · 预约 '+j.monitor.scheduled):'⛔ 已停止';
  $('stSch').textContent=j.monitor.scheduled;
  const mb=$('monBtn');
  mb.textContent=j.monitor.running?'⏹ 停止监控':'▶ 启动监控';
  mb.className=j.monitor.running?'danger':'';
  $('stOcr').textContent=j.ocrReady?'🟢 就绪':'⛔ 未就绪';
  const off=j.clockOff||0;
  $('stClock').textContent=(off>=0?'+':'')+(off/1000).toFixed(1)+' 秒 (以服务器为准)';
  /* v33.1: 挂机状态卡 */
  const sy=j.sys||{};
  $('hsBf').textContent=sy.backflow?('🟢 盯 '+sy.backflow+' 场 · '+sy.backflowSec+'s/次'):'空闲';
  $('hsIv').textContent=sy.intervalMs+'ms'+(sy.autoTune?' · 自适应':' · 手动');
  $('hsProc').textContent=sy.memMb+'MB · 运行 '+sy.uptimeMin+'min';
  $('hsNode').textContent=sy.node+(j.phoneOn?' · 隧道开':' · 隧道关');
  $('smsFloat').style.display=j.smsPending?'block':'none';
  /* 抢报进行中 */
  const run=j.running||[];
  $('runCard').style.display=run.length?'block':'none';
  $('running').innerHTML=run.map(r=>'<div class="act"><div class="nm">'+esc(r.msg)+'</div><div class="g">'+(r.accts||[]).map(a=>'<div>'+esc(a.label)+': '+esc(a.msg)+'</div>').join('')+'</div><button class="gray" data-act="stop" data-id="'+esc(r.id)+'">⏹ 停止</button></div>').join('')||'无';
  /* 已预约列表 */
  const T=s=>new Date(String(s).replace(' ','T')).getTime();
  const sch=(j.sch||[]).slice().sort((a,b)=>T(a.bmkssj)-T(b.bmkssj));
  $('schList').innerHTML=sch.length?sch.map(a=>'<div class="act"><div class="nm">'+esc(a.hdmc)+'</div><div class="meta">开报 '+esc((a.bmkssj||'').slice(5,16))+' · ⏱ '+fmtLeft(a.bmkssj)+'</div><button class="gray" data-act="cancel" data-id="'+esc(a.id)+'">取消预约</button></div>').join(''):'<span class="hint">暂无预约 — 在时刻表里点「现在抢」即可让监控自动接手</span>';
  /* 分组时刻表 */
  const dstr=d=>d.getFullYear()+'-'+String(d.getMonth()+1).padStart(2,'0')+'-'+String(d.getDate()).padStart(2,'0');
  const today=dstr(new Date()),tmr=dstr(new Date(Date.now()+86400000));
  function grpOf(a){
    if(a.bmzt===1)return '已报名 · 等你参加';
    if(a.grab&&a.grab.state==='timeout')return '结束与错过';
    const now=Date.now();
    const bmEnd=T(a.bmjssj);
    if(bmEnd&&now>bmEnd)return '结束与错过';
    const ds=dstr(new Date(T(a.bmkssj)));
    if(now>=T(a.bmkssj))return '正在开放';
    if(ds===today)return '今天开报';
    if(ds===tmr)return '明天开报';
    return '此后开报';
  }
  const ORDER=['正在开放','今天开报','明天开报','此后开报','已报名 · 等你参加','结束与错过'];
  const groups={};ORDER.forEach(n=>groups[n]=[]);
  j.acts.forEach(a=>{groups[grpOf(a)]&&groups[grpOf(a)].push(a)});
  let html='';
  for(const gn of ORDER){
    const items=groups[gn];if(!items.length)continue;
    html+='<div class="grp-h"><b>'+gn+'</b><span class="hint">'+items.length+' 场</span></div>';
    html+=items.map(a=>{
      const g=a.grab?('<div class="g"><span class="tag '+(a.grab.state==='success'?'ok':a.grab.state==='running'?'warn':(a.grab.state==='cancelled'?'':'err'))+'">'+esc(a.grab.msg||a.grab.state)+'</span></div>'):'';
      const btn=a.bmzt!==1&&!a.full&&!(a.grab&&String(a.grab.state).indexOf('running')>=0)?'<button class="gray" data-act="grab" data-id="'+esc(a.id)+'" data-nm="'+esc(a.hdmc)+'">⚡ 现在抢</button>':'';
      const cbtn=a.scheduled?'<button class="gray" data-act="cancel" data-id="'+esc(a.id)+'">取消预约</button>':'';
      const cd=a.scheduled&&T(a.bmkssj)>Date.now()?'<div class="cd" style="margin-top:3px">⏱ '+fmtLeft(a.bmkssj)+'</div>':'';
      return '<div class="act"><div class="nm">'+esc(a.hdmc)+'</div><div class="meta">'+esc(a.hdlx||'')+' · 开报 '+esc((a.bmkssj||'').slice(5,16))+(a.full?' · ⛔已满':'')+'</div>'+cd+g+btn+cbtn+'</div>';
    }).join('');
  }
  if(!html)html='<span class="hint">暂无活动</span>';
  $('acts').innerHTML=html;
  /* 成绩单 */
  const st=j.stats||{};
  $('enrN').textContent=st.enrolledCount!=null?st.enrolledCount:'-';
  $('xfN').textContent=st.credits!=null?st.credits:'-';
  $('cycN').textContent=st.cycs!=null?st.cycs:'-';
  const el=j.enrolledList||[];
  $('enrList').innerHTML=el.length?el.map(a=>'<div class="act"><div class="nm">'+esc(a.hdmc)+'</div><div class="meta">'+esc(a.hdlx||'')+' · 报名 '+esc((a.bmkssj||'').slice(5,16))+(a.xf!=null?' · '+a.xf+' 学分':'')+'</div></div>').join(''):'<span class="hint">暂无报名记录</span>';
  /* 开场数据 */
  const cs=$('cineSch');if(cs)cs.textContent=j.monitor.scheduled;
  const ce=$('cineEnr');if(ce)ce.textContent=st.enrolledCount!=null?st.enrolledCount:'-';
  const cx=$('cineXf');if(cx)cx.textContent=st.credits!=null?st.credits:'-';
  /* 日志 */
  $('logs').innerHTML=(j.logs||[]).map(l=>esc(l)).join('<br>')||'无';
  tickHero(j);
}
async function poll(force){
  try{const j=await api('/api/phone/state');if(!j.ok)return;render(j);if(!timer)timer=setInterval(poll,4000)}
  catch(e){if(String(e.message).indexOf('未配对')>=0)return;if(force)toast('刷新失败: '+e.message);setTimeout(poll,6000)}
}
(async()=>{
  try{
    const r=await api('/api/phone/pair-state');
    if(!r.on){toast('手机访问未开启(请在电脑端开启)');showPair(true);return}
    try{const j=await api('/api/phone/state');paired=true;showPair(false);render(j);timer=setInterval(poll,4000)}
    catch(e){showPair(true)}
    $('tunnelState').textContent='🟢 在线';
    $('tunnelUrl').textContent=location.href;
  }catch(e){toast('无法连接: '+e.message);showPair(true)}
})();
</script>
<script>
/* ================= 开场滚动电影引擎 (手机版: 无指针视差) ================= */
(function () {
  var root = document.documentElement;
  try { if (sessionStorage.getItem('yxy-cine-seen') === '1') root.classList.add('cine-off'); } catch (e) { /* 隐身模式 */ }
  var cine = document.getElementById('cine');
  if (!cine) return;
  var RM = false;
  try { RM = matchMedia('(prefers-reduced-motion: reduce)').matches; } catch (e) { /* ignore */ }

  var layers = [].slice.call(cine.querySelectorAll('.cine-garden img'));
  var eye = cine.querySelector('.cine-eye');
  var veil = cine.querySelector('.cine-veil');
  var black = cine.querySelector('.cine-black');
  var brand = cine.querySelector('.cine-brand');
  var h1 = cine.querySelector('.cine-h1');
  var sub = cine.querySelector('.cine-p');
  var stats = cine.querySelector('.cine-stats');
  var hint = cine.querySelector('.cine-hint');
  var skip = document.getElementById('cineSkip');
  var enterBtn = document.getElementById('cineEnter');

  var heap = layers.map(function (el) {
    var x = parseFloat(el.style.getPropertyValue('--x')) || 50;
    var y = parseFloat(el.style.getPropertyValue('--y')) || 50;
    return {
      el: el,
      d: parseFloat(el.getAttribute('data-d') || '.8'),
      dx: x < 50 ? -1 : 1,
      dy: y < 55 ? -1 : 1,
      r: parseFloat(el.style.getPropertyValue('--r')) || 0,
      f: el.getAttribute('data-flight') === null ? 0 : parseFloat(el.getAttribute('data-flight')),
      ph: parseFloat(el.getAttribute('data-phase') || '0')
    };
  });

  var p = 0, raf = 0, last = 0, t0 = performance.now();
  function clamp(v) { return v < 0 ? 0 : v > 1 ? 1 : v; }
  function smooth(t) { t = clamp(t); return t * t * (3 - 2 * t); }

  function render(now) {
    var vh = window.innerHeight;
    var rect = cine.getBoundingClientRect();
    if (rect.bottom < -160 || rect.top > vh + 160) { raf = 0; return; }
    var dist = Math.max(1, cine.offsetHeight - vh);
    var target = clamp(-rect.top / dist);
    var dt = Math.min(64, last ? now - last : 16);
    last = now;
    p += (target - p) * (1 - Math.exp(-dt / 90));

    for (var k = 0; k < heap.length; k++) {
      var o = heap[k];
      var ip = smooth((now - t0 - k * 85) / 1150);
      var off = 1 - ip;
      var tx = o.dx * off * (70 + 120 * o.d) + o.dx * p * 30 * o.d;
      var ty = o.dy * off * (50 + 100 * o.d) + o.dy * p * 26 * o.d;
      var sc = 1 + p * 0.12 * o.d + off * 0.05;
      var rot = o.r + o.dx * off * 5;
      var wing = 1;
      if (o.f) {
        tx += Math.sin(now * 0.0012 * (o.f < 0 ? -1 : 1) + o.ph) * 9;
        ty += Math.cos(now * 0.0009 + o.ph) * 7;
        rot += Math.sin(now * 0.0013 + o.ph) * 5;
        wing = 0.4 + 0.6 * Math.abs(Math.sin(now * 0.0055 + o.ph));
      }
      o.el.style.transform = 'translate(-50%,-50%) translate3d(' + tx.toFixed(1) + 'px,' + ty.toFixed(1) + 'px,0) rotate(' + rot.toFixed(2) + 'deg) scale(' + sc.toFixed(3) + ')' + (o.f ? ' scaleX(' + wing.toFixed(3) + ')' : '');
    }
    var s1 = 1 + 1.15 * smooth((p - 0.06) / 0.4);
    h1.style.transform = 'scale(' + s1.toFixed(3) + ')';
    h1.style.opacity = (1 - smooth((p - 0.26) / 0.2)).toFixed(3);
    brand.style.opacity = (1 - smooth((p - 0.18) / 0.18)).toFixed(3);
    var out = 1 - smooth((p - 0.04) / 0.2);
    sub.style.opacity = out.toFixed(3);
    stats.style.opacity = out.toFixed(3);
    stats.style.transform = 'translateY(' + (smooth((p - 0.04) / 0.3) * 22).toFixed(1) + 'px)';

    eye.style.opacity = smooth((p - 0.3) / 0.16).toFixed(3);
    var es = 0.24 * Math.exp(Math.max(0, p - 0.34) * 3.9);
    eye.style.transform = 'translate(-50%,-50%) scale(' + Math.min(es, 3.4).toFixed(3) + ')';
    veil.style.opacity = (0.5 + 0.5 * smooth((p - 0.24) / 0.4)).toFixed(3);
    black.style.opacity = (smooth((p - 0.8) / 0.14) * 0.9).toFixed(3);
    if (enterBtn) {
      var ep = smooth((p - 0.78) / 0.1);
      enterBtn.style.opacity = ep.toFixed(3);
      enterBtn.style.transform = 'translateX(-50%) translateY(' + ((1 - ep) * 12).toFixed(1) + 'px)';
      enterBtn.style.pointerEvents = ep > 0.2 ? 'auto' : 'none';
    }
    hint.style.opacity = (1 - smooth(p / 0.12)).toFixed(3);
    if (skip) skip.style.opacity = p > 0.6 ? '0' : '1';
    raf = requestAnimationFrame(render);
  }
  function wake() { if (!raf) { last = 0; raf = requestAnimationFrame(render); } }
  if (RM) {
    for (var k2 = 0; k2 < heap.length; k2++) heap[k2].el.style.transform = 'translate(-50%,-50%)';
    root.classList.add('cine-off');
  } else {
    try {
      new IntersectionObserver(function (es) {
        for (var i = 0; i < es.length; i++) if (es[i].isIntersecting) wake();
      }, { threshold: 0.01 }).observe(cine);
    } catch (e) { wake(); }
  }

  function goWork(remember) {
    if (remember) {
      try { sessionStorage.setItem('yxy-cine-seen', '1'); } catch (e) { /* ignore */ }
      root.classList.add('cine-off');
      if (raf) { cancelAnimationFrame(raf); raf = 0; }
    }
    window.scrollTo(0, 0);
  }
  if (skip) skip.addEventListener('click', function () {
    goWork(true);
    toast('开场已收起 · 本会话直接看控制台');
  });
  if (enterBtn) enterBtn.addEventListener('click', function () { goWork(false); });
})();

/* ================= 全局蝴蝶群 (5 只 · v29.2 引擎) ================= */
(function () {
  var layer = document.getElementById('gflies');
  if (!layer) return;
  var RM = false;
  try { RM = matchMedia('(prefers-reduced-motion: reduce)').matches; } catch (e) { /* ignore */ }
  var CFG = [
    [12, 18, 58, 34, 2.6, .15, .95, 0],
    [64, 12, 44, 42, 2.9, 2.1, .9, 0],
    [38, 30, 64, 30, 2.2, 1.1, .92, 0],
    [85, 55, 40, 44, 3.0, 3.3, .85, 1],
    [20, 62, 50, 36, 2.4, 4.2, .88, .5]
  ];
  var TAU = 6.28318;
  function angDiff(t, a) { var d = (t - a) % TAU; if (d > 3.14159) d -= TAU; if (d < -3.14159) d += TAU; return d; }
  var flock = [];
  for (var i = 0; i < CFG.length; i++) {
    var c = CFG[i];
    var img = document.createElement('img');
    img.src = '/cine/butterfly.webp';
    img.alt = '';
    img.style.width = c[2] + 'px';
    img.style.opacity = c[6];
    if (c[7]) img.style.filter = 'blur(' + c[7] + 'px) brightness(1.06)';
    layer.appendChild(img);
    flock.push({
      el: img, w: c[2], v: c[3], fs: c[4], ph: c[5], st: 'fly',
      x: c[0] * innerWidth / 100, y: c[1] * innerHeight / 100,
      a: (Math.random() - 0.5) * TAU, ft: c[5] * TAU,
      ftT: 4 + Math.random() * 8, rt: 0, boost: 1, boostT: 0
    });
  }
  if (RM) {
    for (var j2 = 0; j2 < flock.length; j2++) {
      var b2 = flock[j2];
      b2.el.style.transform = 'translate3d(' + (b2.x - b2.w / 2).toFixed(0) + 'px,' + (b2.y - b2.w / 2).toFixed(0) + 'px,0)';
    }
    layer.classList.add('on');
    return;
  }
  var last = 0;
  function tick(now) {
    var dt = Math.min(64, last ? now - last : 16) / 1000;
    last = now;
    var W = innerWidth, H = innerHeight, t0 = now * 0.001;
    var m = Math.min(W, H) * 0.12 + 40;
    for (var i = 0; i < flock.length; i++) {
      var b = flock[i];
      var dir, lean, flutter, bob, sx;
      if (b.st === 'rest') {
        b.rt -= dt;
        b.ft += dt * 0.55 * TAU;
        var wing = 0.5 + 0.5 * Math.sin(b.ft);
        sx = 0.55 + 0.34 * wing;
        bob = Math.sin(b.ft) * b.w * 0.018;
        if (Math.sin(t0 * 7.3 + b.ph * 11) > 0.985) { flutter = 2.5; b.ft += dt * 5 * TAU; }
        else flutter = 0;
        dir = Math.cos(b.a) >= 0 ? 1 : -1;
        lean = Math.sin(b.a) * 4 * dir;
        if (b.rt <= 0) {
          b.st = 'fly'; b.ftT = 6 + Math.random() * 10;
          b.boost = 1.6; b.boostT = 1.4;
        }
      } else {
        b.boostT -= dt; if (b.boostT <= 0) b.boost = 1;
        var duty = 0.5 + 0.5 * Math.sin(t0 * 0.55 + b.ph * 2.4);
        var p = duty * duty * (3 - 2 * duty);
        var v = b.v * (0.10 + 0.9 * p) * b.boost;
        var wa = Math.sin(t0 * 1.1 + b.ph * 5.1) * 0.9 + Math.sin(t0 * 2.3 + b.ph * 8.7) * 0.6 + Math.sin(t0 * 0.37 + b.ph) * 0.5;
        b.a += wa * dt * 1.7;
        if (b.x < m || b.x > W - m || b.y < m * 0.75 || b.y > H - m * 0.85) {
          var home = Math.atan2(H * 0.44 - b.y, W * 0.5 - b.x);
          b.a += angDiff(home, b.a) * Math.min(1, dt * 2.4);
        }
        b.ft += dt * b.fs * (0.7 + 0.6 * p) * TAU;
        var flap = Math.abs(Math.sin(b.ft));
        bob = Math.sin(b.ft) * b.w * (0.10 + 0.13 * p);
        b.x += Math.cos(b.a) * v * dt;
        b.y += Math.sin(b.a) * v * dt * 0.8;
        if (b.x < -70) b.x = -70; if (b.x > W + 70) b.x = W + 70;
        if (b.y < -60) b.y = -60; if (b.y > H + 60) b.y = H + 60;
        dir = Math.cos(b.a) >= 0 ? 1 : -1;
        lean = Math.sin(b.a) * 13 * dir;
        flutter = Math.sin(b.ft * 2) * 4;
        sx = 0.30 + 0.70 * flap;
        b.ftT -= dt;
        if (b.ftT <= 0) {
          if (p < 0.22) { b.st = 'rest'; b.rt = 2.5 + Math.random() * 5; }
          else b.ftT = 1.2 + Math.random() * 1.5;
        }
      }
      b.el.style.transform = 'translate3d(' + (b.x - b.w / 2).toFixed(1) + 'px,' + (b.y + bob - b.w / 2).toFixed(1) + 'px,0) rotate(' + (lean + flutter).toFixed(2) + 'deg) scaleX(' + (dir * sx).toFixed(3) + ')';
    }
    requestAnimationFrame(tick);
  }
  layer.classList.add('on');
  requestAnimationFrame(tick);
  document.addEventListener('visibilitychange', function () { last = 0; });
})();

/* ================= stage-bg 花园视差 ================= */
(function () {
  var imgs = [].slice.call(document.querySelectorAll('.stage-bg img'));
  if (!imgs.length) return;
  var RM = false;
  try { RM = matchMedia('(prefers-reduced-motion: reduce)').matches; } catch (e) { /* ignore */ }
  if (RM) return;
  var pending = false;
  function upd() {
    pending = false;
    var sc = window.scrollY;
    for (var i = 0; i < imgs.length; i++) {
      var im = imgs[i];
      var d = parseFloat(im.getAttribute('data-d')) || 1;
      var r = im.getAttribute('data-r') || '0';
      im.style.transform = 'translate(-50%,-50%) translate3d(0,' + (sc * -0.05 * d).toFixed(1) + 'px,0) rotate(' + r + 'deg)';
    }
  }
  window.addEventListener('scroll', function () {
    if (!pending) { pending = true; requestAnimationFrame(upd); }
  }, { passive: true });
})();
</script>
</body>
</html>`;

// ---------- 启动 ----------
// v18.0 (A1/P0-1): 只监听回环 — 原来裸 listen 局域网任何设备都能调全部接口(杀进程/改推送/增删账号)。
// cloudflared/Tailscale 都跑在本机连 127.0.0.1, 不受影响; 手机远程走「手机访问」配对模块(批 3)
// v20.0: 只开一份 — 端口被占说明已有一份控制台在运行, 唤回已有窗口而不是报错退出, 免得同一场被提交两遍
server.on('error', (e) => {
  if (e.code === 'EADDRINUSE') {
    log('检测到 8899 端口已被占用 — 已有一份控制台在运行, 正在唤回已有窗口');
    try { spawn('cmd', ['/c', 'start', '', 'http://localhost:' + PORT], { windowsHide: true }); } catch { /* ignore */ }
    setTimeout(() => process.exit(0), 800);
    return;
  }
  log('HTTP 服务出错: ' + (e.message || e));
});
server.listen(PORT, '127.0.0.1', () => {
  ensureOcrSidecar('启动自检');
  // v33.0: 运行锁 — 启动写 / 干净退出删; 留存 = 上次异常退出
  const prevCrashed = fs.existsSync(RUNLOCK);
  try { fs.writeFileSync(RUNLOCK, String(process.pid)); } catch { /* ignore */ }
  log(`元小元控制台已启动: http://localhost:${PORT} (仅本机可访问; 手机远程请用「手机访问」配对模块)`);
  refreshActivities().catch(() => {});
  startFeishuBot();
  (async () => {
    if (!(await whoami())) {
      log('当前无有效登录态, 尝试全自动登录...');
      try { await autoLogin(); await refreshActivities(); }
      catch (e) { log('自动登录失败:', e.message, '— 可在网页里点「一键重新登录」重试'); }
    }
    if (prevCrashed) {
      log('🛡️ 检测到上次运行异常退出(运行锁未清理), 本轮已自动恢复');
      addHistory('sys', '🛡️ 上次异常退出, 已自动恢复运行');
      await push('🛡️ 服务已自动恢复', '**检测到上次异常退出**(断电/强杀/崩溃), 服务已重新上线。\n> 抢报预约在重启后会自动恢复; 监控如未运行请到控制台点「启动监控」').catch(() => {});
    }
  })();
});
