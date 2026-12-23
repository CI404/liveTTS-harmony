/**
 * MMD（PMX）**刚体 + 关节**物理求解器 —— M4（自研，零依赖、零分配）。
 *
 * 这个文件只有一层：`MmdPhysicsSolver`。解析在 `src/adapters/pmx.js`（M1 已完成：150 刚体 /
 * 132 关节逐字节对齐），本文件只消费纯数据，并对外提供「每帧物理步 + 骨骼世界位姿覆盖」。
 *
 * ── 语义参照（只读参考实现作行为对照，不复制其代码）────────────────────
 *  1. **刚体模式**（PMX `physicsMode`）：
 *     - 0 `followBone`：静态/运动学刚体，位姿由骨骼驱动（身体碰撞体）；
 *     - 1 `physics`：动力学刚体；骨骼取**刚体世界增量**：`boneWorld = Δ · boneBind`，
 *       `Δ = bodyWorld · bodyBind⁻¹`（位置 + 旋转都来自刚体）；
 *     - 2 `physicsBonePosition`：动力学刚体；骨骼取**刚体旋转**（同一个 Δ 的旋转部分），
 *       位置用**骨骼动画位置**（MMD 的「物理演算＋ボーン位置合わせ」）。
 *     对照：three.js `MMDPhysics`（`_getWorldTransformForBone = body · boneOffsetFormInverse`、
 *     type1 才 `_updateBonePosition`、type2 `_setPositionFromBone`）、babylon-mmd
 *     `mmdPhysics.ts` 的 `syncBones()`、以及 katwat 的 PMX 物理笔记：**type0→type2→type2
 *     的链必须降级成 type0→type2→type1**，否则头发会被「骨骼位置」钉死、整条链冻住。
 *     本文件在初始化时做同样的链式降级（`_buildWriteList`）。
 *  2. **阻尼**：Bullet 的 `v *= (1 - damping)^dt`。PMX 的 linear/angularDamping 按这个式子
 *     预计算成每步系数（0.995 → 每步 ×0.915；与 babylon-mmd 的 `(1-(1-p)^dt)/dt` 换算一致）。
 *  3. **重力**：MMD 单位 1 unit ≈ 0.08 m → g = -9.8×12.5 = -122.5 unit/s²。
 *  4. **锁死的 0/0 限位**：PMX 里 `rotationMin = rotationMax = 0` 在 Bullet/three.js/
 *     babylon-mmd 里都等于**完全锁死**。HK416 夹具的 132 个关节全是 0/0（数据本身就是死的），
 *     所以默认语义是锁死；`freeZeroRotation: true` 是显式的**兼容开关**（把全零旋转限位
 *     当无限制），给转格式/自动生成物理的模型用，文档里写明这是偏离。
 *
 * ── 求解方案（位置约束 / PBD 风格，稳定性优先）────────────────────────
 *  每个固定子步：
 *    1) 半隐式积分：`v += g·dt` → 阻尼 → 位置 / 四元数朝向积分；
 *    2) 迭代 N 次：
 *       a. 关节：**锚点重合**（不是刚体质心重合）+ 关节系里的移动/旋转限位 + 弹簧；
 *          旋转修正**绕锚点**做（链条不会因为「绕质心转」漂移）；
 *       b. 碰撞：球/胶囊/盒 解析窄相 + 位置投影（组 / 非碰撞掩码过滤）；
 *    3) 由位置增量回读速度（PBD）：`v = (p-p_prev)/dt`、`ω = 2·log(q ⊗ q_prev⁻¹)/dt`；
 *    4) 关节相对速度阻尼 → 接触速度响应（弹性/摩擦）→ 睡眠判定
 *       （静止链**完全冻结**：不积分、不加速度，这是「静止不抖」的硬保证）。
 *
 * ── 性能 / 纪律 ───────────────────────────────────────────────────────
 *  - **零分配**：所有状态构造时一次分配成 typed array；step/substep 里不 new / 不 slice /
 *    不用闭包 / 不做字符串拼接（统计只写数字字段）；
 *  - 固定步长 1/60s + 累加器（每帧最多 4 子步，多余时间丢弃，避免掉帧后补算爆炸）；
 *  - 广相每帧一次（O(n²) 包围球；150 刚体 ≈ 1.1 万次距离比较），窄相只在候选对上做；
 *  - 睡眠让静止链的每帧开销 ≈ 0。
 *
 * ── 与 MMD 的已知差异（完整表见 docs/MMD_PHYSICS.md）──────────────────
 *  1) 碰撞是**线性位置投影**（无接触点角响应），盒-盒用包围球近似；
 *  2) 关节弹簧按**柔度**近似（`α = k·dt²/m`，夹到 0.5），不是 Bullet 的力积分；
 *  3) 模式 1 的骨骼写回用刚体世界增量（父骨骼已被物理改写时按「绑定姿势」换算，
 *     与 MMD 的逐骨改写顺序有一阶差异）；
 *  4) 不实现：软体、IK、付与、morph impulse、VMD 的逐骨物理开关（M5）。
 */

// ────────────────────────────── 常量 ──────────────────────────────

/** 固定物理子步（1/60s）；与帧率解耦，改它要同时改 `options.fixedStep` */
export const MMD_PHYSICS_STEP = 1 / 60;
/** MMD 单位换算：1 unit ≈ 0.08 m */
export const MMD_UNIT_PER_METER = 12.5;
/** 默认重力（MMD 单位，Y 向下）：-9.8 m/s² × 12.5 */
export const MMD_GRAVITY_Y = -9.8 * MMD_UNIT_PER_METER;
/** 单帧最多推进的真实时间（超过丢弃；长时间暂停后不「补算爆炸」） */
export const MAX_FRAME_DT = 0.25;
/** 旋转限位硬上界（弧度）：PMX 规范 ±π，留一倍余量给坏文件 */
export const MAX_JOINT_ANGLE = Math.PI * 2;

/** 刚体模式（PMX 数字编码） */
export const PHYSICS_MODE = Object.freeze({
  FOLLOW_BONE: 0,
  PHYSICS: 1,
  PHYSICS_WITH_BONE: 2,
});

/** 刚体形状 */
export const RIGID_SHAPE = Object.freeze({ SPHERE: 0, BOX: 1, CAPSULE: 2 });

export const PHYSICS_MODE_NAMES = Object.freeze(['followBone', 'physics', 'physicsBonePosition']);
export const RIGID_SHAPE_NAMES = Object.freeze(['sphere', 'box', 'capsule']);

/**
 * 参数硬上界：PMX 是外部输入（可能坏/手改），所有数值进来先夹一遍。
 * `test/mmd-physics.mjs` 第 3 段直接核对这张表。
 */
export const PHYSICS_BOUNDS = Object.freeze({
  mass: [0, 1e4],
  damping: [0, 1],
  restitution: [0, 1],
  friction: [0, 1],
  shapeSize: [0, 1e3],
  moveLimit: [-1e3, 1e3],
  rotLimit: [-MAX_JOINT_ANGLE, MAX_JOINT_ANGLE],
  spring: [0, 5e3],
  gravity: [-1e5, 1e5],
  position: [-1e5, 1e5],
});

/** 默认选项（`fixedStep` 改动会重建阻尼/弹簧系数） */
export const DEFAULT_PHYSICS_OPTIONS = Object.freeze({
  enabled: true,
  fixedStep: MMD_PHYSICS_STEP,
  maxSubSteps: 4,
  iterations: 4,
  gravity: [0, MMD_GRAVITY_Y, 0],
  collisions: true,
  /**
   * 动态-动态碰撞。**默认关**：MMD 的移动限位几乎全是 0，位置式求解无法在保持锚点的
   * 同时把两个刚体分开（Bullet 靠接触冲量+力矩，本实现只做位置/角修正），深度重叠会自激。
   * 头发/裙摆 vs 身体（运动学刚体）的碰撞不受影响，仍然开着。
   */
  selfCollisions: false,
  /** 兼容开关：PMX 里**全零**的旋转限位视为「无限制」（默认关 = MMD 语义：锁死） */
  freeZeroRotation: false,
  positionStiffness: 1.0,
  angularStiffness: 0.8,
  jointDamping: 0.12,
  sleep: true,
  sleepLinearVelocity: 0.25,
  sleepAngularVelocity: 0.25,
  sleepFrames: 12,
  wakeLinearVelocity: 1e-3,
  wakeAngularVelocity: 1e-3,
  maxLinearVelocity: 80,
  maxAngularVelocity: 40,
  maxLinearCorrection: 1.5,
  maxAngularCorrection: 0.3,
  maxPenetration: 2,
  contactStiffness: 0.45,
  /** 动态-动态碰撞的修正强度（比 kinematic 低：两边都被关节约束时容易“互推抖动”） */
  selfCollisionStiffness: 0.25,
  /** 碰撞容差：小于它的穿透不修正（等价于 Bullet 的 contact margin，防微抖） */
  collisionTolerance: 0.02,
  /** 接触穿透超过它才唤醒睡眠刚体（防止贴着的刚体互相叫醒） */
  wakePenetration: 0.06,
  /** 关节修正量超过它才唤醒睡眠刚体（重力下垂的残差不能把链反复叫醒） */
  wakeCorrection: 0.15,
  /** 接触角响应强度（0 = 只做平移；1 = 完全用旋转化解） */
  contactAngularFactor: 0.8,
  /** 接触点离质心太近时不做角响应（力臂为 0，转了也没用） */
  minContactArm: 0.05,
  /** 绑定姿势里中心距离小于它的刚体对不做碰撞（同心约束 hack 的退化接触） */
  coincidentDistance: 0.2,
  restitutionThreshold: 1,
  restitutionScale: 1,
  frictionScale: 1,
  maxContacts: 512,
  maxPosition: 1e5,
});

/** 能力表（docs / getInfo 用；只描述，不参与计算） */
export const MMD_PHYSICS_SUPPORT = Object.freeze({
  rigidBodies: '✅ 球/盒/胶囊；模式 0/1/2；质量/衰减/弹性/摩擦/组/非碰撞掩码',
  joints: '✅ PMX 2.0 6DOF 弹簧（type 0）：移动/旋转限位、弹簧、关节阻尼',
  boneBinding: '✅ 模式 1 = 刚体全变换；模式 2 = 刚体旋转 + 骨骼位置；type0→type2 链自动降级为 type1',
  stepping: '✅ 固定 1/60s 子步 + 累加器（≤4 子步）+ 睡眠（静止完全冻结）',
  collisions: '✅ 球/胶囊/盒两两（盒-盒用包围球近似）；组与掩码',
  bounds: '✅ 参数硬上界 + 速度/位移夹取 + 非有限状态复位',
  todo: '⏳ 软体、IK、付与、morph impulse、VMD 逐骨物理开关（M5）',
});

// ────────────────────────────── 数值工具 ──────────────────────────────

