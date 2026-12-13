/**
 * manifest.json SHA-256 校验更新引擎（零外部依赖）
 * 安全红线：
 *  - 任何写入前必须完成「路径穿越校验 + 全量摘要预校验」，任一文件失败立即抛错且不落盘
 *  - 落盘采用同目录临时文件 + rename，避免半写坏文件或断电留下残缺文件
 *  - 仅使用 node 内置 crypto/fs/path，禁止反向 import 上层模块
 */
import fs from 'fs';
import path from 'path';
import crypto from 'crypto';

const SHA256_HEX = /^[a-f0-9]{64}$/i;

function toPosix(p) {
  return String(p).replace(/\\/g, '/');
}

/**
 * 计算文件 SHA-256（小写十六进制）
 * @param {string} filePath
 * @returns {string}
 */
export function sha256File(filePath) {
  return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
}

/**
 * 语义化版本比较（按数字段，忽略 v 前缀与预发布后缀）
 * @param {string} a
 * @param {string} b
 * @returns {-1|0|1}
 */
export function compareSemver(a, b) {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  const len = Math.max(pa.length, pb.length);
  for (let i = 0; i < len; i++) {
    const x = pa[i] || 0;
    const y = pb[i] || 0;
    if (x !== y) return x < y ? -1 : 1;
  }
  return 0;
}

function parseSemver(version) {
  const core = String(version ?? '')
    .trim()
    .replace(/^v/i, '')
    .split(/[-+]/)[0];
  return core.split('.').map((seg) => {
    const n = Number.parseInt(seg, 10);
    return Number.isFinite(n) ? n : 0;
  });
}

/**
 * 校验文件摘要；文件缺失、摘要格式非法或内容不匹配均返回 false
 * @param {string} filePath
 * @param {string} expectedSha256
 * @returns {boolean}
 */
export function verifyFileDigest(filePath, expectedSha256) {
  const expected = String(expectedSha256 || '').trim().toLowerCase();
  if (!SHA256_HEX.test(expected)) return false;
  try {
    return sha256File(filePath) === expected;
  } catch {
    return false;
  }
}

/**
 * 生成 manifest 清单
 * @param {object} opts
 * @param {string} opts.version 发布版本号
 * @param {string[]} [opts.files] 待扫描的真实文件路径（自动计算 sha256/size）
 * @param {object[]} [opts.artifacts] 额外清单条目（需含 name + sha256 + size）
 * @param {string} [opts.releaseBaseUrl] 下载基地址（由环境变量注入，禁止硬编码私有仓库）
 */
export function buildManifest({ version, files = [], artifacts = [], releaseBaseUrl = '' } = {}) {
  const normalizedVersion = String(version || '').trim();
  if (!normalizedVersion) throw new Error('buildManifest 缺少 version');

  const entries = [];
  for (const file of files) {
    const abs = path.resolve(String(file));
    const stat = fs.statSync(abs);
    if (!stat.isFile()) throw new Error(`manifest 仅接受普通文件: ${file}`);
    const name = path.basename(abs);
    const rel = toPosix(path.relative(process.cwd(), abs)) || name;
    entries.push({ name, path: rel, sha256: sha256File(abs), size: stat.size });
  }
  for (const item of artifacts) {
    if (!item || !item.name) throw new Error('artifacts 条目必须包含 name');
    const digest = String(item.sha256 || '').trim().toLowerCase();
    if (!SHA256_HEX.test(digest)) throw new Error(`artifacts 条目 SHA-256 非法: ${item.name}`);
    entries.push({
      name: String(item.name),
      path: toPosix(item.path || item.name),
      sha256: digest,
      size: Number(item.size) || 0,
    });
  }
  if (entries.length === 0) throw new Error('manifest 至少需要一个文件或 artifact');

  return {
    version: normalizedVersion,
    generatedAt: new Date().toISOString(),
    releaseBaseUrl: String(releaseBaseUrl || ''),
    artifacts: entries,
  };
}

/**
 * 解析相对路径并确保其落在 rootDir 内，用于拦截 ../ 路径穿越与绝对路径
 */
function resolveInside(rootDir, relPath, label) {
  const resolved = path.resolve(rootDir, relPath);
  const rootWithSep = rootDir.endsWith(path.sep) ? rootDir : rootDir + path.sep;
  if (resolved !== rootDir && !resolved.startsWith(rootWithSep)) {
    throw new Error(`路径穿越被拒绝(${label}): ${relPath}`);
  }
  return resolved;
}

/**
 * 应用更新文件：先全量校验，再原子覆盖
 * @param {object} opts
 * @param {string} opts.stagingDir 已下载的暂存目录
 * @param {string} opts.targetDir 安装目录
 * @param {{path: string, sha256: string, size?: number}[]} opts.manifestFiles 清单中的文件条目
 * @returns {string[]} 实际更新的相对路径
 */
export function applyUpdateFiles({ stagingDir, targetDir, manifestFiles = [] } = {}) {
  if (!stagingDir || !targetDir) throw new Error('applyUpdateFiles 需要 stagingDir 与 targetDir');
  if (!Array.isArray(manifestFiles) || manifestFiles.length === 0) throw new Error('update manifest 为空');
  const stageRoot = path.resolve(stagingDir);
  const targetRoot = path.resolve(targetDir);

  // ① 只读校验阶段：任一失败立即抛错，此时尚未写入任何文件
  const plan = manifestFiles.map((item) => {
    const raw = String(item?.path ?? '').trim();
    const rel = toPosix(raw);
    if (!rel || rel.startsWith('/') || /^[a-zA-Z]:/.test(rel)) {
      throw new Error(`更新清单路径非法: ${raw}`);
    }
    const expected = String(item?.sha256 ?? '').trim().toLowerCase();
    if (!SHA256_HEX.test(expected)) throw new Error(`更新清单缺少合法 SHA-256: ${rel}`);
    const srcPath = resolveInside(stageRoot, rel, 'staging');
    const targetPath = resolveInside(targetRoot, rel, 'target');
    if (!fs.existsSync(srcPath)) throw new Error(`暂存目录缺少文件: ${rel}`);
    const stat = fs.statSync(srcPath);
    if (!stat.isFile()) throw new Error(`暂存条目不是普通文件: ${rel}`);
    if (sha256File(srcPath) !== expected) throw new Error(`SHA-256 校验失败: ${rel}`);
    if (item?.size != null && Number(item.size) !== stat.size) throw new Error(`字节数校验失败: ${rel}`);
    return { rel, srcPath, targetPath };
  });

  // ② 全量通过后才逐个原子写入
  const written = [];
  for (const step of plan) {
    fs.mkdirSync(path.dirname(step.targetPath), { recursive: true });
    const tmpPath = `${step.targetPath}.updating-${process.pid}`;
    fs.copyFileSync(step.srcPath, tmpPath);
    try {
      fs.renameSync(tmpPath, step.targetPath);
    } catch (err) {
      try { fs.unlinkSync(tmpPath); } catch { /* 清理失败不掩盖原始错误 */ }
      throw err;
    }
    written.push(step.rel);
  }
  return written;
}
