import * as THREE from '../vendor/three.module.js';
import { aimTurret, angleDiff } from './core/motion.js';
import { TURRET_SNAP_RATE, normalizeChassisId } from './chassis.js';
import { tankSkin } from './teams.js';
import { batchFor } from './TankBatch.js';

// ======================================================================
// 材质 / 几何体缓存
// 所有坦克共享几何体与材质，避免每辆车重复构建（敌人多时开销集中在 draw call）
// ======================================================================
const matCache = new Map();
function mat(color, opts = {}) {
  const key = `${color}|${opts.emissive ?? ''}|${opts.emissiveIntensity ?? ''}|${opts.roughness ?? ''}|${opts.metalness ?? ''}`;
  let m = matCache.get(key);
  if (!m) {
    m = new THREE.MeshStandardMaterial({ color, roughness: 0.78, metalness: 0.18, ...opts });
    matCache.set(key, m);
  }
  return m;
}

const geoCache = new Map();
function geo(key, factory) {
  let g = geoCache.get(key);
  if (!g) {
    g = factory();
    geoCache.set(key, g);
  }
  return g;
}

// 识别灯的灯珠：MeshBasicMaterial 不吃光照，颜色就是色板里的那个值。
// 为什么不用高 emissive 的 Standard 材质：emissiveIntensity 一过 1，经过
// ACES 色调映射会饱和成白点——敌我都是白点，等于没做区分（第一版实测就是这样）。
const basicCache = new Map();
function basicMat(color) {
  let m = basicCache.get(color);
  if (!m) {
    m = new THREE.MeshBasicMaterial({ color });
    basicCache.set(color, m);
  }
  return m;
}

const BOX = (w, h, d) => geo(`b:${w}:${h}:${d}`, () => new THREE.BoxGeometry(w, h, d));

/** 实例化轮子每帧写矩阵用的复用 dummy（单线程，一个够用） */
const _wheelDummy = new THREE.Object3D();
/** 轴向 X 的圆柱（负重轮） */
const CYLX = (r1, r2, h, seg) => geo(`cx:${r1}:${r2}:${h}:${seg}`, () => {
  const g = new THREE.CylinderGeometry(r1, r2, h, seg);
  g.rotateZ(Math.PI / 2);
  return g;
});
/** 沿 +Z 从 0 延伸到 len 的圆柱（炮管） */
const CYLZ = (r1, r2, len, seg) => geo(`cz:${r1}:${r2}:${len}:${seg}`, () => {
  const g = new THREE.CylinderGeometry(r2, r1, len, seg);
  g.rotateX(Math.PI / 2);
  g.translate(0, 0, len / 2);
  return g;
});
/** 轴向 Y 的圆柱（车长塔 / 舱盖 / 机枪座），spin 用于让多边形的一条边朝前 */
const CYLY = (rt, rb, h, seg, spin = 0) => geo(`cy:${rt}:${rb}:${h}:${seg}:${spin}`, () => {
  const g = new THREE.CylinderGeometry(rt, rb, h, seg);
  if (spin) g.rotateY(spin);
  return g;
});

function add(parent, geometry, material, x, y, z, rx = 0, ry = 0, rz = 0, shadow = false) {
  const m = new THREE.Mesh(geometry, material);
  m.position.set(x, y, z);
  if (rx) m.rotation.x = rx;
  if (ry) m.rotation.y = ry;
  if (rz) m.rotation.z = rz;
  m.castShadow = shadow;
  parent.add(m);
  return m;
}

// ======================================================================
// 示范改造（r64 demo）：好看不贵的三条路
// ----------------------------------------------------------------------
// 1. 程序装甲贴图 —— 焊缝/铆钉/划痕/泥污/车号全画进一张 canvas，贴到车体上。
//    细节感来自"表面"而不是"几何"，不增加任何 draw call。
// 2. 静态部件合并 —— 同材质的装饰件（侧裙/挡泥板/格栅/负重轮）焊成一个
//    BufferGeometry，一辆车十几个部件压到几次提交。
// 3. UV 履带 —— 履带滚动改为贴图 offset 滚动，16 个负重轮不用逐个转。
//
// 开关：opts.fancy（默认 false，游戏现状不变；示范页显式打开）。
// Node 侧（test/tankbatch.test.mjs 在无 document 环境跑）自动回退旧路径。
// ======================================================================

const texCache = new Map();

/** 十六进制颜色转 css，顺便算一个变暗版本（焊缝/格栅线用） */
function shade(hex, mul) {
  const r = Math.round(((hex >> 16) & 255) * mul);
  const g = Math.round(((hex >> 8) & 255) * mul);
  const b = Math.round((hex & 255) * mul);
  return `rgb(${r},${g},${b})`;
}

/** 稳定伪随机：同一辆车每次生成的污渍布局一致 */
function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a |= 0; a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * 装甲板贴图：底盘色 + 边框装甲缝 + 铆钉 + 划痕 + 泥污 + 车号。
 * @param {number} hex 车体色
 * @param {{number?: string, plate?: string}} o number=车号，plate=缓存键区分车体/炮塔
 */
function plateTexture(hex, o = {}) {
  if (typeof document === 'undefined') return null;
  const key = `plate:${hex}:${o.plate || ''}:${o.number || ''}`;
  if (texCache.has(key)) return texCache.get(key);

  const S = 512;
  const cv = document.createElement('canvas');
  cv.width = cv.height = S;
  const c = cv.getContext('2d');
  const R = mulberry32(0x0721);

  c.fillStyle = shade(hex, 1);
  c.fillRect(0, 0, S, S);

  // 泥污：底边和角落堆一层半透明深色斑
  for (let i = 0; i < 90; i++) {
    const nearEdge = R() < 0.7;
    const x = nearEdge ? R() * S : S * 0.2 + R() * S * 0.6;
    const y = nearEdge ? (R() < 0.5 ? S - R() * 120 : R() * 80) : R() * S;
    c.fillStyle = `rgba(30,26,20,${0.05 + R() * 0.09})`;
    c.beginPath();
    c.ellipse(x, y, 14 + R() * 44, 8 + R() * 26, R() * Math.PI, 0, Math.PI * 2);
    c.fill();
  }
  // 油渍垂痕：从上边缘往下淌的几道
  for (let i = 0; i < 7; i++) {
    const x = R() * S;
    const len = 60 + R() * 180;
    const grd = c.createLinearGradient(0, 0, 0, len);
    grd.addColorStop(0, 'rgba(20,18,14,0.35)');
    grd.addColorStop(1, 'rgba(20,18,14,0)');
    c.fillStyle = grd;
    c.fillRect(x, 0, 3 + R() * 6, len);
  }
  // 划痕：细亮线（装甲磨出来的高光）
  c.lineCap = 'round';
  for (let i = 0; i < 26; i++) {
    const x0 = R() * S, y0 = R() * S, a = R() * Math.PI, l = 12 + R() * 70;
    c.strokeStyle = `rgba(255,244,220,${0.06 + R() * 0.12})`;
    c.lineWidth = 1 + R() * 1.6;
    c.beginPath();
    c.moveTo(x0, y0);
    c.lineTo(x0 + Math.cos(a) * l, y0 + Math.sin(a) * l);
    c.stroke();
  }
  // 焊缝：横向两条 + 纵向一条，把板面分成几块装甲区
  c.strokeStyle = 'rgba(0,0,0,0.28)';
  c.lineWidth = 4;
  for (const y of [S * 0.36, S * 0.68]) {
    c.beginPath(); c.moveTo(8, y); c.lineTo(S - 8, y); c.stroke();
  }
  c.beginPath(); c.moveTo(S * 0.62, 8); c.lineTo(S * 0.62, S - 8); c.stroke();
  // 焊缝的高光边（凸起感）
  c.strokeStyle = 'rgba(255,255,255,0.09)';
  c.lineWidth = 1.5;
  for (const y of [S * 0.36 - 3, S * 0.68 - 3]) {
    c.beginPath(); c.moveTo(8, y); c.lineTo(S - 8, y); c.stroke();
  }
  // 边框装甲缝 + 铆钉
  c.strokeStyle = 'rgba(0,0,0,0.4)';
  c.lineWidth = 7;
  c.strokeRect(10, 10, S - 20, S - 20);
  for (let i = 14; i < S - 12; i += 40) {
    for (const [x, y] of [[i, 20], [i, S - 20], [20, i], [S - 20, i]]) {
      c.fillStyle = 'rgba(0,0,0,0.4)';
      c.beginPath(); c.arc(x, y, 4.2, 0, Math.PI * 2); c.fill();
      c.fillStyle = 'rgba(255,255,255,0.16)';
      c.beginPath(); c.arc(x - 1.2, y - 1.4, 1.8, 0, Math.PI * 2); c.fill();
    }
  }
  // 车号：右下角白色喷字（带掉漆缺口感）
  if (o.number) {
    c.save();
    c.fillStyle = 'rgba(232,226,208,0.82)';
    c.font = 'bold 64px "Courier New", monospace';
    c.textBaseline = 'alphabetic';
    c.fillText(o.number, S - 190, S - 44);
    c.restore();
  }

  const tex = new THREE.CanvasTexture(cv);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.anisotropy = 4;
  texCache.set(key, tex);
  return tex;
}

