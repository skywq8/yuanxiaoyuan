/**
 * 本地会话与 CSRF 校验、手机远程访问（配对码 + Cloudflare 隧道 + 受限白名单路由）
 * 安全红线：远程会话严禁访问配置修改、关停、增删账号等高危接口
 */
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { spawn } from 'child_process';
import { stripTags } from '../core/security.mjs';
import { getClockCalibratedAt, getClockOffset } from '../core/clock.mjs';

export const SESSION_TTL = 8 * 3600_000;
export const DENIED_REMOTE = { ok: false, error: '远程访问未配对: 请在电脑上开启「手机访问」并用配对码绑定会话' };

export function findSshExe() {
  const winSsh = 'C:\\WINDOWS\\System32\\OpenSSH\\ssh.exe';
  if (process.platform === 'win32' && fs.existsSync(winSsh)) return winSsh;
  return 'ssh';
}

/**
 * 创建手机访问与会话安全管理器
 */
export function createPhoneService({
  appDir = process.cwd(),
  storage,
  monitor,
  grabEngine,
  schoolApi,
  cdpManager,
  idaasUrp,
  port = 8899,
  getReport = async () => ({ ok: false, error: '未就绪' }),
  spawnFn = spawn,
  sshExe = findSshExe(),
} = {}) {
  const sessions = new Map(); // sid -> { ts, remote }
  const PHONE = {
    on: false,
    url: '',
    provider: 'cloudflared',
    edgeReady: false,
    edgeError: '',
    proc: null,
    starting: false,
    want: false,
    restarts: 0,
    lastAlert: 0,
    pairCode: '',
    pairExpire: 0,
    pairFails: [],
    exe: path.join(appDir, 'bin', 'cloudflared.exe'),
  };

  const newSession = (remote) => {
    const sid = crypto.randomBytes(32).toString('hex');
    sessions.set(sid, { ts: Date.now(), remote });
    return sid;
  };

  const checkSession = (req) => {
    const m = /(?:^|;\s*)yxy_sess=([a-f0-9]{64})/.exec(req.headers.cookie || '');
    const s = m && sessions.get(m[1]);
    if (!s) return null;
    if (Date.now() - s.ts > SESSION_TTL) {
      sessions.delete(m[1]);
      return null;
    }
    return m[1];
  };

  const isLocalReq = (req) => {
    if (req.headers['cf-connecting-ip'] || req.headers['x-forwarded-for']) return false;
    // SSH 反向隧道经 127.0.0.1 转发时 socket 也是回环，必须同时校验 Host 为本机回环以防绕过远程白名单
    const host = String(req.headers.host || '').trim();
    if (host && !/^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/i.test(host)) return false;
    const ra = req.socket?.remoteAddress || '';
    return ra === '127.0.0.1' || ra === '::1' || ra === '::ffff:127.0.0.1';
  };

  const originOk = (req) => {
    const o = req.headers.origin;
    if (!o) return true;
    return o === 'http://' + (req.headers.host || '') || o === 'https://' + (req.headers.host || '');
  };

  function phoneNewPairCode() {
    PHONE.pairCode = String(crypto.randomInt(0, 1000000)).padStart(6, '0');
    PHONE.pairExpire = Date.now() + 5 * 60_000;
    return PHONE.pairCode;
  }

  function phoneStop(reason = '') {
    PHONE.want = false;
    if (PHONE.proc) {
      try { PHONE.proc.kill(); } catch { /* ignore */ }
      PHONE.proc = null;
    }
    const hadSessions = sessions.size > 0;
    sessions.clear();
    PHONE.on = false;
    PHONE.url = '';
    PHONE.edgeReady = false;
    PHONE.edgeError = '';
    PHONE.pairCode = '';
    PHONE.pairExpire = 0;
    storage.log(`📱 手机访问已关闭${reason ? '(' + reason + ')' : ''}${hadSessions ? ', 已配对的手机会话全部撤销' : ''}`);
  }

  async function phoneStart(opts = {}) {
    if (PHONE.on || PHONE.starting) return { ok: true, on: PHONE.on, url: PHONE.url, provider: PHONE.provider };
    let provider = opts?.provider === 'ssh' || (!opts?.provider && storage?.cfg?.phoneTunnel === 'ssh')
      ? 'ssh'
      : 'cloudflared';
    if (provider === 'cloudflared' && !fs.existsSync(PHONE.exe)) {
      provider = 'ssh';
      storage.log('ℹ️ 未检测到 bin/cloudflared.exe，已自动回落至内置 SSH 公网隧道 (localhost.run)');
    }
    PHONE.starting = true;
    PHONE.want = true;
    PHONE.provider = provider;
    PHONE.edgeReady = provider === 'ssh';
    PHONE.edgeError = '';
    try {
      const cmd = provider === 'cloudflared' ? PHONE.exe : sshExe;
      const args = provider === 'cloudflared'
        ? ['tunnel', '--url', `http://127.0.0.1:${port}`, '--protocol', 'http2', '--edge-ip-version', '4', '--no-autoupdate']
        : [
          '-T',
          '-R', `80:127.0.0.1:${port}`,
          '-o', 'StrictHostKeyChecking=no',
          '-o', process.platform === 'win32' ? 'UserKnownHostsFile=NUL' : 'UserKnownHostsFile=/dev/null',
          '-o', 'ServerAliveInterval=30',
          '-o', 'ServerAliveCountMax=3',
          '-o', 'ExitOnForwardFailure=yes',
          '-o', 'BatchMode=yes',
          'nokey@localhost.run',
        ];
      const urlRe = provider === 'cloudflared'
        ? /https:\/\/[a-z0-9-]+\.trycloudflare\.com/i
        : /https:\/\/[a-z0-9][a-z0-9.-]*\.lhr\.life/i;
      const env = provider === 'cloudflared'
        ? { ...process.env, GODEBUG: process.env.GODEBUG ? `${process.env.GODEBUG},tlsmlkem=0` : 'tlsmlkem=0' }
        : process.env;

      const proc = spawnFn(cmd, args, {
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'pipe'],
        env,
      });
      PHONE.proc = proc;
      phoneNewPairCode();
      const url = await new Promise((resolve, reject) => {
        let settled = false;
        let tail = '';
        const finish = (fn, val) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          fn(val);
        };
        const timer = setTimeout(() => finish(reject, new Error('隧道启动超时(25s)，请检查网络后重试')), 25_000);
        const onData = (buf) => {
          const chunk = String(buf || '');
          const combined = tail + chunk;
          if (provider === 'cloudflared') {
            if (/Registered tunnel connection/i.test(chunk)) {
              PHONE.edgeReady = true;
              PHONE.edgeError = '';
              storage.log('🌐 Cloudflare 边缘隧道已建立连接');
            }
            if (/\bERR\b|status 429/i.test(chunk)) {
              const errLine = chunk.split(/\r?\n/).find((l) => /\bERR\b|status 429/i.test(l));
              if (errLine) {
                PHONE.edgeError = errLine.trim().slice(0, 140);
                storage.log('⚠️ cloudflared:', PHONE.edgeError);
              }
            }
          }
          // 先在完整 chunk/combined 上匹配 URL，防止 localhost.run 紧跟 8KB 字符画二维码把开头 URL 裁掉
          const m = urlRe.exec(chunk) || urlRe.exec(combined);
          tail = combined.slice(-800);
          if (m) finish(resolve, m[0]);
        };
        proc.stdout?.on('data', onData);
        proc.stderr?.on('data', onData);
        proc.on('error', (err) => finish(reject, new Error(`启动 ${provider} 隧道失败: ${err.message}`)));
        proc.on('exit', (code) => {
          if (!settled) {
            const hint = tail.trim().split(/\r?\n/).slice(-2).join(' | ').slice(0, 160);
            finish(reject, new Error(`隧道进程提前退出(code=${code})${hint ? ': ' + hint : ''}`));
          } else if (PHONE.on) {
            sessions.clear();
            PHONE.on = false;
            PHONE.url = '';
            PHONE.edgeReady = false;
            PHONE.proc = null;
            PHONE.pairCode = '';
            PHONE.pairExpire = 0;
            storage.log(`📱 手机隧道已断开(code=${code})，需要时请重新开启`);
          }
        });
      });
      PHONE.on = true;
      PHONE.url = url;
      storage.log(`📱 手机访问已开启(${provider === 'ssh' ? 'localhost.run SSH' : 'Cloudflare'}): ${url}`);
      return { ok: true, on: true, url, provider, edgeReady: PHONE.edgeReady, pairCode: PHONE.pairCode, expire: PHONE.pairExpire, pairExpire: PHONE.pairExpire };
    } catch (e) {
      storage.log('⚠️ 手机访问启动失败:', e.message || String(e));
      phoneStop('启动失败');
      return { ok: false, error: e.message || String(e) };
    } finally {
      PHONE.starting = false;
    }
  }

  const phoneRoutes = {
    'GET /api/phone/pair-state': async () => ({
      ok: true,
      on: PHONE.on,
      url: PHONE.url,
      pairExpire: PHONE.pairExpire,
    }),
    'POST /api/phone/pair': async (b, _q, req, res) => {
      const ip = String(req.headers['cf-connecting-ip'] || req.headers['x-forwarded-for'] || req.socket?.remoteAddress || '');
      const now = Date.now();
      PHONE.pairFails = PHONE.pairFails.filter((x) => now - x.ts < 60_000);
      if (PHONE.pairFails.filter((x) => x.ip === ip).length >= 5) {
        return { ok: false, error: '尝试过于频繁，请 60 秒后再试' };
      }
      if (!PHONE.on || !PHONE.pairCode || now > PHONE.pairExpire) {
        return { ok: false, error: '配对码已失效，请在电脑端重新生成' };
      }
      if (String(b?.code || '').trim() !== PHONE.pairCode) {
        PHONE.pairFails.push({ ip, ts: now });
        return { ok: false, error: '配对码错误' };
      }
      PHONE.pairCode = '';
      PHONE.pairExpire = 0;
      const sid = newSession(true);
      res.setHeader('set-cookie', `yxy_sess=${sid}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${Math.floor(SESSION_TTL / 1000)}`);
      return { ok: true };
    },
    'GET /api/phone/state': async () => {
      const user = await schoolApi.whoamiCached();
      return {
        ok: true,
        user: user ? { xm: stripTags(user.xm), xh: user.xh } : null,
        monitor: monitor.isRunning(),
        scheduled: monitor.scheduledGrabs.size,
        grabActive: grabEngine.getGrabActive(),
        clockOffset: getClockOffset(),
        clockCalibratedAt: getClockCalibratedAt(),
        smsPending: idaasUrp.isSmsPending(),
      };
    },
    'POST /api/phone/monitor': async (b) => {
      if (b?.action === 'start') monitor.startMonitor();
      else monitor.stopMonitor();
      return { ok: true, monitor: monitor.isRunning() };
    },
    'GET /api/phone/report': async () => getReport(),
    'POST /api/phone/grab': async (b) => {
      const target = monitor.getActivities().find((a) => String(a.id) === String(b?.id || ''));
      if (!target) return { ok: false, error: '未找到该活动' };
      grabEngine.runGrab(target).catch(() => {});
      return { ok: true };
    },
    'POST /api/phone/stop': async (b) => {
      if (b?.id) grabEngine.cancelGrab(b.id);
      return { ok: true };
    },
    'POST /api/phone/cancel': async (b) => {
      if (b?.id) monitor.cancelScheduled(b.id, '手机端取消');
      return { ok: true };
    },
    'GET /api/phone/logs': async () => ({ ok: true, logs: storage.logs.slice(-80) }),
    'GET /api/phone/acts': async () => ({
      ok: true,
      acts: monitor.getActivities().slice(0, 60).map((a) => ({
        ...a,
        hdmc: stripTags(a.hdmc),
        hddd: stripTags(a.hddd),
        hdlx: stripTags(a.hdlx),
      })),
    }),
    'POST /api/phone/schedule': async (b) => {
      const target = monitor.getActivities().find((a) => String(a.id) === String(b?.id || ''));
      if (!target) return { ok: false, error: '未找到该活动' };
      const ok = monitor.scheduleGrab(target, Boolean(b?.force));
      return { ok, error: ok ? '' : '预约未创建（可能已预约或存在时间冲突）' };
    },
    'POST /api/phone/sms': async (b) => ({ ok: idaasUrp.submitSmsCode(b?.code) }),
    'POST /api/phone/relogin': async () => {
      cdpManager.autoLogin().catch(() => {});
      return { ok: true };
    },
    'POST /api/phone/unpair': async (_b, _q, req) => {
      const sid = checkSession(req);
      if (sid) sessions.delete(sid);
      return { ok: true };
    },
  };

  async function phonePanelData() {
    let qrDataUrl = '';
    if (PHONE.on && PHONE.url) {
      try {
        const { createRequire } = await import('module');
        const req = createRequire(import.meta.url);
        const QR = req(path.join(appDir, 'node_modules/qrcode'));
        qrDataUrl = await QR.toDataURL(PHONE.url, { width: 220, margin: 1 });
      } catch { /* 无 qrcode 时仍返回 URL 与配对码 */ }
    }
    return {
      on: PHONE.on,
      url: PHONE.url,
      provider: PHONE.provider,
      edgeReady: PHONE.edgeReady,
      edgeError: PHONE.edgeError,
      qr: qrDataUrl,
      pairCode: PHONE.pairCode,
      expire: PHONE.pairExpire,
      pairExpire: PHONE.pairExpire,
      paired: sessions.size,
      sessions: sessions.size,
      starting: PHONE.starting,
      restarts: PHONE.restarts,
    };
  }

  // 本机专属手机管理路由（严禁暴露给远程会话；关隧道走 POST /api/phone/toggle 避免与远程停抢 POST /api/phone/stop 撞车）
  const phoneLocalRoutes = {
    'GET /api/phone/panel': async () => ({ ok: true, ...(await phonePanelData()) }),
    'POST /api/phone/start': async (b) => phoneStart(b || {}),
    'POST /api/phone/newcode': async () => ({
      ok: true,
      pairCode: phoneNewPairCode(),
      expire: PHONE.pairExpire,
      pairExpire: PHONE.pairExpire,
    }),
  };

  return {
    PHONE,
    sessions,
    phoneRoutes,
    phoneLocalRoutes,
    phonePanelData,
    isLocalReq,
    originOk,
    checkSession,
    phoneNewPairCode,
    phoneStart,
    phoneStop,
  };
}
