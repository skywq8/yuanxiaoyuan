/**
 * CDP 浏览器控制、Edge/Chrome 自动探测与全局登录互斥锁
 * 单一浏览器端口（默认 9222），主账号 / 子账号 / 统一认证登录串行互斥
 */
import fs from 'fs';
import { spawn } from 'child_process';
import { decryptSecret } from '../core/security.mjs';
import { STU } from '../school/api.mjs';

export const CDP_PORT = 9222;

const defaultSleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * 自动探测本机可用的 Edge 或 Chrome 可执行文件
 */
export function findBrowserExe() {
  const candidates = [
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
  ];
  for (const p of candidates) {
    if (fs.existsSync(p)) return p;
  }
  return null;
}

/**
 * 创建 CDP 浏览器与登录互斥锁管理器
 */
export function createCdpManager({
  storage,
  schoolApi,
  ocrClient,
  cdpPort = CDP_PORT,
  sleepFn = defaultSleep,
} = {}) {
  let chromeChild = null;
  let flowBusy = false;
  let loginWaiters = [];

  async function withLoginFlow(fn) {
    if (flowBusy) {
      await new Promise((resolve) => loginWaiters.push(resolve));
    }
    flowBusy = true;
    try {
      return await fn();
    } finally {
      flowBusy = false;
      const next = loginWaiters.shift();
      if (next) next();
    }
  }

  async function cdpTargets(port = cdpPort) {
    try {
      const r = await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(2000) });
      if (!r.ok) return null;
      return await r.json();
    } catch {
      return null;
    }
  }

  async function browserIsHeadless(port = cdpPort) {
    try {
      const r = await fetch(`http://127.0.0.1:${port}/json/version`, { signal: AbortSignal.timeout(2000) });
      const j = await r.json();
      return /Headless/i.test(String(j?.Browser || ''));
    } catch {
      return false;
    }
  }

  async function cdpBrowserClose(port = cdpPort) {
    try {
      const r = await fetch(`http://127.0.0.1:${port}/json/version`, { signal: AbortSignal.timeout(2000) });
      const j = await r.json();
      if (j?.webSocketDebuggerUrl) {
        const cdp = await cdpConnect(j.webSocketDebuggerUrl);
        try { await cdp.send('Browser.close'); } catch { /* ignore */ }
        cdp.close();
      }
    } catch { /* ignore */ }
    if (chromeChild) {
      try { chromeChild.kill(); } catch { /* ignore */ }
      chromeChild = null;
    }
    await sleepFn(800);
  }

  function cdpConnect(wsUrl) {
    return new Promise((resolve, reject) => {
      if (typeof WebSocket === 'undefined') {
        return reject(new Error('当前 Node 版本缺少内置 WebSocket，请使用 Node 22+'));
      }
      const ws = new WebSocket(wsUrl);
      let idSeq = 1;
      const pending = new Map();
      ws.onopen = () => {
        const send = (method, params = {}) => new Promise((res, rej) => {
          const id = idSeq++;
          const timer = setTimeout(() => {
            pending.delete(id);
            rej(new Error(`CDP 超时: ${method}`));
          }, 20_000);
          pending.set(id, { res, rej, timer });
          ws.send(JSON.stringify({ id, method, params }));
        });
        const evalJs = (expression) => send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
        resolve({ send, eval: evalJs, close: () => { try { ws.close(); } catch { /* ignore */ } } });
      };
      ws.onmessage = (ev) => {
        try {
          const msg = JSON.parse(String(ev.data || '{}'));
          if (msg.id && pending.has(msg.id)) {
            const p = pending.get(msg.id);
            clearTimeout(p.timer);
            pending.delete(msg.id);
            if (msg.error) p.rej(new Error(msg.error.message || 'CDP error'));
            else p.res(msg);
          }
        } catch { /* ignore */ }
      };
      ws.onerror = (err) => reject(new Error(err?.message || 'CDP WebSocket 连接失败'));
    });
  }

  async function ensureCdpBrowser(port = cdpPort, headless = true, forceMode = false) {
    const existing = await cdpTargets(port);
    if (existing) {
      if (!forceMode) return existing;
      const isHl = await browserIsHeadless(port);
      if (isHl === headless) return existing;
      await cdpBrowserClose(port);
    }

    const exe = findBrowserExe();
    if (!exe) throw new Error('未检测到 Edge 或 Chrome 浏览器');

    const args = [
      `--remote-debugging-port=${port}`,
      `--user-data-dir=${storage.files.profile}`,
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-popup-blocking',
      ...(headless ? ['--headless=new'] : []),
      STU,
    ];
    chromeChild = spawn(exe, args, { stdio: 'ignore', windowsHide: headless });
    chromeChild.on('exit', () => { chromeChild = null; });

    for (let i = 0; i < 30; i++) {
      await sleepFn(500);
      const t = await cdpTargets(port);
      if (t) return t;
    }
    throw new Error('CDP 浏览器启动超时');
  }

  function readSavedAccount() {
    const acc = storage.readJson(storage.files.account, null);
    if (!acc || !acc.zjh || !acc.mm) return null;
    return { zjh: acc.zjh, mm: decryptSecret(acc.mm, storage.log) };
  }

  async function autoLogin() {
    return withLoginFlow(() => autoLoginInner());
  }

  async function autoLoginInner() {
    const acc = readSavedAccount();
    if (!acc || !acc.mm) throw new Error('未保存主账号密码，请在「设置 → 登录与账号」填写');
    storage.log(`🔑 开始主账号自动登录: ${acc.zjh}`);

    for (const mode of ['headless', 'headed']) {
      try {
        let targets = await ensureCdpBrowser(cdpPort, mode === 'headless', mode === 'headed');
        let page = targets.find((x) => x.type === 'page' && /xg\.tjise\.edu\.cn/.test(x.url));
        if (!page) {
          await fetch(`http://127.0.0.1:${cdpPort}/json/new?` + encodeURIComponent(STU), { method: 'PUT' }).catch(() => {});
          await sleepFn(4000);
          targets = (await cdpTargets(cdpPort)) || [];
          page = targets.find((x) => x.type === 'page' && /xg\.tjise\.edu\.cn/.test(x.url));
        }
        if (!page) throw new Error('无法打开学工页面');

        const cdp = await cdpConnect(page.webSocketDebuggerUrl);
        try {
          // 优先检查浏览器是否已有有效 token
          const pre = await cdp.eval('localStorage.getItem("xgUniToken") || ""');
          const preTk = String(pre?.result?.result?.value || '');
          if (preTk) {
            const info = await schoolApi.whoami(preTk);
            if (info) {
              storage.setToken(preTk);
              storage.log(`✅ 复用浏览器登录态: ${info.xm || info.xh}`);
              return info;
            }
          }

          await cdp.eval(`if(!/#\\/mainPages\\/login/.test(location.href)) location.href=${JSON.stringify(STU + '#/mainPages/login?userType=2')}`);
          await sleepFn(3000);

          for (let attempt = 1; attempt <= 5; attempt++) {
            const r = await cdp.eval(`JSON.stringify((()=>{
              const is=[...document.querySelectorAll('input.uni-input-input')];
              const img=[...document.querySelectorAll('img')].filter(e=>e.src&&e.src.startsWith('data:image/png')&&e.src.length>2000&&e.width>=e.height*1.8).pop();
              return {n:is.length,cap:img?img.src:'',tk:localStorage.getItem('xgUniToken')||''};
            })())`);
            const st = JSON.parse(r?.result?.result?.value || '{}');
            if (st.tk) {
              const info = await schoolApi.whoami(st.tk);
              if (info) {
                storage.setToken(st.tk);
                return info;
              }
            }
            if (!st.cap || !ocrClient) {
              await sleepFn(1200);
              continue;
            }
            const code = (await ocrClient.ocr(Buffer.from(st.cap.split(',')[1], 'base64'))).toUpperCase();
            storage.log(`  主账号第${attempt}次: 验证码 = ${code[0] || '*'}**${code.slice(-1)}`);
            await cdp.eval(`(()=>{
              const set=(inp,val)=>{const s=Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype,'value').set;s.call(inp,val);inp.dispatchEvent(new Event('input',{bubbles:true}));inp.dispatchEvent(new Event('change',{bubbles:true}))};
              const is=[...document.querySelectorAll('input.uni-input-input')];
              if(is.length>=3){set(is[0],${JSON.stringify(acc.zjh)});set(is[1],${JSON.stringify(acc.mm)});set(is[2],${JSON.stringify(code)});}
              const cb=document.querySelector('.uni-checkbox-input');if(cb&&!window.__cbTicked){cb.click();window.__cbTicked=true}
              const btn=[...document.querySelectorAll('uni-button')].find(e=>e.innerText.includes('登录'));if(btn)btn.click();
            })()`);
            for (let w = 0; w < 10; w++) {
              await sleepFn(800);
              const res = await cdp.eval('localStorage.getItem("xgUniToken") || ""');
              const tk = String(res?.result?.result?.value || '');
              if (tk) {
                const info = await schoolApi.whoami(tk);
                if (info) {
                  storage.setToken(tk);
                  storage.log(`✅ 主账号登录成功: ${info.xm || info.xh}`);
                  return info;
                }
              }
            }
          }
        } finally {
          cdp.close();
        }
      } catch (e) {
        storage.log(`自动登录(${mode})异常:`, e.message);
      }
    }
    throw new Error('自动登录失败，请检查账号密码或打开可见浏览器手动登录');
  }

  function closeBrowserChild() {
    if (chromeChild) {
      try { chromeChild.kill(); } catch { /* ignore */ }
      chromeChild = null;
    }
  }

  return {
    cdpPort,
    isLoginBusy: () => flowBusy,
    withLoginFlow,
    cdpTargets,
    browserIsHeadless,
    cdpBrowserClose,
    cdpConnect,
    ensureCdpBrowser,
    autoLogin,
    closeBrowserChild,
  };
}
