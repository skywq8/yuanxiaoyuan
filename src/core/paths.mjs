/**
 * 独立数据目录解析与旧目录平滑迁移
 * - 优先使用环境变量 YXY_DATA_DIR
 * - portable 模式取 <cwd>/data；installed 模式取 <LOCALAPPDATA>/YuanXiaoYuan/data
 * - 迁移仅在目标缺失且源文件存在时复制，不覆盖、不删除源文件
 */
import fs from 'fs';
import os from 'os';
import path from 'path';

export const DATA_APP_NAME = 'YuanXiaoYuan';

const LEGACY_FILE_NAMES = [
  'yxy-token.txt',
  'yxy-token.bak',
  'yxy-account.json',
  'yxy-subtokens.json',
  'yxy-monitor.json',
  'yxy-monitor-state.json',
  'yxy-history.jsonl',
  'yxy-grabstats.jsonl',
  'yxy-msgdetail.json',
  'yxy-fullset.json',
  'yxy-xk-api.json',
  'grab-live.log',
];

/**
 * 解析数据目录路径
 * @param {object} [opts]
 * @param {NodeJS.ProcessEnv} [opts.env]
 * @param {string} [opts.cwd]
 * @param {'portable'|'installed'|'auto'} [opts.mode]
 * @param {string} [opts.platform]
 */
export function resolveDataDir({
  env = process.env,
  cwd = process.cwd(),
  mode = 'auto',
  platform = process.platform,
} = {}) {
  if (env?.YXY_DATA_DIR && String(env.YXY_DATA_DIR).trim()) {
    return String(env.YXY_DATA_DIR).trim();
  }
  const resolvedMode = mode === 'auto'
    ? (fs.existsSync(path.join(cwd, '.installed'))
      ? 'installed'
      : (fs.existsSync(path.join(cwd, '.portable')) || fs.existsSync(path.join(cwd, 'yxy-server.mjs')) ? 'portable' : 'installed'))
    : mode;

  if (resolvedMode === 'portable') {
    return path.join(cwd, 'data');
  }
  if (platform === 'win32') {
    const localAppData = env?.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
    return path.join(localAppData, DATA_APP_NAME, 'data');
  }
  const xdg = env?.XDG_DATA_HOME || path.join(os.homedir(), '.local', 'share');
  return path.join(xdg, DATA_APP_NAME, 'data');
}

/**
 * 返回独立数据目录下的全部运行时文件路径映射
 * @param {string} dataDir
 */
export function getDataFiles(dataDir) {
  return {
    dataDir,
    token: path.join(dataDir, 'yxy-token.txt'),
    tokenBak: path.join(dataDir, 'yxy-token.bak'),
    account: path.join(dataDir, 'yxy-account.json'),
    config: path.join(dataDir, 'yxy-monitor.json'),
    state: path.join(dataDir, 'yxy-monitor-state.json'),
    history: path.join(dataDir, 'yxy-history.jsonl'),
    grabstats: path.join(dataDir, 'yxy-grabstats.jsonl'),
    msgdetail: path.join(dataDir, 'yxy-msgdetail.json'),
    fullset: path.join(dataDir, 'yxy-fullset.json'),
    subtokens: path.join(dataDir, 'yxy-subtokens.json'),
    xkApi: path.join(dataDir, 'yxy-xk-api.json'),
    profile: path.join(dataDir, '.chrome-profile'),
    grabLog: path.join(dataDir, 'grab-live.log'),
    runLock: path.join(dataDir, '.yxy-running'),
    watchdogLock: path.join(dataDir, '.yxy-watchdog'),
  };
}

/**
 * 将旧根目录下的运行时文件平滑复制迁移到独立数据目录
 * 规则：仅当目标不存在且源文件存在时复制，不覆盖已有数据、不删除源文件
 * @param {object} opts
 * @param {string} opts.legacyDir
 * @param {string} opts.dataDir
 * @param {Function} [opts.logFn]
 * @returns {string[]} 本次迁移的文件名列表
 */
export function migrateLegacyData({ legacyDir, dataDir, logFn = () => {} } = {}) {
  const migrated = [];
  if (!legacyDir || !dataDir) return migrated;
  if (path.resolve(legacyDir) === path.resolve(dataDir)) return migrated;
  if (!fs.existsSync(legacyDir)) return migrated;

  try {
    fs.mkdirSync(dataDir, { recursive: true });
  } catch (err) {
    logFn('⚠️ 创建数据目录失败:', err.message);
    return migrated;
  }

  for (const name of LEGACY_FILE_NAMES) {
    const src = path.join(legacyDir, name);
    const dst = path.join(dataDir, name);
    if (!fs.existsSync(src) || fs.existsSync(dst)) continue;
    try {
      fs.copyFileSync(src, dst);
      migrated.push(name);
    } catch (err) {
      logFn(`⚠️ 迁移文件失败 ${name}:`, err.message);
    }
  }

  if (migrated.length) {
    logFn(`📦 已从旧目录平滑迁移 ${migrated.length} 个数据文件至 ${dataDir}`);
  }
  return migrated;
}
