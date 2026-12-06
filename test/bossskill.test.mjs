// r77 回归：单机 Enemy 的磁暴 / 炙焰技能状态机必须能跑完整周期
//
// 为什么专门写这一条：r76 的 magnetic 分支写的是裸 `tank.xxx`，而
// `const tank = this.tank` 只在 _updateBoss / _updateNormal 的作用域里。
// 磁暴一进蓄能就抛 ReferenceError —— 异常从 Game.update 一路抛到 rAF 回调，
// 循环末尾的 requestAnimationFrame 再也没机会执行，画面直接卡死，
// 只能刷新。联机走服务端 core/world.js，写法一直是对的，所以两边测试都没拦住。
//
// 这里直接把技能推进到蓄能/喷火状态，跑完整周期并断言不抛异常、状态能收尾。

import assert from 'node:assert/strict';
import * as THREE from '../vendor/three.module.js';
import { Enemy } from '../src/Enemy.js';
import { BOSS_SKILLS } from '../src/core/bosskit.js';

let pass = 0;
const ok = (n) => { pass++; console.log(`  ✓ ${n}`); };

const scene = new THREE.Scene();
const DT = 1 / 60;

/** 造一个够用的 ctx：位置由参数决定，其余全部计数/空实现 */
function makeCtx({ px = 0, pz = 10 } = {}) {
  const player = { group: new THREE.Group(), turretYaw: 0 };
  player.group.position.set(px, 0, pz);
  const c = {
    player,
    enemies: [],
    world: { blocked: () => false, half: 100 },
    nav: null,
    effects: { explosion: () => {}, warn: () => {} },
    hud: { showMessage: () => {} },
    fire: () => {},
    hurt: 0,
    hurtPlayer: (n) => { c.hurt += n; },
    bossShock: () => {},
    addZone: () => {},
    shake: 0,
  };
  return c;
}

function makeBoss(type) {
  return new Enemy(scene, {
    x: 0, z: 0, hp: 5000, speed: 9, type, camera: { position: new THREE.Vector3() },
  });
}

console.log('\n[1] 磁暴：蓄能 → 灼烧 → 收尾，全程不抛异常');
{
  const e = makeBoss('boss_railgun');
  const ctx = makeCtx({ px: 0, pz: 10 });
  // 直接进入蓄能末帧（正常由 skillT 到 0 时起手）
  e.castKind = 'railCharge';
  e.castT = BOSS_SKILLS.railgun.charge;
  e.castDur = e.castT;
  e.los = true;
  const ticks = Math.ceil(BOSS_SKILLS.railgun.charge / DT) + 2;
  for (let i = 0; i < ticks; i++) e._updateBossSkill(DT, ctx, 10, 0, 10);
  assert.equal(e.castKind, 'railBeam', '蓄能结束应进入灼烧');
  assert.ok(Number.isFinite(e.railYaw), '冻结角度必须是有限数');
  ok('蓄能结束后进入 railBeam，railYaw 有效');

  // 玩家站在光带上：灼烧必须真的掉血
  const before = ctx.hurt;
  const beamTicks = Math.ceil(BOSS_SKILLS.railgun.dur / DT) + 2;
  for (let i = 0; i < beamTicks; i++) e._updateBossSkill(DT, ctx, 10, 0, 10);
  assert.ok(ctx.hurt > before, `站在射线上应受伤，实际 ${ctx.hurt}`);
  assert.equal(e.castKind, null, '灼烧结束应回到普通 AI');
  ok('灼烧期按 laserHits 结算伤害，到期退出技能');
}

console.log('\n[2] 磁暴：没有视线时不接管本帧（与联机 return false 一致）');
{
  const e = makeBoss('boss_railgun');
  const ctx = makeCtx({ px: 0, pz: 10 });
  e.los = false;
  e.skillT = 0;
  const took = e._updateBossSkill(DT, ctx, 10, 0, 10);
  assert.equal(took, false, '没视线应把帧交回普通 AI');
  assert.ok(!e.castKind, '不应起手');
  ok('没视线 → 返回 false，不站桩');
}

console.log('\n[3] 炙焰：预警 → 喷火 → 收尾，全程不抛异常');
{
  const e = makeBoss('boss_flamer');
  const ctx = makeCtx({ px: 0, pz: 8 });
  e.castKind = 'flame';
  e.castT = BOSS_SKILLS.flame.warn + BOSS_SKILLS.flame.dur;
  e.castDur = e.castT;
  e.los = true;
  const before = ctx.hurt;
  let sawYaw = null;
  let sawBurn = false;
  const ticks = Math.ceil((BOSS_SKILLS.flame.warn + BOSS_SKILLS.flame.dur) / DT) + 4;
  for (let i = 0; i < ticks; i++) {
    e._updateBossSkill(DT, ctx, 8, 0, 8);
    // 喷火期才能读到方向（收尾时会被清成 undefined）
    if (e.castKind === 'flame' && Number.isFinite(e.flameYaw)) sawYaw = e.flameYaw;
    if (ctx.hurt > before) sawBurn = true;
  }
  assert.ok(sawYaw !== null, '预警结束时应冻结喷射方向');
  assert.ok(sawBurn, `站在锥面内应受伤，实际 ${ctx.hurt}`);
  assert.equal(e.castKind, null, '喷火结束应回到普通 AI');
  ok('预警期跟踪、喷火期冻结方向并结算伤害');
}

console.log('\n[4] 炙焰：不在射程时不接管本帧');
{
  const e = makeBoss('boss_flamer');
  const ctx = makeCtx({ px: 0, pz: 60 });
  e.los = true;
  e.skillT = 0;
  const took = e._updateBossSkill(DT, ctx, 60, 0, 60);
  assert.equal(took, false, '超射程应把帧交回普通 AI');
  assert.ok(!e.castKind, '不应起手');
  ok('超射程 → 返回 false');
}

console.log('\n[5] 折射风暴（12 发环射）只属于棱镜');
{
  // r78 之前判据是 `if (!breaker)`：除破城者外每个 Boss 每 9 秒都甩一圈
  // 棱镜的弹幕，HUD 还打"磁暴 · 折射风暴"（技能名与 Boss 不搭），
  // 而联机端从来只有棱镜有点射、没有环射 —— 单机更难且文案错位。
  const { BOSS_ORDER } = await import('../src/core/bosskit.js');
  const ringed = [];
  for (const type of BOSS_ORDER) {
    const e = makeBoss(type);
    const ctx = makeCtx({ px: 0, pz: 18 });
    e.los = true;
    e.skillT = 999;      // 挡掉"主动技能"分支，只留技能计时器这一层
    e.abilityT = 0;      // 这一帧正好到点
    e._updateBoss(DT, ctx, 18, 0, 18);   // 技能计时器在 _updateBoss 里，不在 _updateBossSkill
    if (e.castKind === 'ring') ringed.push(type);
  }
  assert.deepEqual(ringed, ['boss_prism'], `只有棱镜能放折射风暴，实际：${ringed.join(', ') || '无'}`);
  ok('BOSS_ORDER 十种里，只有 boss_prism 起手 ring');
}

console.log(`\n单机 Boss 技能回归全部通过（${pass} 项）\n`);
