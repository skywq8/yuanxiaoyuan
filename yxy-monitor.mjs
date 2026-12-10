#!/usr/bin/env node
/**
 * 智慧元小元 · 活动实时监控 + 群机器人推送 + 到点自动抢
 *
 * 用法:
 *   node yxy-monitor.mjs                # 常驻监控(默认每30秒轮询一次)
 *   node yxy-monitor.mjs --once         # 只跑一轮(测试用)
 *   node yxy-monitor.mjs --interval 20  # 自定义轮询间隔(秒)
 *   node yxy-monitor.mjs test           # 发一条测试消息到群里, 验证 webhook 是否配好
 *
 * 功能:
 *   1. 发现新活动 → 立即推送群提醒(名称/类型/地点/报名开始时间/抢报命令提示)
 *   2. 报名开始前 10分钟 / 1分钟 两次倒计时提醒
 *   3. 名字命中 autoGrab 关键词的活动, 报名一开自动抢, 结果回推群里
 *
 * 配置文件: yxy-monitor.json (首次运行自动生成模板, 填 webhook 即可)
 *   {
 *     "webhookType": "wecom" | "dingtalk" | "feishu",
 *     "webhookUrl":  "群机器人 webhook 地址",
 *     "secret":      "钉钉加签密钥(没用加签就留空)",
 *     "pollIntervalSec": 30,
 *     "preNotifyMinutes": [10, 1],
 *     "autoGrab": ["编程", "CTF"],
 *     "atAll": false
 *   }
 *
 * 群机器人 webhook 获取方法:
 *   企业微信: 群右键 → 添加群机器人 → 创建 → 复制 webhook 地址
 *   钉钉:     群设置 → 机器人 → 添加「自定义」机器人 → 安全设置选「加签」或「自定义关键词: 活动」
 *   飞书:     群设置 → 群机器人 → 添加「自定义机器人」→ 复制 webhook
 */
import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import { spawnSync } from 'child_process';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const TOKEN_FILE = path.join(__dirname, 'yxy-token.txt');
const CFG_FILE = path.join(__dirname, 'yxy-monitor.json');
const STATE_FILE = path.join(__dirname, 'yxy-monitor-state.json');
const BASE = 'https://xg.tjise.edu.cn/dr/api';
const AES_KEY = Buffer.from('PrWHFY6wDrmtr5TM');

const token = () => (fs.existsSync(TOKEN_FILE) ? fs.readFileSync(TOKEN_FILE, 'utf8').trim() : '');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);

// ---------- 配置 ----------
function loadConfig() {
  if (!fs.existsSync(CFG_FILE)) {
    const tpl = {
      webhookType: 'wecom',
      webhookUrl: '在这里粘贴群机器人的webhook地址',
      secret: '',
      pollIntervalSec: 30,
      preNotifyMinutes: [10, 1],
      autoGrab: [],
      atAll: false,
    };
    fs.writeFileSync(CFG_FILE, JSON.stringify(tpl, null, 2));
    console.log('已生成配置模板 ' + CFG_FILE);
    console.log('→ 请填入 webhookUrl (群机器人地址), 然后重新运行。不填也能跑, 提醒只会打印在窗口里。');
    // 继续运行而非退出, 方便先只做监控
  }
  return JSON.parse(fs.readFileSync(CFG_FILE, 'utf8'));
}

// ---------- API ----------
function makeSign(activityId, ts) {
  const d = crypto.createCipheriv('aes-128-ecb', AES_KEY, null);
  d.setAutoPadding(true);
  return Buffer.concat([d.update(`${activityId},${ts}`), d.final()]).toString('hex').toUpperCase();
}

async function api(pathname, { method = 'GET', body } = {}) {
  const res = await fetch(BASE + pathname, {
    method,
    headers: { 'content-type': 'application/json', token: token() },
    body: body ? JSON.stringify(body) : undefined,
  });
  let j = null;
  try { j = await res.json(); } catch { /* ignore */ }
  return { status: res.status, json: j };
}

const parseCn = (s) => {
  const m = s && s.match(/(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2}):(\d{2})/);
  return m ? new Date(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]).getTime() : null;
};

/** token 缺失/失效时自动弹浏览器登录修复 */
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

async function listActivities() {
  const r = await api('/rjyHd/listActivity', { method: 'POST', body: { pageNum: 1, pageSize: 50 } });
  if (!r.json || r.json.code !== 1) throw new Error('拉取活动列表失败: ' + JSON.stringify(r.json || r.status));
  return r.json.data.list;
}

// ---------- 群机器人推送 ----------
async function push(cfg, title, mdText, atAll = false) {
  if (!cfg.webhookUrl || cfg.webhookUrl.includes('在这里粘贴')) {
    log('[推送跳过] 未配置 webhook:', title);
    return false;
  }
  try {
    let url = cfg.webhookUrl, body;
    if (cfg.webhookType === 'wecom') {
      body = { msgtype: 'markdown', markdown: { content: mdText } };
      if (atAll) body.markdown.mentioned_list = ['@all'];
    } else if (cfg.webhookType === 'dingtalk') {
      if (cfg.secret) {
        const ts = Date.now();
        const sign = encodeURIComponent(
          crypto.createHmac('sha256', cfg.secret).update(`${ts}\n${cfg.secret}`).digest('base64')
        );
        url += `&timestamp=${ts}&sign=${sign}`;
      }
      body = { msgtype: 'markdown', markdown: { title, text: mdText }, at: { isAtAll: atAll } };
    } else if (cfg.webhookType === 'feishu') {
      body = {
        msg_type: 'interactive',
        card: {
          config: { wide_screen_mode: true },
          header: { title: { tag: 'plain_text', content: title }, template: 'blue' },
          elements: [{ tag: 'markdown', content: mdText }],
        },
      };
      if (atAll) body.card.elements.push({ tag: 'markdown', content: '<at id=all></at>' });
    } else {
      throw new Error('未知 webhookType: ' + cfg.webhookType);
    }
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    const txt = await res.text();
    const ok = /"errcode":0|"StatusCode":0|"code":0/i.test(txt);
    log(ok ? '[已推送]' : '[推送失败]', title, ok ? '' : txt.slice(0, 200));
    return ok;
  } catch (e) {
    log('[推送异常]', title, e.message);
    return false;
  }
}

