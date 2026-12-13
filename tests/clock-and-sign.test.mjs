import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';

import { makeSign, calibrateClock, getClockOffset, getClockCalibratedAt, serverNow } from '../src/core/clock.mjs';

test('makeSign: 与 Node AES-128-ECB 固定密钥输出完全一致且为大写 HEX', () => {
  const key = Buffer.from('PrWHFY6wDrmtr5TM');
  const cipher = crypto.createCipheriv('aes-128-ecb', key, null);
  cipher.setAutoPadding(true);
  const expected = Buffer.concat([cipher.update('1001,1700000000000'), cipher.final()])
    .toString('hex')
    .toUpperCase();

  const actual = makeSign('1001', 1700000000000);
  assert.equal(actual, expected);
  assert.match(actual, /^[0-9A-F]+$/);
});

test('calibrateClock: 秒跳变沿中位数计算精度正确', async () => {
  // 模拟本地时间 t = 1700000000000 + i * 250，服务器时间比本地快 +100ms
  let t = 1700000000000;
  const nowFn = () => t;
  const sleepFn = async (ms) => { t += ms; };
  let calls = 0;
  const fetchImpl = async () => {
    const start = t;
    const rtt = 20;
    t += rtt;
    calls += 1;
    const serverSec = Math.floor((start + 100) / 1000);
    return {
      headers: {
        get: (name) => name.toLowerCase() === 'date' ? new Date(serverSec * 1000).toUTCString() : null,
      },
    };
  };

  const res = await calibrateClock({
    fetchImpl,
    nowFn,
    sleepFn,
    tokenFn: () => 'fake-tk',
    baseUrl: 'https://example.invalid/api',
    initialState: { offset: 0, calibratedAt: 0 },
    logFn: () => {},
  });

  assert.ok(calls >= 2);
  assert.ok(res.calibratedAt > 0);
  assert.ok(Math.abs(res.offset - 100) <= 150, `预期偏差接近 +100ms，实际 ${res.offset}ms`);
  assert.equal(res.how.startsWith('跳变沿×'), true);
});

test('calibrateClock: 无跳变沿时退回秒中点中位数并容忍单次异常', async () => {
  let t = 1700000000100;
  let i = 0;
  const fetchImpl = async () => {
    i += 1;
    if (i === 2) throw new Error('timeout');
    return {
      headers: {
        get: (name) => name.toLowerCase() === 'date' ? new Date(1700000000000).toUTCString() : null,
      },
    };
  };

  const res = await calibrateClock({
    fetchImpl,
    nowFn: () => t,
    sleepFn: async () => {},
    tokenFn: () => 'fake-tk',
    baseUrl: 'https://example.invalid/api',
    initialState: { offset: 0, calibratedAt: 0 },
    logFn: () => {},
  });

  assert.equal(res.how.startsWith('秒中点×'), true);
  assert.equal(res.offset, 400);
  assert.ok(res.calibratedAt > 0);
});

test('calibrateClock: 非首次校准新值偏差 > 150ms 时拒信并沿用现值', async () => {
  const logs = [];
  let t = 1700000000100;
  const fetchImpl = async () => ({
    headers: {
      // 服务器时间跳变到 +5 秒后，远超 150ms 阈值
      get: (name) => name.toLowerCase() === 'date' ? new Date(1700000005000).toUTCString() : null,
    },
  });

  const res = await calibrateClock({
    fetchImpl,
    nowFn: () => t,
    sleepFn: async () => {},
    tokenFn: () => 'fake-tk',
    baseUrl: 'https://example.invalid/api',
    initialState: { offset: 50, calibratedAt: 1700000000000 },
    logFn: (...args) => logs.push(args.join(' ')),
  });

  assert.equal(res.rejected, true);
  assert.equal(res.offset, 50);
  assert.equal(res.calibratedAt, 1700000000000);
  assert.ok(logs.some((l) => l.includes('150ms')));
  assert.equal(typeof getClockOffset(), 'number');
  assert.equal(typeof getClockCalibratedAt(), 'number');
  assert.equal(typeof serverNow(), 'number');
});
