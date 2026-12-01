// 坦克合批（InstancedMesh）的离线回归测试。
//
// 这套东西的正确性只有两条：**画出来的东西和逐个 Mesh 一模一样**，
// 以及**实例容量跟得上车的数量**。前一条在这里用「实例矩阵 == 车体矩阵 × 部件本地矩阵」
// 钉死（渲染出来对不对比图更早发现问题）；后一条钉的是踩过的坑：
// 左右履带共用同一个部件批，一辆车会往同一批里写 2 个实例，
// 容量只按车数算就会写越界，多出来的实例读到缓冲外——画面上是履带乱飞。

import assert from 'node:assert/strict';
import * as THREE from '../vendor/three.module.js';
import { Tank } from '../src/Tank.js';
import { batchFor, updateBatches, batchStats } from '../src/TankBatch.js';

let pass = 0;
const ok = (name) => { pass++; console.log(`  · ${name}`); };
const near = (a, b, eps = 1e-5) => Math.abs(a - b) <= eps;

const scene = new THREE.Scene();
const mk = (x, z, extra = {}) => new Tank(scene, {
  team: 'enemy', type: 'gunner', detail: 'low', idLamp: false, hp: 100, x, z, ...extra,
});

console.log('\n[1] 低模车会被接管，玩家车不会');
{
  const e = mk(0, 0);
  let meshes = 0;
  e.group.traverse((o) => { if (o.isMesh) meshes++; });
  assert.equal(meshes, 0, '注册后场景图里不应再留下 Mesh（否则等于没合批）');
  assert.ok(e._parts && e._parts.length > 0, '零件表应记录每个部件的本地矩阵');
  assert.ok(e.turret.parent === e.group, '炮塔节点要保留，muzzle 和尾焰还挂在上面');

  const hi = new Tank(scene, { team: 'player', chassis: 'panther', detail: 'high', hp: 100, x: 200, z: 200 });
  let hiMeshes = 0;
  hi.group.traverse((o) => { if (o.isMesh) hiMeshes++; });
  assert.ok(hiMeshes > 0, '玩家高模不进批：负重轮要逐轮转，留在原路上');
  assert.equal(hi._parts, null);
  ok('敌人合批、玩家不合批，炮塔节点保留');
}

console.log('\n[2] 实例矩阵 == 车体矩阵 × 部件本地矩阵');
{
  const scene2 = new THREE.Scene();
  const a = new Tank(scene2, { team: 'enemy', type: 'gunner', detail: 'low', idLamp: false, x: 3, z: -4, rotY: 0.9 });
  a.setAim(2.1);                       // 炮塔相对车头转开
  a.recoil(); a.update(0.06);          // 后座让炮塔沿 -Z 退一点
  a.group.rotation.z = 0.25;           // 倒地倾斜
  updateBatches();

  scene2.updateMatrixWorld(true);
  const m = new THREE.Matrix4();
  // 实例下标要按写入顺序数：左右履带共用一个批，同一辆车的第二个履带落在 index 1，
  // 不能一律读 index 0（这正是"每车实例数 > 1"的那类部件）。
  const slot = new Map();
  let checked = 0;
  for (const r of a._parts) {
    const idx = slot.get(r.pb) || 0;
    slot.set(r.pb, idx + 1);
    const want = new THREE.Matrix4().multiplyMatrices(
      r.turretPart ? a.turret.matrixWorld : a.group.matrixWorld,
      r.local,
    );
    r.pb.mesh.getMatrixAt(idx, m);
    for (let i = 0; i < 16; i++) {
      assert.ok(near(m.elements[i], want.elements[i]),
        `部件 ${checked} 第 ${i} 项不一致：${m.elements[i]} vs ${want.elements[i]}`);
    }
    checked++;
  }
  // r54 删了斜首上装甲，一辆低模车从 9 件降到 8 件；r73 低模换环绕式履带
  // （上/下条 2×2 + 端墙 1 + 负重轮 12 + 诱导轮 4）后涨回 27 件左右。
  // 零件数只增不减的那种"顺手加回去"会被这里拦下，所以要同步抬高下限。
  assert.ok(checked >= 20, '一辆低模车至少 20 个部件都要对上');
  ok(`${checked} 个部件的实例矩阵与场景图完全一致（含炮塔角/后座/倾斜）`);
}

