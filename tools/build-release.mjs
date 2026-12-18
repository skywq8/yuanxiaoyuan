#!/usr/bin/env node
/**
 * 发布编排脚本（零外部依赖）
 * 白名单收集运行文件 → dist/portable/ → 打包 portable.zip → 生成 dist/manifest.json
 *
 * 用法：
 *   node tools/build-release.mjs --dry        # 演练：只打印计划，不落盘（门禁/CI 安全）
 *   node tools/build-release.mjs              # 真实构建（本机需具备 Node/Inno Setup 才能产出安装包）
 *   node tools/build-release.mjs --no-zip     # 跳过 portable.zip
 *
 * 安全红线：绝不复制任何凭据、token、webhook、日志、Chrome profile 或运行时数据目录。
 */
import fs from 'fs';
import path from 'path';
import { spawnSync } from 'child_process';
import { fileURLToPath } from 'url';

import { buildManifest } from '../src/core/updater.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const DIST = path.join(ROOT, 'dist');
const PORTABLE = path.join(DIST, 'portable');
const ARGS = new Set(process.argv.slice(2));
const DRY = ARGS.has('--dry');
const NO_ZIP = ARGS.has('--no-zip');

// 根目录白名单：固定入口文件 + 全部 yxy-*.mjs
const ROOT_FILES = [
  'package.json',
  'ocr.py',
  'ocr-server.py',
  'start-console.bat',
  'start-monitor.bat',
  'yxy-launcher.bat',
  'yxy-server-bg.bat',
];
const ROOT_ENTRY_RE = /^yxy-[a-z-]+\.mjs$/i;
// 目录白名单（递归）
const COPY_DIRS = ['src', 'public', 'assets', 'icons'];
// 纵深防御：即使白名单写错也绝不打包的敏感文件
const DENY_BASENAME = /^(yxy-(account|token|subtokens|monitor|history|grabstats|msgdetail|fullset|xk-api)[^/\\]*|.*\.log|.*\.bak-.*|\.env.*|.*\.jsonl|st_tmp.*)$/i;
const DENY_DIRS = new Set(['.git', 'node_modules', '.chrome-profile', '.workbuddy', '.zcode', 'data', 'dist', 'archive', '__pycache__', 'st_tmp_chunks']);

const ARTIFACT_NAMES = ['setup.exe', 'portable.zip', 'ocr-sidecar.zip', 'full-bundle.zip'];
const SETUP_RE = /^yuanxiaoyuan-setup-.*\.exe$/i;

function findArtifacts(distDir) {
  if (!fs.existsSync(distDir)) return [];
  const entries = fs.readdirSync(distDir, { withFileTypes: true });
  return entries
    .filter((e) => e.isFile() && (ARTIFACT_NAMES.includes(e.name) || SETUP_RE.test(e.name)))
    .map((e) => path.join(distDir, e.name))
    .sort();
}

function log(...args) {
  console.log(...args);
}

function readVersion() {
  const envVersion = String(process.env.YXY_VERSION || '').trim();
  if (envVersion) return envVersion;
  try {
    return String(JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version || '0.0.0');
  } catch {
    return '0.0.0';
  }
}

/** 收集待复制的根文件（相对路径） */
function collectRootFiles() {
  const entries = fs.readdirSync(ROOT, { withFileTypes: true });
  const names = entries
    .filter((e) => e.isFile())
    .map((e) => e.name)
    .filter((name) => (ROOT_FILES.includes(name) || ROOT_ENTRY_RE.test(name)) && !DENY_BASENAME.test(name));
  return [...new Set(names)].sort();
}

