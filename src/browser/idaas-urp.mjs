/**
 * 统一认证（IDAAS）、教务（URP）会话复用与选课抓包 Hook 状态管理
 * 已从原版 yxy-server.mjs 无损还原：自动填表 + OCR 验证码 + 6 位短信认证 + URP 域校验与 SSO 续登
 */
export const IDAAS_LOGIN_URL = 'https://idaas.webvpn.tjise.edu.cn/frontend/login#/login';
export const URP_TAB = 'surp-443.webvpn.tjise.edu.cn';
export const XK_HOOK_JS = `(()=>{const K='__xkLogs',S=window.sessionStorage;const get=()=>{try{return JSON.parse(S.getItem(K)||'[]')}catch(e){return []}};const add=x=>{try{const a=get();a.push(x);S.setItem(K,JSON.stringify(a.slice(-40)))}catch(e){}};if(window.__xkHooked)return 1;window.__xkHooked=1;const oo=XMLHttpRequest.prototype.open,os=XMLHttpRequest.prototype.send,of=window.fetch;XMLHttpRequest.prototype.open=function(m,u){this.__u=u;this.__m=m;return oo.apply(this,arguments)};XMLHttpRequest.prototype.send=function(b){try{const u=this.__u||'';if(/courseSelect|xsxk/i.test(u)&&!/\\.(js|css|png)/.test(u)&&!(/^GET$/i.test(this.__m||'GET')&&/courseSelect\\/courseSelect\\/index/.test(u)))add({via:'xhr',m:this.__m||'GET',u:String(u).slice(0,220),b:String(b||'').slice(0,500)})}catch(e){}return os.apply(this,arguments)};window.fetch=function(u,o){try{const url=typeof u==='string'?u:(u&&u.url)||'';const m=((o&&o.method)||'GET').toUpperCase();const b=(o&&o.body)||'';if(/courseSelect|xsxk/i.test(url)&&!/\\.(js|css|png)/.test(url)&&!(m==='GET'&&/courseSelect\\/courseSelect\\/index/.test(url)))add({via:'fetch',m,u:String(url).slice(0,220),b:String(b).slice(0,500)})}catch(e){}return of.apply(this,arguments)};return 2})()`;
export const XK_READ_JS = `JSON.stringify((()=>{try{return JSON.parse(sessionStorage.getItem('__xkLogs')||'[]')}catch(e){return []}})().slice(-30))`;

const defaultSleep = (ms) => new Promise((r) => setTimeout(r, ms));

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

