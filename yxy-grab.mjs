#!/usr/bin/env node
/**
 * 智慧元小元 · 学生活动抢报名工具
 * 用法:
 *   node yxy-grab.mjs list                     # 查看近期活动(含报名开始时间)
 *   node yxy-grab.mjs whoami                   # 检查 token 是否有效
 *   node yxy-grab.mjs set-token <token>        # 更新 token
 *   node yxy-grab.mjs grab <活动名关键词...>    # 等到报名开始瞬间自动抢
 *       --at "2026-10-21 12:00:00"   覆盖报名开始时间(默认用系统里的 bmkssj)
 *       --interval 200               重试间隔毫秒(默认200, 请勿低于150)
 *       --duration 180               开始后最长持续抢多少秒(默认180)
 *       --burst 3                    开抢瞬间第一轮并发数(默认3)
 *       --dry                        只演练不发请求
 *
 * token 获取: 浏览器登录 https://xg.tjise.edu.cn/stu/#/ 后
 *   F12 控制台执行 localStorage.getItem('xgUniToken') 复制结果
 *   (或运行: node yxy-grab.mjs set-token xxxxx)
 */
import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import { spawnSync } from 'child_process';
import { fileURLToPath } from 'url';

import { resolveDataDir, getDataFiles, migrateLegacyData } from './src/core/paths.mjs';
import { makeSign } from './src/core/clock.mjs';
import { BASE } from './src/school/api.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DATA_DIR = resolveDataDir({ cwd: __dirname });
migrateLegacyData({ legacyDir: __dirname, dataDir: DATA_DIR });
const FILES = getDataFiles(DATA_DIR);
const TOKEN_FILE = FILES.token;

const token = () => (fs.existsSync(TOKEN_FILE) ? fs.readFileSync(TOKEN_FILE, 'utf8').trim() : '');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const log = (...a) => console.log(new Date().toISOString().slice(11, 23), ...a);

/** token 缺失/失效时自动走登录流程修复 */
async function ensureToken() {
  try {
    const r = await fetch(BASE + '/auth/info', { method: 'POST', headers: { 'content-type': 'application/json', token: token() }, body: '{}' });
    const j = await r.json();
    if (j?.code === 1) return true;
  } catch { /* ignore */ }
  console.log('token 缺失或已失效, 自动弹浏览器登录获取 (只需输一次验证码)...');
  spawnSync(process.execPath, [path.join(__dirname, 'yxy-setup.mjs')], { stdio: 'inherit' });
  return !!token();
}

// makeSign 已统一复用 src/core/clock.mjs

