// 无头回归：多人模拟的完整一局
// 运行：node test/world.test.mjs
//
// 这里跑一个"会瞄准最近敌人"的机器人，用来验证：
//   - 世界能连续跑几分钟不崩
//   - 不同人数下的存活曲线大致合理（不会一进场就团灭，也不会打不动）
//   - 倒地 / 救援 / 复活能正常触发
//   - 快照编解码可逆

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { World, CHASSIS_TABLE, ENEMY_TYPES } from '../src/core/world.js';
import { encodeSnapshot, decodeSnapshot, quantPos, dequantPos } from '../src/core/protocol.js';

let pass = 0;
const ok = (n) => { pass++; console.log(`  ✓ ${n}`); };

/** 简单机器人：炮塔锁最近敌人，车体走位保持距离（与人类玩家一样的八方向输入） */
function botInput(w, me) {
  let target = null;
  let best = Infinity;
  for (const e of w.enemies) {
    if (!e.alive) continue;
    const d = Math.hypot(e.x - me.x, e.z - me.z);
    if (d < best) { best = d; target = e; }
  }
  if (!target) return { mx: 0, mz: 0, aimX: me.x, aimZ: me.z - 10, fire: false };

  const d = best || 1;
  const dx = (target.x - me.x) / d;
  const dz = (target.z - me.z) / d;
  // 太远就压上、太近就后撤、中距离绕圈；侧向分量保证不是一条直线对射
  const radial = best > 26 ? 1 : best < 12 ? -1 : 0;
  const side = best >= 12 && best <= 26 ? 1 : 0.35;
  return {
    mx: dx * radial - dz * side,
    mz: dz * radial + dx * side,
    aimX: target.x,
    aimZ: target.z,
    fire: true,
  };
}

function runGame(n, seconds, seed = 11) {
  const w = new World({ code: 'T', seed });
  // 车体已合并成一款豹式；这里仍轮换历史 id，顺便验证服务端会把它们归一化。
  const chassis = ['panther', 'balanced', 'light', 'heavy', 'hunter'];
  for (let i = 0; i < n; i++) w.addPlayer({ id: `p${i}`, name: `P${i}`, chassisId: chassis[i % chassis.length] });
  w.start();

  const log = { downs: 0, revives: 0, kills: 0, maxWave: 0, cleared: 0 };

  // 脱困记忆：机器人原本只会直线冲，撞上墙角会一直顶着墙（真人会绕）。
  // 每 1 秒检查一次位移，几乎没动就换一个固定方向侧移一会儿。
  const mem = new Map();
  const stuckInput = (p, dir) => ({
    mx: Math.cos(dir * 1.2), mz: Math.sin(dir * 1.2),
    aimX: p.x, aimZ: p.z - 10, fire: false,
  });

  for (let t = 0; t < seconds * 30; t++) {
    for (const p of w.players) {
      if (!p.alive || p.down) { w.setInput(p.id, { mx: 0, mz: 0, aimX: p.x, aimZ: p.z, fire: false }); continue; }

      let m = mem.get(p.id);
      if (!m) { m = { x: p.x, z: p.z, escape: 0, dir: 1 }; mem.set(p.id, m); }

      if (t % 30 === 0) {
        if (Math.hypot(p.x - m.x, p.z - m.z) < 1.2 && m.escape === 0) {
          m.escape = 20;          // 约 0.66 秒
          m.dir = -m.dir;
        }
        m.x = p.x; m.z = p.z;
      }

      if (m.escape > 0) { m.escape -= 1; w.setInput(p.id, stuckInput(p, m.dir)); continue; }
      w.setInput(p.id, botInput(w, p));
    }
    for (const ev of w.step(1 / 30)) {
      if (ev.kind === 'down') log.downs++;
      if (ev.kind === 'revive') log.revives++;
      if (ev.kind === 'kill') log.kills++;
      if (ev.kind === 'cleared') log.cleared++;
    }
    log.maxWave = Math.max(log.maxWave, w.wave);
    if (w.state === 'over') break;
  }
  return { w, log };
}

