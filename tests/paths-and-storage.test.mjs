import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { resolveDataDir, getDataFiles, migrateLegacyData } from '../src/core/paths.mjs';
import {
  stripTags,
  sanitizeNoticeHtml,
  DPAPI_PREFIX,
  encryptSecret,
  decryptSecret,
} from '../src/core/security.mjs';

test('resolveDataDir: YXY_DATA_DIR 优先级最高', () => {
  const dir = resolveDataDir({
    env: { YXY_DATA_DIR: 'D:\\CustomYxyData', LOCALAPPDATA: 'C:\\Users\\Test\\AppData\\Local' },
    cwd: 'D:\\app',
    mode: 'installed',
    platform: 'win32',
  });
  assert.equal(dir, 'D:\\CustomYxyData');
});

test('resolveDataDir: portable 模式取 cwd/data，installed 模式取 LOCALAPPDATA/YuanXiaoYuan/data', () => {
  const portable = resolveDataDir({ env: {}, cwd: 'D:\\portable-app', mode: 'portable', platform: 'win32' });
  assert.equal(portable, path.join('D:\\portable-app', 'data'));

  const installed = resolveDataDir({
    env: { LOCALAPPDATA: 'C:\\Users\\Test\\AppData\\Local' },
    cwd: 'C:\\Program Files\\YuanXiaoYuan',
    mode: 'installed',
    platform: 'win32',
  });
  assert.equal(installed, path.join('C:\\Users\\Test\\AppData\\Local', 'YuanXiaoYuan', 'data'));
});

test('getDataFiles: 返回全部预期运行时文件路径且位于 dataDir 下', () => {
  const dataDir = path.join(os.tmpdir(), 'yxy-files-check');
  const files = getDataFiles(dataDir);
  const required = [
    'token', 'account', 'config', 'state', 'history', 'grabstats',
    'msgdetail', 'fullset', 'subtokens', 'xkApi', 'profile',
    'grabLog', 'runLock', 'watchdogLock',
  ];
  for (const key of required) {
    assert.ok(files[key], `缺少键 ${key}`);
    assert.ok(files[key].startsWith(dataDir), `${key} 路径应位于 dataDir 下`);
  }
});

test('migrateLegacyData: 目标缺失时复制迁移、目标已存在时不覆盖且不删除源文件', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'yxy-migrate-'));
  const legacyDir = path.join(tmp, 'legacy');
  const dataDir = path.join(tmp, 'data');
  fs.mkdirSync(legacyDir, { recursive: true });
  fs.mkdirSync(dataDir, { recursive: true });

  fs.writeFileSync(path.join(legacyDir, 'yxy-monitor.json'), '{"a":1}', 'utf8');
  fs.writeFileSync(path.join(legacyDir, 'yxy-token.txt'), 'old-token', 'utf8');
  fs.writeFileSync(path.join(dataDir, 'yxy-token.txt'), 'new-token', 'utf8');

  const migrated = migrateLegacyData({ legacyDir, dataDir, logFn: () => {} });
  assert.ok(Array.isArray(migrated));
  assert.ok(migrated.includes('yxy-monitor.json'));
  assert.ok(!migrated.includes('yxy-token.txt'));

  assert.equal(fs.readFileSync(path.join(dataDir, 'yxy-monitor.json'), 'utf8'), '{"a":1}');
  assert.equal(fs.readFileSync(path.join(dataDir, 'yxy-token.txt'), 'utf8'), 'new-token');
  assert.equal(fs.readFileSync(path.join(legacyDir, 'yxy-monitor.json'), 'utf8'), '{"a":1}');

  fs.rmSync(tmp, { recursive: true, force: true });
});

test('stripTags 与 sanitizeNoticeHtml: 剥离 XSS 向量并保留无属性白名单标签', () => {
  assert.equal(stripTags('<b>标题</b><script>alert(1)</script>内容'), '标题alert(1)内容');

  const clean = sanitizeNoticeHtml(
    '<p class="x" onclick="evil()">通知</p><img src=x onerror=alert(1)><script>steal()</script><iframe src="http://x"></iframe><strong style="color:red">重点</strong>'
  );
  assert.ok(clean.includes('<p>通知</p>'));
  assert.ok(clean.includes('<strong>重点</strong>'));
  assert.ok(!/<script/i.test(clean));
  assert.ok(!/<iframe/i.test(clean));
  assert.ok(!/<img/i.test(clean));
  assert.ok(!/onerror|onclick|class=|style=/i.test(clean));
});

test('encryptSecret 与 decryptSecret: 空值与已有 dpapi:v1: 前缀值幂等', () => {
  assert.equal(DPAPI_PREFIX, 'dpapi:v1:');
  assert.equal(encryptSecret(''), '');
  assert.equal(encryptSecret(null), null);
  assert.equal(encryptSecret(undefined), undefined);

  const already = 'dpapi:v1:AAAA';
  assert.equal(encryptSecret(already), already);
  assert.equal(decryptSecret('plain-text'), 'plain-text');
});
