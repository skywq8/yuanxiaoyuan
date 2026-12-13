import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { findConflict } from '../src/engine/conflict.mjs';
import { notOpen, fatal, alreadyReg, isFull, classifyReply, backflowIvSec } from '../src/engine/grab.mjs';
import { filterSubAccountsForActivity } from '../src/school/accounts.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const contractsDir = path.resolve(__dirname, '../contracts/school-api');
const listSample = JSON.parse(fs.readFileSync(path.join(contractsDir, 'list-activity.json'), 'utf8'));
const repliesSample = JSON.parse(fs.readFileSync(path.join(contractsDir, 'signup-replies.json'), 'utf8'));

test('findConflict: 举办时间重叠命中冲突，相接不冲突，同 ID 不与自身冲突，缺时间返回 null', () => {
  const enrolled = [listSample.data.records.find((a) => a.id === 'act-enrolled-004')];
  const conflictAct = listSample.data.records.find((a) => a.id === 'act-conflict-005');
  const hit = findConflict(conflictAct, enrolled, []);
  assert.ok(hit, '应检测到时间冲突');
  assert.equal(hit.id, 'act-enrolled-004');

  // 与已报名活动完全相同 ID 不算冲突
  assert.equal(findConflict(enrolled[0], enrolled, []), null);

  // 首尾刚好相接（end === start）不误报冲突
  const backToBack = {
    id: 'act-adjacent-006',
    hdmc: '紧接活动',
    hdkssj: '2026-12-15 16:30:00',
    hdjssj: '2026-12-15 18:00:00',
  };
  assert.equal(findConflict(backToBack, enrolled, []), null);

  // 缺时间字段安全返回 null
  assert.equal(findConflict({ id: 'act-notime', hdmc: '无时间' }, enrolled, []), null);
});

test('grab 状态分类: 逐条校验 signup-replies.json 五类向量', () => {
  for (const r of repliesSample.success) {
    assert.equal(classifyReply(r), 'success');
  }
  for (const r of repliesSample.notOpen) {
    assert.equal(notOpen(r), true);
    assert.equal(classifyReply(r), 'notOpen');
  }
  for (const r of repliesSample.isFull) {
    assert.equal(isFull(r), true);
    assert.equal(classifyReply(r), 'isFull');
  }
  for (const r of repliesSample.alreadyReg) {
    assert.equal(alreadyReg(r), true);
    assert.equal(classifyReply(r), 'alreadyReg');
  }
  for (const r of repliesSample.fatal) {
    assert.equal(fatal(r), true);
    assert.equal(classifyReply(r), 'fatal');
  }
});

test('backflowIvSec: 小于 5 秒钳制为 5 秒，0 回落分钟档乘 60', () => {
  assert.equal(backflowIvSec({ backflowProbeSec: 2, backflowProbeMin: 3 }), 5);
  assert.equal(backflowIvSec({ backflowProbeSec: 15, backflowProbeMin: 3 }), 15);
  assert.equal(backflowIvSec({ backflowProbeSec: 0, backflowProbeMin: 2 }), 120);
  assert.equal(backflowIvSec({ backflowProbeSec: 0, backflowProbeMin: 0 }), 180);
});

test('filterSubAccountsForActivity: 失效/类型偏好/黑名单过滤正确', () => {
  const act = { id: 'a1', hdmc: '编程讲座', hdlx: '技术活动' };
  const subs = [
    { zjh: 'u1', note: '失效号', valid: false, token: '', types: [], block: [] },
    { zjh: 'u2', note: '偏好不符', valid: true, token: 't2', types: ['运动健康'], block: [] },
    { zjh: 'u3', note: '命中黑名单', valid: true, token: 't3', types: [], block: ['讲座'] },
    { zjh: 'u4', note: '正常参与', valid: true, token: 't4', types: ['技术活动'], block: ['志愿'] },
  ];

  const out = filterSubAccountsForActivity(subs, act);
  assert.equal(out.length, 4);
  assert.equal(out[0].skipped, true);
  assert.equal(out[0].skipReason, '登录失效');
  assert.equal(out[1].skipped, true);
  assert.equal(out[1].skipReason, '类型不在其偏好');
  assert.equal(out[2].skipped, true);
  assert.equal(out[2].skipReason, '命中其黑名单');
  assert.equal(out[3].skipped, false);
  assert.equal(out[3].skipReason, '');
});
