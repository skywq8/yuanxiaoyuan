#!/usr/bin/env node
/**
 * yuan-active → Google 云盘白名单干净镜像同步工具（零外部依赖）
 * 目标：I:\我的云端硬盘\yuan-active（可通过环境变量 YXY_GDRIVE_DIR 覆盖）
 * 安全：严格白名单，绝不读取/复制任何账号、token、webhook、Cookie、日志或构建产物
 *
 * 用法：
 *   node tools/sync-gdrive.mjs           # 执行一次增量镜像同步 + 刷新 2 份 Gemini 汇总文档
 *   node tools/sync-gdrive.mjs --watch   # 监听源码与文档改动，防抖 1.5s 自动增量同步
 *   node tools/sync-gdrive.mjs --dry     # 演练模式，只打印将执行的操作
 */
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const DEFAULT_DEST = 'I:\\我的云端硬盘\\yuan-active';
const DEST = process.env.YXY_GDRIVE_DIR || DEFAULT_DEST;
const ARGS = new Set(process.argv.slice(2));
const DRY = ARGS.has('--dry');
const WATCH = ARGS.has('--watch');

// 严格白名单：根文件
const ROOT_FILES = [
  'AGENTS.md',
  'DESIGN.md',
  'README.md',
  '使用说明.md',
  'package.json',
  '.gitignore',
  'yxy-server.mjs',
  'yxy-grab.mjs',
  'yxy-monitor.mjs',
  'yxy-setup.mjs',
  'yxy-watchdog.mjs',
  'ocr.py',
  'ocr-server.py',
  'start-console.bat',
  'start-monitor.bat',
  'yxy-launcher.bat',
  'yxy-server-bg.bat',
  'yuan-landing.html',
];

// 严格白名单：目录（递归遍历，排除敏感与二进制）
const ALLOW_DIRS = [
  '.agents',
  'contracts',
  'docs',
  'installer',
  'public',
  'site',
  'src',
  'tests',
  'tools',
];

const DENY_BASENAME = /^(yxy-account\.json|yxy-token\..*|yxy-subtokens\.json|yxy-monitor.*\.json|yxy-history\.jsonl|yxy-grabstats\.jsonl|yxy-msgdetail\.json|yxy-fullset\.json|yxy-xk-api\.json|st_tmp.*|.*\.bak-.*|.*\.log|\.yxy-.*|\.env.*)$/i;
const DENY_DIRS = new Set(['.git', 'node_modules', '.chrome-profile', '.claude', '.workbuddy', '.zcode', 'bin', 'data', 'dist', 'archive', '__pycache__']);
const ALLOW_EXT = new Set(['.md', '.mjs', '.js', '.json', '.py', '.bat', '.iss', '.html', '.css', '.txt', '.yaml', '.yml']);

const CONTEXT_DOCS_NAME = '_GEMINI_CONTEXT_DOCS.md';
const CONTEXT_SRC_NAME = '_GEMINI_CONTEXT_SRC.md';

function sha256(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function shouldIgnoreDir(relDir) {
  const parts = relDir.split('/').filter(Boolean);
  // 允许 docs/archive 留档，拦截其他位置的 archive
  for (let i = 0; i < parts.length; i++) {
    const seg = parts[i];
    if (seg === 'archive' && parts[i - 1] === 'docs') continue;
    if (DENY_DIRS.has(seg)) return true;
  }
  return false;
}

function collectSourceFiles() {
  const list = [];
  for (const name of ROOT_FILES) {
    const full = path.join(ROOT, name);
    if (fs.existsSync(full) && fs.statSync(full).isFile() && !DENY_BASENAME.test(name)) {
      list.push(name);
    }
  }
  const walk = (absDir, relPrefix) => {
    if (!fs.existsSync(absDir)) return;
    for (const entry of fs.readdirSync(absDir, { withFileTypes: true })) {
      const rel = `${relPrefix}/${entry.name}`;
      if (entry.isDirectory()) {
        if (!shouldIgnoreDir(rel)) walk(path.join(absDir, entry.name), rel);
      } else if (entry.isFile()) {
        if (DENY_BASENAME.test(entry.name)) continue;
        const ext = path.extname(entry.name).toLowerCase();
        if (!ALLOW_EXT.has(ext) && entry.name !== '.gitignore') continue;
        list.push(rel);
      }
    }
  };
  for (const dir of ALLOW_DIRS) {
    walk(path.join(ROOT, dir), dir);
  }
  return [...new Set(list)].sort();
}

function collectDestFiles(dir, relPrefix = '', out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const rel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      collectDestFiles(full, rel, out);
    } else if (entry.isFile()) {
      out.push(rel);
    }
  }
  return out;
}

function writeIfChanged(dstPath, buf) {
  fs.mkdirSync(path.dirname(dstPath), { recursive: true });
  if (fs.existsSync(dstPath)) {
    const oldBuf = fs.readFileSync(dstPath);
    if (oldBuf.length === buf.length && sha256(oldBuf) === sha256(buf)) {
      return false;
    }
  }
  if (!DRY) fs.writeFileSync(dstPath, buf);
  return true;
}

