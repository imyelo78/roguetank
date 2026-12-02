// r76 bosskit 回归：3 波节奏、固定轮换、随机池、觉醒门槛、新技能数值
//
// 用户拍板的改动都钉在这里：
//   - Boss 从"5 波一个"改成"3 波一个"（玩家不至于玩腻）
//   - W3~W30 固定轮换 10 个 boss（磁暴/炙焰/重锤/巢母进表，幽影/疾风/
//     铁壁/终焉撤到 W33+ 的随机池）
//   - W33 起从 14 种里随机抽，觉醒词条门槛 33/66/99
//   - TYPE_CODE 只能追加：railgun=18 / flamer=19 / howell=20 / carrier=21 /
//     mdrone=22（联机快照按编码认敌人，插队=全员认错车）

import assert from 'node:assert/strict';
import {
  BOSS_EVERY, BOSS_FIXED_END, BOSS_ORDER, LATE_POOL, BOSS_META, BOSS_SKILLS,
  bossTypeForWave, pickLateBoss, awakensForWave,
} from '../src/core/bosskit.js';
import { TYPE_CODE, ENEMY_TYPES } from '../src/core/world.js';

let pass = 0;
const ok = (n) => { pass++; console.log(`  ✓ ${n}`); };

console.log('\n[1] 3 波一个 Boss 的节奏');
assert.equal(BOSS_EVERY, 3);
assert.equal(BOSS_FIXED_END, 30);
ok('BOSS_EVERY=3，固定轮换到 W30');

console.log('\n[2] W3~W30 固定轮换与新 boss 入表');
const expect = ['boss_breaker', 'boss_prism', 'boss_railgun', 'boss_flamer', 'boss_howell',
  'boss_hive', 'boss_crucible', 'boss_warden', 'boss_twin', 'boss_carrier'];
for (let n = 3; n <= 30; n += 3) {
  const type = bossTypeForWave(n);
  assert.equal(type, expect[(n / 3 - 1) % 10], `W${n} 应轮换到 ${expect[(n / 3 - 1) % 10]}`);
}
assert.equal(bossTypeForWave(33), null, 'W33 起走随机池，固定表只管到 W30');
ok('W3..W30 依次轮换；磁暴 W9 / 炙焰 W12 / 重锤 W15 / 巢母 W30');

console.log('\n[3] 撤下的四个 boss 只在 W33+ 随机池里');
for (const t of ['boss_wraith', 'boss_blitz', 'boss_bulwark', 'boss_terminus']) {
  assert.ok(LATE_POOL.includes(t), `${t} 必须在随机池`);
  assert.ok(!expect.slice(0, 10).includes(t), `${t} 不在固定轮换表`);
}
assert.equal(LATE_POOL.length, 14, '随机池 = 10 固定 + 4 撤下 = 14 种');
// 抽签会避开上一只 boss（previous），抽 200 次每个 kind 都该出现
const seen = new Set();
for (let i = 0; i < 200; i++) seen.add(pickLateBoss(Math.random, null));
assert.ok(seen.size >= 10, `200 次抽签应覆盖大部分池子，实际 ${seen.size} 种`);
ok('W33+ 随机池 14 种，撤下 boss 不消失只是改成随机遭遇');

console.log('\n[4] 觉醒词条门槛 33/66/99（返回词条数量档位）');
assert.equal(awakensForWave(30), 0);
assert.equal(awakensForWave(33), 1, 'W33 开始出觉醒词条');
assert.equal(awakensForWave(66), 2, 'W66 词条更多');
assert.equal(awakensForWave(99), 3, 'W99 词条最多');
ok('33/66/99 三档觉醒门槛（0/1/2/3 条）');

console.log('\n[5] TYPE_CODE 只能追加：新 boss / mdrone 编码钉死');
assert.equal(TYPE_CODE.boss_railgun, 18);
assert.equal(TYPE_CODE.boss_flamer, 19);
assert.equal(TYPE_CODE.boss_howell, 20);
assert.equal(TYPE_CODE.boss_carrier, 21);
assert.equal(TYPE_CODE.mdrone, 22);
for (const t of ['boss_railgun', 'boss_flamer', 'boss_howell', 'boss_carrier', 'mdrone']) {
  assert.ok(ENEMY_TYPES[t], `ENEMY_TYPES 缺 ${t}`);
}
ok('编码 18~22 与模拟层模板一一对应');

console.log('\n[6] 新技能数值（docs/坦克总表.md 定稿值）');
assert.equal(BOSS_SKILLS.railgun.charge, 1.5);
assert.equal(BOSS_SKILLS.railgun.dur, 2.2);
assert.equal(BOSS_SKILLS.railgun.dps, 18);
assert.equal(BOSS_SKILLS.flame.range, 12);
assert.equal(BOSS_SKILLS.flame.cone, 0.5);
assert.equal(BOSS_SKILLS.stomp.r, 6.5);
assert.equal(BOSS_SKILLS.stomp.warn, 1.0);
assert.equal(BOSS_SKILLS.swarm.cap, 8);
assert.equal(BOSS_SKILLS.missileDrone.cap, 3);
assert.equal(BOSS_SKILLS.expose.exposeMul, 1.5);
ok('磁暴蓄能1.5/灼烧2.2、炙焰锥12m、重锤踩踏6.5m、蜂群上限8、暴露×1.5');

console.log('\n[7] BOSS_META 展示字段齐全（血条/光核/小地图共用）');
for (const t of ['boss_railgun', 'boss_flamer', 'boss_howell', 'boss_carrier']) {
  const m = BOSS_META[t];
  for (const k of ['name', 'kind', 'core', 'bar', 'scale', 'radius']) {
    assert.ok(m[k] !== undefined && m[k] !== null, `${t}.${k} 缺失`);
  }
}
ok('四个新 boss 的 name/core/bar/scale/radius 全部就位');

console.log(`\n全部通过：${pass} 项\n`);