function num(value, fallback = 0) {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

function clampNum(value, lo, hi) {
  return value < lo ? lo : (value > hi ? hi : value);
}

function bound(value, range, fallback = 0) {
  // ±∞ 夹到上/下界（NaN 才用 fallback）：坏 PMX 里偶见 inf
  const v = typeof value === 'number' ? value : fallback;
  if (Number.isNaN(v)) return fallback;
  return clampNum(v, range[0], range[1]);
}

function intBound(value, lo, hi, fallback) {
  const v = typeof value === 'number' && Number.isFinite(value) ? Math.round(value) : fallback;
  return v < lo ? lo : (v > hi ? hi : v);
}

/** `out[o..o+3] = normalize(x,y,z,w)`；退化时写单位四元数 */
function qNormalizeInto(x, y, z, w, out, o = 0) {
  const len = Math.sqrt(x * x + y * y + z * z + w * w);
  if (!(len > 1e-12) || !Number.isFinite(len)) {
    out[o] = 0;
    out[o + 1] = 0;
    out[o + 2] = 0;
    out[o + 3] = 1;
    return out;
  }
  out[o] = x / len;
  out[o + 1] = y / len;
  out[o + 2] = z / len;
  out[o + 3] = w / len;
  return out;
}

/** `out = a ⊗ b`（与 `pmx.js` 同一约定：先 a 后 b，矩阵上 = R(a)·R(b)） */
function qMulInto(ax, ay, az, aw, bx, by, bz, bw, out, o = 0) {
  out[o] = aw * bx + ax * bw + ay * bz - az * by;
  out[o + 1] = aw * by - ax * bz + ay * bw + az * bx;
  out[o + 2] = aw * bz + ax * by - ay * bx + az * bw;
  out[o + 3] = aw * bw - ax * bx - ay * by - az * bz;
  return out;
}

/** 单位四元数共轭（= 逆）；输入非单位时先归一化 */
function qConjugateInto(x, y, z, w, out, o = 0) {
  const len = Math.sqrt(x * x + y * y + z * z + w * w);
  if (!(len > 1e-12) || !Number.isFinite(len)) {
    out[o] = 0;
    out[o + 1] = 0;
    out[o + 2] = 0;
    out[o + 3] = 1;
    return out;
  }
  out[o] = -x / len;
  out[o + 1] = -y / len;
  out[o + 2] = -z / len;
  out[o + 3] = w / len;
  return out;
}

/** 欧拉角（弧度，R = Rz·Ry·Rx，先绕 X）→ 四元数；与 `pmx.js` 的 `quatFromEulerDegrees` 同序 */
function qFromEulerInto(ex, ey, ez, out, o = 0) {
  const hx = ex * 0.5;
  const hy = ey * 0.5;
  const hz = ez * 0.5;
  const cx = Math.cos(hx);
  const sx = Math.sin(hx);
  const cy = Math.cos(hy);
  const sy = Math.sin(hy);
  const cz = Math.cos(hz);
  const sz = Math.sin(hz);
  out[o] = sx * cy * cz - cx * sy * sz;
  out[o + 1] = cx * sy * cz + sx * cy * sz;
  out[o + 2] = cx * cy * sz - sx * sy * cz;
  out[o + 3] = cx * cy * cz + sx * sy * sz;
  return out;
}

/** 四元数 → 欧拉角（弧度，XYZ 顺序，与 `qFromEulerInto` 互逆） */
function eulerFromQuatInto(x, y, z, w, out, o = 0) {
  const len = Math.sqrt(x * x + y * y + z * z + w * w);
  if (!(len > 1e-12) || !Number.isFinite(len)) {
    out[o] = 0;
    out[o + 1] = 0;
    out[o + 2] = 0;
    return out;
  }
  const nx = x / len;
  const ny = y / len;
  const nz = z / len;
  const nw = w / len;
  const m00 = 1 - 2 * (ny * ny + nz * nz);
  const m01 = 2 * (nx * ny - nw * nz);
  const m10 = 2 * (nx * ny + nw * nz);
  const m11 = 1 - 2 * (nx * nx + nz * nz);
  const m20 = 2 * (nx * nz - nw * ny);
  const m21 = 2 * (ny * nz + nw * nx);
  const m22 = 1 - 2 * (nx * nx + ny * ny);
  const sy = clampNum(-m20, -1, 1);
  const ey = Math.asin(sy);
  if (Math.abs(sy) > 0.99999) {
    // 万向锁：y = ±π/2，把 x 归零
    out[o] = 0;
    out[o + 1] = ey;
    out[o + 2] = sy > 0 ? Math.atan2(m01, m11) : Math.atan2(-m01, m11);
  } else {
    out[o] = Math.atan2(m21, m22);
    out[o + 1] = ey;
    out[o + 2] = Math.atan2(m10, m00);
  }
  return out;
}

/** 四元数旋转向量：`out = R(q)·v`（允许 out 与 v 同一块内存） */
function qRotateVecInto(qx, qy, qz, qw, vx, vy, vz, out, o = 0) {
  // t = 2·(q_vec × v)；v' = v + w·t + q_vec × t
  const tx = 2 * (qy * vz - qz * vy);
  const ty = 2 * (qz * vx - qx * vz);
  const tz = 2 * (qx * vy - qy * vx);
  out[o] = vx + qw * tx + (qy * tz - qz * ty);
  out[o + 1] = vy + qw * ty + (qz * tx - qx * tz);
  out[o + 2] = vz + qw * tz + (qx * ty - qy * tx);
  return out;
}

/** 把旋转 `q` 按 `t` 缩放（轴角 × t 的一阶近似），用于约束里按权重分摊 */
function qScaleInto(x, y, z, w, t, out, o = 0) {
  let sx = x;
  let sy = y;
  let sz = z;
  let sw = w;
  if (sw < 0) { // 最短路径
    sx = -sx;
    sy = -sy;
    sz = -sz;
    sw = -sw;
  }
  return qNormalizeInto(sx * t, sy * t, sz * t, 1 + (sw - 1) * t, out, o);
}

/** 四元数 → (轴 x,y,z, 角)；结果写进 `out[0..3]` */
function qToAxisAngle(x, y, z, w, out) {
  const len = Math.sqrt(x * x + y * y + z * z + w * w);
  if (!(len > 1e-12) || !Number.isFinite(len)) {
    out[0] = 0;
    out[1] = 1;
    out[2] = 0;
    out[3] = 0;
    return out;
  }
  let nx = x / len;
  let ny = y / len;
  let nz = z / len;
  let nw = w / len;
  if (nw < 0) {
    nx = -nx;
    ny = -ny;
    nz = -nz;
    nw = -nw;
  }
  const s = Math.sqrt(Math.max(0, 1 - nw * nw));
  const angle = 2 * Math.acos(clampNum(nw, -1, 1));
  if (s < 1e-8) {
    out[0] = 0;
    out[1] = 1;
    out[2] = 0;
    out[3] = 0;
    return out;
  }
  out[0] = nx / s;
  out[1] = ny / s;
  out[2] = nz / s;
  out[3] = angle;
  return out;
}

/**
 * 纯数学 / 参数清洗工具（测试与调试用；热路径不走这里）。
 * 约定与 `pmx.js` 的 `pmxMath` 一致：四元数 `[x,y,z,w]`，欧拉 R = Rz·Ry·Rx。
 */
export const mmdPhysicsMath = {
  quatNormalize(q) {
    const out = new Float64Array(4);
    qNormalizeInto(num(q[0]), num(q[1]), num(q[2]), num(q[3]), out);
    return [out[0], out[1], out[2], out[3]];
  },
  quatMultiply(a, b) {
    const out = new Float64Array(4);
    qMulInto(num(a[0]), num(a[1]), num(a[2]), num(a[3]),
      num(b[0]), num(b[1]), num(b[2]), num(b[3]), out);
    return [out[0], out[1], out[2], out[3]];
  },
  quatFromEuler(x, y, z) {
    const out = new Float64Array(4);
    qFromEulerInto(num(x), num(y), num(z), out);
    return [out[0], out[1], out[2], out[3]];
  },
  quatToEuler(q) {
    const out = new Float64Array(3);
    eulerFromQuatInto(num(q[0]), num(q[1]), num(q[2]), num(q[3]), out);
    return [out[0], out[1], out[2]];
  },
  quatRotate(q, v) {
    const out = new Float64Array(3);
    qRotateVecInto(num(q[0]), num(q[1]), num(q[2]), num(q[3]),
      num(v[0]), num(v[1]), num(v[2]), out);
    return [out[0], out[1], out[2]];
  },
  quatToAxisAngle(q) {
    const out = new Float64Array(4);
    qToAxisAngle(num(q[0]), num(q[1]), num(q[2]), num(q[3]), out);
    return [out[0], out[1], out[2], out[3]];
  },
  /** 刚体参数清洗（和构造时同一个口径） */
  sanitizeBody(raw) {
    const b = raw && typeof raw === 'object' ? raw : {};
    const size = Array.isArray(b.size) || ArrayBuffer.isView(b.size) ? b.size : null;
    return {
      mass: bound(b.mass, PHYSICS_BOUNDS.mass, 0),
      linearDamping: bound(b.linearDamping, PHYSICS_BOUNDS.damping, 0),
      angularDamping: bound(b.angularDamping, PHYSICS_BOUNDS.damping, 0),
      restitution: bound(b.restitution, PHYSICS_BOUNDS.restitution, 0),
      friction: bound(b.friction, PHYSICS_BOUNDS.friction, 0.5),
      physicsMode: intBound(b.physicsMode, 0, 2, 0),
      shape: intBound(b.shape, 0, 2, 0),
      size: [
        bound(size && size[0], PHYSICS_BOUNDS.shapeSize, 0),
        bound(size && size[1], PHYSICS_BOUNDS.shapeSize, 0),
        bound(size && size[2], PHYSICS_BOUNDS.shapeSize, 0),
      ],
    };
  },
  /** 关节参数清洗（和构造时同一个口径） */
  sanitizeJoint(raw) {
    const j = raw && typeof raw === 'object' ? raw : {};
    const read3 = (src, range) => {
      const arr = Array.isArray(src) || ArrayBuffer.isView(src) ? src : null;
      return [bound(arr && arr[0], range, 0), bound(arr && arr[1], range, 0),
        bound(arr && arr[2], range, 0)];
    };
    return {
      movementMin: read3(j.movementMin, PHYSICS_BOUNDS.moveLimit),
      movementMax: read3(j.movementMax, PHYSICS_BOUNDS.moveLimit),
      rotationMin: read3(j.rotationMin, PHYSICS_BOUNDS.rotLimit),
      rotationMax: read3(j.rotationMax, PHYSICS_BOUNDS.rotLimit),
      springMovement: read3(j.springMovement, PHYSICS_BOUNDS.spring),
      springRotation: read3(j.springRotation, PHYSICS_BOUNDS.spring),
    };
  },
};

// ────────────────────────────── 求解器 ──────────────────────────────

/**
 * MMD 刚体 / 关节求解器。
 *
 * @param {object[]} rigidBodies `parsePmx()` 的 `doc.rigidBodies`
 * @param {object[]} joints      `parsePmx()` 的 `doc.joints`
 * @param {{
 *   boneCount:number,
 *   parent:Int32Array,
 *   bindPos:Float32Array,
 *   worldPos:Float32Array,   // 适配器每帧 FK 输出（物理只读）
 *   worldQuat:Float32Array,  // 同上（四元数）
 *   ensurePose?:()=>void,    // 读世界位姿前确保 FK 已算（适配器传 _evaluateBones）
 * }} binding
 * @param {object} [options]
 */
export class MmdPhysicsSolver {
  constructor(rigidBodies, joints, binding, options = {}) {
    this.options = { ...DEFAULT_PHYSICS_OPTIONS, ...(options && typeof options === 'object' ? options : {}) };
    this._sanitizeOptions();

    const bodies = Array.isArray(rigidBodies) ? rigidBodies : [];
    const jointList = Array.isArray(joints) ? joints : [];
    this.bodyCount = bodies.length;
    this.jointCount = jointList.length;

    const bind = binding && typeof binding === 'object' ? binding : {};
    const boneCount = intBound(bind.boneCount, 0, 1_000_000, 0);
    const hasWorld = bind.worldPos instanceof Float32Array && bind.worldQuat instanceof Float32Array;
    this.binding = {
      boneCount,
      parent: bind.parent instanceof Int32Array ? bind.parent : new Int32Array(boneCount).fill(-1),
      bindPos: bind.bindPos instanceof Float32Array ? bind.bindPos : new Float32Array(boneCount * 3),
      worldPos: hasWorld ? bind.worldPos : new Float32Array(boneCount * 3),
      worldQuat: hasWorld ? bind.worldQuat : new Float32Array(boneCount * 4),
      ensurePose: typeof bind.ensurePose === 'function' ? bind.ensurePose : null,
    };
    if (!hasWorld) {
      // 没有 FK 输出（纯单测）：世界位姿 = 绑定姿势，运动学刚体也有确定位姿
      this.binding.worldPos.set(this.binding.bindPos);
      for (let i = 0; i < boneCount; i++) this.binding.worldQuat[i * 4 + 3] = 1;
    }

    this.enabled = this.options.enabled !== false;
    this.fixedStep = this.options.fixedStep;
    this._accum = 0;

    /** 骨骼世界位姿覆盖（适配器 `_evaluateBones()` 读它） */
    this.pose = {
      flags: new Uint8Array(boneCount),
      pos: new Float32Array(boneCount * 3),
      quat: new Float32Array(boneCount * 4),
      count: 0,
    };

    this.stats = {
      frames: 0,
      substeps: 0,
      lastSubsteps: 0,
      droppedSeconds: 0,
      bodies: this.bodyCount,
      dynamic: 0,
      kinematic: 0,
      staticBodies: 0,
      joints: 0,
      activeJoints: 0,
      sleeping: 0,
      contacts: 0,
      contactPairs: 0,
      maxPenetration: 0,
      bonesWritten: 0,
      clamped: 0,
      nonFinite: 0,
      resets: 0,
      wakes: 0,
      duplicateBoneBodies: 0,
      skippedJoints: 0,
    };

    // 共享 scratch（构造时一次分配；热路径只读写）
    this._q = new Float64Array(24);
    this._v = new Float64Array(8);
    this._j = new Float64Array(4);
    this._rot = new Float64Array(8);
    this._c = new Float64Array(24);
    this._eul = new Float64Array(3);
    this._axis = new Float64Array(4);
    this._probe = new Float64Array(4);

    this._allocBodies(bodies);
    this._allocJoints(jointList);
    this._buildWriteList();
    this._buildComponents();
    this._buildJointAdjacency();
    this._ensureContactBuffers();
    this._refreshOptionsDerived();
    this._broadPhase();
  }

  // ── 选项 ───────────────────────────────────────────────────────────

  _sanitizeOptions() {
    const o = this.options;
    const d = DEFAULT_PHYSICS_OPTIONS;
    o.fixedStep = clampNum(num(o.fixedStep, d.fixedStep), 1 / 1000, 1 / 10);
    o.maxSubSteps = intBound(o.maxSubSteps, 1, 32, d.maxSubSteps);
    o.iterations = intBound(o.iterations, 1, 32, d.iterations);
    const gravity = Array.isArray(o.gravity) || ArrayBuffer.isView(o.gravity) ? o.gravity : d.gravity;
    o.gravityX = bound(gravity[0], PHYSICS_BOUNDS.gravity, 0);
    o.gravityY = bound(gravity[1], PHYSICS_BOUNDS.gravity, MMD_GRAVITY_Y);
    o.gravityZ = bound(gravity[2], PHYSICS_BOUNDS.gravity, 0);
    for (const key of ['positionStiffness', 'angularStiffness', 'contactStiffness', 'selfCollisionStiffness']) {
      o[key] = clampNum(num(o[key], d[key]), 0, 1);
    }
    o.collisionTolerance = clampNum(num(o.collisionTolerance, d.collisionTolerance), 0, 10);
    o.wakePenetration = clampNum(num(o.wakePenetration, d.wakePenetration), 0, 10);
    o.jointDamping = clampNum(num(o.jointDamping, d.jointDamping), 0, 1);
    o.sleepFrames = intBound(o.sleepFrames, 1, 600, d.sleepFrames);
    o.sleepLinearVelocity = clampNum(num(o.sleepLinearVelocity, d.sleepLinearVelocity), 0, 1e3);
    o.sleepAngularVelocity = clampNum(num(o.sleepAngularVelocity, d.sleepAngularVelocity), 0, 1e3);
    o.wakeLinearVelocity = clampNum(num(o.wakeLinearVelocity, d.wakeLinearVelocity), 0, 1e3);
    o.wakeAngularVelocity = clampNum(num(o.wakeAngularVelocity, d.wakeAngularVelocity), 0, 1e3);
    o.maxLinearVelocity = clampNum(num(o.maxLinearVelocity, d.maxLinearVelocity), 0, 1e5);
    o.maxAngularVelocity = clampNum(num(o.maxAngularVelocity, d.maxAngularVelocity), 0, 1e5);
    o.maxLinearCorrection = clampNum(num(o.maxLinearCorrection, d.maxLinearCorrection), 0, 1e3);
    o.maxAngularCorrection = clampNum(num(o.maxAngularCorrection, d.maxAngularCorrection), 0, Math.PI);
    o.maxPenetration = clampNum(num(o.maxPenetration, d.maxPenetration), 0, 1e3);
    o.restitutionThreshold = clampNum(num(o.restitutionThreshold, d.restitutionThreshold), 0, 1e4);
    o.restitutionScale = clampNum(num(o.restitutionScale, d.restitutionScale), 0, 1);
    o.frictionScale = clampNum(num(o.frictionScale, d.frictionScale), 0, 1);
    o.maxContacts = intBound(o.maxContacts, 0, 8192, d.maxContacts);
    o.maxPosition = clampNum(num(o.maxPosition, d.maxPosition), 1, 1e6);
    o.collisions = o.collisions !== false;
    o.selfCollisions = o.selfCollisions !== false;
    o.freeZeroRotation = o.freeZeroRotation === true;
    o.sleep = o.sleep !== false;
    this.fixedStep = o.fixedStep;
  }

  /** 每步系数（阻尼、弹簧柔度）：依赖 fixedStep，改选项后重算 */
  _refreshOptionsDerived() {
    const dt = this.fixedStep;
    const n = this.bodyCount;
    for (let i = 0; i < n; i++) {
      this.linDamp[i] = Math.pow(Math.max(1e-4, 1 - this.rawLinearDamping[i]), dt);
      this.angDamp[i] = Math.pow(Math.max(1e-4, 1 - this.rawAngularDamping[i]), dt);
    }
    for (let j = 0; j < this.jointCount; j++) {
      if (!this.jointValid[j]) continue;
      const a = this.jointA[j];
      const b = this.jointB[j];
      const sumM = this.invMass[a] + this.invMass[b];
      const effMass = sumM > 0 ? 1 / sumM : 1;
      const sumI = this.invInertia[a] + this.invInertia[b];
      const effInertia = sumI > 0 ? 1 / sumI : 1;
      const j3 = j * 3;
      for (let k = 0; k < 3; k++) {
        this.springAlphaMove[j3 + k] = clampNum(
          this.springMove[j3 + k] * dt * dt / Math.max(effMass, 1e-6), 0, 0.5);
        this.springAlphaRot[j3 + k] = clampNum(
          this.springRot[j3 + k] * dt * dt / Math.max(effInertia, 1e-6), 0, 0.5);
      }
    }
  }

  // ── 刚体初始化 ─────────────────────────────────────────────────────

  _allocBodies(bodies) {
    const n = this.bodyCount;
    this.pos = new Float64Array(n * 3);
    this.prevPos = new Float64Array(n * 3);
    this.quat = new Float64Array(n * 4);
    this.prevQuat = new Float64Array(n * 4);
    this.vel = new Float64Array(n * 3);
    this.angVel = new Float64Array(n * 3);
    this.bindPos = new Float64Array(n * 3);
    this.bindQuat = new Float64Array(n * 4);
    this.bindQuatInv = new Float64Array(n * 4);
    /** 刚体在骨骼绑定空间里的偏移（运动学同步：body = bone · offset） */
    this.boneOffset = new Float64Array(n * 3);
    /** `R(q0)⁻¹·(bindPos_bone − p0)`（模式 1 写回：bonePos = R(bodyQ)·deltaRef + bodyPos） */
    this.deltaRef = new Float64Array(n * 3);
    this.invMass = new Float64Array(n);
    this.invInertia = new Float64Array(n);
    this.radius = new Float64Array(n);
    this.size = new Float64Array(n * 3);
    this.mass = new Float64Array(n);
    this.rawLinearDamping = new Float64Array(n);
    this.rawAngularDamping = new Float64Array(n);
    this.restitution = new Float64Array(n);
    this.friction = new Float64Array(n);
    this.linDamp = new Float64Array(n);
    this.angDamp = new Float64Array(n);
    this.group = new Uint8Array(n);
    this.mask = new Uint16Array(n);
    this.mode = new Uint8Array(n);
    this.writeMode = new Uint8Array(n);
    this.shape = new Uint8Array(n);
    this.boneIndex = new Int32Array(n).fill(-1);
    this.isDynamic = new Uint8Array(n);
    this.sleeping = new Uint8Array(n);
    this.sleepTimer = new Uint16Array(n);
    this.comp = new Int32Array(n);
    this.bodyNames = new Array(n);

    const bounds = PHYSICS_BOUNDS;
    const modeEnum = PHYSICS_MODE;
    const shapeEnum = RIGID_SHAPE;
    for (let i = 0; i < n; i++) {
      const raw = bodies[i] && typeof bodies[i] === 'object' ? bodies[i] : {};
      const i3 = i * 3;
      const i4 = i * 4;
      this.bodyNames[i] = typeof raw.name === 'string' ? raw.name : `body#${i}`;
      const mode = intBound(raw.physicsMode, 0, 2, 0);
      const shape = intBound(raw.shape, 0, 2, shapeEnum.SPHERE);
      this.mode[i] = mode;
      this.shape[i] = shape;
      this.size[i3] = bound(raw.size && raw.size[0], bounds.shapeSize, 0);
      this.size[i3 + 1] = bound(raw.size && raw.size[1], bounds.shapeSize, 0);
      this.size[i3 + 2] = bound(raw.size && raw.size[2], bounds.shapeSize, 0);
      this.mass[i] = bound(raw.mass, bounds.mass, 0);
      this.rawLinearDamping[i] = bound(raw.linearDamping, bounds.damping, 0);
      this.rawAngularDamping[i] = bound(raw.angularDamping, bounds.damping, 0);
      this.restitution[i] = bound(raw.restitution, bounds.restitution, 0);
      this.friction[i] = bound(raw.friction, bounds.friction, 0.5);
      this.group[i] = intBound(raw.group, 0, 15, 0);
      this.mask[i] = intBound(raw.collisionMask, 0, 0xffff, 0);

      const px = bound(raw.position && raw.position[0], bounds.position, 0);
      const py = bound(raw.position && raw.position[1], bounds.position, 0);
      const pz = bound(raw.position && raw.position[2], bounds.position, 0);
      this.pos[i3] = px;
      this.pos[i3 + 1] = py;
      this.pos[i3 + 2] = pz;
      this.bindPos[i3] = px;
      this.bindPos[i3 + 1] = py;
      this.bindPos[i3 + 2] = pz;
      const ex = bound(raw.rotation && raw.rotation[0], bounds.rotLimit, 0);
      const ey = bound(raw.rotation && raw.rotation[1], bounds.rotLimit, 0);
      const ez = bound(raw.rotation && raw.rotation[2], bounds.rotLimit, 0);
      qFromEulerInto(ex, ey, ez, this.bindQuat, i4);
      qConjugateInto(this.bindQuat[i4], this.bindQuat[i4 + 1], this.bindQuat[i4 + 2],
        this.bindQuat[i4 + 3], this.bindQuatInv, i4);
      this.quat[i4] = this.bindQuat[i4];
      this.quat[i4 + 1] = this.bindQuat[i4 + 1];
      this.quat[i4 + 2] = this.bindQuat[i4 + 2];
      this.quat[i4 + 3] = this.bindQuat[i4 + 3];
      this.prevQuat[i4] = this.quat[i4];
      this.prevQuat[i4 + 1] = this.quat[i4 + 1];
      this.prevQuat[i4 + 2] = this.quat[i4 + 2];
      this.prevQuat[i4 + 3] = this.quat[i4 + 3];

      const immovable = mode === modeEnum.FOLLOW_BONE || !(this.mass[i] > 0);
      this.invMass[i] = immovable ? 0 : 1 / this.mass[i];
      this.radius[i] = this._boundingRadius(shape, this.size[i3], this.size[i3 + 1],
        this.size[i3 + 2]);
      if (!immovable) {
        const inertia = this._scalarInertia(shape, this.size[i3], this.size[i3 + 1],
          this.size[i3 + 2], this.mass[i]);
        this.invInertia[i] = inertia > 1e-9 ? 1 / inertia : 0;
      }
      this.isDynamic[i] = immovable ? 0 : 1;

      const bone = intBound(raw.boneIndex, -1, this.binding.boneCount - 1, -1);
      this.boneIndex[i] = bone;
      if (bone >= 0) {
        const b3 = bone * 3;
        this.boneOffset[i3] = px - this.binding.bindPos[b3];
        this.boneOffset[i3 + 1] = py - this.binding.bindPos[b3 + 1];
        this.boneOffset[i3 + 2] = pz - this.binding.bindPos[b3 + 2];
        const ox = -this.boneOffset[i3];
        const oy = -this.boneOffset[i3 + 1];
        const oz = -this.boneOffset[i3 + 2];
        qRotateVecInto(this.bindQuatInv[i4], this.bindQuatInv[i4 + 1], this.bindQuatInv[i4 + 2],
          this.bindQuatInv[i4 + 3], ox, oy, oz, this.deltaRef, i3);
      }
      if (this.isDynamic[i]) this.stats.dynamic++;
      else if (mode === modeEnum.FOLLOW_BONE && bone >= 0) this.stats.kinematic++;
      else this.stats.staticBodies++;
    }
  }

  _boundingRadius(shape, sx, sy, sz) {
    if (shape === RIGID_SHAPE.SPHERE) return sx;
    if (shape === RIGID_SHAPE.BOX) return Math.hypot(sx, sy, sz);
    return sx + sy * 0.5;
  }

  /** 标量惯量近似（三轴平均）；球 2/5mr²、盒按三轴、胶囊按圆柱 */
  _scalarInertia(shape, sx, sy, sz, mass) {
    if (!(mass > 0)) return 0;
    if (shape === RIGID_SHAPE.SPHERE) return 0.4 * mass * sx * sx;
    if (shape === RIGID_SHAPE.BOX) {
      const ix = (mass / 3) * (sy * sy + sz * sz);
      const iy = (mass / 3) * (sx * sx + sz * sz);
      const iz = (mass / 3) * (sx * sx + sy * sy);
      return (ix + iy + iz) / 3;
    }
    const r = sx;
    const half = sy * 0.5;
    const iy = 0.5 * mass * r * r;
    const ixz = mass * (3 * r * r + 4 * half * half) / 12;
    return (ixz * 2 + iy) / 3;
  }

  // ── 关节初始化 ─────────────────────────────────────────────────────

  _allocJoints(jointList) {
    const m = this.jointCount;
    this.jointA = new Int32Array(m).fill(-1);
    this.jointB = new Int32Array(m).fill(-1);
    this.jointValid = new Uint8Array(m);
    this.anchorA = new Float64Array(m * 3);
    this.anchorB = new Float64Array(m * 3);
    this.frameRotA = new Float64Array(m * 4);
    this.frameRotB = new Float64Array(m * 4);
    this.moveMin = new Float64Array(m * 3);
    this.moveMax = new Float64Array(m * 3);
    this.rotMin = new Float64Array(m * 3);
    this.rotMax = new Float64Array(m * 3);
    this.springMove = new Float64Array(m * 3);
    this.springRot = new Float64Array(m * 3);
    this.springAlphaMove = new Float64Array(m * 3);
    this.springAlphaRot = new Float64Array(m * 3);
    this.rotFree = new Uint8Array(m);
    this.moveFree = new Uint8Array(m);
    this.hasSpring = new Uint8Array(m);
    this.jointNames = new Array(m);
    this.rawMoveMin = new Float64Array(m * 3);
    this.rawMoveMax = new Float64Array(m * 3);
    this.rawRotMin = new Float64Array(m * 3);
    this.rawRotMax = new Float64Array(m * 3);
    this.zeroRotation = new Uint8Array(m);

    const bounds = PHYSICS_BOUNDS;
    const qj = this._q;
    for (let j = 0; j < m; j++) {
      const raw = jointList[j] && typeof jointList[j] === 'object' ? jointList[j] : {};
      this.jointNames[j] = typeof raw.name === 'string' ? raw.name : `joint#${j}`;
      // 刚体索引必须是合法整数；越界/非整数直接判废（不能夹到边界上，否则会连错刚体）
      const rawA = raw.rigidA;
      const rawB = raw.rigidB;
      const a = Number.isInteger(rawA) && rawA >= 0 && rawA < this.bodyCount ? rawA : -1;
      const b = Number.isInteger(rawB) && rawB >= 0 && rawB < this.bodyCount ? rawB : -1;
      if (a < 0 || b < 0) {
        this.stats.skippedJoints++;
        continue;
      }
      this.jointValid[j] = 1;
      this.jointA[j] = a;
      this.jointB[j] = b;
      const j3 = j * 3;
      const j4 = j * 4;
      let zeroRot = 1;
      for (let k = 0; k < 3; k++) {
        this.rawMoveMin[j3 + k] = bound(raw.movementMin && raw.movementMin[k], bounds.moveLimit, 0);
        this.rawMoveMax[j3 + k] = bound(raw.movementMax && raw.movementMax[k], bounds.moveLimit, 0);
        this.rawRotMin[j3 + k] = bound(raw.rotationMin && raw.rotationMin[k], bounds.rotLimit, 0);
        this.rawRotMax[j3 + k] = bound(raw.rotationMax && raw.rotationMax[k], bounds.rotLimit, 0);
        this.springMove[j3 + k] = bound(raw.springMovement && raw.springMovement[k], bounds.spring, 0);
        this.springRot[j3 + k] = bound(raw.springRotation && raw.springRotation[k], bounds.spring, 0);
        if (this.rawRotMin[j3 + k] !== 0 || this.rawRotMax[j3 + k] !== 0) zeroRot = 0;
      }
      this.zeroRotation[j] = zeroRot;
      // 关节世界位姿（绑定姿势）→ 两个刚体各自的局部锚点 / 关节系旋转
      const jx = bound(raw.position && raw.position[0], bounds.position, 0);
      const jy = bound(raw.position && raw.position[1], bounds.position, 0);
      const jz = bound(raw.position && raw.position[2], bounds.position, 0);
      const ex = bound(raw.rotation && raw.rotation[0], bounds.rotLimit, 0);
      const ey = bound(raw.rotation && raw.rotation[1], bounds.rotLimit, 0);
      const ez = bound(raw.rotation && raw.rotation[2], bounds.rotLimit, 0);
      qFromEulerInto(ex, ey, ez, qj, 0);
      const a3 = a * 3;
      const b3 = b * 3;
      const a4 = a * 4;
      const b4 = b * 4;
      const ai = this.anchorA;
      const bi = this.anchorB;
      qRotateVecInto(this.bindQuatInv[a4], this.bindQuatInv[a4 + 1], this.bindQuatInv[a4 + 2],
        this.bindQuatInv[a4 + 3], jx - this.bindPos[a3], jy - this.bindPos[a3 + 1],
        jz - this.bindPos[a3 + 2], ai, j3);
      qRotateVecInto(this.bindQuatInv[b4], this.bindQuatInv[b4 + 1], this.bindQuatInv[b4 + 2],
        this.bindQuatInv[b4 + 3], jx - this.bindPos[b3], jy - this.bindPos[b3 + 1],
        jz - this.bindPos[b3 + 2], bi, j3);
      // frameRotA = qA0⁻¹ ⊗ qJoint；frameRotB = qB0⁻¹ ⊗ qJoint
      qMulInto(this.bindQuatInv[a4], this.bindQuatInv[a4 + 1], this.bindQuatInv[a4 + 2],
        this.bindQuatInv[a4 + 3], qj[0], qj[1], qj[2], qj[3], this.frameRotA, j4);
      qMulInto(this.bindQuatInv[b4], this.bindQuatInv[b4 + 1], this.bindQuatInv[b4 + 2],
        this.bindQuatInv[b4 + 3], qj[0], qj[1], qj[2], qj[3], this.frameRotB, j4);
      this.stats.joints++;
    }
    this._rebuildJointLimits();
  }

  /** 限位写入（含「全零旋转 = 无限制」兼容开关；改开关后重跑） */
  _rebuildJointLimits() {
    const free = this.options.freeZeroRotation;
    const loose = Math.PI - 1e-4;
    let active = 0;
    for (let j = 0; j < this.jointCount; j++) {
      if (!this.jointValid[j]) continue;
      const j3 = j * 3;
      let rotFree = 1;
      let spring = 0;
      for (let k = 0; k < 3; k++) {
        let min = this.rawRotMin[j3 + k];
        let max = this.rawRotMax[j3 + k];
        if (free && min === 0 && max === 0) {
          min = -loose;
          max = loose;
        }
        this.rotMin[j3 + k] = min;
        this.rotMax[j3 + k] = max;
        if (!(min <= -loose && max >= loose)) rotFree = 0;
        this.moveMin[j3 + k] = this.rawMoveMin[j3 + k];
        this.moveMax[j3 + k] = this.rawMoveMax[j3 + k];
        if (this.springMove[j3 + k] > 0 || this.springRot[j3 + k] > 0) spring = 1;
      }
      this.rotFree[j] = rotFree;
      this.hasSpring[j] = spring;
      // 移动限位永远要做（绝大多数关节是 0/0，也就是锚点必须重合）
      this.moveFree[j] = 0;
      if (!rotFree || spring) active++;
    }
    this.stats.activeJoints = active;
    this._buildTranslationFree();
  }

  /**
   * 平移自由度：被「min == max（通常是 0）」的关节连着的刚体，其相对平移完全被锁死。
   * 碰撞求解据此决定「平移修正」是否值得做（锁死时只做角响应）。
   */
  _buildTranslationFree() {
    const n = this.bodyCount;
    const free = this.translationFree || new Uint8Array(n);
    free.fill(1);
    const anchorJoint = this.bodyAnchorJoint || new Int32Array(n).fill(-1);
    anchorJoint.fill(-1);
    for (let j = 0; j < this.jointCount; j++) {
      if (!this.jointValid[j]) continue;
      const a = this.jointA[j];
      const b = this.jointB[j];
      if (anchorJoint[b] < 0) anchorJoint[b] = j;      // 优先后者（子侧）作为旋转支点
      if (anchorJoint[a] < 0) anchorJoint[a] = j;
      const j3 = j * 3;
      let locked = 1;
      for (let k = 0; k < 3; k++) {
        if (this.moveMin[j3 + k] !== this.moveMax[j3 + k]) {
          locked = 0;
          break;
        }
      }
      if (!locked) continue;
      free[a] = 0;
      free[b] = 0;
    }
    this.translationFree = free;
    this.bodyAnchorJoint = anchorJoint;
  }

  // ── 骨骼写回表 / 连通分量 ─────────────────────────────────────────

  _buildWriteList() {
    const n = this.bodyCount;
    const boneCount = this.binding.boneCount;
    const bodyForBone = new Int32Array(boneCount).fill(-1);
    let duplicate = 0;
    for (let i = 0; i < n; i++) {
      const bone = this.boneIndex[i];
      if (bone < 0) continue;
      const mode = this.mode[i];
      if (mode === PHYSICS_MODE.FOLLOW_BONE) continue;
      if (!this.isDynamic[i]) continue;
      if (bodyForBone[bone] >= 0) {
        duplicate++;
        continue;
      }
      bodyForBone[bone] = i;
      this.writeMode[i] = mode === PHYSICS_MODE.PHYSICS_WITH_BONE ? 2 : 1;
    }
    // 链式降级：type0 → type2 → type2 … 的第二个 type2 起降级成 type1
    for (let pass = 0; pass < 4; pass++) {
      let changed = 0;
      for (let j = 0; j < this.jointCount; j++) {
        if (!this.jointValid[j]) continue;
        const a = this.jointA[j];
        const b = this.jointB[j];
        if (this.writeMode[b] !== 2) continue;
        if (this.mode[a] === PHYSICS_MODE.FOLLOW_BONE) continue;
        if (this.writeMode[a] === 0) continue;
        const boneA = this.boneIndex[a];
        const boneB = this.boneIndex[b];
        if (boneA < 0 || boneB < 0) continue;
        if (this.binding.parent[boneB] !== boneA) continue;
        this.writeMode[b] = 1;
        changed++;
      }
      if (changed === 0) break;
    }
    let writeCount = 0;
    for (let i = 0; i < n; i++) if (this.writeMode[i] !== 0) writeCount++;
    this.writeBodies = new Int32Array(writeCount);
    this.writeBones = new Int32Array(writeCount);
    this.writeCount = 0;
    for (let bone = 0; bone < boneCount; bone++) {
      const i = bodyForBone[bone];
      if (i < 0) continue;
      this.writeBodies[this.writeCount] = i;
      this.writeBones[this.writeCount] = bone;
      this.writeCount++;
    }
    this.bodyForBone = bodyForBone;
    this.stats.duplicateBoneBodies = duplicate;
  }

  _buildComponents() {
    const n = this.bodyCount;
    const uf = new Int32Array(n);
    for (let i = 0; i < n; i++) uf[i] = i;
    const find = (i) => {
      let x = i;
      while (uf[x] !== x) {
        uf[x] = uf[uf[x]];
        x = uf[x];
      }
      return x;
    };
    for (let j = 0; j < this.jointCount; j++) {
      if (!this.jointValid[j]) continue;
      const ra = find(this.jointA[j]);
      const rb = find(this.jointB[j]);
      if (ra !== rb) uf[rb] = ra;
    }
    const map = new Int32Array(n).fill(-1);
    let comps = 0;
    for (let i = 0; i < n; i++) {
      const root = find(i);
      if (map[root] < 0) map[root] = comps++;
      this.comp[i] = map[root];
    }
    this.compCount = comps;
    this.compMotion = new Float64Array(comps);
  }

  /**
   * 关节相邻表：**被关节连接的两个刚体之间不做碰撞**。
   * MMD/Bullet 添加约束时用的是 `addConstraint(c, true)`（`disableCollisionsBetweenLinkedBodies`），
   * 所以相邻刚体在绑定姿势下的重叠是设计使然（同一根头发的两段本来就重叠），不能当穿透处理。
   */
  _buildJointAdjacency() {
    const n = this.bodyCount;
    const deg = new Int32Array(n);
    let edges = 0;
    for (let j = 0; j < this.jointCount; j++) {
      if (!this.jointValid[j]) continue;
      deg[this.jointA[j]]++;
      deg[this.jointB[j]]++;
      edges += 2;
    }
    // 「同心/贴合」刚体对：MMD 的约束 hack（胸先/尻先 这类两球同心夹骨头）在绑定姿势下
    // 中心几乎重合，碰撞法线退化、只会每帧互推。绑定姿势里中心距离 < 0.2 的单位一律不做碰撞。
    const near = this.options.coincidentDistance;
    const extra = [];
    if (near > 0) {
      for (let a = 0; a < n; a++) {
        const a3 = a * 3;
        for (let b = a + 1; b < n; b++) {
          const b3 = b * 3;
          const dx = this.bindPos[b3] - this.bindPos[a3];
          const dy = this.bindPos[b3 + 1] - this.bindPos[a3 + 1];
          const dz = this.bindPos[b3 + 2] - this.bindPos[a3 + 2];
          if (dx * dx + dy * dy + dz * dz < near * near) {
            deg[a]++;
            deg[b]++;
            edges += 2;
            extra.push(a, b);
          }
        }
      }
    }
    const offset = new Int32Array(n + 1);
    for (let i = 0; i < n; i++) offset[i + 1] = offset[i] + deg[i];
    const list = new Int32Array(edges);
    const cursor = new Int32Array(n);
    for (let i = 0; i < n; i++) cursor[i] = offset[i];
    for (let j = 0; j < this.jointCount; j++) {
      if (!this.jointValid[j]) continue;
      const a = this.jointA[j];
      const b = this.jointB[j];
      list[cursor[a]++] = b;
      list[cursor[b]++] = a;
    }
    for (let k = 0; k < extra.length; k += 2) {
      const a = extra[k];
      const b = extra[k + 1];
      list[cursor[a]++] = b;
      list[cursor[b]++] = a;
    }
    this.excludeDeg = deg;
    this.excludeOffset = offset;
    this.excludeList = list;
  }

  /** a、b 是否被排除碰撞（关节直接相连，或绑定姿势里几乎贴合） */
  _isExcludedPair(a, b) {
    const off = this.excludeOffset[a];
    const end = off + this.excludeDeg[a];
    const list = this.excludeList;
    for (let k = off; k < end; k++) if (list[k] === b) return true;
    return false;
  }

  _ensureContactBuffers() {
    const cap = Math.max(0, this.options.maxContacts);
    this.pairA = new Int32Array(cap);
    this.pairB = new Int32Array(cap);
    this.contactA = new Int32Array(cap);
    this.contactB = new Int32Array(cap);
    this.contactN = new Float64Array(cap * 3);
    this.pairCount = 0;
    this.contactCount = 0;
  }

  // ── 广相（每帧一次，候选对缓存）────────────────────────────────────

  _broadPhase() {
    const n = this.bodyCount;
    const cap = this.pairA.length;
    let count = 0;
    const pos = this.pos;
    const radius = this.radius;
    const selfCollisions = this.options.selfCollisions;
    for (let a = 0; a < n; a++) {
      const a3 = a * 3;
      const ax = pos[a3];
      const ay = pos[a3 + 1];
      const az = pos[a3 + 2];
      const ra = radius[a];
      const aDyn = this.isDynamic[a] === 1;
      const aAwake = aDyn && this.sleeping[a] === 0;
      for (let b = a + 1; b < n; b++) {
        const bDyn = this.isDynamic[b] === 1;
        const bAwake = bDyn && this.sleeping[b] === 0;
        // 双方都不活跃（静态 / 睡眠）→ 不用做碰撞；睡眠链因此完全冻结
        if (!aAwake && !bAwake) continue;
        if (!selfCollisions && aDyn && bDyn) continue;
        // 组/掩码：置位表示「不碰撞」
        if ((this.mask[a] & (1 << this.group[b])) !== 0) continue;
        if ((this.mask[b] & (1 << this.group[a])) !== 0) continue;
        // 关节相连的刚体不碰撞（Bullet 的 disableCollisionsBetweenLinkedBodies）
        if (this._isExcludedPair(a, b)) continue;
        const b3 = b * 3;
        const dx = pos[b3] - ax;
        const dy = pos[b3 + 1] - ay;
        const dz = pos[b3 + 2] - az;
        const rr = ra + radius[b];
        const d2 = dx * dx + dy * dy + dz * dz;
        if (d2 > rr * rr) continue;
        // 同心刚体（MMD 里「胸先/尻先」这类约束 hack 用两个同心球夹住骨骼）：
        // 法线退化，Bullet 的球-球接触法线是零向量 → 不产生冲量。这里直接跳过，
        // 否则它们会被当成“穿透 1.0”每帧互推，整条链永远睡不着。
        if (d2 < 1e-4) continue;
        if (count >= cap) break;
        this.pairA[count] = a;
        this.pairB[count] = b;
        count++;
      }
      if (count >= cap) break;
    }
    this.pairCount = count;
    this.stats.contactPairs = count;
  }

  // ── 步进 ───────────────────────────────────────────────────────────

  /**
   * 推进物理。只在该帧真的要跑子步时才读骨骼/写位姿（高刷新率下有的帧直接返回 0）。
   * @param {number} dtSeconds 真实帧间隔（秒）
   * @returns {number} 本帧执行的子步数（0 = 什么都没做）
   */
  step(dtSeconds) {
    if (!this.enabled || this.bodyCount === 0) return 0;
    const dt = num(dtSeconds, 0);
    if (!(dt > 0)) return 0;
    const stepDt = this.fixedStep;
    this._accum += Math.min(dt, MAX_FRAME_DT);
    if (this._accum + 1e-12 < stepDt) return 0;

    this._syncKinematic();
    let steps = 0;
    while (this._accum >= stepDt - 1e-9 && steps < this.options.maxSubSteps) {
      this._substep(stepDt);
      this._accum -= stepDt;
      steps++;
    }
    if (steps >= this.options.maxSubSteps && this._accum > stepDt) {
      this.stats.droppedSeconds += this._accum - stepDt;
      this._accum = stepDt; // 丢积压：宁可慢动作也不「补算爆炸」
    }
    this._applyPose();
    this.stats.frames++;
    this.stats.lastSubsteps = steps;
    return steps;
  }

  /** 读骨骼 → 运动学刚体；按「组件是否有运动」唤醒睡眠刚体 */
  _syncKinematic() {
    const n = this.bodyCount;
    const o = this.options;
    // 先清掉上一帧的骨骼覆盖：FK 要按「纯动画」算，模式 2 的骨骼位置才有意义
    this.pose.flags.fill(0);
    this.pose.count = 0;
    if (this.binding.ensurePose) this.binding.ensurePose();
    const wp = this.binding.worldPos;
    const wq = this.binding.worldQuat;
    const dt = Math.max(this.fixedStep, 1e-6);
    const pos = this.pos;
    const quat = this.quat;
    const oldPos = this.prevPos;
    const oldQuat = this.prevQuat;
    const s = this._q;
    this.compMotion.fill(0);
    let kinematic = 0;
    for (let i = 0; i < n; i++) {
      const bone = this.boneIndex[i];
      const i3 = i * 3;
      const i4 = i * 4;
      if (this.mode[i] === PHYSICS_MODE.FOLLOW_BONE) {
        if (bone < 0) {
          // 没绑骨骼的静态刚体：留在绑定姿势
          pos[i3] = this.bindPos[i3];
          pos[i3 + 1] = this.bindPos[i3 + 1];
          pos[i3 + 2] = this.bindPos[i3 + 2];
          quat[i4] = this.bindQuat[i4];
          quat[i4 + 1] = this.bindQuat[i4 + 1];
          quat[i4 + 2] = this.bindQuat[i4 + 2];
          quat[i4 + 3] = this.bindQuat[i4 + 3];
          continue;
        }
        kinematic++;
        oldPos[i3] = pos[i3];
        oldPos[i3 + 1] = pos[i3 + 1];
        oldPos[i3 + 2] = pos[i3 + 2];
        oldQuat[i4] = quat[i4];
        oldQuat[i4 + 1] = quat[i4 + 1];
        oldQuat[i4 + 2] = quat[i4 + 2];
        oldQuat[i4 + 3] = quat[i4 + 3];
        const b3 = bone * 3;
        const b4 = bone * 4;
        const bqx = wq[b4];
        const bqy = wq[b4 + 1];
        const bqz = wq[b4 + 2];
        const bqw = wq[b4 + 3];
        // 刚体世界位姿 = 骨骼世界位姿 · (骨骼绑定⁻¹·刚体绑定)
        qRotateVecInto(bqx, bqy, bqz, bqw, this.boneOffset[i3], this.boneOffset[i3 + 1],
          this.boneOffset[i3 + 2], s, 0);
        pos[i3] = wp[b3] + s[0];
        pos[i3 + 1] = wp[b3 + 1] + s[1];
        pos[i3 + 2] = wp[b3 + 2] + s[2];
        qMulInto(bqx, bqy, bqz, bqw, this.bindQuat[i4], this.bindQuat[i4 + 1],
          this.bindQuat[i4 + 2], this.bindQuat[i4 + 3], quat, i4);
        // 运动学速度（接触响应/唤醒判定用）
        let vx = (pos[i3] - oldPos[i3]) / dt;
        let vy = (pos[i3 + 1] - oldPos[i3 + 1]) / dt;
        let vz = (pos[i3 + 2] - oldPos[i3 + 2]) / dt;
        const speed = Math.hypot(vx, vy, vz);
        const maxV = o.maxLinearVelocity;
        if (speed > maxV) {
          const k = maxV / speed;
          vx *= k;
          vy *= k;
          vz *= k;
        }
        this.vel[i3] = vx;
        this.vel[i3 + 1] = vy;
        this.vel[i3 + 2] = vz;
        qConjugateInto(oldQuat[i4], oldQuat[i4 + 1], oldQuat[i4 + 2], oldQuat[i4 + 3], s, 0);
        qMulInto(quat[i4], quat[i4 + 1], quat[i4 + 2], quat[i4 + 3], s[0], s[1], s[2], s[3], s, 4);
        qToAxisAngle(s[4], s[5], s[6], s[7], this._axis);
        const maxW = o.maxAngularVelocity;
        let wx = this._axis[0] * this._axis[3] / dt;
        let wy = this._axis[1] * this._axis[3] / dt;
        let wz = this._axis[2] * this._axis[3] / dt;
        const wSpeed = Math.hypot(wx, wy, wz);
        if (wSpeed > maxW) {
          const k = maxW / wSpeed;
          wx *= k;
          wy *= k;
          wz *= k;
        }
        this.angVel[i3] = wx;
        this.angVel[i3 + 1] = wy;
        this.angVel[i3 + 2] = wz;
        if (speed > o.wakeLinearVelocity || wSpeed > o.wakeAngularVelocity) {
          this.compMotion[this.comp[i]] = 1;
        }
      }
    }
    this.stats.kinematic = kinematic;
    if (o.sleep) {
      for (let i = 0; i < n; i++) {
        if (!this.isDynamic[i] || !this.sleeping[i]) continue;
        if (this.compMotion[this.comp[i]] > 0) this._wake(i);
      }
    }
    this._broadPhase();
  }

  _wake(i) {
    if (!this.sleeping[i]) return; // 已经醒着：睡眠计时交给 `_updateSleep` 的速度判定，别在这里清零
    this.sleeping[i] = 0;
    this.sleepTimer[i] = 0;
    // 冻结期间可能被约束挪动过：把速度基准对齐，避免一醒来就“弹”
    const i3 = i * 3;
    const i4 = i * 4;
    this.prevPos[i3] = this.pos[i3];
    this.prevPos[i3 + 1] = this.pos[i3 + 1];
    this.prevPos[i3 + 2] = this.pos[i3 + 2];
    this.prevQuat[i4] = this.quat[i4];
    this.prevQuat[i4 + 1] = this.quat[i4 + 1];
    this.prevQuat[i4 + 2] = this.quat[i4 + 2];
    this.prevQuat[i4 + 3] = this.quat[i4 + 3];
    this.stats.wakes++;
  }

  _substep(dt) {
    this._integrate(dt);
    const iterations = this.options.iterations;
    const collide = this.options.collisions;
    if (!collide || this.pairCount === 0) this.contactCount = 0;
    for (let it = 0; it < iterations; it++) {
      this._solveJoints();
      if (collide && this.pairCount > 0) this._solveContacts(it === 0);
    }
    this._updateVelocities(dt);
    this._dampJoints();
    if (collide && this.contactCount > 0) this._solveContactVelocities();
    this._updateSleep();
    this.stats.substeps++;
  }

  // ── 积分 ───────────────────────────────────────────────────────────

  _integrate(dt) {
    const o = this.options;
    const n = this.bodyCount;
    const gx = o.gravityX * dt;
    const gy = o.gravityY * dt;
    const gz = o.gravityZ * dt;
    const maxV = o.maxLinearVelocity;
    const maxW = o.maxAngularVelocity;
    const maxPos = o.maxPosition;
    let clamped = 0;
    for (let i = 0; i < n; i++) {
      if (!this.isDynamic[i] || this.sleeping[i]) continue;
      const i3 = i * 3;
      const i4 = i * 4;
      // 1) 速度：重力 + 阻尼
      let vx = (this.vel[i3] + gx) * this.linDamp[i];
      let vy = (this.vel[i3 + 1] + gy) * this.linDamp[i];
      let vz = (this.vel[i3 + 2] + gz) * this.linDamp[i];
      const speed = Math.hypot(vx, vy, vz);
      if (!Number.isFinite(speed)) {
        this._recoverBody(i);
        this.stats.nonFinite++;
        continue;
      }
      if (speed > maxV) {
        const k = maxV / speed;
        vx *= k;
        vy *= k;
        vz *= k;
        clamped++;
      }
      this.vel[i3] = vx;
      this.vel[i3 + 1] = vy;
      this.vel[i3 + 2] = vz;
      // 2) 位置
      this.prevPos[i3] = this.pos[i3];
      this.prevPos[i3 + 1] = this.pos[i3 + 1];
      this.prevPos[i3 + 2] = this.pos[i3 + 2];
      this.pos[i3] += vx * dt;
      this.pos[i3 + 1] += vy * dt;
      this.pos[i3 + 2] += vz * dt;
      // 3) 朝向：q' = normalize(q + ½·dt·(ω⊗q))
      let wx = this.angVel[i3] * this.angDamp[i];
      let wy = this.angVel[i3 + 1] * this.angDamp[i];
      let wz = this.angVel[i3 + 2] * this.angDamp[i];
      const wSpeed = Math.hypot(wx, wy, wz);
      if (wSpeed > maxW) {
        const k = maxW / wSpeed;
        wx *= k;
        wy *= k;
        wz *= k;
        clamped++;
      }
      this.angVel[i3] = wx;
      this.angVel[i3 + 1] = wy;
      this.angVel[i3 + 2] = wz;
      this.prevQuat[i4] = this.quat[i4];
      this.prevQuat[i4 + 1] = this.quat[i4 + 1];
      this.prevQuat[i4 + 2] = this.quat[i4 + 2];
      this.prevQuat[i4 + 3] = this.quat[i4 + 3];
      const qx = this.quat[i4];
      const qy = this.quat[i4 + 1];
      const qz = this.quat[i4 + 2];
      const qw = this.quat[i4 + 3];
      const dx = 0.5 * dt * (wx * qw + wy * qz - wz * qy);
      const dy = 0.5 * dt * (-wx * qz + wy * qw + wz * qx);
      const dz = 0.5 * dt * (wx * qy - wy * qx + wz * qw);
      const dw = 0.5 * dt * (-(wx * qx + wy * qy + wz * qz));
      qNormalizeInto(qx + dx, qy + dy, qz + dz, qw + dw, this.quat, i4);
      // 4) 兜底：非有限 / 越界 → 复位
      const px = this.pos[i3];
      const py = this.pos[i3 + 1];
      const pz = this.pos[i3 + 2];
      if (!Number.isFinite(px) || !Number.isFinite(py) || !Number.isFinite(pz)
        || !Number.isFinite(this.quat[i4]) || !Number.isFinite(this.quat[i4 + 3])
        || Math.abs(px) > maxPos || Math.abs(py) > maxPos || Math.abs(pz) > maxPos) {
        this._recoverBody(i);
        this.stats.nonFinite++;
        clamped++;
      }
    }
    this.stats.clamped += clamped;
  }

  _recoverBody(i) {
    const i3 = i * 3;
    const i4 = i * 4;
    this.pos[i3] = this.bindPos[i3];
    this.pos[i3 + 1] = this.bindPos[i3 + 1];
    this.pos[i3 + 2] = this.bindPos[i3 + 2];
    this.prevPos[i3] = this.pos[i3];
    this.prevPos[i3 + 1] = this.pos[i3 + 1];
    this.prevPos[i3 + 2] = this.pos[i3 + 2];
    this.quat[i4] = this.bindQuat[i4];
    this.quat[i4 + 1] = this.bindQuat[i4 + 1];
    this.quat[i4 + 2] = this.bindQuat[i4 + 2];
    this.quat[i4 + 3] = this.bindQuat[i4 + 3];
    this.prevQuat[i4] = this.quat[i4];
    this.prevQuat[i4 + 1] = this.quat[i4 + 1];
    this.prevQuat[i4 + 2] = this.quat[i4 + 2];
    this.prevQuat[i4 + 3] = this.quat[i4 + 3];
    this.vel[i3] = 0;
    this.vel[i3 + 1] = 0;
    this.vel[i3 + 2] = 0;
    this.angVel[i3] = 0;
    this.angVel[i3 + 1] = 0;
    this.angVel[i3 + 2] = 0;
    this.sleeping[i] = 0;
    this.sleepTimer[i] = 0;
  }

  // ── 关节约束（锚点重合 + 6DOF 限位 + 弹簧）──────────────────────────

  _solveJoints() {
    const o = this.options;
    const posStiff = o.positionStiffness;
    const angStiff = o.angularStiffness;
    const maxLin = o.maxLinearCorrection;
    const maxAng = o.maxAngularCorrection;
    const s = this._j;
    const q = this._q;
    const eul = this._eul;
    const anchorS = this._v;
    for (let j = 0; j < this.jointCount; j++) {
      if (!this.jointValid[j]) continue;
      const a = this.jointA[j];
      const b = this.jointB[j];
      const imA = this.invMass[a];
      const imB = this.invMass[b];
      const activeA = imA > 0 && this.sleeping[a] === 0;
      const activeB = imB > 0 && this.sleeping[b] === 0;
      if (!activeA && !activeB) continue;
      // 睡眠刚体这一轮当“不动”（等效 invMass = 0）：只有修正量足够大才叫醒它，
      // 否则一条链里只要有一个刚体醒着，就会把整条链每帧反复叫醒（永远睡不着）。
      const imAe = activeA ? imA : 0;
      const imBe = activeB ? imB : 0;
      const sumM = imAe + imBe;
      if (sumM <= 0) continue;
      const a3 = a * 3;
      const b3 = b * 3;
      const a4 = a * 4;
      const b4 = b * 4;
      const j3 = j * 3;
      const j4 = j * 4;
      // 锚点世界位置
      qRotateVecInto(this.quat[a4], this.quat[a4 + 1], this.quat[a4 + 2], this.quat[a4 + 3],
        this.anchorA[j3], this.anchorA[j3 + 1], this.anchorA[j3 + 2], anchorS, 0);
      const anchorAx = this.pos[a3] + anchorS[0];
      const anchorAy = this.pos[a3 + 1] + anchorS[1];
      const anchorAz = this.pos[a3 + 2] + anchorS[2];
      qRotateVecInto(this.quat[b4], this.quat[b4 + 1], this.quat[b4 + 2], this.quat[b4 + 3],
        this.anchorB[j3], this.anchorB[j3 + 1], this.anchorB[j3 + 2], anchorS, 0);
      const anchorBx = this.pos[b3] + anchorS[0];
      const anchorBy = this.pos[b3 + 1] + anchorS[1];
      const anchorBz = this.pos[b3 + 2] + anchorS[2];
      // 关节系世界旋转：qJointWorld = qA ⊗ frameRotA
      qMulInto(this.quat[a4], this.quat[a4 + 1], this.quat[a4 + 2], this.quat[a4 + 3],
        this.frameRotA[j4], this.frameRotA[j4 + 1], this.frameRotA[j4 + 2],
        this.frameRotA[j4 + 3], s, 0);
      const jqx = s[0];
      const jqy = s[1];
      const jqz = s[2];
      const jqw = s[3];
      // 位移误差（关节系）= R(qJointWorld)⁻¹·(anchorB − anchorA)
      qConjugateInto(jqx, jqy, jqz, jqw, q, 0);
      qRotateVecInto(q[0], q[1], q[2], q[3], anchorBx - anchorAx, anchorBy - anchorAy,
        anchorBz - anchorAz, q, 4);
      const ex = q[4];
      const ey = q[5];
      const ez = q[6];
      // 限位 + 弹簧（逐轴；0/0 = 锁死）
      const cx = clampNum(ex, this.moveMin[j3], this.moveMax[j3]);
      const cy = clampNum(ey, this.moveMin[j3 + 1], this.moveMax[j3 + 1]);
      const cz = clampNum(ez, this.moveMin[j3 + 2], this.moveMax[j3 + 2]);
      const k0 = this.springAlphaMove[j3];
      const k1 = this.springAlphaMove[j3 + 1];
      const k2 = this.springAlphaMove[j3 + 2];
      const tx = (cx === ex && k0 > 0) ? ex * (1 - k0) : cx;
      const ty = (cy === ey && k1 > 0) ? ey * (1 - k1) : cy;
      const tz = (cz === ez && k2 > 0) ? ez * (1 - k2) : cz;
      let dx = tx - ex;
      let dy = ty - ey;
      let dz = tz - ez;
      const dLen = Math.hypot(dx, dy, dz);
      if (dLen > 1e-9) {
        if (dLen > maxLin) {
          const k = maxLin / dLen;
          dx *= k;
          dy *= k;
          dz *= k;
        }
        qRotateVecInto(jqx, jqy, jqz, jqw, dx, dy, dz, q, 4);
        const wA = imAe / sumM;
        const wB = imBe / sumM;
        this.pos[a3] -= q[4] * wA * posStiff;
        this.pos[a3 + 1] -= q[5] * wA * posStiff;
        this.pos[a3 + 2] -= q[6] * wA * posStiff;
        this.pos[b3] += q[4] * wB * posStiff;
        this.pos[b3 + 1] += q[5] * wB * posStiff;
        this.pos[b3 + 2] += q[6] * wB * posStiff;
        if (dLen > o.wakeCorrection) {
          if (imA > 0 && !activeA) this._wake(a);
          if (imB > 0 && !activeB) this._wake(b);
        }
      }
      // 角度误差（关节系）
      if (this.rotFree[j]) continue;
      qConjugateInto(jqx, jqy, jqz, jqw, q, 0);
      qMulInto(this.quat[b4], this.quat[b4 + 1], this.quat[b4 + 2], this.quat[b4 + 3],
        this.frameRotB[j4], this.frameRotB[j4 + 1], this.frameRotB[j4 + 2],
        this.frameRotB[j4 + 3], q, 4);
      qMulInto(q[0], q[1], q[2], q[3], q[4], q[5], q[6], q[7], q, 8);
      eulerFromQuatInto(q[8], q[9], q[10], q[11], eul);
      const rcx = clampNum(eul[0], this.rotMin[j3], this.rotMax[j3]);
      const rcy = clampNum(eul[1], this.rotMin[j3 + 1], this.rotMax[j3 + 1]);
      const rcz = clampNum(eul[2], this.rotMin[j3 + 2], this.rotMax[j3 + 2]);
      const rk0 = this.springAlphaRot[j3];
      const rk1 = this.springAlphaRot[j3 + 1];
      const rk2 = this.springAlphaRot[j3 + 2];
      const rtx = (rcx === eul[0] && rk0 > 0) ? eul[0] * (1 - rk0) : rcx;
      const rty = (rcy === eul[1] && rk1 > 0) ? eul[1] * (1 - rk1) : rcy;
      const rtz = (rcz === eul[2] && rk2 > 0) ? eul[2] * (1 - rk2) : rcz;
      const dxA = clampNum(rtx - eul[0], -maxAng, maxAng);
      const dyA = clampNum(rty - eul[1], -maxAng, maxAng);
      const dzA = clampNum(rtz - eul[2], -maxAng, maxAng);
      if (Math.abs(dxA) + Math.abs(dyA) + Math.abs(dzA) < 1e-7) continue;
      // 修正旋转（关节系）→ 世界系：qCorrWorld = qJointWorld ⊗ qCorrLocal ⊗ qJointWorld⁻¹
      qFromEulerInto(dxA, dyA, dzA, q, 0);
      qMulInto(jqx, jqy, jqz, jqw, q[0], q[1], q[2], q[3], q, 4);
      qConjugateInto(jqx, jqy, jqz, jqw, q, 8);
      qMulInto(q[4], q[5], q[6], q[7], q[8], q[9], q[10], q[11], q, 12);
      const iiA = activeA ? this.invInertia[a] : 0;
      const iiB = activeB ? this.invInertia[b] : 0;
      const sumI = iiA + iiB;
      if (!(sumI > 0)) continue;
      const wA = iiA / sumI;
      const wB = iiB / sumI;
      const angleTotal = Math.abs(dxA) + Math.abs(dyA) + Math.abs(dzA);
      if (wB > 0) {
        this._rotateBodyAbout(b, anchorBx, anchorBy, anchorBz, q[12], q[13], q[14], q[15],
          wB * angStiff);
      }
      if (wA > 0) {
        qConjugateInto(q[12], q[13], q[14], q[15], q, 16);
        this._rotateBodyAbout(a, anchorAx, anchorAy, anchorAz, q[16], q[17], q[18], q[19],
          wA * angStiff);
      }
      if (angleTotal > o.wakeCorrection) {
        if (imA > 0 && !activeA) this._wake(a);
        if (imB > 0 && !activeB) this._wake(b);
      }
    }
  }

  /** 让刚体 `i` 绕世界点 (ax,ay,az) 旋转 `q·t`（角度按 t 缩放） */
  _rotateBodyAbout(i, ax, ay, az, qx, qy, qz, qw, t) {
    if (!(t > 0)) return;
    const s = this._rot;
    const i3 = i * 3;
    const i4 = i * 4;
    qScaleInto(qx, qy, qz, qw, t, s, 0);
    qMulInto(s[0], s[1], s[2], s[3], this.quat[i4], this.quat[i4 + 1], this.quat[i4 + 2],
      this.quat[i4 + 3], s, 4);
    qNormalizeInto(s[4], s[5], s[6], s[7], this.quat, i4);
    // 位置：p' = a + R(qScale)·(p − a)
    qRotateVecInto(s[0], s[1], s[2], s[3], this.pos[i3] - ax, this.pos[i3 + 1] - ay,
      this.pos[i3 + 2] - az, s, 4);
    this.pos[i3] = ax + s[4];
    this.pos[i3 + 1] = ay + s[5];
    this.pos[i3 + 2] = az + s[6];
  }

  /** 刚体沿世界方向 (nx,ny,nz) 的支撑距离（球/胶囊/盒的解析支撑点） */
  _supportAlong(i, nx, ny, nz) {
    const i3 = i * 3;
    const i4 = i * 4;
    const s = this._axis;
    const shape = this.shape[i];
    if (shape === RIGID_SHAPE.SPHERE) return this.size[i3];
    if (shape === RIGID_SHAPE.CAPSULE) {
      qRotateVecInto(this.quat[i4], this.quat[i4 + 1], this.quat[i4 + 2], this.quat[i4 + 3],
        0, 1, 0, s, 0);
      const along = Math.abs(s[0] * nx + s[1] * ny + s[2] * nz);
      return along * this.size[i3 + 1] * 0.5 + this.size[i3];
    }
    // OBB：三个局部轴（旋转矩阵的列）上的投影绝对值和
    let sum = 0;
    qRotateVecInto(this.quat[i4], this.quat[i4 + 1], this.quat[i4 + 2], this.quat[i4 + 3],
      1, 0, 0, s, 0);
    sum += Math.abs(s[0] * nx + s[1] * ny + s[2] * nz) * this.size[i3];
    qRotateVecInto(this.quat[i4], this.quat[i4 + 1], this.quat[i4 + 2], this.quat[i4 + 3],
      0, 1, 0, s, 0);
    sum += Math.abs(s[0] * nx + s[1] * ny + s[2] * nz) * this.size[i3 + 1];
    qRotateVecInto(this.quat[i4], this.quat[i4 + 1], this.quat[i4 + 2], this.quat[i4 + 3],
      0, 0, 1, s, 0);
    sum += Math.abs(s[0] * nx + s[1] * ny + s[2] * nz) * this.size[i3 + 2];
    return sum;
  }

  /**
   * 接触的**角响应**：让刚体绕它的关节锚点旋转，使接触点大致沿 (nx,ny,nz) 移动 `amount`。
   *
   * 为什么必须绕锚点：MMD 的关节移动限位几乎都是 0，刚体的平移完全由关节决定；
   * 如果绕质心转，关节约束下一轮会把平移撤销，剩下的旋转量又和几何不符 → 越转越猛。
   * 绕锚点转则锚点不动、关节约束天然满足，接触点沿切向被推开（这才是 MMD/Bullet 里
   * 「接触冲量产生力矩」的效果）。
   *
   * @returns {number} 1 = 真的转了；0 = 臂长太短 / 方向退化（不可解）
   */
  _pullContactByRotation(i, cpX, cpY, cpZ, nx, ny, nz, amount, maxAngle) {
    if (!(amount > 0)) return 0;
    const i3 = i * 3;
    const i4 = i * 4;
    const j = this.bodyAnchorJoint[i];
    let px = this.pos[i3];
    let py = this.pos[i3 + 1];
    let pz = this.pos[i3 + 2];
    if (j >= 0) {
      // 支点 = 该刚体的关节锚点（世界系）
      const j3 = j * 3;
      const isB = this.jointB[j] === i;
      const s = this._rot;
      qRotateVecInto(this.quat[i4], this.quat[i4 + 1], this.quat[i4 + 2], this.quat[i4 + 3],
        isB ? this.anchorB[j3] : this.anchorA[j3],
        isB ? this.anchorB[j3 + 1] : this.anchorA[j3 + 1],
        isB ? this.anchorB[j3 + 2] : this.anchorA[j3 + 2], s, 0);
      px += s[0];
      py += s[1];
      pz += s[2];
    }
    const rx = cpX - px;
    const ry = cpY - py;
    const rz = cpZ - pz;
    const len = Math.hypot(rx, ry, rz);
    if (!(len > this.options.minContactArm)) return 0;
    // 转轴 = r × n；绕它转 θ 时接触点位移 ≈ θ·|r|（沿 n 的切向分量）
    const ax = ry * nz - rz * ny;
    const ay = rz * nx - rx * nz;
    const az = rx * ny - ry * nx;
    const alen = Math.hypot(ax, ay, az);
    if (!(alen > 1e-6)) return 0;
    const angle = clampNum(amount / len, -maxAngle, maxAngle);
    const half = angle * 0.5;
    const sinH = Math.sin(half);
    const qx = (ax / alen) * sinH;
    const qy = (ay / alen) * sinH;
    const qz = (az / alen) * sinH;
    const qw = Math.cos(half);
    const s = this._rot;
    // 位置：p' = pivot + R(q)·(p − pivot)；朝向：q' = q ⊗ q
    qRotateVecInto(qx, qy, qz, qw, this.pos[i3] - px, this.pos[i3 + 1] - py,
      this.pos[i3 + 2] - pz, s, 0);
    this.pos[i3] = px + s[0];
    this.pos[i3 + 1] = py + s[1];
    this.pos[i3 + 2] = pz + s[2];
    qMulInto(qx, qy, qz, qw, this.quat[i4], this.quat[i4 + 1], this.quat[i4 + 2],
      this.quat[i4 + 3], s, 4);
    qNormalizeInto(s[4], s[5], s[6], s[7], this.quat, i4);
    return 1;
  }

  // ── 碰撞（位置投影）───────────────────────────────────────────────

  _solveContacts(first) {
    if (first) {
      this.contactCount = 0;
      this.stats.maxPenetration = 0;
    }
    const o = this.options;
    const pairs = this.pairCount;
    const s = this._c;
    for (let p = 0; p < pairs; p++) {
      const a = this.pairA[p];
      const b = this.pairB[p];
      const imA = this.invMass[a];
      const imB = this.invMass[b];
      // 双方都“不活跃”（静态或睡眠）→ 这条碰撞不参与求解，否则睡眠链会被每帧推开
      const activeA = imA > 0 && this.sleeping[a] === 0;
      const activeB = imB > 0 && this.sleeping[b] === 0;
      if (!activeA && !activeB) continue;
      if (imA > 0 && !activeA) this._wake(a);
      if (imB > 0 && !activeB) this._wake(b);
      if (!this._contact(a, b, s)) continue;
      const nx = s[0];
      const ny = s[1];
      const nz = s[2];
      const pen = s[3];
      if (!(pen > 1e-6)) continue;
      if (pen > this.stats.maxPenetration) this.stats.maxPenetration = pen;
      // 容差内不修正（Bullet 的 contact margin 等价物）：静止时不会因为浮点微穿透互推
      const over = pen - o.collisionTolerance;
      if (!(over > 0)) continue;
      // 动态-动态用更软的修正，避免两边被关节拉住时“互推抖动”
      const stiff = (imA > 0 && imB > 0) ? o.selfCollisionStiffness : o.contactStiffness;
      const corr = Math.min(over, o.maxPenetration) * stiff;
      const sumM = imA + imB;
      if (sumM <= 0) continue;
      const wA = imA / sumM;
      const wB = imB / sumM;
      const a3 = a * 3;
      const b3 = b * 3;
      // 平移修正：只有「醒着 + 平移没被关节锁死」的刚体才吃
      const transA = activeA && this.translationFree[a] === 1 ? wA : 0;
      const transB = activeB && this.translationFree[b] === 1 ? wB : 0;
      if (transA > 0) {
        this.pos[a3] -= nx * corr * transA;
        this.pos[a3 + 1] -= ny * corr * transA;
        this.pos[a3 + 2] -= nz * corr * transA;
      }
      if (transB > 0) {
        this.pos[b3] += nx * corr * transB;
        this.pos[b3 + 1] += ny * corr * transB;
        this.pos[b3 + 2] += nz * corr * transB;
      }
      // 旋转修正：接触点相对质心有臂长 → 让刚体绕质心转一下。
      // 这是 MMD 里碰撞真正起作用的路径：平移被关节钉死，碰撞靠「绕关节转」化解。
      let rotated = 0;
      // 接触点 ≈ 两个形状沿法线的表面点中点（球/胶囊/盒的支撑点都有解析解）
      const supA = this._supportAlong(a, nx, ny, nz);
      const supB = this._supportAlong(b, -nx, -ny, -nz);
      const cpX = 0.5 * ((this.pos[a3] + nx * supA) + (this.pos[b3] - nx * supB));
      const cpY = 0.5 * ((this.pos[a3 + 1] + ny * supA) + (this.pos[b3 + 1] - ny * supB));
      const cpZ = 0.5 * ((this.pos[a3 + 2] + nz * supA) + (this.pos[b3 + 2] - nz * supB));
      // 平移被关节锁死的刚体：绕**关节锚点**转（锚点不动 → 不会和关节约束对着干）
      const armFactor = o.contactAngularFactor;
      if (armFactor > 0) {
        if (transB === 0 && wB > 0) {
          rotated += this._pullContactByRotation(b, cpX, cpY, cpZ, nx, ny, nz,
            corr * wB * armFactor, o.maxAngularCorrection);
        }
        if (transA === 0 && wA > 0) {
          rotated += this._pullContactByRotation(a, cpX, cpY, cpZ, -nx, -ny, -nz,
            corr * wA * armFactor, o.maxAngularCorrection);
        }
      }
      // 两边都被钉死且接触点就在两者质心上（同心球这类约束 hack）→ 没有任何可解自由度
      if (transA === 0 && transB === 0 && rotated === 0) continue;
      if (corr > o.wakePenetration) {
        if (imA > 0 && !activeA) this._wake(a);
        if (imB > 0 && !activeB) this._wake(b);
      }
      // 缓存接触（速度响应用）
      if (first && this.contactCount < this.contactA.length) {
        const c = this.contactCount++;
        this.contactA[c] = a;
        this.contactB[c] = b;
        this.contactN[c * 3] = nx;
        this.contactN[c * 3 + 1] = ny;
        this.contactN[c * 3 + 2] = nz;
      }
      // 缓存接触（速度响应用）
      if (first && this.contactCount < this.contactA.length) {
        const c = this.contactCount++;
        this.contactA[c] = a;
        this.contactB[c] = b;
        this.contactN[c * 3] = nx;
        this.contactN[c * 3 + 1] = ny;
        this.contactN[c * 3 + 2] = nz;
      }
    }
    if (first) this.stats.contacts = this.contactCount;
  }

  /**
   * 窄相：返回 true 时 `s[0..2]` = 从 A 指向 B 的单位法线，`s[3]` = 穿透深度。
   * 形状：球（中心）、盒（半尺寸 OBB）、胶囊（局部 Y 轴：半径 x、圆柱全高 y）。
   */
  _contact(a, b, s) {
    const shapeA = this.shape[a];
    const shapeB = this.shape[b];
    const SPHERE = RIGID_SHAPE.SPHERE;
    const BOX = RIGID_SHAPE.BOX;
    const CAPSULE = RIGID_SHAPE.CAPSULE;
    if (shapeA === SPHERE) {
      if (shapeB === SPHERE) return this._sphereSphere(a, b, s);
      if (shapeB === CAPSULE) {
        // 球(A) 对胶囊(B)：_sphereCapsule 输出「胶囊→球」，需要 A→B 所以翻转
        if (!this._sphereCapsule(a, b, s)) return false;
        s[0] = -s[0];
        s[1] = -s[1];
        s[2] = -s[2];
        return true;
      }
      // 球(A) 对盒(B)：输出「盒→球」，A→B 需要翻转
      if (!this._sphereBox(a, b, s)) return false;
      s[0] = -s[0];
      s[1] = -s[1];
      s[2] = -s[2];
      return true;
    }
    if (shapeA === CAPSULE) {
      if (shapeB === SPHERE) return this._sphereCapsule(b, a, s); // 输出「胶囊(A)→球(B)」= A→B
      if (shapeB === CAPSULE) return this._capsuleCapsule(a, b, s);
      return this._capsuleBox(a, b, s); // 输出「胶囊(A)→盒(B)」= A→B
    }
    // A 是盒
    if (shapeB === SPHERE) return this._sphereBox(b, a, s); // 输出「盒(A)→球(B)」= A→B
    if (shapeB === CAPSULE) {
      if (!this._capsuleBox(b, a, s)) return false; // 输出「胶囊(B)→盒(A)」= B→A
      s[0] = -s[0];
      s[1] = -s[1];
      s[2] = -s[2];
      return true;
    }
    return this._sphereSphereApprox(a, b, s);
  }

  /** 球对球 */
  _sphereSphere(a, b, s) {
    const a3 = a * 3;
    const b3 = b * 3;
    let dx = this.pos[b3] - this.pos[a3];
    let dy = this.pos[b3 + 1] - this.pos[a3 + 1];
    let dz = this.pos[b3 + 2] - this.pos[a3 + 2];
    const dist = Math.hypot(dx, dy, dz);
    const pen = this.size[a3] + this.size[b3] - dist;
    if (!(pen > 0)) return false;
    if (dist > 1e-6) {
      dx /= dist;
      dy /= dist;
      dz /= dist;
    } else {
      // 两个球/胶囊的最近点重合：法线退化（Bullet 的 btSphereSphere 也是零法线 → 不产生冲量）。
      // MMD 模型里「同心球」是约束技巧（胸先/尻先 这类），不能当穿透处理，否则每帧互推。
      return false;
    }
    s[0] = dx;
    s[1] = dy;
    s[2] = dz;
    s[3] = pen;
    return true;
  }

  /** 球(`sphere`) 对胶囊(`cap`)：输出「胶囊 → 球」的法线 */
  _sphereCapsule(sphere, cap, s) {
    const c3 = cap * 3;
    const c4 = cap * 4;
    const s3 = sphere * 3;
    const half = this.size[c3 + 1] * 0.5;
    qRotateVecInto(this.quat[c4], this.quat[c4 + 1], this.quat[c4 + 2], this.quat[c4 + 3],
      0, 1, 0, s, 8);
    const ax = this.pos[c3] - s[8] * half;
    const ay = this.pos[c3 + 1] - s[9] * half;
    const az = this.pos[c3 + 2] - s[10] * half;
    const dax = s[8] * half * 2;
    const day = s[9] * half * 2;
    const daz = s[10] * half * 2;
    const len2 = dax * dax + day * day + daz * daz;
    let t = 0;
    if (len2 > 1e-12) {
      t = clampNum(((this.pos[s3] - ax) * dax + (this.pos[s3 + 1] - ay) * day
        + (this.pos[s3 + 2] - az) * daz) / len2, 0, 1);
    }
    const px = ax + dax * t;
    const py = ay + day * t;
    const pz = az + daz * t;
    let dx = this.pos[s3] - px;
    let dy = this.pos[s3 + 1] - py;
    let dz = this.pos[s3 + 2] - pz;
    const dist = Math.hypot(dx, dy, dz);
    const pen = this.size[c3] + this.size[s3] - dist;
    if (!(pen > 0)) return false;
    if (dist > 1e-6) {
      dx /= dist;
      dy /= dist;
      dz /= dist;
    } else {
      // 两个球/胶囊的最近点重合：法线退化（Bullet 的 btSphereSphere 也是零法线 → 不产生冲量）。
      // MMD 模型里「同心球」是约束技巧（胸先/尻先 这类），不能当穿透处理，否则每帧互推。
      return false;
    }
    s[0] = dx;
    s[1] = dy;
    s[2] = dz;
    s[3] = pen;
    return true;
  }

  _capsuleCapsule(a, b, s) {
    const a3 = a * 3;
    const b3 = b * 3;
    const a4 = a * 4;
    const b4 = b * 4;
    const halfA = this.size[a3 + 1] * 0.5;
    const halfB = this.size[b3 + 1] * 0.5;
    qRotateVecInto(this.quat[a4], this.quat[a4 + 1], this.quat[a4 + 2], this.quat[a4 + 3],
      0, 1, 0, s, 8);
    qRotateVecInto(this.quat[b4], this.quat[b4 + 1], this.quat[b4 + 2], this.quat[b4 + 3],
      0, 1, 0, s, 12);
    const a0x = this.pos[a3] - s[8] * halfA;
    const a0y = this.pos[a3 + 1] - s[9] * halfA;
    const a0z = this.pos[a3 + 2] - s[10] * halfA;
    const daX = s[8] * halfA * 2;
    const daY = s[9] * halfA * 2;
    const daZ = s[10] * halfA * 2;
    const b0x = this.pos[b3] - s[12] * halfB;
    const b0y = this.pos[b3 + 1] - s[13] * halfB;
    const b0z = this.pos[b3 + 2] - s[14] * halfB;
    const dbX = s[12] * halfB * 2;
    const dbY = s[13] * halfB * 2;
    const dbZ = s[14] * halfB * 2;
    // 线段最近点（Ericson, Real-Time Collision Detection 5.1.9）
    const rx = a0x - b0x;
    const ry = a0y - b0y;
    const rz = a0z - b0z;
    const aDot = daX * daX + daY * daY + daZ * daZ;
    const eDot = dbX * dbX + dbY * dbY + dbZ * dbZ;
    const fDot = dbX * rx + dbY * ry + dbZ * rz;
    let sc = 0;
    let tc = 0;
    if (aDot <= 1e-12 && eDot <= 1e-12) {
      sc = 0;
      tc = 0;
    } else if (aDot <= 1e-12) {
      tc = clampNum(fDot / eDot, 0, 1);
    } else {
      const cDot = daX * rx + daY * ry + daZ * rz;
      if (eDot <= 1e-12) {
        sc = clampNum(-cDot / aDot, 0, 1);
      } else {
        const bDot = daX * dbX + daY * dbY + daZ * dbZ;
        const denom = aDot * eDot - bDot * bDot;
        sc = Math.abs(denom) > 1e-12 ? clampNum((bDot * fDot - cDot * eDot) / denom, 0, 1) : 0;
        tc = (bDot * sc + fDot) / eDot;
        if (tc < 0) {
          tc = 0;
          sc = clampNum(-cDot / aDot, 0, 1);
        } else if (tc > 1) {
          tc = 1;
          sc = clampNum((bDot - cDot) / aDot, 0, 1);
        }
      }
    }
    const cax = a0x + daX * sc;
    const cay = a0y + daY * sc;
    const caz = a0z + daZ * sc;
    const cbx = b0x + dbX * tc;
    const cby = b0y + dbY * tc;
    const cbz = b0z + dbZ * tc;
    let dx = cbx - cax;
    let dy = cby - cay;
    let dz = cbz - caz;
    const dist = Math.hypot(dx, dy, dz);
    const pen = this.size[a3] + this.size[b3] - dist;
    if (!(pen > 0)) return false;
    if (dist > 1e-6) {
      dx /= dist;
      dy /= dist;
      dz /= dist;
    } else {
      // 两个球/胶囊的最近点重合：法线退化（Bullet 的 btSphereSphere 也是零法线 → 不产生冲量）。
      // MMD 模型里「同心球」是约束技巧（胸先/尻先 这类），不能当穿透处理，否则每帧互推。
      return false;
    }
    s[0] = dx;
    s[1] = dy;
    s[2] = dz;
    s[3] = pen;
    return true;
  }

  /** 球(`sphere`) 对盒(`box`)：输出「盒 → 球」的法线 */
  _sphereBox(sphere, box, s) {
    const s3 = sphere * 3;
    const radius = this.size[s3];
    return this._pointBox(this.pos[s3], this.pos[s3 + 1], this.pos[s3 + 2], radius, box, s, 0);
  }

  _capsuleBox(capsule, box, s) {
    // 胶囊近似成 3 个球（两端 + 中点）对 OBB，取最深的一个
    const c3 = capsule * 3;
    const c4 = capsule * 4;
    const half = this.size[c3 + 1] * 0.5;
    const radius = this.size[c3];
    qRotateVecInto(this.quat[c4], this.quat[c4 + 1], this.quat[c4 + 2], this.quat[c4 + 3],
      0, 1, 0, s, 8);
    const best = this._probe;
    best[3] = 0;
    let found = false;
    for (let k = -1; k <= 1; k++) {
      if (half <= 0 && k !== 0) continue;
      const px = this.pos[c3] + s[8] * half * k;
      const py = this.pos[c3 + 1] + s[9] * half * k;
      const pz = this.pos[c3 + 2] + s[10] * half * k;
      if (!this._pointBox(px, py, pz, radius, box, s, 12)) continue;
      if (s[15] > best[3]) {
        best[0] = s[12];
        best[1] = s[13];
        best[2] = s[14];
        best[3] = s[15];
        found = true;
      }
    }
    if (!found) return false;
    // _pointBox 给「盒→点」，胶囊在 A 需要「A→B」= 点→盒
    s[0] = -best[0];
    s[1] = -best[1];
    s[2] = -best[2];
    s[3] = best[3];
    return true;
  }

  /** 点（半径 r）对 OBB：`s[o..o+2]` = 盒→点 的法线，`s[o+3]` = 穿透 */
  _pointBox(px, py, pz, radius, box, s, o) {
    const b3 = box * 3;
    const b4 = box * 4;
    qConjugateInto(this.quat[b4], this.quat[b4 + 1], this.quat[b4 + 2], this.quat[b4 + 3],
      s, o + 4);
    qRotateVecInto(s[o + 4], s[o + 5], s[o + 6], s[o + 7], px - this.pos[b3],
      py - this.pos[b3 + 1], pz - this.pos[b3 + 2], s, o + 8);
    const hx = this.size[b3];
    const hy = this.size[b3 + 1];
    const hz = this.size[b3 + 2];
    const lx = s[o + 8];
    const ly = s[o + 9];
    const lz = s[o + 10];
    const cx = clampNum(lx, -hx, hx);
    const cy = clampNum(ly, -hy, hy);
    const cz = clampNum(lz, -hz, hz);
    const inside = lx === cx && ly === cy && lz === cz;
    let nx;
    let ny;
    let nz;
    let pen;
    if (inside) {
      const dx = hx - Math.abs(lx);
      const dy = hy - Math.abs(ly);
      const dz = hz - Math.abs(lz);
      if (dx <= dy && dx <= dz) {
        nx = lx >= 0 ? 1 : -1;
        ny = 0;
        nz = 0;
        pen = dx + radius;
      } else if (dy <= dz) {
        nx = 0;
        ny = ly >= 0 ? 1 : -1;
        nz = 0;
        pen = dy + radius;
      } else {
        nx = 0;
        ny = 0;
        nz = lz >= 0 ? 1 : -1;
        pen = dz + radius;
      }
    } else {
      const ddx = lx - cx;
      const ddy = ly - cy;
      const ddz = lz - cz;
      const dist = Math.hypot(ddx, ddy, ddz);
      pen = radius - dist;
      if (!(pen > 0)) return false;
      if (dist > 1e-9) {
        nx = ddx / dist;
        ny = ddy / dist;
        nz = ddz / dist;
      } else {
        nx = 0;
        ny = 1;
        nz = 0;
      }
    }
    qRotateVecInto(this.quat[b4], this.quat[b4 + 1], this.quat[b4 + 2], this.quat[b4 + 3],
      nx, ny, nz, s, o);
    s[o + 3] = pen;
    return true;
  }

  /** 盒-盒兜底：用包围球近似（文档里写明） */
  _sphereSphereApprox(a, b, s) {
    const a3 = a * 3;
    const b3 = b * 3;
    let dx = this.pos[b3] - this.pos[a3];
    let dy = this.pos[b3 + 1] - this.pos[a3 + 1];
    let dz = this.pos[b3 + 2] - this.pos[a3 + 2];
    const dist = Math.hypot(dx, dy, dz);
    const pen = this.radius[a] + this.radius[b] - dist;
    if (!(pen > 0)) return false;
    if (dist > 1e-6) {
      dx /= dist;
      dy /= dist;
      dz /= dist;
    } else {
      // 两个球/胶囊的最近点重合：法线退化（Bullet 的 btSphereSphere 也是零法线 → 不产生冲量）。
      // MMD 模型里「同心球」是约束技巧（胸先/尻先 这类），不能当穿透处理，否则每帧互推。
      return false;
    }
    s[0] = dx;
    s[1] = dy;
    s[2] = dz;
    s[3] = pen;
    return true;
  }

  // ── 速度回读 / 阻尼 / 接触速度 / 睡眠 ──────────────────────────────

  _updateVelocities(dt) {
    const o = this.options;
    const n = this.bodyCount;
    const maxV = o.maxLinearVelocity;
    const maxW = o.maxAngularVelocity;
    const invDt = 1 / dt;
    const s = this._v;
    for (let i = 0; i < n; i++) {
      if (!this.isDynamic[i] || this.sleeping[i]) continue;
      const i3 = i * 3;
      const i4 = i * 4;
      let vx = (this.pos[i3] - this.prevPos[i3]) * invDt;
      let vy = (this.pos[i3 + 1] - this.prevPos[i3 + 1]) * invDt;
      let vz = (this.pos[i3 + 2] - this.prevPos[i3 + 2]) * invDt;
      const speed = Math.hypot(vx, vy, vz);
      if (!Number.isFinite(speed)) {
        this._recoverBody(i);
        this.stats.nonFinite++;
        continue;
      }
      if (speed < 1e-4) {
        vx = 0;
        vy = 0;
        vz = 0;
      } else if (speed > maxV) {
        const k = maxV / speed;
        vx *= k;
        vy *= k;
        vz *= k;
      }
      this.vel[i3] = vx;
      this.vel[i3 + 1] = vy;
      this.vel[i3 + 2] = vz;
      // 角速度：dq = q ⊗ qPrev⁻¹
      qConjugateInto(this.prevQuat[i4], this.prevQuat[i4 + 1], this.prevQuat[i4 + 2],
        this.prevQuat[i4 + 3], s, 0);
      qMulInto(this.quat[i4], this.quat[i4 + 1], this.quat[i4 + 2], this.quat[i4 + 3],
        s[0], s[1], s[2], s[3], s, 4);
      qToAxisAngle(s[4], s[5], s[6], s[7], this._axis);
      let wx = this._axis[0] * this._axis[3] * invDt;
      let wy = this._axis[1] * this._axis[3] * invDt;
      let wz = this._axis[2] * this._axis[3] * invDt;
      const wSpeed = Math.hypot(wx, wy, wz);
      if (!Number.isFinite(wSpeed)) {
        wx = 0;
        wy = 0;
        wz = 0;
      } else if (wSpeed < 1e-4) {
        wx = 0;
        wy = 0;
        wz = 0;
      } else if (wSpeed > maxW) {
        const k = maxW / wSpeed;
        wx *= k;
        wy *= k;
        wz *= k;
      }
      this.angVel[i3] = wx;
      this.angVel[i3 + 1] = wy;
      this.angVel[i3 + 2] = wz;
    }
  }

  _dampJoints() {
    const damping = this.options.jointDamping;
    if (!(damping > 0)) return;
    for (let j = 0; j < this.jointCount; j++) {
      if (!this.jointValid[j]) continue;
      const a = this.jointA[j];
      const b = this.jointB[j];
      const a3 = a * 3;
      const b3 = b * 3;
      const iiA = this.invInertia[a];
      const iiB = this.invInertia[b];
      const sumI = iiA + iiB;
      if (sumI > 0) {
        const wA = iiA / sumI;
        const wB = iiB / sumI;
        const rx = (this.angVel[b3] - this.angVel[a3]) * damping;
        const ry = (this.angVel[b3 + 1] - this.angVel[a3 + 1]) * damping;
        const rz = (this.angVel[b3 + 2] - this.angVel[a3 + 2]) * damping;
        if (wB > 0) {
          this.angVel[b3] -= rx * wB;
          this.angVel[b3 + 1] -= ry * wB;
          this.angVel[b3 + 2] -= rz * wB;
        }
        if (wA > 0) {
          this.angVel[a3] += rx * wA;
          this.angVel[a3 + 1] += ry * wA;
          this.angVel[a3 + 2] += rz * wA;
        }
      }
      const imA = this.invMass[a];
      const imB = this.invMass[b];
      const sumM = imA + imB;
      if (sumM <= 0) continue;
      const mA = imA / sumM;
      const mB = imB / sumM;
      const vx = (this.vel[b3] - this.vel[a3]) * damping;
      const vy = (this.vel[b3 + 1] - this.vel[a3 + 1]) * damping;
      const vz = (this.vel[b3 + 2] - this.vel[a3 + 2]) * damping;
      if (mB > 0) {
        this.vel[b3] -= vx * mB;
        this.vel[b3 + 1] -= vy * mB;
        this.vel[b3 + 2] -= vz * mB;
      }
      if (mA > 0) {
        this.vel[a3] += vx * mA;
        this.vel[a3 + 1] += vy * mA;
        this.vel[a3 + 2] += vz * mA;
      }
    }
  }

  _solveContactVelocities() {
    const o = this.options;
    for (let c = 0; c < this.contactCount; c++) {
      const a = this.contactA[c];
      const b = this.contactB[c];
      const a3 = a * 3;
      const b3 = b * 3;
      const nx = this.contactN[c * 3];
      const ny = this.contactN[c * 3 + 1];
      const nz = this.contactN[c * 3 + 2];
      const imA = this.invMass[a];
      const imB = this.invMass[b];
      const sumM = imA + imB;
      if (sumM <= 0) continue;
      let vx = this.vel[b3] - this.vel[a3];
      let vy = this.vel[b3 + 1] - this.vel[a3 + 1];
      let vz = this.vel[b3 + 2] - this.vel[a3 + 2];
      const vn = vx * nx + vy * ny + vz * nz;
      const e = Math.max(this.restitution[a], this.restitution[b]) * o.restitutionScale;
      if (vn < 0) {
        // 弹性：只有明显撞击才反弹（阈值避免静止抖动）
        const target = (-vn > o.restitutionThreshold) ? -e * vn : 0;
        const imp = (target - vn) / sumM;
        this.vel[a3] -= nx * imp * imA;
        this.vel[a3 + 1] -= ny * imp * imA;
        this.vel[a3 + 2] -= nz * imp * imA;
        this.vel[b3] += nx * imp * imB;
        this.vel[b3 + 1] += ny * imp * imB;
        this.vel[b3 + 2] += nz * imp * imB;
        vx = this.vel[b3] - this.vel[a3];
        vy = this.vel[b3 + 1] - this.vel[a3 + 1];
        vz = this.vel[b3 + 2] - this.vel[a3 + 2];
      }
      // 摩擦：切向相对速度按 μ 衰减
      const vn2 = vx * nx + vy * ny + vz * nz;
      const tx = vx - nx * vn2;
      const ty = vy - ny * vn2;
      const tz = vz - nz * vn2;
      const tLen = Math.hypot(tx, ty, tz);
      if (tLen > 1e-6) {
        const mu = Math.sqrt(this.friction[a] * this.friction[b]) * o.frictionScale;
        const k = clampNum(mu, 0, 1);
        const wA = imA / sumM;
        const wB = imB / sumM;
        this.vel[a3] += tx * k * wA;
        this.vel[a3 + 1] += ty * k * wA;
        this.vel[a3 + 2] += tz * k * wA;
        this.vel[b3] -= tx * k * wB;
        this.vel[b3 + 1] -= ty * k * wB;
        this.vel[b3 + 2] -= tz * k * wB;
      }
    }
  }

  _updateSleep() {
    if (!this.options.sleep) return;
    const o = this.options;
    const n = this.bodyCount;
    let sleeping = 0;
    for (let i = 0; i < n; i++) {
      if (!this.isDynamic[i]) continue;
      if (this.sleeping[i]) {
        sleeping++;
        continue;
      }
      const i3 = i * 3;
      const i4 = i * 4;
      const speed = Math.hypot(this.vel[i3], this.vel[i3 + 1], this.vel[i3 + 2]);
      const wSpeed = Math.hypot(this.angVel[i3], this.angVel[i3 + 1], this.angVel[i3 + 2]);
      if (speed < o.sleepLinearVelocity && wSpeed < o.sleepAngularVelocity) {
        const timer = this.sleepTimer[i] + 1;
        this.sleepTimer[i] = timer;
        if (timer >= o.sleepFrames) {
          this.sleeping[i] = 1;
          this.vel[i3] = 0;
          this.vel[i3 + 1] = 0;
          this.vel[i3 + 2] = 0;
          this.angVel[i3] = 0;
          this.angVel[i3 + 1] = 0;
          this.angVel[i3 + 2] = 0;
          this.prevPos[i3] = this.pos[i3];
          this.prevPos[i3 + 1] = this.pos[i3 + 1];
          this.prevPos[i3 + 2] = this.pos[i3 + 2];
          this.prevQuat[i4] = this.quat[i4];
          this.prevQuat[i4 + 1] = this.quat[i4 + 1];
          this.prevQuat[i4 + 2] = this.quat[i4 + 2];
          this.prevQuat[i4 + 3] = this.quat[i4 + 3];
          sleeping++;
        }
      } else {
        this.sleepTimer[i] = 0;
      }
    }
    this.stats.sleeping = sleeping;
  }

  // ── 骨骼写回 ───────────────────────────────────────────────────────

  /**
   * 把刚体位姿写进 `this.pose`（骨骼世界位姿覆盖）。
   * 适配器 `_evaluateBones()` 看到 `pose.flags[bone] === 1` 时直接用这里的世界位姿。
   */
  _applyPose() {
    const pose = this.pose;
    pose.flags.fill(0);
    const count = this.writeCount;
    const s = this._v;
    const wp = this.binding.worldPos;
    let written = 0;
    for (let k = 0; k < count; k++) {
      const i = this.writeBodies[k];
      const bone = this.writeBones[k];
      if (bone < 0 || bone >= this.binding.boneCount) continue;
      const i3 = i * 3;
      const i4 = i * 4;
      const b3 = bone * 3;
      const b4 = bone * 4;
      // boneQuat = bodyQuat ⊗ q0⁻¹
      qMulInto(this.quat[i4], this.quat[i4 + 1], this.quat[i4 + 2], this.quat[i4 + 3],
        this.bindQuatInv[i4], this.bindQuatInv[i4 + 1], this.bindQuatInv[i4 + 2],
        this.bindQuatInv[i4 + 3], pose.quat, b4);
      if (this.writeMode[i] === 1) {
        // 模式 1：boneWorld = (bodyWorld · bodyBind⁻¹) · boneBind
        qRotateVecInto(this.quat[i4], this.quat[i4 + 1], this.quat[i4 + 2], this.quat[i4 + 3],
          this.deltaRef[i3], this.deltaRef[i3 + 1], this.deltaRef[i3 + 2], s, 0);
        pose.pos[b3] = this.pos[i3] + s[0];
        pose.pos[b3 + 1] = this.pos[i3 + 1] + s[1];
        pose.pos[b3 + 2] = this.pos[i3 + 2] + s[2];
      } else {
        // 模式 2：位置用骨骼动画位置（`_syncKinematic` 里 ensurePose 的结果）
        pose.pos[b3] = wp[b3];
        pose.pos[b3 + 1] = wp[b3 + 1];
        pose.pos[b3 + 2] = wp[b3 + 2];
      }
      pose.flags[bone] = 1;
      written++;
    }
    pose.count = written;
    this.stats.bonesWritten = written;
  }

  // ── 控制 ───────────────────────────────────────────────────────────

  setEnabled(enabled) {
    const next = enabled !== false;
    if (next === this.enabled) return this;
    this.enabled = next;
    if (next) {
      this.resyncFromBones();
    } else {
      this.pose.flags.fill(0);
      this.pose.count = 0;
      this._accum = 0;
    }
    return this;
  }

  /** 回到 PMX 绑定姿势（速度清零、解除睡眠） */
  reset() {
    const n = this.bodyCount;
    for (let i = 0; i < n; i++) {
      const i3 = i * 3;
      const i4 = i * 4;
      this.pos[i3] = this.bindPos[i3];
      this.pos[i3 + 1] = this.bindPos[i3 + 1];
      this.pos[i3 + 2] = this.bindPos[i3 + 2];
      this.prevPos[i3] = this.pos[i3];
      this.prevPos[i3 + 1] = this.pos[i3 + 1];
      this.prevPos[i3 + 2] = this.pos[i3 + 2];
      this.quat[i4] = this.bindQuat[i4];
      this.quat[i4 + 1] = this.bindQuat[i4 + 1];
      this.quat[i4 + 2] = this.bindQuat[i4 + 2];
      this.quat[i4 + 3] = this.bindQuat[i4 + 3];
      this.prevQuat[i4] = this.quat[i4];
      this.prevQuat[i4 + 1] = this.quat[i4 + 1];
      this.prevQuat[i4 + 2] = this.quat[i4 + 2];
      this.prevQuat[i4 + 3] = this.quat[i4 + 3];
      this.vel[i3] = 0;
      this.vel[i3 + 1] = 0;
      this.vel[i3 + 2] = 0;
      this.angVel[i3] = 0;
      this.angVel[i3 + 1] = 0;
      this.angVel[i3 + 2] = 0;
      this.sleeping[i] = 0;
      this.sleepTimer[i] = 0;
    }
    this.pose.flags.fill(0);
    this.pose.count = 0;
    this._accum = 0;
    this.contactCount = 0;
    this.stats.sleeping = 0;
    this.stats.resets++;
    return this;
  }

  /** 按当前骨骼动画位姿重置刚体（开启物理时用，避免从绑定姿势“跳”过去） */
  resyncFromBones() {
    if (this.binding.ensurePose) this.binding.ensurePose();
    const wp = this.binding.worldPos;
    const wq = this.binding.worldQuat;
    const s = this._v;
    for (let i = 0; i < this.bodyCount; i++) {
      const i3 = i * 3;
      const i4 = i * 4;
      const bone = this.boneIndex[i];
      if (this.mode[i] !== PHYSICS_MODE.FOLLOW_BONE && this.isDynamic[i] && bone >= 0) {
        const b3 = bone * 3;
        const b4 = bone * 4;
        qRotateVecInto(wq[b4], wq[b4 + 1], wq[b4 + 2], wq[b4 + 3],
          this.boneOffset[i3], this.boneOffset[i3 + 1], this.boneOffset[i3 + 2], s, 0);
        this.pos[i3] = wp[b3] + s[0];
        this.pos[i3 + 1] = wp[b3 + 1] + s[1];
        this.pos[i3 + 2] = wp[b3 + 2] + s[2];
        qMulInto(wq[b4], wq[b4 + 1], wq[b4 + 2], wq[b4 + 3], this.bindQuat[i4],
          this.bindQuat[i4 + 1], this.bindQuat[i4 + 2], this.bindQuat[i4 + 3],
          this.quat, i4);
      }
      this.prevPos[i3] = this.pos[i3];
      this.prevPos[i3 + 1] = this.pos[i3 + 1];
      this.prevPos[i3 + 2] = this.pos[i3 + 2];
      this.prevQuat[i4] = this.quat[i4];
      this.prevQuat[i4 + 1] = this.quat[i4 + 1];
      this.prevQuat[i4 + 2] = this.quat[i4 + 2];
      this.prevQuat[i4 + 3] = this.quat[i4 + 3];
      this.vel[i3] = 0;
      this.vel[i3 + 1] = 0;
      this.vel[i3 + 2] = 0;
      this.angVel[i3] = 0;
      this.angVel[i3 + 1] = 0;
      this.angVel[i3 + 2] = 0;
      this.sleeping[i] = 0;
      this.sleepTimer[i] = 0;
    }
    this.pose.flags.fill(0);
    this.pose.count = 0;
    this._accum = 0;
    this.contactCount = 0;
    return this;
  }

  /**
   * 运行期改选项（热可改字段见 `_sanitizeOptions`；`freeZeroRotation` 会重建关节限位、
   * `fixedStep` 会重建阻尼/弹簧系数）。
   */
  setOptions(patch) {
    if (!patch || typeof patch !== 'object') return this;
    const oldFree = this.options.freeZeroRotation;
    const oldContacts = this.options.maxContacts;
    Object.assign(this.options, patch);
    this._sanitizeOptions();
    if (this.options.freeZeroRotation !== oldFree) this._rebuildJointLimits();
    if (this.options.maxContacts !== oldContacts) this._ensureContactBuffers();
    this._refreshOptionsDerived();
    return this;
  }

  // ── 调试 / 统计 ────────────────────────────────────────────────────

  /** 结构 + 运行状态快照（冷路径；不改状态） */
  getInfo() {
    const o = this.options;
    return {
      enabled: this.enabled,
      bodies: this.bodyCount,
      joints: this.jointCount,
      dynamicBodies: this.stats.dynamic,
      kinematicBodies: this.stats.kinematic,
      staticBodies: this.stats.staticBodies,
      bonesWritten: this.writeCount,
      activeJoints: this.stats.activeJoints,
      zeroRotationJoints: this.countZeroRotationJoints(),
      sleeping: this.stats.sleeping,
      contacts: this.stats.contacts,
      contactPairs: this.stats.contactPairs,
      stepSeconds: this.fixedStep,
      maxSubSteps: o.maxSubSteps,
      iterations: o.iterations,
      gravity: [o.gravityX, o.gravityY, o.gravityZ],
      collisions: o.collisions,
      selfCollisions: o.selfCollisions,
      freeZeroRotation: o.freeZeroRotation,
      sleep: o.sleep,
      stats: { ...this.stats },
    };
  }

  /** 全零旋转限位的关节数（HK416 夹具 = 132） */
  countZeroRotationJoints() {
    let count = 0;
    for (let j = 0; j < this.jointCount; j++) {
      if (this.jointValid[j] && this.zeroRotation[j]) count++;
    }
    return count;
  }

  describeBody(index) {
    const i = intBound(index, 0, this.bodyCount - 1, -1);
    if (i < 0) return null;
    const i3 = i * 3;
    const i4 = i * 4;
    return {
      index: i,
      name: this.bodyNames[i],
      mode: PHYSICS_MODE_NAMES[this.mode[i]] || 'followBone',
      writeMode: this.writeMode[i],
      shape: RIGID_SHAPE_NAMES[this.shape[i]] || 'sphere',
      size: [this.size[i3], this.size[i3 + 1], this.size[i3 + 2]],
      mass: this.mass[i],
      invMass: this.invMass[i],
      radius: this.radius[i],
      group: this.group[i],
      collisionMask: this.mask[i],
      boneIndex: this.boneIndex[i],
      dynamic: this.isDynamic[i] === 1,
      sleeping: this.sleeping[i] === 1,
      position: [this.pos[i3], this.pos[i3 + 1], this.pos[i3 + 2]],
      bindPosition: [this.bindPos[i3], this.bindPos[i3 + 1], this.bindPos[i3 + 2]],
      quaternion: [this.quat[i4], this.quat[i4 + 1], this.quat[i4 + 2], this.quat[i4 + 3]],
    };
  }

  describeJoint(index) {
    const j = intBound(index, 0, this.jointCount - 1, -1);
    if (j < 0) return null;
    const j3 = j * 3;
    return {
      index: j,
      name: this.jointNames[j],
      valid: this.jointValid[j] === 1,
      bodyA: this.jointA[j],
      bodyB: this.jointB[j],
      movementMin: [this.moveMin[j3], this.moveMin[j3 + 1], this.moveMin[j3 + 2]],
      movementMax: [this.moveMax[j3], this.moveMax[j3 + 1], this.moveMax[j3 + 2]],
      rotationMin: [this.rotMin[j3], this.rotMin[j3 + 1], this.rotMin[j3 + 2]],
      rotationMax: [this.rotMax[j3], this.rotMax[j3 + 1], this.rotMax[j3 + 2]],
      springMovement: [this.springMove[j3], this.springMove[j3 + 1], this.springMove[j3 + 2]],
      springRotation: [this.springRot[j3], this.springRot[j3 + 1], this.springRot[j3 + 2]],
      rotationFree: this.rotFree[j] === 1,
      hasSpring: this.hasSpring[j] === 1,
      zeroRotation: this.zeroRotation[j] === 1,
    };
  }

  /** 参与骨骼写回的骨骼索引（只读；截图/诊断页用来判断哪些骨骼被物理接管） */
  getWriteBones() {
    return this.writeBones;
  }

  /** 刚体位置副本（测试用；热路径不要调） */
  getPositions() {
    return this.pos.slice();
  }

  /** 刚体四元数副本（测试用） */
  getQuaternions() {
    return this.quat.slice();
  }

  /** 骨骼世界位姿覆盖的副本（测试/截图页用） */
  getBonePose() {
    return {
      flags: this.pose.flags.slice(),
      pos: this.pose.pos.slice(),
      quat: this.pose.quat.slice(),
    };
  }

  dispose() {
    this.enabled = false;
    this.pose.flags.fill(0);
    this.pose.count = 0;
    this.pairCount = 0;
    this.contactCount = 0;
  }
}

/**
 * 构造求解器（适配器入口）。
 *
 * @param {object[]} rigidBodies
 * @param {object[]} joints
 * @param {object} binding 见 {@link MmdPhysicsSolver}
 * @param {object} [options]
 * @returns {MmdPhysicsSolver}
 */
export function createMmdPhysics(rigidBodies, joints, binding, options = {}) {
  return new MmdPhysicsSolver(rigidBodies, joints, binding, options);
}
