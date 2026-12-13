/**
 * 多账号缓存、独立策略过滤与子账号登录管理
 */
import fs from 'fs';
import { STU, parseCn } from './api.mjs';

const defaultSleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * 纯函数：按子账号有效性、类型偏好（types）与黑名单（block）过滤参与活动的子账号
 * 返回项保留原字段并附加 skipped / skipReason
 */
export function filterSubAccountsForActivity(subs, act) {
  const list = Array.isArray(subs) ? subs : [];
  const hdlx = act?.hdlx || '';
  const hdmc = act?.hdmc || '';
  return list.map((s) => {
    let skipReason = s?.valid ? '' : '登录失效';
    if (!skipReason && Array.isArray(s?.types) && s.types.length && hdlx && !s.types.includes(hdlx)) {
      skipReason = '类型不在其偏好';
    }
    if (!skipReason && Array.isArray(s?.block) && s.block.length && s.block.some((k) => hdmc.includes(k))) {
      skipReason = '命中其黑名单';
    }
    return { ...s, skipped: Boolean(skipReason), skipReason };
  });
}

/**
 * 创建多账号管理上下文
 */
export function createAccountsManager({
  storage,
  schoolApi,
  getClockOffset = () => 0,
  getGrabActive = () => 0,
  getScheduledGrabs = () => new Map(),
  withLoginFlow = (fn) => fn(),
  cdpDeps = null,
  ocrFn = async () => '',
  cdpPort = 9222,
  sleepFn = defaultSleep,
} = {}) {
  const subTokFile = storage.files.subtokens;
  const subTokens = new Map(Object.entries(storage.readJson(subTokFile, {}) || {}));
  const saveSubTokens = () => {
    try {
      fs.writeFileSync(subTokFile, JSON.stringify(Object.fromEntries(subTokens), null, 2));
    } catch { /* ignore */ }
  };

  let acctCache = { ts: 0, accts: null };

  async function buildAcctCache() {
    const list = (storage.cfg.accounts || []).filter((a) => a.enabled !== false);
    const probes = await Promise.all(list.map(async (acc) => {
      const tk = subTokens.get(acc.zjh) || '';
      const info = await schoolApi.whoami(tk).catch(() => null);
      return {
        zjh: acc.zjh,
        note: acc.note || '',
        token: tk,
        valid: Boolean(info),
        xm: info?.xm || acc.note || '',
        types: acc.types || [],
        block: acc.block || [],
      };
    }));
    acctCache = { ts: Date.now(), accts: probes };
    return probes;
  }

  async function loginSubAccount(acc) {
    return withLoginFlow(() => loginSubAccountInner(acc));
  }

  async function loginSubAccountInner(acc) {
    if (!cdpDeps) {
      storage.log('⚠️ 未配置 CDP 依赖，跳过子账号登录');
      return null;
    }
    const { ensureCdpBrowser, cdpTargets, cdpConnect } = cdpDeps;
    storage.log(`子账号登录: ${acc.zjh}${acc.note ? '(' + acc.note + ')' : ''}`);

    // 抢报运行中禁止登录，最多排队等待 5 分钟
    const waitStart = Date.now();
    let waited = false;
    while (getGrabActive() > 0 && Date.now() - waitStart < 300_000) {
      if (!waited) {
        storage.log('⏳ 抢报运行中, 登录排队等待...');
        waited = true;
      }
      await sleepFn(5000);
    }
    if (getGrabActive() > 0) {
      storage.log('⛔ 抢报持续运行超 5 分钟, 放弃本次子账号登录');
      return null;
    }

    let headless = true;
    const loginBudget = Date.now() + 90_000;
    for (const mode of ['headless', 'headed']) {
      if (Date.now() > loginBudget) {
        storage.log(`⏳ 子账号 ${acc.zjh} 登录预算 90s 耗尽, 放弃(监控巡检稍后会再试)`);
        return null;
      }
      try {
        let targets = await ensureCdpBrowser(cdpPort, headless, mode === 'headed');
        let page = targets.find((x) => x.type === 'page' && /xg\.tjise\.edu\.cn/.test(x.url));
        if (!page) {
          await fetch(`http://127.0.0.1:${cdpPort}/json/new?` + encodeURIComponent(STU), { method: 'PUT' }).catch(() => {});
          await sleepFn(5000);
          targets = (await cdpTargets(cdpPort)) || [];
          page = targets.find((x) => x.type === 'page' && /xg\.tjise\.edu\.cn/.test(x.url));
        }
        if (!page) throw new Error('无法打开学工页面');
        const cdp = await cdpConnect(page.webSocketDebuggerUrl);
        try {
          await cdp.eval(`(async()=>{
            try{localStorage.removeItem('xgUniToken')}catch(e){};
            if(!/#\\/mainPages\\/login/.test(location.href)){location.href=${JSON.stringify(STU + '#/mainPages/login?userType=2')};await new Promise(r=>setTimeout(r,3000))}
            for(let w=0;w<12;w++){
              await new Promise(r=>setTimeout(r,900));
              const reBtn=[...document.querySelectorAll('uni-button,button,a,div')].filter(e=>e.offsetParent!==null&&/重新登录/.test(e.innerText||'')&&e.innerText.trim().length<10).pop();
              if(reBtn){reBtn.click();await new Promise(r=>setTimeout(r,1200))}
              const stuBtn=[...document.querySelectorAll('uni-button,button,a,div')].filter(e=>e.offsetParent!==null&&/本校学生在线登录/.test(e.innerText||'')).sort((a,b)=>a.innerText.length-b.innerText.length)[0];
              if(stuBtn){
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
              if([...document.querySelectorAll('input')].filter(i=>i.offsetParent!==null).length>=3)break;
            }
            return 'ready';
          })()`);
          await sleepFn(13000);

          for (let attempt = 1; attempt <= 6; attempt++) {
            if (Date.now() > loginBudget) return null;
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
                const info = await schoolApi.whoami(st.token);
                if (info && info.xh === acc.zjh) {
                  subTokens.set(acc.zjh, st.token);
                  saveSubTokens();
                  return info;
                }
                if (info) {
                  storage.log(`  子账号 ${acc.zjh}: 检测到其他账号(${info.xh})登录态, 清除后重新登录`);
                  await cdp.eval('localStorage.removeItem("xgUniToken");location.reload();');
                  await sleepFn(4000);
                  continue;
                }
              }
              if ((st.url || '').includes('login') && st.n >= 3 && st.cap) break;
              await sleepFn(700);
            }
            if (!st || !st.cap) continue;
            const code = (await ocrFn(Buffer.from(st.cap.split(',')[1], 'base64'))).toUpperCase();
            storage.log(`  子账号 ${acc.zjh} 第${attempt}次: 验证码 = ${code[0] || '*'}**${code.slice(-1)}`);
            await cdp.eval(`(()=>{
              const set=(inp,val)=>{const s=Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype,'value').set;s.call(inp,val);inp.dispatchEvent(new Event('input',{bubbles:true}));inp.dispatchEvent(new Event('change',{bubbles:true}))};
              const is=[...document.querySelectorAll('input.uni-input-input')];
              set(is[0],${JSON.stringify(acc.zjh)});set(is[1],${JSON.stringify(acc.mm)});set(is[2],${JSON.stringify(code)});
              if(!window.__cbTicked){const cb=document.querySelector('.uni-checkbox-input');if(cb){cb.click();window.__cbTicked=true}}
              const btn=[...document.querySelectorAll('uni-button')].find(e=>e.innerText.includes('登录'));if(btn)btn.click();
              return 'ok';
            })()`);
            for (let i = 0; i < 10; i++) {
              await sleepFn(800);
              const r = await cdp.eval('JSON.stringify((()=>({url:location.href,token:localStorage.getItem("xgUniToken")||"",tail:document.body.innerText.slice(-80)}))())');
              const o = JSON.parse(r?.result?.result?.value || '{}');
              if (o.token) {
                const info = await schoolApi.whoami(o.token);
                if (info && info.xh === acc.zjh) {
                  subTokens.set(acc.zjh, o.token);
                  saveSubTokens();
                  return info;
                }
                if (info) break;
              }
              if (/验证码|密码|账号|勾选|失败|错误/.test(o.tail || '') && i >= 4) break;
            }
            // 使用一致筛选器点击刷新验证码图片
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
        storage.log('子账号登录出错(' + mode + '):', e.message);
      }
      headless = false;
    }
    return null;
  }

  async function ensureSubAccountTokens() {
    const list = (storage.cfg.accounts || []).filter((a) => a.enabled !== false);
    if (!list.length) return 0;
    storage.log(`准备 ${list.length} 个子账号登录态...`);
    let ok = 0;
    for (const acc of list) {
      if (getGrabActive() > 0) {
        storage.log(`⏳ 抢报运行中, 跳过子账号 ${acc.zjh} 登录(巡检稍后重试)`);
        continue;
      }
      const now = Date.now() + getClockOffset();
      const soon = [...getScheduledGrabs().values()].some((e) => {
        const t = parseCn(e.act?.bmkssj);
        return t && t > now && t - now < 300_000;
      });
      if (soon) {
        storage.log(`⏳ 5 分钟内有预约抢报, 跳过子账号 ${acc.zjh} 登录`);
        continue;
      }
      const tk = subTokens.get(acc.zjh) || '';
      if (await schoolApi.whoami(tk)) {
        ok += 1;
        continue;
      }
      const info = await loginSubAccount(acc).catch(() => null);
      if (info) ok += 1;
      else storage.log(`⚠️ 子账号 ${acc.zjh} 登录失败, 抢报时将显式标注为「未参与」`);
    }
    storage.log(`子账号就绪: ${ok}/${list.length}`);
    return ok;
  }

  return {
    subTokens,
    saveSubTokens,
    getAcctCache: () => acctCache,
    invalidateAcctCache: () => { acctCache = { ts: 0, accts: null }; },
    buildAcctCache,
    loginSubAccount,
    ensureSubAccountTokens,
    filterSubAccountsForActivity,
  };
}
