/**
 * Phase 3 契约测试：运行文件去硬编码、安装版数据隔离、启动脚本防弹窗/清锁、
 * Inno Setup 升级保 OCR、build-release npm ci 兼容与缺失 cloudflared 自动回落 SSH
 * 纯离线运行：不执行 .bat / 不联网 / 不读取真实凭据
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { resolveDataDir } from '../src/core/paths.mjs';
import { createPhoneService } from '../src/server/phone.mjs';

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

test('resolveDataDir 安装版隔离契约: 同目录存在 yxy-server.mjs 与 .installed 时 auto 模式走 LOCALAPPDATA', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'yxy-installed-'));
  try {
    fs.writeFileSync(path.join(tmp, 'yxy-server.mjs'), '// stub');
    fs.writeFileSync(path.join(tmp, '.installed'), 'installed');
    const dir = resolveDataDir({
      cwd: tmp,
      mode: 'auto',
      platform: 'win32',
      env: { LOCALAPPDATA: 'C:\\Users\\Demo\\AppData\\Local' },
    });
    assert.equal(dir, path.join('C:\\Users\\Demo\\AppData\\Local', 'YuanXiaoYuan', 'data'));

    // 移除 .installed、放 .portable 时应走便携模式 <cwd>/data
    fs.unlinkSync(path.join(tmp, '.installed'));
    fs.writeFileSync(path.join(tmp, '.portable'), '');
    const portableDir = resolveDataDir({
      cwd: tmp,
      mode: 'auto',
      platform: 'win32',
      env: { LOCALAPPDATA: 'C:\\Users\\Demo\\AppData\\Local' },
    });
    assert.equal(portableDir, path.join(tmp, 'data'));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('启动脚本行为契约: 首次启动弹开网页、无 Python 静默跳过、停服清理 data/ 与 LOCALAPPDATA 锁文件', () => {
  const launcher = fs.readFileSync(path.join(ROOT, 'yxy-launcher.bat'), 'utf8');
  const consoleBat = fs.readFileSync(path.join(ROOT, 'start-console.bat'), 'utf8');

  // yxy-launcher.bat 的 :up 与 :running 分支必须主动打开浏览器并自动关闭黑窗（不卡 pause）
  const upMatch = launcher.match(/:up[\s\S]*?:running/);
  assert.ok(upMatch, 'yxy-launcher.bat 应包含 :up 到 :running 分支');
  assert.match(upMatch[0], /start\s+""\s+"%URL%"/i, 'yxy-launcher.bat 首次启动 :up 必须调用 start "" "%URL%" 打开控制台网页');
  assert.match(upMatch[0], /timeout\s+\/t\s+3/i, 'yxy-launcher.bat :up 弹网页后应自动 3 秒关闭黑窗');
  assert.doesNotMatch(upMatch[0], /^\s*pause\b/im, 'yxy-launcher.bat :up 不应停在 pause');

  const runningMatch = launcher.match(/:running[\s\S]*?:stop/);
  assert.ok(runningMatch, 'yxy-launcher.bat 应包含 :running 到 :stop 分支');
  assert.match(runningMatch[0], /timeout\s+\/t\s+3/i, 'yxy-launcher.bat :running 弹网页后应自动 3 秒关闭黑窗');
  assert.doesNotMatch(runningMatch[0], /^\s*pause\b/im, 'yxy-launcher.bat :running 不应停在 pause');

  // 日志必须写入 data 目录而非程序根目录 %~dp0launcher-run.log
  assert.doesNotMatch(launcher, /%~dp0launcher-run\.log/i, 'yxy-launcher.bat 不应把 launcher-run.log 写入程序根目录');
  assert.match(launcher, /set\s+"LOG_DIR=%~dp0data"/i, 'yxy-launcher.bat 便携模式日志应写入 %~dp0data');
  assert.match(launcher, /%LOCALAPPDATA%\\YuanXiaoYuan\\data/i, 'yxy-launcher.bat 安装模式日志应写入 LOCALAPPDATA\\YuanXiaoYuan\\data');

  // 两个脚本启动 ocr-server.py 前必须检测 python 并过滤 WindowsApps 微软商店假桩，避免无 Python 电脑弹窗
  for (const [name, src] of [['yxy-launcher.bat', launcher], ['start-console.bat', consoleBat]]) {
    assert.match(src, /where\s+"%PY%"/i, `${name} 必须通过 where "%PY%" 检测 Python 可用性后再拉起 ocr-server.py`);
    assert.match(src, /findstr\s+\/i\s+\/v\s+\/c:"\\WindowsApps"/i, `${name} 必须过滤 \\WindowsApps 假桩防止弹出 Microsoft Store`);
    assert.match(src, /data\\\.yxy-running/i, `${name} 停服必须清理 data\\.yxy-running`);
    assert.match(src, /data\\\.yxy-watchdog/i, `${name} 停服必须清理 data\\.yxy-watchdog`);
    assert.match(src, /%LOCALAPPDATA%\\YuanXiaoYuan\\data\\\.yxy-running/i, `${name} 停服必须清理安装版 LOCALAPPDATA 运行锁`);
  }
});

test('Inno Setup 契约: 排除 .portable、写入 .installed、升级不删 ocr-sidecar 且清理 node_modules 与 launcher-run.log', () => {
  const iss = fs.readFileSync(path.join(ROOT, 'installer', 'yuanxiaoyuan.iss'), 'utf8');
  assert.match(iss, /Excludes:\s*"\.portable"/i, 'yuanxiaoyuan.iss [Files] 必须排除 .portable');
  assert.match(iss, /SaveStringToFile\([^)]*\.installed/i, 'yuanxiaoyuan.iss 必须在安装完成后写入 {app}\\.installed 标记');

  const installDel = iss.match(/\[InstallDelete\][\s\S]*?(?=\[UninstallDelete\]|\[Messages\]|\[Code\]|$)/i);
  const uninstallDel = iss.match(/\[UninstallDelete\][\s\S]*?(?=\[Messages\]|\[Code\]|$)/i);
  assert.ok(installDel && uninstallDel, 'yuanxiaoyuan.iss 必须包含 [InstallDelete] 与 [UninstallDelete]');
  assert.doesNotMatch(installDel[0], /ocr-sidecar/i, '[InstallDelete] 不得删除用户按需安装的 {app}\\ocr-sidecar');
  assert.match(installDel[0], /\{app\}\\node_modules/i, '[InstallDelete] 必须清理旧 {app}\\node_modules');
  assert.match(installDel[0], /\{app\}\\launcher-run\.log/i, '[InstallDelete] 必须清理 {app}\\launcher-run.log');
  assert.match(uninstallDel[0], /\{app\}\\node_modules/i, '[UninstallDelete] 必须清理 {app}\\node_modules');
  assert.match(uninstallDel[0], /\{app\}\\launcher-run\.log/i, '[UninstallDelete] 必须清理 {app}\\launcher-run.log');
  assert.match(uninstallDel[0], /\{app\}\\ocr-sidecar/i, '[UninstallDelete] 卸载时应清理 {app}\\ocr-sidecar');

  // 安装前/卸载前进程检测与温和关闭守卫（防热覆盖升级文件占用报错）
  assert.match(iss, /function\s+PrepareToInstall\b/i, 'yuanxiaoyuan.iss 必须实现 PrepareToInstall 检测运行中进程');
  assert.match(iss, /function\s+InitializeUninstall\b/i, 'yuanxiaoyuan.iss 必须实现 InitializeUninstall 卸载前进程检测');
  assert.match(iss, /netstat\s+-ano[\s\S]*?:8899/i, 'yuanxiaoyuan.iss 进程检测应核查 8899 端口占用');
  assert.match(iss, /YXY Watchdog/i, 'yuanxiaoyuan.iss 进程检测与关闭应涵盖 YXY Watchdog');
});

test('build-release.mjs Windows npm ci 兼容契约: spawnSync 调用 npm.cmd 须启用 shell', () => {
  const src = fs.readFileSync(path.join(ROOT, 'tools', 'build-release.mjs'), 'utf8');
  assert.match(src, /shell:\s*process\.platform\s*===\s*'win32'/, 'Windows Node 22 下 spawnSync(npm.cmd) 必须启用 shell: process.platform === \'win32\'');
});

test('手机隧道开箱降级契约: 缺失 bin/cloudflared.exe 时未显式指定 provider 自动回落至内置 SSH(localhost.run)', async () => {
  const tmpApp = fs.mkdtempSync(path.join(os.tmpdir(), 'yxy-nocf-'));
  try {
    const logs = [];
    const fakeSpawn = (_cmd, args) => {
      assert.ok(args.includes('nokey@localhost.run'), '缺失 cloudflared.exe 时应自动调用 localhost.run SSH 隧道');
      const proc = new EventEmitter();
      proc.stdout = new EventEmitter();
      proc.stderr = new EventEmitter();
      proc.kill = () => {};
      setImmediate(() => {
        proc.stdout.emit('data', Buffer.from('auto-fallback.app.lhr.life tunneled, https://auto-fallback.app.lhr.life\n'));
      });
      return proc;
    };
    const ps = createPhoneService({
      appDir: tmpApp,
      storage: { cfg: {}, log: (...a) => logs.push(a.join(' ')) },
      monitor: { isRunning: () => false, scheduledGrabs: new Map(), getActivities: () => [], startMonitor: () => {}, stopMonitor: () => {}, cancelScheduled: () => {}, scheduleGrab: () => true },
      grabEngine: { getGrabActive: () => 0, runGrab: async () => false, cancelGrab: () => {} },
      schoolApi: { whoamiCached: async () => null },
      cdpManager: { autoLogin: async () => null },
      idaasUrp: { isSmsPending: () => false, submitSmsCode: () => false },
      port: 8899,
      spawnFn: fakeSpawn,
      sshExe: 'ssh',
    });

    const res = await ps.phoneStart();
    assert.equal(res.ok, true);
    assert.equal(res.provider, 'ssh');
    assert.equal(res.url, 'https://auto-fallback.app.lhr.life');
    ps.phoneStop('单测清理');
  } finally {
    fs.rmSync(tmpApp, { recursive: true, force: true });
  }
});