function buildGeminiDocs(files) {
  const ts = new Date().toISOString();
  const lines = [
    '# yuan-active · Gemini 研究上下文（文档与契约汇总）',
    '',
    `> 自动生成时间：${ts}  `,
    '> 来源：`tools/sync-gdrive.mjs`（仅含白名单脱敏源码/文档，不含任何账号、token、webhook、Cookie）',
    '',
    '## 目录清单',
    '',
    '```text',
    ...files,
    '```',
    '',
  ];

  const docTargets = [
    'AGENTS.md',
    'DESIGN.md',
    '.agents/project-config.md',
    'README.md',
    'package.json',
    'tools/code_shape/baseline.json',
    ...files.filter((f) => f.startsWith('contracts/school-api/')),
  ];

  for (const rel of [...new Set(docTargets)]) {
    const full = path.join(ROOT, rel);
    if (!fs.existsSync(full)) continue;
    const ext = path.extname(rel).replace('.', '') || 'text';
    const lang = ext === 'mjs' ? 'js' : ext;
    lines.push(`## \`${rel}\``, '', `\`\`\`${lang}`, fs.readFileSync(full, 'utf8').trimEnd(), '```', '');
  }
  return Buffer.from(lines.join('\n'), 'utf8');
}

function buildGeminiSrc(files) {
  const ts = new Date().toISOString();
  const lines = [
    '# yuan-active · Gemini 研究上下文（核心源码汇总）',
    '',
    `> 自动生成时间：${ts}  `,
    '> 说明：包含 `src/**`、`tests/**`、`tools/code_shape/check.mjs` 与根入口脚本；`yxy-server.mjs` 跳过内联 HTML/PHONE_HTML 模板以免撑爆上下文。',
    '',
  ];

  const srcTargets = files.filter((f) =>
    f.startsWith('src/') ||
    f.startsWith('tests/') ||
    f === 'tools/code_shape/check.mjs' ||
    ['yxy-server.mjs', 'yxy-grab.mjs', 'yxy-monitor.mjs', 'yxy-setup.mjs', 'yxy-watchdog.mjs', 'ocr-server.py', 'ocr.py'].includes(f)
  );

  for (const rel of srcTargets) {
    const full = path.join(ROOT, rel);
    if (!fs.existsSync(full)) continue;
    let content = fs.readFileSync(full, 'utf8');
    if (rel === 'yxy-server.mjs') {
      const idx = content.indexOf('// ---------- UI ----------');
      const foot = content.indexOf('// ---------- 启动 ----------');
      if (idx >= 0 && foot > idx) {
        content = content.slice(0, idx) +
          '// [已省略内联桌面 HTML 与手机 PHONE_HTML 模板，共约 3,388 行，Phase 2 将抽离至 public/]\n\n' +
          content.slice(foot);
      }
    }
    const ext = path.extname(rel).replace('.', '') || 'text';
    const lang = ext === 'mjs' ? 'js' : ext;
    lines.push(`## \`${rel}\``, '', `\`\`\`${lang}`, content.trimEnd(), '```', '');
  }
  return Buffer.from(lines.join('\n'), 'utf8');
}

function syncOnce() {
  if (!fs.existsSync(path.dirname(DEST))) {
    console.error(`[sync-gdrive] 目标父目录不存在，请确认 Google Drive 桌面端已挂载: ${path.dirname(DEST)}`);
    process.exitCode = 1;
    return;
  }
  const files = collectSourceFiles();
  let updated = 0;
  let unchanged = 0;
  let removed = 0;

  for (const rel of files) {
    const srcFull = path.join(ROOT, rel);
    const dstFull = path.join(DEST, rel);
    const buf = fs.readFileSync(srcFull);
    if (writeIfChanged(dstFull, buf)) {
      updated += 1;
      if (DRY) console.log(`[DRY UPDATE] ${rel}`);
    } else {
      unchanged += 1;
    }
  }

  // 生成 2 份面向 Gemini 研究的汇总 Markdown
  for (const [name, buf] of [
    [CONTEXT_DOCS_NAME, buildGeminiDocs(files)],
    [CONTEXT_SRC_NAME, buildGeminiSrc(files)],
  ]) {
    if (writeIfChanged(path.join(DEST, name), buf)) {
      updated += 1;
      if (DRY) console.log(`[DRY UPDATE] ${name}`);
    } else {
      unchanged += 1;
    }
  }

  // 清理云盘镜像中已不存在于白名单的旧文件
  const keep = new Set([...files, CONTEXT_DOCS_NAME, CONTEXT_SRC_NAME]);
  for (const dstRel of collectDestFiles(DEST)) {
    if (!keep.has(dstRel)) {
      removed += 1;
      if (DRY) {
        console.log(`[DRY REMOVE] ${dstRel}`);
      } else {
        fs.unlinkSync(path.join(DEST, dstRel));
      }
    }
  }

  console.log(`[sync-gdrive] ${DRY ? '(DRY) ' : ''}完成 → ${DEST} | 更新 ${updated} / 未变 ${unchanged} / 清理 ${removed} / 总计 ${keep.size}`);
}

syncOnce();

if (WATCH) {
  let timer = null;
  const trigger = (eventType, filename) => {
    const name = String(filename || '').replace(/\\/g, '/');
    if (!name) return;
    if (DENY_BASENAME.test(path.basename(name))) return;
    if (name.startsWith('.git') || name.startsWith('.claude') || name.startsWith('node_modules')) return;
    clearTimeout(timer);
    timer = setTimeout(() => {
      console.log(`[sync-gdrive] 检测到改动 (${eventType}: ${name})，开始增量同步...`);
      try { syncOnce(); } catch (e) { console.error('[sync-gdrive] 同步失败:', e.message); }
    }, 1500);
  };
  console.log(`[sync-gdrive] 正在监听 ${ROOT} → ${DEST}（Ctrl+C 退出）`);
  fs.watch(ROOT, { recursive: true }, trigger);
}