console.log('\n[3] 容量按「车数 × 每车实例数」算，履带不会写越界');
{
  const scene3 = new THREE.Scene();
  const tanks = [];
  for (let i = 0; i < 70; i++) {
    tanks.push(new Tank(scene3, {
      team: 'enemy', type: 'gunner', detail: 'low', idLamp: false, x: i * 3, z: 0,
    }));
  }
  updateBatches();
  const b = batchFor(scene3);
  // r74：低模履带滚动化。条带左右镜像几何 → 拆成两个批，每车 2 实例
  // （上+下条），且带 aTrackU 逐实例相位属性；诱导轮（同几何）每车 4；
  // 负重轮每车 12；端墙四面合一每车 1。
  const pbs = [...b.parts.values()];
  const quads = pbs.filter((pb) => pb.perTank === 4);
  assert.equal(quads.length, 1, '诱导轮应成一个每车4实例的批');
  for (const pb of quads) {
    assert.equal(pb.n, 280, `每车4实例×70车=280（实际 ${pb.n}）`);
    assert.ok(pb.mesh.instanceMatrix.count >= pb.n,
      `实例缓冲必须装得下：${pb.mesh.instanceMatrix.count} < ${pb.n}`);
    assert.equal(pb.mesh.count, pb.n, '绘制的实例数要与写入的一致');
  }
  const strips = pbs.filter((pb) => pb.perTank === 2 && pb.scroll);
  assert.equal(strips.length, 2, '左右履带条（镜像几何）应各成一个每车2实例的滚动批');
  for (const pb of strips) {
    assert.equal(pb.n, 140, `每车2实例×70车=140（实际 ${pb.n}）`);
    const attr = pb.geo.attributes.aTrackU;
    assert.ok(attr && attr.count >= pb.n, `相位缓冲必须装得下（${attr && attr.count} < ${pb.n}）`);
    assert.equal(pb.mesh.count, pb.n, '绘制的实例数要与写入的一致');
  }
  const road = pbs.find((pb) => pb.perTank === 12);
  assert.ok(road, '负重轮应成一个每车12实例的批');
  assert.equal(road.n, 840, '70 辆车的负重轮应有 840 个实例');
  const walls = pbs.find((pb) => pb.perTank === 1 && pb.n === 70 && pb.mesh.geometry.index === null);
  assert.ok(walls, '端墙四面合一（mergeParts 非索引几何）应成一个每车1实例的批');
  ok(`70 辆车 → 履带条 140×2 + 诱导轮 280 + 负重轮 840 + 端墙 70 个实例，缓冲全部装得下`);

  console.log('\n[3b] 滚动履带批的逐实例相位：每车独立、车不动相位不变');
  {
    // 批写入顺序 = b.tanks 注册顺序（全部可见），每车占 perTank 个槽
    const pos = new Map();
    b.tanks.forEach((t, i) => pos.set(t, i));
    const slotOf = (pb, t) => pos.get(t) * pb.perTank;
    // 静止车相位恒 0；动过的车相位按里程推进 —— 同批互不干扰
    tanks[5].odometer += 1.2;
    tanks[5].update(0.05);
    updateBatches();
    for (const pb of strips) {
      const attr = pb.geo.attributes.aTrackU;
      const moved = attr.array[slotOf(pb, tanks[5])];
      assert.ok(Math.abs(moved) > 0.01, `动过的车相位应非零（实际 ${moved}）`);
      for (let i = 0; i < 70; i++) {
        if (i === 5) continue;
        assert.equal(attr.array[slotOf(pb, tanks[i])], 0, `静止车 ${i} 相位应保持 0`);
      }
    }
    ok('动过的车相位推进、其余 69 辆静止车相位不动（不会全场假滚）');
  }
}

console.log('\n[4] 移除后自动收尸');
{
  const before = batchStats();
  const until = before.tanks;
  const tank = mk(0, 0);
  updateBatches();
  assert.ok(batchStats().tanks > until, '新建的车应立刻计入');

  tank.dispose(scene);
  updateBatches();
  assert.equal(batchStats().tanks, until, 'dispose 之后应从批里摘掉');

  // 单机里 enemy 是直接 scene.remove(group) 走的，不调 dispose —— 也要收尸
  const ghost = mk(9, 9);
  updateBatches();
  scene.remove(ghost.group);
  updateBatches();
  assert.equal(batchStats().tanks, until, '裸 scene.remove 也要被下一帧自动剔除');
  ok('dispose 与裸 remove 两条路径都能收尸');
}

console.log(`\n坦克合批 ${pass} 项通过`);