function urpTimetableExpr(week, fbWeek) {
  return `(async()=>{
    try{
      let cur=null;
      for(let i=0;i<6&&!cur;i++){ cur=(document.body.innerText.match(/第(\\d+)周/)||[])[1]; if(!cur) await new Promise(r=>setTimeout(r,500)); }
      const fb=${fbWeek ? JSON.stringify(String(fbWeek)) : 'null'};
      const w=${week ? JSON.stringify(String(week)) : 'cur||fb||"1"'};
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

function maskCap(cap) {
  if (!cap) return '无';
  return cap.length <= 2 ? '*'.repeat(cap.length) : `${cap[0]}${'*'.repeat(Math.max(1, cap.length - 2))}${cap.slice(-1)}`;
}

/**
 * 创建统一认证与教务选课服务
 */
export function createIdaasUrpService({
  storage,
  cdpManager,
  ocrClient = null,
  pushFn = async () => {},
  sleepFn = defaultSleep,
} = {}) {
  let smsPending = false;
  let smsResolve = null;
  let idaasBusy = false;
  let idaasSmsCooldownUntil = 0;
  let headedModeUntil = 0;
  let lastUrpWeek = 0;
  let lastUrpWeekAt = 0;
  let xkCaptureOn = false;
  let xkHookTs = 0;

  async function evalVal(cdp, expr) {
    const res = await cdp.eval(expr);
    const ex = res?.result?.exceptionDetails;
    if (ex) throw new Error(ex.exception?.description || ex.text || '页面脚本出错');
    return res?.result?.result?.value;
  }

  async function evalOnTarget(target, expr) {
    const cdp = await cdpManager.cdpConnect(target.webSocketDebuggerUrl);
    try {
      return await evalVal(cdp, expr);
    } finally {
      cdp.close();
    }
  }

  function submitSmsCode(code) {
    const clean = String(code || '').replace(/\D/g, '').slice(0, 6);
    if (!clean || !smsResolve) return false;
    const fn = smsResolve;
    smsResolve = null;
    smsPending = false;
    fn(clean);
    return true;
  }

  async function waitForSmsCode(timeoutMs = 300_000) {
    smsPending = true;
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        if (smsResolve === resolve) {
          smsResolve = null;
          smsPending = false;
          resolve('');
        }
      }, timeoutMs);
      smsResolve = (code) => {
        clearTimeout(timer);
        resolve(code);
      };
    });
  }

  async function reopenUrp() {
    const findUrp = async () => {
      const ts = (await cdpManager.cdpTargets()) || [];
      return ts.find((x) => x.type === 'page' && String(x.url).includes(URP_TAB));
    };
    try {
      const cur0 = await findUrp();
      if (cur0) {
        try { await evalOnTarget(cur0, `location.href='https://${URP_TAB}/index'`); } catch { /* 导航中断预期内 */ }
      } else {
        await fetch(`http://127.0.0.1:${cdpManager.cdpPort}/json/new?` + encodeURIComponent(`https://${URP_TAB}/index`), { method: 'PUT' }).catch(() => {});
      }
      for (let i = 0; i < 6; i++) {
        await sleepFn(2000);
        const cur = await findUrp();
        if (cur && !/\/login|sso\/login|cas\/login/i.test(cur.url)) {
          storage.log('🔗 URP 会话已续上 (SSO 自动跳转完成)');
          return true;
        }
      }
      storage.log('🔗 URP 直连落到登录页, 改走 idaas 门户 SSO…');
      const iT = ((await cdpManager.cdpTargets()) || []).find((x) => x.type === 'page' && String(x.url).includes('idaas.webvpn'));
      if (!iT) { storage.log('⚠️ idaas 门户页签不在, SSO 续登跳过'); return false; }
      const ssoRaw = await evalOnTarget(iT, `JSON.stringify((()=>{const a=[...document.querySelectorAll('a')].find(x=>x.offsetParent!==null&&/综合教务|教务系统/.test(x.innerText||''));return a?a.href:''})())`);
      const href = JSON.parse(ssoRaw || '""');
      if (!href) { storage.log('⚠️ idaas 门户未找到「综合教务」入口, SSO 续登跳过'); return false; }
      const uT = await findUrp();
      if (uT) {
        try { await evalOnTarget(uT, `location.href=${JSON.stringify(href)}`); } catch { /* 导航中断预期内 */ }
      } else {
        await fetch(`http://127.0.0.1:${cdpManager.cdpPort}/json/new?` + encodeURIComponent(href), { method: 'PUT' }).catch(() => {});
      }
      for (let i = 0; i < 15; i++) {
        await sleepFn(2000);
        const cur = await findUrp();
        if (cur && !/\/login/i.test(cur.url) && cur.url.includes(URP_TAB)) {
          storage.log('🔗 URP 会话已续上 (门户 SSO 完成)');
          return true;
        }
      }
      storage.log('⚠️ URP 门户 SSO 30s 未完成, 下次课表请求会再试');
    } catch { /* ignore */ }
    return false;
  }

  async function ensureUrpPage() {
    let tabs = await cdpManager.ensureCdpBrowser(cdpManager.cdpPort, true, false);
    if (!Array.isArray(tabs)) tabs = (await cdpManager.cdpTargets()) || [];
    let page = tabs.find((x) => x.type === 'page' && String(x.url).includes(URP_TAB));
    if (!page) {
      await fetch(`http://127.0.0.1:${cdpManager.cdpPort}/json/new?` + encodeURIComponent(`https://${URP_TAB}/index`), { method: 'PUT' }).catch(() => {});
      for (let i = 0; i < 8; i++) {
        await sleepFn(1000);
        tabs = (await cdpManager.cdpTargets()) || [];
        page = tabs.find((x) => x.type === 'page' && (String(x.url).includes(URP_TAB) || /idaas\.webvpn/.test(String(x.url))));
        if (page) break;
      }
    }
    if (!page) return { ok: false, error: '未找到教务系统页面，请先打开并登录统一认证' };
    if (/idaas\.webvpn|\/login|sso\/login|cas\/login/i.test(String(page.url))) {
      return { ok: false, needLogin: true, error: '统一认证会话已失效，请点「立即自动登录」重新认证' };
    }
    if (!String(page.url).includes(URP_TAB)) {
      return { ok: false, needLogin: true, error: '当前页签不在教务域名，已中止相对路径请求' };
    }
    return { ok: true, page };
  }

  async function idaasLogin({ headed = false } = {}) {
    if (headed) {
      headedModeUntil = Date.now() + 5 * 60_000;
      return cdpManager.withLoginFlow(async () => {
        try {
          await cdpManager.ensureCdpBrowser(cdpManager.cdpPort, false, true);
          await fetch(`http://127.0.0.1:${cdpManager.cdpPort}/json/new?` + encodeURIComponent(IDAAS_LOGIN_URL), { method: 'PUT' }).catch(() => {});
          return { ok: true, msg: '已打开可见浏览器供统一认证手动登录（5 分钟内暂停自动登录）' };
        } catch (e) {
          return { ok: false, error: e.message || String(e) };
        }
      });
    }
    if (idaasBusy) return { ok: false, error: '上一次统一认证登录仍在进行(等待短信验证码), 勿重复触发' };
    if (Date.now() < headedModeUntil) return { ok: false, error: '用户手动登录模式中(可见浏览器已弹出), 暂停自动登录' };
    if (Date.now() < idaasSmsCooldownUntil) {
      const leftMin = Math.ceil((idaasSmsCooldownUntil - Date.now()) / 60_000);
      return { ok: false, error: `统一认证短信通道冷却中，还剩 ${leftMin} 分钟；请用「可见浏览器手动登录」` };
    }
    if (!storage.cfg.idaasUser || !storage.cfg.idaasPwd) {
      return { ok: false, error: '未配置统一认证账号或密码' };
    }

    return cdpManager.withLoginFlow(async () => {
      idaasBusy = true;
      let t = null;
      try {
        let tabs = await cdpManager.ensureCdpBrowser(cdpManager.cdpPort, true, false);
        t = (tabs || []).find((x) => x.type === 'page' && String(x.url).includes('idaas.webvpn.tjise.edu.cn'));
        if (!t) {
          await fetch(`http://127.0.0.1:${cdpManager.cdpPort}/json/new?` + encodeURIComponent(IDAAS_LOGIN_URL), { method: 'PUT' }).catch(() => {});
          await sleepFn(5000);
          tabs = (await cdpManager.cdpTargets()) || [];
          t = tabs.find((x) => x.type === 'page' && String(x.url).includes('idaas.webvpn.tjise.edu.cn'));
        }
        if (!t) throw new Error('无法打开统一认证页面');

        for (let attempt = 1; attempt <= 3; attempt++) {
          let st = {};
          try {
            st = JSON.parse(await evalOnTarget(t, `JSON.stringify({url:location.href,txt:(document.body?.innerText||'').slice(0,300)})`));
          } catch { /* ignore */ }

          if (/enduser/.test(st.url || '') && !/账号登录/.test(st.txt || '')) {
            await sleepFn(3000);
            try { st = JSON.parse(await evalOnTarget(t, `JSON.stringify({url:location.href,txt:(document.body?.innerText||'').slice(0,300)})`)); } catch { /* ignore */ }
            if (/enduser/.test(st.url || '') && !/second\/auth/.test(st.url || '') && !/短信/.test(st.txt || '')) {
              return { ok: true, already: true };
            }
          }

          if (/短信认证码/.test(st.txt || '')) {
            storage.log('🔐 学校要求短信二次认证，等待验证码回传...');
            try { await evalOnTarget(t, `(()=>{const r=[...document.querySelectorAll('a,button,span,div')].find(e=>e.offsetParent!==null&&/重新发送/.test(e.innerText||''));if(r)r.click()})()`); } catch { /* ignore */ }
            pushFn('🔐 需要短信验证码', '**统一认证触发了短信二次认证**\n> 查看手机短信，把 6 位验证码回传至控制台或飞书群 (5 分钟内有效)').catch(() => {});
            const code = await waitForSmsCode(300_000);
            if (!code) {
              idaasSmsCooldownUntil = Date.now() + 30 * 60_000;
              storage.log('⏳ 短信验证码 5 分钟未收到，通道冷却 30 分钟');
              continue;
            }
            try {
              await evalOnTarget(t, `(async()=>{const set=(el,v)=>{const s=Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype,'value').set;s.call(el,v);el.dispatchEvent(new Event('input',{bubbles:true}));el.dispatchEvent(new Event('change',{bubbles:true}))};const fire=(el,type,key)=>el.dispatchEvent(new KeyboardEvent(type,{key,bubbles:true,cancelable:true}));const ins=[...document.querySelectorAll('input')].filter(i=>i.offsetParent!==null);const code=${JSON.stringify(code)};if(ins.length>=6){code.split('').forEach((ch,i)=>{if(ins[i])set(ins[i],ch)});const last=ins[5];fire(last,'keydown','Enter');fire(last,'keypress','Enter');fire(last,'keyup','Enter')}else if(ins.length){set(ins[0],code);fire(ins[0],'keydown','Enter');fire(ins[0],'keyup','Enter')}await new Promise(r=>setTimeout(r,800));const btns=[...document.querySelectorAll('button,a,span,div')].filter(b=>b.offsetParent!==null&&/登录|提交|确定/.test(b.innerText||'')&&!/重新发送/.test(b.innerText||''));if(btns.length)btns[btns.length-1].click();return 'filled'})()`);
            } catch { /* ignore */ }
            await sleepFn(5000);
            let after2 = {};
            try { after2 = JSON.parse(await evalOnTarget(t, `JSON.stringify({url:location.href,txt:(document.body?.innerText||'').slice(0,200)})`)); } catch { /* ignore */ }
            if (/enduser/.test(after2.url || '') || (/我的应用/.test(after2.txt || '') && !/短信/.test(after2.txt || ''))) {
              storage.log('✅ 短信二次认证成功，统一认证登录完成');
              storage.addHistory('login', '🔑 统一认证登录成功(含短信二次认证)');
              await reopenUrp();
              return { ok: true };
            }
            continue;
          }

          if (!/login/.test(st.url || '')) {
            try { await evalOnTarget(t, `location.href='${IDAAS_LOGIN_URL}'`); } catch { /* ignore */ }
            await sleepFn(4500);
          }

          let fill = {};
          try { fill = JSON.parse(await evalOnTarget(t, idaasFillExpr(storage.cfg.idaasUser, storage.cfg.idaasPwd))); } catch (e) { fill = { ok: false, error: e.message }; }
          if (fill.loggedIn) return { ok: true, already: true };
          if (!fill.ok) { storage.log('统一认证表单未就绪:', fill.error || ''); await sleepFn(2000); continue; }

          let cap = '';
          if (fill.capSrc && ocrClient?.ocr) {
            try {
              cap = (await ocrClient.ocr(Buffer.from(String(fill.capSrc).split(',')[1] || '', 'base64'))).toUpperCase();
            } catch (e) {
              storage.log('⚠️ 统一认证 OCR 异常:', e.message);
            }
          }
          storage.log(`统一认证自动登录 第${attempt}次 (验证码: ${maskCap(cap)})`);
          try { await evalOnTarget(t, idaasSubmitExpr(cap)); } catch { /* ignore */ }
          await sleepFn(4500);

          let after = {};
          try { after = JSON.parse(await evalOnTarget(t, `JSON.stringify({url:location.href,txt:(document.body?.innerText||'').slice(0,300)})`)); } catch { /* ignore */ }
          if (/enduser/.test(after.url || '') || (/我的应用/.test(after.txt || '') && !/请输入密码/.test(after.txt || ''))) {
            storage.log('✅ 统一认证自动登录成功');
            storage.addHistory('login', '🔑 统一认证自动登录成功(账号密码)');
            await reopenUrp();
            return { ok: true };
          }
        }
        return { ok: false, error: '自动登录失败(验证码可能识别错误)，请在可见浏览器手动登录一次' };
      } catch (e) {
        return { ok: false, error: e.message || String(e) };
      } finally {
        idaasBusy = false;
        smsResolve = null;
        smsPending = false;
      }
    });
  }

  async function fetchUrpCurrentWeek(cdp) {
    const val = await evalVal(cdp, `(async()=>{
      for(let i=0;i<6;i++){
        const m=(document.body?.innerText||'').match(/第\\s*(\\d+)\\s*周/);
        if(m)return Number(m[1]);
        await new Promise(r=>setTimeout(r,500));
      }
      return 0;
    })()`);
    return Number(val) || 0;
  }

  function computeFallbackWeek() {
    if (storage.cfg.termStart) {
      const t0 = new Date(storage.cfg.termStart).getTime();
      if (!Number.isNaN(t0)) {
        const w = Math.floor((Date.now() - t0) / (7 * 86400_000)) + 1;
        if (w >= 1 && w <= 30) return w;
      }
    }
    if (lastUrpWeek > 0 && lastUrpWeekAt > 0) {
      return lastUrpWeek + Math.floor((Date.now() - lastUrpWeekAt) / (7 * 86400_000));
    }
    return null;
  }

  async function fetchUrpProgress() {
    return cdpManager.withLoginFlow(async () => {
      try {
        const ensured = await ensureUrpPage();
        if (!ensured.ok) return ensured;
        const raw = await evalOnTarget(ensured.page, `(async()=>{
          const r = await fetch('/student/integratedQuery/planCompletion/index', { credentials: 'include' });
          if (!r.ok) return JSON.stringify({ ok: false, error: 'HTTP ' + r.status });
          const html = await r.text();
          if (/登录|统一身份认证/.test(html) && !/总学分|总门数/.test(html)) {
            return JSON.stringify({ ok: false, needLogin: true, error: '教务会话已失效，请重新登录' });
          }
          const num = (re) => { const m = html.match(re); return m ? parseFloat(m[1]) : null; };
          return JSON.stringify({
            ok: true,
            totalCourses: num(/([\\d.]+)\\s*总门数/),
            totalUnits: num(/([\\d.]+)\\s*总学分/),
            totalHours: num(/([\\d.]+)\\s*总学时/),
          });
        })()`);
        return JSON.parse(raw || '{"ok":false,"error":"解析失败"}');
      } catch (e) {
        return { ok: false, error: e.message || String(e) };
      }
    });
  }

  async function fetchUrpTimetable(week = 0) {
    return cdpManager.withLoginFlow(async () => {
      try {
        const ensured = await ensureUrpPage();
        if (!ensured.ok) return ensured;
        const fbWeek = week > 0 ? null : computeFallbackWeek();
        const raw = await evalOnTarget(ensured.page, urpTimetableExpr(week || null, fbWeek));
        const parsed = JSON.parse(raw || '{"ok":false,"error":"教务页面返回异常"}');
        if (parsed.ok && parsed.currentWeek) {
          lastUrpWeek = parsed.currentWeek;
          lastUrpWeekAt = Date.now();
        }
        return parsed;
      } catch (e) {
        return { ok: false, error: e.message || String(e) };
      }
    });
  }

  async function setXkCapture(on) {
    xkCaptureOn = Boolean(on);
    if (xkCaptureOn) {
      xkHookTs = Date.now();
      try {
        const targets = (await cdpManager.cdpTargets()) || [];
        const page = targets.find((x) => x.type === 'page' && /courseSelect|xsxk|surp-443/i.test(x.url));
        if (page) await evalOnTarget(page, XK_HOOK_JS);
      } catch { /* ignore */ }
    }
    return { ok: true, on: xkCaptureOn, hookTs: xkHookTs };
  }

  async function getXkStatus() {
    let logs = [];
    try {
      const targets = (await cdpManager.cdpTargets()) || [];
      const page = targets.find((x) => x.type === 'page' && /courseSelect|xsxk|surp-443/i.test(x.url));
      if (page) {
        const r = await evalOnTarget(page, XK_READ_JS);
        logs = JSON.parse(r || '[]');
      }
    } catch { /* ignore */ }
    return {
      ok: true,
      captureOn: xkCaptureOn,
      hookTs: xkHookTs,
      courses: storage.cfg.xkCourses || [],
      reqs: logs,
    };
  }

  async function getIdaasStatus() {
    let loggedIn = false;
    let url = '';
    try {
      const targets = (await cdpManager.cdpTargets()) || [];
      const page = targets.find((x) => x.type === 'page' && /idaas\.webvpn|surp-443/i.test(String(x.url)));
      if (page) {
        url = String(page.url || '');
        loggedIn = (/enduser/.test(url) && !/second\/auth/.test(url)) || url.includes(URP_TAB);
      }
    } catch { /* ignore */ }
    return {
      ok: true,
      configured: Boolean(storage.cfg.idaasUser && storage.cfg.idaasPwd),
      loggedIn,
      url,
      smsPending,
    };
  }

  async function openXkPage() {
    try {
      const targets = await cdpManager.ensureCdpBrowser(cdpManager.cdpPort, false, true);
      const page = targets.find((x) => x.type === 'page' && /courseSelect|xsxk/i.test(x.url));
      if (!page) {
        await fetch(`http://127.0.0.1:${cdpManager.cdpPort}/json/new?` + encodeURIComponent(`https://${URP_TAB}/student/courseSelect/courseSelect/index`), { method: 'PUT' }).catch(() => {});
      }
      return { ok: true };
    } catch (e) {
      return { ok: false, error: e.message || String(e) };
    }
  }

  async function fetchMsgFile(fileUrl) {
    const targets = await cdpManager.ensureCdpBrowser(cdpManager.cdpPort, true, false);
    const page = targets.find((x) => x.type === 'page' && /xg\.tjise\.edu\.cn/.test(x.url));
    if (!page) return { ok: false, error: '学工页面未就绪, 请先刷新一次学校消息' };
    const raw = await evalOnTarget(page, `(async()=>{
      const r = await fetch(${JSON.stringify(fileUrl)}, { credentials: 'include' });
      if (!r.ok) return JSON.stringify({ ok: false, error: 'HTTP ' + r.status });
      const bl = await r.blob();
      if (bl.size > 25 * 1024 * 1024) return JSON.stringify({ ok: false, error: '文件超过 25MB, 请到元小元 App 下载' });
      const b64 = await new Promise((res) => { const fr = new FileReader(); fr.onload = () => res(String(fr.result).split(',')[1] || ''); fr.readAsDataURL(bl); });
      return JSON.stringify({ ok: true, mime: bl.type || 'application/octet-stream', size: bl.size, b64 });
    })()`);
    return JSON.parse(raw || '{"ok":false,"error":"读取失败"}');
  }

  return {
    isSmsPending: () => smsPending,
    submitSmsCode,
    getIdaasStatus,
    idaasLogin,
    fetchUrpCurrentWeek,
    fetchUrpProgress,
    fetchUrpTimetable,
    openXkPage,
    fetchMsgFile,
    setXkCapture,
    getXkStatus,
  };
}
