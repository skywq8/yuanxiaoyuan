/**
 * 校园拓展业务路由子模块（从 yxy-server.mjs 无损拆出，保持单文件 <= 650 行）
 * 覆盖：教务进度/课表、投稿、场地、宣讲会、勤工岗位、工资单与趋势、宿舍考勤、
 *       学校消息与详情（直连 API + CDP 回退）、排行榜、活动足迹、日历订阅 .ics、选课页打开
 */
import { parseCn } from '../school/api.mjs';
import { sanitizeNoticeHtml, stripTags } from '../core/security.mjs';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * 创建校园拓展业务路由表
 */
export function createCampusRoutes({
  storage,
  schoolApi,
  monitor,
  cdpManager,
  idaasUrp,
} = {}) {
  const api = schoolApi.api;
  const token = storage.getToken;
  const whoami = schoolApi.whoami;
  const msgDetailCache = storage.msgDetailCache;

  let trendCache = null;
  let footprintCache = null;

  return {
    'GET /api/urp/progress': async () => idaasUrp.fetchUrpProgress(),

    'GET /api/urp/timetable': async (_b, q) => {
      const week = Number(q?.get('week')) || 0;
      return idaasUrp.fetchUrpTimetable(week);
    },

    'GET /api/manuscripts': async () => {
      const r = await api('/rjyWgzj/listMine', { method: 'POST', body: { pageNum: 1, pageSize: 15 }, tk: token() });
      if (r.json?.code !== 1) return { ok: false, error: '投稿数据拉取失败' };
      const list = (r.json.data?.list || []).map((x) => ({
        id: x.id,
        title: stripTags(x.wgzt),
        type: stripTags(x.ztfl),
        credit: x.tgxf,
        promise: x.cnxf,
        deadline: x.jzrq,
        status: x.zjzt,
      }));
      return { ok: true, list };
    },

    'GET /api/venues': async () => {
      const me = (await whoami())?.xh || '';
      const r = await api('/stu/cdyy/listYy', {
        method: 'POST',
        body: { pageSize: 100, pageNum: 1, shzt: '', cdhfqk: '', syzt: null, search: '', cdId: '', sysj: [], sykssj: '', syjssj: '' },
        tk: token(),
      });
      if (r.json?.code !== 1) return { ok: false, error: '场地预约数据拉取失败' };
      const mine = (r.json.data?.list || []).filter((x) => x.sqrGh === me);
      return {
        ok: true,
        list: mine.map((x) => ({
          id: x.id,
          cdmc: stripTags(x.cdmc),
          kssj: x.hdkssj,
          jssj: x.hdjssj,
          shzt: x.shzt,
          time: x.createTime,
        })),
      };
    },

    'GET /api/timetable': async (_b, q) => {
      const week = q?.get('week') ? new Date(q.get('week')) : new Date();
      const day = (week.getDay() + 6) % 7;
      const start = new Date(week);
      start.setDate(start.getDate() - day);
      start.setHours(0, 0, 0, 0);
      const end = new Date(start);
      end.setDate(end.getDate() + 6);
      end.setHours(23, 59, 59);
      const fmt = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
      const r = await api('/jyJyzdXxkc/kbList', { method: 'POST', body: { kssj: fmt(start), jssj: fmt(end) }, tk: token() });
      return { ok: r.json?.code === 1, start: fmt(start), end: fmt(end), list: r.json?.data || [] };
    },

    'GET /api/xjh': async () => {
      const r = await api('/jyXjh/list', { method: 'POST', body: { pageNum: 1, pageSize: 20 }, tk: token() });
      if (r.json?.code !== 1) return { ok: false, error: '宣讲会拉取失败' };
      const now = Date.now();
      const list = (r.json.data?.list || [])
        .map((x) => ({ id: x.xjhId, title: stripTags(x.xjzt), place: stripTags(x.xjdd), start: x.xjkssj, end: x.xjjssj }))
        .filter((x) => x.start && !/^\d$/.test(x.title || ''))
        .sort((a, b) => (a.start > b.start ? -1 : 1));
      return {
        ok: true,
        count: r.json.data?.count ?? list.length,
        upcoming: list.filter((x) => parseCn(x.start + ':00') > now).slice(0, 8),
        past: list.filter((x) => parseCn(x.start + ':00') <= now).slice(0, 5),
      };
    },

    'GET /api/jobs': async () => {
      const r = await api('/stu/stuSupportJob/getMyList?pageNum=1&pageSize=20', { tk: token() });
      if (r.json?.code !== 1) return { ok: false, error: '岗位数据拉取失败' };
      const rows = r.json.data?.list || r.json.data || [];
      const list = Array.isArray(rows) ? rows : [];
      return {
        ok: true,
        list: list.map((x) => ({
          gwmc: stripTags(x.gwmc || x.gwmcName || x.gwdj || ''),
          gznr: stripTags(x.gznr || x.gzap || ''),
          time: x.kssj || x.tjsj || '',
          zt: x.sqzt || x.zt || '',
        })),
      };
    },

    'GET /api/payrollTrend': async () => {
      if (trendCache && Date.now() - trendCache.ts < 10 * 60_000) return trendCache.data;
      try {
        const months = (await api('/rjyXngzd/getMonthList', { tk: token() })).json?.data || [];
        const trend = [];
        for (const m of months.slice(0, 12)) {
          try {
            const r = await api('/rjyXngzd/getMonth', { method: 'POST', body: { month: m }, tk: token() });
            if (r.json?.code === 1 && r.json.data) {
              trend.push({ month: m, sfgz: parseFloat(r.json.data.sfgz) || 0, jbgz: parseFloat(r.json.data.jbgz) || 0 });
            }
          } catch { /* skip */ }
        }
        trend.reverse();
        trendCache = { ts: Date.now(), data: { ok: true, trend } };
        return trendCache.data;
      } catch (e) {
        return { ok: false, error: e.message };
      }
    },

    'GET /api/payroll': async (_b, q) => {
      const months = (await api('/rjyXngzd/getMonthList', { tk: token() })).json?.data || [];
      const month = q?.get('month') || months[0] || new Date().toISOString().slice(0, 7);
      const r = await api('/rjyXngzd/getMonth', { method: 'POST', body: { month }, tk: token() });
      const d = r.json?.code === 1 ? r.json.data : null;
      return {
        ok: true,
        months,
        month,
        detail: d
          ? {
            sfgz: d.sfgz,
            jbgz: d.jbgz,
            gzjx: d.gzjx,
            wxyj: d.wxyj,
            qqj: d.qqj,
            psbx: d.psbx,
            sxkk: d.sxkk,
            xm: stripTags(d.xm),
            gsmc: stripTags(d.gsmc),
            xzb: stripTags(d.xzb),
          }
          : null,
      };
    },

    'GET /api/messages': async () => {
      const r = await api('/mc/mcMsg/mine?pageNum=1&pageSize=30', { tk: token() });
      if (r.json?.code !== 1) return { ok: false, error: '消息拉取失败' };
      const txtOf = (v) => (typeof v === 'string' ? v : (v && v.text) || '');
      const list = (r.json.data?.list || []).map((m) => ({
        id: m.id,
        title: stripTags((m.textCard && m.textCard.title) || txtOf(m.text).slice(0, 60) || (m.title || '(消息)')).slice(0, 80),
        desc: stripTags((m.textCard && m.textCard.desc) || '').slice(0, 200),
        url: (m.textCard && m.textCard.url) || '',
        read: m.readFlag === 1,
        ts: m.createTime || 0,
        time: m.createTime ? `${new Date(m.createTime).toTimeString().slice(0, 5)} ${new Date(m.createTime).toISOString().slice(5, 10)}` : '',
      })).sort((a, b) => b.ts - a.ts);
      return { ok: true, count: r.json.data?.count ?? list.length, unread: list.filter((x) => !x.read).length, list };
    },

    'GET /api/messages/detail': async (_b, q) => {
      const id = q?.get('id') || '';
      const url = q?.get('url') || '';
      if (!url || !/^https:\/\//.test(url)) return { ok: false, error: '该消息没有可打开的详情链接' };
      if (msgDetailCache.has(id)) return { ok: true, cached: true, ...msgDetailCache.get(id) };

      // ① 优先直连通知 API（秒回且无一次性链接问题）
      const idMatch = url.match(/[?&]id=([0-9A-Za-z]+)/);
      if (idMatch) {
        try {
          const r2 = await api('/stu/stuNotice/info/' + idMatch[1], { tk: token() });
          if (r2.json?.code === 1) {
            const d = r2.json.data || {};
            const html = String(d.tznr || '').replace(/<script[\s\S]*?<\/script>/gi, '');
            if (/未找到该数据|数据已删除/.test(html)) throw new Error('该通知数据已在服务器端删除');
            const atts = [];
            for (const mm of html.matchAll(/<a[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi)) {
              const h = mm[1];
              const n = mm[2].replace(/<[^>]+>/g, '').trim();
              if (/downloadFile|dms\/file|fileServer|\/file\/|attachment|\.(doc|docx|pdf|xls|xlsx|ppt|pptx|zip|rar|jpg|png)(\?|$)/i.test(h)) {
                atts.push({ name: (n || '附件').slice(0, 70), href: h });
              }
            }
            const fbsj = d.fbsj
              ? (() => {
                const t = new Date(Number(d.fbsj) || d.fbsj);
                return `${t.toTimeString().slice(0, 5)} ${t.toISOString().slice(5, 10)}`;
              })()
              : '';
            const out = {
              html: sanitizeNoticeHtml(html),
              text: `${stripTags(d.bt)}\n${html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim()}`,
              attachments: atts,
              pageUrl: url,
              fbr: stripTags(d.fbr),
              fbsj,
            };
            msgDetailCache.set(id, out);
            storage.saveMsgDetail();
            return { ok: true, ...out };
          }
        } catch (e) {
          if (String(e.message).includes('一次性') || String(e.message).includes('已删除')) {
            return { ok: false, error: e.message };
          }
        }
      }

      // ② 回退 CDP 页面提取
      return cdpManager.withLoginFlow(async () => {
        const targets = await cdpManager.ensureCdpBrowser(cdpManager.cdpPort, true, false);
        const page = targets.find((x) => x.type === 'page' && /xg\.tjise\.edu\.cn/.test(x.url)) || targets[0];
        if (!page) return { ok: false, error: '未找到可用浏览器页签' };
        const cdp = await cdpManager.cdpConnect(page.webSocketDebuggerUrl);
        try {
          await cdp.eval(`location.href=${JSON.stringify(url)};1`);
          await sleep(9000);
          const r = await cdp.eval(`(async()=>{
            await new Promise(r=>setTimeout(r,1200));
            const txt=(document.body.innerText||'').replace(/[ \\t]+/g,' ').split('\\n').map(x=>x.trim()).filter(Boolean).join('\\n').slice(0,5000);
            const atts=[];
            [...document.querySelectorAll('a')].filter(a=>a.offsetParent!==null&&a.href&&!a.href.startsWith('javascript')&&!a.href.includes('#/')).forEach(a=>{
              const h=a.href; const n=(a.innerText||'').trim()||decodeURIComponent((h.split('/').pop()||'附件').split('?')[0]);
              if(/\\.(doc|docx|pdf|xls|xlsx|ppt|pptx|zip|rar|7z|jpg|jpeg|png|gif|txt|mp4|mp3)(\\?|$)/i.test(h)||/附件|下载/.test(n)||/downloadFile|dms\\/file|fileServer|\\/file\\/|attachment/i.test(h)) atts.push({name:n.slice(0,70),href:h});
            });
            const seen=new Set();
            return JSON.stringify({text:txt,atts:atts.filter(a=>!seen.has(a.href)&&seen.add(a.href)).slice(0,12),url:location.href.slice(0,130)});
          })()`);
          const data = JSON.parse(r?.result?.result?.value || '{}');
          if (/idaas\.webvpn|\/login/.test(data.url || '')) throw new Error('登录会话已失效, 请先点「立即自动登录」');
          if (/未找到该数据|数据已删除/.test(data.text || '')) {
            throw new Error('该通知的一次性链接已失效, 无法再次提取详情');
          }
          const out = { text: data.text, attachments: data.atts || [], pageUrl: data.url };
          msgDetailCache.set(id, out);
          storage.saveMsgDetail();
          return { ok: true, ...out };
        } finally {
          cdp.close();
        }
      });
    },

    'GET /api/dorm': async (_b, q) => {
      const month = q?.get('month') || new Date().toISOString().slice(0, 7);
      const r = await api('/dorm/dormCheckInRecord/stuCheckInCalendar?month=' + month, { tk: token() });
      if (r.json?.code !== 1) return { ok: false, error: '考勤数据拉取失败' };
      const recs = (r.json.data || []).map((d) => ({
        date: d.kqrq,
        zdkzt: d.zdkzt,
        zdksj: d.zdksj,
        zdkzxzt: d.zdkzxzt,
        wdkzt: d.wdkzt,
        wdksj: d.wdksj,
        wdkzxzt: d.wdkzxzt,
      }));
      return {
        ok: true,
        month,
        days: recs.length,
        zdCount: recs.filter((x) => x.zdkzt === 1).length,
        wdCount: recs.filter((x) => x.wdkzt === 1).length,
        records: recs,
      };
    },

    'GET /api/rank': async () => {
      const month = new Date().toISOString().slice(0, 7);
      const out = { month, count: null, gz: null, avgGz: null, credit: null, avgCredit: null };
      try { const r = await api('/rjyRankShow/countStu', { tk: token() }); if (r.json?.code === 1) out.count = r.json.data; } catch { /* ignore */ }
      try { const r = await api('/rjyRankShow/getMineGzSort?month=' + month, { tk: token() }); if (r.json?.code === 1) out.gz = r.json.data; } catch { /* ignore */ }
      try { const r = await api('/rjyRankShow/avgGz?month=' + month, { tk: token() }); if (r.json?.code === 1) out.avgGz = Math.round(parseFloat(r.json.data) || 0); } catch { /* ignore */ }
      try {
        const r = await api('/rjyRankShow/getCreditSortVO', { method: 'POST', body: { month }, tk: token() });
        if (r.json?.code === 1 && r.json.data) out.credit = r.json.data;
        const r2 = await api('/rjyRankShow/avgCredit', { method: 'POST', body: { month }, tk: token() });
        if (r2.json?.code === 1 && r2.json.data != null) out.avgCredit = Math.round(parseFloat(r2.json.data) * 10) / 10;
      } catch { /* ignore */ }
      return out;
    },

    'GET /api/footprint': async () => {
      if (footprintCache && Date.now() - footprintCache.ts < 10 * 60_000) return footprintCache.data;
      const out = { ok: true, total: 0, points: [], list: [] };
      try {
        const seen = new Set();
        for (let p = 1; p <= 8; p++) {
          const r = await api('/rjyHd/listActivity', { method: 'POST', body: { pageNum: p, pageSize: 50 }, timeoutMs: 8000 });
          if (r.json?.code !== 1) break;
          const rows = r.json.data?.list || [];
          rows.filter((a) => a.bmzt === 1 && !seen.has(a.id)).forEach((a) => {
            seen.add(a.id);
            out.list.push({ id: a.id, hdmc: stripTags(a.hdmc), hdkssj: a.hdkssj, hddd: stripTags(a.hddd || '') });
          });
          if (rows.length < 50 || (r.json.data?.count || 0) <= p * 50) break;
          await sleep(150);
        }
        out.total = out.list.length;
        for (let i = 0; i < Math.min(out.list.length, 150); i += 5) {
          await Promise.all(out.list.slice(i, i + 5).map((x) => monitor.getDetail(x.id).then((d) => {
            if (d) { x.lng = d.lng; x.lat = d.lat; }
          })));
          if (i + 5 < out.list.length) await sleep(200);
        }
        out.list = out.list.filter((x) => x.lng && x.lat);
        const byLoc = new Map();
        for (const x of out.list) {
          const k = `${x.lng},${x.lat}`;
          const o = byLoc.get(k) || { lng: x.lng, lat: x.lat, n: 0, name: x.hddd || String(x.lng), last: '' };
          o.n += 1;
          if (x.hdkssj > o.last) {
            o.last = x.hdkssj;
            o.name = x.hddd || o.name;
          }
          byLoc.set(k, o);
        }
        out.points = [...byLoc.values()].sort((a, b) => b.n - a.n);
      } catch (e) {
        out.ok = false;
        out.error = e.message;
      }
      footprintCache = { ts: Date.now(), data: out };
      return out;
    },

    'GET /api/calendar.ics': async () => {
      const esc = (s) => String(s || '').replace(/([,;\\])/g, '\\$1').replace(/\n/g, '\\n');
      const utc = (ms) => {
        const d = new Date(ms);
        return d.getUTCFullYear() +
          String(d.getUTCMonth() + 1).padStart(2, '0') +
          String(d.getUTCDate()).padStart(2, '0') + 'T' +
          String(d.getUTCHours()).padStart(2, '0') +
          String(d.getUTCMinutes()).padStart(2, '0') +
          String(d.getUTCSeconds()).padStart(2, '0') + 'Z';
      };
      const evs = [];
      for (const a of monitor.getActivities().filter((x) => x.bmzt === 1)) {
        const s = parseCn(a.hdkssj);
        if (!s) continue;
        const e = parseCn(a.hdjssj) || s + 2 * 3600_000;
        evs.push({ uid: `${a.id}-hd@yxy`, s, e, title: `【活动】${a.hdmc}`, loc: a.hddd || '', alarm: 30 });
        const det = monitor.detailCache?.get(a.id);
        if (det?.raw?.qdkssj) {
          const qs = parseCn(det.raw.qdkssj);
          if (qs) evs.push({ uid: `${a.id}-qd@yxy`, s: qs, e: parseCn(det.raw.qdjssj) || qs + 1800_000, title: `【签到】${a.hdmc}`, loc: a.hddd || '', alarm: 10 });
        }
      }
      const lines = ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//yxy-helper//CN', 'CALSCALE:GREGORIAN', 'X-WR-CALNAME:元小元 · 已报名活动', 'X-WR-TIMEZONE:Asia/Shanghai'];
      for (const ev of evs) {
        lines.push('BEGIN:VEVENT', `UID:${ev.uid}`, `DTSTAMP:${utc(Date.now())}`, `DTSTART:${utc(ev.s)}`, `DTEND:${utc(ev.e)}`, `SUMMARY:${esc(ev.title)}`, `LOCATION:${esc(ev.loc)}`, 'BEGIN:VALARM', `TRIGGER:-PT${ev.alarm}M`, 'ACTION:DISPLAY', `DESCRIPTION:${esc(ev.title)}`, 'END:VALARM', 'END:VEVENT');
      }
      lines.push('END:VCALENDAR');
      return { __raw: lines.join('\r\n'), __type: 'text/calendar; charset=utf-8' };
    },

    'POST /api/xk/openpage': async () => idaasUrp.openXkPage(),
  };
}