/**
 * 灰度风化贴图（r75）：敌人的"装甲细节"。与 plateTexture 同一套绘制语言
 * （焊缝/铆钉/划痕/泥污/油渍垂痕），但只画明度不画颜色 —— 材质的 color
 * 会与贴图相乘染色，17 种敌配共用这**一张**贴图（256² RGBA+ mip ≈ 0.33MB），
 * draw call 不变（材质仍按颜色各一份、各一批）。
 * 与玩家全彩装甲贴图的区别：不印车号、风化更重（杂兵旧、破、脏，
 * 衬托玩家车是"精装"）。Node 测试环境（无 document）回退 null。
 */
let _grayWx = null;
function grayWeatherTexture() {
  if (typeof document === 'undefined') return null;
  if (_grayWx) return _grayWx;

  const S = 256;
  const cv = document.createElement('canvas');
  cv.width = cv.height = S;
  const c = cv.getContext('2d');
  const R = mulberry32(0x9e17);

  // 底色取 ~0.79 灰：染色后整体比纯色暗一档，正好是"旧车漆"的观感
  c.fillStyle = '#c9c9c9';
  c.fillRect(0, 0, S, S);

  // 泥污：比玩家版更密更重（杂兵不洗车）
  for (let i = 0; i < 70; i++) {
    const nearEdge = R() < 0.72;
    const x = nearEdge ? R() * S : S * 0.2 + R() * S * 0.6;
    const y = nearEdge ? (R() < 0.5 ? S - R() * 70 : R() * 46) : R() * S;
    c.fillStyle = `rgba(0,0,0,${0.08 + R() * 0.14})`;
    c.beginPath();
    c.ellipse(x, y, 7 + R() * 24, 4 + R() * 14, R() * Math.PI, 0, Math.PI * 2);
    c.fill();
  }
  // 油渍垂痕
  for (let i = 0; i < 6; i++) {
    const x = R() * S;
    const len = 30 + R() * 90;
    const grd = c.createLinearGradient(0, 0, 0, len);
    grd.addColorStop(0, 'rgba(0,0,0,0.4)');
    grd.addColorStop(1, 'rgba(0,0,0,0)');
    c.fillStyle = grd;
    c.fillRect(x, 0, 2 + R() * 4, len);
  }
  // 划痕：磨出来的高光
  c.lineCap = 'round';
  for (let i = 0; i < 34; i++) {
    const x0 = R() * S, y0 = R() * S, a = R() * Math.PI, l = 6 + R() * 36;
    c.strokeStyle = `rgba(255,255,255,${0.07 + R() * 0.13})`;
    c.lineWidth = 0.8 + R() * 1.2;
    c.beginPath();
    c.moveTo(x0, y0);
    c.lineTo(x0 + Math.cos(a) * l, y0 + Math.sin(a) * l);
    c.stroke();
  }
  // 焊缝：两横一纵分装甲区 + 高光边
  c.strokeStyle = 'rgba(0,0,0,0.32)';
  c.lineWidth = 2.5;
  for (const y of [S * 0.36, S * 0.68]) {
    c.beginPath(); c.moveTo(4, y); c.lineTo(S - 4, y); c.stroke();
  }
  c.beginPath(); c.moveTo(S * 0.62, 4); c.lineTo(S * 0.62, S - 4); c.stroke();
  c.strokeStyle = 'rgba(255,255,255,0.1)';
  c.lineWidth = 1;
  for (const y of [S * 0.36 - 2, S * 0.68 - 2]) {
    c.beginPath(); c.moveTo(4, y); c.lineTo(S - 4, y); c.stroke();
  }
  // 边框装甲缝 + 铆钉
  c.strokeStyle = 'rgba(0,0,0,0.42)';
  c.lineWidth = 4;
  c.strokeRect(5, 5, S - 10, S - 10);
  for (let i = 8; i < S - 6; i += 20) {
    for (const [x, y] of [[i, 10], [i, S - 10], [10, i], [S - 10, i]]) {
      c.fillStyle = 'rgba(0,0,0,0.42)';
      c.beginPath(); c.arc(x, y, 2.1, 0, Math.PI * 2); c.fill();
      c.fillStyle = 'rgba(255,255,255,0.16)';
      c.beginPath(); c.arc(x - 0.7, y - 0.8, 0.9, 0, Math.PI * 2); c.fill();
    }
  }

  _grayWx = new THREE.CanvasTexture(cv);
  _grayWx.colorSpace = THREE.SRGBColorSpace;
  _grayWx.anisotropy = 4;
  return _grayWx;
}

/**
 * 染色风化材质（r75）：共享灰度贴图 × 阵营颜色。按颜色缓存 —— 同色敌配
 * 共享一份材质实例，合批按材质分组不受影响；draw call 与纯色时代持平。
 */
const tintCache = new Map();
function tintedMat(hex, tex) {
  const key = `${hex}`;
  let m = tintCache.get(key);
  if (!m) {
    m = new THREE.MeshStandardMaterial({ color: hex, map: tex, roughness: 0.78, metalness: 0.18 });
    tintCache.set(key, m);
  }
  return m;
}

/**
 * 履带盒：BoxGeometry 但顶/底面 UV 交换（py/ny 的 U 轴本来沿车宽，链节会
 * 横着挤在 0.5 宽的顶面上、沿车长被拉直——40° 俯角的主视角看顶面纹丝不动）。
 * 交换后链节沿车长走：顶面滚动 = 履带上环前移，底面 = 下环后移，与真实履带
 * 循环一致；侧面（主贴图面）不动。仅影响 UV，几何不变。
 */
function trackGeo(w, h, d, mirrorNx) {
  return geo(`tb:${w}:${h}:${d}:${mirrorNx ? 1 : 0}`, () => {
    const g = new THREE.BoxGeometry(w, h, d);
    const uv = g.attributes.uv;
    // 24 顶点按面序 px,nx,py,ny,pz,nz 各 4 个：py(8-11) 与 ny(12-15) 交换 uv
    // （实测：py 原始 u 沿 +X、v 沿 −Z；ny 原始 u 沿 +X、v 沿 +Z。
    //   交换后：py 的 u 朝 −Z，ny 的 u 朝 +Z。）
    for (let k = 8; k < 16; k++) {
      const u = uv.getX(k), v = uv.getY(k);
      uv.setXY(k, v, u);
    }
    // 左盒外侧面（nx，u 原始朝 +Z）与顶面（交换后 u 朝 −Z）方向相反，
    // 单靠 offset 无法让两面同向滚动 → 镜像 nx 的 u（周期肋条纹理镜像无感），
    // 使外侧面/顶面/底面的 u 统一后，offset=+φ 时：侧面+顶面前滚、底面后拖，
    // 与真实履带运动学一致（r68 实测 UV 数据修正，推翻 r64 的 ±φ 反向假设）。
    if (mirrorNx) {
      for (let k = 4; k < 8; k++) uv.setX(k, 1 - uv.getX(k));
    }
    return g;
  });
}

/**
 * 履带链节贴图：暗底 + 亮肋横条 + 中央导向齿 + 泥点，RepeatWrapping 沿 U 滚动。
 * r65 可见性重做：手机上履带条又窄又暗，64px 低对比贴图在 grazing 角被 mip 糊成
 * 一条灰带，滚动完全不可读。对策：128px 高对比（亮肋上沿 + 近黑深槽）+ 中央导向
 * 齿竖脊 + anisotropy 8（侧面几乎永远是 grazing 角，各向异性过滤是可读性的命根）。
 */
function trackTexture() {
  if (typeof document === 'undefined') return null;
  const key = 'track';
  if (texCache.has(key)) return texCache.get(key);
  const S = 128;
  const cv = document.createElement('canvas');
  cv.width = S; cv.height = S;
  const c = cv.getContext('2d');
  c.fillStyle = '#10141a';
  c.fillRect(0, 0, S, S);
  // 一节链板（每贴图 4 节）：亮肋 + 近黑深槽 + 上沿高光
  for (let x = 0; x < S; x += 32) {
    c.fillStyle = '#39434e';
    c.fillRect(x + 3, 0, 22, S);
    c.fillStyle = '#05070a';
    c.fillRect(x + 25, 0, 7, S);
    c.fillStyle = '#6b7885';
    c.fillRect(x + 3, 0, 22, 7);              // 上沿高光，滚动时是主要运动线索
    c.fillStyle = 'rgba(0,0,0,0.5)';
    c.fillRect(x + 3, S - 8, 22, 8);          // 下沿阴影，增强立体
    // 中央导向齿：竖脊贯穿（对应履带上的导向凸起）
    c.fillStyle = '#2b333c';
    c.fillRect(x + 10, 0, 8, S);
    c.fillStyle = '#4c5763';
    c.fillRect(x + 11, 0, 3, S);
  }
  // 泥点
  const R = mulberry32(0x99);
  for (let i = 0; i < 26; i++) {
    c.fillStyle = `rgba(52,44,30,${0.15 + R() * 0.2})`;
    c.fillRect(R() * S, R() * S, 3 + R() * 7, 3 + R() * 7);
  }
  const tex = new THREE.CanvasTexture(cv);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.RepeatWrapping;
  tex.anisotropy = 8;
  texCache.set(key, tex);
  return tex;
}

