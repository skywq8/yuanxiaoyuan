import test from 'node:test';
import assert from 'node:assert/strict';

import { computeCreditGaps, matchActivityGap } from '../public/credit-gap.js';

const SAMPLE_MODULES = [
  { key: 'sxcz', name: '实践操作', val: 1.5 },
  { key: 'sjxx', name: '思想修行', val: 2.0 },
  { key: 'jycy', name: '就业创业', val: 0.5 },
];

test('computeCreditGaps: 用户未填写任何学期目标时不产出缺口徽章', () => {
  const res = computeCreditGaps(SAMPLE_MODULES, {});
  assert.deepEqual(res.gaps, []);
  assert.equal(res.totalGap, 0);
  assert.equal(matchActivityGap({ hdlx: '实践操作' }, res), null);
});

test('computeCreditGaps: 部分填写目标时精确计算差额并保留原始类目键名', () => {
  const res = computeCreditGaps(SAMPLE_MODULES, { sxcz: 3.0, jycy: 2.0 });
  assert.equal(res.gaps.length, 2);
  assert.equal(res.byKey.sxcz.gap, 1.5);
  assert.equal(res.byKey.jycy.gap, 1.5);
  assert.equal(res.byKey.sjxx, undefined, '未填目标的类目不应硬编码阈值');
  assert.equal(res.totalGap, 3);

  const hit = matchActivityGap({ hdlx: '实践操作' }, res);
  assert.ok(hit);
  assert.equal(hit.key, 'sxcz');
  assert.equal(hit.gap, 1.5);
});

test('computeCreditGaps: 实得分大于等于目标分时 gap 为 0 且不触发补分徽章', () => {
  const res = computeCreditGaps(SAMPLE_MODULES, { sjxx: 2.0, sxcz: 1.0 });
  assert.equal(res.byKey.sjxx.gap, 0);
  assert.equal(res.byKey.sxcz.gap, 0);
  assert.equal(res.totalGap, 0);
  assert.equal(matchActivityGap({ hdlx: '思想修行' }, res), null);
});
