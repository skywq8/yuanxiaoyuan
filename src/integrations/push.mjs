/**
 * 外部群推送（企业微信 / 钉钉加签 / 飞书签名校验）与一码通定时推送
 * 保持 8s 请求超时防 webhook 挂起拖住主流程
 */
import crypto from 'crypto';
import { lanUrl } from '../core/storage.mjs';

/**
 * 创建推送服务
 */
export function createPushService({
  storage,
  schoolApi = null,
  port = 8899,
  fetchImpl = globalThis.fetch,
} = {}) {
  let qrTimer = null;
  let lastQrKey = '';

  async function push(title, mdText, atAll = false, extra = {}) {
    const cfg = storage.cfg;
    if (!cfg.webhookUrl || cfg.webhookUrl.includes('在这里粘贴')) {
      storage.log('[推送跳过]', title, '(未配置 webhook)');
      return false;
    }
    try {
      let url = cfg.webhookUrl;
      let body;
      if (cfg.webhookType === 'wecom') {
        body = { msgtype: 'markdown', markdown: { content: mdText } };
        if (atAll) body.markdown.mentioned_list = ['@all'];
      } else if (cfg.webhookType === 'dingtalk') {
        if (cfg.secret) {
          const ts = Date.now();
          const sign = encodeURIComponent(crypto.createHmac('sha256', cfg.secret).update(`${ts}\n${cfg.secret}`).digest('base64'));
          url += `&timestamp=${ts}&sign=${sign}`;
        }
        if (extra.__actionCard) {
          const { text, btns } = extra.__actionCard;
          body = { msgtype: 'actionCard', actionCard: { title, text, btnOrientation: '1', btns }, at: { isAtAll: atAll } };
        } else {
          body = { msgtype: 'markdown', markdown: { title, text: mdText }, at: { isAtAll: atAll } };
        }
      } else if (cfg.webhookType === 'feishu') {
        const elements = [{ tag: 'markdown', content: extra.__card ? extra.__card.text : mdText }];
        if (extra.__card) {
          elements.push({
            tag: 'action',
            actions: extra.__card.buttons.map((b) => ({
              tag: 'button',
              text: { tag: 'plain_text', content: b.title },
              type: 'default',
              url: b.url,
            })),
          });
        } else if (atAll) {
          elements.push({ tag: 'markdown', content: '<at id=all></at>' });
        }
        body = {
          msg_type: 'interactive',
          card: {
            config: { wide_screen_mode: true },
            header: { title: { tag: 'plain_text', content: title }, template: 'blue' },
            elements,
          },
        };
        if (cfg.secret) {
          const ts = Math.floor(Date.now() / 1000);
          body.timestamp = String(ts);
          body.sign = crypto.createHmac('sha256', `${ts}\n${cfg.secret}`).update('').digest('base64');
        }
      } else {
        return false;
      }

      const res = await fetchImpl(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(8000),
      });
      const txt = await res.text();
      const ok = /"errcode":0|"StatusCode":0|"code":0/i.test(txt);
      storage.log(ok ? '[已推送]' : '[推送失败]', title, ok ? '' : txt.slice(0, 160));
      return ok;
    } catch (e) {
      storage.log('[推送异常]', title, e.message);
      return false;
    }
  }

  async function pushMenu() {
    const base = lanUrl(port);
    const btns = [
      { title: '📋 活动列表', url: base + '/#acts' },
      { title: '⚡ 抢报任务', url: base + '/#dash' },
      { title: '⚙️ 设置', url: base + '/#set' },
      { title: '📜 运行日志', url: base + '/#logs' },
    ];
    const text = `**元小元活动助手 · 控制台菜单**\n> 点击按钮直达对应功能页面\n> ${base}`;
    if (storage.cfg.webhookType === 'dingtalk') {
      return push('📖 控制台菜单', text, false, { __actionCard: { text, btns } });
    }
    if (storage.cfg.webhookType === 'feishu') {
      return push('📖 控制台菜单', text, false, { __card: { text, buttons: btns } });
    }
    const md = `**📖 控制台菜单**\n>[📋 活动列表](${base}/#acts)\n>[⚡ 抢报任务](${base}/#dash)\n>[⚙️ 设置](${base}/#set)\n>[📜 运行日志](${base}/#logs)`;
    return push('📖 控制台菜单', md);
  }

  async function fetchQrDataUrl() {
    if (!schoolApi) return null;
    try {
      const r = await schoolApi.api('/rjyYmt/getCode', { method: 'POST', body: {} });
      if (r.json?.code === 1 && r.json.data) return String(r.json.data);
    } catch { /* ignore */ }
    return null;
  }

  async function pushQr(hint = '定时推送') {
    const code = await fetchQrDataUrl();
    if (!code) return false;
    return push('🎫 一码通提醒', `> ${hint}\n> 请打开控制台「一码通」卡片查看最新二维码。`);
  }

  function scheduleQrPush() {
    if (qrTimer) return;
    qrTimer = setInterval(() => {
      const times = Array.isArray(storage.cfg.qrPushTimes) ? storage.cfg.qrPushTimes : [];
      if (!times.length) return;
      const now = new Date();
      const hhmm = `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`;
      const dayKey = `${now.toISOString().slice(0, 10)} ${hhmm}`;
      if (times.includes(hhmm) && lastQrKey !== dayKey) {
        lastQrKey = dayKey;
        pushQr(`定时一码通 (${hhmm})`).catch(() => {});
      }
    }, 30_000);
    if (typeof qrTimer.unref === 'function') qrTimer.unref();
  }

  function stopQrPush() {
    if (qrTimer) {
      clearInterval(qrTimer);
      qrTimer = null;
    }
  }

  return {
    push,
    pushMenu,
    fetchQrDataUrl,
    pushQr,
    scheduleQrPush,
    stopQrPush,
  };
}
