#!/usr/bin/env node
/**
 * 元小元 · 本地控制台薄装配入口
 *  - 后端职责已拆分至 src/core、src/school、src/engine、src/integrations、src/browser、src/server
 *  - 桌面端与手机端静态页面已抽离至 public/index.html 与 public/phone.html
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

const pushService = createPushService({ storage, schoolApi, port: PORT, appDir: __dirname });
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
    runStuLoginFlow: cdpManager.runStuLoginFlow,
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
const HTML = fs.readFileSync(path.join(__dirname, 'public', 'index.html'), 'utf8');
const PHONE_HTML = fs.readFileSync(path.join(__dirname, 'public', 'phone.html'), 'utf8');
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

