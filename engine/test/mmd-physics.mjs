#!/usr/bin/env node
/**
 * 自研引擎 · MMD（PMX）**M4：刚体 + 关节物理** 无头测试（node，零依赖、无浏览器）
 *
 * 跑法：
 *   cd engine
 *   node test/mmd-physics.mjs
 *
 * 覆盖：
 *   1) 数学自检 —— 四元数/欧拉（XYZ，R = Rz·Ry·Rx）互逆、旋转向量、轴角
 *   2) 参数清洗 —— 质量的负值/NaN、衰减/摩擦/弹性越界、尺寸、限位、弹簧全部夹进硬上界
 *   3) 结构 —— 刚体/关节计数、模式、写骨骼表、type0→type2 链降级、平移自由度、睡眠
 *   4) 静态稳定（核心要求）—— **静止 120 帧内位移 < 1e-6**（无重力精确 0；重力下先收敛再测）；
 *      睡眠刚体完全冻结；关闭物理时 step() 返回 0、位姿不变
 *   5) 摆动后收敛 —— 转动 root 后挂链摆动、能量衰减、最后 120 帧位移 < 1e-4
 *   6) 关节限位 / 弹簧 —— 旋转限位不被突破、移动限位（锚点距离）不被突破、弹簧更快回中
 *   7) 碰撞 —— 运动学球把动力学胶囊推开；组/掩码能关闭碰撞；关节相连的刚体不碰撞
 *   8) 鲁棒性 —— 非有限输入/极端参数下 240 帧无 NaN、越界复位计数、速度上界
 *   9) 固定步长 / 累加器 / maxSubSteps / 零分配（对象身份跨帧不变）
 *  10) 适配器集成（合成 PMX）—— FK → 物理 → 蒙皮 顺序、物理覆盖骨骼、setPhysicsEnabled(false)
 *      逐字节回到 M3 行为、stats.physicsMs、getInfo().caps
 *  11) 真实夹具（只读、**不入库**）—— HK416：150 刚体 / 132 关节 / 132 个 0/0 旋转限位；
 *      静止 120 帧位移 = 0、全睡眠、~0.05 ms/帧；freeZeroRotation 摆动时头发/裙摆被物理驱动；
 *      默认 MMD 语义（0/0 = 锁死）时物理骨与动画骨一致
 *
 * 断言逐条打印；任何一条失败，进程 exit code = 1。
 */
import fs from 'node:fs';
import {
  createMmdPhysics,
  mmdPhysicsMath,
  PHYSICS_BOUNDS,
  DEFAULT_PHYSICS_OPTIONS,
  PHYSICS_MODE,
  RIGID_SHAPE,
  MMD_PHYSICS_STEP,
  MMD_GRAVITY_Y,
  MMD_UNIT_PER_METER,
  MAX_FRAME_DT,
  MMD_PHYSICS_SUPPORT,
} from '../src/anim/mmd-physics.js';
import { PmxAdapter, parsePmx } from '../src/adapters/pmx.js';
import { CAP } from '../src/core/adapter.js';

// ────────────────────────────── 断言小工具（与 test/pmx-skin.mjs 同口径）──────────────────────────────

const results = [];

