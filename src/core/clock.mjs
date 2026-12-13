/**
 * 签名生成与 NTP 秒跳变沿时钟校准
 * 保留加固边界：
 *  - NTP 标准式 offset = sec*1000 + 500 - rtt/2 - t0
 *  - 14 样本 / 120ms 间隔，最多采集 3 个秒跳变沿取中位数
 *  - 无跳变沿时退回秒中点样本中位数
 *  - 非首次校准偏差 > 150ms 视为污染，拒信并沿用现值
 */
import crypto from 'crypto';
import { AES_KEY } from './security.mjs';

let clockOffset = 0;
let clockCalibratedAt = 0;

const defaultSleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * 生成智慧元小元报名/取消签名：AES-128-ECB("{activityId},{ts}") 转大写 HEX
 */
export function makeSign(activityId, ts) {
  const cipher = crypto.createCipheriv('aes-128-ecb', AES_KEY, null);
  cipher.setAutoPadding(true);
  return Buffer.concat([cipher.update(`${activityId},${ts}`), cipher.final()]).toString('hex').toUpperCase();
}

export function getClockOffset() {
  return clockOffset;
}

export function getClockCalibratedAt() {
  return clockCalibratedAt;
}

export function setClockState(offset, calibratedAt) {
  clockOffset = Math.round(Number(offset) || 0);
  clockCalibratedAt = Number(calibratedAt) || 0;
}

export function serverNow(nowFn = Date.now) {
  return nowFn() + clockOffset;
}

/**
 * 校准学校服务器时钟（支持依赖注入便于离线单测）
 */
export async function calibrateClock({
  fetchImpl = globalThis.fetch,
  nowFn = Date.now,
  sleepFn = defaultSleep,
  tokenFn = () => '',
  baseUrl = 'https://xg.tjise.edu.cn/dr/api',
  initialState = null,
  logFn = () => {},
} = {}) {
  const useExternalState = initialState !== null && initialState !== undefined;
  let curOffset = useExternalState ? (Number(initialState.offset) || 0) : clockOffset;
  let curCalibratedAt = useExternalState ? (Number(initialState.calibratedAt) || 0) : clockCalibratedAt;

  const samples = [];
  const edges = [];
  let prev = null;

  for (let i = 0; i < 14 && edges.length < 3; i++) {
    try {
      const t0 = nowFn();
      const r = await fetchImpl(baseUrl + '/rjyHd/listActivity', {
        method: 'POST',
        headers: { 'content-type': 'application/json', token: tokenFn() },
        body: JSON.stringify({ pageNum: 1, pageSize: 1 }),
        signal: AbortSignal.timeout(2500),
      });
      const rtt = Math.max(0, nowFn() - t0);
      const d = r?.headers?.get ? r.headers.get('date') : null;
      if (d) {
        const sec = Math.floor(new Date(d).getTime() / 1000);
        if (!Number.isNaN(sec)) {
          samples.push({ offset: sec * 1000 + 500 - rtt / 2 - t0, rtt });
          if (prev && sec === prev.sec + 1) {
            edges.push(sec * 1000 - (prev.t + t0) / 2);
          }
          prev = { sec, t: t0 };
        }
      }
      if (i < 13 && edges.length < 3) await sleepFn(120);
    } catch {
      // 学校挂起或超时：丢样本不卡关键路径，沿用现值
    }
  }

  let best = null;
  let how = '';
  if (edges.length) {
    edges.sort((a, b) => a - b);
    best = edges[Math.floor(edges.length / 2)];
    how = `跳变沿×${edges.length}`;
  } else if (samples.length) {
    samples.sort((a, b) => a.offset - b.offset);
    best = samples[Math.floor(samples.length / 2)].offset;
    how = `秒中点×${samples.length}`;
  }

  if (best === null) {
    return { offset: curOffset, calibratedAt: curCalibratedAt, how: 'none', rejected: false };
  }

  // 非首次校准偏差 > 150ms 疑似慢窗口污染，拒绝采信沿用现值
  const prevOff = curCalibratedAt ? curOffset : null;
  if (prevOff !== null && Math.abs(best - prevOff) > 150) {
    logFn(`⚠️ 时钟校准疑似污染: 新值 ${Math.round(best)}ms 与现值 ${prevOff}ms 相差 >150ms, 拒绝采信沿用现值 (${how})`);
    return { offset: curOffset, calibratedAt: curCalibratedAt, how, rejected: true };
  }

  curOffset = Math.round(best);
  curCalibratedAt = nowFn();
  if (!useExternalState) {
    clockOffset = curOffset;
    clockCalibratedAt = curCalibratedAt;
  }
  logFn(`服务器时钟校准: 偏差 ${curOffset}ms (${how})`);
  return { offset: curOffset, calibratedAt: curCalibratedAt, how, rejected: false };
}
