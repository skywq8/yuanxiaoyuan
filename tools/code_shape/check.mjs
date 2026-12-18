#!/usr/bin/env node
/**
 * yuan-active 代码形态守卫（零外部依赖）
 * 检查项：
 *  1. src 目录下 .mjs 单文件行数 <= baseline.srcMaxLines，根入口行数 <= baseline.rootEntryLimits
 *  2. src/core/ 禁止反向 import 上层分层（school/engine/integrations/browser/server）
 *  3. 仓库内不得残留 *.bak-* 文件
 *  4. package.json dependencies 仅允许授权白名单
 */
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '../..');
const BASELINE = JSON.parse(fs.readFileSync(path.join(__dirname, 'baseline.json'), 'utf8'));

const errors = [];

function countLines(filePath) {
  const text = fs.readFileSync(filePath, 'utf8');
  if (!text) return 0;
  return text.split(/\r?\n/).length;
}

function walkFiles(dir, out = [], skipDirs = new Set(['.git', 'node_modules', '.chrome-profile', '.claude', 'data', 'dist', 'archive', '.workbuddy', '.zcode', 'st_tmp_chunks'])) {
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (!skipDirs.has(entry.name)) walkFiles(full, out, skipDirs);
    } else if (entry.isFile()) {
      out.push(full);
    }
  }
  return out;
}

// 1. src/**/*.mjs 行数与分层依赖检查
const srcDir = path.join(ROOT, 'src');
for (const file of walkFiles(srcDir)) {
  if (!file.endsWith('.mjs')) continue;
  const rel = path.relative(ROOT, file).replace(/\\/g, '/');
  const lines = countLines(file);
  if (lines > BASELINE.srcMaxLines) {
    errors.push(`[LINES] ${rel} 有 ${lines} 行，超过上限 ${BASELINE.srcMaxLines} 行`);
  }
  if (rel.startsWith(`${BASELINE.coreDir}/`)) {
    const content = fs.readFileSync(file, 'utf8');
    const importRe = /(?:import|export)\s+(?:[\s\S]*?\s+from\s+)?['"]([^'"]+)['"]|import\s*\(\s*['"]([^'"]+)['"]\s*\)/g;
    let m;
    while ((m = importRe.exec(content)) !== null) {
      const spec = m[1] || m[2] || '';
      if (!spec.startsWith('.')) continue;
      const target = path.resolve(path.dirname(file), spec);
      const targetRel = path.relative(ROOT, target).replace(/\\/g, '/');
      for (const forbidden of BASELINE.coreForbiddenImports) {
        if (targetRel === forbidden || targetRel.startsWith(`${forbidden}/`)) {
          errors.push(`[LAYER] ${rel} 禁止反向导入 ${targetRel}（命中规则 ${forbidden}）`);
        }
      }
    }
  }
}

// 2. 根入口文件行数检查
for (const [name, limit] of Object.entries(BASELINE.rootEntryLimits || {})) {
  const full = path.join(ROOT, name);
  if (!fs.existsSync(full)) continue;
  const lines = countLines(full);
  if (lines > limit) {
    errors.push(`[LINES] ${name} 有 ${lines} 行，超过基线 ${limit} 行`);
  }
}

// 3. 禁止残留 *.bak-* 文件
for (const file of walkFiles(ROOT)) {
  const rel = path.relative(ROOT, file).replace(/\\/g, '/');
  if (/\.bak-/i.test(path.basename(file))) {
    errors.push(`[BAK] 发现残留备份文件：${rel}`);
  }
}

// 4. package.json 依赖白名单检查（同时校验 dependencies 与 optionalDependencies）
const pkgPath = path.join(ROOT, 'package.json');
if (fs.existsSync(pkgPath)) {
  const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
  const deps = [
    ...Object.keys(pkg.dependencies || {}),
    ...Object.keys(pkg.optionalDependencies || {}),
  ];
  const allowed = new Set(BASELINE.allowedDependencies || []);
  for (const dep of deps) {
    if (!allowed.has(dep)) {
      errors.push(`[DEPS] package.json 包含未授权依赖：${dep}`);
    }
  }
}

if (errors.length) {
  console.error(`code_shape 检查失败（${errors.length} 项违规）：`);
  for (const err of errors) console.error('  ' + err);
  process.exit(1);
}
console.log(`code_shape 检查通过（0 违规，src 上限 ${BASELINE.srcMaxLines} 行，阶段 ${BASELINE.phase}）`);