/** 把若干同材质的静态部件焊成一个几何体（每个条目 = 几何 + 本地变换） */
function mergeParts(entries) {
  const pos = [], nor = [], uv = [];
  const m = new THREE.Matrix4();
  const q = new THREE.Quaternion();
  const eu = new THREE.Euler();
  const one = new THREE.Vector3(1, 1, 1);
  const p0 = new THREE.Vector3();
  for (const it of entries) {
    const g = it.g.toNonIndexed();
    eu.set(it.rx || 0, it.ry || 0, it.rz || 0);
    q.setFromEuler(eu);
    m.compose(p0.set(it.x || 0, it.y || 0, it.z || 0), q, one);
    g.applyMatrix4(m);
    const p = g.getAttribute('position');
    const n = g.getAttribute('normal');
    const u = g.getAttribute('uv');
    for (let i = 0; i < p.count; i++) {
      pos.push(p.getX(i), p.getY(i), p.getZ(i));
      nor.push(n.getX(i), n.getY(i), n.getZ(i));
      uv.push(u.getX(i), u.getY(i));
    }
  }
  const out = new THREE.BufferGeometry();
  out.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  out.setAttribute('normal', new THREE.Float32BufferAttribute(nor, 3));
  out.setAttribute('uv', new THREE.Float32BufferAttribute(uv, 2));
  return out;
}

// ======================================================================
// 车体尺寸表
// ======================================================================
// 车体尺寸。现在只有一款「豹式」，沿用原均衡型的比例。
// 旧的 light / heavy / hunter 键保留成一模一样的数值别名：
// 老版本客户端或老存档里可能还带这些 id，查不到就会退回第一项，
// 车会凭空变大或变小——玩家看到的是"我的车不认识了"，很难归因。
const PANTHER = { hw: 2.2, hh: 0.9, hl: 3.2, hy: 0.86, tw: 0.58, th: 0.66, tl: 3.45, tx: 1.06, n: 6, wr: 0.26, radius: 1.45 };
const SIZE = {
  panther: PANTHER,
  balanced: PANTHER,
  light: PANTHER,
  heavy: PANTHER,
  hunter: PANTHER,
};

function makeMats({ body, accent, metal }, weathered = false) {
  // r75：weathered=true 时 body/accent 挂共享灰度风化贴图（按色染色）。
  // metal/wheel/glass 保持原样 —— 轮毂单色是用户定稿（r73），
  // 炮管金属件挂泥污贴图反而假。
  const wx = weathered ? grayWeatherTexture() : null;
  return {
    body: wx ? tintedMat(body, wx) : mat(body),
    accent: wx ? tintedMat(accent, wx) : mat(accent),
    metal: mat(metal),
    dark: mat(0x181c20, { roughness: 0.94, metalness: 0.1 }),
    wheel: mat(0x252b31, { roughness: 0.86, metalness: 0.3 }),
    glass: mat(0x9fe3f5, { emissive: 0x2d7d99, emissiveIntensity: 0.85, roughness: 0.28, metalness: 0.4 }),
  };
}

/**
 * 负重轮专用材质对（模块级单例，轮色与阵营无关）：
 * 均匀深色圆柱绕自身轴转，剪影完全不变——这是手机上"看不到轮子转"的根因。
 *   端面 → 十字辐条轮毂贴图（宽亮辐条纯十字，转动时一眼可辨）
 *   侧面 → flatShading：12 边形棱面随转动受光变化
 * CylinderGeometry 分组 = [侧面, 端面A, 端面B]，传材质数组即可各用各的
 * （实例批随之变 2 次 draw call，总预算仍远低于旧版逐 Mesh 路径）。
 */
let _wheelMats = null;
function wheelMats() {
  if (_wheelMats) return _wheelMats;
  const side = new THREE.MeshStandardMaterial({
    color: 0x2e363d, roughness: 0.82, metalness: 0.3, flatShading: true,
  });
  let cap = side;
  if (typeof document !== 'undefined') {
    const S = 128;
    const cv = document.createElement('canvas');
    cv.width = S; cv.height = S;
    const c = cv.getContext('2d');
    const cc = S / 2;
    // 十字辐条轮毂：4 根宽亮辐条，90° 对称，转一眼就能读出
    // （比 6 颗螺栓的大辐条特征粗得多，远距离/小屏幕下依然可辨）。
    // r67c：辐条用圆头粗线直通轮辋环外缘（圆帽无直角，端头没进环里
    //       视觉上与环融为一体），去掉暗色描边（用户定稿）。
    c.fillStyle = '#14181d';
    c.fillRect(0, 0, S, S);
    // 轮辋环（亮）勾勒外缘
    c.beginPath();
    c.arc(cc, cc, S * 0.36, 0, Math.PI * 2);
    c.fillStyle = '#4d5863';
    c.fill();
    c.beginPath();
    c.arc(cc, cc, S * 0.33, 0, Math.PI * 2);
    c.fillStyle = '#20262d';
    c.fill();
    // 十字辐条：圆头粗线，端点半径 = 0.25 + 线宽一半(0.08) = 0.33，
    // 圆帽恰好收在轮辋环内径上——辐条不伸进环里（用户定稿）
    const spokeW = S * 0.16, spokeEnd = S * 0.25;
    c.strokeStyle = '#8a97a3';
    c.lineWidth = spokeW;
    c.lineCap = 'round';
    c.beginPath();
    c.moveTo(cc, cc - spokeEnd);
    c.lineTo(cc, cc + spokeEnd);
    c.moveTo(cc - spokeEnd, cc);
    c.lineTo(cc + spokeEnd, cc);
    c.stroke();
    c.lineCap = 'butt';
    const tex = new THREE.CanvasTexture(cv);
    tex.colorSpace = THREE.SRGBColorSpace;
    tex.anisotropy = 8;
    cap = new THREE.MeshStandardMaterial({ map: tex, roughness: 0.8, metalness: 0.32 });
  }
  _wheelMats = [side, cap, cap];   // 侧面 / 端面A / 端面B
  return _wheelMats;
}

/**
 * 敌人 / 旧路径履带的静态链节材质（模块级单例，全场合共享 → 合批不受影响）。
 * 与玩家 fancy 履带同一张链节图，但不滚：敌人履带滚动没法做——材质 offset 是
 * 全批次共享的，动一下所有敌人履带一起滚，趴着的车会像在爬。玩家车近距离
 * 才值得逐车动画，敌人隔着雾看不真切，静态链节已经足够立体。
 * Node 测试环境（无 document）回退纯色。
 */
let _trackMat = null;
function trackMat() {
  if (_trackMat) return _trackMat;
  const tex = trackTexture();
  if (tex) {
    const t = tex.clone();
    t.needsUpdate = true;
    t.repeat.set(3, 1);                      // 与玩家 fancy 侧带同密度（12 节/全长）
    _trackMat = new THREE.MeshStandardMaterial({ map: t, roughness: 0.92, metalness: 0.22 });
  } else {
    _trackMat = mat(0x232a31, { roughness: 0.92, metalness: 0.22 });
  }
  return _trackMat;
}

/**
 * r74：合批敌人/队友的「会滚」履带材质。与 trackMat 同一张链节图，
 * 但通过 onBeforeCompile 往顶点着色器注入逐实例相位：
 *   vMapUv.x += aTrackU（InstancedBufferAttribute，TankBatch 每帧按车写入）
 * 这与 fancy 路径的 tex.offset.x = φ 完全等效（mapTransform 之后加 φ
 * ⇔ offset.x = φ），却不需要每车一份材质 —— 合批不被破坏，
 * 趴着不动的车相位不变，不会像共享 offset 那样全场假滚。
 * customProgramCacheKey 固定，避免 onBeforeCompile 造成的 program 缓存分裂。
 */
let _trackScrollMat = null;
function trackScrollMat() {
  if (_trackScrollMat) return _trackScrollMat;
  const base = trackMat();
  _trackScrollMat = base.clone();
  _trackScrollMat.map = base.map;            // 共享同一张贴图（谁都不改 offset）
  _trackScrollMat.userData.trackScroll = true;
  _trackScrollMat.onBeforeCompile = (shader) => {
    shader.vertexShader = 'attribute float aTrackU;\n' + shader.vertexShader.replace(
      '#include <uv_vertex>',
      '#include <uv_vertex>\n#ifdef USE_MAP\n\tvMapUv.x += aTrackU;\n#endif'
    );
  };
  _trackScrollMat.customProgramCacheKey = () => 'track-scroll-r74';
  return _trackScrollMat;
}

// ======================================================================
// 行走机构：履带 + 负重轮（负重轮参与滚动动画）
//
// r49 曾把 16 个负重轮全删（768 个三角面，占玩家车一半以上），r50 又加回来：
// 删掉之后履带是一整块深色长方体，侧影读起来像"雪橇"，在游戏里比省下来的
// 那几个三角面显眼得多。轮子只有玩家高模有（hi），敌人低模仍然不建，
// 所以大量敌人时的开销不变。
// ======================================================================
// r72/r73：履带端墙 —— 占满履带宽度的整面（正面=完整履带端面，对应真实
// 坦克绕诱导轮的弧面；侧面=0.12 薄边收在圈两端，不破坏轮子开口）。
// 四面（左右履带 × 前后端）合并成一块 geo() 缓存几何：合批系统按
// (geometry,material) uuid 分批，每车一块新几何 = 每车一个批次 = draw call 爆炸。
function trackWallsGeo(s, yTop, yBot) {
  const pH = yTop - yBot + 0.05;               // 上下各搭进条带 0.025，藏在条带后面
  return geo(`tbwall:${s.tw}:${pH}:${s.tl}`, () => mergeParts(
    [-1, 1].flatMap((sd) => [1, -1].map((e) => ({
      g: BOX(s.tw, pH, 0.12),
      x: sd * s.tx, y: (yTop + yBot) * 0.5, z: e * (s.tl * 0.5 - 0.06),
    })))
  ));
}

