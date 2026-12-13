#!/usr/bin/env node
/**
 * 一键准备: 自动获取/修复 token (不再需要手动 F12 复制)
 *
 * 用法:
 *   node yxy-setup.mjs           # 检查 token, 无效则自动弹浏览器完成登录并抓取
 *   node yxy-setup.mjs autostart    # 注册开机自启(监控常驻)
 *   node yxy-setup.mjs unstart      # 取消开机自启
 *
 * 登录流程全自动, 唯一要你动手的: 在弹出的浏览器里输入图形验证码
 * (账号密码自动填好, 验证码输完会自动点登录; 登录成功后自动抓 token 并关浏览器)
 */
import fs from 'fs';
import path from 'path';
import { spawn, spawnSync } from 'child_process';
import readline from 'readline';
import { fileURLToPath } from 'url';

import { resolveDataDir, getDataFiles, migrateLegacyData } from './src/core/paths.mjs';
import { encryptSecret, decryptSecret } from './src/core/security.mjs';
import { BASE, STU } from './src/school/api.mjs';
import { findBrowserExe, CDP_PORT } from './src/browser/cdp.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DATA_DIR = resolveDataDir({ cwd: __dirname });
migrateLegacyData({ legacyDir: __dirname, dataDir: DATA_DIR });
const FILES = getDataFiles(DATA_DIR);
const TOKEN_FILE = FILES.token;
const ACCOUNT_FILE = FILES.account;
const PROFILE_DIR = FILES.profile;
const DEBUG_PORT = CDP_PORT;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const log = (...a) => console.log('[setup]', ...a);

// ---------- 工具 ----------
async function whoami(tk) {
  try {
    const r = await fetch(BASE + '/auth/info', {
      method: 'POST',
      headers: { 'content-type': 'application/json', token: tk },
      body: '{}',
    });
    const j = await r.json();
    if (j?.code === 1 && j?.data?.xh) return j.data;
  } catch { /* ignore */ }
  return null;
}

const readToken = () => (fs.existsSync(TOKEN_FILE) ? fs.readFileSync(TOKEN_FILE, 'utf8').trim() : '');
const saveToken = (tk) => fs.writeFileSync(TOKEN_FILE, tk);

async function ask(q, def) {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  const ans = await new Promise((res) => rl.question(q, res));
  rl.close();
  return ans || def || '';
}

// ---------- CDP ----------
let wsSeq = 0;
function cdpConnect(wsUrl) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl);
    const pending = new Map();
    ws.onopen = () => resolve({
      eval: async (expr) => {
        const id = ++wsSeq;
        ws.send(JSON.stringify({ id, method: 'Runtime.evaluate', params: { expression: expr, awaitPromise: true, returnByValue: true } }));
        return new Promise((res) => pending.set(id, res));
      },
      close: () => ws.close(),
    });
    ws.onerror = reject;
    ws.onmessage = (ev) => {
      const m = JSON.parse(ev.data);
      if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); }
    };
  });
}

async function cdpTargets() {
  const r = await fetch(`http://127.0.0.1:${DEBUG_PORT}/json`);
  return r.json();
}

let chromeProc = null;
async function ensureBrowser() {
  try {
    await fetch(`http://127.0.0.1:${DEBUG_PORT}/json/version`, { signal: AbortSignal.timeout(1500) });
    log('复用已开启调试端口的浏览器');
    return;
  } catch { /* 需要新开 */ }
  const exe = findBrowserExe();
  if (!exe) { console.error('未找到 Chrome/Edge, 请安装后再试'); process.exit(1); }
  chromeProc = spawn(exe, [
    `--remote-debugging-port=${DEBUG_PORT}`,
    `--user-data-dir=${PROFILE_DIR}`,
    '--no-first-run', '--no-default-browser-check', '--new-window',
    STU + '#/mainPages/login?userType=2',
  ], { detached: false, stdio: 'ignore' });
  for (let i = 0; i < 30; i++) {
    await sleep(500);
    try { await fetch(`http://127.0.0.1:${DEBUG_PORT}/json/version`, { signal: AbortSignal.timeout(1000) }); log('浏览器已启动(独立配置目录, 不影响你平时的浏览器)'); return; } catch { /* 等待 */ }
  }
  console.error('浏览器调试端口启动失败'); process.exit(1);
}

async function killSpawnedBrowser() {
  if (!chromeProc) return;
  try {
    if (process.platform === 'win32') spawnSync('taskkill', ['/PID', String(chromeProc.pid), '/T', '/F'], { stdio: 'ignore' });
    else chromeProc.kill();
  } catch { /* ignore */ }
}

