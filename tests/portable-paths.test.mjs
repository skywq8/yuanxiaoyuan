/**
 * Phase 3 契约测试：运行文件不得残留本机绝对路径硬编码
 * 只校验源码文本，不执行 .bat / 不联网
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

const TARGET_FILES = [
  'src/integrations/ocr.mjs',
  'yxy-watchdog.mjs',
  'start-console.bat',
  'yxy-launcher.bat',
];

// 本机用户目录与 WorkBuddy 运行时目录的常见写法（正反斜杠都算）
const FORBIDDEN_PATTERNS = [
  /users[\\/]+wq/i,
  /\.workbuddy/i,
  /appdata[\\/]+local[\\/]+programs[\\/]+workbuddy/i,
];

for (const rel of TARGET_FILES) {
  test(`${rel}: 不含 Users\\WQ / .workbuddy 等本机绝对路径`, () => {
    const abs = path.join(ROOT, rel);
    assert.ok(fs.existsSync(abs), `${rel} 必须存在`);
    const source = fs.readFileSync(abs, 'utf8');
    for (const pattern of FORBIDDEN_PATTERNS) {
      const hit = source.match(pattern);
      assert.equal(hit, null, `${rel} 仍残留本机路径: ${hit && hit[0]}`);
    }
  });
}

test('启动脚本: 使用 %~dp0 相对路径探测内置 runtime / ocr-sidecar', () => {
  for (const rel of ['start-console.bat', 'yxy-launcher.bat']) {
    const source = fs.readFileSync(path.join(ROOT, rel), 'utf8');
    assert.match(source, /runtime[\\/]+node[\\/]+node\.exe/i, `${rel} 应探测内置 runtime\\node\\node.exe`);
    assert.match(source, /ocr-sidecar[\\/]+ocr-server\.exe/i, `${rel} 应探测内置 ocr-sidecar\\ocr-server.exe`);
  }
});
