#!/usr/bin/env node
/**
 * manifest.json 生成 CLI（零外部依赖）
 * 用法：
 *   node tools/build-manifest.mjs [--version 1.2.0] [--dist dist] [--out dist/manifest.json]
 * 约定扫描 4 种发布产物：setup.exe / portable.zip / ocr-sidecar.zip / full-bundle.zip
 * releaseBaseUrl 只从 YXY_RELEASE_BASE_URL 注入，绝不硬编码私有仓库地址
 */
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

import { buildManifest } from '../src/core/updater.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const ARTIFACT_NAMES = ['setup.exe', 'portable.zip', 'ocr-sidecar.zip', 'full-bundle.zip'];
const SETUP_RE = /^yuanxiaoyuan-setup-.*\.exe$/i;

function printUsage() {
  console.log('用法: node tools/build-manifest.mjs [--version 1.2.0] [--dist dist] [--out dist/manifest.json]');
  console.log('环境变量: YXY_RELEASE_BASE_URL（下载基地址，缺省为空）');
}

function parseArgs(argv) {
  const args = { version: '', dist: path.join(ROOT, 'dist'), out: '' };
  for (let i = 0; i < argv.length; i++) {
    const key = argv[i];
    const value = argv[i + 1];
    if (key === '--version' && value) {
      args.version = value;
      i++;
    } else if (key === '--dist' && value) {
      args.dist = path.resolve(ROOT, value);
      i++;
    } else if (key === '--out' && value) {
      args.out = path.resolve(ROOT, value);
      i++;
    } else if (key === '--help' || key === '-h') {
      printUsage();
      process.exit(0);
    } else {
      console.error(`未知参数: ${key}`);
      printUsage();
      process.exit(2);
    }
  }
  return args;
}

function readPackageVersion() {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
    return String(pkg.version || '').trim();
  } catch {
    return '';
  }
}

const args = parseArgs(process.argv.slice(2));
const version = args.version || String(process.env.YXY_VERSION || '').trim() || readPackageVersion();
if (!version) {
  console.error('[manifest] 缺少版本号：请传 --version 或设置 YXY_VERSION');
  process.exit(1);
}
if (!fs.existsSync(args.dist)) {
  console.error(`[manifest] 分发目录不存在: ${args.dist}`);
  process.exit(1);
}

const files = fs.readdirSync(args.dist, { withFileTypes: true })
  .filter((e) => e.isFile() && (ARTIFACT_NAMES.includes(e.name) || SETUP_RE.test(e.name)))
  .map((e) => path.join(args.dist, e.name))
  .sort();

if (files.length === 0) {
  console.error(`[manifest] ${args.dist} 下未找到任何发布产物（${ARTIFACT_NAMES.join(' / ')} / yuanxiaoyuan-setup-*.exe）`);
  process.exit(1);
}

const manifest = buildManifest({
  version,
  files,
  releaseBaseUrl: String(process.env.YXY_RELEASE_BASE_URL || '').trim(),
});

const outPath = args.out || path.join(args.dist, 'manifest.json');
fs.mkdirSync(path.dirname(outPath), { recursive: true });
fs.writeFileSync(outPath, `${JSON.stringify(manifest, null, 2)}\n`);

console.log(`[manifest] ${outPath}`);
console.log(`[manifest] version=${manifest.version} artifacts=${manifest.artifacts.length}`);
for (const item of manifest.artifacts) {
  console.log(`  - ${item.name}  ${item.size} bytes  sha256=${item.sha256}`);
}