function addRunningGear(group, s, mats, hi, wheels) {
  // r71 环绕式轮廓（对照 3dtank 实拍截图）：侧视是上条 + 前后端墙 + 下条
  // 围出一圈，负重轮嵌在圈里「压在履带上」，而不是一整块实心侧板
  // （轮子要么被挡死、要么凸出板外 0.087）。上/下条占满履带宽 ——
  // 40° 主视角看到的滚动带面积不变，轮廓外缘(1.35)/顶(0.73)/底(0.07)
  // 与旧实心盒完全一致。
  // r73 起低模合批敌人/队友也用同一套轮廓 + 轮子（mats.wheel 单色，
  // 十字辐条只存在于玩家 fancy 路径）：
  //   - r74 起低模履带也滚动：条带用 trackScrollMat（逐实例相位注入），
  //     合批不被破坏，每车滚各自的里程；端墙仍静态 trackMat。
  //   - 轮子不转 —— 单色轮毂转起来没有可见特征，不值得为它逐帧改矩阵。
  //   - 每车实例数 2 → 21（上/下条 2×2 + 端墙 1 + 负重轮 12 + 诱导轮 4），
  //     draw call 不变（仍按材质各 1 批）。
  const runH = 0.09;
  const yTop = s.wr * 2 + 0.12 + runH * 0.5;   // 上条底 = 轮顶(0.64)：轮压上条
  const yBot = 0.115;                          // 下条顶 0.16，轮底 0.12 压入 0.04
  add(group, trackWallsGeo(s, yTop, yBot), trackMat(), 0, 0, 0, 0, 0, 0, true);
  // 条带材质：低模（合批）用滚动版，legacy 高模非 fancy 档保持静态
  // （普通 Mesh 上跑实例属性路径没必要，也有渲染歧义）；左右条带
  // 镜像几何与 fancy 路径同款（左盒 nx 面镜像 u，保证左外侧面同向滚）。
  const stripMat = hi ? trackMat() : trackScrollMat();
  for (const sd of [-1, 1]) {
    add(group, trackGeo(s.tw, runH, s.tl, sd < 0), stripMat, sd * s.tx, yTop, 0, 0, 0, 0, true);
    add(group, trackGeo(s.tw, runH, s.tl, sd < 0), stripMat, sd * s.tx, yBot, 0, 0, 0, 0, true);
    const wx = sd * s.tx;                      // 轮子内收：外缘缩进履带外缘之内
    const wy = s.wr + 0.12;
    const z0 = -s.tl * 0.5 + 0.44;
    const z1 = s.tl * 0.5 - 0.44;
    for (let i = 0; i < s.n; i++) {
      const zz = s.n === 1 ? 0 : z0 + ((z1 - z0) * i) / (s.n - 1);
      wheels.push(add(group, CYLX(s.wr, s.wr, s.tw * 0.42, 12), mats.wheel, wx, wy, zz));
    }
    // 前后诱导轮（直径更大）
    wheels.push(add(group, CYLX(s.wr * 1.22, s.wr * 1.22, s.tw * 0.42, 12), mats.wheel, wx, wy, z1 + 0.06));
    wheels.push(add(group, CYLX(s.wr * 1.22, s.wr * 1.22, s.tw * 0.42, 12), mats.wheel, wx, wy, z0 - 0.06));
  }
}

// ======================================================================
// 车体：均衡型 —— 标准主战坦克（侧裙 + 尾部格栅）
// fancy=true 走示范路径（贴图 + 合并 + UV 履带），false 走 r63 原样。
// ======================================================================
function buildBalanced(group, s, mats, hi, fancy) {
  const wheels = [];
  let tracks = null;
  let wheelBatch = null;

  if (fancy) {
    const texL = trackTexture();
    const texR = texL.clone();
    texR.needsUpdate = true;
    const ribs = 3;                                  // 贴图 3 次 × 每张 4 节 = 12 节/全长
    // r70：原 ribs=12 → 48 节/3.45m = 每节 7cm ≈ 屏幕 5px，滚动等于噪声，
    // 这才是"履带看不出在动"的主因（不只是速度）。12 节/全长 → 每节 0.29m
    // ≈ 屏幕 20px，链节形状和位移都读得出来。
    const perMeter = ribs / s.tl;                    // 每米滚过的链节数
    texL.repeat.set(ribs, 1);
    texR.repeat.set(ribs, 1);
    // r71 环绕式轮廓：上/下条共用同一张滚动贴图（offset 一次更新、两条同滚；
    // 底面 ny 的 u 朝 +Z，同一 offset 下与顶面反向 —— 与真实履带
    // 「上条前卷、下条后拖」一致）；前后端板静态近似弧段。
    const runH = 0.09;
    const yTop = s.wr * 2 + 0.12 + runH * 0.5;
    const yBot = 0.115;
    for (const sd of [-1, 1]) {
      const t = sd < 0 ? texL : texR;                // 左盒 nx 面已在 trackGeo 镜像，两面同向滚
      const m = new THREE.MeshStandardMaterial({ map: t, roughness: 0.92, metalness: 0.22 });
      add(group, trackGeo(s.tw, runH, s.tl, sd < 0), m, sd * s.tx, yTop, 0, 0, 0, 0, true);
      add(group, trackGeo(s.tw, runH, s.tl, sd < 0), m, sd * s.tx, yBot, 0, 0, 0, 0, true);
    }
    // r72 端墙（四面合一缓存几何，r73 起与合批敌人共用）
    add(group, trackWallsGeo(s, yTop, yBot), trackMat(), 0, 0, 0, 0, 0, 0, true);
    tracks = { L: texL, R: texR, perMeter };

    // ---- 负重轮：单批 InstancedMesh（20 个轮子 1 次 draw call），按里程转 ----
    // 之前焊成整体省 draw call，代价是轮子不动；改成实例化后轮转 + 履带滚一起到位，
    // 帧成本：每帧 20 次矩阵写入 + 1 次提交（对照焊死 = 1 次提交但不转，逐 Mesh = 18 次）。
    const wx = s.tx;                               // r71 轮子内收：外缘(1.18)缩进履带外缘(1.35)内
    const wy = s.wr + 0.12;
    const z0 = -s.tl * 0.5 + 0.44;
    const z1 = s.tl * 0.5 - 0.44;
    const specs = [];
    for (const sd of [-1, 1]) {
      const x = sd * wx;
      for (let i = 0; i < s.n; i++) {
        specs.push({ x, y: wy, z: z0 + ((z1 - z0) * i) / (s.n - 1), r: s.wr });
      }
      specs.push({ x, y: wy, z: z1 + 0.06, r: s.wr * 1.22 });   // 前诱导轮
      specs.push({ x, y: wy, z: z0 - 0.06, r: s.wr * 1.22 });   // 后诱导轮
    }
    const wheelMesh = new THREE.InstancedMesh(
      CYLX(s.wr, s.wr, s.tw * 0.42, 12), wheelMats(), specs.length
    );
    wheelMesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    group.add(wheelMesh);
    // 摆位首帧就写好（车不动时轮子也在正确的位置上）
    const dummy = new THREE.Object3D();
    for (let i = 0; i < specs.length; i++) {
      const sp = specs[i];
      dummy.position.set(sp.x, sp.y, sp.z);
      dummy.scale.setScalar(sp.r / s.wr);              // 诱导轮大 22%，用缩放表达
      dummy.rotation.set(0, 0, 0);
      dummy.updateMatrix();
      wheelMesh.setMatrixAt(i, dummy.matrix);
    }
    wheelMesh.instanceMatrix.needsUpdate = true;
    wheelBatch = { mesh: wheelMesh, specs, baseR: s.wr };
  } else {
    addRunningGear(group, s, mats, hi, wheels);
    // r74：非 fancy 档的履带相位照常推进 —— 合批车由 TankBatch 把相位
    // 写进实例属性（滚动），legacy 静态车推了也没人读（无害）。
    // perMeter 与 fancy 相同密度：贴图 repeat 3 × 每张 4 节 = 12 节/全长。
    tracks = { perMeter: 3 / s.tl, batch: true };
  }

  // r50：斜首上装甲整块删除（原因见下面旧路径的注释）。
  if (fancy) {
    // 车体：装甲板贴图（焊缝/铆钉/泥污/车号），几何还是一只干净的方箱
    const hullTex = plateTexture(mats.body.color.getHex(), { number: '07' });
    const hullMat = hullTex
      ? new THREE.MeshStandardMaterial({ map: hullTex, roughness: 0.78, metalness: 0.18 })
      : mats.body;
    add(group, BOX(s.hw, s.hh, s.hl), hullMat, 0, s.hy, 0, 0, 0, 0, true);
    // 侧裙（accent 两块 → 合并 1 次）
    const skirts = [];
    for (const sd of [-1, 1]) {
      skirts.push({ g: BOX(0.06, 0.4, s.hl * 0.86), x: sd * (s.hw * 0.5 + 0.22), y: 0.72, z: 0 });
    }
    add(group, mergeParts(skirts), mats.accent, 0, 0, 0, 0, 0, 0, true);
    // 尾部格栅 + 肋条（dark 底板 + metal 肋条 → 各 1 次）
    add(group, BOX(s.hw - 0.3, 0.06, 0.5), mats.dark, 0, s.hy + s.hh * 0.5 + 0.02, -s.hl * 0.34);
    const slats = [];
    for (let i = -1; i <= 1; i++) {
      slats.push({ g: BOX(s.hw - 0.36, 0.04, 0.05), x: 0, y: s.hy + s.hh * 0.5 + 0.06, z: -s.hl * 0.34 + i * 0.14 });
    }
    add(group, mergeParts(slats), mats.metal, 0, 0, 0);
    // 首下挡泥板（metal，与肋条材质相同但位置语义不同，保持独立便于日后单独动）
    add(group, BOX(s.hw + 0.06, 0.14, 0.46), mats.metal, 0, s.hy - 0.18, s.hl * 0.5 - 0.12);
  } else {
    add(group, BOX(s.hw, s.hh, s.hl), mats.body, 0, s.hy, 0, 0, 0, 0, true);
    // 首下挡泥板
    add(group, BOX(s.hw + 0.06, 0.14, 0.46), mats.metal, 0, s.hy - 0.18, s.hl * 0.5 - 0.12);
    // 侧裙
    if (hi) {
      for (const sd of [-1, 1]) {
        add(group, BOX(0.06, 0.4, s.hl * 0.86), mats.accent, sd * (s.hw * 0.5 + 0.22), 0.72, 0);
      }
    }
    // 尾部发动机格栅
    add(group, BOX(s.hw - 0.3, 0.06, 0.5), mats.dark, 0, s.hy + s.hh * 0.5 + 0.02, -s.hl * 0.34);
    if (hi) {
      for (let i = -1; i <= 1; i++) {
        add(group, BOX(s.hw - 0.36, 0.04, 0.05), mats.metal, 0, s.hy + s.hh * 0.5 + 0.06, -s.hl * 0.34 + i * 0.14);
      }
    }
  }

  // ---- 炮塔：八角铸造塔 ----
  const turret = new THREE.Group();
  turret.position.y = s.hy + s.hh * 0.5 + 0.3;
  group.add(turret);

  // 炮塔基座：fancy 时贴风化板贴图（不带车号），表面立刻有"旧"的感觉
  let turretMat = mats.body;
  if (fancy) {
    const tTex = plateTexture(mats.body.color.getHex(), { plate: 'turret' });
    turretMat = tTex
      ? new THREE.MeshStandardMaterial({ map: tTex, roughness: 0.78, metalness: 0.18 })
      : mats.body;
  }
  add(turret, CYLY(0.62, 0.86, 0.62, 8, Math.PI / 8), turretMat, 0, 0.06, 0, 0, 0, 0, true);
  add(turret, CYLY(0.58, 0.64, 0.12, 8, Math.PI / 8), mats.accent, 0, 0.42, 0);
  // 炮盾：覆盖炮塔正面的装甲板（r50 按需求加回）。
  // r53：材质从 dark 改成 accent，与炮塔顶盖同色——需求要的就是"和顶盖一样的一块"。
  // 尺寸 0.56×0.44×0.16：后表面对齐八边形前沿（约 0.62），正面到 0.78，
  // 只比塔面高出一层薄板厚度，斜上方视角不会露出悬空的楔形。
  // ⚠ 别和"三角形"混了：玩家说的那个三角是斜首上装甲（r50 已整块删除），
  //   不是这里。当初就是照着"改成色块"把炮盾改了一遍，改错了对象。
  add(turret, BOX(0.56, 0.44, 0.16), mats.accent, 0, 0.08, 0.70, 0, 0, 0, true);
  // 车长塔。舱盖不在这里建——它现在同时承担"阵营识别灯"，
  // 由构造函数用 skin.lamp 的发光材质补上（见 Tank 构造函数里的 idLamp 块）。
  // 烟幕弹发射器（r53 删除）：炮塔右后侧那 3 根后倾小管，侧视才看得见，
  // 又和炮管、抽气装置挤在同一片区域，远看只是几道杂线。
  add(turret, CYLY(0.29, 0.33, 0.2, 10), mats.accent, -0.3, 0.5, -0.16);

  // ---- 主炮：一根等径细圆柱 + 中段抽气装置 ----
  // r49 去掉了炮口制退器（方盒子接圆柱，两种造型语言）；r50 去掉锥度：
  // 原来是根部 0.13 / 炮口 0.16（CYLZ 的第一个半径落在 +Z 的炮口端），
  // 远看炮口显胖。现在前后统一 0.115，比原来的平均值还细。
  // 抽气装置保留（需求明确要它），但跟着炮管一起收细：0.185 → 0.14，
  // 相对炮管只有 1.22 倍，读作"炮管中段的加厚环"，而不是套了个粗筒。
  const BARREL_LEN = 2.25;
  add(turret, CYLZ(0.115, 0.115, BARREL_LEN, 12), mats.metal, 0, 0.08, 0.6, 0, 0, 0, true);
  add(turret, CYLZ(0.14, 0.14, 0.36, 10), mats.dark, 0, 0.08, 1.15);

  const muzzle = new THREE.Object3D();
  muzzle.position.set(0, 0.08, 0.6 + BARREL_LEN);
  turret.add(muzzle);

  // 识别舱盖的挂点：车长塔顶面。由 builder 交出去，而不是让构造函数猜——
  // 猜错一次的实际后果：按 detail 判断，队友（豹式车体 + low 细节）的舱盖
  // 被放到 0.52，而它的塔顶在 0.6，整块埋进塔体里，灯直接消失。
  // 塔中心 (-0.3, 0.5, -0.16)、高 0.2 → 顶面 0.6；舱盖中心 0.63、厚 0.07，
  // 底面 0.595 与顶面重叠 0.005，任何角度都没缝。
  return { turret, muzzle, wheels, wheelRadius: s.wr, lampSeat: { x: -0.3, y: 0.63, z: -0.16 }, tracks, wheelBatch };
}

