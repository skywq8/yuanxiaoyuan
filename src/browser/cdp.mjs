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
  ensureCdpBrowserFn = null,
  cdpTargetsFn = null,
  cdpConnectFn = null,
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

  /**
   * 统一的学工系统 CDP 填表 + OCR 自动登录核心（供主账号与子账号共同复用，消除双份实现漂移）
   * 完整保留：入口卡片点击、他号残留 token 清理、隐私协议真实选中判断、页面报错提示日志与失败后点图刷新验证码
   */
  async function runStuLoginFlow({
    zjh,
    mm,
    label = '主账号',
    clearExisting = false,
    budgetMs = 0,
    maxAttempts = 6,
    ocrFn = ocrClient?.ocr,
    onSuccessToken = null,
  } = {}) {
    if (!zjh || !mm) return null;
    const ensureBrowser = ensureCdpBrowserFn || ensureCdpBrowser;
    const getTargets = cdpTargetsFn || cdpTargets;
    const connectCdp = cdpConnectFn || cdpConnect;
    const deadline = budgetMs > 0 ? Date.now() + budgetMs : 0;

    for (const mode of ['headless', 'headed']) {
      if (deadline && Date.now() > deadline) {
        storage.log(`⏳ ${label} 登录预算耗尽, 放弃本轮(稍后会再试)`);
        return null;
      }
      try {
        let targets = await ensureBrowser(cdpPort, mode === 'headless', mode === 'headed');
        let page = targets.find((x) => x.type === 'page' && /xg\.tjise\.edu\.cn/.test(x.url));
        if (!page) {
          await fetch(`http://127.0.0.1:${cdpPort}/json/new?` + encodeURIComponent(STU), { method: 'PUT' }).catch(() => {});
          await sleepFn(4000);
          targets = (await getTargets(cdpPort)) || [];
          page = targets.find((x) => x.type === 'page' && /xg\.tjise\.edu\.cn/.test(x.url));
        }
        if (!page) throw new Error('无法打开学工页面');

        const cdp = await connectCdp(page.webSocketDebuggerUrl);
        try {
          if (!clearExisting) {
            const pre = await cdp.eval('localStorage.getItem("xgUniToken") || ""');
            const preTk = String(pre?.result?.result?.value || '');
            if (preTk) {
              const info = await schoolApi.whoami(preTk);
              if (info && info.xh === zjh) {
                if (typeof onSuccessToken === 'function') onSuccessToken(preTk, info, true);
                return info;
              }
              if (info) {
                storage.log(`检测到其他账号(${info.xh})登录态, 清除后为 ${label}(${zjh}) 重新登录`);
                await cdp.eval('localStorage.removeItem("xgUniToken");1');
              }
            }
          } else {
            await cdp.eval('try{localStorage.removeItem("xgUniToken")}catch(e){};1');
          }

          // 跳转登录页并处理「重新登录」弹窗与「本校学生在线登录」卡片（uni-app 需真实坐标事件）
          try {
            await cdp.eval(`(async()=>{
              if(!/#\\/mainPages\\/login/.test(location.href)){
                location.href=${JSON.stringify(STU + '#/mainPages/login?userType=2')};
                await new Promise(r=>setTimeout(r,3000));
              }
              for(let w=0;w<12;w++){
                await new Promise(r=>setTimeout(r,900));
                const reBtn=[...document.querySelectorAll('uni-button,button,a,div')]
                  .filter(e=>e.offsetParent!==null&&/重新登录/.test(e.innerText||'')&&e.innerText.trim().length<10).pop();
                if(reBtn){reBtn.click();await new Promise(r=>setTimeout(r,1200));}
                const stuBtn=[...document.querySelectorAll('uni-button,button,a,div')]
                  .filter(e=>e.offsetParent!==null&&/本校学生在线登录/.test(e.innerText||''))
                  .sort((a,b)=>a.innerText.length-b.innerText.length)[0];
                if(stuBtn){
                  const rect=stuBtn.getBoundingClientRect();
                  const cx=rect.x+rect.width/2, cy=rect.y+rect.height/2;
                  const el=document.elementFromPoint(cx,cy)||stuBtn;
                  const ev={bubbles:true,cancelable:true,clientX:cx,clientY:cy,view:window,detail:1};
                  el.dispatchEvent(new MouseEvent('mousedown',ev));
                  el.dispatchEvent(new MouseEvent('mouseup',ev));
                  el.dispatchEvent(new MouseEvent('click',ev));
                  stuBtn.dispatchEvent(new MouseEvent('click',ev));
                  await new Promise(r=>setTimeout(r,3000));
                }
                const ins=[...document.querySelectorAll('input')].filter(i=>i.offsetParent!==null).length;
                if(ins>=3) break;
              }
              return 'ready';
            })()`);
          } catch { /* 页面跳转导致执行上下文重建属正常现象，后续轮询接管 */ }
          await sleepFn(2000);

          for (let attempt = 1; attempt <= maxAttempts; attempt++) {
            if (deadline && Date.now() > deadline) return null;
            let st = null;
            for (let i = 0; i < 20; i++) {
              const r = await cdp.eval(`JSON.stringify((()=>{
                try{
                  const is=[...document.querySelectorAll('input.uni-input-input')];
                  const img=[...document.querySelectorAll('img')].filter(e=>e.src&&e.src.startsWith('data:image/png')&&e.src.length>2000&&e.width>=e.height*1.8).pop();
                  return {url:location.href,n:is.length,cap:img?img.src:'',tk:localStorage.getItem('xgUniToken')||''};
                }catch(e){return {url:location.href,n:0,cap:'',tk:''}}
              })())`);
              st = JSON.parse(r?.result?.result?.value || '{}');
              if (st.tk) {
                const info = await schoolApi.whoami(st.tk);
                if (info && info.xh === zjh) {
                  if (typeof onSuccessToken === 'function') onSuccessToken(st.tk, info, true);
                  return info;
                }
                if (info) {
                  storage.log(`  ${label}: 检测到其他账号(${info.xh})登录态, 清除后重新登录`);
                  await cdp.eval('localStorage.removeItem("xgUniToken");location.reload();');
                  await sleepFn(4000);
                  continue;
                }
              }
              if ((st.url || '').includes('login') && st.n >= 3 && st.cap) break;
              await sleepFn(700);
            }
            if (!st || !st.cap || !ocrFn) {
              storage.log(`  ${label}第${attempt}次: 登录表单或验证码未就绪, 重试`);
              await sleepFn(1200);
              continue;
            }

            const code = (await ocrFn(Buffer.from(st.cap.split(',')[1], 'base64'))).toUpperCase();
            storage.log(`  ${label}第${attempt}次: 验证码 = ${code[0] || '*'}**${code.slice(-1)}`);
            await cdp.eval(`(async()=>{
              const set=(inp,val)=>{
                try{inp.focus();}catch(e){}
                const s=Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype,'value').set;
                s.call(inp,val);
                inp.dispatchEvent(new Event('input',{bubbles:true}));
                inp.dispatchEvent(new Event('change',{bubbles:true}));
                inp.dispatchEvent(new Event('blur',{bubbles:true}));
              };
              const vis=[...document.querySelectorAll('input.uni-input-input')].filter(e=>e.offsetParent!==null);
              const is=vis.length>=3?vis:[...document.querySelectorAll('input.uni-input-input')];
              if(is.length>=3){set(is[0],${JSON.stringify(zjh)});set(is[1],${JSON.stringify(mm)});set(is[2],${JSON.stringify(code)});}
              const cb=document.querySelector('.uni-checkbox-input');
              const cbInp=document.querySelector('uni-checkbox input[type="checkbox"]');
              const checked=Boolean((cb&&cb.classList.contains('uni-checkbox-input-checked'))||(cbInp&&cbInp.checked));
              if(cb&&!checked) cb.click();
              await new Promise(r=>setTimeout(r,180));
              const btn=[...document.querySelectorAll('uni-button')].find(e=>e.innerText.includes('登录'));
              if(btn) btn.click();
              return 'ok';
            })()`);

            for (let w = 0; w < 10; w++) {
              await sleepFn(800);
              const res = await cdp.eval('JSON.stringify({url:location.href,tk:localStorage.getItem("xgUniToken")||"",tail:(document.body&&document.body.innerText||"").slice(-120)})');
              const o = JSON.parse(res?.result?.result?.value || '{}');
              if (o.tk) {
                const info = await schoolApi.whoami(o.tk);
                if (info && info.xh === zjh) {
                  if (typeof onSuccessToken === 'function') onSuccessToken(o.tk, info, false);
                  return info;
                }
                if (info) break;
              }
              // 剥离登录页底部固定静态文案后再匹配真实错误提示，避免把「我已阅读并同意《隐私协议》」误判为报错
              const cleanTail = String(o.tail || '')
                .replace(/我已阅读并同意\s*《?隐私协议》?/g, '')
                .replace(/学生登录|立即登录|记住密码|忘记密码/g, '')
                .replace(/\s+/g, ' ')
                .trim();
              if (/验证码|密码|账号|请填写|勾选|失败|错误|不正确|过期/.test(cleanTail) && w >= 4) {
                storage.log(`  ${label}页面提示:`, cleanTail.slice(-80));
                break;
              }
            }

            // 本轮未成功时点击验证码刷新并等待新图出现，避免下轮重复识别旧图
            await cdp.eval('(()=>{const img=[...document.querySelectorAll("img")].filter(e=>e.src&&e.src.startsWith("data:image/png")&&e.src.length>2000&&e.width>=e.height*1.8).pop();if(img)img.click();return img?1:0})()');
            const oldCap = st.cap;
            for (let i = 0; i < 10; i++) {
              await sleepFn(400);
              const r = await cdp.eval('JSON.stringify((()=>{const img=[...document.querySelectorAll("img")].filter(e=>e.src&&e.src.startsWith("data:image/png")&&e.src.length>2000&&e.width>=e.height*1.8).pop();return img?img.src:""})())');
              const nv = JSON.parse(r?.result?.result?.value || '""');
              if (nv && nv !== oldCap) break;
            }
          }
        } finally {
          cdp.close();
        }
      } catch (e) {
        storage.log(`${label}自动登录(${mode})异常:`, e.message);
      }
    }
    return null;
  }

  async function autoLogin() {
    return withLoginFlow(() => autoLoginInner());
  }

  async function autoLoginInner() {
    const acc = readSavedAccount();
    if (!acc || !acc.mm) throw new Error('未保存主账号密码，请在「设置 → 登录与账号」填写');
    storage.log(`🔑 开始主账号自动登录: ${acc.zjh}`);

    const info = await runStuLoginFlow({
      zjh: acc.zjh,
      mm: acc.mm,
      label: '主账号',
      clearExisting: false,
      maxAttempts: 6,
      ocrFn: ocrClient?.ocr,
      onSuccessToken: (tk, userInfo, reused) => {
        storage.setToken(tk);
        if (reused) {
          storage.log(`✅ 复用浏览器登录态: ${userInfo.xm || userInfo.xh}`);
        } else {
          storage.log(`✅ 主账号登录成功: ${userInfo.xm || userInfo.xh}`);
          if (typeof storage.addHistory === 'function') {
            storage.addHistory('login', `🔑 全自动登录成功 (${userInfo.xh} ${userInfo.xm || ''})`);
          }
        }
      },
    });
    if (info) return info;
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
    runStuLoginFlow,
    autoLogin,
    closeBrowserChild,
  };
}
