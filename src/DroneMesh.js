// 四旋翼无人机（r76）
//
// 以前 drone/mdrone 走的是 Tank 低模路径——玩家看到的是"悬空的迷你坦克"。
// 这个文件给它真正的造型：扁圆机身 + 四条斜臂 + 四个旋转桨盘 + 腹部载荷。
//
// 渲染走**独立实例批**（不走 TankBatch）：全场所有无人机共享
//   机身批（按 variant 分两个 InstancedMesh）+ 桨叶批 + 自爆警示灯批，
// 一场仗不管天上飘多少架，都只有 3~4 个 draw call。
// 桨叶每帧按"每架随机相位 + 每臂 90°"重写矩阵（与 TankBatch 的轮子同思路）。
//
// 清理不用逐处调 dispose：批的 update 每帧检查 group 是否还挂在场景上
// （Game/coop 击杀时本来就 scene.remove(group)），掉了就自动注销。
//
// 对象接口对齐 Tank 的子集（Enemy/Game 对无人机会用到的）：
//   group / speed / hp / maxHp / alive / radius
//   aimTowards(yaw, dt, rate)   —— 整机转向（无人机没有独立炮塔）
//   turretYaw                   —— 机头朝向
//   muzzleWorld(out)            —— 机头前缘（发射追踪弹用）
//   takeDamage(dmg) / onDamaged / recoil()（空实现，fire() 会调）
import * as THREE from '../vendor/three.module.js';

// ---------- 几何（模块级共享） ----------

/**
 * 本体外接圆直径（米，scale = 1 时）：
 *   桨位最外 0.37 + 桨叶半长 0.20 = 0.57，直径 ≈ 1.14。
 * 实际屏幕尺寸 = 本值 × group.scale（Enemy/coop 从 ENEMY_TYPES[type].scale 取，r80 起 1.75 / 1.80 → 2.00 / 2.05 米）。
 */
export const DRONE_SPAN_M = 1.14;

/** 把若干 [geometry, x, y, z, ry] 合并成一个 BufferGeometry（与 Tank.mergeParts 同思路） */
function mergeParts(entries) {
  const pos = [];
  const nor = [];
  const uv = [];
  const m = new THREE.Matrix4();
  const q = new THREE.Quaternion();
  const p = new THREE.Vector3();
  const sc = new THREE.Vector3(1, 1, 1);
  for (const [g0, x, y, z, ry = 0] of entries) {
    const g = g0.clone();
    q.setFromAxisAngle(new THREE.Vector3(0, 1, 0), ry);
    m.compose(p.set(x, y, z), q, sc);
    g.applyMatrix4(m);
    const pa = g.getAttribute('position');
    const na = g.getAttribute('normal');
    const ua = g.getAttribute('uv');
    for (let i = 0; i < pa.count; i++) {
      pos.push(pa.getX(i), pa.getY(i), pa.getZ(i));
      nor.push(na.getX(i), na.getY(i), na.getZ(i));
      uv.push(ua ? ua.getX(i) : 0, ua ? ua.getY(i) : 0);
    }
  }
  const out = new THREE.BufferGeometry();
  out.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  out.setAttribute('normal', new THREE.Float32BufferAttribute(nor, 3));
  out.setAttribute('uv', new THREE.Float32BufferAttribute(uv, 2));
  return out;
}

const BOX = (w, h, d) => new THREE.BoxGeometry(w, h, d);
const CYL = (rt, rb, h, seg = 8) => new THREE.CylinderGeometry(rt, rb, h, seg);

/** 十字星形机体：两块正交平板叠成四芒星 + 中心圆舱（两种无人机共用，桨盘架星角） */
const BODY = mergeParts([
  [BOX(0.8, 0.06, 0.18), 0, 0, 0],          // 星臂·横
  [BOX(0.18, 0.045, 0.8), 0, 0, 0],         // 星臂·纵（略薄，避免与横臂共面闪烁）
  [CYL(0.14, 0.17, 0.15), 0, 0.03, 0],      // 中心舱（略鼓，盖住交叠处）
]);

/** 桨叶：十字双叶 + 桨毂（绕自身 Y 转） */
const ROTOR = mergeParts([
  [BOX(0.4, 0.018, 0.05), 0, 0.09, 0],
  [BOX(0.05, 0.018, 0.4), 0, 0.09, 0],
  [CYL(0.03, 0.035, 0.05), 0, 0.08, 0],
]);

