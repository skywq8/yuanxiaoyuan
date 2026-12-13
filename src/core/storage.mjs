/**
 * 存储、日志、配置与持久化状态管理（路径统一来自 src/core/paths.mjs）
 * 严格保持不依赖 src/school、src/engine、src/integrations、src/browser、src/server
 */
import fs from 'fs';
import { getDataFiles, resolveDataDir } from './paths.mjs';
import { DPAPI_PREFIX, decryptSecret, encryptSecret, stripTags } from './security.mjs';

export const PORT = 8899;
export const MASK = '••••••';
export const isMask = (v) => v === MASK;

export const DEFAULT_CFG = {
  webhookType: 'wecom',
  webhookUrl: '',
  secret: '',
  atAll: false,
  pollIntervalSec: 30,
  preNotifyMinutes: [10, 1],
  preAtAll: false,
  autoGrabAll: true,
  autoGrab: [],
  grabTypes: [],
  blockKeywords: [],
  grabIntervalMs: 200,
  grabDurationSec: 180,
  grabBurst: 3,
  grabDirtyShots: 6,
  grabEarlyMs: 2000,
  chaseWindowMin: 2,
  feishuAppId: '',
  feishuAppSecret: '',
  dailyBrief: true,
  activityReminderMin: 30,
  pushNewMsg: true,
  notifyTimes: ['12:00', '20:00'],
  idaasUser: '',
  idaasPwd: '',
  accounts: [],
  feishuAllowUsers: [],
  backflowProbeMin: 2,
  backflowProbeSec: 15,
  conflictWarn: true,
  autoTune: true,
  qrPushTimes: [],
  termStart: '2026-08-31',
  xkCourses: [],
  // Phase 2：进阶模式与重动效默认关闭，二课目标由用户按学期自填
  advancedMode: false,
  showCine: false,
  showModwall: false,
  creditGoals: {},
};

export function maskCfg(c) {
  const o = { ...c };
  for (const k of ['idaasPwd', 'feishuAppSecret', 'secret']) {
    if (o[k]) o[k] = MASK;
  }
  if (Array.isArray(o.accounts)) {
    o.accounts = o.accounts.map((a) => ({ ...a, mm: a.mm ? MASK : '' }));
  }
  return o;
}

export const readText = (f, d = '') => (fs.existsSync(f) ? fs.readFileSync(f, 'utf8').trim() : d);

export const readJson = (f, d) => {
  try {
    return JSON.parse(fs.readFileSync(f, 'utf8'));
  } catch {
    return d;
  }
};

export function lanUrl(port = PORT) {
  // 服务只绑 127.0.0.1 回环，控制台地址统一回环
  return `http://localhost:${port}`;
}

/**
 * 创建存储与日志上下文容器（避免模块间裸导出可重新赋值的 let 变量）
 */
