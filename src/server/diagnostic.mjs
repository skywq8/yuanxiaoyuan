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