/** 自爆警示灯 */
const LAMP_GEO = new THREE.SphereGeometry(0.055, 6, 5);

// ---------- 材质 ----------
const bodyMat = (c) => new THREE.MeshStandardMaterial({ color: c, roughness: 0.8, metalness: 0.25 });
const ROTOR_MAT = new THREE.MeshStandardMaterial({ color: 0x2a2330, roughness: 0.9 });
const LAMP_MAT = new THREE.MeshBasicMaterial({ color: 0xff3b26 });

// 桨位（与四个星角对齐）
const ROTOR_LOCAL = [
  [0.37, 0.09, 0], [-0.37, 0.09, 0],
  [0, 0.09, 0.37], [0, 0.09, -0.37],
];
const ROTOR_CAP = 256;    // 4 桨/架 → 最多 64 架
const BODY_CAP = 64;

class DroneBatch {
  constructor(scene) {
    this.scene = scene;
    this.items = new Map();   // DroneMesh -> { phase }
    const mk = (geo, mat, cap) => {
      const im = new THREE.InstancedMesh(geo, mat, cap);
      im.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
      im.count = 0;
      im.castShadow = true;
      im.frustumCulled = false;
      scene.add(im);
      return im;
    };
    // 机身按 variant 分两个批（几何同一套 BODY，颜色区分身份）
    this.bomber = mk(BODY, bodyMat(0x9c3f6e), BODY_CAP);
    this.missile = mk(BODY, bodyMat(0x7c3058), BODY_CAP);
    this.rotors = mk(ROTOR, ROTOR_MAT, ROTOR_CAP);
    this.lamp = mk(LAMP_GEO, LAMP_MAT, BODY_CAP);

    this._m = new THREE.Matrix4();
    this._m2 = new THREE.Matrix4();
    this._q = new THREE.Quaternion();
    this._qRotor = new THREE.Quaternion();
    this._p = new THREE.Vector3();
    this._s = new THREE.Vector3();
    this._up = new THREE.Vector3(0, 1, 0);
  }

  update(dt) {
    // 自动清理：宿主已从场景摘除（被击杀 / 局结束）→ 注销
    for (const d of this.items.keys()) {
      if (!d.group.parent || !d.alive) this.items.delete(d);
    }
    let nb = 0, nm = 0, nr = 0, nl = 0;
    for (const [d, info] of this.items) {
      info.phase = (info.phase + dt * 58) % (Math.PI * 2);   // 桨转速
      const g = d.group;
      this._q.setFromAxisAngle(this._up, g.rotation.y);
      this._p.set(g.position.x, g.position.y, g.position.z);
      this._s.set(g.scale.x, g.scale.y, g.scale.z);
      this._m.compose(this._p, this._q, this._s);

      if (d.variant === 'missile') this.missile.setMatrixAt(nm++, this._m);
      else this.bomber.setMatrixAt(nb++, this._m);

      // 四具桨：机身矩阵 × 桨位偏移 × 自旋
      for (let k = 0; k < 4; k++) {
        const [lx, ly, lz] = ROTOR_LOCAL[k];
        this._qRotor.setFromAxisAngle(this._up, info.phase + k * Math.PI / 2);
        this._p.set(lx, ly, lz);
        this._s.set(1, 1, 1);
        this._m2.compose(this._p, this._qRotor, this._s);
        this._m2.premultiply(this._m);
        this.rotors.setMatrixAt(nr++, this._m2);
      }

      // 自爆灯：约 2.4Hz 闪烁（导弹型不挂灯，靠发射管认）
      if (d.variant === 'bomber') {
        const blink = Math.sin(performance.now() * 0.015 + info.phase) > 0 ? 1 : 0.05;
        this._p.set(0, 0.16, 0);
        this._s.set(blink, blink, blink);
        this._m2.compose(this._p, this._qRotor.identity(), this._s);
        this._m2.premultiply(this._m);
        this.lamp.setMatrixAt(nl++, this._m2);
      }
    }
    this.bomber.count = nb;
    this.missile.count = nm;
    this.rotors.count = nr;
    this.lamp.count = nl;
    this.bomber.instanceMatrix.needsUpdate = true;
    this.missile.instanceMatrix.needsUpdate = true;
    this.rotors.instanceMatrix.needsUpdate = true;
    this.lamp.instanceMatrix.needsUpdate = true;
  }
}