// ======================================================================
// 通用（敌方）车体：介于均衡型与简化之间，保证多敌人时开销可控
// ======================================================================
function buildStandard(group, s, mats, hi, fancy, type) {
  const wheels = [];
  addRunningGear(group, s, mats, hi, wheels);

  add(group, BOX(s.hw, s.hh, s.hl), mats.body, 0, s.hy, 0, 0, 0, 0, true);
  // r54：斜首上装甲整块删除，与玩家车（r50）统一。
  // 原来是 4.15×0.44×0.95 的板子绕 X 转 0.5 rad 盖在车头顶上：侧看是一道斜面，
  // 正前方看就是车头正中一块凸起的斜块。玩家车早就没它了，敌人却还有，
  // 同一场里"我的车是方箱、对面的车头顶多一截"——造型语言不统一。
  // 敌人是合批的：这块还是个独立的 PartBatch（每种配色各一次 draw call），
  // 一并少掉一批 12 三角面的实例。

  const turret = new THREE.Group();
  turret.position.y = s.hy + s.hh * 0.5 + 0.28;
  group.add(turret);

  add(turret, CYLY(0.58, 0.8, 0.58, 8, Math.PI / 8), mats.body, 0, 0.05, 0, 0, 0, 0, true);
  add(turret, BOX(0.5, 0.4, 0.3), mats.accent, 0, 0.06, 0.66, 0, 0, 0, true);
  add(turret, CYLY(0.24, 0.27, 0.18, 10), mats.accent, -0.28, 0.4, -0.16);

  const BARREL_LEN = 2.1;
  add(turret, CYLZ(0.12, 0.15, BARREL_LEN, 10), mats.metal, 0, 0.06, 0.55, 0, 0, 0, true);
  add(turret, BOX(0.3, 0.26, 0.26), mats.dark, 0, 0.06, 0.55 + BARREL_LEN - 0.14, 0, 0, 0, true);

  // ------------------------------------------------------------------
  // r76：新 boss 专属特征件（自由发挥已授权）。
  // 原则：件数克制（每个 boss ≤8 件），全部挂 group / turret 直接子级
  // → 自动进 TankBatch 合批；造型直接服务技能可读性——玩家看外形就该
  // 猜到它会干什么。
  // ------------------------------------------------------------------
  if (type === 'boss_railgun') {
    // 磁暴：肩部双立式线圈 + 电芯。蓄能时 Enemy 侧的 cast 光效接在
    // 炮塔上，线圈就是"能量从哪来"的可视答案。
    const COIL = geo('torus:0.32:0.05', () => {
      const g = new THREE.TorusGeometry(0.32, 0.05, 6, 14);
      g.rotateX(Math.PI / 2);      // 环面朝上，立式叠层
      return g;
    });
    for (const sx of [0.62, -0.62]) {
      for (let k = 0; k < 3; k++) {
        add(turret, COIL, mats.accent, sx, 0.16 + k * 0.17, -0.22);
      }
      add(turret, CYLY(0.1, 0.12, 0.14, 6), basicMat(0x9b7bff), sx, 0.68, -0.22);
    }
  } else if (type === 'boss_flamer') {
    // 炙焰：背部双燃料罐（横置圆柱 + 端盖）+ 炮口宽喷嘴。
    // 火焰锥从这根喇叭口里出来，fuel 罐被击中不掉血但告诉玩家"怕火"。
    const TANK = geo('cx:0.2:0.2:1.1:8', () => new THREE.CylinderGeometry(0.2, 0.2, 1.1, 8).rotateZ(Math.PI / 2));
    for (const sx of [0.34, -0.34]) {
      add(turret, TANK, mats.accent, sx, 0.42, -0.5);
      add(turret, CYLX(0.12, 0.12, 0.1, 8), mats.metal, sx, 0.42, -1.08);
    }
    add(turret, CYLZ(0.26, 0.16, 0.55, 8), mats.dark, 0, 0.06, 0.55 + BARREL_LEN + 0.1);
  } else if (type === 'boss_howell') {
    // 重锤：曲射榴弹炮——原管后接一段加长身管 + 大制退器，
    // 车体尾部两根驻锄（开炮时撑在地上，"这货打得很远"的共识符号）。
    add(turret, CYLZ(0.13, 0.16, 1.3, 10), mats.metal, 0, 0.06, 0.55 + BARREL_LEN, 0, 0, 0, true);
    add(turret, CYLZ(0.19, 0.19, 0.5, 8), mats.dark, 0, 0.06, 0.55 + BARREL_LEN + 1.3 + 0.2);
    const hoeZ = -s.hl * 0.5 - 0.3;
    for (const sx of [0.75, -0.75]) {
      add(group, BOX(0.14, 0.95, 0.14), mats.metal, sx, 0.32, hoeZ, 0.55, 0, 0, true);
    }
  } else if (type === 'boss_carrier') {
    // 巢母：一整块宽飞行甲板（与车体顶齐平、两侧外飘）+ 尾部两根上仰
    // 无人机发射轨（轨上三节导向垫，读得出"起飞跑道"）+ 甲板蜂巢起降口 2×3。
    // 以前两侧那两块"机库浮箱"读不出用途，全部换成甲板语言。
    const deckY = s.hy + s.hh * 0.5;                       // 甲板面 = 车体顶
    add(group, BOX(s.hw * 2 + 0.7, s.hh * 0.5, s.hl * 0.92), mats.accent,
      0, s.hy + s.hh * 0.25, 0, 0, 0, 0, true);
    // 发射轨：长轨条沿纵向，尾部上仰 24°，中部发射基座垫高让低头端
    // 不插进甲板，轨顶铺三节导向垫
    const RAIL = geo('box:0.18:0.08:1.5', () => new THREE.BoxGeometry(0.18, 0.08, 1.5));
    const PAD = geo('box:0.24:0.04:0.14', () => new THREE.BoxGeometry(0.24, 0.04, 0.14));
    const MOUNT = geo('box:0.22:0.34:0.44', () => new THREE.BoxGeometry(0.22, 0.34, 0.44));
    const tilt = 0.42, sinT = Math.sin(tilt), cosT = Math.cos(tilt);
    for (const sx of [s.hw * 0.45, -s.hw * 0.45]) {
      const y0 = deckY + 0.34, z0 = -s.hl * 0.12;
      add(group, RAIL, mats.body, sx, y0, z0, tilt, 0, 0, true);
      add(group, MOUNT, mats.body, sx, deckY + 0.17, z0, 0, 0, 0, true);
      for (const d of [-0.45, 0, 0.45]) {
        add(group, PAD, mats.dark, sx, y0 + 0.06 - d * sinT, z0 + d * cosT, tilt, 0, 0, true);
      }
    }
    // 蜂巢起降口：甲板尾段中列 2×3（在两根发射轨之间，与前甲板错开）
    const HATCH = geo('cy:0.1:0.1:0.12:6', () => new THREE.CylinderGeometry(0.1, 0.1, 0.12, 6));
    for (const hx of [-0.24, 0, 0.24]) {
      for (const hz of [-0.85, -0.45]) {
        add(group, HATCH, mats.dark, hx, deckY + 0.06, hz);
      }
    }
  }

  const muzzle = new THREE.Object3D();
  muzzle.position.set(0, 0.06, 0.55 + BARREL_LEN);
  turret.add(muzzle);

  // 低模的塔更矮：中心 (-0.28, 0.4, -0.16)、高 0.18 → 顶面 0.49，舱盖中心 0.52。
  // 敌人现在一律 idLamp: false（r39）；这个挂点留给"将来要给低模点灯"的场合，
  // 免得又按错高度埋进塔里。
  // r74：交回履带相位参数 —— 合批车每帧推进相位，TankBatch 写进实例属性，
  // 低模敌人的履带也滚各自的里程（与 fancy 的贴图 offset 同密度同限幅）。
  return { turret, muzzle, wheels, wheelRadius: s.wr, lampSeat: { x: -0.28, y: 0.52, z: -0.16 },
    tracks: { perMeter: 3 / s.tl, batch: true } };
}

