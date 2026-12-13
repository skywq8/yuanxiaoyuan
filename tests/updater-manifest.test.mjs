/**
 * Phase 3 契约测试：manifest.json 生成与 SHA-256 校验更新引擎
 * 纯离线：全部在 os.tmpdir() 临时目录内读写，不触网、不读任何真实凭据
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';

import {
  sha256File,
  compareSemver,
  verifyFileDigest,
  buildManifest,
  applyUpdateFiles,
} from '../src/core/updater.mjs';

function makeTmpDir(tag) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `yxy-${tag}-`));
}

function digestOf(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

test('compareSemver: 按数字段比较而非字典序', () => {
  assert.equal(compareSemver('1.2.0', '1.10.0'), -1);
  assert.equal(compareSemver('1.10.0', '1.2.0'), 1);
  assert.equal(compareSemver('1.2.0', '1.2.0'), 0);
  assert.equal(compareSemver('2.0.0', '1.99.99'), 1);
  assert.equal(compareSemver('1.2', '1.2.0'), 0);
});

test('buildManifest: 生成含 version / generatedAt / artifacts(sha256+size) 的完整清单', () => {
  const dir = makeTmpDir('manifest');
  const a = path.join(dir, 'setup.exe');
  const b = path.join(dir, 'portable.zip');
  fs.writeFileSync(a, 'setup-bytes');
  fs.writeFileSync(b, 'portable-bytes');

  const manifest = buildManifest({
    version: '1.2.0',
    files: [a, b],
    releaseBaseUrl: 'https://example.invalid/releases',
  });

  assert.equal(manifest.version, '1.2.0');
  assert.ok(!Number.isNaN(Date.parse(manifest.generatedAt)), 'generatedAt 必须是可解析的时间');
  assert.equal(manifest.releaseBaseUrl, 'https://example.invalid/releases');
  assert.equal(manifest.artifacts.length, 2);

  const setup = manifest.artifacts.find((x) => x.name === 'setup.exe');
  assert.ok(setup, '清单必须包含 setup.exe');
  assert.equal(setup.sha256, digestOf(Buffer.from('setup-bytes')));
  assert.equal(setup.size, Buffer.byteLength('setup-bytes'));
  assert.equal(sha256File(a), setup.sha256);
  assert.equal(verifyFileDigest(a, setup.sha256), true);
  assert.equal(verifyFileDigest(a, '0'.repeat(64)), false);
});

test('applyUpdateFiles: 源包 SHA-256 校验失败时拒绝覆盖，目标文件保持不变', () => {
  const staging = makeTmpDir('stage-bad');
  const target = makeTmpDir('target-bad');
  fs.writeFileSync(path.join(staging, 'app.js'), 'MALICIOUS_CONTENT');
  fs.writeFileSync(path.join(target, 'app.js'), 'ORIGINAL_CONTENT');

  const manifestFiles = [
    { path: 'app.js', sha256: digestOf(Buffer.from('EXPECTED_GOOD_CONTENT')), size: 20 },
  ];

  assert.throws(
    () => applyUpdateFiles({ stagingDir: staging, targetDir: target, manifestFiles }),
    /sha-?256|校验/i,
  );
  assert.equal(fs.readFileSync(path.join(target, 'app.js'), 'utf8'), 'ORIGINAL_CONTENT');
});

test('applyUpdateFiles: 校验通过时原子更新，路径穿越直接拒绝', () => {
  const staging = makeTmpDir('stage-ok');
  const target = makeTmpDir('target-ok');
  const payload = Buffer.from('NEW_CONTENT_V2');
  fs.writeFileSync(path.join(staging, 'app.js'), payload);
  fs.mkdirSync(path.join(staging, 'nested'));
  fs.writeFileSync(path.join(staging, 'nested', 'util.js'), 'UTIL_V2');

  const manifestFiles = [
    { path: 'app.js', sha256: digestOf(payload), size: payload.length },
    { path: 'nested/util.js', sha256: digestOf(Buffer.from('UTIL_V2')), size: 7 },
  ];

  const updated = applyUpdateFiles({ stagingDir: staging, targetDir: target, manifestFiles });
  assert.deepEqual(updated.sort(), ['app.js', 'nested/util.js']);
  assert.equal(fs.readFileSync(path.join(target, 'app.js'), 'utf8'), 'NEW_CONTENT_V2');
  assert.equal(fs.readFileSync(path.join(target, 'nested', 'util.js'), 'utf8'), 'UTIL_V2');

  // 路径穿越：即使摘要完全匹配也必须拒绝
  const escapePayload = Buffer.from('ESCAPE');
  fs.writeFileSync(path.join(staging, 'escape.js'), escapePayload);
  assert.throws(
    () => applyUpdateFiles({
      stagingDir: staging,
      targetDir: target,
      manifestFiles: [{ path: '../escape.js', sha256: digestOf(escapePayload), size: escapePayload.length }],
    }),
    /路径|path|穿越|traversal/i,
  );
  assert.equal(fs.existsSync(path.join(path.dirname(target), 'escape.js')), false);
});