const batches = new WeakMap();

function batchFor(scene) {
  let b = batches.get(scene);
  if (!b) { b = new DroneBatch(scene); batches.set(scene, b); }
  return b;
}

/** 每帧调一次（Game.update / coop.update），推进桨叶与清理 */
export function updateDroneBatches(scene, dt) {
  const b = batches.get(scene);
  if (b) b.update(dt);
}

// ---------- 无人机对象 ----------

export class DroneMesh {
  constructor(scene, { hp = 40, speed = 17, variant = 'bomber', x = 0, z = 0, rotY = null } = {}) {
    this.variant = variant;
    this.maxHp = hp;
    this.hp = hp;
    this.speed = speed;
    this.alive = true;
    // 默认值与 ENEMY_TYPES.drone/mdrone.radius 一致（r80：1.00 / 0.95），
    // 联机 coop 构造时不传 radius，靠这里兜底 —— 两边不能各写一份。
    this.radius = variant === 'missile' ? 0.95 : 1.0;
    this.onDamaged = null;
    this.dmgMul = 1;
    this.turretYaw = rotY ?? Math.PI * 2 * Math.random();

    this.group = new THREE.Group();
    this.group.position.set(x, 1.05, z);
    this.group.rotation.y = this.turretYaw;
    scene.add(this.group);          // 挂点：血条挂这里；本体网格走实例批

    // 悬停基线：单机 Enemy 自己写 y（bobT），联机快照会把 y 清零——
    // 所以 bob 统一收进 update()：每帧从 hoverBase 重算，联机也能用。
    this.hoverBase = 1.05;
    this._bobT = Math.random() * Math.PI * 2;
    this._batchScene = scene;
    batchFor(scene);
    batches.get(scene).items.set(this, { phase: Math.random() * Math.PI * 2 });
  }

  /** 表现层：悬停起伏（联机每帧也会调，见 coop.update） */
  update(dt) {
    this._bobT += dt;
    const amp = this.variant === 'missile' ? 0.25 : 0.3;
    this.group.position.y = this.hoverBase + Math.sin(this._bobT * 3.2) * amp;
  }

  /** 击杀/清场：摘挂点（实例批靠 parent 检查自动注销） */
  dispose(scene) {
    if (this.group.parent) this.group.parent.remove(this.group);
    const b = batches.get(scene || this._batchScene);
    if (b) b.items.delete(this);
  }

  get yaw() { return this.group.rotation.y; }

  /** 整机转向（rate = rad/s），返回剩余误差（绝对值） */
  aimTowards(yaw, dt, rate) {
    this.turretYaw = yaw;
    let d = yaw - this.group.rotation.y;
    while (d > Math.PI) d -= Math.PI * 2;
    while (d < -Math.PI) d += Math.PI * 2;
    const max = rate * dt;
    const step = Math.max(-max, Math.min(max, d));
    this.group.rotation.y += step;
    return Math.abs(d - step);
  }

  /** 服务端快照直接设朝向 */
  setAim(yaw) { this.turretYaw = yaw; this.group.rotation.y = yaw; }

  /** 机头前缘：追踪弹的出生点（0.45 m 是本体半宽，要跟着 group.scale 一起放大） */
  muzzleWorld(out) {
    const y = this.group.rotation.y;
    const d = 0.45 * (this.group.scale.x || 1);
    return out.set(
      this.group.position.x + Math.sin(y) * d,
      this.group.position.y,
      this.group.position.z + Math.cos(y) * d,
    );
  }

  takeDamage(dmg) {
    if (!this.alive) return false;
    this.hp -= dmg * (this.dmgMul || 1);
    if (this.onDamaged) this.onDamaged();
    if (this.hp <= 0) {
      this.alive = false;
      return true;
    }
    return false;
  }

  /** fire() 会调：无人机没有后座动画 */
  recoil() {}

  /** 玩家冲刺撞击等路径可能调到：无实体碰撞体，空实现 */
  hitTest() { return false; }
}