async function api(pathname, { method = 'GET', body } = {}) {
  const res = await fetch(BASE + pathname, {
    method,
    headers: {
      'content-type': 'application/json',
      token: token(),
      'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/126.0 Safari/537.36',
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const date = res.headers.get('date');
  let j = null;
  try { j = await res.json(); } catch { /* 非 JSON 响应 */ }
  return { status: res.status, date, json: j };
}

/** 用服务器 Date 头校准本地时钟偏差(ms) = 服务器时间 - 本地时间 */
async function serverOffset() {
  const samples = [];
  for (let i = 0; i < 5; i++) {
    const t0 = Date.now();
    const r = await api('/rjyHd/listActivity', { method: 'POST', body: { pageNum: 1, pageSize: 1 } });
    const rtt = Date.now() - t0;
    if (r.date) {
      const srv = new Date(r.date).getTime() + 500; // Date 头只有秒, 补半秒
      samples.push(srv + rtt / 2 - Date.now());
    }
    await sleep(120);
  }
  return samples.length ? Math.round(samples.reduce((a, b) => a + b, 0) / samples.length) : 0;
}

async function listActivities() {
  const r = await api('/rjyHd/listActivity', { method: 'POST', body: { pageNum: 1, pageSize: 50 } });
  if (!r.json || r.json.code !== 1) {
    console.error('获取活动列表失败:', JSON.stringify(r.json || r.status));
    if (/登|token|login/i.test(JSON.stringify(r.json || ''))) console.error('→ token 可能已过期, 请重新获取: 浏览器登录后控制台执行 localStorage.getItem("xgUniToken"), 再 node yxy-grab.mjs set-token <token>');
    process.exit(1);
  }
  return r.json.data.list;
}

function showList(list) {
  console.log('近期活动 (' + list.length + ' 条):');
  for (const a of list) {
    const state = { 0: '未报名', 1: '已报名', 2: '已选中/通过' }[a.bmzt] ?? ('bmzt=' + a.bmzt);
    console.log(
      `  [${a.hdlx}] ${a.hdmc}\n    id=${a.id}\n    报名: ${a.bmkssj} ~ ${a.bmjssj} | 活动: ${a.hdkssj} | 状态: ${state} | 上限: ${a.bmrssx ?? '?'}`
    );
  }
}

function parseCn(s) {
  // "2026-10-21 12:00:00" 按本地时区解析
  const m = s && s.match(/(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2}):(\d{2})/);
  return m ? new Date(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]).getTime() : null;
}

async function grabOnce(activityId, dry) {
  const ts = Date.now();
  const sign = makeSign(activityId, ts);
  if (dry) return { ok: false, msg: `[dry] 将请求 GET /rjyHdCyr/signUp/${sign}` };
  const r = await api('/rjyHdCyr/signUp/' + sign);
  const code = r.json?.code;
  const msg = r.json?.message || ('HTTP ' + r.status);
  return { ok: code === 1, msg, raw: r.json };
}

function isFatalFail(json) {
  const s = JSON.stringify(json || '');
  // 已报名/报名重复/不在时间范围等无需再重试的情形(保留: 名额满仍可重试以防别人退报)
  return /重复|已经报名|已报名|不在报名时间|活动不存在|报名已结束/.test(s);
}

async function doGrab(keywords, opts) {
  const list = await listActivities();
  let targets;
  if (/^[0-9a-f]{32}$/i.test(keywords[0])) {
    targets = list.filter((a) => a.id.toLowerCase() === keywords[0].toLowerCase());
    if (!targets.length) targets = [{ id: keywords[0], hdmc: '指定ID活动', bmkssj: opts.at, bmjssj: '?' }];
  } else {
    targets = list.filter((a) => keywords.some((k) => a.hdmc.includes(k)));
  }
  if (!targets.length) {
    console.error('未在列表前50条中找到匹配活动, 关键词:', keywords.join(', '));
    showList(list);
    process.exit(1);
  }

  const offset = await serverOffset();
  log(`服务器时钟偏差: ${offset}ms (本地需 ${offset > 0 ? '提前' : '延后'} ${Math.abs(offset)}ms)`);

  for (const t of targets) {
    const T = opts.at ? parseCn(opts.at) : parseCn(t.bmkssj);
    if (!T) { console.error('无法确定报名开始时间, 用 --at 指定'); process.exit(1); }
    const waitMs = T - Date.now() - offset;
    log(`目标: ${t.hdmc}`);
    log(`报名开始: ${t.bmkssj} | 距开抢: ${(waitMs / 1000).toFixed(1)}s`);
    if (waitMs > 0) {
      // 长等待期间每60s刷新一次校准 + 打点
      let remaining = waitMs;
      while (remaining > 60_000) {
        await sleep(Math.min(remaining - 30_000, 60_000));
        remaining = T - Date.now() - offset;
        log(`倒计时 ${(remaining / 1000).toFixed(0)}s`);
      }
      while (Date.now() + offset < T) await sleep(5);
    }
    log('>>> 开抢!');
    const deadline = Date.now() + opts.duration * 1000;
    let n = 0;
    // 第一轮 burst 并发
    const burst = Array.from({ length: opts.burst }, () => grabOnce(t.id, opts.dry));
    const results = await Promise.all(burst);
    for (const r of results) { log(`  尝试#${++n}:`, r.ok ? '✅ 成功!!' : r.msg); if (r.ok) return t; }
    if (results.some((r) => isFatalFail(r.raw))) { log('无需继续重试'); return null; }
    while (Date.now() < deadline) {
      await sleep(opts.interval);
      const r = await grabOnce(t.id, opts.dry);
      log(`  尝试#${++n}:`, r.ok ? '✅ 成功!!' : r.msg);
      if (r.ok) return t;
      if (isFatalFail(r.raw)) { log('无需继续重试'); return null; }
    }
    log('达到持续时间上限, 结束');
  }
  return null;
}

// ---------- CLI ----------
const [, , cmd, ...rest] = process.argv;
const argOf = (name, def) => {
  const i = process.argv.indexOf(name);
  return i > 0 ? process.argv[i + 1] : def;
};
const opts = {
  at: argOf('--at', null),
  interval: Math.max(150, +argOf('--interval', 200)),
  duration: +argOf('--duration', 180),
  burst: +argOf('--burst', 3),
  dry: process.argv.includes('--dry'),
};

(async () => {
  switch (cmd) {
    case 'set-token':
      if (!rest[0]) { console.error('用法: node yxy-grab.mjs set-token <token>'); process.exit(1); }
      fs.writeFileSync(TOKEN_FILE, rest[0].trim());
      console.log('token 已保存');
      break;
    case 'whoami': {
      if (!(await ensureToken())) { console.error('登录未完成, 请重试'); process.exit(1); }
      const r = await api('/auth/info', { method: 'POST', body: {} });
      console.log(JSON.stringify(r.json?.data ?? r.json, null, 2).slice(0, 600));
      break;
    }
    case 'list':
      if (!(await ensureToken())) { console.error('登录未完成, 请重试'); process.exit(1); }
      showList(await listActivities());
      break;
    case 'grab': {
      if (!rest.length) { console.error('用法: node yxy-grab.mjs grab <活动名关键词或32位id>'); process.exit(1); }
      if (!(await ensureToken())) { console.error('登录未完成, 请重试'); process.exit(1); }
      // 只把 flag-value 对之外的参数当关键词
      const FLAGS = ['--at', '--interval', '--duration', '--burst'];
      const kws = [];
      for (let i = 0; i < rest.length; i++) {
        if (FLAGS.includes(rest[i])) { i++; continue; }
        if (!rest[i].startsWith('--')) kws.push(rest[i]);
      }
      if (!kws.length) { console.error('未指定活动关键词'); process.exit(1); }
      await doGrab(kws, opts).catch((e) => {
        console.error('出错:', e.message);
        process.exit(1);
      });
      break;
    }
    default:
      console.log(fs.readFileSync(fileURLToPath(import.meta.url), 'utf8').split('/**')[1].split('*/')[0]);
  }
})();