// ======================================================================
// r76 敌军特种造型（低模合批路径，Mesh 全挂 group / turret 直接子级）
// ----------------------------------------------------------------------
// 炮台：以前是"一辆不能动的坦克"——车体、履带齐全，只是不走。
// 永固工事才是它该有的样子：八角混凝土底座 + 矮炮座 + 长身管。
// 没有履带没有车头，玩家一眼读懂"它追不了你，但它打得远"。
// 补给车：以前车顶还架着主炮，但它 damage=0 根本不开火——那根炮
// 纯属误导（玩家以为会被轰）。改成军用卡车：驾驶室 + 帆布货棚 +
// 车尾弹药箱，观察塔代替炮塔（turret/muzzle 挂点仍要给 Tank 用）。
// 两个 builder 的几何/材质都走模块级缓存 → 同类工事自动进同一个
// PartBatch，一整片炮台也就多两三个 draw call。
// ======================================================================
const CONCRETE = () => mat(0x9a948a, { roughness: 0.95, metalness: 0.02 });
const CONCRETE_DARK = () => mat(0x7d766c, { roughness: 0.95, metalness: 0.02 });

function buildBunker(group, s, mats, hi) {
  // 两层八角混凝土台：下层大而矮压得住场，上层收进给炮座让位
  add(group, CYLY(1.5, 1.7, 0.55, 8, Math.PI / 8), CONCRETE(), 0, 0.27, 0, 0, 0, 0, true);
  add(group, CYLY(1.1, 1.3, 0.5, 8, Math.PI / 8), CONCRETE_DARK(), 0, 0.8, 0, 0, 0, 0, true);
  // 底座四角的反坦克桩（工事的"身份标识"，斜口短桩）
  for (const [px, pz] of [[1.35, 1.35], [-1.35, 1.35], [1.35, -1.35], [-1.35, -1.35]]) {
    add(group, CYLY(0.05, 0.11, 0.5, 6), mats.metal, px, 0.55, pz, 0, 0, 0, true);
  }

  const turret = new THREE.Group();
  turret.position.y = 1.05;   // 上层台顶
  group.add(turret);

  // 矮炮塔：扁八棱柱 + 顶部舱盖
  add(turret, CYLY(0.8, 1.0, 0.6, 8, Math.PI / 8), mats.body, 0, 0.3, 0, 0, 0, 0, true);
  add(turret, CYLY(0.28, 0.32, 0.14, 8), mats.accent, -0.35, 0.66, -0.1);
  // 炮盾 + 长身管 + 炮口制退器（range 46 的存在感全靠这根管子）
  add(turret, CYLZ(0.42, 0.5, 0.35, 8), mats.accent, 0, 0.3, 0.75, 0, 0, 0, true);
  add(turret, CYLZ(0.12, 0.16, 2.8, 10), mats.metal, 0, 0.3, 0.9, 0, 0, 0, true);
  add(turret, CYLZ(0.16, 0.16, 0.45, 8), mats.dark, 0, 0.3, 3.25);

  const muzzle = new THREE.Object3D();
  muzzle.position.set(0, 0.3, 3.7);
  turret.add(muzzle);

  return { turret, muzzle, wheels: [], wheelRadius: 0,
    lampSeat: { x: -0.35, y: 0.75, z: -0.1 }, tracks: null };
}

function buildCargo(group, s, mats, hi) {
  // 底盘 + 车头驾驶室 + 挡风玻璃
  add(group, BOX(1.9, 0.45, 4.4), mats.metal, 0, 0.62, 0, 0, 0, 0, true);
  add(group, BOX(1.85, 0.9, 1.35), mats.body, 0, 1.3, 1.4, 0, 0, 0, true);
  add(group, BOX(1.6, 0.42, 0.06), mats.dark, 0, 1.45, 2.07);
  // 帆布货棚（accent 暖色，和战斗车辆拉开色差）+ 顶棚压条
  add(group, BOX(2.0, 1.4, 2.7), mats.accent, 0, 1.45, -0.6, 0, 0, 0, true);
  add(group, BOX(2.06, 0.08, 2.76), mats.dark, 0, 2.18, -0.6);
  // 车尾弹药箱：治疗车的"物资"外露一点，玩家一看就知道先打它会断奶
  add(group, BOX(0.55, 0.4, 0.42), mats.dark, -0.5, 1.0, 0.85, 0, 0.12, 0, true);
  add(group, BOX(0.55, 0.4, 0.42), mats.metal, 0.5, 1.0, 0.8, 0, -0.08, 0, true);
  add(group, BOX(0.5, 0.36, 0.4), mats.dark, 0, 1.02, 1.15, 0, 0.3, 0, true);
  // 六轮：前桥一只方向轮位 + 后双桥
  const wheels = [];
  for (const [wx, wz] of [[0.98, 1.5], [-0.98, 1.5], [0.98, -0.3], [-0.98, -0.3], [0.98, -1.4], [-0.98, -1.4]]) {
    wheels.push(add(group, CYLX(0.42, 0.42, 0.32, 10), mats.dark, wx, 0.42, wz, 0, 0, 0, true));
  }

  // 观察塔代替炮塔：Tank 类要求 turret/muzzle 挂点存在（后座/瞄准都写它们），
  // 补给车 damage=0 永不开火，这两个挂点只是占位。
  const turret = new THREE.Group();
  turret.position.y = 1.78;
  group.add(turret);
  add(turret, CYLY(0.18, 0.22, 0.45, 6), mats.metal, 0, 0.22, 0);
  const muzzle = new THREE.Object3D();
  muzzle.position.set(0, 0.45, 0.1);
  turret.add(muzzle);

  return { turret, muzzle, wheels, wheelRadius: 0.42,
    lampSeat: { x: -0.3, y: 0.5, z: 0 }, tracks: null };
}