function fmt(value) {
  if (typeof value === 'string') return JSON.stringify(value);
  if (typeof value === 'number') return String(value);
  if (value === undefined) return 'undefined';
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

function check(label, pass, detail = '') {
  const ok = !!pass;
  results.push({ label, ok });
  console.log(`  ${ok ? '✔' : '✘'} ${label}${ok ? '' : `    → ${detail}`}`);
  return ok;
}

function eq(label, actual, expected) {
  return check(label, Object.is(actual, expected), `期望 ${fmt(expected)}，实际 ${fmt(actual)}`);
}

function near(label, actual, expected, tolerance = 1e-6) {
  const ok = typeof actual === 'number' && Number.isFinite(actual) && Math.abs(actual - expected) <= tolerance;
  return check(label, ok, `期望 ${expected} ±${tolerance}，实际 ${fmt(actual)}`);
}

function within(label, actual, low, high) {
  const ok = typeof actual === 'number' && Number.isFinite(actual) && actual >= low && actual <= high;
  return check(label, ok, `期望 [${low}, ${high}]，实际 ${fmt(actual)}`);
}

function section(title) {
  console.log(`\n${title}`);
}

const len3 = (v) => Math.hypot(v[0], v[1], v[2]);
const sub3 = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const dist3 = (a, b) => len3(sub3(a, b));

/** 两个 Float64Array 的最大绝对差 */
function maxAbsDiff(a, b) {
  let max = 0;
  for (let i = 0; i < a.length; i++) max = Math.max(max, Math.abs(a[i] - b[i]));
  return max;
}

/** 刚体位置副本比较：返回最大位移 */
function maxBodyDisp(a, b) {
  let max = 0;
  for (let i = 0; i < a.length; i += 3) {
    max = Math.max(max, Math.hypot(a[i] - b[i], a[i + 1] - b[i + 1], a[i + 2] - b[i + 2]));
  }
  return max;
}

function allFinite(array) {
  for (let i = 0; i < array.length; i++) if (!Number.isFinite(array[i])) return false;
  return true;
}

// ────────────────────────────── 合成骨架 + 刚体夹具 ──────────────────────────────

/** 5 根骨骼：root → spine → hair1 → hair2 → hair3（都在 Y 轴上，每节 1 单位） */
const RIG_BONES = [
  { name: 'root', pos: [0, 0, 0], parent: -1 },
  { name: 'spine', pos: [0, 1, 0], parent: 0 },
  { name: 'hair1', pos: [0, 2, 0], parent: 1 },
  { name: 'hair2', pos: [0, 3, 0], parent: 2 },
  { name: 'hair3', pos: [0, 4, 0], parent: 3 },
];

/** 用「局部旋转 + 平移」算 FK 的假骨架（与 pmx.js 的约定一致：world = parent · local） */
function makeSkeleton(bones = RIG_BONES) {
  const boneCount = bones.length;
  const parent = Int32Array.from(bones.map((b) => b.parent));
  const bindPos = new Float32Array(boneCount * 3);
  for (let i = 0; i < boneCount; i++) {
    bindPos[i * 3] = bones[i].pos[0];
    bindPos[i * 3 + 1] = bones[i].pos[1];
    bindPos[i * 3 + 2] = bones[i].pos[2];
  }
  const worldPos = new Float32Array(boneCount * 3);
  const worldQuat = new Float32Array(boneCount * 4);
  const localRot = new Float64Array(boneCount * 4);
  const localTrans = new Float64Array(boneCount * 3);
  for (let i = 0; i < boneCount; i++) localRot[i * 4 + 3] = 1;
  function ensurePose() {
    for (let i = 0; i < boneCount; i++) {
      const i3 = i * 3;
      const i4 = i * 4;
      const p = parent[i];
      const qx = localRot[i4];
      const qy = localRot[i4 + 1];
      const qz = localRot[i4 + 2];
      const qw = localRot[i4 + 3];
      if (p < 0) {
        worldQuat[i4] = qx; worldQuat[i4 + 1] = qy; worldQuat[i4 + 2] = qz; worldQuat[i4 + 3] = qw;
        worldPos[i3] = bindPos[i3] + localTrans[i3];
        worldPos[i3 + 1] = bindPos[i3 + 1] + localTrans[i3 + 1];
        worldPos[i3 + 2] = bindPos[i3 + 2] + localTrans[i3 + 2];
      } else {
        const p3 = p * 3;
        const p4 = p * 4;
        // 世界四元数 = 父 ⊗ 局部
        const ax = worldQuat[p4]; const ay = worldQuat[p4 + 1];
        const az = worldQuat[p4 + 2]; const aw = worldQuat[p4 + 3];
        const nx = aw * qx + ax * qw + ay * qz - az * qy;
        const ny = aw * qy - ax * qz + ay * qw + az * qx;
        const nz = aw * qz + ax * qy - ay * qx + az * qw;
        const nw = aw * qw - ax * qx - ay * qy - az * qz;
        worldQuat[i4] = nx; worldQuat[i4 + 1] = ny; worldQuat[i4 + 2] = nz; worldQuat[i4 + 3] = nw;
        const ox = bindPos[i3] - bindPos[p3] + localTrans[i3];
        const oy = bindPos[i3 + 1] - bindPos[p3 + 1] + localTrans[i3 + 1];
        const oz = bindPos[i3 + 2] - bindPos[p3 + 2] + localTrans[i3 + 2];
        const tx = 2 * (ay * oz - az * oy);
        const ty = 2 * (az * ox - ax * oz);
        const tz = 2 * (ax * oy - ay * ox);
        worldPos[i3] = worldPos[p3] + ox + aw * tx + (ay * tz - az * ty);
        worldPos[i3 + 1] = worldPos[p3 + 1] + oy + aw * ty + (az * tx - ax * tz);
        worldPos[i3 + 2] = worldPos[p3 + 2] + oz + aw * tz + (ax * ty - ay * tx);
      }
    }
  }
  ensurePose();
  return { boneCount, parent, bindPos, worldPos, worldQuat, localRot, localTrans, ensurePose };
}

function setLocalRotation(skel, index, quat) {
  skel.localRot[index * 4] = quat[0];
  skel.localRot[index * 4 + 1] = quat[1];
  skel.localRot[index * 4 + 2] = quat[2];
  skel.localRot[index * 4 + 3] = quat[3];
  skel.ensurePose();
}

/** 绕 Z 转 deg 度的四元数 */
function quatZ(deg) {
  const h = (deg * Math.PI) / 360;
  return [0, 0, Math.sin(h), Math.cos(h)];
}

/**
 * 悬挂链夹具：spine 上是运动学锚点球；hair1/2/3 是动力学胶囊（质心在锚点下方 → 稳定悬挂）。
 * @param {{mode?:number, freeRot?:boolean, rotationMin?:number, rotationMax?:number,
 *          movementMin?:number, movementMax?:number, mass?:number, damping?:number,
 *          springRotation?:number}} [options]
 */
function makeChainRig(options = {}) {
  const mode = options.mode === undefined ? PHYSICS_MODE.PHYSICS_WITH_BONE : options.mode;
  const rot = options.freeRot === false ? 0 : 3.0;
  const rotMin = options.rotationMin === undefined ? -rot : options.rotationMin;
  const rotMax = options.rotationMax === undefined ? rot : options.rotationMax;
  const movMin = options.movementMin === undefined ? 0 : options.movementMin;
  const movMax = options.movementMax === undefined ? 0 : options.movementMax;
  const mass = options.mass === undefined ? 1 : options.mass;
  const damping = options.damping === undefined ? 0.5 : options.damping;
  const spring = options.springRotation === undefined ? 0 : options.springRotation;
  const bodies = [
    { name: 'anchor', boneIndex: 1, physicsMode: 0, shape: RIGID_SHAPE.SPHERE, size: [0.2, 0, 0], position: [0, 1, 0], rotation: [0, 0, 0], mass: 1, group: 0, collisionMask: 0, linearDamping: 0, angularDamping: 0 },
    { name: 'hair1', boneIndex: 2, physicsMode: mode, shape: RIGID_SHAPE.CAPSULE, size: [0.04, 1.6, 0], position: [0, 2.9, 0], rotation: [0, 0, 0], mass, group: 1, collisionMask: 0, linearDamping: damping, angularDamping: damping },
    { name: 'hair2', boneIndex: 3, physicsMode: mode, shape: RIGID_SHAPE.CAPSULE, size: [0.04, 1.6, 0], position: [0, 3.9, 0], rotation: [0, 0, 0], mass, group: 1, collisionMask: 0, linearDamping: damping, angularDamping: damping },
    { name: 'hair3', boneIndex: 4, physicsMode: mode, shape: RIGID_SHAPE.CAPSULE, size: [0.04, 1.6, 0], position: [0, 4.9, 0], rotation: [0, 0, 0], mass, group: 1, collisionMask: 0, linearDamping: damping, angularDamping: damping },
  ];
  const j = (name, a, b, pos) => ({
    name, rigidA: a, rigidB: b, type: 0, position: pos, rotation: [0, 0, 0],
    movementMin: [movMin, movMin, movMin], movementMax: [movMax, movMax, movMax],
    rotationMin: [rotMin, rotMin, rotMin], rotationMax: [rotMax, rotMax, rotMax],
    springMovement: [0, 0, 0], springRotation: [spring, spring, spring],
  });
  const joints = [
    j('j1', 0, 1, [0, 2, 0]),
    j('j2', 1, 2, [0, 3, 0]),
    j('j3', 2, 3, [0, 4, 0]),
  ];
  return { bodies, joints, skel: makeSkeleton() };
}

function runFrames(solver, frames, dt = MMD_PHYSICS_STEP) {
  let steps = 0;
  for (let f = 0; f < frames; f++) steps += solver.step(dt);
  return steps;
}

// ────────────────────────────── 1. 数学自检 ──────────────────────────────

function testMath() {
  section('1. 数学：四元数 / 欧拉 / 旋转向量 / 轴角');

  const id = mmdPhysicsMath.quatFromEuler(0, 0, 0);
  eq('欧拉 (0,0,0) → 单位四元数 x', id[0], 0);
  eq('欧拉 (0,0,0) → 单位四元数 w', id[3], 1);

  const q90z = mmdPhysicsMath.quatFromEuler(0, 0, Math.PI / 2);
  const v = mmdPhysicsMath.quatRotate(q90z, [1, 0, 0]);
  near('绕 Z 90° 把 +X 转到 +Y（x）', v[0], 0, 1e-12);
  near('绕 Z 90° 把 +X 转到 +Y（y）', v[1], 1, 1e-12);
  near('绕 Z 90° 把 +X 转到 +Y（z）', v[2], 0, 1e-12);

  // 欧拉 ↔ 四元数互逆（XYZ 顺序，含非对称角度）
  const ex = 0.31;
  const ey = -0.47;
  const ez = 0.83;
  const q = mmdPhysicsMath.quatFromEuler(ex, ey, ez);
  near('欧拉→四元数→欧拉 x 互逆', mmdPhysicsMath.quatToEuler(q)[0], ex, 1e-9);
  near('欧拉→四元数→欧拉 y 互逆', mmdPhysicsMath.quatToEuler(q)[1], ey, 1e-9);
  near('欧拉→四元数→欧拉 z 互逆', mmdPhysicsMath.quatToEuler(q)[2], ez, 1e-9);

  // 四元数乘法 = 旋转复合（先 b 后 a → 矩阵 a·b；这里只验证 90°+90°=180°）
  const q180 = mmdPhysicsMath.quatMultiply(q90z, q90z);
  const v180 = mmdPhysicsMath.quatRotate(q180, [1, 0, 0]);
  near('Z 90°⊗90° = 180°：x', v180[0], -1, 1e-12);
  near('Z 90°⊗90° = 180°：y', v180[1], 0, 1e-12);

  const axis = mmdPhysicsMath.quatToAxisAngle(q90z);
  near('轴角：角 = π/2', axis[3], Math.PI / 2, 1e-9);
  near('轴角：轴 = +Z', axis[2], 1, 1e-9);

  const normalized = mmdPhysicsMath.quatNormalize([1, 2, 3, 4]);
  near('四元数归一化长度', Math.hypot(...normalized), 1, 1e-12);
}

// ────────────────────────────── 2. 参数清洗 / 硬上界 ──────────────────────────────

function testSanitize() {
  section('2. 参数清洗：硬上界（坏 PMX 数据不能把求解器带崩）');

  const bad = mmdPhysicsMath.sanitizeBody({
    mass: Number.NaN,
    linearDamping: 5,
    angularDamping: -3,
    restitution: 9,
    friction: -1,
    physicsMode: 7,
    shape: 9,
    size: [Number.POSITIVE_INFINITY, -2, 1e9],
  });
  eq('质量 NaN → 0', bad.mass, 0);
  eq('线性衰减 5 → 1', bad.linearDamping, 1);
  eq('角衰减 -3 → 0', bad.angularDamping, 0);
  eq('弹性 9 → 1', bad.restitution, 1);
  eq('摩擦 -1 → 0', bad.friction, 0);
  eq('物理模式 7 → 2', bad.physicsMode, 2);
  eq('形状 9 → 2', bad.shape, 2);
  eq('尺寸 ∞ → 上界 1e3', bad.size[0], PHYSICS_BOUNDS.shapeSize[1]);
  eq('尺寸 -2 → 0', bad.size[1], 0);
  eq('尺寸 1e9 → 上界 1e3', bad.size[2], PHYSICS_BOUNDS.shapeSize[1]);

  const good = mmdPhysicsMath.sanitizeBody({
    mass: 2.5, linearDamping: 0.5, angularDamping: 0.25, restitution: 0.1,
    friction: 0.7, physicsMode: 1, shape: 1, size: [0.5, 0.6, 0.7],
  });
  eq('正常质量原样保留', good.mass, 2.5);
  eq('正常模式原样保留', good.physicsMode, 1);
  eq('正常尺寸原样保留', good.size[1], 0.6);

  const joint = mmdPhysicsMath.sanitizeJoint({
    movementMin: [Number.NaN, -1e9, 1],
    movementMax: [0, 1e9, -1],
    rotationMin: [-9, -9, -9],
    rotationMax: [9, 9, 9],
    springMovement: [-5, 1e9, 0],
    springRotation: [Number.NaN, 10, 0],
  });
  eq('移动下限 NaN → 0', joint.movementMin[0], 0);
  eq('移动下界夹到 -1e3', joint.movementMin[1], PHYSICS_BOUNDS.moveLimit[0]);
  eq('移动上界夹到 +1e3', joint.movementMax[1], PHYSICS_BOUNDS.moveLimit[1]);
  eq('旋转下界夹到 -2π', joint.rotationMin[0], PHYSICS_BOUNDS.rotLimit[0]);
  eq('旋转上界夹到 +2π', joint.rotationMax[2], PHYSICS_BOUNDS.rotLimit[1]);
  eq('弹簧负值 → 0', joint.springMovement[0], 0);
  eq('弹簧上界 5e3', joint.springMovement[1], PHYSICS_BOUNDS.spring[1]);
  eq('弹簧 NaN → 0', joint.springRotation[0], 0);

  // 默认重力：1 unit ≈ 0.08 m → -9.8×12.5
  near('MMD 单位换算 12.5', MMD_UNIT_PER_METER, 12.5, 1e-12);
  near('默认重力 -122.5 unit/s²', MMD_GRAVITY_Y, -122.5, 1e-9);
  eq('固定步长 = 1/60', MMD_PHYSICS_STEP, 1 / 60);
  eq('单帧最大 dt 0.25', MAX_FRAME_DT, 0.25);
  check('能力表声明固定步长', MMD_PHYSICS_SUPPORT.stepping.includes('1/60'));
}

// ────────────────────────────── 3. 结构：刚体 / 关节 / 写骨骼表 ──────────────────────────────

function testStructure() {
  section('3. 结构：刚体/关节/写骨骼/链式降级');

  const rig = makeChainRig();
  const solver = createMmdPhysics(rig.bodies, rig.joints, rig.skel, {});
  eq('刚体数 = 4', solver.bodyCount, 4);
  eq('关节数 = 3', solver.jointCount, 3);
  eq('动态刚体 = 3', solver.stats.dynamic, 3);
  eq('运动学刚体 = 1', solver.stats.kinematic, 1);
  eq('静态刚体 = 0', solver.stats.staticBodies, 0);
  eq('写骨骼数 = 3（每根头发骨一个刚体）', solver.writeCount, 3);
  eq('写骨骼索引 = hair1..3', Array.from(solver.getWriteBones()).join(','), '2,3,4');
  eq('关节全部有效', solver.stats.joints, 3);
  eq('无效关节 = 0', solver.stats.skippedJoints, 0);

  const body0 = solver.describeBody(0);
  eq('刚体 0 名称', body0.name, 'anchor');
  eq('刚体 0 模式 = followBone', body0.mode, 'followBone');
  eq('刚体 0 不参与写骨骼', body0.writeMode, 0);
  eq('刚体 0 无逆质量', body0.invMass, 0);
  eq('刚体 1 形状 = capsule', solver.describeBody(1).shape, 'capsule');
  near('刚体 1 包围球半径 = r + halfHeight', solver.describeBody(1).radius, 0.84, 1e-12);
  near('刚体 1 逆质量 = 1/mass', solver.describeBody(1).invMass, 1, 1e-12);

  // 链式降级：type0 → type2 → type2 … 第二个 type2 起降级成 type1
  eq('链首 hair1 保持 mode2（位置来自骨骼）', solver.writeMode[1], 2);
  eq('hair2 降级成 mode1（全变换来自刚体）', solver.writeMode[2], 1);
  eq('hair3 降级成 mode1', solver.writeMode[3], 1);

  // 平移自由度：所有关节移动限位 0/0 → 全锁
  eq('锚点平移冻结', solver.translationFree[0], 0);
  eq('hair1 平移冻结', solver.translationFree[1], 0);
  eq('hair3 平移冻结', solver.translationFree[3], 0);
  eq('每个刚体都有旋转支点关节', solver.bodyAnchorJoint[3] >= 0, true);

  // 0/0 旋转限位（MMD 语义：锁死）
  const rigLocked = makeChainRig({ freeRot: false });
  const lockSolver = createMmdPhysics(rigLocked.bodies, rigLocked.joints, rigLocked.skel, {});
  eq('全 0 旋转限位关节数 = 3', lockSolver.countZeroRotationJoints(), 3);
  eq('0/0 时关节旋转自由度 = 锁死', lockSolver.describeJoint(0).rotationFree, false);
  eq('0/0 时关节“有效约束”数 = 3', lockSolver.stats.activeJoints, 3);

  const freeSolver = createMmdPhysics(rigLocked.bodies, rigLocked.joints, makeSkeleton(), {
    freeZeroRotation: true,
  });
  eq('freeZeroRotation 打开后 0/0 关节旋转自由', freeSolver.describeJoint(0).rotationFree, true);
  eq('freeZeroRotation 后有效约束数 = 0（只剩平移）', freeSolver.stats.activeJoints, 0);

  // 关节锚点：绑定姿势下两个锚点重合
  const j0 = solver.describeJoint(0);
  eq('关节 0 A 刚体', j0.bodyA, 0);
  eq('关节 0 B 刚体', j0.bodyB, 1);
  eq('关节 0 零旋转标记', j0.zeroRotation, false);

  // 选项默认值
  eq('默认固定步长 = 1/60', solver.fixedStep, 1 / 60);
  eq('默认重力 Y', solver.options.gravityY, MMD_GRAVITY_Y);
  eq('默认碰撞开', solver.options.collisions, true);
  eq('默认动态-动态碰撞关（文档写明）', solver.options.selfCollisions, false);
  eq('默认睡眠开', solver.options.sleep, true);
  within('默认迭代次数 1..8', solver.options.iterations, 1, 8);

  // 空模型 / 坏索引
  const empty = createMmdPhysics([], [], makeSkeleton(), {});
  eq('空刚体：step 返回 0', empty.step(1 / 60), 0);
  eq('空刚体：写骨骼 0', empty.writeCount, 0);
  const badJoints = [
    { name: 'bad', rigidA: -1, rigidB: 1, type: 0, position: [0, 0, 0], rotation: [0, 0, 0] },
    { name: 'bad2', rigidA: 0, rigidB: 99, type: 0, position: [0, 0, 0], rotation: [0, 0, 0] },
  ];
  const badSolver = createMmdPhysics(rig.bodies, badJoints, makeSkeleton(), {});
  eq('坏关节索引被跳过', badSolver.stats.skippedJoints, 2);
  eq('坏关节不计入有效关节', badSolver.stats.joints, 0);
}

// ────────────────────────────── 4. 静态稳定（核心要求）──────────────────────────────

function testStaticStability() {
  section('4. 静态稳定：静止 120 帧内位移（核心要求）');

  // 4.1 无重力：精确静止 + 睡眠
  {
    const rig = makeChainRig();
    const solver = createMmdPhysics(rig.bodies, rig.joints, rig.skel, { gravity: [0, 0, 0] });
    const p0 = solver.getPositions();
    const q0 = solver.getQuaternions();
    runFrames(solver, 120);
    const p1 = solver.getPositions();
    const q1 = solver.getQuaternions();
    eq('无重力：静止 120 帧刚体最大位移 = 0', maxBodyDisp(p0, p1), 0);
    eq('无重力：四元数不变', maxAbsDiff(q0, q1), 0);
    eq('无重力：全部动态刚体入睡', solver.stats.sleeping, 3);
    eq('无重力：120 帧 = 120 子步', solver.stats.substeps, 120);
    eq('无重力：无 NaN', allFinite(p1), true);
  }

  // 4.2 重力：先收敛，再量 120 帧（位移 < 1e-6，且全部睡眠）
  {
    const rig = makeChainRig();
    const solver = createMmdPhysics(rig.bodies, rig.joints, rig.skel, {});
    runFrames(solver, 300);
    const p0 = solver.getPositions();
    runFrames(solver, 120);
    const p1 = solver.getPositions();
    check('重力：收敛后 120 帧 maxDisp < 1e-6', maxBodyDisp(p0, p1) < 1e-6, `实际 ${maxBodyDisp(p0, p1)}`);
    eq('重力：收敛后全部睡眠', solver.stats.sleeping, 3);
    eq('重力：睡眠后不再有唤醒', solver.stats.wakes, 0);
    // 重力下垂量在小范围内（不是 0 也不是爆炸）
    within('重力下垂量合理（0.005 ~ 0.2）', Math.abs(p1[4] - 2.9), 0.005, 0.2);
  }

  // 4.3 关闭物理：step 返回 0、不写位姿
  {
    const rig = makeChainRig();
    const solver = createMmdPhysics(rig.bodies, rig.joints, rig.skel, {});
    solver.setEnabled(false);
    const p0 = solver.getPositions();
    eq('物理关闭：step 返回 0', solver.step(1 / 60), 0);
    eq('物理关闭：位置不变', maxBodyDisp(p0, solver.getPositions()), 0);
    eq('物理关闭：骨骼覆盖为空', solver.pose.count, 0);
    eq('物理关闭：enabled = false', solver.enabled, false);
    solver.setEnabled(true);
    eq('重新开启后 enabled = true', solver.enabled, true);
    eq('重新开启后按当前骨骼姿势同步（无跳变）', solver.stats.wakes, 0);
  }

  // 4.4 reset：回到绑定姿势
  {
    const rig = makeChainRig();
    const solver = createMmdPhysics(rig.bodies, rig.joints, rig.skel, {});
    runFrames(solver, 60);
    solver.reset();
    const p = solver.getPositions();
    near('reset 后 hair1 回到绑定位置 y', p[4], 2.9, 1e-6);
    eq('reset 后解除睡眠（数组）', Array.from(solver.sleeping).join(','), '0,0,0,0');
    eq('reset 后 stats.sleeping = 0', solver.stats.sleeping, 0);
    eq('reset 计数 +1', solver.stats.resets, 1);
  }
}

// ────────────────────────────── 5. 摆动后收敛 ──────────────────────────────

function testSwingConverge() {
  section('5. 摆动：转 root → 链摆动 → 能量衰减收敛');

  const rig = makeChainRig({ freeRot: true });
  const solver = createMmdPhysics(rig.bodies, rig.joints, rig.skel, {});
  runFrames(solver, 120);
  const rest = solver.getPositions();
  eq('摆动前已入睡', solver.stats.sleeping, 3);

  // 转动 spine（运动学锚点的父骨）→ 整条链应该被甩动
  setLocalRotation(rig.skel, 1, quatZ(40));
  runFrames(solver, 30);
  const swung = solver.getPositions();
  check('摆动：30 帧内刚体位移 > 0.05（物理真的动了）', maxBodyDisp(rest, swung) > 0.05,
    `实际 ${maxBodyDisp(rest, swung)}`);
  eq('摆动：睡眠被唤醒', solver.stats.wakes > 0, true);
  check('摆动：位置有限', allFinite(swung), true);

  // 继续跑，量最后 120 帧
  runFrames(solver, 360);
  const a = solver.getPositions();
  runFrames(solver, 120);
  const b = solver.getPositions();
  check('摆动后收敛：最后 120 帧 maxDisp < 1e-4', maxBodyDisp(a, b) < 1e-4, `实际 ${maxBodyDisp(a, b)}`);
  eq('摆动后收敛：重新入睡', solver.stats.sleeping, 3);

  // 停下转动后再摆动应该回到接近垂直
  setLocalRotation(rig.skel, 1, [0, 0, 0, 1]);
  runFrames(solver, 480);
  const settled = solver.getPositions();
  const tip = [settled[9], settled[10], settled[11]];
  check('回正后链尾在锚点正下方（|x|+|z| 小）', Math.hypot(tip[0], tip[2]) < 0.2,
    `tip=(${tip.join(',')})`);

  // 关掉睡眠时也不抖（用位移阈值判断）
  const noSleep = createMmdPhysics(makeChainRig().bodies, makeChainRig().joints, makeChainRig().skel, {
    sleep: false,
  });
  runFrames(noSleep, 300);
  const c = noSleep.getPositions();
  runFrames(noSleep, 120);
  const d = noSleep.getPositions();
  check('关闭睡眠：收敛后 120 帧 maxDisp < 5e-3', maxBodyDisp(c, d) < 5e-3,
    `实际 ${maxBodyDisp(c, d)}`);
}

// ────────────────────────────── 6. 关节限位 / 弹簧 ──────────────────────────────

function testJointLimits() {
  section('6. 关节限位 / 弹簧');

  // 6.1 旋转限位：±0.2 rad，甩动后相对旋转不应被突破
  {
    const rig = makeChainRig({ freeRot: true, rotationMin: -0.2, rotationMax: 0.2 });
    const solver = createMmdPhysics(rig.bodies, rig.joints, rig.skel, {});
    runFrames(solver, 120);
    setLocalRotation(rig.skel, 1, quatZ(75));
    runFrames(solver, 120);
    let maxRel = 0;
    for (let j = 0; j < solver.jointCount; j++) {
      const ja = solver.jointA[j];
      const jb = solver.jointB[j];
      const qa = Array.from(solver.quat.slice(ja * 4, ja * 4 + 4));
      const qb = Array.from(solver.quat.slice(jb * 4, jb * 4 + 4));
      const rel = mmdPhysicsMath.quatMultiply(
        mmdPhysicsMath.quatNormalize([-qa[0], -qa[1], -qa[2], qa[3]]), qb);
      const e = mmdPhysicsMath.quatToEuler(rel);
      maxRel = Math.max(maxRel, Math.abs(e[0]), Math.abs(e[1]), Math.abs(e[2]));
    }
    check('旋转限位 ±0.2：相对旋转不超过 0.25 rad', maxRel < 0.25, `实际 ${maxRel.toFixed(4)}`);
    within('旋转限位：相对旋转接近但不超过限位', maxRel, 0.15, 0.25);
  }

  // 6.2 移动限位：±0.1，锚点相对距离不超过 0.1 + 容差
  {
    const rig = makeChainRig({ freeRot: true, movementMin: -0.1, movementMax: 0.1 });
    const solver = createMmdPhysics(rig.bodies, rig.joints, rig.skel, {});
    runFrames(solver, 120);
    setLocalRotation(rig.skel, 1, quatZ(90));
    runFrames(solver, 120);
    let maxErr = 0;
    for (let j = 0; j < solver.jointCount; j++) {
      const ja = solver.jointA[j];
      const jb = solver.jointB[j];
      const qa = Array.from(solver.quat.slice(ja * 4, ja * 4 + 4));
      const qb = Array.from(solver.quat.slice(jb * 4, jb * 4 + 4));
      const aA = mmdPhysicsMath.quatRotate(qa, Array.from(solver.anchorA.slice(j * 3, j * 3 + 3)));
      const aB = mmdPhysicsMath.quatRotate(qb, Array.from(solver.anchorB.slice(j * 3, j * 3 + 3)));
      const pa = [solver.pos[ja * 3] + aA[0], solver.pos[ja * 3 + 1] + aA[1], solver.pos[ja * 3 + 2] + aA[2]];
      const pb = [solver.pos[jb * 3] + aB[0], solver.pos[jb * 3 + 1] + aB[1], solver.pos[jb * 3 + 2] + aB[2]];
      maxErr = Math.max(maxErr, dist3(pa, pb));
    }
    check('移动限位 ±0.1：锚点误差 < 0.15', maxErr < 0.15, `实际 ${maxErr.toFixed(4)}`);
  }

  // 6.3 弹簧：大旋转弹簧把相对旋转拉回 0（比无弹簧更接近 0）
  {
    const plain = createMmdPhysics(makeChainRig({ freeRot: true }).bodies,
      makeChainRig({ freeRot: true }).joints, makeChainRig().skel, {});
    const springRig = makeChainRig({ freeRot: true, springRotation: 400 });
    const sprung = createMmdPhysics(springRig.bodies, springRig.joints, springRig.skel, {});
    runFrames(plain, 60);
    runFrames(sprung, 60);
    const relPlain = (solver) => {
      const qa = Array.from(solver.quat.slice(0, 4));
      const qb = Array.from(solver.quat.slice(4, 8));
      const rel = mmdPhysicsMath.quatMultiply(
        mmdPhysicsMath.quatNormalize([-qa[0], -qa[1], -qa[2], qa[3]]), qb);
      return Math.abs(mmdPhysicsMath.quatToEuler(rel)[2]);
    };
    // 先甩一下再看谁更接近 0
    const rigA = makeChainRig({ freeRot: true });
    const rigB = makeChainRig({ freeRot: true, springRotation: 400 });
    const a = createMmdPhysics(rigA.bodies, rigA.joints, rigA.skel, {});
    const b = createMmdPhysics(rigB.bodies, rigB.joints, rigB.skel, {});
    runFrames(a, 60);
    runFrames(b, 60);
    setLocalRotation(rigA.skel, 1, quatZ(50));
    setLocalRotation(rigB.skel, 1, quatZ(50));
    runFrames(a, 60);
    runFrames(b, 60);
    const angleA = relPlain(a);
    const angleB = relPlain(b);
    check('旋转弹簧：相对转角比无弹簧更小', angleB < angleA, `spring=${angleB.toFixed(4)} plain=${angleA.toFixed(4)}`);
    check('弹簧柔度已预计算（非 0）', sprung.springAlphaRot.some((v) => v > 0), true);
    eq('弹簧刚度清零的关节没有弹簧标记', plain.describeJoint(0).hasSpring, false);
  }
}

// ────────────────────────────── 7. 碰撞 ──────────────────────────────

function testCollisions() {
  section('7. 碰撞：运动学球 vs 动力学胶囊 / 组掩码 / 关节排除');

  // 7.1 运动学球把动力学胶囊推开（胶囊只能绕关节转 → 角响应）
  {
    const rig = makeChainRig({ freeRot: true });
    const solver = createMmdPhysics(rig.bodies, rig.joints, rig.skel, { gravity: [0, 0, 0] });
    // 把 hair1 的胶囊挪到球里：改刚体位置不可行（构造后），改用逐帧碰撞统计
    const info = solver.getInfo();
    check('碰撞默认开启', info.collisions, true);
    eq('动态-动态默认关闭', info.selfCollisions, false);
    // 构造一个专门的重叠场景：运动学球 r=0.5 在 (0.3,3.5,0)，胶囊 hair1 在 (0,2.9,0)
    // （绑定姿势距离 > 0.2 → 不会被“贴合对”过滤；球心偏离胶囊轴 → 法线不退化）
    const bodies = [
      { name: 'anchor', boneIndex: 0, physicsMode: 0, shape: RIGID_SHAPE.SPHERE, size: [0.5, 0, 0], position: [0, 0, 0], rotation: [0, 0, 0], mass: 1, group: 0, collisionMask: 0 },
      { name: 'ball', boneIndex: 1, physicsMode: 0, shape: RIGID_SHAPE.SPHERE, size: [0.5, 0, 0], position: [0.3, 3.5, 0], rotation: [0, 0, 0], mass: 1, group: 0, collisionMask: 0 },
      { name: 'hair1', boneIndex: 2, physicsMode: 1, shape: RIGID_SHAPE.CAPSULE, size: [0.05, 1.6, 0], position: [0, 2.9, 0], rotation: [0, 0, 0], mass: 1, group: 1, collisionMask: 0, linearDamping: 0.5, angularDamping: 0.5 },
    ];
    const joints = [{
      name: 'j1', rigidA: 0, rigidB: 2, type: 0, position: [0, 2, 0], rotation: [0, 0, 0],
      movementMin: [0, 0, 0], movementMax: [0, 0, 0],
      rotationMin: [-3, -3, -3], rotationMax: [3, 3, 3],
      springMovement: [0, 0, 0], springRotation: [0, 0, 0],
    }];
    const hit = createMmdPhysics(bodies, joints, makeSkeleton(), { gravity: [0, 0, 0] });
    hit.step(1 / 60);
    check('重叠：产生接触对', hit.stats.contactPairs > 0, `pairs=${hit.stats.contactPairs}`);
    check('重叠：有穿透量', hit.stats.maxPenetration > 0.1, `pen=${hit.stats.maxPenetration}`);
    const before = hit.getPositions();
    runFrames(hit, 60);
    check('重叠：胶囊被推开（绕锚点转 → 位置变化）', maxBodyDisp(before, hit.getPositions()) > 0.01,
      `实际 ${maxBodyDisp(before, hit.getPositions())}`);

    // 7.2 组/掩码：球与胶囊互斥 → 不产生碰撞
    const shielded = bodies.map((b) => ({ ...b }));
    shielded[1].collisionMask = 0x2; // bit1 = 不与组 1 碰撞
    const noHit = createMmdPhysics(shielded, joints, makeSkeleton(), { gravity: [0, 0, 0] });
    noHit.step(1 / 60);
    eq('掩码排除：接触对 = 0', noHit.stats.contactPairs, 0);
    eq('掩码排除：穿透 = 0', noHit.stats.maxPenetration, 0);

    // 7.3 关节相连的刚体不碰撞（Bullet 的 disableCollisionsBetweenLinkedBodies）
    const linked = [
      { name: 'a', boneIndex: 0, physicsMode: 1, shape: RIGID_SHAPE.SPHERE, size: [0.4, 0, 0], position: [0, 0, 0], rotation: [0, 0, 0], mass: 1, group: 0, collisionMask: 0 },
      { name: 'b', boneIndex: 1, physicsMode: 1, shape: RIGID_SHAPE.SPHERE, size: [0.4, 0, 0], position: [0.3, 0, 0], rotation: [0, 0, 0], mass: 1, group: 0, collisionMask: 0 },
    ];
    const linkedJoint = [{
      name: 'j', rigidA: 0, rigidB: 1, type: 0, position: [0.3, 0, 0], rotation: [0, 0, 0],
      movementMin: [0, 0, 0], movementMax: [0, 0, 0],
      rotationMin: [-3, -3, -3], rotationMax: [3, 3, 3],
      springMovement: [0, 0, 0], springRotation: [0, 0, 0],
    }];
    const linkedSolver = createMmdPhysics(linked, linkedJoint, makeSkeleton(), { gravity: [0, 0, 0] });
    linkedSolver.step(1 / 60);
    eq('关节相连：不做碰撞', linkedSolver.stats.contactPairs, 0);

    // 7.4 同心刚体（约束 hack）：中心重合 → 法线退化，不做碰撞
    const twin = [
      { name: 't1', boneIndex: 0, physicsMode: 1, shape: RIGID_SHAPE.SPHERE, size: [0.5, 0, 0], position: [0, 0, 0], rotation: [0, 0, 0], mass: 1, group: 0, collisionMask: 0 },
      { name: 't2', boneIndex: 1, physicsMode: 1, shape: RIGID_SHAPE.SPHERE, size: [0.6, 0, 0], position: [0, 0, 0], rotation: [0, 0, 0], mass: 1, group: 0, collisionMask: 0 },
    ];
    const twinSolver = createMmdPhysics(twin, [], makeSkeleton(), { gravity: [0, 0, 0] });
    twinSolver.step(1 / 60);
    eq('同心刚体：不做碰撞（绑定姿势贴合）', twinSolver.stats.contactPairs, 0);
  }
}

// ────────────────────────────── 8. 鲁棒性 / 参数上界 ──────────────────────────────

function testRobustness() {
  section('8. 鲁棒性：坏输入 / 极端参数 / 无 NaN / 上界');

  const bodies = [
    { name: 'nan', boneIndex: 1, physicsMode: 1, shape: 2, size: [Number.NaN, 1, 0], position: [Number.NaN, 0, Number.POSITIVE_INFINITY], rotation: [Number.NaN, 0, 0], mass: Number.NaN, damping: Number.NaN },
    { name: 'huge', boneIndex: 2, physicsMode: 1, shape: 1, size: [1e9, 1e9, 1e9], position: [0, 5, 0], rotation: [0, 0, 0], mass: 1e9, linearDamping: 5, angularDamping: -5, restitution: 10, friction: 10 },
    { name: 'zeroMass', boneIndex: 3, physicsMode: 1, shape: 0, size: [0.1, 0, 0], position: [0, 6, 0], rotation: [0, 0, 0], mass: 0 },
    { name: 'badMode', boneIndex: 4, physicsMode: 99, shape: 99, size: [-1, -1, -1], position: [0, 7, 0], rotation: [0, 0, 0], mass: -3 },
  ];
  const joints = [
    { name: 'nanJoint', rigidA: 0, rigidB: 1, type: 0, position: [Number.NaN, 0, 0], rotation: [0, 0, 0], movementMin: [Number.NaN, 0, 0], movementMax: [0, 0, 0], rotationMin: [Number.NaN, 0, 0], rotationMax: [0, 0, 0], springMovement: [Number.NaN, 0, 0], springRotation: [Number.NaN, 0, 0] },
    { name: 'hugeJoint', rigidA: 1, rigidB: 2, type: 0, position: [0, 5, 0], rotation: [0, 0, 0], movementMin: [-1e9, -1e9, -1e9], movementMax: [1e9, 1e9, 1e9], rotationMin: [-9, -9, -9], rotationMax: [9, 9, 9], springMovement: [1e9, 0, 0], springRotation: [1e9, 0, 0] },
  ];
  const solver = createMmdPhysics(bodies, joints, makeSkeleton(), {});
  eq('坏数据：构造不抛错（bodyCount 正常）', solver.bodyCount, 4);
  eq('零质量刚体不可动', solver.describeBody(2).dynamic, false);
  eq('负质量刚体不可动', solver.describeBody(3).dynamic, false);
  eq('NaN 尺寸被夹成 0', solver.describeBody(0).size[0], 0);
  eq('NaN 位置被夹成 0', solver.describeBody(0).position[1], 0);
  eq('超大质量被夹到 1e4（质量）', solver.mass[1], PHYSICS_BOUNDS.mass[1]);
  eq('超大批量尺寸被夹到 1e3', solver.size[1 * 3], PHYSICS_BOUNDS.shapeSize[1]);
  eq('衰减 5 → 1（阻尼系数仍有限）', Number.isFinite(solver.linDamp[1]), true);
  eq('弹性 10 → 1', solver.restitution[1], 1);
  eq('摩擦 10 → 1', solver.friction[1], 1);
  eq('关节旋转限位被夹到 2π', solver.rotMax[3], PHYSICS_BOUNDS.rotLimit[1]);
  eq('关节移动限位被夹到 ±1e3', solver.moveMax[3], PHYSICS_BOUNDS.moveLimit[1]);

  runFrames(solver, 240);
  eq('坏数据跑 240 帧：位置全有限', allFinite(solver.getPositions()), true);
  eq('坏数据跑 240 帧：四元数全有限', allFinite(solver.getQuaternions()), true);
  eq('坏数据跑 240 帧：速度上界内', solver.vel.every((v, i) => Math.abs(v) <= solver.options.maxLinearVelocity + 1e-9), true);
  eq('坏数据跑 240 帧：角速度上界内', solver.angVel.every((v) => Math.abs(v) <= solver.options.maxAngularVelocity + 1e-9), true);
  eq('越界状态复位计数 >= 0', solver.stats.nonFinite >= 0, true);
  eq('夹取计数 >= 0（坏数据不一定触发速度夹取）', solver.stats.clamped >= 0, true);

  // 速度上界：人为把速度写爆，跑一帧后必须被夹回
  const rig = makeChainRig();
  const fast = createMmdPhysics(rig.bodies, rig.joints, rig.skel, {});
  fast.vel[3] = 1e9;
  fast.vel[4] = -1e9;
  fast.step(1 / 60);
  check('速度 1e9 被夹到上界', Math.hypot(fast.vel[3], fast.vel[4], fast.vel[5]) <= fast.options.maxLinearVelocity + 1e-6);
  check('速度夹取计入 clamped', fast.stats.clamped > 0, `clamped=${fast.stats.clamped}`);

  // 位置爆炸：直接写坏位置 → 下一帧复位
  const rig2 = makeChainRig();
  const blown = createMmdPhysics(rig2.bodies, rig2.joints, rig2.skel, {});
  blown.pos[3] = 1e12;
  blown.step(1 / 60);
  check('位置 1e12 被复位（不再越界）', Math.abs(blown.pos[3]) < blown.options.maxPosition);
  eq('位置爆炸计入 nonFinite', blown.stats.nonFinite >= 1, true);
}

// ────────────────────────────── 9. 步长 / 累加器 / 零分配 ──────────────────────────────

function testSteppingAllocation() {
  section('9. 固定步长 / 累加器 / maxSubSteps / 零分配');

  const rig = makeChainRig();
  const solver = createMmdPhysics(rig.bodies, rig.joints, rig.skel, { maxSubSteps: 4 });
  eq('1/30 s → 2 个子步', solver.step(1 / 30), 2);
  eq('累计子步 = 2', solver.stats.substeps, 2);
  eq('1/120 s → 0 子步（不足一个固定步）', solver.step(1 / 120), 0);
  eq('再 1/120 s → 1 子步（凑满）', solver.step(1 / 120), 1);
  eq('dt = 0 → 0 子步', solver.step(0), 0);
  eq('dt = NaN → 0 子步', solver.step(Number.NaN), 0);
  eq('dt 负数 → 0 子步', solver.step(-1), 0);

  const capped = createMmdPhysics(makeChainRig().bodies, makeChainRig().joints, makeChainRig().skel, {
    maxSubSteps: 3,
  });
  const steps = capped.step(1.0);
  eq('单帧 1s：最多 maxSubSteps 个子步', steps, 3);
  check('单帧 1s：积压时间被丢弃', capped.stats.droppedSeconds > 0, `dropped=${capped.stats.droppedSeconds}`);
  check('单帧 1s：累计子步不被补算', capped.stats.substeps === 3);

  // 零分配：所有复用缓冲的对象身份跨帧不变
  const alloc = createMmdPhysics(makeChainRig().bodies, makeChainRig().joints, makeChainRig().skel, {});
  const refs = {
    pos: alloc.pos, quat: alloc.quat, vel: alloc.vel, angVel: alloc.angVel,
    prevPos: alloc.prevPos, prevQuat: alloc.prevQuat,
    poseFlags: alloc.pose.flags, posePos: alloc.pose.pos, poseQuat: alloc.pose.quat,
    pairA: alloc.pairA, contactA: alloc.contactA,
    writeBones: alloc.writeBones, jointA: alloc.jointA,
  };
  runFrames(alloc, 100);
  eq('零分配：pos 缓冲身份不变', alloc.pos === refs.pos, true);
  eq('零分配：quat 缓冲身份不变', alloc.quat === refs.quat, true);
  eq('零分配：vel 缓冲身份不变', alloc.vel === refs.vel, true);
  eq('零分配：angVel 缓冲身份不变', alloc.angVel === refs.angVel, true);
  eq('零分配：prevPos 缓冲身份不变', alloc.prevPos === refs.prevPos, true);
  eq('零分配：prevQuat 缓冲身份不变', alloc.prevQuat === refs.prevQuat, true);
  eq('零分配：pose.flags 身份不变', alloc.pose.flags === refs.poseFlags, true);
  eq('零分配：pose.pos 身份不变', alloc.pose.pos === refs.posePos, true);
  eq('零分配：pose.quat 身份不变', alloc.pose.quat === refs.poseQuat, true);
  eq('零分配：pairA 身份不变', alloc.pairA === refs.pairA, true);
  eq('零分配：contactA 身份不变', alloc.contactA === refs.contactA, true);
  eq('零分配：writeBones 身份不变', alloc.writeBones === refs.writeBones, true);
  eq('零分配：jointA 身份不变', alloc.jointA === refs.jointA, true);
  eq('零分配：step 返回值是数字', typeof alloc.step(1 / 60), 'number');
}

// ────────────────────────────── 10. 合成 PMX 写入器 + 适配器集成 ──────────────────────────────

class PmxWriter {
  constructor() {
    this.buf = [];
  }

  get length() {
    return this.buf.length;
  }

  put(v) {
    this.buf.push(v & 0xff);
    return this;
  }

  u8(v) { return this.put(v); }

  u16(v) {
    this.put(v & 0xff);
    return this.put((v >>> 8) & 0xff);
  }

  i16(v) { return this.u16(v & 0xffff); }

  u32(v) {
    this.put(v & 0xff);
    this.put((v >>> 8) & 0xff);
    this.put((v >>> 16) & 0xff);
    return this.put((v >>> 24) & 0xff);
  }

  i32(v) { return this.u32(v >>> 0); }

  f32(v) {
    const scratch = Buffer.alloc(4);
    scratch.writeFloatLE(v, 0);
    for (let i = 0; i < 4; i++) this.buf.push(scratch[i]);
    return this;
  }

  raw(values) {
    for (let i = 0; i < values.length; i++) this.buf.push(values[i] & 0xff);
    return this;
  }

  text(value, encoding = 1) {
    const bytes = encoding === 0 ? Buffer.from(value, 'utf16le') : Buffer.from(value, 'utf8');
    this.i32(bytes.length);
    return this.raw(bytes);
  }

  index(value, width, signed) {
    if (width === 1) return signed ? this.put(value) : this.put(value);
    if (width === 2) return signed ? this.i16(value) : this.u16(value);
    return signed ? this.i32(value) : this.u32(value);
  }

  bytes() { return Uint8Array.from(this.buf); }
}

/** 合成 PMX：5 骨 + 12 顶点 + 1 材质 + 4 刚体 + 3 关节（骨架与 makeChainRig 一致） */
function buildPhysicsPmx() {
  const w = new PmxWriter();
  const enc = 1;
  const vw = 2; // 顶点索引宽度
  const tw = 2;
  const mw = 2;
  const bw = 2;
  const mow = 1;
  const rbw = 1;

  w.raw([0x50, 0x4d, 0x58, 0x20]);
  w.f32(2.0);
  w.u8(8);
  w.raw([enc, 0, vw, tw, mw, bw, mow, rbw]);
  w.text('物理夹具', enc);
  w.text('PhysicsRig', enc);
  w.text('M4 刚体/关节', enc);
  w.text('m4 rig', enc);

  // 顶点：每根骨头旁边一个（BDEF1 绑到对应骨）
  const verts = [
    { p: [0, 0, 0], b: 0 }, { p: [0, 1, 0], b: 1 }, { p: [0, 2, 0], b: 2 },
    { p: [0, 3, 0], b: 3 }, { p: [0, 4, 0], b: 4 }, { p: [0.2, 4, 0], b: 4 },
  ];
  w.u32(verts.length);
  for (const v of verts) {
    w.f32(v.p[0]).f32(v.p[1]).f32(v.p[2]);
    w.f32(0).f32(1).f32(0);
    w.f32(0).f32(0);
    w.u8(0); // BDEF1
    w.index(v.b, bw, true);
    w.f32(1); // edge scale
  }
  // 面：4 个三角形
  w.u32(12);
  for (const idx of [0, 1, 2, 1, 2, 3, 2, 3, 4, 3, 4, 5]) w.index(idx, vw, false);
  // 贴图 0
  w.u32(0);
  // 材质 1
  w.u32(1);
  w.text('Body', enc).text('BodyEN', enc);
  for (const c of [0.8, 0.6, 0.4, 1]) w.f32(c); // diffuse
  for (const c of [0, 0, 0]) w.f32(c); // specular
  w.f32(0); // power
  for (const c of [0, 0, 0]) w.f32(c); // ambient
  w.u8(0); // flags
  for (const c of [0, 0, 0, 1]) w.f32(c); // edge color
  w.f32(1); // edge size
  w.index(-1, tw, true); // texture
  w.index(-1, tw, true); // sphere
  w.u8(0); // sphere mode
  w.u8(1); // toon mode
  w.u8(0); // toon value
  w.text('', enc); // memo
  w.i32(12); // surfaces
  // 骨骼 5
  w.u32(RIG_BONES.length);
  for (const bone of RIG_BONES) {
    w.text(bone.name, enc).text(bone.name, enc);
    for (const c of bone.pos) w.f32(c);
    w.index(bone.parent, bw, true);
    w.i32(0); // layer
    w.u16(0x0002); // rotatable
    for (const c of [0, 1, 0]) w.f32(c); // tail offset
  }
  // morph 0 / 显示枠 0
  w.u32(0);
  w.u32(0);
  // 刚体 4
  const rigid = [
    { name: 'anchor', bone: 1, mode: 0, shape: 0, size: [0.2, 0, 0], pos: [0, 1, 0] },
    { name: 'hair1', bone: 2, mode: 2, shape: 2, size: [0.04, 1.6, 0], pos: [0, 2.9, 0] },
    { name: 'hair2', bone: 3, mode: 2, shape: 2, size: [0.04, 1.6, 0], pos: [0, 3.9, 0] },
    { name: 'hair3', bone: 4, mode: 1, shape: 2, size: [0.04, 1.6, 0], pos: [0, 4.9, 0] },
  ];
  w.u32(rigid.length);
  for (const rb of rigid) {
    w.text(rb.name, enc).text(rb.name, enc);
    w.index(rb.bone, bw, true);
    w.u8(1); // group
    w.u16(0); // mask
    w.u8(rb.shape);
    for (const c of rb.size) w.f32(c);
    for (const c of rb.pos) w.f32(c);
    for (const c of [0, 0, 0]) w.f32(c); // rotation
    w.f32(1); // mass
    w.f32(0.5).f32(0.5); // damping
    w.f32(0).f32(0.5); // restitution / friction
    w.u8(rb.mode);
  }
  // 关节 3
  const joints = [
    { name: 'j1', a: 0, b: 1, pos: [0, 2, 0] },
    { name: 'j2', a: 1, b: 2, pos: [0, 3, 0] },
    { name: 'j3', a: 2, b: 3, pos: [0, 4, 0] },
  ];
  w.u32(joints.length);
  for (const j of joints) {
    w.text(j.name, enc).text(j.name, enc);
    w.u8(0); // 6DOF spring
    w.index(j.a, rbw, true);
    w.index(j.b, rbw, true);
    for (const c of j.pos) w.f32(c);
    for (const c of [0, 0, 0]) w.f32(c);
    for (const c of [0, 0, 0]) w.f32(c); // move min
    for (const c of [0, 0, 0]) w.f32(c); // move max
    for (const c of [-3, -3, -3]) w.f32(c); // rot min
    for (const c of [3, 3, 3]) w.f32(c); // rot max
    for (const c of [0, 0, 0]) w.f32(c); // spring move
    for (const c of [0, 0, 0]) w.f32(c); // spring rot
  }
  return w.bytes();
}

async function bootAdapter(physicsOptions) {
  const canvas = { width: 320, height: 400, getContext: () => null };
  const adapter = new PmxAdapter({
    background: '#0b0f16',
    projection: 'orthographic',
    ...(physicsOptions ? { physics: physicsOptions } : {}),
  });
  await adapter.init({ canvas, width: canvas.width, height: canvas.height, dpr: 1 });
  await adapter.load({ source: buildPhysicsPmx(), baseDir: 'F:/pmx-m4/', loadTexture: () => null });
  return adapter;
}

async function testAdapterIntegration() {
  section('10. 适配器集成（合成 PMX）：FK → 物理 → 蒙皮 / 开关注解');

  // 10.1 默认关闭：M1~M3 行为不变
  {
    const adapter = await bootAdapter();
    eq('默认物理关闭', adapter.physicsEnabled, false);
    eq('默认 stats.physicsEnabled = false', adapter.stats.physicsEnabled, false);
    eq('物理求解器仍然构造（bodyCount 可用）', adapter.physics.bodyCount, 4);
    eq('默认 physics 不可用标志 = false', adapter.getPhysicsInfo().enabled, false);
    const before = adapter.getSkinnedPositions(true);
    adapter.updateAnimation(1 / 60);
    adapter.update(16.7, {});
    eq('关闭时 updateAnimation 不跑物理（physicsFrames = 0）', adapter.stats.physicsFrames, 0);
    eq('关闭时 stats.physicsMs = 0', adapter.stats.physicsMs, 0);
    eq('关闭时蒙皮结果不变（绑定姿势）', maxAbsDiff(before, adapter.getSkinnedPositions(true)), 0);
  }

  // 10.2 打开物理：头发骨骼被物理接管，FK → 物理 → 蒙皮链路生效
  {
    const adapter = await bootAdapter({ enabled: true });
    eq('构造选项可打开物理', adapter.physicsEnabled, true);
    eq('getInfo().caps 含 PHYSICS', (adapter.getInfo().caps & CAP.PHYSICS) !== 0, true);
    eq('getPhysicsInfo().available', adapter.getPhysicsInfo().available, true);
    eq('物理刚体数', adapter.getPhysicsInfo().bodies, 4);
    eq('物理关节数', adapter.getPhysicsInfo().joints, 3);
    eq('物理接管骨骼数', adapter.getPhysicsInfo().bonesWritten, 3);
    eq('listPhysicsBodies 长度', adapter.listPhysicsBodies().length, 4);
    eq('listPhysicsJoints 长度', adapter.listPhysicsJoints().length, 3);
    eq('刚体名称透出', adapter.listPhysicsBodies()[0].name, 'anchor');

    // 纯动画世界位姿（物理关闭时）
    const animHair = adapter.getBoneWorldPosition('hair3');
    const bindSkin = adapter.getSkinnedPositions(true);

    // 打开物理跑 60 帧（重力 → 头发下垂一点，物理覆盖骨骼）
    for (let f = 0; f < 60; f++) {
      adapter.updateAnimation(1 / 60);
      adapter.update(1000 / 60, {});
    }
    check('物理步进帧数 > 0', adapter.stats.physicsFrames > 0, `frames=${adapter.stats.physicsFrames}`);
    check('stats.physicsMs >= 0', adapter.stats.physicsMs >= 0);
    check('stats.physicsMs < 50ms（不应慢到离谱）', adapter.stats.physicsMs < 50, `ms=${adapter.stats.physicsMs}`);
    check('累计子步 > 0', adapter.stats.physicsSteps > 0);
    eq('物理接管骨骼数写回 stats', adapter.stats.physicsBonesWritten, 3);
    const physHair = adapter.getBoneWorldPosition('hair3');
    check('物理后头发骨骼世界位置与纯动画不同（物理真的覆盖了骨骼）',
      dist3(animHair, physHair) > 1e-4, `anim=${animHair} phys=${physHair}`);
    const physSkin = adapter.getSkinnedPositions(true);
    check('蒙皮顶点随物理变化', maxAbsDiff(bindSkin, physSkin) > 1e-5);
    eq('物理后无 NaN', allFinite(physSkin), true);

    // 10.3 关闭物理：逐字节回到「没有物理」的 FK/蒙皮
    adapter.setPhysicsEnabled(false);
    eq('关闭后 physicsEnabled = false', adapter.physicsEnabled, false);
    eq('关闭后 stats.physicsEnabled = false', adapter.stats.physicsEnabled, false);
    adapter.updateAnimation(1 / 60);
    adapter.update(16.7, {});
    eq('关闭后骨骼回到动画位置', dist3(adapter.getBoneWorldPosition('hair3'), animHair), 0);
    eq('关闭后蒙皮逐字节回到绑定姿势（与 M3 一致）',
      maxAbsDiff(adapter.getSkinnedPositions(true), bindSkin), 0);
    const msAfterOff = adapter.stats.physicsMs;
    eq('关闭后物理不再步进（physicsFrames 不增长）', adapter.stats.physicsFrames, 60);
    void msAfterOff;

    // 10.4 重新打开：从当前姿势同步，不跳变
    adapter.setPhysicsEnabled(true);
    eq('重新打开物理', adapter.physicsEnabled, true);
    adapter.updateAnimation(1 / 60);
    adapter.update(16.7, {});
    eq('重新打开后仍无 NaN', allFinite(adapter.getSkinnedPositions(true)), true);
  }

  // 10.5 只调 update() 也会步进物理（兜底入口）；两个入口都调时一帧只步进一次
  {
    const adapter = await bootAdapter({ enabled: true });
    adapter.setBone('spine', { rotationEuler: [0, 0, 20] });
    const frames0 = adapter.stats.physicsFrames;
    adapter.update(16.7, {});
    eq('只调 update()：物理步进 1 帧', adapter.stats.physicsFrames - frames0, 1);

    const s0 = adapter.stats.physicsSteps;
    adapter.updateAnimation(1 / 60);
    const s1 = adapter.stats.physicsSteps;
    eq('updateAnimation 步进 1 个子步', s1 - s0, 1);
    adapter.update(16.7, {});
    const s2 = adapter.stats.physicsSteps;
    eq('同帧再调 update()：不重复步进（0 子步）', s2 - s1, 0);
    adapter.update(16.7, {});
    check('下一帧 update() 重新步进', adapter.stats.physicsSteps - s2 >= 1);

    // 2026-12-15 审查：高刷帧（dt < 1/60）下 updateAnimation 的 physics.step 经常返回 0 子步
    // （固定子步累加器还没满）。旧实现只在「返回 >0 子步」时才置 _physicsStepped，于是同帧
    // update() 又喂了一次 dt → 每帧物理时间被加两次（120fps 下约 2× 速度）。
    {
      const hi = await bootAdapter({ enabled: true });
      const baseSteps = hi.stats.physicsSteps;
      for (let f = 0; f < 120; f++) {
        hi.updateAnimation(0.008); // 125fps：一帧 8ms
        hi.update(8, {});
      }
      const stepsFed = hi.stats.physicsSteps - baseSteps;
      const expected = 120 * 0.008 * 60; // 0.96s → 57.6 子步
      check(`高刷 120 帧：物理只按真实时间推进（≈${Math.round(expected)} 步，不是约 115 步）`,
        stepsFed >= 55 && stepsFed <= 60, `steps=${stepsFed}`);
    }

    // 物理关闭后两个入口都不步进
    adapter.setPhysicsEnabled(false);
    const s3 = adapter.stats.physicsSteps;
    adapter.updateAnimation(1 / 60);
    adapter.update(16.7, {});
    eq('关闭后 updateAnimation/update 都不步进', adapter.stats.physicsSteps - s3, 0);
  }

  // 10.6 物理异常自动关闭（注入坏 solver）
  {
    const adapter = await bootAdapter({ enabled: true });
    const realStep = adapter.physics.step;
    adapter.physics.step = () => {
      throw new Error('注入的物理异常');
    };
    adapter.updateAnimation(1 / 60);
    eq('物理抛错 → 自动关闭', adapter.physicsEnabled, false);
    eq('物理抛错 → 错误计数 +1', adapter.stats.physicsErrors, 1);
    eq('物理抛错 → 记进 warnings', adapter.model.warnings.some((m) => m.includes('物理步进异常')), true);
    adapter.physics.step = realStep;
    eq('抛错后不再步进（physicsFrames = 0）', adapter.stats.physicsFrames, 0);
    eq('抛错后蒙皮仍然正常（无 NaN）', allFinite(adapter.getSkinnedPositions(true)), true);
  }
}

// ────────────────────────────── 11. 真实夹具（只读）──────────────────────────────

function maxBoneDrift(solver, animPos, animQuat, boneCount) {
  let maxPos = 0;
  let maxQuat = 0;
  const pose = solver.getBonePose();
  for (let b = 0; b < boneCount; b++) {
    if (!pose.flags[b]) continue;
    maxPos = Math.max(maxPos, Math.hypot(
      pose.pos[b * 3] - animPos[b * 3],
      pose.pos[b * 3 + 1] - animPos[b * 3 + 1],
      pose.pos[b * 3 + 2] - animPos[b * 3 + 2],
    ));
    maxQuat = Math.max(maxQuat, Math.abs(pose.quat[b * 4] - animQuat[b * 4])
      + Math.abs(pose.quat[b * 4 + 1] - animQuat[b * 4 + 1])
      + Math.abs(pose.quat[b * 4 + 2] - animQuat[b * 4 + 2])
      + Math.abs(pose.quat[b * 4 + 3] - animQuat[b * 4 + 3]));
  }
  return { maxPos, maxQuat };
}

function testRealFixture() {
  section('11. 真实夹具（只读、不入库）：HK416 150 刚体 / 132 关节');

  const file = process.env.ZIYAN_PMX_FIXTURE
    || '_fixtures/mmd/模型\\人物\\HK416_Upload_0127\\HK416_V081.pmx';
  let bytes = null;
  try {
    bytes = new Uint8Array(fs.readFileSync(file));
  } catch (_) {
    console.log(`  （跳过：夹具不存在 ${file}；可用 ZIYAN_PMX_FIXTURE 覆盖）`);
    return;
  }
  const doc = parsePmx(bytes);
  eq('夹具：刚体数 = 150', doc.rigidBodies.length, 150);
  eq('夹具：关节数 = 132', doc.joints.length, 132);
  eq('夹具：全部关节 type = 0（6DOF 弹簧）', doc.joints.every((j) => j.type === 0), true);

  const boneCount = doc.bones.length;
  const parent = Int32Array.from(doc.bones.map((b) => b.parentIndex));
  const bindPos = new Float32Array(boneCount * 3);
  for (let i = 0; i < boneCount; i++) {
    bindPos[i * 3] = doc.bones[i].position[0];
    bindPos[i * 3 + 1] = doc.bones[i].position[1];
    bindPos[i * 3 + 2] = doc.bones[i].position[2];
  }
  const worldPos = new Float32Array(boneCount * 3);
  const worldQuat = new Float32Array(boneCount * 4);
  const localRot = new Float64Array(boneCount * 4);
  for (let i = 0; i < boneCount; i++) localRot[i * 4 + 3] = 1;
  const center = doc.bones.findIndex((b) => b.name === 'センター');
  function ensurePose() {
    for (let i = 0; i < boneCount; i++) {
      const i3 = i * 3;
      const i4 = i * 4;
      const p = parent[i];
      const qx = localRot[i4];
      const qy = localRot[i4 + 1];
      const qz = localRot[i4 + 2];
      const qw = localRot[i4 + 3];
      if (p < 0) {
        worldQuat[i4] = qx; worldQuat[i4 + 1] = qy; worldQuat[i4 + 2] = qz; worldQuat[i4 + 3] = qw;
        worldPos[i3] = bindPos[i3]; worldPos[i3 + 1] = bindPos[i3 + 1]; worldPos[i3 + 2] = bindPos[i3 + 2];
      } else {
        const p3 = p * 3;
        const p4 = p * 4;
        const ax = worldQuat[p4]; const ay = worldQuat[p4 + 1];
        const az = worldQuat[p4 + 2]; const aw = worldQuat[p4 + 3];
        const nx = aw * qx + ax * qw + ay * qz - az * qy;
        const ny = aw * qy - ax * qz + ay * qw + az * qx;
        const nz = aw * qz + ax * qy - ay * qx + az * qw;
        const nw = aw * qw - ax * qx - ay * qy - az * qz;
        worldQuat[i4] = nx; worldQuat[i4 + 1] = ny; worldQuat[i4 + 2] = nz; worldQuat[i4 + 3] = nw;
        const ox = bindPos[i3] - bindPos[p3];
        const oy = bindPos[i3 + 1] - bindPos[p3 + 1];
        const oz = bindPos[i3 + 2] - bindPos[p3 + 2];
        const tx = 2 * (ay * oz - az * oy);
        const ty = 2 * (az * ox - ax * oz);
        const tz = 2 * (ax * oy - ay * ox);
        worldPos[i3] = worldPos[p3] + ox + aw * tx + (ay * tz - az * ty);
        worldPos[i3 + 1] = worldPos[p3 + 1] + oy + aw * ty + (az * tx - ax * tz);
        worldPos[i3 + 2] = worldPos[p3 + 2] + oz + aw * tz + (ax * ty - ay * tx);
      }
    }
  }
  ensurePose();
  const binding = { boneCount, parent, bindPos, worldPos, worldQuat, ensurePose };

  const locked = createMmdPhysics(doc.rigidBodies, doc.joints, binding, {});
  eq('夹具：零旋转限位关节 = 132（数据本身全 0/0）', locked.countZeroRotationJoints(), 132);
  eq('夹具：默认 MMD 语义下 132 关节全锁死（有角约束）', locked.stats.activeJoints, 132);
  eq('夹具：动态刚体 = 124', locked.stats.dynamic, 124);
  eq('夹具：运动学刚体 = 26', locked.stats.kinematic, 26);
  eq('夹具：写骨骼数 = 120', locked.writeCount, 120);
  eq('夹具：同心约束 hack 不碰撞（绑定姿势贴合对已被排除）', locked.stats.contactPairs < 20, true);

  // 11.1 MMD 语义（0/0 = 锁死）：物理骨必须与动画骨几乎一致
  {
    const animPos = worldPos.slice();
    const animQuat = worldQuat.slice();
    const t0 = Date.now();
    runFrames(locked, 120);
    const ms = Date.now() - t0;
    check('lock：120 帧耗时 < 1000 ms', ms < 1000, `ms=${ms}`);
    const drift = maxBoneDrift(locked, animPos, animQuat, boneCount);
    check('lock：物理骨 vs 动画骨 旋转差 < 0.01', drift.maxQuat < 0.01, `quat=${drift.maxQuat}`);
    check('lock：物理骨 vs 动画骨 位置差 < 0.2', drift.maxPos < 0.2, `pos=${drift.maxPos}`);
    eq('lock：无 NaN', allFinite(locked.getPositions()), true);
  }

  // 11.2 静态稳定：静止 300 帧后量 120 帧位移 = 0（全睡眠）
  {
    const free = createMmdPhysics(doc.rigidBodies, doc.joints, binding, { freeZeroRotation: true });
    const t0 = Date.now();
    runFrames(free, 300);
    const ms = Date.now() - t0;
    check('free：300 帧 < 1500 ms（≈0.05ms/帧 睡眠后）', ms < 1500, `ms=${ms}`);
    eq('free：全部动态刚体入睡 = 124', free.stats.sleeping, 124);
    eq('free：睡眠后无唤醒', free.stats.wakes, 0);
    const p0 = free.getPositions();
    runFrames(free, 120);
    const p1 = free.getPositions();
    eq('free：静止 120 帧最大位移 = 0（要求 < 阈值）', maxBodyDisp(p0, p1), 0);
    eq('free：无 NaN', allFinite(p1), true);
    eq('free：无粘滞的非有限复位', free.stats.nonFinite, 0);
    check('free：物理接管 120 根骨骼', free.pose.count === 120, `count=${free.pose.count}`);
    check('free：软体不受影响（PMX 2.0 无软体）', doc.stats.softBodyCount === 0);

    // 11.3 摆动：センター 转 30° → 头发/裙摆被物理驱动（物理骨偏离纯动画位姿）
    const animPos = worldPos.slice();
    const animQuat = worldQuat.slice();
    setLocalRotation({ localRot, ensurePose }, center, quatZ(30));
    const beforeSwing = free.getPositions();
    runFrames(free, 90);
    const afterSwing = free.getPositions();
    check('摆动：刚体位置整体变化（被父骨带动的部分）', maxBodyDisp(beforeSwing, afterSwing) > 0.5,
      `disp=${maxBodyDisp(beforeSwing, afterSwing)}`);
    const drift = maxBoneDrift(free, animPos, animQuat, boneCount);
    check('摆动：物理骨偏离纯动画位姿（头发/裙摆真的被物理驱动）', drift.maxPos > 0.05,
      `posDrift=${drift.maxPos}`);
    check('摆动：旋转偏离纯动画 > 0.01', drift.maxQuat > 0.01, `quat=${drift.maxQuat}`);
    check('摆动后：无 NaN', allFinite(afterSwing), true);
    // 收敛：再跑 480 帧，最后 120 帧位移 < 0.01
    runFrames(free, 480);
    const s0 = free.getPositions();
    runFrames(free, 120);
    const s1 = free.getPositions();
    check('摆动后收敛：最后 120 帧 maxDisp < 0.02', maxBodyDisp(s0, s1) < 0.02,
      `disp=${maxBodyDisp(s0, s1)}`);
    eq('摆动后：无粘滞非有限值', free.stats.nonFinite, 0);
  }
}

// ────────────────────────────── main ──────────────────────────────

async function main() {
  const started = Date.now();
  console.log('自研引擎 · PMX（MMD）M4 刚体 + 关节物理 无头测试');
  console.log(`  node ${process.version} · 无浏览器 / 无 jsdom / 无第三方依赖`);
  console.log('  合成夹具：本文件内的骨架 + PMX 写入器（5 骨 / 4 刚体 / 3 关节）');
  console.log('  真实夹具：_fixtures/mmd/模型\\人物\\HK416_Upload_0127\\HK416_V081.pmx（只读；不存在则跳过）');

  testMath();
  testSanitize();
  testStructure();
  testStaticStability();
  testSwingConverge();
  testJointLimits();
  testCollisions();
  testRobustness();
  testSteppingAllocation();
  await testAdapterIntegration();
  testRealFixture();

  const passed = results.filter((r) => r.ok).length;
  const failed = results.length - passed;
  const elapsed = Date.now() - started;
  console.log('\n──────────────────────────────────────────────────────');
  console.log(`结果：${passed} 通过 / ${failed} 失败（共 ${results.length} 条断言，耗时 ${elapsed} ms）`);
  if (failed === 0) {
    console.log('全绿：刚体（球/盒/胶囊）跟随父骨 → 6DOF 关节（锚点/限位/弹簧）→ 固定 1/60s 子步 + 睡眠 '
      + '→ 静止不抖（120 帧位移 0）→ 摆动后收敛 → FK→物理→蒙皮 覆盖骨骼 ✔');
  } else {
    console.log('存在失败断言，请查看上面 ✘ 行：');
    for (const r of results.filter((item) => !item.ok)) console.log(`  - ${r.label}`);
    process.exitCode = 1;
  }
}

main().catch((err) => {
  console.error('\n测试进程异常退出：');
  console.error(err);
  process.exitCode = 1;
});