// ---------- 登录自动化 ----------
async function setupLogin(cdp) {
  const acc = await ensureAccount();
  const esc = (s) => JSON.stringify(s);
  let lastCaptcha = '', filled = false, clicked = '';

  for (let i = 0; i < 360; i++) {
    const page = (await cdpTargets()).find((t) => t.type === 'page' && /xg\.tjise\.edu\.cn/.test(t.url));
    if (!page) { await sleep(1000); continue; }
    const conn = cdp;
    const { result } = await conn.eval(`
      (() => {
        const inputs = [...document.querySelectorAll('input.uni-input-input')];
        const url = location.href;
        return JSON.stringify({ url, n: inputs.length, captcha: inputs[2] ? inputs[2].value : '', token: localStorage.getItem('xgUniToken') || '' });
      })()
    `);
    const st = JSON.parse(result?.result?.value || '{}');
    if (st.token) {
      const info = await whoami(st.token);
      if (info) {
        log('登录成功, 已捕获 token (学号 ' + info.xh + ' ' + (info.xm || '') + ')');
        saveToken(st.token);
        return true;
      }
    }
    if (st.url.includes('login')) {
      if (!filled && st.n >= 2) {
        await cdp.eval(`
          (() => {
            const set=(inp,val)=>{const s=Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype,'value').set;s.call(inp,val);inp.dispatchEvent(new Event('input',{bubbles:true}));inp.dispatchEvent(new Event('change',{bubbles:true}))};
            const is=[...document.querySelectorAll('input.uni-input-input')];
            if(is.length>=2){set(is[0],${esc(acc.zjh)});set(is[1],${esc(acc.mm)});}
            const cb=document.querySelector('.uni-checkbox-input'); if(cb)cb.click();
            return 'ok';
          })()
        `);
        filled = true;
        log('已自动填好账号密码并勾选协议 → 请在浏览器窗口输入验证码');
      }
      // 验证码输满4位自动点登录
      if (st.captcha && st.captcha.length >= 4 && st.captcha !== lastCaptcha && st.captcha !== clicked) {
        clicked = st.captcha;
        await cdp.eval(`[...document.querySelectorAll('uni-button')].find(e=>e.innerText.includes('登录'))?.click(); 'clicked'`);
        log('检测到验证码输入完成, 已自动点击登录...');
      }
      if (st.captcha) lastCaptcha = st.captcha;
    }
    await sleep(800);
  }
  return false;
}

async function ensureAccount() {
  if (fs.existsSync(ACCOUNT_FILE)) {
    const acc = JSON.parse(fs.readFileSync(ACCOUNT_FILE, 'utf8'));
    return { ...acc, mm: decryptSecret(acc.mm) };
  }
  console.log('首次运行, 请输入学号和密码 (保存在本目录 yxy-account.json, 仅本机使用):');
  const zjh = (await ask('学号: ')).trim();
  const mm = (await ask('密码: ')).trim();
  if (!zjh || !mm) { console.error('学号密码不能为空'); process.exit(1); }
  fs.writeFileSync(ACCOUNT_FILE, JSON.stringify({ zjh, mm: encryptSecret(mm) }, null, 2));
  return { zjh, mm };
}

// ---------- 主流程 ----------
async function setup() {
  const cur = readToken();
  if (cur) {
    const info = await whoami(cur);
    if (info) { log(`当前 token 有效 (学号 ${info.xh} ${info.xm || ''}), 无需处理`); return; }
    log('token 已失效, 自动重新登录...');
  } else {
    log('尚未配置 token, 自动登录中...');
  }
  await ensureBrowser();
  const targets = await cdpTargets();
  const page = targets.find((t) => t.type === 'page' && /xg\.tjise\.edu\.cn/.test(t.url));
  const cdp = await cdpConnect((page || (await (await fetch(`http://127.0.0.1:${DEBUG_PORT}/json/new?${encodeURIComponent(STU + '#/')}`, { method: 'PUT' })).json())).webSocketDebuggerUrl);
  const ok = await setupLogin(cdp);
  cdp.close();
  if (ok) {
    log('完成! token 已写入, 直接运行 yxy-monitor / yxy-grab 即可');
    await sleep(500);
    await killSpawnedBrowser();
  } else {
    console.error('超时未完成登录, 请重跑: node yxy-setup.mjs');
    process.exitCode = 1;
  }
}

// ---------- 开机自启 ----------
function writeBat(name, nodeArgs) {
  const bat = path.join(__dirname, name);
  fs.writeFileSync(bat, [
    '@echo off',
    'cd /d "%~dp0"',
    `"${process.execPath}" ${nodeArgs} > "${name.replace('.bat', '.log')}" 2>&1`,
  ].join('\r\n'));
  return `"${bat}"`;
}
function autostart(kind) {
  const isServer = kind === 'autostart-server';
  const task = isServer ? 'YxyServer' : 'YxyMonitor';
  const tr = isServer ? writeBat('yxy-server-bg.bat', 'yxy-server.mjs') : writeBat('yxy-monitor-bg.bat', 'yxy-monitor.mjs');
  const r = spawnSync('schtasks', ['/Create', '/F', '/TN', task, '/SC', 'ONLOGON', '/TR', tr], { stdio: 'inherit' });
  if (r.status === 0) log(`已注册开机自启 (计划任务 ${task})${isServer ? ', 服务器日志见 yxy-server-bg.log' : ', 日志见 yxy-monitor-bg.log'}`);
}
function unstart(kind) {
  const task = kind === 'unstart-server' ? 'YxyServer' : 'YxyMonitor';
  spawnSync('schtasks', ['/Delete', '/F', '/TN', task], { stdio: 'inherit' });
}

const cmd = process.argv[2];
if (cmd === 'autostart') autostart('autostart');
else if (cmd === 'autostart-server') autostart('autostart-server');
else if (cmd === 'unstart') unstart('unstart');
else if (cmd === 'unstart-server') unstart('unstart-server');
else setup().catch((e) => { console.error('出错:', e.message); process.exit(1); });
