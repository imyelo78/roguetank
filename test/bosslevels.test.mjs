// r78 关卡回归：波次构成 / Boss 召唤物 / 死亡清理
//
// 这一组钉的都是"能打通但会卡住或强度曲线错位"的问题：
//   1. 巢母的导弹无人机血量系数 `missileDrone.hpMul` 从来没定义 ——
//      spawn 出来的是 NaN 血，敌方 HP 变 NaN 后 takeDamage 永远不判死，
//      三只无敌护卫 + 死亡后不清场 = 第 30 波清不到 0，选卡不弹。
//   2. 巢类 Boss 死亡时只清了蜂巢的召唤物（巢母的护卫留在场上，同上卡死）。
//   3. r76 把 Boss 改成 3 波一个后，`n % 3 === 1` 把第 1 波也算成了精英波：
//      0 张卡就要打 2 只 4 倍血的精英，同时数量还少刷 2 辆。
//
// 单机与联机共用这里断言的系数 / 判据，避免只有一种模式能复现。

import assert from 'node:assert/strict';
import * as THREE from '../vendor/three.module.js';
import { Enemy } from '../src/Enemy.js';
import { World } from '../src/core/world.js';
import { BOSS_SKILLS, bossClearsSummons } from '../src/core/bosskit.js';

let pass = 0;
const ok = (n) => { pass++; console.log(`  ✓ ${n}`); };

const DT = 1 / 60;

function makeCtx({ px = 0, pz = 16, wave = 30 } = {}) {
  const player = { group: new THREE.Group(), turretYaw: 0 };
  player.group.position.set(px, 0, pz);
  const c = {
    player, playerVel: new THREE.Vector3(), enemies: [],
    world: { blocked: () => false, half: 100, segmentBlocked: () => false },
    nav: null,
    effects: { explosion: () => {}, warn: () => {} },
    hud: { showMessage: () => {} },
    wave, fire: () => {}, shots: [],
    hurtPlayer: (n) => { if (!Number.isFinite(n)) c.bad = `hurtPlayer(${n})`; },
    bossShock: () => {},
    addZone: () => {},
    spawnDrone: (o, x, z, hp) => { if (!Number.isFinite(hp) || hp <= 0) c.bad = `drone hp=${hp}`; c.spawned.push({ type: 'drone', hp }); },
    spawnMDrone: (o, x, z, hp) => { if (!Number.isFinite(hp) || hp <= 0) c.bad = `mdrone hp=${hp}`; c.spawned.push({ type: 'mdrone', hp }); },
    spawnElite: () => { c.spawned.push({ type: 'elite' }); },
    chargerBurst: () => {}, shake: 0,
    spawned: [],
  };
  return c;
}

function mkBoss(type, wave = 30) {
  return new Enemy(new THREE.Scene(), {
    x: 0, z: 0, hp: 5000, speed: 9, type, camera: { position: new THREE.Vector3() },
  });
}

console.log('\n[1] 巢母护卫：导弹无人机血量必须是有限正数');
{
  const e = mkBoss('boss_carrier');
  const ctx = makeCtx();
  for (let i = 0; i < 60 * 30 && ctx.spawned.filter((s) => s.type === 'mdrone').length === 0; i++) {
    e.update(DT, ctx);
    assert.equal(ctx.bad, undefined, `模拟中出现非法召唤：${ctx.bad}`);
  }
  const md = ctx.spawned.filter((s) => s.type === 'mdrone');
  assert.ok(md.length > 0, '巢母应召出导弹无人机');
  for (const m of md) {
    assert.ok(Number.isFinite(m.hp) && m.hp > 0, `mdrone 血量非法：${m.hp}`);
  }
  // 系数与 core/world.js 的 ENEMY_TYPES.mdrone.hp 同为 0.12：W30 约 57 点
  const want = Math.round((55 + 30 * 14) * 0.12);
  assert.equal(md[0].hp, want, `W30 护卫血量应为 ${want}，实际 ${md[0].hp}`);
  ok(`巢母召出 ${md.length} 架护卫，血量 ${md[0].hp}（有限、可击落）`);
}

console.log('\n[2] 巢母护卫：被打掉后真会死（NaN 血的回归）');
{
  const e = mkBoss('boss_carrier');
  const ctx = makeCtx();
  e.update(DT, ctx);
  e.swarmT = 0;
  e.mdroneT = 0;
  // 直接把护卫造出来，再打空它们的血
  for (let i = 0; i < 4; i++) e.update(DT, ctx);
  const hp = Math.round((55 + 30 * 14) * BOSS_SKILLS.missileDrone.hpMul);
  const drone = new Enemy(new THREE.Scene(), {
    x: 4, z: 4, hp, speed: 5, type: 'mdrone', camera: { position: new THREE.Vector3() },
  });
  assert.ok(hp > 0 && hp < 200, `护卫血量应在"一两发就能打掉"的量级，实际 ${hp}`);
  drone.tank.takeDamage(hp + 1);
  assert.equal(drone.alive, false, '护卫血量打空后必须判定死亡');
  ok('护卫可被击杀（不会出现 NaN 血无敌机）');
}

console.log('\n[3] 巢类 Boss 死亡清理：蜂巢 / 巢母 都要清，其它 Boss 不清');
{
  assert.equal(bossClearsSummons('hive'), true);
  assert.equal(bossClearsSummons('boss_hive'), true);
  assert.equal(bossClearsSummons('carrier'), true);
  assert.equal(bossClearsSummons('boss_carrier'), true);
  for (const k of ['breaker', 'prism', 'railgun', 'flamer', 'howell',
    'crucible', 'warden', 'twin', 'terminus']) {
    assert.equal(bossClearsSummons(k), false, `${k} 不应清场（它的召唤物就是波次内容）`);
    assert.equal(bossClearsSummons(`boss_${k}`), false);
  }
  assert.equal(bossClearsSummons(null), false);
  ok('召唤物清理判据覆盖蜂巢 / 巢母，其它 Boss 不误伤');
}

