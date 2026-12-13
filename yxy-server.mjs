#!/usr/bin/env node
/**
 * 元小元 · 本地控制台薄装配入口（Phase 1 模块化版）
 *  - 后端职责已拆分至 src/core、src/school、src/engine、src/integrations、src/browser、src/server
 *  - 本文件暂保留内联桌面 HTML 与手机 PHONE_HTML（留待 Phase 2 抽离至 public/）
 *  - 启动时执行独立数据目录解析与旧根目录兼容迁移
 */
import fs from 'fs';
import path from 'path';
import { spawn } from 'child_process';
import { fileURLToPath } from 'url';

import { resolveDataDir, migrateLegacyData } from './src/core/paths.mjs';
import { createStorage, PORT } from './src/core/storage.mjs';
import { getClockOffset } from './src/core/clock.mjs';
import { createSchoolApi } from './src/school/api.mjs';
import { createAccountsManager } from './src/school/accounts.mjs';
import { createGrabEngine } from './src/engine/grab.mjs';
import { createMonitor } from './src/engine/monitor.mjs';
import { createPushService } from './src/integrations/push.mjs';
import { createFeishuBot } from './src/integrations/feishu-bot.mjs';
import { createOcrClient } from './src/integrations/ocr.mjs';
import { createCdpManager } from './src/browser/cdp.mjs';
import { createIdaasUrpService } from './src/browser/idaas-urp.mjs';
import { createHttpServer } from './src/server/routes.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const dataDir = resolveDataDir({ cwd: __dirname });
migrateLegacyData({ legacyDir: __dirname, dataDir, logFn: (...a) => console.log(...a) });

const storage = createStorage({ dataDir });
const RUNLOCK = storage.files.runLock;

// 全局未捕获异常守卫（长期挂机不崩溃）
process.on('uncaughtException', (e) => storage.log('⚠️ 未捕获异常(已忽略):', String((e && e.stack) || e).slice(0, 300)));
process.on('unhandledRejection', (e) => storage.log('⚠️ 未处理的Promise异常(已忽略):', String((e && e.stack) || e).slice(0, 300)));

if (typeof WebSocket === 'undefined') {
  storage.log('⛔⚠️ 当前 Node ' + process.versions.node + ' 没有内置 WebSocket — 统一认证自动登录/课表功能不可用!');
} else {
  storage.log('✅ Node ' + process.versions.node + ' | WebSocket 可用');
}

const ocrClient = createOcrClient({ appDir: __dirname, logFn: storage.log });
const schoolApi = createSchoolApi({ tokenFn: storage.getToken, getClockOffset });
const cdpManager = createCdpManager({ storage, schoolApi, ocrClient });
const idaasUrp = createIdaasUrpService({ storage, cdpManager, ocrClient });

let monitorRef = null;
let grabEngineRef = null;

const pushService = createPushService({ storage, schoolApi, port: PORT });
const accountsManager = createAccountsManager({
  storage,
  schoolApi,
  getClockOffset,
  getGrabActive: () => (grabEngineRef ? grabEngineRef.getGrabActive() : 0),
  getScheduledGrabs: () => (monitorRef ? monitorRef.scheduledGrabs : new Map()),
  withLoginFlow: cdpManager.withLoginFlow,
  cdpDeps: {
    ensureCdpBrowser: cdpManager.ensureCdpBrowser,
    cdpTargets: cdpManager.cdpTargets,
    cdpConnect: cdpManager.cdpConnect,
  },
  ocrFn: ocrClient.ocr,
  cdpPort: cdpManager.cdpPort,
});

const grabEngine = createGrabEngine({
  storage,
  schoolApi,
  accountsManager,
  getClockOffset,
  isLoginBusy: cdpManager.isLoginBusy,
  pushFn: pushService.push,
});
grabEngineRef = grabEngine;

const monitor = createMonitor({
  storage,
  schoolApi,
  grabEngine,
  accountsManager,
  getClockOffset,
  pushFn: pushService.push,
});
monitorRef = monitor;

const feishuBot = createFeishuBot({
  storage,
  monitor,
  grabEngine,
  schoolApi,
  onSmsCode: idaasUrp.submitSmsCode,
});

let phoneServiceRef = null;
function gracefulShutdown() {
  try { monitor.stopMonitor(); } catch { /* ignore */ }
  try { grabEngine.stopAllBackflow(); } catch { /* ignore */ }
  try { pushService.stopQrPush(); } catch { /* ignore */ }
  try { feishuBot.stopFeishuBot(); } catch { /* ignore */ }
  try { if (phoneServiceRef) phoneServiceRef.phoneStop('程序退出'); } catch { /* ignore */ }
  try { cdpManager.closeBrowserChild(); } catch { /* ignore */ }
  try {
    if (fs.existsSync(RUNLOCK) && fs.readFileSync(RUNLOCK, 'utf8').trim() === String(process.pid)) {
      fs.unlinkSync(RUNLOCK);
    }
  } catch { /* ignore */ }
  process.exit(0);
}

process.on('SIGINT', gracefulShutdown);
process.on('exit', () => {
  try {
    if (fs.existsSync(RUNLOCK) && fs.readFileSync(RUNLOCK, 'utf8').trim() === String(process.pid)) {
      fs.unlinkSync(RUNLOCK);
    }
  } catch { /* ignore */ }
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
const { server, phoneService } = createHttpServer({
  appDir: __dirname,
  htmlDesktop: HTML,
  htmlMobile: PHONE_HTML,
  port: PORT,
  deps: {
    storage,
    schoolApi,
    accountsManager,
    grabEngine,
    monitor,
    pushService,
    feishuBot,
    ocrClient,
    cdpManager,
    idaasUrp,
    onShutdown: gracefulShutdown,
  },
});
phoneServiceRef = phoneService;

server.on('error', (e) => {
  if (e.code === 'EADDRINUSE') {
    storage.log('检测到 8899 端口已被占用 — 已有一份控制台在运行, 正在唤回已有窗口');
    try { spawn('cmd', ['/c', 'start', '', `http://localhost:${PORT}`], { windowsHide: true }); } catch { /* ignore */ }
    setTimeout(() => process.exit(0), 800);
    return;
  }
  storage.log('HTTP 服务出错: ' + (e.message || e));
});

server.listen(PORT, '127.0.0.1', () => {
  ocrClient.ensureOcrSidecar('启动自检');
  const prevCrashed = fs.existsSync(RUNLOCK);
  try { fs.writeFileSync(RUNLOCK, String(process.pid)); } catch { /* ignore */ }
  storage.log(`元小元控制台已启动: http://localhost:${PORT} (仅本机 127.0.0.1 可访问)`);
  storage.log(`数据目录: ${dataDir}`);
  monitor.refreshActivities().catch(() => {});
  pushService.scheduleQrPush();
  feishuBot.startFeishuBot();
  (async () => {
    if (!(await schoolApi.whoami())) {
      storage.log('当前无有效登录态, 尝试全自动登录...');
      try {
        await cdpManager.autoLogin();
        await monitor.refreshActivities();
      } catch (e) {
        storage.log('自动登录失败:', e.message, '— 可在网页里点「一键重新登录」重试');
      }
    }
    if (prevCrashed) {
      storage.log('🛡️ 检测到上次运行异常退出(运行锁未清理), 本轮已自动恢复');
      storage.addHistory('sys', '🛡️ 上次异常退出, 已自动恢复运行');
      await pushService.push('🛡️ 服务已自动恢复', '**检测到上次异常退出**, 服务已重新上线。').catch(() => {});
    }
  })();
});