/** 收集目录内文件（相对 ROOT），跳过敏感目录与文件 */
function collectDirFiles(relDir, out = []) {
  const absDir = path.join(ROOT, relDir);
  if (!fs.existsSync(absDir)) return out;
  for (const entry of fs.readdirSync(absDir, { withFileTypes: true })) {
    const rel = `${relDir}/${entry.name}`;
    if (entry.isDirectory()) {
      if (DENY_DIRS.has(entry.name)) continue;
      collectDirFiles(rel, out);
    } else if (entry.isFile()) {
      if (DENY_BASENAME.test(entry.name)) continue;
      out.push(rel);
    }
  }
  return out;
}

function collectPlan() {
  const files = collectRootFiles().map((name) => ({ rel: name, abs: path.join(ROOT, name) }));
  for (const dir of COPY_DIRS) {
    for (const rel of collectDirFiles(dir)) {
      files.push({ rel, abs: path.join(ROOT, rel) });
    }
  }
  const totalBytes = files.reduce((sum, f) => sum + fs.statSync(f.abs).size, 0);
  return { files, totalBytes };
}

function probeToolchain() {
  const probes = [];

  const portableNode = String(process.env.YXY_PORTABLE_NODE || '').trim() || path.join(ROOT, 'runtime', 'node', 'node.exe');
  probes.push({
    name: '内置 Node 22',
    ok: fs.existsSync(portableNode),
    path: portableNode,
    hint: '设置环境变量 YXY_PORTABLE_NODE 或将 node.exe 放入 runtime/node/（缺失时安装包仍可用系统 Node 运行）',
  });

  const pyinstaller = String(process.env.YXY_PYINSTALLER || '').trim() || 'pyinstaller';
  const pyiRun = spawnSync(pyinstaller, ['--version'], { encoding: 'utf8', windowsHide: true, timeout: 20000 });
  probes.push({
    name: 'PyInstaller',
    ok: pyiRun.status === 0,
    path: pyiRun.status === 0 ? String(pyiRun.stdout || '').trim().split(/\r?\n/)[0] : '',
    hint: '安装：python -m pip install pyinstaller（用于产出 ocr-sidecar/ocr-server.exe）',
  });

  const iscc = String(process.env.YXY_ISCC || '').trim() || 'iscc';
  const isccRun = spawnSync(iscc, ['/?'], { encoding: 'utf8', windowsHide: true, timeout: 20000 });
  const isccOk = isccRun.status === 0 || /Inno Setup/i.test(String(isccRun.stdout || '') + String(isccRun.stderr || ''));
  probes.push({
    name: 'Inno Setup (iscc)',
    ok: isccOk,
    path: isccOk ? iscc : '',
    hint: '安装 Inno Setup 6 后执行：iscc installer\\yuanxiaoyuan.iss（参考 docs/RELEASE-GUIDE.md）',
  });

  return probes;
}

function printProbes(probes) {
  for (const p of probes) {
    log(`[toolchain] ${p.ok ? '✓' : '✗'} ${p.name}${p.path ? ` → ${p.path}` : ''}`);
    if (!p.ok) log(`            ${p.hint}`);
  }
}

function copyFiles(files) {
  for (const file of files) {
    const dst = path.join(PORTABLE, file.rel);
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    fs.copyFileSync(file.abs, dst);
  }
}

function zipPortable() {
  const zipPath = path.join(DIST, 'portable.zip');
  if (fs.existsSync(zipPath)) fs.unlinkSync(zipPath);
  const cmd = `Compress-Archive -Path '${PORTABLE}\\*' -DestinationPath '${zipPath}' -Force`;
  const r = spawnSync('powershell', ['-NoProfile', '-NonInteractive', '-Command', cmd], {
    stdio: 'inherit',
    windowsHide: true,
  });
  if (r.status !== 0) {
    log('[warn] portable.zip 生成失败（可手工压缩 dist/portable）');
    return false;
  }
  log(`[build] portable.zip → ${zipPath}`);
  return true;
}

