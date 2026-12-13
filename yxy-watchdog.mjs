#!/usr/bin/env node
/**
 * 元小元 · 看门狗 (v33.0)
 * 职责: 每 30s 探测本机控制台 8899 端口; 只在「运行锁 .yxy-running 仍留存」(即异常崩溃, 而非正常关闭) 时
 *       自动拉起 yxy-server.mjs, 拉起成功后向群机器人推送一条告警。30 分钟内重启 ≥3 次则退避 10 分钟并告警。
 * 由 yxy-launcher.bat 随服务一起拉起; 同机只允许一个看门狗实例(锁文件 + PID 存活检查)。
 * 正常关闭路径(总开关 / start-console stop / Ctrl+C)会删除运行锁, 看门狗据此不拉起。
 */
import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import { spawn } from 'child_process';
import { fileURLToPath } from 'url';

import { resolveDataDir, getDataFiles, migrateLegacyData } from './src/core/paths.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DATA_DIR = resolveDataDir({ cwd: __dirname });
migrateLegacyData({ legacyDir: __dirname, dataDir: DATA_DIR });
const FILES = getDataFiles(DATA_DIR);
const WLOCK = FILES.watchdogLock;
const RUNLOCK = FILES.runLock;
const PING_URL = 'http://127.0.0.1:8899/api/state';
const CFG = FILES.config;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const log = (...a) => console.log('[' + new Date().toTimeString().slice(0, 8) + ']', ...a);

// ---------- 互斥: 同机只允许一个看门狗 ----------
try {
  if (fs.existsSync(WLOCK)) {
    const pid = Number(fs.readFileSync(WLOCK, 'utf8').trim());
    let alive = false;
    try { process.kill(pid, 0); alive = true; } catch { alive = false; }
    if (alive) { log('已有看门狗在运行(PID ' + pid + '), 本实例退出'); process.exit(0); }
    log('发现残留锁(PID ' + pid + ' 已消亡), 接管');
  }
  fs.writeFileSync(WLOCK, String(process.pid));
} catch (e) { log('锁文件异常(继续运行): ' + e.message); }
process.on('exit', () => { try { if (fs.readFileSync(WLOCK, 'utf8').trim() === String(process.pid)) fs.unlinkSync(WLOCK); } catch { /* */ } });

// ---------- 配置与推送 (独立于主服务, 服务挂了也能发告警) ----------
let cfg = {};
try { cfg = JSON.parse(fs.readFileSync(CFG, 'utf8')); } catch { /* 无配置只盯不发 */ }
async function pushText(title, text) {
  try {
    if (!cfg.webhookUrl || String(cfg.webhookUrl).includes('在这里粘贴')) return;
    const md = '**' + title + '**\n' + text;
    if (cfg.webhookType === 'dingtalk') {
      let url = cfg.webhookUrl;
      if (cfg.secret) {
        const ts = Date.now();
        const sign = encodeURIComponent(crypto.createHmac('sha256', cfg.secret).update(ts + '\n' + cfg.secret).digest('base64'));
        url += `&timestamp=${ts}&sign=${sign}`;
      }
      await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ msgtype: 'markdown', markdown: { title, text: md } }), signal: AbortSignal.timeout(8000) });
      return;
    }
    if (cfg.webhookType === 'feishu') {
      const payload = { msg_type: 'text', content: { text: title + '\n' + text } };
      if (cfg.secret) {
        const ts = Math.floor(Date.now() / 1000);
        payload.timestamp = String(ts);
        payload.sign = crypto.createHmac('sha256', ts + '\n' + cfg.secret).update('').digest('base64');
      }
      await fetch(cfg.webhookUrl, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload), signal: AbortSignal.timeout(8000) });
      return;
    }
    await fetch(cfg.webhookUrl, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ msgtype: 'markdown', markdown: { content: md } }), signal: AbortSignal.timeout(8000) });
  } catch { /* 推送失败不影响看门狗职责 */ }
}

// ---------- 探测与拉起 ----------
async function ping() {
  try { const r = await fetch(PING_URL, { signal: AbortSignal.timeout(5000) }); return r.ok; } catch { return false; }
}
function findNode() {
  // 便携版/安装版优先用内置 runtime，其次环境变量，最后回落到当前 node 进程或 PATH
  try {
    const bundled = path.join(__dirname, 'runtime', 'node', 'node.exe');
    if (fs.existsSync(bundled)) return bundled;
  } catch { /* 内置 runtime 缺失时继续探测 */ }
  try {
    const envNode = String(process.env.YXY_NODE || '').trim();
    if (envNode && fs.existsSync(envNode)) return envNode;
  } catch { /* 环境变量非法时继续探测 */ }
  try { if (process.execPath && fs.existsSync(process.execPath)) return process.execPath; } catch { /* 回落到 PATH 中的 node */ }
  return 'node';
}
async function restartServer() {
  const node = findNode();
  log('🛡️ 端口失联且运行锁留存 → 自动拉起服务 (' + node + ')');
  const child = spawn(node, [path.join(__dirname, 'yxy-server.mjs')], { cwd: __dirname, detached: true, stdio: 'ignore', windowsHide: true });
  child.unref();
  for (let i = 0; i < 30; i++) {
    await sleep(3000);
    if (await ping()) { log('✅ 服务已恢复 (等待 ' + ((i + 1) * 3) + 's)'); return true; }
  }
  log('❌ 拉起后 90s 仍未就绪');
  return false;
}

// ---------- 主循环 ----------
let fails = 0;
const restartsRecent = [];
async function loop() {
  for (;;) {
    await sleep(30_000);
    try {
      if (await ping()) { fails = 0; continue; }
      fails++;
      if (fails < 2) { log('⚠️ 探测失败 1 次, 下一轮复查'); continue; }
      // 连续 2 次失败: 运行锁还在 = 崩溃; 已被清理 = 正常关闭, 不拉起
      if (!fs.existsSync(RUNLOCK)) { log('服务未运行且运行锁已清理 → 正常关闭, 不拉起'); fails = 0; continue; }
      const now = Date.now();
      while (restartsRecent.length && now - restartsRecent[0] > 30 * 60_000) restartsRecent.shift();
      if (restartsRecent.length >= 3) {
        log('⛔ 30 分钟内已重启 ' + restartsRecent.length + ' 次, 退避 10 分钟');
        await pushText('🛡️ 服务反复崩溃', '30 分钟内已自动重启 ' + restartsRecent.length + ' 次, 看门狗退避 10 分钟。\n> 请人工检查日志/磁盘/端口占用(常见: 端口被占、磁盘满、Node 路径变更)。');
        await sleep(10 * 60_000);
        continue;
      }
      const ok = await restartServer();
      if (ok) {
        restartsRecent.push(now);
        await pushText('🛡️ 服务崩溃已自动恢复', '控制台进程无响应(运行锁留存, 判定为异常退出: 断电/强杀/崩溃), 看门狗已自动拉起。\n> 恢复时间: ' + new Date().toTimeString().slice(0, 8) + '\n> 监控如未运行, 请到控制台点「启动监控」。');
      } else {
        await pushText('🛡️ 服务崩溃且自动拉起失败', '看门狗拉起后 90s 仍未就绪, 请人工到电脑检查。');
      }
      fails = 0;
    } catch (e) { log('看门狗轮异常: ' + (e.message || e)); }
  }
}
log('🐕 看门狗已上线: 每 30s 探测 8899; 异常崩溃自动拉起并推送, 正常关闭不拉起');
loop();