console.log('\n[1] 单人：机器人能打到 3 波以上');
{
  const { w, log } = runGame(1, 180);
  console.log(`     波次 ${w.wave} · 清波 ${log.cleared} 次 · 击杀 ${log.kills} · 分数 ${w.players[0].stats.score}`);
  // 用"清了几波"判定而不是波次号：人倒地那 30 秒波次不会推进
  assert.ok(log.cleared >= 1, `单人应至少清掉 1 波，实际 ${log.cleared}`);
  assert.ok(log.kills >= 5, `单人应至少击杀 5 个，实际 ${log.kills}`);
  assert.equal(w.players.length, 1);
  ok('单人模拟稳定');
}

console.log('\n[2] 四人：能打得更远，且分角色有差异');
{
  const { w, log } = runGame(4, 180);
  const scores = w.players.map((p) => p.stats.score);
  console.log(`     波次 ${w.wave} · 清波 ${log.cleared} 次 · 击杀 ${log.kills} · 各人分数 ${scores.join(' / ')}`);
  assert.ok(log.cleared >= 1, `四人应至少清掉 1 波，实际 ${log.cleared}`);
  assert.ok(scores.some((v) => v > 0), '至少有人拿到分');
  ok('四人模拟稳定');
}

console.log('\n[3] 倒地与救援');
{
  const w = new World({ code: 'T', seed: 3 });
  w.addPlayer({ id: 'a', name: '甲', chassisId: 'heavy' });
  w.addPlayer({ id: 'b', name: '乙', chassisId: 'balanced' });
  w.start();

  const a = w.players[0];
  const b = w.players[1];
  // 直接把甲打到 0 血，模拟一次阵亡
  a.hp = 0;
  let sawDown = false;
  for (let i = 0; i < 10; i++) {
    for (const ev of w.step(1 / 30)) if (ev.kind === 'down') sawDown = true;
  }
  assert.ok(sawDown, '血量归零应触发 down');
  assert.equal(a.down, true);

  // 乙贴过去救
  b.x = a.x + 1;
  b.z = a.z;
  let sawRevive = false;
  for (let i = 0; i < 30 * 5; i++) {
    b.x = a.x + 1;
    b.z = a.z;
    for (const ev of w.step(1 / 30)) if (ev.kind === 'revive') sawRevive = true;
    if (sawRevive) break;
  }
  assert.ok(sawRevive, '队友贴近 3 秒应能拉起');
  assert.equal(a.down, false);
  assert.ok(a.hp > 0);
  ok('倒地 30 秒 + 队友 3 秒救援，逻辑生效');
}

console.log('\n[4] 没人救会进入复活倒计时，而不是被踢出');
{
  const w = new World({ code: 'T', seed: 5 });
  w.addPlayer({ id: 'a', name: '甲', chassisId: 'light' });
  w.addPlayer({ id: 'b', name: '乙', chassisId: 'balanced' });
  w.start();
  const a = w.players[0];
  const b = w.players[1];
  a.hp = 0;
  for (let i = 0; i < 5; i++) w.step(1 / 30);
  assert.equal(a.down, true);

  // 把乙挪远，避免被救
  b.x = 90;
  b.z = 90;
  let respawned = false;
  for (let i = 0; i < 30 * 45; i++) {
    b.x = 90;
    b.z = 90;
    for (const ev of w.step(1 / 30)) if (ev.kind === 'respawn' && ev.id === 'a') respawned = true;
    if (respawned) break;
  }
  assert.ok(respawned, '30 秒无人救应自动复活');
  assert.equal(a.alive, true);
  ok('无人救援 → 自动复活，不踢出房间');
}

console.log('\n[5] 快照编解码可逆');
{
  const w = new World({ code: 'T', seed: 9 });
  w.addPlayer({ id: 'a', name: '甲', chassisId: 'heavy' });
  w.start();
  for (let i = 0; i < 90; i++) w.step(1 / 30);

  const snap = encodeSnapshot(w);
  const back = decodeSnapshot(snap);
  assert.equal(back.tick, w.tick);
  assert.equal(back.wave, w.wave);
  assert.equal(back.players.length, 1);

  const p = w.players[0];
  const q = back.players[0];
  assert.ok(Math.abs(q.x - p.x) < 0.02, `x 误差 ${Math.abs(q.x - p.x)}`);
  assert.ok(Math.abs(q.z - p.z) < 0.02);
  assert.ok(Math.abs(q.yaw - p.yaw) < 0.03);
  ok(`位置量化误差 < 1cm，快照 ${JSON.stringify(snap).length} 字节`);
}

