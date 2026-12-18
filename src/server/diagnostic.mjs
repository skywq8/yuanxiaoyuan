/**
 * 脱敏诊断包构建器（仅限本机回环 /api/diagnostic/export 调用）
 * 严格剔除所有账号、密码、token、AppSecret、webhook URL 与敏感日志片段
 */

const SENSITIVE_CFG_KEYS = new Set([
  'webhookUrl',
  'secret',
  'idaasUser',
  'idaasPwd',
  'feishuAppId',
  'feishuAppSecret',
  'accounts',
]);

function collectLiterals(storage) {
  const out = [];
  const cfg = storage?.cfg || {};
  const push = (v) => {
    const s = String(v || '').trim();
    if (s.length >= 4) out.push(s);
  };
  try { push(storage?.getToken?.()); } catch { /* ignore */ }
  for (const k of ['webhookUrl', 'secret', 'idaasUser', 'idaasPwd', 'feishuAppId', 'feishuAppSecret']) {
    push(cfg[k]);
  }
  if (Array.isArray(cfg.accounts)) {
    for (const a of cfg.accounts) {
      push(a?.zjh);
      push(a?.mm);
    }
  }
  // 长串优先替换，避免部分匹配残留
  return [...new Set(out)].sort((a, b) => b.length - a.length);
}