// 只有一款车：豹式。
//
// ⚠ 这里踩过一个很贵的坑：BUILDERS 原来只有 balanced/light/heavy/hunter 四个键，
//   而合并车体后客户端传的是 'panther'，查不到就落到 buildStandard（敌人用的极简模型）。
//   结果"合并成豹式"在数据层是对的，玩家看到的却是一辆没有侧裙、没有炮盾、
//   没有车长塔的简模——看起来就像"根本没人处理这件事"。
//   现在键就是 'panther'，并且缺失时**必须报错式回退到豹式**，别再静默降级。
const BUILDERS = {
  panther: buildBalanced,
};

// ======================================================================
// 射界扇面：无炮塔车在地上画出"炮口能扫到的那 30°"
//
// 为什么值得单独画：轻装/猎手是四台车里玩法差异最大的两台，但限制本身
// 看不见——玩家只会觉得"准星对着人却不掉血"。把扇面铺在地上，
// 一眼就能读懂"炮口只能在这个锥形里，要打车就得转车身"。
// 全向炮塔不画（没有边界可画）。
// ======================================================================
const FAN_RADIUS = 6;

function makeTraverseFan(limit) {
  const g = new THREE.Group();

  // CircleGeometry 在 XY 平面、theta 从 +X 起算；绕 X 转 -90° 后 +Y 落到 -Z。
  // 想让扇面中心指向局部 +Z（车头），theta 基准要放在 -PI/2。
  const fill = new THREE.Mesh(
    new THREE.CircleGeometry(FAN_RADIUS, 26, -Math.PI / 2 - limit, limit * 2),
    new THREE.MeshBasicMaterial({
      color: 0xffc266, transparent: true, opacity: 0.07,
      depthWrite: false, side: THREE.DoubleSide,
    })
  );
  fill.rotation.x = -Math.PI / 2;
  fill.position.y = 0.05;
  g.add(fill);

  const pts = [];
  for (const a of [-limit, limit]) {
    const th = -Math.PI / 2 + a;
    pts.push(0, 0, 0, Math.cos(th) * FAN_RADIUS, 0, -Math.sin(th) * FAN_RADIUS);
  }
  const eg = new THREE.BufferGeometry();
  eg.setAttribute('position', new THREE.Float32BufferAttribute(pts, 3));
  const lines = new THREE.LineSegments(eg, new THREE.LineBasicMaterial({
    color: 0xffc266, transparent: true, opacity: 0.24, depthWrite: false,
  }));
  lines.position.y = 0.06;
  g.add(lines);

  return g;
}

// ======================================================================
export class Tank {
  constructor(scene, opts = {}) {
    this.team = opts.team || 'enemy';
    this.maxHp = opts.hp ?? 100;
    this.hp = this.maxHp;
    this.speed = opts.speed ?? 11;
    this.alive = true;
    this.recoilT = 0;
    this.turretYaw = 0;
    this.wheelSpin = 0;
    this.odometer = 0;
    this._lastOdo = 0;

    // 炮塔参数：与联机端 core/motion.js 的 aimTurret 共用一套语义
    //   rate  —— 角速度上限（rad/s），TURRET_SNAP_RATE 等于"瞬间对准"
    //   limit —— 相对车头的射界半角（rad），π 为全向
    // 默认值保持旧行为（全向瞬间），不传的车（敌人、队友）不受影响。
    this.turretRate = opts.turretRate ?? TURRET_SNAP_RATE;
    this.turretLimit = opts.turretLimit ?? Math.PI;
    // 传了 chassis = 玩家车（含老客户端发来的 balanced/light/heavy/hunter），
    // 一律归一化成豹式；没传 = 敌人，用它们自己的低模。
    const chassisId = opts.chassis ? normalizeChassisId(opts.chassis) : 'standard';
    this.chassisId = chassisId;
    const s = SIZE[chassisId] || SIZE.panther || SIZE.balanced || Object.values(SIZE)[0];
    this.radius = opts.radius ?? s.radius;

    // 阵营配色统一从 teams.js 取：显式传的优先，没传按 team 落到阵营色。
    // 这里以前是 body ?? 0x5f7a3c —— "缺省绿"让组队模式的玩家和敌人同色。
    const skin = tankSkin({
      team: this.team,
      type: opts.type,
      body: opts.body,
      accent: opts.accent,
      metal: opts.metal,
      lamp: opts.lamp,
    });
    this.skin = skin;
    // r75：非 fancy 档（敌人/队友/显式 fancy:false 的 legacy）挂灰度风化
    // 贴图 —— 全场共 1 张 256² 灰度图按色染色，下载 +0 / draw call +0 /
    // 显存 +0.33MB。fancy 判定与下方保持同一套规则。
    const weathered = opts.detail === 'low' || opts.fancy === false;
    const mats = makeMats({ body: skin.body, accent: skin.accent, metal: skin.metal }, weathered);

    this.group = new THREE.Group();
    this.group.position.set(opts.x ?? 0, 0, opts.z ?? 0);
    this.group.rotation.y = opts.rotY ?? 0;
    scene.add(this.group);

    // 细节档位：玩家 high（负重轮、机枪、天线、烟幕弹等），敌人 low
    const hi = opts.detail !== 'low';
    // 示范改造（装甲贴图/部件合并/UV 履带/实例化轮转）：r64 起对高细节车默认开
    // （玩家车与战役虎式都是 detail:'high'，自动获得）；opts.fancy:false 可显式关。
    // 敌人与组队队友是 low 细节，不进 fancy，维持合批低成本。
    // Node 侧（无 document，贴图造不出来）自动回退旧路径。
    const fancy = hi && opts.fancy !== false && typeof document !== 'undefined';
    // 敌人（chassisId === 'standard'）走低模；其余一律豹式。
    // 注意兜底是 buildBalanced 而不是 buildStandard：宁可多画几个零件，
    // 也不能让玩家的车悄悄变成一个"不是设计稿里那辆"的简模。
    // r76：炮台/补给车有专属低模（永固工事 / 军用卡车），按敌人 type 分派。
    const builder = chassisId === 'standard'
      ? (opts.type === 'turret' ? buildBunker : opts.type === 'support' ? buildCargo : buildStandard)
      : (BUILDERS[chassisId] || BUILDERS.panther);
    const parts = builder(this.group, s, mats, hi, fancy, opts.type);

    this.turret = parts.turret;
    this.muzzle = parts.muzzle;
    this.wheels = parts.wheels;
    this.wheelRadius = parts.wheelRadius || 0.26;
    this._tracks = parts.tracks || null;
    this._wheelBatch = parts.wheelBatch || null;
    // 炮塔静止位置（后座动画以此为基准；猎手型战斗室本身有 z 偏移）
    this.turretBaseZ = this.turret.position.z;

    // ---- 阵营识别灯：就长在车长塔的舱盖上 ----
    // 车体色负责"大色块敌我"，但草绿地形 + 黄昏侧光下，敌军铁锈红有时会
    // 读成"深绿"。舱盖是自发光的（basicMat，不吃光照），远距离就是一个色点：
    // 青绿=自己、青蓝=队友、血红=敌人。
    //
    // r53 之前这里是一根 0.46 高的杆 + 一块 0.38 直径的圆盘，单独立在炮塔顶上。
    // 玩家要的"识别色点"并不需要一根杆——舱盖本身就是炮塔顶上最好认的一小块平面，
    // 换成发光材质即可，删掉杆和盘省下 2 个网格 / 56 个三角面（全车共 35 个网格）。
    //
    // 位置用 builder 交回来的 lampSeat（各自车长塔的塔顶），不按细节档位猜：
    // 队友是"豹式车体 + low 细节"，塔顶在 0.6 而不是低模的 0.49，
    // 按 detail 猜会把舱盖整个埋进塔体里，灯直接消失。
    this.lampColor = skin.lamp;
    this.lamp = null;
    if (opts.idLamp !== false) {
      const seat = parts.lampSeat || { x: -0.3, y: 0.63, z: -0.16 };
      this.lamp = add(this.turret, CYLY(0.21, 0.23, 0.07, 10), basicMat(skin.lamp), seat.x, seat.y, seat.z);
    }

    // 有射界的车（轻装 / 猎手）在地上铺一层扇面，让"炮口只能扫这么宽"看得见
    this.traverseFan = null;
    if (this.turretLimit < Math.PI - 1e-3) {
      this.traverseFan = makeTraverseFan(this.turretLimit);
      this.group.add(this.traverseFan);
    }

    // ---- 合批：低模（敌人、队友）交给 InstancedMesh ----
    // 高细节车（玩家自己）有负重轮滚动、履带 UV 滚动，只有 1 辆，留在原路上。
    // r73 起低模也有轮子和环绕履带，但都是静态的（轮子矩阵由批次接管、
    // 共享材质无法逐实例偏移 UV），整车的可见状态 = 车体矩阵 × 炮塔矩阵，
    // 依旧能压进实例矩阵里。注册后这些 Mesh 会从场景图里摘掉，只留变换节点。
    this._parts = null;
    this._batch = null;
    if (!hi && opts.batch !== false) {
      batchFor(scene).register(this);
    }

    this.tmpV = new THREE.Vector3();
  }