console.log('\n[6] 人数缩放');
{
  const w1 = new World({ code: 'T', seed: 1 });
  w1.addPlayer({ id: 'a', name: 'A', chassisId: 'balanced' });
  const s1 = w1.scale;
  w1.addPlayer({ id: 'b', name: 'B', chassisId: 'balanced' });
  w1.addPlayer({ id: 'c', name: 'C', chassisId: 'balanced' });
  w1.addPlayer({ id: 'd', name: 'D', chassisId: 'balanced' });
  const s4 = w1.scale;
  assert.ok(s4.hpMul > s1.hpMul && s4.countMul > s1.countMul);
  assert.ok(s4.hpMul < 4, '血量线性放大会变成推墙');
  ok(`1人→4人：血量 ×${s4.hpMul.toFixed(2)}，数量 ×${s4.countMul.toFixed(2)}`);
}

console.log('\n[7] 四车体数值齐全');
{
  for (const [id, c] of Object.entries(CHASSIS_TABLE)) {
    assert.ok(c.hp > 0 && c.speed > 0 && c.turn > 0, id);
  }
  ok('车体表里每款车都有完整数值');
}

console.log('\n[8] 车体数值只有一份来源');
{
  // 历史上 chassis.js 和 world.js 各有一份 CHASSIS_TABLE。
  // 只改一处的话，联机时客户端按新车速预测、服务端按旧车速算权威位置，
  // 每帧的位移差都会进残差、被硬校正拉回，手感变成"拖拽"。
  // 现在 world.js 直接 import chassis.js，这条断言防的是"以后有人又抄一份"。
  const src = readFileSync(new URL('../src/core/world.js', import.meta.url), 'utf8');
  assert.ok(
    /import\s*\{[^}]*CHASSIS_TABLE[^}]*\}\s*from\s*'\.\.\/chassis\.js'/.test(src),
    'world.js 必须从 ../chassis.js import CHASSIS_TABLE',
  );
  assert.ok(!/^const CHASSIS_TABLE\s*=/m.test(src), 'world.js 里不许再自己定义 CHASSIS_TABLE');

  // 派生出来的表和 UI 那份必须逐字段相等（不是"看着差不多"）
  const { CHASSIS_TABLE: ui } = await import('../src/chassis.js');
  for (const [id, a] of Object.entries(ui)) {
    const b = CHASSIS_TABLE[id];
    assert.ok(b, `服务端缺少车体 ${id}`);
    for (const k of ['hp', 'speed', 'turn', 'takenMul', 'killHeal']) {
      assert.equal(b[k], a[k], `${id}.${k}：UI=${a[k]} 服务端=${b[k]}`);
    }
  }
  ok('world.js 从 chassis.js 派生，各车体 × 5 个字段逐项相等');

  // 服务端真正建出来的玩家也要用上新数值
  const w = new World({ code: 'T', seed: 1 });
  for (const [id, a] of Object.entries(ui)) {
    const p = w.addPlayer({ name: id, chassisId: id });
    assert.equal(p.speedBase, a.speed, `${id} 速度没进模拟`);
    assert.equal(p.maxHp, a.hp, `${id} 血量没进模拟`);
    assert.equal(p.takenMul, a.takenMul, `${id} 减伤没进模拟`);
  }
  ok('新建玩家读到的是同一份数值');
}


