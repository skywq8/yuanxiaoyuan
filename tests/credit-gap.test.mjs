import test from 'node:test';
import assert from 'node:assert/strict';

import { computeCreditGaps, matchActivityGap } from '../public/credit-gap.js';

const SAMPLE_MODULES = [
  { key: 'sxcz', name: '思想成长', val: 1.5 },
  { key: 'sjxx', name: '实践学习', val: 2.0 },
  { key: 'jycy', name: '就业创业', val: 0.5 },
  { key: 'sswh', name: '宿舍文化', val: 0.0 },
];

test('computeCreditGaps: 用户未填写任何学期目标时不产出缺口徽章', () => {
  const res = computeCreditGaps(SAMPLE_MODULES, {});
  assert.deepEqual(res.gaps, []);
  assert.equal(res.totalGap, 0);
  assert.equal(matchActivityGap({ hdlx: '思想成长' }, res), null);
});

test('computeCreditGaps: 部分填写目标时精确计算差额并保留原始类目键名', () => {
  const res = computeCreditGaps(SAMPLE_MODULES, { sxcz: 3.0, jycy: 2.0, sswh: 1.0 });
  assert.equal(res.gaps.length, 3);
  assert.equal(res.byKey.sxcz.gap, 1.5);
  assert.equal(res.byKey.jycy.gap, 1.5);
  assert.equal(res.byKey.sswh.gap, 1.0);
  assert.equal(res.byKey.sjxx, undefined, '未填目标的类目不应硬编码阈值');
  assert.equal(res.totalGap, 4);

  const hit = matchActivityGap({ hdlx: '思想成长' }, res);
  assert.ok(hit);
  assert.equal(hit.key, 'sxcz');
  assert.equal(hit.gap, 1.5);

  const hitDorm = matchActivityGap({ hdlx: '宿舍文化' }, res);
  assert.ok(hitDorm);
  assert.equal(hitDorm.key, 'sswh');
});

test('computeCreditGaps: 实得分大于等于目标分时 gap 为 0 且不触发补分徽章', () => {
  const res = computeCreditGaps(SAMPLE_MODULES, { sjxx: 2.0, sxcz: 1.0 });
  assert.equal(res.byKey.sjxx.gap, 0);
  assert.equal(res.byKey.sxcz.gap, 0);
  assert.equal(res.totalGap, 0);
  assert.equal(matchActivityGap({ hdlx: '实践学习' }, res), null);
});