export function createStorage(opts = {}) {
  const dataDir = opts.dataDir || resolveDataDir();
  const files = getDataFiles(dataDir);
  try {
    fs.mkdirSync(dataDir, { recursive: true });
  } catch { /* ignore */ }

  const logs = [];
  function log(...a) {
    const line = `[${new Date().toTimeString().slice(0, 8)}] ${a.join(' ')}`;
    try {
      logs.push(line);
      if (logs.length > 500) logs.shift();
    } catch { /* 初始化前调用也不崩 */ }
    console.log(line);
  }

  function grabLog(...a) {
    try {
      if (fs.existsSync(files.grabLog) && fs.statSync(files.grabLog).size > 1_000_000) {
        fs.renameSync(files.grabLog, files.grabLog + '.old');
      }
      fs.appendFileSync(files.grabLog, `[${new Date().toISOString().slice(11, 23)}] ${a.join(' ')}\n`);
    } catch { /* ignore */ }
  }

  // 历史记录（保留最近 200 条）
  let history = [];
  try {
    if (fs.existsSync(files.history)) {
      history = fs.readFileSync(files.history, 'utf8')
        .split('\n')
        .filter(Boolean)
        .map((l) => {
          try {
            const o = JSON.parse(l);
            if (o && !o.date) {
              const dt = new Date(o.ts);
              if (!Number.isNaN(dt.getTime())) {
                o.date = dt.toISOString().slice(0, 10);
                o.ts = dt.toTimeString().slice(0, 8);
              }
            }
            return o;
          } catch {
            return null;
          }
        })
        .filter(Boolean)
        .slice(-200);
    }
  } catch { /* ignore */ }

  function addHistory(type, text) {
    history.push({
      ts: new Date().toTimeString().slice(0, 8),
      date: new Date().toISOString().slice(0, 10),
      type,
      text: stripTags(text),
    });
    if (history.length > 200) history = history.slice(-200);
    try {
      fs.appendFileSync(files.history, JSON.stringify({ ts: new Date().toISOString(), type, text }) + '\n');
    } catch { /* ignore */ }
  }

  // 配置载入即解密；saveCfg 落盘前重新 DPAPI 加密
  const cfg = { ...DEFAULT_CFG, ...readJson(files.config, {}) };
  cfg.idaasPwd = decryptSecret(cfg.idaasPwd, log);
  if (Array.isArray(cfg.accounts)) {
    cfg.accounts = cfg.accounts.map((a) => ({ ...a, mm: decryptSecret(a.mm, log) }));
  }

  // 一次性迁移：旧版明文 yxy-account.json 启动时重加密写回
  try {
    const legacyAcc = readJson(files.account, null);
    if (legacyAcc && typeof legacyAcc.mm === 'string' && legacyAcc.mm && !legacyAcc.mm.startsWith(DPAPI_PREFIX)) {
      fs.writeFileSync(files.account, JSON.stringify({ zjh: legacyAcc.zjh, mm: encryptSecret(legacyAcc.mm, log) }, null, 2));
      log('🔒 账号文件已迁移为 DPAPI 加密存储 (旧版明文已消除)');
    }
  } catch { /* ignore */ }

  function saveCfg() {
    const out = {
      ...cfg,
      idaasPwd: encryptSecret(cfg.idaasPwd, log),
      accounts: (cfg.accounts || []).map((a) => ({ ...a, mm: encryptSecret(a.mm, log) })),
    };
    fs.writeFileSync(files.config, JSON.stringify(out, null, 2));
  }

  function loadCfg() {
    const disk = readJson(files.config, {});
    Object.assign(cfg, DEFAULT_CFG, disk);
    cfg.idaasPwd = decryptSecret(cfg.idaasPwd, log);
    if (Array.isArray(cfg.accounts)) {
      cfg.accounts = cfg.accounts.map((a) => ({ ...a, mm: decryptSecret(a.mm, log) }));
    }
    return cfg;
  }

  // fullSet（已满活动集合）持久化
  const fullSet = new Set(Array.isArray(readJson(files.fullset, [])) ? readJson(files.fullset, []) : []);
  function saveFullSet() {
    try {
      fs.writeFileSync(files.fullset, JSON.stringify([...fullSet].slice(-500)));
    } catch { /* ignore */ }
  }

  // msgDetailCache（学校消息详情缓存）持久化
  const msgDetailCache = new Map(Object.entries(readJson(files.msgdetail, {})));
  function saveMsgDetail() {
    try {
      fs.writeFileSync(files.msgdetail, JSON.stringify(Object.fromEntries(msgDetailCache)));
    } catch { /* ignore */ }
  }

  const getToken = () => readText(files.token, '');
  const setToken = (tk) => fs.writeFileSync(files.token, String(tk || '').trim());

  return {
    dataDir,
    files,
    logs,
    log,
    grabLog,
    getHistory: () => history,
    addHistory,
    cfg,
    saveCfg,
    loadCfg,
    maskCfg: () => maskCfg(cfg),
    fullSet,
    saveFullSet,
    msgDetailCache,
    saveMsgDetail,
    getToken,
    setToken,
    readText,
    readJson,
  };
}