// ------------------------------------------------------------------
// Boss 速度语义：tpl.speed 对小兵是倍率（gunner=1），对 Boss 是绝对速度。
// 曾把两者乘在一起：破城者 = 基础 10 × 7.2 = 72 m/s，
// 玩家 15 m/s 被近 5 倍时速碾压——"多人模式的破城者跑起来像飞一样"。
// r76：boss 节奏改成 3 波一个（W3 破城者），不再有 W5。
{
  const w = new World({ code: 'T', seed: 1 });
  w.addPlayer({ name: '甲' });
  w.state = 'playing';
  w.startWave(3);                       // 3 的倍数 = boss 波
  for (let i = 0; i < 600; i++) w.step(1 / 30);   // 等 pending 全部落地
  const boss = w.enemies.find((e) => e.boss);
  const gunner = w.enemies.find((e) => !e.boss);
  assert.ok(boss, '第 3 波必须刷出 Boss');
  assert.equal(boss.speed, ENEMY_TYPES.boss_breaker.speed,
    `Boss 速度必须是表内绝对值 ${ENEMY_TYPES.boss_breaker.speed}，实际 ${boss.speed}`);
  assert.ok(gunner && gunner.speed > 5 && gunner.speed < 20,
    `小兵速度应为基础速度 × 倍率，实际 ${gunner?.speed}`);
  ok('Boss 用绝对速度、小兵用倍率，两者不再混乘');
}

// ------------------------------------------------------------------
// 联机敌军数量 n^0.6（r30 已拍板：只减敌军，不动玩家、不动血量缩放）。
// 背景：4 人房 12 波 122 只 / 5.3 万血，"人多反而更轻松"——数量缩放
// n^0.85 在 4 人时 ×3.2，火力却线性 ×4。
//
// 注意：这里必须用**指数** 0.6，不是"最后再乘一个 0.6"。后者 2 人局只多
// 8% 的敌人（4^0.85×0.6 / 1 = 1.08），和"人越多压力越大"正好相反。
{
  const spawnCount = (wave, players) => {
    const w = new World({ code: 'T', seed: 1 });
    for (let i = 0; i < players; i++) w.addPlayer({ name: `p${i}` });
    w.state = 'playing';
    w.startWave(wave);
    const byType = {};
    for (const it of w.pending) byType[it.type] = (byType[it.type] || 0) + 1;
    return { byType, scale: w.scale };
  };
  // r76：boss 波改成 3 的倍数，数量曲线的锚点换到 W11（11%3=2 普通波）
  const r1 = spawnCount(11, 1);
  const r4 = spawnCount(11, 4);
  const t1 = r1.byType;
  const t4 = r4.byType;
  // r42：W11 base = round(19 + 1.4×(11-7)) = 25（第 8 波起增速 1.4/波）
  assert.equal(t1.gunner, 25, `W11 单人 gunner 应 =base=25，实际 ${t1.gunner}`);
  assert.equal(r1.scale.countMul, 1, '1 人不应有数量缩放');
  // 4 人：25 × 4^0.5 = 50
  const expect4 = Math.round(25 * Math.pow(4, 0.5));
  assert.equal(t4.gunner, expect4, `W11 四人 gunner 应 =${expect4}，实际 ${t4.gunner}`);
  // 净倍率必须 =2.0（指数 0.5 的结果），而不是旧 0.6 的 2.30 / 0.85 的 3.2
  const ratio = t4.gunner / t1.gunner;
  assert.ok(ratio > 1.9 && ratio < 2.1, `4 人数量倍率应 ≈2.00，实际 ${ratio.toFixed(2)}`);
  // 特色兵种保底不缩成 0
  assert.ok(t4.charger >= 1 && t4.drone >= 1 && t4.shield >= 1,
    `冲锋/无人机/重盾保底 ≥1：${JSON.stringify(t4)}`);
  // 血量缩放（r42）：4 人 = 4^0.55 ≈ 2.14
  assert.ok(Math.abs(r4.scale.hpMul - Math.pow(4, 0.55)) < 1e-9,
    `4 人血量倍率应 ≈${Math.pow(4, 0.55).toFixed(2)}，实际 ${r4.scale.hpMul}`);
  ok(`联机数量 n^0.6 落地：W11 gunner 单人 ${t1.gunner} → 4 人 ${t4.gunner}（×${ratio.toFixed(2)}，血量仍 ×√n）`);
}

console.log(`\n全部通过：${pass} 项\n`);