console.log('\n[4] 第 1 波不是精英波（0 张卡不该打 4 倍血精英）');
{
  const w = new World({ seed: 1, players: [{ id: 1 }], mode: 'solo' });
  const typesOf = (n) => {
    w.startWave(n);
    const c = {};
    for (const p of w.pending) c[p.type] = (c[p.type] || 0) + 1;
    return c;
  };
  const w1 = typesOf(1);
  assert.equal(w1.elite, undefined, `第 1 波不应有精英，实际 ${JSON.stringify(w1)}`);
  assert.ok((w1.gunner || 0) >= 4, `第 1 波普通兵不能低于 4 辆，实际 ${w1.gunner}`);
  ok(`W1 = ${JSON.stringify(w1)}`);

  const w4 = typesOf(4);
  assert.equal(w4.elite, 2, `W4 仍是精英波（2 只），实际 ${w4.elite}`);
  ok('W4 精英波保持（Boss 波后一格）');

  const w3 = typesOf(3);
  assert.ok(w3.boss_breaker, 'W3 必须是 Boss 波');
  assert.equal(w3.elite, undefined, 'Boss 波不叠精英');
  ok('W3 Boss 波不叠精英');
}

console.log('\n[5] 全部 Boss 技能循环：不出 NaN 伤害 / 非法召唤');
{
  const types = Object.keys((await import('../src/core/bosskit.js')).BOSS_META);
  for (const type of types) {
    const ctx = makeCtx({ pz: 16 });
    const e = mkBoss(type);
    for (let i = 0; i < 60 * 25; i++) {
      e.update(DT, ctx);
      assert.equal(ctx.bad, undefined, `${type}：${ctx.bad}`);
      assert.ok(Number.isFinite(e.tank.hp), `${type} 血量变 NaN`);
      if (i % 60 === 0) e.tank.takeDamage(40);   // 慢慢掉血，覆盖狂暴 / 阶段切换
    }
    assert.ok(ctx.shots.every((s) => Number.isFinite(s.dmg ?? 1)), `${type} 打出 NaN 伤害`);
  }
  ok(`${types.length} 种 Boss × 25 秒，无异常、无 NaN、召唤血量合法`);
}

console.log('\n[6] 战役布阵：36 辆英军不能有一辆压在树篱 / 农舍里');
{
  const { UNITS, buildVillersBoxes, PLAYER_START, EXTRACTION, OBJECTIVE } =
    await import('../src/core/villers.js');
  const { blockedAt } = await import('../src/core/levelgen.js');
  const boxes = buildVillersBoxes();
  for (const u of UNITS) {
    const r = u.type === 'turret' ? 1.3 : 1.65;
    assert.equal(blockedAt(boxes, u.x, u.z, r), false,
      `${u.tag || u.type} 压在掩体里 (${u.x}, ${u.z})——子弹会被墙吃掉，打不掉就达不成 22 杀`);
  }
  assert.equal(blockedAt(boxes, PLAYER_START.x, PLAYER_START.z, 1.9), false, '玩家出生点被压');
  assert.equal(blockedAt(boxes, EXTRACTION.x, EXTRACTION.z, 1.9), false, '撤离点被压');
  assert.ok(UNITS.length >= OBJECTIVE.kills + 6,
    `可击杀目标 ${UNITS.length} 对 22 杀的目标余量太小`);
  ok(`${UNITS.length} 辆英军全部可站、出生点 / 撤离点可站`);
}

console.log('\n[7] 无人机尺寸：单机与联机读同一张表，且看得见（r79 起 1.75/1.80）');
{
  // r78 及之前：单机 Enemy.js 写死 0.62 / 0.75，联机读 ENEMY_TYPES。两处各写一份，
  // 想调大必然改漏一处 —— 巢母 hpMul 的 NaN 就是这么来的。现在两边都读表。
  const { ENEMY_TYPES } = await import('../src/core/world.js');
  const { DRONE_SPAN_M } = await import('../src/DroneMesh.js');
  const THREE = await import('../vendor/three.module.js');
  const scene = new THREE.Scene();

  for (const [type, minSpan] of [['drone', 1.95], ['mdrone', 2.0]]) {
    const tpl = ENEMY_TYPES[type];
    const e = new Enemy(scene, {
      x: 0, z: 0, hp: tpl.hp * 100, speed: tpl.speed, type,
      camera: { position: new THREE.Vector3() },
    });
    const s = e.tank.group.scale.x;
    assert.equal(s, tpl.scale, `${type}：单机体型 ${s} 与 ENEMY_TYPES ${tpl.scale} 不一致`);
    const span = s * DRONE_SPAN_M;
    assert.ok(span >= minSpan, `${type}：屏幕直径只有 ${span.toFixed(2)} m，又是一颗像素`);
    // 命中半径不能反过来比机身还小（否则"打中了却没判中"）
    assert.ok(e.tank.radius * 2 >= span * 0.9,
      `${type}：命中直径 ${(e.tank.radius * 2).toFixed(2)} 小于机身 ${span.toFixed(2)}`);
  }
  ok('drone 2.00 m / mdrone 2.05 m，单机与联机体型同源、命中不小于机身');
}

console.log(`\n关卡回归全部通过（${pass} 项）\n`);