  /** 车头朝向（弧度，局部 +Z 为前） */
  get yaw() { return this.group.rotation.y; }

  /** 世界坐标（模拟层 aimTurret 要读 body.x / body.z） */
  get x() { return this.group.position.x; }
  get z() { return this.group.position.z; }

  /** 直接指定炮塔世界朝向（快照/服务端权威值，不做平滑也不夹射界） */
  setAim(yaw) {
    this.turretYaw = yaw;
    // 同步基准车头角：aimTurret 靠这个差值算"车体带炮塔转了多少"。
    // 不同步的话，下一帧会把"服务端给的角度 - 旧车头"当成一次车体转向，
    // 炮口会凭空多转一段，射击方向就飘了。
    this._aimYaw = this.group.rotation.y;
    this._syncTurret();
  }

  /**
   * 朝世界坐标瞄准，走 core/motion.js 的 aimTurret —— 与联机端**同一份实现**。
   *
   * 两端各写一套炮塔逻辑的后果和运动学一样：单机瞬狙、联机 10 rad/s，
   * 同一个玩家换个模式就得重新练一遍手感；加了射界之后还会出现
   * "单机能打到、联机打不到"这种更难查的不一致。
   */
  aimAt(aimX, aimZ, dt) {
    aimTurret(this, aimX, aimZ, dt, this.turretRate, this.turretLimit);
    this.turret.rotation.y = angleDiff(this.turretYaw, this.group.rotation.y);
  }

  /** 把炮塔相对车头的角度收进射界，并刷到可视对象上 */
  _syncTurret() {
    // 直接借 core 的实现做"车体带动 + 射界夹紧"，不在这里再写一遍：
    // 两份夹紧逻辑一旦有一行不同，单机炮口和联机炮口就会对不上。
    aimTurret(this, undefined, undefined, 0, this.turretRate, this.turretLimit);
    this.turret.rotation.y = angleDiff(this.turretYaw, this.group.rotation.y);
  }

  /** 炮塔平滑转向目标（用于 AI） */
  aimTowards(yaw, dt, rate = 5.5) {
    let diff = yaw - this.turretYaw;
    diff = Math.atan2(Math.sin(diff), Math.cos(diff));
    const step = Math.sign(diff) * Math.min(Math.abs(diff), rate * dt);
    this.setAim(this.turretYaw + step);
    return Math.abs(diff);
  }

  muzzleWorld(out = this.tmpV) {
    return this.muzzle.getWorldPosition(out);
  }

  recoil() { this.recoilT = 0.12; }

  /**
   * 沿方向移动，带轴向分离的碰撞处理
   * @returns {boolean} 是否实际移动
   */
  move(dx, dz, dt, world) {
    if (!this.alive) return false;
    const len = Math.hypot(dx, dz);
    if (len < 0.001) return false;
    dx /= len; dz /= len;

    // 模拟量：向量长度当油门（0~1）。键盘分量是 ±1、斜推 len=1.41，
    // 钳到 1 后与旧行为完全一致；触屏摇杆轻推就是慢走。
    const step = this.speed * dt * Math.min(1, len);
    const p = this.group.position;
    const ox = p.x, oz = p.z;
    let moved = false;

    const nx = p.x + dx * step;
    if (!world.blocked(nx, p.z, this.radius)) { p.x = nx; moved = true; }

    const nz = p.z + dz * step;
    if (!world.blocked(p.x, nz, this.radius)) { p.z = nz; moved = true; }

    if (moved) this.odometer += Math.hypot(p.x - ox, p.z - oz);
    this.turnTo(Math.atan2(dx, dz), dt * 8);
    return moved;
  }

  turnTo(yaw, rate) {
    let diff = yaw - this.group.rotation.y;
    diff = Math.atan2(Math.sin(diff), Math.cos(diff));
    this.group.rotation.y += Math.sign(diff) * Math.min(Math.abs(diff), rate);
    // 炮塔是世界空间朝向，车体转动后要跟着补偿，并夹回射界
    this._syncTurret();
  }

  update(dt) {
    if (this.recoilT > 0) {
      this.recoilT = Math.max(0, this.recoilT - dt);
    }
    this.turret.position.z = this.turretBaseZ - (this.recoilT / 0.12) * 0.32;

    // 行走机构动画：轮转 + 履带滚。
    //   方向 —— 车头朝 +Z，滚动接触约束（触地点速度为零）严格推导：
    //           v触点 = v·ẑ + (ωx·x̂) × (−r·ŷ) = (v − r·ωx)·ẑ = 0 → ωx = +v/r，
    //           前进时 rotation.x 必须增大（+=）。r66 曾误推成 −v/r 把符号
    //           改反——r65 时代用户看到的"方向反"其实是 58 rad/s 未限幅时
    //           车轮效应频闪造成的错觉，原始 += 一直是对的，r67d 起改回。
    //   限幅 —— 物理转速在极速下 ≈58 rad/s（9 圈/秒），60fps 每帧 55°，正好
    //           撞上"车轮效应"采样极限：密集放射标记（如 6 颗螺栓、十字细
    //           辐条）在大角速度下会频闪，大脑把它收敛成慢转甚至倒转（用户
    //           看到的方向反/不明显，一半是这个）。限到 12 rad/s（2 圈/秒，
    //           每帧 11.5°）保持高速感又不频闪。履带 UV
    //           同理限 4 repeat/秒（极速下原本每帧滚近 1 个 repeat，纯噪声）。
    //           限幅只动视觉，里程/碰撞等物理量不受影响。
    const dOdo = this.odometer - this._lastOdo;
    if (dOdo !== 0) {
      this._lastOdo = this.odometer;
      const MAX_SPIN = 12;                       // rad/s
      // r70：按"每帧位移 ≤1/3 节"反算 —— 12 节/全长、perMeter=3/3.45，
      // 2.5 repeat/s = 10 节/秒 = 30fps 下 0.33 节/帧、60fps 下 0.17 节/帧，
      // 位移连续可读、不撞采样极限；原 4 repeat/s = 48 节/秒在手机上就是频闪。
      const MAX_UV = 2.5;                        // 履带 texture repeat / 秒
      const dA = Math.max(-MAX_SPIN * dt, Math.min(MAX_SPIN * dt, dOdo / this.wheelRadius));
      this.wheelSpin += dA;
      if (this.wheels.length && !this._batch) {   // 合批车的轮子矩阵归批次管，跳过
        for (let i = 0; i < this.wheels.length; i++) this.wheels[i].rotation.x = this.wheelSpin;
      }
      if (this._wheelBatch) {
        // 每帧 16 次矩阵写入（一个 dummy 复用）换整批轮子 1 次提交
        const wb = this._wheelBatch;
        const dummy = _wheelDummy;
        for (let i = 0; i < wb.specs.length; i++) {
          const sp = wb.specs[i];
          dummy.position.set(sp.x, sp.y, sp.z);
          dummy.scale.setScalar(sp.r / wb.baseR);
          dummy.rotation.set(this.wheelSpin, 0, 0);
          dummy.updateMatrix();
          wb.mesh.setMatrixAt(i, dummy.matrix);
        }
        wb.mesh.instanceMatrix.needsUpdate = true;
      }
      if (this._tracks) {
        const dU = Math.max(-MAX_UV * dt, Math.min(MAX_UV * dt, dOdo * this._tracks.perMeter));
        this._trackPhase = ((this._trackPhase || 0) + dU) % 1;
        // fancy：两侧统一 +φ 的贴图 offset（r68 修正）；r74 合批车走
        // batch 分支 —— 相位由 TankBatch 写进实例属性，材质本体不动
        if (this._tracks.L) {
          this._tracks.L.offset.x = this._trackPhase;
          this._tracks.R.offset.x = this._trackPhase;
        }
      }
    }
  }

  takeDamage(amount) {
    if (!this.alive) return false;
    // 无敌（终焉转阶段 2 秒 / 未来的护盾读条）：伤害整段丢弃。
    // 放在 Tank 而不是每个调用点，是因为伤害来源有子弹、溅射、
    // 撞击三种，漏一个就会出现"某把武器能穿过无敌"的怪事。
    if (this.invuln) return false;
    // 觉醒"装甲"：受击方自己带减伤乘区。伤害来源有子弹 / 溅射 / 撞击三种，
    // 写在 Tank 里能一次覆盖，漏一处就会出现"某把武器无视装甲"。
    if (this.dmgMul && this.dmgMul !== 1) amount *= this.dmgMul;
    this.hp = Math.max(0, this.hp - amount);
    if (this.onDamaged) this.onDamaged(amount);
    if (this.hp <= 0) {
      this.alive = false;
      return true;
    }
    return false;
  }

  dispose(scene) {
    scene.remove(this.group);
    if (this._batch) this._batch.unregister(this);
    // 几何体与材质全部来自共享缓存，不在此释放
  }
}