// ---------- 报名 ----------
async function grabOnce(activityId) {
  const r = await api('/rjyHdCyr/signUp/' + makeSign(activityId, Date.now()));
  return { ok: r.json?.code === 1, msg: r.json?.message || 'HTTP ' + r.status, raw: r.json };
}
const fatal = (j) => /重复|已经报名|已报名|不在报名时间|活动不存在|报名已结束/.test(JSON.stringify(j || ''));

async function autoGrab(cfg, act) {
  log(`>>> 自动抢: ${act.hdmc}`);
  await push(cfg, '🎯 开始自动抢报名', `**${act.hdmc}**\n报名已开始, 正在自动抢...`);
  const deadline = Date.now() + 180_000;
  let n = 0;
  while (Date.now() < deadline) {
    const r = await grabOnce(act.id);
    log(`  尝试#${++n}:`, r.ok ? '✅ 成功' : r.msg);
    if (r.ok) {
      await push(cfg, '✅ 报名成功!', `**${act.hdmc}**\n第 ${n} 次尝试成功, 记得按时参加!`, true);
      return true;
    }
    if (fatal(r.raw)) {
      await push(cfg, '⚠️ 自动抢停止', `**${act.hdmc}**\n${r.msg}`);
      return false;
    }
    await sleep(200);
  }
  await push(cfg, '⏰ 自动抢超时', `**${act.hdmc}**\n持续3分钟未成功, 请手动处理`);
  return false;
}

// ---------- 状态 ----------
const loadState = () => (fs.existsSync(STATE_FILE) ? JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')) : { knownIds: [], notified: {} });
const saveState = (s) => fs.writeFileSync(STATE_FILE, JSON.stringify(s));

function fmtAct(a) {
  const bmT = parseCn(a.bmkssj);
  const left = bmT ? Math.max(0, bmT - Date.now()) : 0;
  const leftStr = left > 0 ? `**${Math.floor(left / 60000)} 分钟后开始**` : '**已开始**';
  return (
    `**${a.hdmc}**\n` +
    `> 类型: ${a.hdlx} | 地点: ${a.hddd || '待定'}\n` +
    `> 报名: ${a.bmkssj} ~ ${a.bmjssj} (${leftStr})\n` +
    `> 活动时间: ${a.hdkssj}\n` +
    `> id: \`${a.id}\``
  );
}

// ---------- 主循环 ----------
async function cycle(cfg, state, firstRound) {
  const list = await listActivities();
  const now = Date.now();
  const fresh = list.filter((a) => !state.knownIds.includes(a.id));

  if (firstRound) {
    log(`基线建立: ${list.length} 条活动(首轮不推送)`);
  } else if (fresh.length) {
    for (const a of fresh) {
      const bmT = parseCn(a.bmkssj);
      const late = bmT && bmT < now ? '(报名已开始!)' : '';
      await push(cfg, '🔔 发现新活动', fmtAct(a) + (late ? `\n> ${late}` : ''), false);
    }
  }

  // 报名开始前倒计时提醒 + 到点自动抢
  for (const a of list) {
    const bmT = parseCn(a.bmkssj);
    if (!bmT || bmT <= now) {
      if (bmT && now - bmT < 120_000 && (cfg.autoGrab || []).some((k) => a.hdmc.includes(k)) && !state.notified[a.id + ':grab']) {
        state.notified[a.id + ':grab'] = 1;
        await autoGrab(cfg, a);
      }
      continue;
    }
    for (const min of cfg.preNotifyMinutes || []) {
      const key = a.id + ':pre' + min;
      const diff = bmT - now;
      if (diff <= min * 60_000 && diff > min * 60_000 - 45_000 && !state.notified[key]) {
        state.notified[key] = 1;
        await push(cfg, `⏳ ${min} 分钟后开始报名`, fmtAct(a), min <= 1);
      }
    }
  }

  state.knownIds = list.map((a) => a.id);
  saveState(state);
}

async function main() {
  const cfg = loadConfig();
  const once = process.argv.includes('--once');
  const ivIdx = process.argv.indexOf('--interval');
  const interval = (ivIdx > 0 ? +process.argv[ivIdx + 1] : cfg.pollIntervalSec || 30) * 1000;

  if (process.argv[2] === 'test') {
    await push(cfg, '🤖 元小元监控已上线', '测试消息: 通道畅通! 新活动和报名提醒会推到这里。');
    return;
  }
  if (!(await ensureToken())) { console.error('登录未完成, 请重试: node yxy-monitor.mjs'); process.exit(1); }

  const state = loadState();
  log('监控启动, 每', interval / 1000, '秒轮询一次; autoGrab 关键词:', JSON.stringify(cfg.autoGrab || []));
  let first = !state.knownIds.length;
  do {
    try { await cycle(cfg, state, first); first = false; }
    catch (e) { log('本轮出错:', e.message); }
    if (!once) await sleep(interval);
  } while (!once);
}

main();