function redactLogLine(line, literals) {
  let s = String(line || '');
  for (const lit of literals) {
    if (s.includes(lit)) s = s.split(lit).join('[REDACTED]');
  }
  return s
    .replace(/(Bearer\s+)[A-Za-z0-9._-]+/gi, '$1[REDACTED]')
    .replace(/((?:token|access_token|password|pwd|secret|app_secret|authorization)\s*[:=]\s*)[^\s&,;"']+/gi, '$1[REDACTED]')
    .replace(/https?:\/\/[^\s"'<>]+(?:webhook|robot|oapi\.dingtalk|qyapi\.weixin|open\.feishu)[^\s"'<>]*/gi, '[REDACTED_URL]');
}

/**
 * 构建脱敏诊断包对象
 */
export function buildDiagnosticBundle({
  storage,
  monitor = null,
  clockOffset = 0,
  clockCalibratedAt = 0,
  routeCount = 0,
  appVersion = 'phase2',
} = {}) {
  const cfg = storage?.cfg || {};
  const safeConfig = {};
  for (const [k, v] of Object.entries(cfg)) {
    if (SENSITIVE_CFG_KEYS.has(k)) continue;
    safeConfig[k] = v;
  }
  safeConfig.accountsCount = Array.isArray(cfg.accounts) ? cfg.accounts.length : 0;

  const literals = collectLiterals(storage);
  const rawLogs = Array.isArray(storage?.logs) ? storage.logs.slice(-150) : [];
  const recentLogs = rawLogs.map((line) => redactLogLine(line, literals));

  const monitorState = typeof monitor?.getMonitorState === 'function'
    ? monitor.getMonitorState()
    : {
      running: Boolean(monitor?.isRunning?.()),
      known: 0,
      scheduled: monitor?.scheduledGrabs?.size || 0,
    };

  return {
    generatedAt: new Date().toISOString(),
    appVersion,
    redacted: true,
    runtime: {
      node: process.versions.node,
      platform: process.platform,
      arch: process.arch,
      uptimeSec: Math.round(process.uptime()),
    },
    clock: {
      offsetMs: clockOffset,
      calibratedAt: clockCalibratedAt,
    },
    monitorState,
    routeCount,
    safeConfig,
    recentLogs,
  };
}

/**
 * 构建开抢前自检结果（对齐前端 public/index.html precheck() 字段契约）
 */
export async function buildPrecheck({
  storage,
  schoolApi,
  monitor,
  ocrClient,
  clockOffset = 0,
  clockCalibratedAt = 0,
  stripTagsFn = (s) => String(s || ''),
} = {}) {
  const user = await schoolApi.whoami();
  const ocrOk = await ocrClient.hasOcr();
  const schList = typeof monitor.buildScheduledList === 'function' ? monitor.buildScheduledList() : [];
  const now = Date.now() + clockOffset;
  const upcoming = schList
    .map((a) => ({ a, t: new Date(String(a.bmkssj || '').replace(' ', 'T')).getTime() }))
    .filter((x) => Number.isFinite(x.t) && x.t > now)
    .sort((x, y) => x.t - y.t);
  const nextGrab = upcoming.length
    ? { time: upcoming[0].a.bmkssj, left: Math.max(0, Math.round((upcoming[0].t - now) / 60_000)) }
    : null;
  const checks = [
    { name: '登录态', ok: Boolean(user), info: user ? `${user.xh} ${stripTagsFn(user.xm)}` : '未登录' },
    { name: '时钟校准', ok: clockCalibratedAt > 0, info: clockCalibratedAt ? `偏差 ${clockOffset > 0 ? '+' : ''}${clockOffset}ms` : '未校准' },
    { name: 'OCR 验证码', ok: ocrOk, info: ocrOk ? '就绪' : '不可用' },
    { name: '监控状态', ok: monitor.isRunning(), info: monitor.isRunning() ? `运行中 · 预约 ${schList.length} 场` : '未启动' },
    { name: '推送通道', ok: Boolean(storage.cfg.webhookUrl), info: storage.cfg.webhookUrl ? storage.cfg.webhookType : '未配置' },
  ];
  return {
    ok: true,
    checks,
    allOk: checks.every((c) => c.ok),
    nextGrab,
    sleepWarn: nextGrab ? '请保持电脑唤醒且不要合盖休眠，避免错过开抢窗口' : '',
  };
}

/**
 * 构建系统仪表盘数据（对齐前端 public/index.html loadSys() 字段契约）
 */
export async function buildSysinfo({
  fsModule,
  storage,
  monitor,
  grabEngine,
  feishuBot,
  ocrClient,
  phoneService,
  clockOffset = 0,
  clockCalibratedAt = 0,
} = {}) {
  const monState = typeof monitor.getMonitorState === 'function'
    ? monitor.getMonitorState()
    : { running: monitor.isRunning(), known: monitor.getActivities().length, scheduled: monitor.scheduledGrabs.size };
  const fsStatus = feishuBot.getStatus() || {};
  const ocrOk = await ocrClient.hasOcr().catch(() => false);
  const fileEntries = Object.entries(storage.files || {})
    .filter(([, p]) => typeof p === 'string')
    .map(([k, p]) => {
      let kb = 0;
      try { if (fsModule.existsSync(p)) kb = Math.max(1, Math.round(fsModule.statSync(p).size / 1024)); } catch { /* ignore */ }
      return { f: k, kb };
    });
  const rows = [];
  try {
    if (storage.files?.grabstats && fsModule.existsSync(storage.files.grabstats)) {
      for (const line of fsModule.readFileSync(storage.files.grabstats, 'utf8').split('\n').filter(Boolean).slice(-30)) {
        try { rows.push(JSON.parse(line)); } catch { /* ignore */ }
      }
    }
  } catch { /* ignore */ }
  const med = (arr) => {
    const s = arr.filter((x) => Number.isFinite(x)).sort((a, b) => a - b);
    return s.length ? s[Math.floor(s.length / 2)] : null;
  };
  const wins = rows.filter((x) => x.okN > 0).length;
  const watching = Object.values(grabEngine.grabStatus || {}).filter((x) => x && x.state === 'watch').length;
  return {
    ok: true,
    node: process.versions.node,
    platform: process.platform,
    dataDir: storage.dataDir,
    wsOk: typeof WebSocket !== 'undefined',
    memMb: Math.round(process.memoryUsage().rss / 1048576),
    uptimeMin: Math.round(process.uptime() / 60),
    uptimeSec: Math.round(process.uptime()),
    clock: { offsetMs: clockOffset, calibratedAt: clockCalibratedAt },
    ocr: ocrOk,
    monitor: { running: Boolean(monState.running), known: monState.known || 0, scheduled: monState.scheduled || 0 },
    backflow: { watching, probeSec: Number(storage.cfg.backflowProbeSec) || 0 },
    feishu: { started: Boolean(fsStatus.started), configured: Boolean(fsStatus.configured) },
    autoTune: { on: storage.cfg.autoTune !== false, intervalMs: Number(storage.cfg.grabIntervalMs) || 200 },
    phone: { on: phoneService.PHONE.on, pairing: Boolean(phoneService.PHONE.pairCode), restarts: phoneService.PHONE.restarts || 0 },
    files: fileEntries,
    grabAgg: {
      n: rows.length,
      winRate: rows.length ? Math.round((wins / rows.length) * 100) : null,
      medFirstHit: med(rows.map((x) => x.firstHitMs)),
      medLat: med(rows.map((x) => x.latP50)),
    },
    grabList: rows.slice().reverse().slice(0, 10),
  };
}
