/**
 * 飞书双向长连接机器人（群内指令查询、写操作白名单门控与频率限流提示）
 * @larksuiteoapi/node-sdk 为可选外部依赖，未安装时自动降级不阻塞主服务
 */
import os from 'os';
import path from 'path';
import { createRequire } from 'module';

const require = createRequire(import.meta.url);

export function loadLark() {
  const candidates = [
    process.env.YXY_LARK_SDK_PATH,
    '@larksuiteoapi/node-sdk',
    path.join(os.homedir(), 'node_modules', '@larksuiteoapi', 'node-sdk'),
  ].filter(Boolean);
  for (const target of candidates) {
    try {
      return require(target);
    } catch { /* 继续尝试下一个候选路径 */ }
  }
  return null;
}

/**
 * 创建飞书双向机器人服务
 */
export function createFeishuBot({
  storage,
  monitor = null,
  grabEngine = null,
  schoolApi = null,
  onSmsCode = null,
} = {}) {
  let wsClient = null;
  let restClient = null;
  let botStatus = 'off'; // off | connecting | on | err
  let botError = '';
  let larkStarted = false;
  let feishuTokenDenied = false;
  let lastDeniedLogAt = 0;

  function isUserAllowed(senderId) {
    const allow = Array.isArray(storage.cfg.feishuAllowUsers)
      ? storage.cfg.feishuAllowUsers.map((x) => String(x || '').trim()).filter(Boolean)
      : [];
    if (!allow.length) return true;
    const id = String(senderId || '');
    return allow.some((k) => id.includes(k));
  }

  function feishuDeniedOnce(senderId, cmd) {
    if (Date.now() - lastDeniedLogAt > 60_000) {
      lastDeniedLogAt = Date.now();
      storage.log(`⛔ 飞书写指令被白名单拦截: sender=${senderId || 'unknown'} cmd=${cmd}`);
    }
  }

  async function replyText(chatId, text) {
    if (!restClient || !chatId) return false;
    try {
      await restClient.im.message.create({
        params: { receive_id_type: 'chat_id' },
        data: {
          receive_id: chatId,
          msg_type: 'text',
          content: JSON.stringify({ text: String(text || '') }),
        },
      });
      return true;
    } catch (e) {
      storage.log('飞书回复文本失败:', e.message);
      return false;
    }
  }

  async function replyCard(chatId, title, md) {
    if (!restClient || !chatId) return false;
    try {
      const card = {
        config: { wide_screen_mode: true },
        header: { title: { tag: 'plain_text', content: title }, template: 'blue' },
        elements: [{ tag: 'markdown', content: md }],
      };
      await restClient.im.message.create({
        params: { receive_id_type: 'chat_id' },
        data: {
          receive_id: chatId,
          msg_type: 'interactive',
          content: JSON.stringify(card),
        },
      });
      return true;
    } catch (e) {
      storage.log('飞书回复卡片失败:', e.message);
      return false;
    }
  }

  async function handleFeishuCommand(chatId, raw, senderId) {
    const cmd = String(raw || '').trim();
    if (!cmd) return;

    // 6 位纯数字：视为统一认证短信验证码
    if (/^\d{6}$/.test(cmd) && onSmsCode) {
      if (!isUserAllowed(senderId)) {
        feishuDeniedOnce(senderId, 'SMS');
        return replyText(chatId, '无权提交验证码（不在白名单）');
      }
      onSmsCode(cmd);
      return replyText(chatId, '✅ 已收到短信验证码，正在提交统一认证...');
    }

    if (/^(帮助|菜单|help|\?)$/i.test(cmd)) {
      return replyCard(chatId, '元小元 · 指令菜单', [
        '**「活动」** — 查看近期可抢活动',
        '**「状态」** — 监控与已预约数量',
        '**「统计」** — 已报名数/学分/参与次数',
        '**「抢 #编号 / 关键词」** — 立即补抢',
        '**「取消抢 关键词」** — 停止抢报/取消预约',
        '**「启动监控」/「停止监控」** — 开关监控',
      ].join('\n'));
    }

    // 写操作统一过白名单门控
    const isWrite = /^(抢|取消抢|取消报名|启动监控|停止监控)/.test(cmd);
    if (isWrite && !isUserAllowed(senderId)) {
      feishuDeniedOnce(senderId, cmd);
      return replyText(chatId, '⛔ 该写指令仅限白名单成员发送');
    }

    if (cmd === '状态') {
      const running = monitor?.isRunning() ? '运行中' : '已停止';
      const sch = monitor?.scheduledGrabs?.size || 0;
      return replyCard(chatId, '📊 运行状态', `> 监控: **${running}**\n> 已预约: **${sch} 场**\n> 抢报中: **${grabEngine?.getGrabActive() || 0} 场**`);
    }

    if (cmd === '活动') {
      const acts = monitor?.getActivities() || [];
      const lines = acts.slice(0, 10).map((a, i) => `${i + 1}. ${a.hdmc}（${a.bmkssj || '-'}）`);
      return replyCard(chatId, '📋 近期活动', lines.length ? lines.join('\n') : '暂无缓存活动');
    }

    if (cmd === '统计') {
      const es = typeof monitor?.getEnrolledStats === 'function'
        ? monitor.getEnrolledStats()
        : (() => {
          const enrolled = (monitor?.getActivities() || []).filter((a) => a.bmzt === 1);
          const dc = monitor?.detailCache;
          const credits = enrolled.reduce((s, a) => s + (parseFloat(dc?.get?.(a.id)?.xf ?? a.xf) || 0), 0);
          return { enrolledCount: enrolled.length, credits };
        })();
      const stats = schoolApi ? await schoolApi.getUserStats().catch(() => null) : null;
      return replyCard(chatId, '📊 我的统计', `> 已报名: **${es.enrolledCount} 场**\n> 已报名学分: **${es.credits} 分**\n> 累计参与: **${stats?.cycs ?? '-'} 次**`);
    }

    if (cmd === '启动监控') {
      monitor?.startMonitor();
      return replyText(chatId, '🟢 监控已启动');
    }

    if (cmd === '停止监控') {
      monitor?.stopMonitor();
      return replyText(chatId, '⏹️ 监控已停止');
    }

    if (cmd.startsWith('抢 ')) {
      const kw = cmd.slice(2).trim();
      const target = monitor?.resolveActNo(kw) || (monitor?.getActivities() || []).find((a) => (a.hdmc || '').includes(kw));
      if (!target) return replyText(chatId, `未找到匹配活动: ${kw}`);
      grabEngine?.runGrab(target).catch(() => {});
      return replyText(chatId, `⚡ 已触发抢报: ${target.hdmc}`);
    }

    if (cmd.startsWith('取消抢 ')) {
      const kw = cmd.slice(4).trim();
      const target = monitor?.resolveActNo(kw) || (monitor?.getActivities() || []).find((a) => (a.hdmc || '').includes(kw));
      if (!target) return replyText(chatId, `未找到匹配活动: ${kw}`);
      grabEngine?.cancelGrab(target.id);
      monitor?.cancelScheduled(target.id, '飞书指令取消');
      return replyText(chatId, `🛑 已停止/取消: ${target.hdmc}`);
    }
  }

  function startFeishuBot() {
    const { feishuAppId, feishuAppSecret } = storage.cfg;
    if (!feishuAppId || !feishuAppSecret) {
      botStatus = 'off';
      botError = '';
      return false;
    }
    const lark = loadLark();
    if (!lark) {
      botStatus = 'err';
      botError = '未安装可选依赖 @larksuiteoapi/node-sdk';
      storage.log('ℹ️ 飞书长连接未启动:', botError);
      return false;
    }
    try {
      stopFeishuBot();
      botStatus = 'connecting';
      restClient = new lark.Client({ appId: feishuAppId, appSecret: feishuAppSecret });
      const dispatcher = new lark.EventDispatcher({}).register({
        'im.message.receive_v1': async (data) => {
          try {
            const msg = data?.message;
            if (!msg || msg.message_type !== 'text') return;
            const parsed = JSON.parse(msg.content || '{}');
            const text = String(parsed.text || '').replace(/@_user_\d+\s*/g, '').trim();
            const senderId = data?.sender?.sender_id?.open_id || '';
            await handleFeishuCommand(msg.chat_id, text, senderId);
          } catch { /* ignore */ }
        },
      });
      wsClient = new lark.WSClient({ appId: feishuAppId, appSecret: feishuAppSecret, loggerLevel: lark.LoggerLevel.error });
      wsClient.start({ eventDispatcher: dispatcher });
      larkStarted = true;
      feishuTokenDenied = false;
      botStatus = 'on';
      botError = '';
      storage.log('🤖 飞书双向长连接已启动');
      return true;
    } catch (e) {
      larkStarted = false;
      botStatus = 'err';
      botError = e.message || String(e);
      if (/21001|Access denied/i.test(botError)) feishuTokenDenied = true;
      storage.log('⚠️ 飞书长连接启动失败:', botError);
      return false;
    }
  }

  function stopFeishuBot() {
    wsClient = null;
    restClient = null;
    larkStarted = false;
    botStatus = 'off';
  }

  async function checkFeishuApp() {
    const { feishuAppId, feishuAppSecret } = storage.cfg;
    if (!feishuAppId || !feishuAppSecret) {
      return { ok: false, error: '尚未填写 App ID / App Secret' };
    }
    try {
      const body = JSON.stringify({ app_id: feishuAppId, app_secret: feishuAppSecret });
      const probe = async (url) => {
        const r = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body, signal: AbortSignal.timeout(8000) });
        const j = await r.json();
        return { code: j.code, msg: j.msg || '', ok: j.code === 0 && Boolean(j.tenant_access_token) };
      };
      const internal = await probe('https://open.feishu.cn/open-apis/auth/v3/tenant_access_token/internal');
      const standard = await probe('https://open.feishu.cn/open-apis/auth/v3/tenant_access_token');
      const anyOk = internal.ok || standard.ok;
      feishuTokenDenied = !anyOk && internal.code === 21001 && standard.code === 21001;
      let diag;
      if (anyOk && !internal.ok) diag = '标准接口通, internal 被策略拦 → 双向已用标准接口凭证恢复';
      else if (anyOk) diag = '✅ 凭证有效, 双接口都通';
      else if (feishuTokenDenied) diag = '❌ 双接口都被 21001 平台策略拦 → 查开发者后台 IP 白名单、发布状态与可用范围';
      else diag = '❌ 详见 internal/standard 的 code/msg';
      if (anyOk) startFeishuBot();
      return {
        ok: anyOk,
        msg: diag,
        internal,
        standard,
        error: anyOk ? '' : `${diag} | internal: code=${internal.code} ${internal.msg} | standard: code=${standard.code} ${standard.msg}`,
      };
    } catch (e) {
      return { ok: false, error: e.message };
    }
  }

  return {
    startFeishuBot,
    stopFeishuBot,
    checkFeishuApp,
    handleFeishuCommand,
    replyText,
    replyCard,
    getStatus: () => ({
      started: larkStarted,
      configured: Boolean(storage.cfg.feishuAppId && storage.cfg.feishuAppSecret),
      tokenDenied: feishuTokenDenied,
      status: botStatus,
      error: botError,
    }),
  };
}