function main() {
  const version = readVersion();
  const { files, totalBytes } = collectPlan();
  const probes = probeToolchain();

  log(`[build] 版本 ${version} | ${DRY ? '演练模式（不落盘）' : '真实构建'} | 待复制 ${files.length} 个文件 / ${(totalBytes / 1024).toFixed(1)} KB`);

  if (DRY) {
    for (const file of files.slice(0, 10)) log(`  [dry] ${file.rel}`);
    if (files.length > 10) log(`  [dry] ... 其余 ${files.length - 10} 个文件`);
    printProbes(probes);
    log('[build] 演练完成：未写入任何文件');
    return;
  }

  fs.rmSync(PORTABLE, { recursive: true, force: true });
  fs.mkdirSync(PORTABLE, { recursive: true });
  copyFiles(files);
  // 便携版标记：让 src/core/paths.mjs 解析到 <安装目录>/data
  fs.writeFileSync(path.join(PORTABLE, '.portable'), '');
  log(`[build] 已复制 ${files.length} 个文件 → ${PORTABLE}`);

  // 拷贝生产依赖（含 qrcode，用于手机访问配对二维码）
  const lockSrc = path.join(ROOT, 'package-lock.json');
  if (fs.existsSync(lockSrc)) {
    fs.copyFileSync(lockSrc, path.join(PORTABLE, 'package-lock.json'));
    const npmCmd = process.platform === 'win32' ? 'npm.cmd' : 'npm';
    const r = spawnSync(npmCmd, ['ci', '--omit=dev', '--ignore-scripts'], {
      cwd: PORTABLE,
      stdio: 'inherit',
      windowsHide: true,
      shell: process.platform === 'win32',
    });
    if (r.status === 0) {
      log('[build] 已安装生产依赖 → dist/portable/node_modules');
    } else if (fs.existsSync(path.join(ROOT, 'node_modules'))) {
      fs.cpSync(path.join(ROOT, 'node_modules'), path.join(PORTABLE, 'node_modules'), { recursive: true });
      log('[warn] npm ci --omit=dev 失败，已回退拷贝本地 node_modules');
    }
  } else if (fs.existsSync(path.join(ROOT, 'node_modules'))) {
    fs.cpSync(path.join(ROOT, 'node_modules'), path.join(PORTABLE, 'node_modules'), { recursive: true });
    log('[build] 已拷贝生产依赖 → dist/portable/node_modules');
  }

  // 内置 Node 就绪时一并拷贝
  const portableNodeProbe = probes.find((p) => p.name === '内置 Node 22');
  if (portableNodeProbe && portableNodeProbe.ok) {
    const nodeDst = path.join(PORTABLE, 'runtime', 'node', 'node.exe');
    fs.mkdirSync(path.dirname(nodeDst), { recursive: true });
    fs.copyFileSync(portableNodeProbe.path, nodeDst);
    log('[build] 已拷贝内置 Node → runtime/node/node.exe');
  } else {
    log('[hint] 未找到内置 Node，便携版将依赖系统 PATH 中的 node');
  }

  printProbes(probes);

  if (!NO_ZIP && process.platform === 'win32') zipPortable();

  const artifacts = findArtifacts(DIST);

  if (artifacts.length === 0) {
    log('[hint] dist/ 暂无发布产物（setup.exe / yuanxiaoyuan-setup-*.exe / portable.zip / ocr-sidecar.zip / full-bundle.zip），跳过 manifest.json');
    log('[hint] 完整发布流程见 docs/RELEASE-GUIDE.md');
    return;
  }

  const manifest = buildManifest({
    version,
    files: artifacts,
    releaseBaseUrl: String(process.env.YXY_RELEASE_BASE_URL || '').trim(),
  });
  const manifestPath = path.join(DIST, 'manifest.json');
  fs.writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
  log(`[build] manifest.json → ${manifestPath}（${manifest.artifacts.length} 个产物）`);
  for (const item of manifest.artifacts) log(`  - ${item.name} ${item.size} bytes sha256=${item.sha256.slice(0, 16)}…`);
}

main();
