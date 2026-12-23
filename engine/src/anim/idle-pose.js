/**
 * idle-pose.js —— **PMX / MMD 3D 模型的内置程序化待机动作**（task-34，自研、零依赖）。
 *
 * 为什么需要它：3D 卡经常只有模型、没有 VMD 动作。没有动作时模型就是一张「站着的 T/A 姿态照片」，
 * 完全没有「活着」的感觉。这个文件用**正弦 + 状态机**现场生成一套保守的待机：呼吸 / 重心摆动 /
 * 头部微动与偶尔歪头 / 眨眼 / 口型，全部写进适配器已有的骨骼局部姿势与 morph 权重热路径
 * （`setBonePose()` + `applyMorphWeights()`），**不引入任何新依赖、不每帧分配对象**。
 *
 * ── 跨模型通用（硬约束）─────────────────────────────────────────────────────
 * 1. **骨名不用写死**：一律经 `src/anim/mmd-standard.js` 的语义字典解析
 *    （`center`/`upperBody`/`upperBody2`/`neck`/`head`/`shoulder.L/R`/`arm.L/R`/`elbow.L/R`），
 *    日文标准名 / 英文 / 简体中文 / 罗马字 / 结构回退都在那一份字典里，本文件只认语义 id；
 * 2. **振幅一律「模型高度百分比」**：`STANDARD_MOTION_DEFAULTS` 是唯一一套默认值，
 *    `units = height × percent / 100`；角度是绝对值（角度与尺度无关）；
 *    **没有任何按模型写死的数字**（Q 版 7.9 和正常身高 21 用同一组参数，见 §13.2 实测）；
 * 3. **morph 也不写死名字**：眨眼/口型走 `src/anim/mmd-expression.js` 的语义组
 *    （`blink` / `mouth.a` / `mouth`），没有对应 morph 时**跳过并计数**（`stats.blinkSkipped`），绝不崩。
 *
 * ── v1.1.0：自然站姿（rest pose）+ 通用骨骼触碰（poke）─────────────────────
 * 4. **自然站姿**（`restPose`）：三维卡常见的绑定姿势是 T/A 姿态（双臂平举或半举），
 *    只叠 0.x° 的呼吸微动 = 用户说的「双手僵硬伸开」。所以待机层在**绑定姿势之上**再叠一层
 *    静态偏移：上臂向下、略向前，前臂微屈，肩略下沉 —— 全部用语义骨名 + 角度常量；
 *    「向下」的方向与幅度**按绑定几何自动定**（`_armBindGeometry`：上臂→前臂的绑定方向
 *    决定左右镜像的符号，也决定该模型已经下沉了多少度），所以 T 姿态与 A 姿态模型都成立，
 *    不会把一根本来已经垂下的手臂再转进身体里。有 VMD 时整层让位（与呼吸/眨眼同规则）。
 * 5. **骨骼触碰**（`poke(zone)`）：轻点角色 → 头（点头 + 侧摆 + 一次眨眼/轻呼气）/
 *    身（前后倾 + 重心轻移）/ 手臂（`arm`/`arm.L`/`arm.R` 小幅抬起）做一次
 *    `durationSec`（默认 0.4s）的「快起慢回」包络。它**加在待机的角度上**（同一个
 *    `_writeBone` 输出，不是另写一套骨），所以与呼吸/歪头自然叠加；没有对应骨
 *    （如只有 neck 没有 head）时跳过该分量并返回 false，绝不崩。
 *
 * ── v2.0.0：层次感（去「机械正弦」）+ 更丰富的触碰 + 可选心情调制 ─────────────
 * 6. **非对称呼吸**：吸气短、呼气长（`inhaleFraction`，默认 0.42），肩随呼吸微抬/沉；
 *    波形 `poseAsymmetricBreathWave` 归一化到 ±1，**峰值不变**（仍受高度百分比振幅与安全阀约束）。
 * 7. **重心低频漂移**：0.10Hz 主摆 + 0.037Hz 漂移（权重 0.3）叠加，归一化后 |sway| ≤ 1；
 *    上身**反相**侧倾 + 反向位移（骨盆动、上身微微反向补偿），不是整体一起晃。
 * 8. **头部随机微目标**：视线左右扫 / 点头（1~3°/次），间隔随机 4~10s，与歪头事件错开
 *    （任一方要开始时把另一方推开，保证不同时发生）。
 * 9. **手臂**：前后轻摆（0.07Hz，左右错相位）+ 肘随呼吸开合（带左右符号，叠在站姿上）。
 * 10. **双连眨**：自然眨眼结束时按 `doubleChance`（默认 0.15）概率追加第二次（间隔 0.16s），
 *    仍保持 2.5~5.5s 的随机间隔；固定 seed 完全可复现。
 * 11. **连续触碰**：`chainWindowSec`（0.4s）内同区连点复用方向/手臂侧别，权重叠加并封顶
 *    `maxStack`（默认 1.6），不抖、不超过安全阀。
 * 12. **心情调制**（可选）：参数总线 `mood`（或 `setMood()`）→ happy 头部微动更活跃、
 *    sad 呼吸更慢；系数平滑过渡，未知心情按 neutral。不传 `mood` 时行为与中性完全一致。
 * 13. **热路径零分配**：`update()` 内不创建任何对象/数组/闭包（触碰包络写进复用的
 *    `_pokeOut`，morph 条目复用 `_morphEntries`）。
 *
 * ── v2.1.0：偶发小动作池（降低「永远只有呼吸+眨眼」的单调感）────────────────────
 * 14. **偶发动作池**（`actions`）：每 30~90s 低概率触发一次 2~3 秒的小动作，三种：
 *    - `glanceAround` 左右张望（头/上身左右扫视，偏航为主）；
 *    - `phonePeek` 偷看手机（低头 + 上身前倾 + 单臂微抬屈肘）；
 *    - `stretch` 伸懒腰（双臂微抬 + 挺胸后仰 + 抬头 + 重心/双肩微升）。
 *    概率 `probabilities` 默认 0.40 / 0.35 / 0.25（按权重归一化），固定 seed 可复现；
 *    动作开始时自动推开/取消头部微目标与歪头，避免叠在一起；所有分量仍走同一套
 *    `_clampAngle` / `_angleScale` / `_clampShift` 安全阀（≤ `maxAngleDeg`、`maxShiftPercent`）
 *    与 `blend`；热路径零分配（写进复用的 `_actionOut`）。有 VMD 时整层让位（同既有规则）。
 * 15. `getInfo().actions` 暴露动作名、标签、概率、间隔、当前动作与统计。
 *
 * ── v2.2.0：overlay 模式（与 v3 烘焙待机共存，2026-12-17）─────────────────────
 * 16. `setOverlayMode(true)` 后 `update()` 只输出**自然站姿 restPose + poke 触碰 + 偶发动作池**
 *    （不输出呼吸/重心/头微目标/摆臂/歪头/眨眼/口型）；骨骼写入走 `target.addBonePose()`（若存在），
 *    把增量叠加到烘焙 idle 先写好的骨姿势上（同一骨骼只写一次，烘焙为准、程序化为增量）。
 *    用于 v3 `idle.json` 生效时保留自然站姿与 `poke()`（`PmxAdapter` 自动开启；见 pmx.js）。
 *
 * ── v2.3.0：通用动作库 12 个 + 更自然的保持段（2026-12-17）─────────────────────────────
 * 17. `IDLE_ACTIONS` 扩到 12 个：旧 glanceAround/phonePeek/stretch + nod/bow/thinkTilt/wave/
 *     armSway/weightShift/happyBounce/lookHands/collarFix。全部只读语义骨 id + 高度百分比/角度常量，
 *     默认概率和为 1；`_actionAmp` 统一成一张表（kind + 相位 + 归一化通道），`_actionEnvelope` 按 kind
 *     生成包络；保持段带副振荡/相位差（不是冻结帧），单臂动作由 `_actionDir` 选左右，collarFix 有主副手差；
 *     `_actionOut` 增加 `centerRoll`；`getInfo().actions.stats.counts` 覆盖 12 类，旧字段保留。
 * 18. 与呼吸/重心、烘焙 idle overlay、触碰同一通道相加；每骨动态仍受 ≤ `maxAngleDeg`（默认 12°）/
 *     `maxShiftPercent`（默认 1.2% 高）安全阀约束；VMD 让位、release/reset/configure 归零或重排。
 *
 * ── v2.4.0：手势动作 6 个（解析二骨 IK，参考可露凯整备室/休息室动作，2026-12-17）─────────────
 * 19. `IDLE_ACTIONS` 扩到 18 个：追加 salute / handOnHead / armsCrossed / handOnHip / stretchBig /
 *     inspect（索引 13..18）。前 12 个动作行为不变，默认权重按 0.68 等比微缩以给新 6 个让出 0.32
 *     （glanceAround 0.0952、phonePeek 0.068 …；归一化后和仍为 1）。
 * 20. 手势动作 = 现有头/躯干/中心/肩通道（仍受 12° / 1.2% 安全阀）**加上**手臂解析二骨 IK
 *     （`solveIdleArmIk`：上臂+前臂到腕目标、极向量定肘，见 `docs/CLUKAY_ACTIONS_REF.md`）。
 *     目标点在「胸（upperBody2）坐标系」里由**语义骨绑定位置 + 头高（neck→head）归一化**推出：
 *     帽檐/太阳穴/头顶/嘴/胸前/腰侧/举过头顶，全部没有模型名特判。IK 姿态在构造/configure 时
 *     预计算成每侧「上臂/前臂局部四元数」；热路径只做「站姿+微动四元数 ↔ 手势四元数」的 slerp
 *     与很小的保持段晃动，**仍然零分配**。
 * 21. 两层安全阀：① 原有 `maxAngleDeg`（默认 12°）/`maxShiftPercent`（默认 1.2% 高）对连续微动、
 *     触碰与旧 12 个动作**完全不变**（`stats.maxAngleDeg` 口径不变）；② 新手势层有独立上限
 *     `gestures.maxAngleDeg`（默认 165°，上臂/前臂局部旋转）、`gestures.maxElbowBendDeg`
 *     （默认 150°）、目标可达半径钳制 `gestures.reachMaxRatio=0.985`；手势实际旋转角另记
 *     `stats.gestureMaxAngleDeg`。`blend` 对四元数按「从单位四元数 slerp」等比缩放。
 * 22. 单个动作配置里可调：分段时长 inSec/holdSec/outSec、`hand`（auto/L/R/both）、头/躯干/重心/
 *     肩通道度数、`oscArmDeg`/`oscElbowDeg`/`cycles`/`phase`（保持段小晃动）、目标微调
 *     `offsetSidePercent`/`offsetLiftPercent`/`offsetForwardPercent`（高度百分比；forward 为向前）。
 *     `getInfo().actions.gestures` 暴露每个手势的腕目标、可达性、预测误差、上臂/肘旋转角。
 *
 * ── 与 VMD 的关系 ──────────────────────────────────────────────────────────
 * 有 VMD 播放器时**默认不叠加**（两套驱动会打架）：由 `PmxAdapter.updateAnimation()` 判断，
 * 挂上播放器就 `release()` 并暂停本模块，`stopVmd()` 之后自动恢复。
 *
 * ── 权重 / 混合 ────────────────────────────────────────────────────────────
 * `blend`（0~1）把**所有**输出（骨骼角、位移、morph 权重）整体缩放；`blend = 0` 等价于绑定位，
 * 留给以后做「待机 ↔ 动作」交叉淡化。
 *
 * 用法：
 * ```js
 * import { IdlePose } from './src/anim/idle-pose.js';
 * const idle = new IdlePose(adapter);            // 需要一个已 load 的 PmxAdapter（见下「target 契约」）
 * idle.setEnabled(true);
 * idle.update(1 / 60, { mouthOpen: 0.4 });       // 每帧：dt 秒 + 参数总线快照
 * idle.release();                                // 交还姿势（回到绑定姿势）
 * ```
 *
 * target 契约（鸭子类型，`PmxAdapter` 满足；测试里可以用极简替身）：
 *  - `model`：`parsePmx()` 的文档（`bones` / `morphs`）；
 *  - `skeleton`：`{ count, localRot, localTrans }`（本模块不直接写，只用来断言索引）；
 *  - `setBonePose(index, qx, qy, qz, qw, tx, ty, tz)`：写骨骼局部姿势（绝对）；
 *  - `applyMorphWeights(entries)`（可选，优先用）或 `applyMorph(index, weight)`。
 */

import {
  resolveBoneInModel,
  getStandardInfo,
  STANDARD_MOTION_DEFAULTS,
} from './mmd-standard.js';
import { resolveExpressions } from './mmd-expression.js';

/** 本模块的版本（写进 `getIdleInfo()` / 报告，便于回溯） */
export const IDLE_VERSION = '2.4.0';

/**
 * 语义骨 id（按驱动角色命名；左右侧别由 `mmd-standard.js` 展开成 `shoulder.L` 这类 id）。
 * 缺任何一根都不报错：对应动作自动跳过（Q 版/四足模型经常只有一部分）。
 */
export const IDLE_BONE_IDS = Object.freeze([
  'center', 'upperBody', 'upperBody2', 'neck', 'head', 'shoulder.L', 'shoulder.R', 'arm.L', 'arm.R',
]);

/**
 * **只做自然站姿**的额外语义骨（不参与呼吸/眨眼那套 9 个角色的统计口径）。
 *
 * 为什么单独一张表：前臂微屈要写 `ひじ`（elbow），但它不该算进「待机角色 9 根」的
 * 验收口径（既有测试/报告都按 9 个角色统计）。找不到这些骨时静默跳过（手臂照样下垂）。
 */
export const IDLE_REST_BONE_IDS = Object.freeze(['elbow.L', 'elbow.R']);

/** 骨骼触碰的分区（与真机宿主页的命中分区同名同义；`arm` 可选命中 `arm.L`/`arm.R`） */
export const IDLE_POKE_ZONES = Object.freeze(['head', 'body', 'arm']);

/** 心情/情绪名（`mood` 参数总线可传；未知名字回退 neutral） */
export const IDLE_MOODS = Object.freeze(['neutral', 'happy', 'sad', 'angry', 'relaxed']);

/**
 * 偶发动作池的规范名（顺序固定；权重/统计按它）。
 * v2.1.0 的前三个保持索引 1/2/3 不变；v2.3.0 追加 9 个语义骨动作。
 */
export const IDLE_ACTIONS = Object.freeze([
  'glanceAround', 'phonePeek', 'stretch',
  'nod', 'bow', 'thinkTilt', 'wave', 'armSway', 'weightShift', 'happyBounce', 'lookHands', 'collarFix',
  'salute', 'handOnHead', 'armsCrossed', 'handOnHip', 'stretchBig', 'inspect',
]);

/**
 * v2.4.0 手势动作（索引 13..18）：除了旧通道外还输出手臂 IK 四元数（`_actionOut.gestureL/R`）。
 * 单臂自动左右：salute / handOnHead / handOnHip；双手：armsCrossed / stretchBig / inspect。
 */
export const IDLE_GESTURE_ACTIONS = Object.freeze([
  'salute', 'handOnHead', 'armsCrossed', 'handOnHip', 'stretchBig', 'inspect',
]);

/** v2.4.0 每个手势在模型绑定几何上取的锚点（见 `_buildGesturePlan`） */
const GESTURE_ANCHORS = Object.freeze({
  salute: 'brim', handOnHead: 'crown', armsCrossed: 'cross', handOnHip: 'hip',
  stretchBig: 'overhead', inspect: 'inspect',
});

/** 偶发动作的中文标签（报告/调试用） */
export const IDLE_ACTION_LABELS = Object.freeze({
  glanceAround: '左右张望',
  phonePeek: '偷看手机',
  stretch: '伸懒腰',
  nod: '点头回应',
  bow: '轻微鞠躬',
  thinkTilt: '歪头思考',
  wave: '轻挥手',
  armSway: '放松摆臂',
  weightShift: '重心转移',
  happyBounce: '开心轻跳',
  lookHands: '低头看手',
  collarFix: '整理衣领',
  salute: '抬手扶帽',
  handOnHead: '摸头挠头',
  armsCrossed: '双手抱臂',
  handOnHip: '单手叉腰',
  stretchBig: '举臂伸懒腰',
  inspect: '托举检视',
});

/**
 * 偶发动作默认概率权重（归一化后和为 1）。
 * v2.4.0：旧 12 个按 0.68 等比微缩（保持原相对比例），新 6 个手势合计 0.32。
 */
const DEFAULT_ACTION_PROBABILITIES = Object.freeze({
  glanceAround: 0.0952,
  phonePeek: 0.068,
  stretch: 0.0612,
  nod: 0.0748,
  bow: 0.0476,
  thinkTilt: 0.068,
  wave: 0.0476,
  armSway: 0.0544,
  weightShift: 0.0612,
  happyBounce: 0.034,
  lookHands: 0.034,
  collarFix: 0.034,
  salute: 0.06,
  handOnHead: 0.06,
  armsCrossed: 0.05,
  handOnHip: 0.05,
  stretchBig: 0.05,
  inspect: 0.05,
});

/** 动作名 → 旧版具名统计字段（`getInfo().actions.stats` 与 `idle.stats.actionX` 双写） */
const ACTION_STAT_KEYS = Object.freeze({
  glanceAround: 'actionGlance',
  phonePeek: 'actionPhonePeek',
  stretch: 'actionStretch',
  nod: 'actionNod',
  bow: 'actionBow',
  thinkTilt: 'actionThinkTilt',
  wave: 'actionWave',
  armSway: 'actionArmSway',
  weightShift: 'actionWeightShift',
  happyBounce: 'actionHappyBounce',
  lookHands: 'actionLookHands',
  collarFix: 'actionCollarFix',
  salute: 'actionSalute',
  handOnHead: 'actionHandOnHead',
  armsCrossed: 'actionArmsCrossed',
  handOnHip: 'actionHandOnHip',
  stretchBig: 'actionStretchBig',
  inspect: 'actionInspect',
});

/**
 * 设计频率（Hz）。这是 3D 待机的**设计指标**（task-34）：呼吸 0.25Hz、重心摆动 0.1Hz、
 * 头部微动 0.15Hz；v2.0 新增重心低频漂移 0.037Hz（与主摆叠加）与手臂前后轻摆 0.07Hz。
 * `STANDARD_MOTION_DEFAULTS` 里的 `periodSec`（3.6 / 6.2 / 5.0 秒）是同一套动作的另一种
 * 时间写法，需要时用 `options.*` 覆盖（`hz` 字段；`hz = 1 / periodSec`）。
 */
export const IDLE_FREQUENCIES = Object.freeze({
  breathing: 0.25,
  sway: 0.1,
  head: 0.15,
  /** v2.0：重心低频漂移（与 0.10Hz 主摆叠加 → 不完全周期） */
  swayDrift: 0.037,
  /** v2.0：手臂前后轻摆 */
  armSwing: 0.07,
});

/** 口型元音顺序（`mouthVowel: 'auto'` 时按这个顺序循环） */
export const IDLE_MOUTH_VOWELS = Object.freeze(['a', 'i', 'u', 'e', 'o']);

/**
 * v2.0 心情系数（中性 = 全 1，不改变任何既有行为）。
 *  - headGain：头部连续微动 + 随机微目标的幅度倍率（happy 更活跃）
 *  - breathRate：呼吸相位速度倍率（sad 更慢）
 *  - targetIntervalScale：头部随机微目标的间隔倍率（happy 更频繁）
 * 允许 `mood.table` 覆盖；数值在构造时钳到安全范围（headGain 0.5~1.6、breathRate 0.5~1.5、
 * targetIntervalScale 0.5~2），所以心情不会突破安全阀。
 */
const DEFAULT_MOOD_FACTORS = Object.freeze({
  neutral: Object.freeze({ headGain: 1, breathRate: 1, targetIntervalScale: 1 }),
  happy: Object.freeze({ headGain: 1.3, breathRate: 1.06, targetIntervalScale: 0.8 }),
  sad: Object.freeze({ headGain: 0.85, breathRate: 0.8, targetIntervalScale: 1.2 }),
  angry: Object.freeze({ headGain: 1.12, breathRate: 1.14, targetIntervalScale: 0.9 }),
  relaxed: Object.freeze({ headGain: 0.95, breathRate: 0.9, targetIntervalScale: 1.1 }),
});

const idleDEG = Math.PI / 180;

/**
 * 一套默认待机参数（振幅全部来自 `STANDARD_MOTION_DEFAULTS`，本文件只加**频率**与几个
 * 状态机开关；不按模型调任何数字）。
 *
 * @returns {object} 不可变默认值（每次构造时深拷贝成运行时配置）
 */
export function idleDefaults() {
  const d = STANDARD_MOTION_DEFAULTS;
  return {
    version: IDLE_VERSION,
    enabled: true,
    blend: 1,
    /** 抖动种子：固定种子 → 眨眼/歪头序列可复现（测试与截图都要确定性） */
    seed: 0x2f6e2b1,
    breathing: {
      hz: IDLE_FREQUENCIES.breathing,
      centerLiftPercent: d.breathing.centerLiftPercent,
      chestLiftPercent: d.breathing.chestLiftPercent,
      headBobPercent: d.breathing.headBobPercent,
      chestPitchDeg: d.breathing.chestPitchDeg,
      /** v2.0：非对称呼吸——吸气占周期比例（<0.5 → 吸气短、呼气长；0.42 ≈ 1.68s / 2.32s） */
      inhaleFraction: 0.42,
      /** v2.0：肩部随呼吸联动（吸气微抬、呼气回沉；角度） */
      shoulderLiftDeg: 0.8,
    },
    sway: {
      hz: IDLE_FREQUENCIES.sway,
      centerShiftPercent: d.sway.centerShiftPercent,
      centerRollDeg: d.sway.centerRollDeg,
      /** v2.0：上身**反相**侧倾幅度（重心移 +X 时上身向反方向微倾；v1 为同相 0.54°） */
      chestRollDeg: 0.4,
      shoulderRollDeg: 0.5,
      armRollDeg: 0.8,
      /** v2.0：低频漂移（第二频率叠加，避免完全周期感；归一化后 |sway| ≤ 1） */
      driftHz: IDLE_FREQUENCIES.swayDrift,
      driftWeight: 0.3,
      driftPhase: 1.7,
      /** v2.0：上身位移反相补偿（重心 +X 时上身局部 −X；比例相对 centerShiftX） */
      upperCounterShiftRatio: 0.18,
    },
    head: {
      hz: IDLE_FREQUENCIES.head,
      yawDeg: d.headMotion.yawDeg,
      pitchDeg: d.headMotion.pitchDeg,
      rollDeg: d.headMotion.rollDeg,
      neckShare: 0.35,        // 脖子分担多少（0 = 只动头）
    },
    /**
     * v2.0 随机微目标：视线左右扫 / 点头，每次 1~3°、间隔随机 4~10s；
     * 与歪头事件错开（staggerSec 内不重叠）。事件形状：进 inSec / 停 holdSec / 回 outSec。
     */
    headTarget: {
      enabled: true,
      minIntervalSec: 4,
      maxIntervalSec: 10,
      yawDeg: 3,
      pitchDeg: 2.2,
      minAmpDeg: 1,
      inSec: 0.55,
      holdSec: 1.0,
      outSec: 0.75,
      staggerSec: 1.0,
    },
    /** v2.0 手臂：前后轻摆（叠在站姿 forward 之上）+ 肘随呼吸微动（带左右符号） */
    arm: {
      swingDeg: 1.8,
      swingHz: IDLE_FREQUENCIES.armSwing,
      swingPhase: 0.6,
      elbowBreathDeg: 0.35,
    },
    /** 偶尔歪头的「事件」：每 7~15 秒来一次，进去 0.7s / 保持 1.0s / 回来 0.9s */
    tilt: {
      minPeriodSec: 7,
      maxPeriodSec: 15,
      inSec: 0.7,
      holdSec: 1.0,
      outSec: 0.9,
      rollDeg: 5.5,
    },
    blink: {
      minPeriodSec: d.blink.periodMinSec,
      maxPeriodSec: d.blink.periodMaxSec,
      closeSec: d.blink.closeSec,   // 单次眨眼 120ms
      holdSec: d.blink.holdSec,
      /** v2.0：约 15% 概率双连眨（自然眨眼结束时判定；双连眨的第二次不再连判） */
      doubleChance: 0.15,
      doubleGapSec: 0.16,
    },
    mouth: {
      openGain: d.mouth.openGain,
      smoothing: d.mouth.smoothing,  // 0~1：越小越跟手（时间常数 ≈ smoothing × 0.25s）
      vowel: 'a',                    // 'a'|'i'|'u'|'e'|'o'|'auto'|'group'（口パク）
      /** 'auto' 时每个元音的驻留时长（秒） */
      vowelHoldSec: 0.14,
    },
    /** 可选：头部朝参数总线 `lookX/lookY`（触摸点）微转 */
    look: {
      enabled: true,
      yawDeg: 3,
      pitchDeg: 2,
    },
    /**
     * **通用自然站姿（绑定姿势偏移）**——T/A 姿态的「解药」。
     *
     * 语义（全部相对**绑定姿势**，单位：度；左右镜像由绑定几何自动定）：
     *   armDownDeg      上臂向下旋（离开水平线）；默认 38°（验收口径 35~42°）
     *   armForwardDeg   上臂略向前（自然站立时手臂在身体侧面稍靠前）
     *   shoulderDownDeg 肩略下沉（否则肩线还是「端起来」的）
     *   shoulderForwardDeg 肩略向前（内收感）
     *   elbowBendDeg    前臂微屈（验收口径 8~15°）
     *   maxTotalArmDownDeg 上臂相对水平线的**总**下沉上限：绑定姿势本身已经是 A 姿态时
     *                   （实测 HK416 绑定就有 36.4°），补到 66° 就停 —— 真机/离线 A/B 实测
     *                   （<local-workdir>/_scratch/pmx-natural/variants-sheet*.png）：再往下手会钻进大衣里、
     *                   袖子和衣摆糊成一片；66° ≈ 距垂直 24°，是宽外套角色「手臂自然下垂
     *                   且手可见」的通用值。T 姿态模型则完整吃到 armDownDeg（38°）。
     * `enabled:false` → 完全回到「只叠微动」的旧行为（A/B 对照用）。
     */
    restPose: {
      enabled: true,
      armDownDeg: 38,
      armForwardDeg: 6,
      shoulderDownDeg: 3.5,
      shoulderForwardDeg: 2,
      elbowBendDeg: 14,
      maxTotalArmDownDeg: 66,
    },
    /**
     * **通用骨骼触碰**（点头/身 → 有反应）：一次 `durationSec` 的「快起慢回」包络，
     * 加在待机角度上（与呼吸/歪头叠加，不是覆盖）。角度是绝对值。
     */
    poke: {
      durationSec: 0.4,
      headPitchDeg: 6.5,      // 点头
      headRollDeg: 4.5,       // 侧摆（每次随机左右）
      neckShare: 0.45,        // 脖子分担多少（0 = 只动头）
      bodyPitchDeg: 3.5,      // 上身前后倾
      bodyRollDeg: 1.2,
      /** v2.0：身体触碰附带的重心轻移 / 骨盆侧倾 */
      bodyShiftPercent: 0.28,
      bodyCenterRollDeg: 0.5,
      /** v2.0：手臂触碰（arm / arm.L / arm.R）小幅抬起 + 前摆 + 屈肘 */
      armRaiseDeg: 8,
      armForwardDeg: 3,
      armElbowDeg: 4,
      /** v2.0：头触碰附带的一次轻呼气（轻微含胸 / 沉肩 / 重心微降） */
      headExhaleChestDeg: 0.5,
      headExhaleShoulderDeg: 0.5,
      headExhalePercent: 0.08,
      /** v2.0：连续互动——chainWindowSec 内同区连点复用方向并叠加权重，封顶 maxStack（不抖） */
      chainWindowSec: 0.4,
      maxStack: 1.6,
    },
    /**
     * v2.0 心情/情绪调制（可选；来自参数总线 `mood` 或 `setMood()`，缺省 neutral 不改变既有行为）。
     * 系数按 smoothSec 时间常数平滑过渡，避免心情切换时动作跳变。
     */
    mood: {
      enabled: true,
      default: 'neutral',
      smoothSec: 0.7,
      table: {
        neutral: { ...DEFAULT_MOOD_FACTORS.neutral },
        happy: { ...DEFAULT_MOOD_FACTORS.happy },
        sad: { ...DEFAULT_MOOD_FACTORS.sad },
        angry: { ...DEFAULT_MOOD_FACTORS.angry },
        relaxed: { ...DEFAULT_MOOD_FACTORS.relaxed },
      },
    },
    /**
     * v2.1.0 偶发小动作池（低概率、短时长、全部在安全阀内）：
     * 每 `minIntervalSec~maxIntervalSec` 秒按 `probabilities` 权重抽一个动作（下次从本次
     * **开始时刻**起算，保证相邻两次动作的开始间隔就在 30~90s 内）。参数均为绝对值/范围分数。
     */
    actions: {
      enabled: true,
      minIntervalSec: 30,
      maxIntervalSec: 90,
      probabilities: { ...DEFAULT_ACTION_PROBABILITIES },
      /** 左右张望：头/上身左右扫视（正负对称），头略低一点 */
      glanceAround: {
        inSec: 0.5, holdSec: 2.5, outSec: 0.6,
        yawDeg: 9, pitchDeg: 1.2, bodyYawDeg: 2.4, bodyRollDeg: 0.8,
      },
      /** 偷看手机：低头 + 上身前倾 + 右手微抬屈肘（单手，dir 随机左右） */
      phonePeek: {
        inSec: 0.65, holdSec: 1.8, outSec: 0.75,
        headPitchDeg: 7.5, headYawDeg: 2.8, headRollDeg: 1.8,
        bodyPitchDeg: 2.2, bodyRollDeg: 0.6, centerShiftPercent: 0.1,
        armRaiseDeg: 9, armForwardDeg: 6, elbowBendDeg: 14, shoulderLiftDeg: 0.6,
      },
      /** 伸懒腰：双臂微抬 + 双肘微屈 + 挺胸后仰 + 抬头 + 重心/双肩微升 */
      stretch: {
        inSec: 1.0, holdSec: 1.2, outSec: 1.1,
        armRaiseDeg: 15, armForwardDeg: 1.2, elbowBendDeg: 5,
        headPitchDeg: 3.5, bodyPitchDeg: 2.4,
        centerLiftPercent: 0.16, shoulderLiftDeg: 1.6,
      },
      /** 点头回应：低头—轻停—抬回；带一点二次点头的节奏变化（不是机械往返） */
      nod: {
        inSec: 0.32, holdSec: 0.42, outSec: 0.52,
        headPitchDeg: 7.2, bodyPitchDeg: 0.9, shoulderLiftDeg: 0.25,
      },
      /** 轻微鞠躬：上身前倾 + 低头 + 重心略后 + 双臂自然前收 */
      bow: {
        inSec: 0.7, holdSec: 0.75, outSec: 0.95,
        bodyPitchDeg: 4.0, headPitchDeg: 5.2, centerShiftPercent: 0.16,
        armForwardDeg: 1.8, shoulderLiftDeg: 0.35,
      },
      /** 歪头思考：头侧倾 + 轻偏转/微低，单臂轻抬屈肘，躯干反向平衡 */
      thinkTilt: {
        inSec: 0.8, holdSec: 1.7, outSec: 0.9,
        headRollDeg: 8.5, headYawDeg: 3.5, headPitchDeg: 2.6,
        bodyRollDeg: 1.1, armRaiseDeg: 5.2, armForwardDeg: 3.8, elbowBendDeg: 8.5,
        shoulderLiftDeg: 0.55,
      },
      /** 轻挥手：单臂抬起 + 前臂/上臂轻微交替摆动；另一侧基本不动 */
      wave: {
        inSec: 0.5, holdSec: 1.5, outSec: 0.65,
        armRaiseDeg: 11.5, armForwardDeg: 4.2, elbowBendDeg: 9.5,
        elbowWaveDeg: 7.0, armWaveDeg: 3.8, waveCycles: 2.25,
        headRollDeg: 2.4, headYawDeg: 1.8, bodyRollDeg: 0.8, shoulderLiftDeg: 0.8,
      },
      /** 放松摆臂：前后轻摆，左右相位错开（不机械同步）；躯干/头轻随动 */
      armSway: {
        inSec: 0.65, holdSec: 2.1, outSec: 0.85,
        armSwayDeg: 4.2, elbowSwayDeg: 2.8, cycles: 1.25, phase: 0.85,
        bodyYawDeg: 1.1, headYawDeg: 1.4, headRollDeg: 1.0,
      },
      /** 重心转移：重心横移 + 骨盆/躯干侧倾 + 头反向保持水平；不对称持重 */
      weightShift: {
        inSec: 0.85, holdSec: 1.7, outSec: 0.9,
        centerShiftPercent: 0.62, centerRollDeg: 1.5,
        bodyRollDeg: 1.8, headRollDeg: 1.6, armRaiseDeg: 1.0, shoulderLiftDeg: 0.45,
      },
      /** 开心轻跳/晃身：两次小幅重心起伏 + 双肩轻抬 + 轻抬双臂/屈肘 + 头轻歪 */
      happyBounce: {
        inSec: 0.45, holdSec: 1.25, outSec: 0.7,
        centerLiftPercent: 0.46, bounceCycles: 2,
        bodyPitchDeg: 1.2, headPitchDeg: 1.8, headRollDeg: 3.0,
        armRaiseDeg: 6.0, armForwardDeg: 2.2, elbowBendDeg: 7.5,
        shoulderLiftDeg: 1.3, bodyRollDeg: 0.7,
      },
      /** 低头看手：头微低并朝手的方向转，单臂抬起/前收/屈肘（看腕/手） */
      lookHands: {
        inSec: 0.75, holdSec: 1.5, outSec: 0.85,
        headPitchDeg: 6.8, headYawDeg: 4.2, headRollDeg: 2.2,
        bodyPitchDeg: 1.1, armRaiseDeg: 7.0, armForwardDeg: 6.0, elbowBendDeg: 10.0,
        shoulderLiftDeg: 0.4,
      },
      /** 整理衣领：双手抬到胸前（幅度一高一低）、头微低看衣领、躯干轻转 */
      collarFix: {
        inSec: 0.65, holdSec: 1.45, outSec: 0.9,
        headPitchDeg: 5.5, headYawDeg: 2.6, headRollDeg: 2.2,
        bodyPitchDeg: 0.8, bodyYawDeg: 1.1,
        armRaiseDeg: 8.5, armRaiseAltDeg: 6.2,
        armForwardDeg: 6.0, armForwardAltDeg: 5.2,
        elbowBendDeg: 10.0, elbowBendAltDeg: 8.2,
        shoulderLiftDeg: 0.6, cycles: 1.1, phase: 0.9,
      },
      // ── v2.4.0 手势动作（IK）：参考可露凯整备室 180.7–184.0s / 休息室 441–533s 等片段 ──
      /** 抬手扶帽檐/敬礼式：快抬 → 停住整理（头微低/侧倾）→ 慢放；单臂（dir 选左右） */
      salute: {
        inSec: 0.48, holdSec: 1.55, outSec: 0.75,
        hand: 'auto',
        headPitchDeg: 3.2, headRollDeg: 5.5, headYawDeg: 2.4,
        bodyPitchDeg: 0.8, bodyRollDeg: 1.1, bodyYawDeg: 1.2,
        centerShiftPercent: 0.22, centerLiftPercent: 0.05, shoulderLiftDeg: 1.8,
        oscArmDeg: 0.8, oscElbowDeg: 2.2, cycles: 1.25, phase: 0.4,
        offsetSidePercent: 0, offsetLiftPercent: 0, offsetForwardPercent: 0,
      },
      /** 摸头/挠头：一手搭在头顶侧 + 头歪向手、重心轻偏；保持段有一下一下的轻挠 */
      handOnHead: {
        inSec: 0.55, holdSec: 1.75, outSec: 0.8,
        hand: 'auto',
        headPitchDeg: 2.0, headRollDeg: 7.0, headYawDeg: 2.6,
        bodyPitchDeg: 0.5, bodyRollDeg: 1.3, bodyYawDeg: 1.0,
        centerShiftPercent: 0.28, centerLiftPercent: 0.03, shoulderLiftDeg: 2.0,
        oscArmDeg: 1.1, oscElbowDeg: 2.8, cycles: 1.6, phase: 0.7,
        offsetSidePercent: 0, offsetLiftPercent: 0, offsetForwardPercent: 0,
      },
      /** 双手抱臂：双臂在胸前交叉，头和下巴微收，肩放松；保持段只有很轻的呼吸式晃动 */
      armsCrossed: {
        inSec: 0.6, holdSec: 1.9, outSec: 0.8,
        hand: 'both',
        headPitchDeg: 4.2, headRollDeg: 2.2, headYawDeg: 1.2,
        bodyPitchDeg: 0.7, bodyRollDeg: 0.6, bodyYawDeg: 0.8,
        centerShiftPercent: 0.14, centerLiftPercent: 0.0, shoulderLiftDeg: 1.0,
        oscArmDeg: 0.5, oscElbowDeg: 1.4, cycles: 1.0, phase: 0.2,
        offsetSidePercent: 0, offsetLiftPercent: 0, offsetForwardPercent: 0,
      },
      /** 单手叉腰：一手扶在腰/胯侧、肘外张 + 重心压向同侧、上身反向平衡、头轻转；dir 选左右 */
      handOnHip: {
        inSec: 0.55, holdSec: 1.9, outSec: 0.8,
        hand: 'auto',
        headPitchDeg: 1.0, headRollDeg: 1.8, headYawDeg: 3.2,
        bodyPitchDeg: 0.5, bodyRollDeg: 1.8, bodyYawDeg: 1.4,
        centerShiftPercent: 0.55, centerLiftPercent: 0.04, shoulderLiftDeg: 0.9,
        oscArmDeg: 0.7, oscElbowDeg: 1.8, cycles: 0.9, phase: 0.5,
        offsetSidePercent: 0, offsetLiftPercent: 0, offsetForwardPercent: 0,
      },
      /** 举臂伸懒腰：双手向上（微 V）伸开、头后仰、上身后弓、重心上浮；保持段有缓慢的再伸一下 */
      stretchBig: {
        inSec: 0.9, holdSec: 1.5, outSec: 1.0,
        hand: 'both',
        headPitchDeg: 6.5, headRollDeg: 1.4, headYawDeg: 0.8,
        bodyPitchDeg: 3.0, bodyRollDeg: 0.8, bodyYawDeg: 0.6,
        centerShiftPercent: 0.08, centerLiftPercent: 0.34, shoulderLiftDeg: 2.6,
        oscArmDeg: 1.3, oscElbowDeg: 2.6, cycles: 0.85, phase: 0.3,
        offsetSidePercent: 0, offsetLiftPercent: 0, offsetForwardPercent: 0,
      },
      /** 托举检视：双手在胸前托着（像看平板/检视东西）、头低下去看；保持段双手轻抬/轻转 */
      inspect: {
        inSec: 0.6, holdSec: 1.85, outSec: 0.8,
        hand: 'both',
        headPitchDeg: 8.0, headRollDeg: 2.4, headYawDeg: 1.8,
        bodyPitchDeg: 1.5, bodyRollDeg: 0.5, bodyYawDeg: 0.8,
        centerShiftPercent: 0.1, centerLiftPercent: 0.02, shoulderLiftDeg: 0.7,
        oscArmDeg: 0.9, oscElbowDeg: 2.4, cycles: 1.3, phase: 0.9,
        offsetSidePercent: 0, offsetLiftPercent: 0, offsetForwardPercent: 0,
      },
    },
    /**
     * v2.4.0 手势层（手臂解析二骨 IK）安全阀与可达半径限制。只作用于 6 个手势动作的
     * 上臂/前臂四元数输出；旧有的 `maxAngleDeg`（12°）/`maxShiftPercent`（1.2%）对
     * 连续微动、触碰、旧 12 个动作完全不变。
     */
    gestures: {
      enabled: true,
      /** 上臂/前臂局部旋转角上限（度；相对绑定姿势） */
      maxAngleDeg: 165,
      /** 肘关节弯曲（伸直=0°）上限（度） */
      maxElbowBendDeg: 150,
      /** 腕目标可达半径范围：×(上臂长+前臂长) */
      reachMaxRatio: 0.985,
      reachMinRatio: 0.18,
    },
    /**
     * 每根骨允许的输出上限（度）——**安全阀**，不是调参用：
     * 万一语义解析把某根骨认错（低置信），也不会把模型扭成麻花。
     */
    maxAngleDeg: 12,
    /** 位移安全阀：模型高度的百分比 */
    maxShiftPercent: 1.2,
  };
}

// ─────────────────────────────── 小工具 ───────────────────────────────

function idleNum(value, fallback = 0) {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

function idleClamp(value, lo, hi) {
  const v = idleNum(value, lo);
  return v < lo ? lo : v > hi ? hi : v;
}

function idleClamp01(value) {
  return idleClamp(value, 0, 1);
}

/** 平滑（3t²−2t³），用于眨眼/歪头的进出 */
function smoothstep(t) {
  const x = idleClamp01(t);
  return x * x * (3 - 2 * x);
}

/**
 * v2.0 **非对称呼吸波**（-1..1）：一个周期内吸气占 `inhaleFraction`、其余为呼气。
 *
 * 形状：呼气末（相位 0）= −1 → 吸气平滑升到 +1（相位 = inhaleFraction）→ 呼气平滑回 −1。
 * 两段各自是半余弦，进出导数为 0（无折角）；|wave| ≤ 1，所以峰值与 v1 正弦完全一致
 * （振幅仍由 `STANDARD_MOTION_DEFAULTS` 的高度百分比决定）。`inhaleFraction = 0.5` 时退化为
 * 余弦（-cos(2π·cycles)）。
 *
 * @param {number} cycles 相位（周期数；0.25Hz 下 cycles = 0.25 × t）
 * @param {number} [inhaleFraction] 吸气占周期比例（钳到 0.2~0.8；默认 0.42）
 * @returns {number} -1..1
 */
export function poseAsymmetricBreathWave(cycles, inhaleFraction = 0.42) {
  const cyc = idleNum(cycles, 0);
  const ph = cyc - Math.floor(cyc);
  const f = idleClamp(idleNum(inhaleFraction, 0.42), 0.2, 0.8);
  if (ph < f) return -Math.cos(Math.PI * (ph / f));
  return Math.cos(Math.PI * ((ph - f) / (1 - f)));
}

/**
 * v2.0 **重心波**：主频 + 低频漂移两个不同频率叠加（权重归一化 → |wave| ≤ 1，不放大振幅）。
 * 主频周期由 `sway.hz` 决定，漂移周期由 `sway.driftHz` 决定（0.10 / 0.037 → 不构成简单整数比，
 * 不会每 10 秒完全重复）。
 *
 * @param {number} cycles 主频相位（周期数；sway.hz × t）
 * @param {number} driftCycles 漂移相位（周期数；driftHz × t）
 * @param {number} [driftWeight] 漂移权重 0~1（默认 0.3）
 * @param {number} [driftPhase] 漂移初相（弧度；默认 1.7）
 * @returns {number} -1..1
 */
export function swayWave(cycles, driftCycles, driftWeight = 0.3, driftPhase = 1.7) {
  const w = idleClamp01(idleNum(driftWeight, 0.3));
  return (1 - w) * Math.sin(2 * Math.PI * idleNum(cycles, 0))
    + w * Math.sin(2 * Math.PI * idleNum(driftCycles, 0) + idleNum(driftPhase, 0));
}

/** mulberry32：32 位确定性随机（眨眼/歪头序列固定种子可复现） */
function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** 四元数乘法 out = a ⊗ b（PMX/MMD 用左手系但四元数乘法与手性无关） */
function quatMul(ax, ay, az, aw, bx, by, bz, bw, out) {
  out[0] = aw * bx + ax * bw + ay * bz - az * by;
  out[1] = aw * by - ax * bz + ay * bw + az * bx;
  out[2] = aw * bz + ax * by - ay * bx + az * bw;
  out[3] = aw * bw - ax * bx - ay * by - az * bz;
  return out;
}

/** 模块级 scratch（热路径零分配：每帧最多 9 次欧拉角 → 四元数，不能每次 new 数组） */
const QUAT_SCRATCH = new Float64Array(4);

/**
 * 欧拉角（yaw=绕 Y、pitch=绕 X、roll=绕 Z，**弧度**）→ 四元数 `[x,y,z,w]`。
 * 顺序 `qY ⊗ qX ⊗ qZ`：先滚转、再俯仰、最后偏航（MMD/VMD 的常见习惯，小角度下与顺序无关）。
 * `out` 必须是长度 4 的数组（调用方复用），**不再额外分配**。
 */
function quatFromYawPitchRoll(yaw, pitch, roll, out) {
  const hy = yaw * 0.5;
  const hp = pitch * 0.5;
  const hr = roll * 0.5;
  const sy = Math.sin(hy); const cy = Math.cos(hy);
  const sp = Math.sin(hp); const cp = Math.cos(hp);
  const sr = Math.sin(hr); const cr = Math.cos(hr);
  quatMul(sp, 0, 0, cp, 0, 0, sr, cr, QUAT_SCRATCH);      // qX ⊗ qZ
  quatMul(0, sy, 0, cy, QUAT_SCRATCH[0], QUAT_SCRATCH[1], QUAT_SCRATCH[2], QUAT_SCRATCH[3], out);
  return out;
}

/** 四元数的旋转角（弧度，恒 ≥0） */
function quatAngle(q) {
  const w = Math.abs(idleNum(q[3], 1));
  return 2 * Math.acos(w > 1 ? 1 : w);
}

/** 单位四元数取逆（共轭）写到 out（out 与输入可同引用） */
function quatConjInto(qx, qy, qz, qw, out) {
  out[0] = -qx; out[1] = -qy; out[2] = -qz; out[3] = qw;
  return out;
}

/** 用单位四元数旋转向量 v' = v + 2w(q×v) + 2q×(q×v)，写到 out[0..2] */
function quatRotVecInto(qx, qy, qz, qw, vx, vy, vz, out) {
  const tx = 2 * (qy * vz - qz * vy);
  const ty = 2 * (qz * vx - qx * vz);
  const tz = 2 * (qx * vy - qy * vx);
  out[0] = vx + qw * tx + (qy * tz - qz * ty);
  out[1] = vy + qw * ty + (qz * tx - qx * tz);
  out[2] = vz + qw * tz + (qx * ty - qy * tx);
  return out;
}

/** 单位四元数归一化（防御坏数值；长度过小回退单位四元数） */
function quatNormalizeInto(out) {
  const l = Math.sqrt(out[0] * out[0] + out[1] * out[1] + out[2] * out[2] + out[3] * out[3]);
  if (!(l > 1e-12) || !Number.isFinite(l)) {
    out[0] = 0; out[1] = 0; out[2] = 0; out[3] = 1;
    return out;
  }
  out[0] /= l; out[1] /= l; out[2] /= l; out[3] /= l;
  return out;
}

/**
 * 四元数球面插值 out = slerp(a, b, t)（t 钳到 0..1；a/b 需为单位四元数，out 不得与 a/b 同引用）。
 * 热路径（手势四元数 ↔ 站姿四元数）复用调用方的 Float64Array，零分配。
 */
function quatSlerpInto(ax, ay, az, aw, bx, by, bz, bw, t, out) {
  let k = idleNum(t, 0);
  if (k <= 0) { out[0] = ax; out[1] = ay; out[2] = az; out[3] = aw; return out; }
  if (k >= 1) { out[0] = bx; out[1] = by; out[2] = bz; out[3] = bw; return out; }
  let dot = ax * bx + ay * by + az * bz + aw * bw;
  let sx = bx; let sy = by; let sz = bz; let sw = bw;
  if (dot < 0) { dot = -dot; sx = -sx; sy = -sy; sz = -sz; sw = -sw; }
  let w0;
  let w1;
  if (dot > 0.9995) {
    w0 = 1 - k;
    w1 = k;
  } else {
    const theta = Math.acos(dot > 1 ? 1 : dot);
    const sinT = Math.sin(theta);
    w0 = Math.sin((1 - k) * theta) / sinT;
    w1 = Math.sin(k * theta) / sinT;
  }
  out[0] = ax * w0 + sx * w1;
  out[1] = ay * w0 + sy * w1;
  out[2] = az * w0 + sz * w1;
  out[3] = aw * w0 + sw * w1;
  return quatNormalizeInto(out);
}

/**
 * 从单位向量 u 到单位向量 v 的最短弧旋转（四元数写进 out，零分配）。
 * 反向（≈180°）时绕一个与 u 垂直的轴转半圈（取 u 与某条坐标轴叉积，稳定退化选择）。
 */
function quatFromToInto(ux, uy, uz, vx, vy, vz, out) {
  const dot = ux * vx + uy * vy + uz * vz;
  if (dot < -0.999999) {
    let ax = -uy; let ay = ux; let az = 0;             // u × Z ↑
    if (Math.abs(ux * ux + uy * uy) < 1e-8) { ax = 1; ay = 0; az = 0; }
    const al = Math.sqrt(ax * ax + ay * ay + az * az) || 1;
    out[0] = ax / al; out[1] = ay / al; out[2] = az / al; out[3] = 0;
    return out;
  }
  out[0] = uy * vz - uz * vy;
  out[1] = uz * vx - ux * vz;
  out[2] = ux * vy - uy * vx;
  out[3] = 1 + dot;
  return quatNormalizeInto(out);
}

/** 把单位四元数的旋转角钳到 maxRad 以内（超过时向单位四元数 slerp 收缩；写进 out） */
function quatClampAngleInto(qx, qy, qz, qw, maxRad, out) {
  let w = qw;
  let x = qx; let y = qy; let z = qz;
  if (w < 0) { w = -w; x = -x; y = -y; z = -z; }
  const angle = 2 * Math.acos(w > 1 ? 1 : w);
  if (!(angle > maxRad) || maxRad <= 0) {
    out[0] = qx; out[1] = qy; out[2] = qz; out[3] = qw;
    return out;
  }
  return quatSlerpInto(0, 0, 0, 1, x, y, z, w, maxRad / angle, out);
}

function idleVecNorm(x, y, z) {
  return Math.sqrt(x * x + y * y + z * z);
}

/**
 * v2.4.0 **解析二骨 IK**（上臂 + 前臂 → 腕目标），纯函数，返回新对象（**冷路径/测试/configure 用**，
 * 不参与热路径）。平面由极向量 `pole` 定（肘往哪边凸）；目标距离先钳到
 * `[max(L1+L2 × reachMinRatio, 屈肘上限对应距离), (L1+L2) × reachMaxRatio]`，所以：
 *  - 够不到 → 腕落在可达方向的最远/最近点，`reachable=false`，`error` = 被钳掉的距离；
 *  - 可达 → `wrist` 就是 `target`，`error≈0`，肘位置由余弦定理 + 极向量唯一确定。
 * 全部输入做 NaN/长度守卫：坏参数返回 `valid:false` 的结果（无 NaN），绝不抛错。
 *
 * @param {number[]} root 上臂根（肩转轴后的腕骨根）世界/胸局部坐标
 * @param {number[]} target 腕目标点
 * @param {number[]} pole 肘部朝向提示（不必归一化，只要与 root→target 不平行）
 * @param {number} upperLen 上臂长
 * @param {number} lowerLen 前臂长
 * @param {{maxBendDeg?:number, reachMinRatio?:number, reachMaxRatio?:number}} [options]
 * @returns {{valid:boolean, reachable:boolean, root:number[], target:number[], wrist:number[],
 *   elbow:number[], error:number, distance:number, reach:number, upperLen:number, lowerLen:number,
 *   bendDeg:number, upperDir:number[], foreDir:number[], poleDir:number[]}}
 */
export function solveIdleArmIk(root, target, pole, upperLen, lowerLen, options = {}) {
  const L1 = idleNum(upperLen, 0);
  const L2 = idleNum(lowerLen, 0);
  const opt = options && typeof options === 'object' ? options : {};
  const maxBendDeg = idleClamp(idleNum(opt.maxBendDeg, 150), 0, 179);
  const reachMinRatio = idleClamp(idleNum(opt.reachMinRatio, 0.18), 0.01, 0.95);
  const reachMaxRatio = idleClamp(idleNum(opt.reachMaxRatio, 0.985), 0.2, 1);
  const finiteVec = (v) => !!v && Number.isFinite(v[0]) && Number.isFinite(v[1]) && Number.isFinite(v[2]);
  const inputOk = finiteVec(root) && finiteVec(target) && finiteVec(pole)
    && typeof upperLen === 'number' && Number.isFinite(upperLen)
    && typeof lowerLen === 'number' && Number.isFinite(lowerLen);
  // 输出里的坐标一律用有限数（坏输入 → 零向量），保证返回对象处处无 NaN
  const A = [idleNum(root && root[0], 0), idleNum(root && root[1], 0), idleNum(root && root[2], 0)];
  const T = [idleNum(target && target[0], 0), idleNum(target && target[1], 0), idleNum(target && target[2], 0)];
  const P = [idleNum(pole && pole[0], 0), idleNum(pole && pole[1], -1), idleNum(pole && pole[2], 0)];
  const out = {
    valid: false, reachable: false, root: A, target: T, wrist: A.slice(), elbow: A.slice(),
    error: 0, distance: 0, reach: 0, upperLen: L1, lowerLen: L2, bendDeg: 0,
    upperDir: [0, -1, 0], foreDir: [0, -1, 0], poleDir: [0, 0, 0],
  };
  if (!(L1 > 1e-6) || !(L2 > 1e-6) || !Number.isFinite(L1) || !Number.isFinite(L2) || !inputOk) {
    return out;
  }
  let dx = T[0] - A[0]; let dy = T[1] - A[1]; let dz = T[2] - A[2];
  let d = Math.sqrt(dx * dx + dy * dy + dz * dz);
  if (!(d > 1e-9)) { dx = 0; dy = 1; dz = 0; d = 1; }
  const ux = dx / d; const uy = dy / d; const uz = dz / d;
  // 屈肘上限 → 最小可达距离（余弦定理：bend 为伸直=0 的弯曲角）
  // 屈肘 bend → 腕到根距离 d：d² = L1² + L2² + 2·L1·L2·cos(bend)（bend=0 伸直 → L1+L2）
  const bendCos = Math.cos(maxBendDeg * idleDEG);
  const bendMin = Math.sqrt(Math.max(0, L1 * L1 + L2 * L2 + 2 * L1 * L2 * bendCos));
  const reach = L1 + L2;
  const dMin = Math.min(Math.max(reach * reachMinRatio, bendMin), reach);
  const dMax = Math.max(Math.min(reach * reachMaxRatio, reach), dMin);
  const dc = d < dMin ? dMin : d > dMax ? dMax : d;
  const wx = A[0] + ux * dc; const wy = A[1] + uy * dc; const wz = A[2] + uz * dc;
  // 肘在 root→target 轴上的投影 a 与抬升 h
  const a = (L1 * L1 - L2 * L2 + dc * dc) / (2 * dc);
  const h2 = L1 * L1 - a * a;
  const h = h2 > 0 ? Math.sqrt(h2) : 0;
  // 极向量去掉沿轴分量 → 肘凸出方向
  const pdot = P[0] * ux + P[1] * uy + P[2] * uz;
  let nx = P[0] - pdot * ux; let ny = P[1] - pdot * uy; let nz = P[2] - pdot * uz;
  let nl = Math.sqrt(nx * nx + ny * ny + nz * nz);
  if (!(nl > 1e-6)) {
    // 极向量与轴平行：取轴与坐标轴的叉积兜底（确定性；不会 NaN）
    nx = -uz; ny = 0; nz = ux;
    if (Math.abs(ux * ux + uz * uz) < 1e-8) { nx = 1; ny = 0; nz = 0; }
    nl = Math.sqrt(nx * nx + ny * ny + nz * nz) || 1;
  }
  nx /= nl; ny /= nl; nz /= nl;
  const ex = A[0] + ux * a + nx * h;
  const ey = A[1] + uy * a + ny * h;
  const ez = A[2] + uz * a + nz * h;
  const ul = Math.max(1e-9, idleVecNorm(ex - A[0], ey - A[1], ez - A[2]));
  const fl = Math.max(1e-9, idleVecNorm(wx - ex, wy - ey, wz - ez));
  const cosBend = idleClamp((dc * dc - L1 * L1 - L2 * L2) / (2 * L1 * L2), -1, 1);
  out.valid = true;
  out.reachable = d >= dMin - 1e-9 && d <= dMax + 1e-9;
  out.wrist = [wx, wy, wz];
  out.elbow = [ex, ey, ez];
  out.error = Math.abs(d - dc);
  out.distance = d;
  out.reach = reach;
  out.bendDeg = Math.acos(cosBend) / idleDEG;
  out.upperDir = [(ex - A[0]) / ul, (ey - A[1]) / ul, (ez - A[2]) / ul];
  out.foreDir = [(wx - ex) / fl, (wy - ey) / fl, (wz - ez) / fl];
  out.poleDir = [nx, ny, nz];
  return out;
}

// ───────────────────────── 语义解析（骨 + morph）─────────────────────────

/**
 * 解析本模型可用的待机目标（**只按语义，不看模型名**）。
 *
 * @param {object} model `parsePmx()` 文档
 * @returns {{
 *   bones: Record<string,{index:number,name:string,tier:string,confidence:number,via:string}|null>,
 *   boneCount:number, found:string[], missing:string[],
 *   restBones: Record<string,{index:number,name:string,tier:string,confidence:number,via:string}|null>,
 *   restFound:string[], restMissing:string[],
 *   morphs: { blink:number, mouth:number, mouthVowel:string|null, blinkName:string|null, mouthName:string|null },
 *   info: object,
 * }}
 */
export function resolveIdleTargets(model) {
  const out = {
    bones: Object.create(null),
    boneCount: 0,
    found: [],
    missing: [],
    restBones: Object.create(null),
    restFound: [],
    restMissing: [],
    morphs: { blink: -1, mouth: -1, mouthVowel: null, blinkName: null, mouthName: null },
    info: null,
  };
  if (!model) return out;
  out.info = getStandardInfo(model);
  out.boneCount = model.bones ? model.bones.length : 0;
  for (const id of IDLE_BONE_IDS) {
    const hit = resolveBoneInModel(model, id);
    out.bones[id] = hit
      ? { index: hit.index, name: hit.name, tier: hit.tier, confidence: hit.confidence, via: hit.via }
      : null;
    if (hit) out.found.push(id);
    else out.missing.push(id);
  }
  // ── 只做自然站姿的骨（前臂微屈）：缺了不影响手臂下垂 ──
  for (const id of IDLE_REST_BONE_IDS) {
    const hit = resolveBoneInModel(model, id);
    out.restBones[id] = hit
      ? { index: hit.index, name: hit.name, tier: hit.tier, confidence: hit.confidence, via: hit.via }
      : null;
    if (hit) out.restFound.push(id);
    else out.restMissing.push(id);
  }

  // ── morph：眨眼 / 口型（语义组，可能是组 morph；找不到 → -1，上层跳过并计数）──
  const all = resolveExpressions(model);
  const pickFirst = (ids) => {
    for (const group of ids) {
      const detail = all.detail[group] || [];
      const entry = detail.find((item) => item.inverse !== true) || null;
      if (entry) return entry;
    }
    return null;
  };
  const blink = pickFirst(['blink', 'wink']);
  const mouthAVowel = pickFirst(['mouth.a']);
  const mouthGroup = pickFirst(['mouth']);
  // 口型优先级：あ（mouth.a）> 口パク / mouth（组）——见 task-34 的验收口径
  const mouth = mouthAVowel || mouthGroup;
  out.morphs.blink = blink ? blink.index : -1;
  out.morphs.blinkName = blink ? blink.name : null;
  out.morphs.mouth = mouth ? mouth.index : -1;
  out.morphs.mouthName = mouth ? mouth.name : null;
  out.morphs.mouthVowel = mouthAVowel ? 'a' : (mouthGroup ? 'group' : null);
  // 元音 morph 候选表（`mouth.vowel = 'auto'` 或按需切换元音时用）
  out.morphs.vowels = Object.create(null);
  for (const vowel of IDLE_MOUTH_VOWELS) {
    const entry = pickFirst([`mouth.${vowel}`]);
    if (entry) {
      out.morphs.vowels[vowel] = { index: entry.index, name: entry.name };
    }
  }
  return out;
}

// ─────────────────────────────── 主体 ───────────────────────────────

export class IdlePose {
  /**
   * @param {object} target 适配器（见文件头的 target 契约）
   * @param {object} [options] 覆盖 `idleDefaults()` 里的任意字段（深一层合并）
   */
  constructor(target, options = {}) {
    if (!target || !target.model) {
      throw new Error('[idle-pose] 需要已 load 的适配器（target.model 必须存在）');
    }
    this.target = target;
    this.model = target.model;
    this.options = options || {};
    this.version = IDLE_VERSION;
    /** v2.2.0：overlay 模式（只出站姿/触碰/动作池；由 PmxAdapter 在烘焙待机共存时开启） */
    this.overlayMode = false;
    /** overlay 模式下「烘焙已写、需要增量叠加」的骨索引集合（其余骨用绝对写）；冷路径建一次 */
    this._overlayAdditive = null;

    const defaults = idleDefaults();
    this.config = mergeConfig(defaults, this.options);
    this.blend = idleClamp01(this.config.blend);
    this.enabled = this.config.enabled === true;
    this.seed = this.config.seed >>> 0;

    // ── 语义目标（骨 + morph）──
    this.targets = resolveIdleTargets(this.model);
    this.standard = this.targets.info;
    this.bones = this.targets.bones;
    this.restBones = this.targets.restBones;
    this.morphs = this.targets.morphs;
    /** 自然站姿：符号/角度全部由「语义骨 + 绑定几何」现场算（不按模型写死） */
    this.rest = this._computeRestPose();
    /** 待处理/正在回弹的骨骼触碰事件（最多 4 个，防止连点堆积） */
    this._pokes = [];

    // ── 振幅（MMD 单位 / 弧度；**全部由模型高度换算**）──
    const height = Math.max(1e-6, idleNum(this.standard && this.standard.height, 20));
    const cfg = this.config;
    this.height = height;
    this.unitsPerPercent = height / 100;
    this.amplitude = this._buildAmplitude(cfg);
    this.pokeAmp = this._buildPokeAmp(cfg);
    /** 上臂左右符号（由绑定几何定；与 restPose 是否开启无关，供摆臂/肘部/手臂触碰用） */
    this.armSigns = { L: this._armSideSign('L'), R: this._armSideSign('R') };
    /** 心情系数表（按配置解析；未知心情回退 neutral） */
    this._mood = this._buildMoodTable(cfg);
    /** v2.4.0 手势层安全阀（IK）：只作用于 6 个手势动作的上臂/前臂四元数 */
    this._gestureCfg = this._buildGestureConfig(cfg);
    /** v2.1.0 偶发动作池：解析后的间隔/权重与每动作振幅（冷路径一次算好） */
    this._actionCfg = this._buildActionConfig(cfg);
    this._actionAmp = this._buildActionAmp(cfg);
    /** 动作包络输出（复用对象；热路径只写字段） */
    this._actionOut = {
      yaw: 0, pitch: 0, roll: 0, bodyYaw: 0, bodyPitch: 0, bodyRoll: 0,
      centerLift: 0, centerShift: 0, centerRoll: 0, shoulderLift: 0,
      armRaiseL: 0, armRaiseR: 0, armFwdL: 0, armFwdR: 0, elbowL: 0, elbowR: 0,
      // v2.4.0 手势层：左右「手到目标」权重（0..1）与上臂/前臂局部四元数（胸坐标系）
      gestureL: 0, gestureR: 0,
      armLQx: 0, armLQy: 0, armLQz: 0, armLQw: 1,
      armRQx: 0, armRQy: 0, armRQz: 0, armRQw: 1,
      elbowLQx: 0, elbowLQy: 0, elbowLQz: 0, elbowLQw: 1,
      elbowRQx: 0, elbowRQy: 0, elbowRQz: 0, elbowRQw: 1,
    };

    // ── 运行时状态（热路径只改这些标量，不分配）──
    this.time = 0;
    this.ownsPose = false;
    this._rng = mulberry32(this.seed);
    this._nextBlinkAt = this._randomBetween(cfg.blink.minPeriodSec, cfg.blink.maxPeriodSec);
    this._blinkStart = -1;
    /** v2.0 双连眨：下一拍是该对的第二下（pending）；第二下结束时不再连判 */
    this._blinkPendingDouble = false;
    /** 本次眨眼是否由触碰触发（触发的那次不参与双连眨判定） */
    this._blinkForced = false;
    /** 触碰（头）附带的「一次眨眼」的触发时刻；<0 表示没排 */
    this._pokeBlinkAt = -1;
    this._nextTiltAt = this._randomBetween(cfg.tilt.minPeriodSec, cfg.tilt.maxPeriodSec);
    this._tiltStart = -1;
    this._tiltDir = 1;
    /** v2.0 头部随机微目标：下一次开始时刻 / 当前事件起始时刻 / 当前目标幅值（带符号弧度） */
    this._nextHeadTargetAt = this._randomBetween(
      idleNum(cfg.headTarget.minIntervalSec, 4), idleNum(cfg.headTarget.maxIntervalSec, 10));
    this._headTargetStart = -1;
    this._headTargetYawRad = 0;
    this._headTargetPitchRad = 0;
    /** 本帧输出（事件包络 × 目标幅值），写到头部角度上；热路径零分配 */
    this._headYawTarget = 0;
    this._headPitchTarget = 0;
    /** v2.0 呼吸相位累计（周期数；速率受 mood 调制，中性时 = hz × t） */
    this._breathCycles = 0;
    /** v2.0 心情运行时：平滑后的系数（热路径只改标量，不分配） */
    this._moodRaw = this._mood.defaultName;
    this._moodName = this._mood.defaultName;
    this._moodTarget = this._mood.defaultFactors;
    this._moodHeadGain = this._mood.defaultFactors.headGain;
    this._moodBreathRate = this._mood.defaultFactors.breathRate;
    this._moodIntervalScale = this._mood.defaultFactors.targetIntervalScale;
    this._manualMood = null;
    /** v2.1.0 偶发动作运行时：下一次开始时刻 / 当前动作下标（-1 无）/ 开始时刻 / 方向 */
    this._nextActionAt = this._randomBetween(
      idleNum(cfg.actions.minIntervalSec, 30), idleNum(cfg.actions.maxIntervalSec, 90));
    this._actionIndex = -1;
    this._actionStart = -1;
    this._actionDir = 1;
    this._mouth = 0;
    /** `setMouthOpen()` 的显式输入；`params.mouthOpen` 存在时以参数总线为准 */
    this._manualMouth = null;
    this._q = new Float64Array(4);
    /** v2.4.0 手势热路径 scratch（FK 四元数 / 手势四元数 / 晃动/结果四元数；零分配） */
    this._gqA = new Float64Array(4);
    this._gqB = new Float64Array(4);
    this._gqC = new Float64Array(4);
    this._gqD = new Float64Array(4);
    /** v2.0 触碰包络的复用输出对象（热路径零分配） */
    this._pokeOut = {
      headPitch: 0, headRoll: 0, bodyPitch: 0, bodyRoll: 0, bodyShift: 0,
      bodyCenterRoll: 0, armL: 0, armR: 0, exhale: 0,
    };
    /** 本帧实际写进骨骼的最大旋转角（弧度；自然站姿 + 微动），`update()` 结束时并进 stats */
    this._maxBoneAngle = 0;
    this._morphEntries = [[-1, 0], [-1, 0]];
    this._morphCount = 0;
    this.stats = {
      frames: 0,
      time: 0,
      boneWrites: 0,
      morphWrites: 0,
      blinkEvents: 0,
      blinkApplied: 0,
      blinkSkipped: 0,
      /** v2.0：双连眨对数 / 触碰触发的眨眼数 */
      blinkDoubles: 0,
      pokeBlinks: 0,
      mouthFrames: 0,
      mouthSkipped: 0,
      tiltEpisodes: 0,
      /** v2.0：头部随机微目标事件数 / 视线左右扫 / 点头 / 两者同时 */
      headTargetEvents: 0,
      headTargetYawEvents: 0,
      headTargetPitchEvents: 0,
      headTargetBothEvents: 0,
      moodChanges: 0,
      /** v2.1.0：偶发动作总次数 / 各动作次数 / 动作活跃帧数 / 最近一次动作名 */
      actionEvents: 0,
      actionGlance: 0,
      actionPhonePeek: 0,
      actionStretch: 0,
      actionNod: 0,
      actionBow: 0,
      actionThinkTilt: 0,
      actionWave: 0,
      actionArmSway: 0,
      actionWeightShift: 0,
      actionHappyBounce: 0,
      actionLookHands: 0,
      actionCollarFix: 0,
      actionSalute: 0,
      actionHandOnHead: 0,
      actionArmsCrossed: 0,
      actionHandOnHip: 0,
      actionStretchBig: 0,
      actionInspect: 0,
      actionActiveFrames: 0,
      lastActionName: null,
      /** v2.4.0 手势层：实际写进上臂/前臂的最大局部旋转角（度）/ 手势活跃帧数 */
      gestureMaxAngleDeg: 0,
      gestureActiveFrames: 0,
      /** 动态部分（呼吸/摆动/头微动/歪头/视线/触碰）的最大骨骼角；安全阀口径 */
      maxAngleDeg: 0,
      /**
       * 自然站姿的静态角（度）：单独记账，不混进上面的安全阀口径 ——
       * 「安全阀 12°」约束的是程序化微动，站姿偏移由 `restPose.maxTotalArmDownDeg` 自己兜底。
       */
      restAngleDeg: 0,
      /** 实际写进骨骼的最大旋转角（动态 + 站姿的总和，透明度用） */
      maxBoneAngleDeg: 0,
      maxShift: 0,
      pauses: 0,
      releases: 0,
      /** 骨骼触碰：触发次数 / 分区分计数 / 正在回弹的帧数 / 触发时的骨骼覆盖 */
      pokeEvents: 0,
      pokeHeadEvents: 0,
      pokeBodyEvents: 0,
      pokeArmEvents: 0,
      pokeActiveFrames: 0,
      pokeSkipped: 0,
      /** v2.0：连续互动（同区叠加）次数 */
      pokeCombos: 0,
      lastPokeZone: null,
      lastBlinkWeight: 0,
      lastMouthWeight: 0,
    };
    this.stats.actionCounts = Object.create(null);
    for (const name of IDLE_ACTIONS) this.stats.actionCounts[name] = 0;
  }

  /** 当前配置快照（结构同 `idleDefaults()`，可读；改它不会生效，改配置请用 `configure`） */
  getConfig() {
    return this.config;
  }

  /** 运行时覆盖配置（深一层合并）并重算振幅；`seed` 变化会重置随机序列 */
  configure(options = {}) {
    if (!options || typeof options !== 'object') return this;
    this.config = mergeConfig(this.config, options);
    const cfg = this.config;
    this.blend = idleClamp01(cfg.blend);
    if (cfg.enabled !== undefined) this.enabled = cfg.enabled === true;
    if ((cfg.seed >>> 0) !== this.seed) {
      this.seed = cfg.seed >>> 0;
      this._rng = mulberry32(this.seed);
    }
    this.amplitude = this._buildAmplitude(cfg);
    this.pokeAmp = this._buildPokeAmp(cfg);
    // 站姿偏移也按新配置重算（符号/已下沉角仍来自绑定几何，与配置无关）
    this.rest = this._computeRestPose();
    this.armSigns = { L: this._armSideSign('L'), R: this._armSideSign('R') };
    this._mood = this._buildMoodTable(cfg);
    this._resetMoodState();
    // v2.1.0：偶发动作池按新配置重建（间隔/权重/振幅），并把当前动作归零后重新排期
    this._gestureCfg = this._buildGestureConfig(cfg);
    this._actionCfg = this._buildActionConfig(cfg);
    this._actionAmp = this._buildActionAmp(cfg);
    this._resetActionState();
    return this;
  }

  // ───────────────────── 振幅 / 心情换算（冷路径）─────────────────────

  /**
   * 配置 → 振幅表（构造与 `configure` 时算一次；热路径只读标量）。
   * 位移仍是「模型高度百分比」且受 `maxShiftPercent` 兜底；角度是绝对值。
   */
  _buildAmplitude(cfg) {
    const height = this.height;
    const perPercent = height / 100;
    const maxShift = height * idleClamp(idleNum(cfg.maxShiftPercent, 1.2), 0, 50) / 100;
    const shift = (percent) => Math.min(maxShift, perPercent * Math.max(0, idleNum(percent, 0)));
    const breathing = cfg.breathing || {};
    const sway = cfg.sway || {};
    const head = cfg.head || {};
    const tilt = cfg.tilt || {};
    const look = cfg.look || {};
    const arm = cfg.arm || {};
    const headTarget = cfg.headTarget || {};
    const htcYaw = idleClamp(idleNum(headTarget.yawDeg, 3), 0, 10);
    const htcPitch = idleClamp(idleNum(headTarget.pitchDeg, 2.2), 0, 10);
    const htcMin = Math.min(idleClamp(idleNum(headTarget.minAmpDeg, 1), 0, 10), htcYaw, htcPitch);
    return {
      centerLiftY: shift(breathing.centerLiftPercent),
      centerShiftX: shift(sway.centerShiftPercent),
      chestLiftY: shift(breathing.chestLiftPercent),
      headBobY: shift(breathing.headBobPercent),
      centerRollRad: idleNum(sway.centerRollDeg, 0.9) * idleDEG,
      chestRollRad: idleNum(sway.chestRollDeg, 0.4) * idleDEG,
      chestPitchRad: idleNum(breathing.chestPitchDeg, 0.6) * idleDEG,
      headYawRad: idleNum(head.yawDeg, 4) * idleDEG,
      headPitchRad: idleNum(head.pitchDeg, 2.5) * idleDEG,
      headRollRad: idleNum(head.rollDeg, 2.5) * idleDEG,
      neckShare: idleClamp01(idleNum(head.neckShare, 0.35)),
      shoulderRollRad: idleNum(sway.shoulderRollDeg, 0.5) * idleDEG,
      armRollRad: idleNum(sway.armRollDeg, 0.8) * idleDEG,
      tiltRollRad: idleNum(tilt.rollDeg, 5.5) * idleDEG,
      lookYawRad: idleNum(look.yawDeg, 3) * idleDEG,
      lookPitchRad: idleNum(look.pitchDeg, 2) * idleDEG,
      maxAngleRad: Math.max(0, idleNum(cfg.maxAngleDeg, 12)) * idleDEG,
      maxShiftUnits: maxShift,
      // 频率也在这里兜底（坏配置/NaN 不会污染相位累计）
      breathHz: Math.max(0, idleNum(breathing.hz, IDLE_FREQUENCIES.breathing)),
      swayHz: Math.max(0, idleNum(sway.hz, IDLE_FREQUENCIES.sway)),
      headHz: Math.max(0, idleNum(head.hz, IDLE_FREQUENCIES.head)),
      // ── v2.0 ──
      breathInhaleFraction: idleClamp(idleNum(breathing.inhaleFraction, 0.42), 0.2, 0.8),
      shoulderLiftRad: idleClamp(idleNum(breathing.shoulderLiftDeg, 0.8), 0, 5) * idleDEG,
      swayDriftHz: Math.max(0, idleNum(sway.driftHz, IDLE_FREQUENCIES.swayDrift)),
      swayDriftWeight: idleClamp01(idleNum(sway.driftWeight, 0.3)),
      swayDriftPhase: idleNum(sway.driftPhase, 1.7),
      upperCounterShift: shift(sway.centerShiftPercent) * idleClamp(idleNum(sway.upperCounterShiftRatio, 0.18), 0, 1),
      armSwingRad: idleClamp(idleNum(arm.swingDeg, 1.8), 0, 10) * idleDEG,
      armSwingHz: Math.max(0, idleNum(arm.swingHz, IDLE_FREQUENCIES.armSwing)),
      armSwingPhase: idleNum(arm.swingPhase, 0.6),
      elbowBreathRad: idleClamp(idleNum(arm.elbowBreathDeg, 0.35), 0, 5) * idleDEG,
      headTargetYawRad: htcYaw * idleDEG,
      headTargetPitchRad: htcPitch * idleDEG,
      headTargetMinRad: htcMin * idleDEG,
    };
  }

  /** 触碰配置 → 弧度/单位（构造与 configure 时算一次；安全阀与模型高度在同一处兜底） */
  _buildPokeAmp(cfg) {
    const p = cfg.poke || {};
    const perPercent = this.unitsPerPercent;
    const maxShift = this.amplitude.maxShiftUnits;
    const shift = (percent) => Math.min(maxShift, perPercent * Math.max(0, idleNum(percent, 0)));
    const deg = (value, fallback, hi) => idleClamp(idleNum(value, fallback), 0, hi) * idleDEG;
    return {
      headPitchRad: deg(p.headPitchDeg, 6.5, 30),
      headRollRad: deg(p.headRollDeg, 4.5, 30),
      neckShare: idleClamp01(idleNum(p.neckShare, 0.45)),
      bodyPitchRad: deg(p.bodyPitchDeg, 3.5, 30),
      bodyRollRad: deg(p.bodyRollDeg, 1.2, 30),
      bodyShift: shift(p.bodyShiftPercent),
      bodyCenterRollRad: deg(p.bodyCenterRollDeg, 0.5, 30),
      armRaiseRad: deg(p.armRaiseDeg, 8, 45),
      armForwardRad: deg(p.armForwardDeg, 3, 30),
      armElbowRad: deg(p.armElbowDeg, 4, 30),
      exhaleChestRad: deg(p.headExhaleChestDeg, 0.5, 10),
      exhaleShoulderRad: deg(p.headExhaleShoulderDeg, 0.5, 10),
      exhaleShift: shift(p.headExhalePercent),
      durationSec: Math.max(0.08, idleNum(p.durationSec, 0.4)),
      maxStack: idleClamp(idleNum(p.maxStack, 1.6), 1, 4),
      chainWindowSec: Math.max(0, idleNum(p.chainWindowSec, 0.4)),
    };
  }

  /**
   * 心情配置 → 系数表（未列出的心情回退 neutral；系数全部钳到安全范围）。
   * 返回 `{ enabled, table, neutral, defaultName, defaultFactors }`。
   */
  _buildMoodTable(cfg) {
    const moodCfg = cfg.mood;
    const enabled = moodCfg !== false && !(moodCfg && typeof moodCfg === 'object' && moodCfg.enabled === false);
    const src = (moodCfg && typeof moodCfg === 'object' && moodCfg.table && typeof moodCfg.table === 'object')
      ? moodCfg.table : {};
    const names = Object.keys(DEFAULT_MOOD_FACTORS);
    for (const key of Object.keys(src)) if (!names.includes(key)) names.push(key);
    const table = Object.create(null);
    for (const name of names) {
      const base = DEFAULT_MOOD_FACTORS[name] || DEFAULT_MOOD_FACTORS.neutral;
      const raw = (src[name] && typeof src[name] === 'object') ? src[name] : {};
      const merged = { ...base, ...raw };
      table[name] = {
        headGain: idleClamp(idleNum(merged.headGain, 1), 0.5, 1.6),
        breathRate: idleClamp(idleNum(merged.breathRate, 1), 0.5, 1.5),
        targetIntervalScale: idleClamp(idleNum(merged.targetIntervalScale, 1), 0.5, 2),
      };
    }
    if (!table.neutral) table.neutral = { headGain: 1, breathRate: 1, targetIntervalScale: 1 };
    const rawDefault = (moodCfg && typeof moodCfg === 'object' && typeof moodCfg.default === 'string')
      ? moodCfg.default : 'neutral';
    const defKeyRaw = rawDefault.trim().toLowerCase();
    const defaultName = table[defKeyRaw] ? defKeyRaw : 'neutral';
    return { enabled, table, neutral: table.neutral, defaultName, defaultFactors: table[defaultName] };
  }

  /**
   * v2.1.0 偶发动作配置 → 运行时调度表（`enabled` / 间隔 / 归一化权重）。
   * 概率缺省/全 0/NaN → 回退默认权重；单个负值按 0；间隔钳到 [1, 3600] 且 max ≥ min。
   */
  _buildActionConfig(cfg) {
    const raw = cfg && cfg.actions && typeof cfg.actions === 'object' ? cfg.actions : {};
    const enabled = raw.enabled !== false;
    const minIntervalSec = idleClamp(idleNum(raw.minIntervalSec, 30), 1, 3600);
    const maxIntervalSec = Math.max(minIntervalSec, idleClamp(idleNum(raw.maxIntervalSec, 90), 1, 3600));
    const src = raw.probabilities && typeof raw.probabilities === 'object' ? raw.probabilities : {};
    let weights = [];
    let sum = 0;
    for (const name of IDLE_ACTIONS) {
      let w = idleNum(src[name], DEFAULT_ACTION_PROBABILITIES[name]);
      if (w < 0) w = 0;
      weights.push(w);
      sum += w;
    }
    if (!(sum > 0)) {
      weights = IDLE_ACTIONS.map((name) => DEFAULT_ACTION_PROBABILITIES[name]);
      sum = 0;
      for (const w of weights) sum += w;
    }
    const probabilities = {};
    for (let i = 0; i < IDLE_ACTIONS.length; i++) {
      weights[i] /= sum;
      probabilities[IDLE_ACTIONS[i]] = Math.round(weights[i] * 10000) / 10000;
    }
    return { enabled, minIntervalSec, maxIntervalSec, weights, probabilities };
  }

  /**
   * v2.4.0 手势层配置 → 运行时安全阀（构造/configure 时算一次）。
   * `maxAngleRad` 作用于上臂/前臂局部四元数；`maxElbowBendDeg` 是 IK 的屈肘上限；
   * 目标距离钳到 `(L1+L2) × [reachMinRatio, reachMaxRatio]`。
   */
  _buildGestureConfig(cfg) {
    const g = cfg && cfg.gestures && typeof cfg.gestures === 'object' ? cfg.gestures : {};
    const maxElbowBendDeg = idleClamp(idleNum(g.maxElbowBendDeg, 150), 0, 178);
    return {
      enabled: g.enabled !== false,
      maxAngleRad: idleClamp(idleNum(g.maxAngleDeg, 165), 0, 178) * idleDEG,
      maxAngleDeg: idleClamp(idleNum(g.maxAngleDeg, 165), 0, 178),
      maxElbowBendDeg,
      maxElbowBendRad: maxElbowBendDeg * idleDEG,
      reachMaxRatio: idleClamp(idleNum(g.reachMaxRatio, 0.985), 0.2, 1),
      reachMinRatio: idleClamp(idleNum(g.reachMinRatio, 0.18), 0.01, 0.95),
    };
  }

  /**
   * v2.4.0 手势 IK 规划（**冷路径**：构造/configure 时算一次，结果存进 `_gesturePlans[kind]`）。
   *
   * 坐标：全部在「胸坐标系」（`upperBody2` 骨的局部系；没有 upperBody2 退回 upperBody /
   * center）。绑定姿势下各骨局部旋转为单位，所以胸坐标系 = 以胸骨位置为原点的模型轴。
   * 目标点由语义骨位置 + 头高 `hu = |head − neck|` 归一化推出：
   *   - 头部锚点（帽檐 brim / 头顶 crown）先用**该手势峰值的头颈旋转**变换到胸坐标系，
   *     这样头歪/低头时手跟着头走（峰值处误差最小）；
   *   - 胸/腰/举高锚点直接按高度百分比（`H = this.height`）给出，双手动作左右略有高低差。
   * 每侧：肩参照四元数（restPose 肩下沉/前收 + 手势自身 shoulderLift）→ 上臂根 →
   * `solveIdleArmIk` → 上臂/前臂局部四元数（先减掉肩旋转），再按手势层安全阀钳角；
   * 最后用 FK 反推一次腕位置（`predicted`），得到预测误差 `fkError`。
   *
   * @returns {{kind:number,name:string,hand:string,frameBone:string,hu:number,enabled:boolean,
   *   reason:string|null,sides:{L:object|null,R:object|null}}}
   */
  _buildGesturePlan(kind, name, opts) {
    const cfg = this._gestureCfg || { enabled: false };
    const plan = {
      kind, name, hand: opts.hand, frameBone: 'upperBody2', hu: 0, enabled: false, reason: null,
      sides: { L: null, R: null },
    };
    if (!cfg.enabled) { plan.reason = 'gestures-disabled'; return plan; }
    const docBones = this.model && this.model.bones;
    const chestHit = this.bones.upperBody2 || this.bones.upperBody || this.bones.center || null;
    if (!docBones || !this.bones.head || !chestHit) { plan.reason = 'missing-chest-or-head'; return plan; }
    plan.frameBone = this.bones.upperBody2 ? 'upperBody2' : (this.bones.upperBody ? 'upperBody' : 'center');
    const posOf = (hit) => {
      const b = hit && docBones[hit.index] ? docBones[hit.index] : null;
      return b && b.position ? [idleNum(b.position[0], 0), idleNum(b.position[1], 0), idleNum(b.position[2], 0)] : null;
    };
    const chestPos = posOf(chestHit);
    const headAbs = posOf(this.bones.head);
    const neckAbs = this.bones.neck ? posOf(this.bones.neck) : null;
    if (!chestPos || !headAbs) { plan.reason = 'missing-positions'; return plan; }
    const rel = (p) => [p[0] - chestPos[0], p[1] - chestPos[1], p[2] - chestPos[2]];
    const add = (a, b) => [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
    const sub = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
    const mul = (a, k) => [a[0] * k, a[1] * k, a[2] * k];
    const len = (a) => Math.sqrt(a[0] * a[0] + a[1] * a[1] + a[2] * a[2]);
    const unit = (a) => { const l = len(a); return l > 1e-9 ? [a[0] / l, a[1] / l, a[2] / l] : [0, -1, 0]; };
    const rot = (q, v) => {
      const o = [0, 0, 0];
      quatRotVecInto(q[0], q[1], q[2], q[3], v[0], v[1], v[2], o);
      return o;
    };
    const pHead = rel(headAbs);
    const pNeck = neckAbs ? rel(neckAbs) : add(pHead, [0, -Math.max(1e-3, this.height * 0.049), 0]);
    const hu = Math.max(1e-3, len(sub(pHead, pNeck)));
    plan.hu = hu;
    const H = this.height;
    const pct = (v) => v * H / 100;
    const anchorKind = opts.anchor;
    const offSide = pct(idleNum(opts.offsetSidePercent, 0));
    const offLift = pct(idleNum(opts.offsetLiftPercent, 0));
    const offFwd = pct(idleNum(opts.offsetForwardPercent, 0));

    // 头/颈在**手势峰值**的旋转（与 update() 的 neckShare 口径一致：颈 = 0.5×share×动作角）
    const neckShare = this.amplitude ? this.amplitude.neckShare : 0.35;
    const maxA = this.amplitude ? this.amplitude.maxAngleRad : 12 * idleDEG;
    const clampA = (v) => (v > maxA ? maxA : v < -maxA ? -maxA : v);
    const qNeck = [0, 0, 0, 1];
    const qHeadL = [0, 0, 0, 1];
    const qHeadW = [0, 0, 0, 1];

    const rest = this.rest;
    const makeSide = (side) => {
      const lead = opts.hand === 'auto' ? (side === 'R' ? 1 : -1) : (opts.hand === 'L' ? -1 : 1);
      const armHit = this.bones[`arm.${side}`] || null;
      const elbowHit = this.restBones ? this.restBones[`elbow.${side}`] || null : null;
      const armAbs = posOf(armHit);
      const elbowAbs = posOf(elbowHit);
      if (!armAbs || !elbowAbs) return null;
      const wristHit = resolveBoneInModel(this.model, `wrist.${side}`);
      const wristAbs = wristHit ? posOf(wristHit) : null;
      const L1 = len(sub(elbowAbs, armAbs));
      const L2 = wristAbs ? len(sub(wristAbs, elbowAbs)) : L1 * 0.92;
      if (!(L1 > 1e-6) || !(L2 > 1e-6)) return null;
      // 肩参照四元数（restPose 肩下沉/前收 + 手势 shoulderLift；与 update() 的写入顺序一致）
      const restSide = rest && rest.enabled ? rest.sides[side] : null;
      const armSign = this.armSigns ? this.armSigns[side] : (side === 'L' ? -1 : 1);
      /** 空间方向用的左右符号（+X = 角色左侧 = L 的外侧）；与旋转符号 armSign 区分 */
      const outSign = side === 'L' ? 1 : -1;
      const qSh = [0, 0, 0, 1];
      quatFromYawPitchRoll(
        restSide ? restSide.shoulderForwardRad : 0, 0,
        (restSide ? restSide.shoulderDownRad : 0) + (-armSign) * idleNum(opts.shoulderLiftRad, 0), qSh);
      const shoulderHit = this.bones[`shoulder.${side}`] || null;
      const shoulderAbs = posOf(shoulderHit) || armAbs;
      const pArm = rel(armAbs);
      const pElbow = rel(elbowAbs);
      const pWristBind = wristAbs ? rel(wristAbs) : add(pElbow, mul(unit(sub(pElbow, pArm)), L2));
      const root = add(rel(shoulderAbs), rot(qSh, sub(pArm, rel(shoulderAbs))));
      const u0 = unit(sub(pElbow, pArm));
      const v0 = unit(sub(pWristBind, pElbow));

      // ── 锚点（胸坐标系；头部锚点按峰值头颈旋转） ──
      let target = [0, 0, 0];
      let pole = [outSign * 1.0, -0.5, -0.2];
      const applyHeadFollow = (localOffset) => {
        quatFromYawPitchRoll(clampA(opts.yawRad * neckShare) * 0.5, clampA(opts.pitchRad * neckShare) * 0.5, 0, qNeck);
        quatFromYawPitchRoll(opts.yawRad, opts.pitchRad, lead * opts.rollRad, qHeadL);
        quatMul(qNeck[0], qNeck[1], qNeck[2], qNeck[3], qHeadL[0], qHeadL[1], qHeadL[2], qHeadL[3], qHeadW);
        return add(pHead, rot(qHeadW, localOffset));
      };
      if (anchorKind === 'brim') {
        target = applyHeadFollow([
          side === 'L' ? 0.60 * hu : -0.60 * hu, 0.55 * hu, -1.02 * hu,
        ]);
        pole = [outSign * 0.95, -0.08, -0.30];
      } else if (anchorKind === 'crown') {
        target = applyHeadFollow([
          side === 'L' ? 0.72 * hu : -0.72 * hu, 1.02 * hu, -0.22 * hu,
        ]);
        pole = [outSign * 0.95, 0.20, -0.35];
      } else if (anchorKind === 'hip') {
        target = [outSign * 0.0755 * H, -0.1086 * H, 0.0104 * H];
        pole = [outSign * 1.0, 0.15, 0.55];
      } else if (anchorKind === 'overhead') {
        target = [outSign * 0.0755 * H, 0.304 * H, -0.0024 * H];
        pole = [outSign * 1.0, 0.05, 0.35];
      } else if (anchorKind === 'cross') {
        if (side === 'R') target = [0.0240 * H, -0.0020 * H, -0.0580 * H];
        else target = [-0.0220 * H, -0.0120 * H, -0.0680 * H];
        pole = [outSign * 0.85, -1.0, 0.05];
      } else if (anchorKind === 'inspect') {
        target = [outSign * 0.0290 * H, (0.0035 + (side === 'L' ? 0.0008 : -0.0008)) * H, -0.0660 * H];
        pole = [outSign * 0.75, -1.0, 0.05];
      } else {
        return null;
      }
      target = [target[0] + outSign * offSide, target[1] + offLift, target[2] - offFwd];

      // 安全阀：预计算姿态先留出保持段晃动的余量（q ⊗ wobble 的旋转角 ≤ 两者之和），
      // 这样运行期实际写入的四元数旋转角也不超过 maxAngleDeg / maxElbowBendDeg。
      const armCapRad = Math.max(0, cfg.maxAngleRad - idleNum(opts.oscArmRad, 0));
      const elbowCapRad = Math.max(0, Math.min(cfg.maxAngleRad, cfg.maxElbowBendRad) - idleNum(opts.oscElbowRad, 0));
      const elbowCapDeg = elbowCapRad / idleDEG;
      const ik = solveIdleArmIk(root, target, pole, L1, L2, {
        maxBendDeg: elbowCapDeg, reachMinRatio: cfg.reachMinRatio, reachMaxRatio: cfg.reachMaxRatio,
      });
      if (!ik.valid) return null;
      // ── 上臂/前臂局部四元数（胸坐标系；先减肩旋转，再把前臂转到 IK 方向） ──
      const q1 = [0, 0, 0, 1];
      quatFromToInto(u0[0], u0[1], u0[2], ik.upperDir[0], ik.upperDir[1], ik.upperDir[2], q1);
      const qShInv = [0, 0, 0, 1];
      quatConjInto(qSh[0], qSh[1], qSh[2], qSh[3], qShInv);
      const qArm = [0, 0, 0, 1];
      quatMul(qShInv[0], qShInv[1], qShInv[2], qShInv[3], q1[0], q1[1], q1[2], q1[3], qArm);
      quatNormalizeInto(qArm);
      // 前臂「合成世界旋转」= 把绑定前臂方向 v0 转到 IK 的 foreDir（最短弧）；
      // 肘的局部四元数 = conj(q1) ⊗ q2c（这样 FK: q1 ⊗ qElbow = q2c，v0 → foreDir）。
      const q2w = [0, 0, 0, 1];
      quatFromToInto(v0[0], v0[1], v0[2], ik.foreDir[0], ik.foreDir[1], ik.foreDir[2], q2w);
      const q1Inv = [0, 0, 0, 1];
      quatConjInto(q1[0], q1[1], q1[2], q1[3], q1Inv);
      const qElbow = [0, 0, 0, 1];
      quatMul(q1Inv[0], q1Inv[1], q1Inv[2], q1Inv[3], q2w[0], q2w[1], q2w[2], q2w[3], qElbow);
      quatNormalizeInto(qElbow);
      // 手势层安全阀：上臂/前臂局部旋转角钳到 maxAngleRad / maxElbowBendRad
      const armLocal = [0, 0, 0, 1];
      quatClampAngleInto(qArm[0], qArm[1], qArm[2], qArm[3], armCapRad, armLocal);
      const elbowLocal = [0, 0, 0, 1];
      quatClampAngleInto(qElbow[0], qElbow[1], qElbow[2], qElbow[3], elbowCapRad, elbowLocal);
      // FK 反推（校验钳角后的腕位置）：胸坐标系
      const q1c = [0, 0, 0, 1];
      quatMul(qSh[0], qSh[1], qSh[2], qSh[3], armLocal[0], armLocal[1], armLocal[2], armLocal[3], q1c);
      const q2c = [0, 0, 0, 1];
      quatMul(q1c[0], q1c[1], q1c[2], q1c[3], elbowLocal[0], elbowLocal[1], elbowLocal[2], elbowLocal[3], q2c);
      const elbowNow = add(root, mul(rot(q1c, u0), L1));
      const wristNow = add(elbowNow, mul(rot(q2c, v0), L2));
      const fkError = len(sub(wristNow, target));
      return {
        side, target, targetWorld: add(target, chestPos), root, pole, poleDir: ik.poleDir,
        elbow: elbowNow, wrist: wristNow, reachable: ik.reachable && fkError < 1e-3,
        reachError: ik.error, fkError, distance: ik.distance, reach: ik.reach,
        upperLen: L1, lowerLen: L2, bendDeg: ik.bendDeg,
        armLocal, elbowLocal, armAngleDeg: quatAngle(armLocal) / idleDEG,
        elbowAngleDeg: quatAngle(elbowLocal) / idleDEG, lead,
      };
    };
    const sides = opts.hand === 'both' ? ['L', 'R'] : opts.hand === 'L' ? ['L'] : opts.hand === 'R' ? ['R'] : ['L', 'R'];
    let ok = 0;
    for (const side of sides) {
      const s = makeSide(side);
      plan.sides[side] = s;
      if (s) ok++;
    }
    plan.enabled = ok > 0;
    if (!ok) plan.reason = plan.reason || 'arm-chain-unavailable';
    return plan;
  }

  /**
   * 动作配置 → 每动作振幅（弧度 / MMD 单位；构造与 configure 时算一次）。
   *
   * v2.3.0：所有动作共用同一套字段（kind + 相位 + 归一化通道），新增动作只需在
   * `idleDefaults().actions` 给参数、在这里钳到各通道上限；最终仍由 update() 的
   * `_clampAngle` / `_angleScale` / `_clampShift` 安全阀兜底（≤ maxAngleDeg、maxShiftPercent）。
   * 单臂动作使用 `armRaiseRad/armForwardRad/elbowRad`，由 `_actionDir` 选左右；双手动作分别用
   * L/R 字段，可做出幅度不完全对称的动作。
   */
  _buildActionAmp(cfg) {
    const src = cfg && cfg.actions && typeof cfg.actions === 'object' ? cfg.actions : {};
    const section = (name) => (src[name] && typeof src[name] === 'object' ? src[name] : {});
    const perPercent = this.unitsPerPercent;
    const maxShift = this.amplitude.maxShiftUnits;
    const shift = (percent) => Math.min(maxShift, perPercent * Math.max(0, idleNum(percent, 0)));
    const deg = (value, fallback, hi) => idleClamp(idleNum(value, fallback), 0, hi) * idleDEG;
    const cycles = (value, fallback, lo, hi) => idleClamp(idleNum(value, fallback), lo, hi);
    const phases = (s, defaults) => {
      let inSec = Math.max(0.05, idleNum(s.inSec, defaults.inSec));
      let holdSec = Math.max(0, idleNum(s.holdSec, defaults.holdSec));
      let outSec = Math.max(0.05, idleNum(s.outSec, defaults.outSec));
      const total = inSec + holdSec + outSec;
      if (total > 8) {
        const k = 8 / total;
        inSec *= k; holdSec *= k; outSec *= k;
      }
      return { inSec, holdSec, outSec, durationSec: inSec + holdSec + outSec };
    };
    const make = (kind, name, defaults, fields) => {
      const s = section(name);
      return {
        kind,
        ...phases(s, defaults),
        yawRad: 0, pitchRad: 0, rollRad: 0,
        bodyYawRad: 0, bodyPitchRad: 0, bodyRollRad: 0,
        centerLift: 0, centerShift: 0, centerRollRad: 0, shoulderLiftRad: 0,
        armRaiseRad: 0, armForwardRad: 0, elbowRad: 0,
        armRaiseLRad: 0, armRaiseRRad: 0, armFwdLRad: 0, armFwdRRad: 0,
        elbowLRad: 0, elbowRRad: 0,
        oscARad: 0, oscBRad: 0, cycles: 0, phase: 0,
        ...fields,
      };
    };

    // ── 旧三类（索引 1/2/3，通道与默认值保持不变）──
    const glance = section('glanceAround');
    const phone = section('phonePeek');
    const stretch = section('stretch');
    // ── 新九类（索引 4..12）──
    const nod = section('nod');
    const bow = section('bow');
    const think = section('thinkTilt');
    const wave = section('wave');
    const armSway = section('armSway');
    const shiftCfg = section('weightShift');
    const bounce = section('happyBounce');
    const look = section('lookHands');
    const collar = section('collarFix');

    // ── v2.4.0 手势动作（索引 13..18）：旧通道 + _buildGesturePlan 预计算的 IK 四元数 ──
    const sdeg = (value, fallback, hi) => idleClamp(idleNum(value, fallback), -hi, hi) * idleDEG;
    this._gesturePlans = [];
    const makeGesture = (kind, name, defaults, anchor, fields) => {
      const s = section(name);
      const handRaw = typeof s.hand === 'string' ? s.hand.trim().toLowerCase() : '';
      const hand = handRaw === 'l' || handRaw === 'left' ? 'L'
        : handRaw === 'r' || handRaw === 'right' ? 'R'
          : handRaw === 'both' ? 'both' : fields.hand;
      const pitchRad = -deg(s.headPitchDeg, fields.headPitchDeg, 8);
      const rollRad = sdeg(s.headRollDeg, fields.headRollDeg, 10);
      const yawRad = sdeg(s.headYawDeg, fields.headYawDeg, 10);
      const bodyPitchRad = sdeg(s.bodyPitchDeg, fields.bodyPitchDeg, 4);
      const bodyRollRad = sdeg(s.bodyRollDeg, fields.bodyRollDeg, 3);
      const bodyYawRad = sdeg(s.bodyYawDeg, fields.bodyYawDeg, 4);
      const centerShift = shift(idleNum(s.centerShiftPercent, fields.centerShiftPercent));
      const centerLift = shift(idleNum(s.centerLiftPercent, fields.centerLiftPercent));
      const shoulderLiftRad = deg(s.shoulderLiftDeg, fields.shoulderLiftDeg, 3);
      const oscArmRad = deg(s.oscArmDeg, fields.oscArmDeg, 3);
      const oscElbowRad = deg(s.oscElbowDeg, fields.oscElbowDeg, 5);
      const cyc = cycles(s.cycles, fields.cycles, 0.25, 3);
      const phase = idleNum(s.phase, fields.phase);
      const amp = make(kind, name, defaults, {
        pitchRad, rollRad, yawRad, bodyPitchRad, bodyRollRad, bodyYawRad,
        centerShift, centerLift, shoulderLiftRad, oscArmRad, oscElbowRad,
        cycles: cyc, phase, hand,
      });
      const plan = this._buildGesturePlan(kind, name, {
        hand, anchor, pitchRad, rollRad, yawRad, shoulderLiftRad,
        oscArmRad, oscElbowRad,
        offsetSidePercent: idleNum(s.offsetSidePercent, 0),
        offsetLiftPercent: idleNum(s.offsetLiftPercent, 0),
        offsetForwardPercent: idleNum(s.offsetForwardPercent, 0),
      });
      this._gesturePlans[kind] = plan;
      amp.gesture = plan;
      amp.armLQ = plan.sides.L ? Float64Array.from(plan.sides.L.armLocal) : null;
      amp.elbowLQ = plan.sides.L ? Float64Array.from(plan.sides.L.elbowLocal) : null;
      amp.armRQ = plan.sides.R ? Float64Array.from(plan.sides.R.armLocal) : null;
      amp.elbowRQ = plan.sides.R ? Float64Array.from(plan.sides.R.elbowLocal) : null;
      return amp;
    };

    return [
      null,
      make(1, 'glanceAround', { inSec: 0.5, holdSec: 2.5, outSec: 0.6 }, {
        yawRad: deg(glance.yawDeg, 9, 10),
        pitchRad: deg(glance.pitchDeg, 1.2, 8),
        bodyYawRad: deg(glance.bodyYawDeg, 2.4, 4),
        bodyRollRad: deg(glance.bodyRollDeg, 0.8, 3),
      }),
      make(2, 'phonePeek', { inSec: 0.65, holdSec: 1.8, outSec: 0.75 }, {
        pitchRad: -deg(phone.headPitchDeg, 7.5, 8),
        yawRad: deg(phone.headYawDeg, 2.8, 8),
        rollRad: deg(phone.headRollDeg, 1.8, 6),
        bodyPitchRad: deg(phone.bodyPitchDeg, 2.2, 4),
        bodyRollRad: deg(phone.bodyRollDeg, 0.6, 3),
        centerShift: shift(idleNum(phone.centerShiftPercent, 0.1)),
        armRaiseRRad: deg(phone.armRaiseDeg, 9, 20),
        armFwdRRad: deg(phone.armForwardDeg, 6, 10),
        elbowRRad: deg(phone.elbowBendDeg, 14, 16),
        shoulderLiftRad: deg(phone.shoulderLiftDeg, 0.6, 3),
      }),
      make(3, 'stretch', { inSec: 1.0, holdSec: 1.2, outSec: 1.1 }, {
        armRaiseLRad: deg(stretch.armRaiseDeg, 15, 20),
        armRaiseRRad: deg(stretch.armRaiseDeg, 15, 20),
        armFwdLRad: deg(stretch.armForwardDeg, 1.2, 10),
        armFwdRRad: deg(stretch.armForwardDeg, 1.2, 10),
        elbowLRad: deg(stretch.elbowBendDeg, 5, 16),
        elbowRRad: deg(stretch.elbowBendDeg, 5, 16),
        pitchRad: deg(stretch.headPitchDeg, 3.5, 8),
        bodyPitchRad: -deg(stretch.bodyPitchDeg, 2.4, 4),
        centerLift: shift(idleNum(stretch.centerLiftPercent, 0.16)),
        shoulderLiftRad: deg(stretch.shoulderLiftDeg, 1.6, 3),
      }),
      make(4, 'nod', { inSec: 0.32, holdSec: 0.42, outSec: 0.52 }, {
        pitchRad: -deg(nod.headPitchDeg, 7.2, 8),
        bodyPitchRad: deg(nod.bodyPitchDeg, 0.9, 4),
        shoulderLiftRad: deg(nod.shoulderLiftDeg, 0.25, 3),
        cycles: cycles(nod.cycles, 1.35, 0.5, 3),
      }),
      make(5, 'bow', { inSec: 0.7, holdSec: 0.75, outSec: 0.95 }, {
        bodyPitchRad: deg(bow.bodyPitchDeg, 4.0, 4),
        pitchRad: -deg(bow.headPitchDeg, 5.2, 8),
        centerShift: -shift(idleNum(bow.centerShiftPercent, 0.16)),
        armFwdLRad: deg(bow.armForwardDeg, 1.8, 10),
        armFwdRRad: deg(bow.armForwardDeg, 1.8, 10),
        shoulderLiftRad: deg(bow.shoulderLiftDeg, 0.35, 3),
        cycles: cycles(bow.cycles, 1.0, 0.5, 3),
      }),
      make(6, 'thinkTilt', { inSec: 0.8, holdSec: 1.7, outSec: 0.9 }, {
        rollRad: deg(think.headRollDeg, 8.5, 10),
        yawRad: deg(think.headYawDeg, 3.5, 10),
        pitchRad: -deg(think.headPitchDeg, 2.6, 8),
        bodyRollRad: deg(think.bodyRollDeg, 1.1, 3),
        armRaiseRad: deg(think.armRaiseDeg, 5.2, 20),
        armForwardRad: deg(think.armForwardDeg, 3.8, 10),
        elbowRad: deg(think.elbowBendDeg, 8.5, 16),
        shoulderLiftRad: deg(think.shoulderLiftDeg, 0.55, 3),
        cycles: cycles(think.cycles, 0.75, 0.25, 3),
      }),
      make(7, 'wave', { inSec: 0.5, holdSec: 1.5, outSec: 0.65 }, {
        armRaiseRad: deg(wave.armRaiseDeg, 11.5, 20),
        armForwardRad: deg(wave.armForwardDeg, 4.2, 10),
        elbowRad: deg(wave.elbowBendDeg, 9.5, 16),
        oscARad: deg(wave.elbowWaveDeg, 7.0, 10),
        oscBRad: deg(wave.armWaveDeg, 3.8, 8),
        cycles: cycles(wave.waveCycles, 2.25, 0.5, 4),
        rollRad: deg(wave.headRollDeg, 2.4, 6),
        yawRad: deg(wave.headYawDeg, 1.8, 8),
        bodyRollRad: deg(wave.bodyRollDeg, 0.8, 3),
        shoulderLiftRad: deg(wave.shoulderLiftDeg, 0.8, 3),
      }),
      make(8, 'armSway', { inSec: 0.65, holdSec: 2.1, outSec: 0.85 }, {
        armForwardRad: deg(armSway.armSwayDeg, 4.2, 10),
        elbowRad: deg(armSway.elbowSwayDeg, 2.8, 10),
        cycles: cycles(armSway.cycles, 1.25, 0.25, 4),
        phase: idleNum(armSway.phase, 0.85),
        yawRad: deg(armSway.headYawDeg, 1.4, 8),
        rollRad: deg(armSway.headRollDeg, 1.0, 6),
        bodyYawRad: deg(armSway.bodyYawDeg, 1.1, 4),
      }),
      make(9, 'weightShift', { inSec: 0.85, holdSec: 1.7, outSec: 0.9 }, {
        centerShift: shift(idleNum(shiftCfg.centerShiftPercent, 0.62)),
        centerRollRad: deg(shiftCfg.centerRollDeg, 1.5, 6),
        bodyRollRad: deg(shiftCfg.bodyRollDeg, 1.8, 3),
        rollRad: deg(shiftCfg.headRollDeg, 1.6, 6),
        armRaiseRad: deg(shiftCfg.armRaiseDeg, 1.0, 20),
        shoulderLiftRad: deg(shiftCfg.shoulderLiftDeg, 0.45, 3),
        cycles: cycles(shiftCfg.cycles, 0.5, 0.25, 3),
      }),
      make(10, 'happyBounce', { inSec: 0.45, holdSec: 1.25, outSec: 0.7 }, {
        centerLift: shift(idleNum(bounce.centerLiftPercent, 0.46)),
        cycles: cycles(bounce.bounceCycles, 2, 1, 4),
        bodyPitchRad: deg(bounce.bodyPitchDeg, 1.2, 4),
        bodyRollRad: deg(bounce.bodyRollDeg, 0.7, 3),
        pitchRad: deg(bounce.headPitchDeg, 1.8, 8),
        rollRad: deg(bounce.headRollDeg, 3.0, 10),
        armRaiseLRad: deg(bounce.armRaiseDeg, 6.0, 20),
        armRaiseRRad: deg(bounce.armRaiseDeg, 6.0, 20),
        armFwdLRad: deg(bounce.armForwardDeg, 2.2, 10),
        armFwdRRad: deg(bounce.armForwardDeg, 2.2, 10),
        elbowLRad: deg(bounce.elbowBendDeg, 7.5, 16),
        elbowRRad: deg(bounce.elbowBendDeg, 7.5, 16),
        shoulderLiftRad: deg(bounce.shoulderLiftDeg, 1.3, 3),
      }),
      make(11, 'lookHands', { inSec: 0.75, holdSec: 1.5, outSec: 0.85 }, {
        pitchRad: -deg(look.headPitchDeg, 6.8, 8),
        yawRad: deg(look.headYawDeg, 4.2, 10),
        rollRad: deg(look.headRollDeg, 2.2, 6),
        bodyPitchRad: deg(look.bodyPitchDeg, 1.1, 4),
        armRaiseRad: deg(look.armRaiseDeg, 7.0, 20),
        armForwardRad: deg(look.armForwardDeg, 6.0, 10),
        elbowRad: deg(look.elbowBendDeg, 10.0, 16),
        shoulderLiftRad: deg(look.shoulderLiftDeg, 0.4, 3),
        cycles: cycles(look.cycles, 1.1, 0.25, 3),
      }),
      make(12, 'collarFix', { inSec: 0.65, holdSec: 1.45, outSec: 0.9 }, {
        pitchRad: -deg(collar.headPitchDeg, 5.5, 8),
        yawRad: deg(collar.headYawDeg, 2.6, 10),
        rollRad: deg(collar.headRollDeg, 2.2, 6),
        bodyPitchRad: deg(collar.bodyPitchDeg, 0.8, 4),
        bodyYawRad: deg(collar.bodyYawDeg, 1.1, 4),
        armRaiseLRad: deg(collar.armRaiseDeg, 8.5, 20),
        armRaiseRRad: deg(collar.armRaiseAltDeg, 6.2, 20),
        armFwdLRad: deg(collar.armForwardDeg, 6.0, 10),
        armFwdRRad: deg(collar.armForwardAltDeg, 5.2, 10),
        elbowLRad: deg(collar.elbowBendDeg, 10.0, 16),
        elbowRRad: deg(collar.elbowBendAltDeg, 8.2, 16),
        shoulderLiftRad: deg(collar.shoulderLiftDeg, 0.6, 3),
        cycles: cycles(collar.cycles, 1.1, 0.25, 3),
        phase: idleNum(collar.phase, 0.9),
      }),
      makeGesture(13, 'salute', { inSec: 0.48, holdSec: 1.55, outSec: 0.75 }, 'brim', {
        hand: 'auto',
        headPitchDeg: 3.2, headRollDeg: 5.5, headYawDeg: 2.4, bodyPitchDeg: 0.8, bodyRollDeg: 1.1,
        bodyYawDeg: 1.2, centerShiftPercent: 0.22, centerLiftPercent: 0.05, shoulderLiftDeg: 1.8,
        oscArmDeg: 0.8, oscElbowDeg: 2.2, cycles: 1.25, phase: 0.4,
      }),
      makeGesture(14, 'handOnHead', { inSec: 0.55, holdSec: 1.75, outSec: 0.8 }, 'crown', {
        hand: 'auto',
        headPitchDeg: 2.0, headRollDeg: 7.0, headYawDeg: 2.6, bodyPitchDeg: 0.5, bodyRollDeg: 1.3,
        bodyYawDeg: 1.0, centerShiftPercent: 0.28, centerLiftPercent: 0.03, shoulderLiftDeg: 2.0,
        oscArmDeg: 1.1, oscElbowDeg: 2.8, cycles: 1.6, phase: 0.7,
      }),
      makeGesture(15, 'armsCrossed', { inSec: 0.6, holdSec: 1.9, outSec: 0.8 }, 'cross', {
        hand: 'both',
        headPitchDeg: 4.2, headRollDeg: 2.2, headYawDeg: 1.2, bodyPitchDeg: 0.7, bodyRollDeg: 0.6,
        bodyYawDeg: 0.8, centerShiftPercent: 0.14, centerLiftPercent: 0.0, shoulderLiftDeg: 1.0,
        oscArmDeg: 0.5, oscElbowDeg: 1.4, cycles: 1.0, phase: 0.2,
      }),
      makeGesture(16, 'handOnHip', { inSec: 0.55, holdSec: 1.9, outSec: 0.8 }, 'hip', {
        hand: 'auto',
        headPitchDeg: 1.0, headRollDeg: 1.8, headYawDeg: 3.2, bodyPitchDeg: 0.5, bodyRollDeg: 1.8,
        bodyYawDeg: 1.4, centerShiftPercent: 0.55, centerLiftPercent: 0.04, shoulderLiftDeg: 0.9,
        oscArmDeg: 0.7, oscElbowDeg: 1.8, cycles: 0.9, phase: 0.5,
      }),
      makeGesture(17, 'stretchBig', { inSec: 0.9, holdSec: 1.5, outSec: 1.0 }, 'overhead', {
        hand: 'both',
        headPitchDeg: 6.5, headRollDeg: 1.4, headYawDeg: 0.8, bodyPitchDeg: 3.0, bodyRollDeg: 0.8,
        bodyYawDeg: 0.6, centerShiftPercent: 0.08, centerLiftPercent: 0.34, shoulderLiftDeg: 2.6,
        oscArmDeg: 1.3, oscElbowDeg: 2.6, cycles: 0.85, phase: 0.3,
      }),
      makeGesture(18, 'inspect', { inSec: 0.6, holdSec: 1.85, outSec: 0.8 }, 'inspect', {
        hand: 'both',
        headPitchDeg: 8.0, headRollDeg: 2.4, headYawDeg: 1.8, bodyPitchDeg: 1.5, bodyRollDeg: 0.5,
        bodyYawDeg: 0.8, centerShiftPercent: 0.1, centerLiftPercent: 0.02, shoulderLiftDeg: 0.7,
        oscArmDeg: 0.9, oscElbowDeg: 2.4, cycles: 1.3, phase: 0.9,
      }),
    ];
  }

  /** 动作输出归零（冷路径；release/reset/configure 用） */
  _clearActionOutput() {
    const out = this._actionOut;
    out.yaw = 0; out.pitch = 0; out.roll = 0; out.bodyYaw = 0; out.bodyPitch = 0; out.bodyRoll = 0;
    out.centerLift = 0; out.centerShift = 0; out.centerRoll = 0; out.shoulderLift = 0;
    out.armRaiseL = 0; out.armRaiseR = 0; out.armFwdL = 0; out.armFwdR = 0; out.elbowL = 0; out.elbowR = 0;
    out.gestureL = 0; out.gestureR = 0;
    out.armLQx = 0; out.armLQy = 0; out.armLQz = 0; out.armLQw = 1;
    out.armRQx = 0; out.armRQy = 0; out.armRQz = 0; out.armRQw = 1;
    out.elbowLQx = 0; out.elbowLQy = 0; out.elbowLQz = 0; out.elbowLQw = 1;
    out.elbowRQx = 0; out.elbowRQy = 0; out.elbowRQz = 0; out.elbowRQw = 1;
  }

  /** v2.1.0 偶发动作运行态归位（构造/configure/reset 用；重置输出并重新排期） */
  _resetActionState() {
    this._actionIndex = -1;
    this._actionStart = -1;
    this._actionDir = 1;
    this._clearActionOutput();
    const ac = this._actionCfg;
    if (ac) this._nextActionAt = this.time + this._randomBetween(ac.minIntervalSec, ac.maxIntervalSec);
  }

  /** 心情平滑状态归位（构造/reset/configure 用；热路径不动） */
  _resetMoodState() {
    const base = this._mood.defaultFactors;
    this._moodRaw = this._mood.defaultName;
    this._moodName = this._mood.defaultName;
    this._moodTarget = base;
    this._moodHeadGain = base.headGain;
    this._moodBreathRate = base.breathRate;
    this._moodIntervalScale = base.targetIntervalScale;
  }

  /** 上臂的左右符号（由绑定几何定；没有几何时回退标准 MMD 侧别：L=−、R=+） */
  _armSideSign(side) {
    const arm = this.bones ? this.bones[`arm.${side}`] : null;
    if (!arm) return side === 'L' ? -1 : 1;
    const elbow = this.restBones ? this.restBones[`elbow.${side}`] || null : null;
    return this._armBindGeometry(arm, elbow, side).sign;
  }

  /**
   * 心情/情绪调制（平滑到目标系数；热路径零分配）：
   *  - 参数总线 `params.mood` 优先；没有时用 `setMood()`；都没有时用 `mood.default`；
   *  - `mood.enabled=false` 时完全不参与（系数恒为 1）；
   *  - 切换时按 `smoothSec` 线性平滑，避免动作跳变。
   */
  _updateMood(dt, params) {
    const moodCfg = this.config.mood;
    const enabled = this._mood.enabled;
    if (enabled) {
      let raw;
      if (params && typeof params.mood === 'string' && params.mood.length > 0) raw = params.mood;
      else if (typeof this._manualMood === 'string' && this._manualMood.length > 0) raw = this._manualMood;
      else raw = this._mood.defaultName;
      if (raw !== this._moodRaw) {
        this._moodRaw = raw;
        const key = raw.trim().toLowerCase();
        const hit = this._mood.table[key];
        const resolved = hit ? key : 'neutral';
        if (resolved !== this._moodName) this.stats.moodChanges++;
        this._moodName = resolved;
        this._moodTarget = hit || this._mood.neutral;
      }
    } else {
      this._moodName = 'neutral';
      this._moodTarget = this._mood.neutral;
    }
    const target = this._moodTarget;
    const smooth = idleClamp(idleNum(moodCfg && moodCfg.smoothSec, 0.7), 0.05, 10);
    const k = dt > 0 ? Math.min(1, dt / smooth) : 1;
    this._moodHeadGain += (target.headGain - this._moodHeadGain) * k;
    this._moodBreathRate += (target.breathRate - this._moodBreathRate) * k;
    this._moodIntervalScale += (target.targetIntervalScale - this._moodIntervalScale) * k;
    if (Math.abs(target.headGain - this._moodHeadGain) < 1e-5) this._moodHeadGain = target.headGain;
    if (Math.abs(target.breathRate - this._moodBreathRate) < 1e-5) this._moodBreathRate = target.breathRate;
    if (Math.abs(target.targetIntervalScale - this._moodIntervalScale) < 1e-5) {
      this._moodIntervalScale = target.targetIntervalScale;
    }
  }

  // ───────────────────────── 自然站姿（rest pose）─────────────────────────

  /**
   * 把 `restPose` 的角度配置 + 模型绑定几何，换算成**每侧已带符号的弧度**。
   *
   * 为什么需要几何：同样是「向下旋 38°」，左臂（+X 侧）要绕 −Z、右臂（−X 侧）要绕 +Z；
   * 而 A 姿态模型的绑定姿势本身已经下垂（HK416 36.4°），再旋 38° 会转进身体。所以：
   *   ① 侧别符号 `sign` 由「上臂 → 前臂」的绑定方向 x 分量决定；
   *   ② 已下沉角 `bindDownRad` 由同一方向的 y 分量算出；
   *   ③ 实际下旋量 = min(armDownDeg, maxTotalArmDownDeg − bindDown − shoulderDown)，
   *      保证最终总下沉不超过上限（T 姿态吃满 38°，A 姿态只补差额）。
   * 取不到几何（无 elbow/wrist 骨）时退回「标准 MMD 侧别」：L=−、R=+，已下沉按 0 算。
   *
   * @returns {{enabled:boolean, sides:{L:object|null,R:object|null}, maxRestAngleRad:number, bindDownDeg:{L:number,R:number}}}
   */
  _computeRestPose() {
    const cfg = this.config.restPose || {};
    const out = {
      // `restPose: false`（整段关）与 `restPose: { enabled:false }` 等价
      enabled: this.config.restPose !== false && cfg !== false && cfg.enabled !== false,
      sides: { L: null, R: null },
      maxRestAngleRad: 0,
      bindDownDeg: { L: 0, R: 0 },
    };
    if (!out.enabled) return out;
    const armDownDeg = idleClamp(idleNum(cfg.armDownDeg, 38), 0, 70);
    const armForwardDeg = idleClamp(idleNum(cfg.armForwardDeg, 6), 0, 25);
    const shoulderDownDeg = idleClamp(idleNum(cfg.shoulderDownDeg, 3.5), 0, 15);
    const shoulderForwardDeg = idleClamp(idleNum(cfg.shoulderForwardDeg, 2), 0, 15);
    const elbowBendDeg = idleClamp(idleNum(cfg.elbowBendDeg, 14), 0, 30);
    const maxTotalDownDeg = idleClamp(idleNum(cfg.maxTotalArmDownDeg, 66), 30, 95);

    for (const side of ['L', 'R']) {
      const arm = this.bones[`arm.${side}`];
      if (!arm) continue;                     // 没有上臂 → 该侧整段跳过
      const elbow = this.restBones[`elbow.${side}`] || null;
      const geo = this._armBindGeometry(arm, elbow, side);
      const bindDownDeg = geo.theta0Rad / idleDEG;
      // 总下沉 = 绑定已下沉 + 肩下沉 + 上臂下旋；超上限就只补差额
      const shoulderDown = Math.min(shoulderDownDeg, Math.max(0, maxTotalDownDeg - bindDownDeg));
      const down = Math.min(armDownDeg, Math.max(0, maxTotalDownDeg - bindDownDeg - shoulderDown));
      const sign = geo.sign;
      out.bindDownDeg[side] = Math.round(bindDownDeg * 10) / 10;
      out.sides[side] = {
        found: true,
        sign,
        /** 已带符号的弧度（左 +X 侧为负、右 −X 侧为正） */
        downRad: sign * down * idleDEG,
        forwardRad: sign * armForwardDeg * idleDEG,
        shoulderDownRad: sign * shoulderDown * idleDEG,
        shoulderForwardRad: sign * shoulderForwardDeg * idleDEG,
        elbowBendRad: sign * elbowBendDeg * idleDEG,
        elbowFound: !!elbow,
        bindDownDeg: Math.round(bindDownDeg * 10) / 10,
        appliedDownDeg: Math.round(down * 10) / 10,
      };
      const angle = Math.abs(out.sides[side].downRad) + Math.abs(out.sides[side].shoulderDownRad)
        + Math.abs(out.sides[side].elbowBendRad);
      if (angle > out.maxRestAngleRad) out.maxRestAngleRad = angle;
    }
    return out;
  }

  /**
   * 上臂的绑定几何：返回「向下旋」的符号与绑定姿势已下沉的角度。
   *
   * 方向取 `上臂骨 → 前臂骨` 的绑定位置差（没有前臂就退到 `arm → wrist`，再没有就用 0）；
   * x 分量决定左右镜像的符号（+X 的手臂要绕 −Z 才向下），y 分量决定它已经下垂多少度。
   */
  _armBindGeometry(armHit, elbowHit, side) {
    const fallbackSign = side === 'L' ? -1 : 1;
    const model = this.model;
    const bones = model && model.bones;
    if (!bones || !armHit) return { sign: fallbackSign, theta0Rad: 0 };
    const armBone = bones[armHit.index];
    if (!armBone || !armBone.position) return { sign: fallbackSign, theta0Rad: 0 };
    let child = elbowHit ? bones[elbowHit.index] : null;
    if (!child) {
      const wrist = resolveBoneInModel(model, `wrist.${side}`);
      child = wrist ? bones[wrist.index] : null;
    }
    if (!child || !child.position) return { sign: fallbackSign, theta0Rad: 0 };
    const dx = idleNum(child.position[0]) - idleNum(armBone.position[0]);
    const dy = idleNum(child.position[1]) - idleNum(armBone.position[1]);
    if (!Number.isFinite(dx) || !Number.isFinite(dy) || Math.abs(dx) < 1e-6) {
      return { sign: fallbackSign, theta0Rad: 0 };
    }
    const sign = dx > 0 ? -1 : 1;
    // 绑定姿势的上臂已下沉角（0 = T 姿态，>0 = A 姿态/已垂下）；钳到合理区间防坏模型
    const theta0 = idleClamp(Math.atan2(-dy, Math.abs(dx)), -60 * idleDEG, 85 * idleDEG);
    return { sign, theta0Rad: theta0 };
  }

  // ───────────────────────── 骨骼触碰（poke）─────────────────────────

  /**
   * 轻点角色 → 一次通用的骨骼触碰。
   *
   * `zone`：
   *  - `'head'`：头/颈点头 + 侧摆 + **一次眨眼 + 轻呼气**；
   *  - `'body'`：上半身前后倾 + 侧倾 + **重心轻移**；
   *  - `'arm'`（或 `'arm.L'`/`'arm.R'`）：**手臂小幅抬起** + 略前摆 + 屈肘
   *    （语义骨 `arm.L/R`；`arm` 未指定侧别时随机/沿用连点的那一侧）。
   * 事件只记录「时刻 + 方向」，角度在 `update()` 里按包络算，所以它天然与呼吸/歪头叠加，
   * 也是零分配热路径的一部分（`_pokes` 是固定长度的复用数组）。
   *
   * 连续互动：`chainWindowSec`（默认 0.4s）内同区再次点击 → **复用方向/侧别**（不抖），
   * 事件叠加并在 `_pokeEnvelope()` 里按 `maxStack` 封顶（不超安全阀）。
   *
   * @param {string} zone
   * @returns {boolean} 是否有对应骨骼并已登记（没有该骨 → false，调用方按「跳过」处理）
   */
  poke(zone) {
    const z = typeof zone === 'string' ? zone.trim().toLowerCase() : '';
    let kind = null;
    let side = null;
    if (z === 'head' || z === 'body') kind = z;
    else if (z === 'arm' || z === 'arm.l' || z === 'arm.r' || z === 'arml' || z === 'armr') {
      kind = 'arm';
      if (z === 'arm.l' || z === 'arml') side = 'L';
      else if (z === 'arm.r' || z === 'armr') side = 'R';
    }
    if (!kind) return false;
    let has;
    if (kind === 'head') has = !!(this.bones.head || this.bones.neck);
    else if (kind === 'body') has = !!(this.bones.upperBody || this.bones.upperBody2);
    else if (side === 'L') has = !!this.bones['arm.L'];
    else if (side === 'R') has = !!this.bones['arm.R'];
    else has = !!(this.bones['arm.L'] || this.bones['arm.R']);
    if (!has) {
      this.stats.pokeSkipped++;
      return false;
    }
    // ── 连续互动：窗口内同区连点 → 复用方向 / 手臂侧别（避免左右乱跳）──
    const chainWindow = this.pokeAmp ? this.pokeAmp.chainWindowSec : 0.4;
    let reuse = null;
    for (let i = this._pokes.length - 1; i >= 0; i--) {
      const prev = this._pokes[i];
      if (prev.zone !== kind) continue;
      if (this.time - prev.start >= chainWindow) continue;
      if (kind === 'arm' && side && prev.side !== side) continue;
      reuse = prev;
      break;
    }
    if (kind === 'arm') {
      if (!side) {
        if (reuse) side = reuse.side;
        else if (this.bones['arm.L'] && this.bones['arm.R']) side = this._rng() < 0.5 ? 'L' : 'R';
        else side = this.bones['arm.L'] ? 'L' : 'R';
      }
    }
    let dir;
    if (reuse) dir = reuse.dir;
    else if (kind === 'arm') dir = 1;
    else dir = this._rng() < 0.5 ? -1 : 1;
    if (this._pokes.length >= 4) this._pokes.shift();
    this._pokes.push({ zone: kind, side, start: this.time, dir });
    this.stats.pokeEvents++;
    if (reuse) this.stats.pokeCombos++;
    if (kind === 'head') {
      this.stats.pokeHeadEvents++;
      // 头触碰附带的一次眨眼：~70ms 后触发（由 _blinkWeight 在到点时启动）
      this._pokeBlinkAt = this.time + 0.07;
    } else if (kind === 'body') {
      this.stats.pokeBodyEvents++;
    } else {
      this.stats.pokeArmEvents++;
    }
    this.stats.lastPokeZone = kind;
    return true;
  }

  /** 是否有正在回弹的触碰（宿主页/测试判断「这一帧为什么在动」用） */
  hasActivePoke() {
    return this._pokes.length > 0;
  }

  /** 触碰状态快照（验收/排障用；冷路径） */
  getPokeInfo() {
    const cfg = this.config.poke;
    return {
      zones: IDLE_POKE_ZONES.slice(),
      durationSec: idleNum(cfg.durationSec, 0.4),
      chainWindowSec: idleNum(cfg.chainWindowSec, 0.4),
      maxStack: idleNum(cfg.maxStack, 1.6),
      amplitudes: {
        headPitchDeg: cfg.headPitchDeg,
        headRollDeg: cfg.headRollDeg,
        bodyPitchDeg: cfg.bodyPitchDeg,
        bodyRollDeg: cfg.bodyRollDeg,
        neckShare: cfg.neckShare,
        bodyShiftPercent: cfg.bodyShiftPercent,
        bodyCenterRollDeg: cfg.bodyCenterRollDeg,
        armRaiseDeg: cfg.armRaiseDeg,
        armForwardDeg: cfg.armForwardDeg,
        armElbowDeg: cfg.armElbowDeg,
        headExhaleChestDeg: cfg.headExhaleChestDeg,
        headExhaleShoulderDeg: cfg.headExhaleShoulderDeg,
        headExhalePercent: cfg.headExhalePercent,
      },
      active: this._pokes.map((p) => ({
        zone: p.zone,
        side: p.side || null,
        dir: p.dir,
        ageSec: Math.round((this.time - p.start) * 1000) / 1000,
      })),
      stats: {
        events: this.stats.pokeEvents,
        headEvents: this.stats.pokeHeadEvents,
        bodyEvents: this.stats.pokeBodyEvents,
        armEvents: this.stats.pokeArmEvents,
        activeFrames: this.stats.pokeActiveFrames,
        skipped: this.stats.pokeSkipped,
        combos: this.stats.pokeCombos,
        blinkForced: this.stats.pokeBlinks,
        lastZone: this.stats.lastPokeZone,
      },
    };
  }

  /**
   * 触碰包络（加在角度上的分量）：每段 0.4s，**快起（前 20%）慢回（后 80%）**，
   * 两端导数为 0（起步不突兀、收尾不抽搐）。
   * 结果写进复用的 `this._pokeOut`（**热路径零分配**）；多个事件叠加后每通道按
   * `pokeAmp.maxStack` 封顶（连续点击不会无限放大）。
   */
  _pokeEnvelope() {
    const out = this._pokeOut;
    out.headPitch = 0;
    out.headRoll = 0;
    out.bodyPitch = 0;
    out.bodyRoll = 0;
    out.bodyShift = 0;
    out.bodyCenterRoll = 0;
    out.armL = 0;
    out.armR = 0;
    out.exhale = 0;
    const dur = this.pokeAmp.durationSec;
    const list = this._pokes;
    for (let i = list.length - 1; i >= 0; i--) {
      const p = list[i];
      const u = (this.time - p.start) / dur;
      if (!(u >= 0) || u >= 1) {
        list.splice(i, 1);
        continue;
      }
      const level = u < 0.2 ? smoothstep(u / 0.2) : 1 - smoothstep((u - 0.2) / 0.8);
      if (p.zone === 'head') {
        out.headPitch += level;
        out.headRoll += level * p.dir;
        out.exhale += level;
      } else if (p.zone === 'body') {
        out.bodyPitch += level;
        out.bodyRoll += level * p.dir;
        out.bodyShift += level * p.dir;
        out.bodyCenterRoll += level * p.dir;
      } else if (p.side === 'L') {
        out.armL += level;
      } else {
        out.armR += level;
      }
    }
    // 叠加封顶（连续点击不抖、不超安全阀）：正通道封顶 maxStack，带方向通道封顶 ±maxStack
    const cap = this.pokeAmp.maxStack;
    if (out.headPitch > cap) out.headPitch = cap;
    if (out.exhale > cap) out.exhale = cap;
    if (out.bodyPitch > cap) out.bodyPitch = cap;
    if (out.armL > cap) out.armL = cap;
    if (out.armR > cap) out.armR = cap;
    if (out.headRoll > cap) out.headRoll = cap;
    else if (out.headRoll < -cap) out.headRoll = -cap;
    if (out.bodyRoll > cap) out.bodyRoll = cap;
    else if (out.bodyRoll < -cap) out.bodyRoll = -cap;
    if (out.bodyShift > cap) out.bodyShift = cap;
    else if (out.bodyShift < -cap) out.bodyShift = -cap;
    if (out.bodyCenterRoll > cap) out.bodyCenterRoll = cap;
    else if (out.bodyCenterRoll < -cap) out.bodyCenterRoll = -cap;
    return out;
  }

  /**
   * 开/关（关掉后不再写姿势；`release()` 负责把姿势交还）。
   * @param {boolean} enabled
   * @param {{morphs?:boolean}} [options] 透传给 `release()`（`morphs:false` = 不碰 morph，
   *   给「有 VMD 时让位」用：VMD 的 morph 轨道不能被待机清零）
   */
  setEnabled(enabled, options) {
    const next = enabled === true;
    if (next === this.enabled) return this;
    this.enabled = next;
    if (!next) this.release(options);
    return this;
  }

  /** 权重 0~1（预留：以后做「待机 ↔ 动作」交叉淡化；0 = 绑定位） */
  setBlend(blend) {
    this.blend = idleClamp01(idleNum(blend, this.blend));
    this.config.blend = this.blend;
    return this;
  }

  /**
   * v2.2.0：overlay 模式开关。
   * `true` → `update()` 只输出 restPose + poke + 偶发动作池，并用 `target.addBonePose()`（若提供）
   * 叠加到烘焙 idle 的骨姿势；不写呼吸/重心/头微目标/眨眼/口型，也不在 `release()` 里清 morph。
   */
  setOverlayMode(enabled, additiveBoneIndices) {
    this.overlayMode = enabled === true;
    if (this.overlayMode && additiveBoneIndices && typeof additiveBoneIndices.length === 'number') {
      // 冷路径：只在 adapter 创建/首次启用 overlay 时调用一次（热路径只读这个 Set）
      this._overlayAdditive = new Set();
      for (let i = 0; i < additiveBoneIndices.length; i++) this._overlayAdditive.add(additiveBoneIndices[i]);
    } else {
      this._overlayAdditive = null;
    }
    return this;
  }

  /**
   * 交还姿势：把本模块驱动过的骨写回**单位四元数 + 0 位移**、morph 权重写回 0。
   * 只在「确实拥有过姿势」时动手（没跑过就不碰用户的姿势）。
   *
   * @param {{morphs?:boolean}} [options] `morphs:false` → 只交还骨骼、**不动 morph**
   *   （「有 VMD → 待机让位」用：VMD 的表情轨道不能被待机清零）
   * @returns {boolean} 是否真的做了复位
   */
  release(options = {}) {
    if (!this.ownsPose) return false;
    const target = this.target;
    for (const id of IDLE_BONE_IDS) {
      const bone = this.bones[id];
      if (!bone) continue;
      if (typeof target.setBonePose === 'function') target.setBonePose(bone.index, 0, 0, 0, 1, 0, 0, 0);
    }
    // 自然站姿驱动的前臂也要交还（否则关掉待机后手臂还「屈着」——不是绑定位）
    for (const id of IDLE_REST_BONE_IDS) {
      const bone = this.restBones ? this.restBones[id] : null;
      if (!bone) continue;
      if (typeof target.setBonePose === 'function') target.setBonePose(bone.index, 0, 0, 0, 1, 0, 0, 0);
    }
    if (options.morphs !== false && this.overlayMode !== true) {
      for (const key of ['blink', 'mouth']) {
        const index = this.morphs[key];
        if (index < 0) continue;
        if (typeof target.applyMorph === 'function') target.applyMorph(index, 0);
      }
      for (const vowel of IDLE_MOUTH_VOWELS) {
        const entry = this.morphs.vowels && this.morphs.vowels[vowel];
        if (entry && typeof target.applyMorph === 'function') target.applyMorph(entry.index, 0);
      }
    }
    this.ownsPose = false;
    this._mouth = 0;
    this._blinkStart = -1;
    this._blinkPendingDouble = false;
    this._blinkForced = false;
    this._pokeBlinkAt = -1;
    this._tiltStart = -1;
    this._headTargetStart = -1;
    this._headTargetYawRad = 0;
    this._headTargetPitchRad = 0;
    this._headYawTarget = 0;
    this._headPitchTarget = 0;
    if (this._pokes) this._pokes.length = 0;
    // v2.1.0：交还姿势时把偶发动作也中止（输出清零，避免残留抬臂/低头）
    this._actionIndex = -1;
    this._actionStart = -1;
    if (this._actionOut) this._clearActionOutput();
    this.stats.releases++;
    return true;
  }

  /** 动作归零（时间、相位、随机序列、眨眼/歪头/微目标/触碰/心情平滑状态），但不碰姿势（配合 release 用） */
  reset() {
    this.time = 0;
    this._mouth = 0;
    this._blinkStart = -1;
    this._blinkPendingDouble = false;
    this._blinkForced = false;
    this._pokeBlinkAt = -1;
    this._tiltStart = -1;
    this._tiltDir = 1;
    this._headTargetStart = -1;
    this._headTargetYawRad = 0;
    this._headTargetPitchRad = 0;
    this._headYawTarget = 0;
    this._headPitchTarget = 0;
    this._breathCycles = 0;
    this._resetMoodState();
    if (this._pokes) this._pokes.length = 0;
    this._rng = mulberry32(this.seed);
    this._nextBlinkAt = this._randomBetween(this.config.blink.minPeriodSec, this.config.blink.maxPeriodSec);
    this._nextTiltAt = this._randomBetween(this.config.tilt.minPeriodSec, this.config.tilt.maxPeriodSec);
    const tc = this.config.headTarget || {};
    this._nextHeadTargetAt = this._randomBetween(
      idleNum(tc.minIntervalSec, 4), idleNum(tc.maxIntervalSec, 10));
    // v2.1.0：动作池重新排期（30~90s 后首个动作）并清零输出（放在 rng 归位之后 → 固定 seed 可复现）
    this._resetActionState();
    return this;
  }

  /** 口头型输入（等价于每帧 params.mouthOpen；参数总线在 `update(dt, params)` 里传） */
  setMouthOpen(value) {
    this._manualMouth = idleClamp01(value);
    return this;
  }

  /**
   * v2.0 心情/情绪输入（`params.mood` 存在时以参数总线为准；也支持 `setMood(null)` 清除）。
   * 未知名字按 neutral；切换按 `mood.smoothSec` 平滑。
   */
  setMood(name) {
    this._manualMood = typeof name === 'string' && name.length > 0 ? name : null;
    return this;
  }

  /**
   * v2.2.0 overlay 热路径：只输出 **自然站姿 restPose + 骨骼触碰 poke + 偶发动作池**，
   * 不输出呼吸 / 重心 / 头微目标 / 摆臂 / 歪头 / 眨眼 / 口型（那些由烘焙 idle 的 6 条轨 + blink 提供）。
   * 全部复用现有 scratch（`_actionOut` / `_pokeOut` / `_q`），**热路径零分配**；
   * 通过 `_writeBone` → `target.addBonePose()` 把增量叠加到烘焙姿势上。
   */
  _updateOverlay(dt) {
    if (!this.enabled) return false;
    const amp = this.amplitude;
    const blend = this.blend;
    const pokeAmp = this.pokeAmp;

    this.time += dt;
    this.stats.frames++;
    this.stats.time = this.time;

    // ── 偶发动作池 / 触碰包络（复用对象，零分配）──
    this._actionEnvelope();
    const act = this._actionOut;
    if (this._actionIndex >= 0) this.stats.actionActiveFrames++;
    if (act.gestureL > 0 || act.gestureR > 0) this.stats.gestureActiveFrames++;
    const poke = this._pokeEnvelope();
    const pokeActive = (poke.headPitch + poke.headRoll + poke.bodyPitch + poke.bodyRoll
      + poke.bodyShift + poke.bodyCenterRoll + poke.armL + poke.armR + poke.exhale) !== 0;
    if (pokeActive) this.stats.pokeActiveFrames++;

    const armSignL = this.armSigns.L;
    const armSignR = this.armSigns.R;
    const center = this.bones.center;
    const upperBody = this.bones.upperBody;
    const upperBody2 = this.bones.upperBody2;
    const neck = this.bones.neck;
    const head = this.bones.head;
    const shoulderL = this.bones['shoulder.L'];
    const shoulderR = this.bones['shoulder.R'];
    const armL = this.bones['arm.L'];
    const armR = this.bones['arm.R'];
    const elbowL = this.restBones['elbow.L'];
    const elbowR = this.restBones['elbow.R'];
    const rest = this.rest;
    const restL = rest.enabled ? rest.sides.L : null;
    const restR = rest.enabled ? rest.sides.R : null;

    let writes = 0;
    let maxAngle = 0;
    let maxShift = 0;
    let maxGesture = 0;

    if (center) {
      // 只保留身体触碰的分量 + 动作池（偷看手机轻移 / 伸懒腰微升）；没有呼吸/重心摆动
      const shiftX = this._clampShift((poke.bodyShift * pokeAmp.bodyShift + act.centerShift) * blend);
      const liftY = this._clampShift((-poke.exhale * pokeAmp.exhaleShift + act.centerLift) * blend);
      const roll = this._clampAngle((poke.bodyCenterRoll * pokeAmp.bodyCenterRollRad + act.centerRoll) * blend);
      writes += this._writeBone(center.index, 0, 0, roll, shiftX, liftY, 0);
      if (Math.abs(shiftX) > maxShift) maxShift = Math.abs(shiftX);
      if (Math.abs(liftY) > maxShift) maxShift = Math.abs(liftY);
      if (Math.abs(roll) > maxAngle) maxAngle = Math.abs(roll);
    }
    if (upperBody) {
      // 只保留触碰（含头触碰轻呼气）+ 动作池；没有呼吸/重心摆动
      let pitch = this._clampAngle((poke.exhale * pokeAmp.exhaleChestRad
        + poke.bodyPitch * pokeAmp.bodyPitchRad + act.bodyPitch) * blend);
      let roll = this._clampAngle((poke.bodyRoll * pokeAmp.bodyRollRad + act.bodyRoll) * blend);
      let yaw = this._clampAngle(act.bodyYaw * blend);
      const scale = this._angleScale(yaw, pitch, roll);
      if (scale < 1) {
        yaw *= scale;
        pitch *= scale;
        roll *= scale;
      }
      writes += this._writeBone(upperBody.index, yaw, pitch, roll, 0, 0, 0);
      if (Math.abs(yaw) > maxAngle) maxAngle = Math.abs(yaw);
      if (Math.abs(pitch) > maxAngle) maxAngle = Math.abs(pitch);
      if (Math.abs(roll) > maxAngle) maxAngle = Math.abs(roll);
    }
    if (upperBody2) {
      const pokeBodyPitch = upperBody ? 0 : poke.bodyPitch * pokeAmp.bodyPitchRad;
      const pokeBodyRoll = upperBody ? 0 : poke.bodyRoll * pokeAmp.bodyRollRad;
      let pitch = this._clampAngle(pokeBodyPitch * blend);
      let roll = this._clampAngle(pokeBodyRoll * blend);
      const scale2 = this._angleScale(pitch, roll, 0);
      if (scale2 < 1) {
        pitch *= scale2;
        roll *= scale2;
      }
      writes += this._writeBone(upperBody2.index, 0, pitch, roll, 0, 0, 0);
      if (Math.abs(pitch) > maxAngle) maxAngle = Math.abs(pitch);
      if (Math.abs(roll) > maxAngle) maxAngle = Math.abs(roll);
    }
    const neckShare = amp.neckShare;
    const pokeNeckShare = pokeAmp.neckShare;
    // 头部：只有动作池 + 触碰（没有连续微动 / 随机微目标 / 视线 / 歪头）
    const headYawBase = act.yaw;
    const headPitchBase = act.pitch;
    const headRollBase = act.roll;
    const headPitchPoke = poke.headPitch * pokeAmp.headPitchRad;
    const headRollPoke = poke.headRoll * pokeAmp.headRollRad;
    let headYawB = headYawBase * blend;
    let headPitchB = (headPitchBase + headPitchPoke) * blend;
    let headRollB = (headRollBase + headRollPoke) * blend;
    const headScale = this._angleScale(headYawB, headPitchB, headRollB);
    if (headScale < 1) {
      headYawB *= headScale;
      headPitchB *= headScale;
      headRollB *= headScale;
    }
    if (neck) {
      const yaw = this._clampAngle(headYawB * neckShare) * 0.5;
      const pitch = this._clampAngle((headPitchBase * blend * neckShare
        + headPitchPoke * blend * pokeNeckShare) * headScale) * 0.5;
      writes += this._writeBone(neck.index, yaw, pitch, 0, 0, 0, 0);
      if (Math.abs(yaw) > maxAngle) maxAngle = Math.abs(yaw);
      if (Math.abs(pitch) > maxAngle) maxAngle = Math.abs(pitch);
    }
    if (head) {
      const yaw = this._clampAngle(headYawB);
      const pitch = this._clampAngle(headPitchB);
      const roll = this._clampAngle(headRollB);
      writes += this._writeBone(head.index, yaw, pitch, roll, 0, 0, 0);
      if (Math.abs(yaw) > maxAngle) maxAngle = Math.abs(yaw);
      if (Math.abs(pitch) > maxAngle) maxAngle = Math.abs(pitch);
      if (Math.abs(roll) > maxAngle) maxAngle = Math.abs(roll);
    }
    if (shoulderL || shoulderR) {
      // 站姿的肩下沉/略前 + 头触碰沉肩 + 动作池双肩微抬（没有呼吸/摆动的肩联动了）
      const lift = -poke.exhale * pokeAmp.exhaleShoulderRad + act.shoulderLift;
      if (shoulderL) {
        const roll = this._clampAngle((-armSignL) * lift * blend);
        writes += this._writeBone(shoulderL.index,
          restL ? restL.shoulderForwardRad * blend : 0, 0,
          (restL ? restL.shoulderDownRad * blend : 0) + roll, 0, 0, 0);
        if (Math.abs(roll) > maxAngle) maxAngle = Math.abs(roll);
      }
      if (shoulderR) {
        const roll = this._clampAngle((-armSignR) * lift * blend);
        writes += this._writeBone(shoulderR.index,
          restR ? restR.shoulderForwardRad * blend : 0, 0,
          (restR ? restR.shoulderDownRad * blend : 0) + roll, 0, 0, 0);
        if (Math.abs(roll) > maxAngle) maxAngle = Math.abs(roll);
      }
    }
    if (armL || armR) {
      // 上臂 = 自然站姿（向下 + 略向前）+ 手臂触碰抬起 + 动作池抬臂（没有摆臂/呼吸微动）
      if (armL) {
        if (act.gestureL > 0) {
          // v2.4.0 手势：站姿+触碰 FK 四元数 → slerp 到 IK 手势四元数 → blend
          let yawF = this._clampAngle(armSignL * (poke.armL * pokeAmp.armForwardRad + act.armFwdL));
          let rollF = this._clampAngle((-armSignL) * (poke.armL * pokeAmp.armRaiseRad + act.armRaiseL));
          const scaleF = this._angleScale(yawF, 0, rollF);
          if (scaleF < 1) { yawF *= scaleF; rollF *= scaleF; }
          const gAng = this._blendGestureQuat((restL ? restL.forwardRad : 0) + yawF, 0,
            (restL ? restL.downRad : 0) + rollF,
            act.armLQx, act.armLQy, act.armLQz, act.armLQw, act.gestureL, blend);
          writes += this._writeQuat(armL.index);
          if (gAng > maxGesture) maxGesture = gAng;
        } else {
        let yawDyn = this._clampAngle(armSignL * (poke.armL * pokeAmp.armForwardRad + act.armFwdL) * blend);
        let rollDyn = this._clampAngle((-armSignL) * (poke.armL * pokeAmp.armRaiseRad + act.armRaiseL) * blend);
        let pitchDyn = 0;
        const scaleL = this._angleScale(yawDyn, pitchDyn, rollDyn);
        if (scaleL < 1) {
          yawDyn *= scaleL;
          pitchDyn *= scaleL;
          rollDyn *= scaleL;
        }
        writes += this._writeBone(armL.index,
          (restL ? restL.forwardRad * blend : 0) + yawDyn, pitchDyn,
          (restL ? restL.downRad * blend : 0) + rollDyn, 0, 0, 0);
        if (Math.abs(yawDyn) > maxAngle) maxAngle = Math.abs(yawDyn);
        if (Math.abs(rollDyn) > maxAngle) maxAngle = Math.abs(rollDyn);
        if (Math.abs(pitchDyn) > maxAngle) maxAngle = Math.abs(pitchDyn);
        }
      }
      if (armR) {
        if (act.gestureR > 0) {
          let yawF = this._clampAngle(armSignR * (poke.armR * pokeAmp.armForwardRad + act.armFwdR));
          let rollF = this._clampAngle((-armSignR) * (poke.armR * pokeAmp.armRaiseRad + act.armRaiseR));
          const scaleF = this._angleScale(yawF, 0, rollF);
          if (scaleF < 1) { yawF *= scaleF; rollF *= scaleF; }
          const gAng = this._blendGestureQuat((restR ? restR.forwardRad : 0) + yawF, 0,
            (restR ? restR.downRad : 0) + rollF,
            act.armRQx, act.armRQy, act.armRQz, act.armRQw, act.gestureR, blend);
          writes += this._writeQuat(armR.index);
          if (gAng > maxGesture) maxGesture = gAng;
        } else {
        let yawDyn = this._clampAngle(armSignR * (poke.armR * pokeAmp.armForwardRad + act.armFwdR) * blend);
        let rollDyn = this._clampAngle((-armSignR) * (poke.armR * pokeAmp.armRaiseRad + act.armRaiseR) * blend);
        let pitchDyn = 0;
        const scaleR = this._angleScale(yawDyn, pitchDyn, rollDyn);
        if (scaleR < 1) {
          yawDyn *= scaleR;
          pitchDyn *= scaleR;
          rollDyn *= scaleR;
        }
        writes += this._writeBone(armR.index,
          (restR ? restR.forwardRad * blend : 0) + yawDyn, pitchDyn,
          (restR ? restR.downRad * blend : 0) + rollDyn, 0, 0, 0);
        if (Math.abs(yawDyn) > maxAngle) maxAngle = Math.abs(yawDyn);
        if (Math.abs(rollDyn) > maxAngle) maxAngle = Math.abs(rollDyn);
        if (Math.abs(pitchDyn) > maxAngle) maxAngle = Math.abs(pitchDyn);
        }
      }
    }
    if (elbowL || elbowR) {
      // 前臂微屈（静态偏移）+ 手臂触碰屈肘 + 动作池屈肘（没有呼吸/摆动）
      if (elbowL) {
        if (act.gestureL > 0) {
          const bendF = this._clampAngle(armSignL * (poke.armL * pokeAmp.armElbowRad + act.elbowL));
          const gAng = this._blendGestureQuat((restL ? restL.elbowBendRad : 0) + bendF, 0, 0,
            act.elbowLQx, act.elbowLQy, act.elbowLQz, act.elbowLQw, act.gestureL, blend);
          writes += this._writeQuat(elbowL.index);
          if (gAng > maxGesture) maxGesture = gAng;
        } else {
        const bendDyn = this._clampAngle(armSignL * (poke.armL * pokeAmp.armElbowRad + act.elbowL) * blend);
        writes += this._writeBone(elbowL.index,
          (restL ? restL.elbowBendRad * blend : 0) + bendDyn, 0, 0, 0, 0, 0);
        if (Math.abs(bendDyn) > maxAngle) maxAngle = Math.abs(bendDyn);
        }
      }
      if (elbowR) {
        if (act.gestureR > 0) {
          const bendF = this._clampAngle(armSignR * (poke.armR * pokeAmp.armElbowRad + act.elbowR));
          const gAng = this._blendGestureQuat((restR ? restR.elbowBendRad : 0) + bendF, 0, 0,
            act.elbowRQx, act.elbowRQy, act.elbowRQz, act.elbowRQw, act.gestureR, blend);
          writes += this._writeQuat(elbowR.index);
          if (gAng > maxGesture) maxGesture = gAng;
        } else {
        const bendDyn = this._clampAngle(armSignR * (poke.armR * pokeAmp.armElbowRad + act.elbowR) * blend);
        writes += this._writeBone(elbowR.index,
          (restR ? restR.elbowBendRad * blend : 0) + bendDyn, 0, 0, 0, 0, 0);
        if (Math.abs(bendDyn) > maxAngle) maxAngle = Math.abs(bendDyn);
        }
      }
    }

    this.ownsPose = writes > 0;
    this.stats.boneWrites += writes;
    if (maxAngle > this.stats.maxAngleDeg * idleDEG) this.stats.maxAngleDeg = maxAngle / idleDEG;
    if (maxGesture > this.stats.gestureMaxAngleDeg * idleDEG) this.stats.gestureMaxAngleDeg = maxGesture / idleDEG;
    if (this._maxBoneAngle > this.stats.maxBoneAngleDeg * idleDEG) this.stats.maxBoneAngleDeg = this._maxBoneAngle / idleDEG;
    const restAngle = rest.maxRestAngleRad;
    if (restAngle > this.stats.restAngleDeg * idleDEG) this.stats.restAngleDeg = restAngle / idleDEG;
    this._maxBoneAngle = 0;
    if (maxShift > this.stats.maxShift) this.stats.maxShift = maxShift;
    return this.ownsPose;
  }

  /**
   * 热路径：推进一帧并把结果写进适配器。
   *
   * @param {number} dtSeconds 帧间隔（秒；会被钳到 0~0.25）
   * @param {{mouthOpen?:number, eyeBlink?:number, lookX?:number, lookY?:number, mood?:string}} [params]
   *   参数总线快照（只读；缺字段按默认值）
   * @returns {boolean} 本帧是否真的驱动了姿势
   */
  update(dtSeconds, params) {
    if (!this.enabled) return false;
    const dt = idleClamp(idleNum(dtSeconds, 0), 0, 0.25);
    if (this.overlayMode) return this._updateOverlay(dt);
    const cfg = this.config;
    const amp = this.amplitude;
    const p = params || EMPTY_PARAMS;
    const blend = this.blend;

    this.time += dt;
    this.stats.frames++;
    this.stats.time = this.time;

    // ── 心情/情绪调制（可选；中性时系数恒为 1，不改变任何动作）──
    this._updateMood(dt, p);

    // ── 呼吸（v2.0 非对称：吸气短、呼气长；相位累计以便 sad 时变慢）──
    this._breathCycles += dt * amp.breathHz * this._moodBreathRate;
    const breath = poseAsymmetricBreathWave(this._breathCycles, amp.breathInhaleFraction);
    // ── 重心（v2.0：0.10Hz 主摆 + 0.037Hz 低频漂移叠加，归一化到 ±1）──
    const wSway = Math.PI * 2 * amp.swayHz;
    const wDrift = Math.PI * 2 * amp.swayDriftHz;
    const sway = (1 - amp.swayDriftWeight) * Math.sin(wSway * this.time)
      + amp.swayDriftWeight * Math.sin(wDrift * this.time + amp.swayDriftPhase);
    // ── 头部连续微动（频率与相位错开，避免「机械同步」感；幅度可被心情放大/缩小）──
    const wHead = Math.PI * 2 * amp.headHz;
    const headGain = this._moodHeadGain;
    const yawOsc = Math.sin(wHead * this.time);
    const pitchOsc = Math.sin(wHead * 0.63 * this.time + 0.9);
    const rollOsc = Math.sin(wHead * 0.41 * this.time + 2.1);

    // ── v2.1.0 偶发动作池（30~90s 一次；开始时会把微目标/歪头推后，避免叠加）──
    this._actionEnvelope();
    const act = this._actionOut;
    if (this._actionIndex >= 0) this.stats.actionActiveFrames++;
    if (act.gestureL > 0 || act.gestureR > 0) this.stats.gestureActiveFrames++;

    // ── 随机微目标（视线左右扫 / 点头；与歪头错开）──
    this._headTargetEnvelope();
    const headYawTarget = this._headYawTarget;
    const headPitchTarget = this._headPitchTarget;

    // ── 偶尔歪头（事件状态机；头部微目标进行中会被顺延）──
    const tilt = this._tiltEnvelope();

    // ── 视线跟随（可选，来自参数总线 lookX/lookY）──
    let lookYaw = 0;
    let lookPitch = 0;
    if (cfg.look && cfg.look.enabled) {
      lookYaw = idleClamp(idleNum(p.lookX, 0), -1, 1) * amp.lookYawRad * blend;
      lookPitch = idleClamp(idleNum(p.lookY, 0), -1, 1) * amp.lookPitchRad * blend;
    }

    // ── 骨骼触碰包络（写进复用对象，零分配；加在下面各角度上，与呼吸/歪头叠加）──
    const poke = this._pokeEnvelope();
    const pokeAmp = this.pokeAmp;
    const pokeActive = (poke.headPitch + poke.headRoll + poke.bodyPitch + poke.bodyRoll
      + poke.bodyShift + poke.bodyCenterRoll + poke.armL + poke.armR + poke.exhale) !== 0;
    if (pokeActive) this.stats.pokeActiveFrames++;

    // ── 手臂前后轻摆（v2.0；左右错相位，叠在站姿 forward 之上）──
    const armSignL = this.armSigns.L;
    const armSignR = this.armSigns.R;
    const swingPhase = Math.PI * 2 * amp.armSwingHz * this.time + amp.armSwingPhase;
    const swingL = Math.sin(swingPhase) * amp.armSwingRad;
    const swingR = Math.sin(swingPhase + 0.55) * amp.armSwingRad;

    // ── 骨骼输出（全部乘 blend；安全阀 maxAngleRad / maxShift）──
    const center = this.bones.center;
    const upperBody = this.bones.upperBody;
    const upperBody2 = this.bones.upperBody2;
    const neck = this.bones.neck;
    const head = this.bones.head;
    const shoulderL = this.bones['shoulder.L'];
    const shoulderR = this.bones['shoulder.R'];
    const armL = this.bones['arm.L'];
    const armR = this.bones['arm.R'];
    const elbowL = this.restBones['elbow.L'];
    const elbowR = this.restBones['elbow.R'];
    const rest = this.rest;
    const restL = rest.enabled ? rest.sides.L : null;
    const restR = rest.enabled ? rest.sides.R : null;

    let writes = 0;
    let maxAngle = 0;
    let maxShift = 0;
    let maxGesture = 0;

    if (center) {
      // 重心移动 + 身体触碰的重心轻移 + v2.1 动作池（偷看手机轻移 / 伸懒腰微升）；呼吸起伏 − 头触碰的轻呼气下沉
      const shiftX = this._clampShift((sway * amp.centerShiftX + poke.bodyShift * pokeAmp.bodyShift + act.centerShift) * blend);
      const liftY = this._clampShift((breath * amp.centerLiftY - poke.exhale * pokeAmp.exhaleShift + act.centerLift) * blend);
      const roll = this._clampAngle((sway * amp.centerRollRad
        + poke.bodyCenterRoll * pokeAmp.bodyCenterRollRad + act.centerRoll) * blend);
      writes += this._writeBone(center.index, 0, 0, roll, shiftX, liftY, 0);
      if (Math.abs(shiftX) > maxShift) maxShift = Math.abs(shiftX);
      if (Math.abs(liftY) > maxShift) maxShift = Math.abs(liftY);
      if (Math.abs(roll) > maxAngle) maxAngle = Math.abs(roll);
    }
    if (upperBody) {
      // 呼吸俯仰 + 头触碰轻呼气（轻微含胸）+ 身体触碰前后倾 + v2.1 动作池（前倾 / 后仰 / 张望上身转）
      let pitch = this._clampAngle((breath * amp.chestPitchRad
        + poke.exhale * pokeAmp.exhaleChestRad
        + poke.bodyPitch * pokeAmp.bodyPitchRad + act.bodyPitch) * blend);
      // v2.0：上身**反相**侧倾（重心向一侧移，上身在骨盆之上反向补偿）+ 身体触碰侧倾
      let roll = this._clampAngle((-sway * amp.chestRollRad
        + poke.bodyRoll * pokeAmp.bodyRollRad + act.bodyRoll) * blend);
      // v2.1：张望时上身随头轻转（偏航）；组合转角安全阀覆盖三轴
      let yaw = this._clampAngle(act.bodyYaw * blend);
      // 组合转角安全阀：偏航 + 俯仰 + 侧倾的合成旋转角也 ≤ maxAngleRad
      const scale = this._angleScale(yaw, pitch, roll);
      if (scale < 1) {
        yaw *= scale;
        pitch *= scale;
        roll *= scale;
      }
      const liftY = this._clampShift(breath * amp.chestLiftY * blend);
      // v2.0：上身位移反相补偿（重心 +X → 上身局部 −X，保持头/胸在支撑点上方）
      const tx = this._clampShift(-sway * amp.upperCounterShift * blend);
      writes += this._writeBone(upperBody.index, yaw, pitch, roll, tx, liftY, 0);
      if (Math.abs(tx) > maxShift) maxShift = Math.abs(tx);
      if (Math.abs(liftY) > maxShift) maxShift = Math.abs(liftY);
      if (Math.abs(yaw) > maxAngle) maxAngle = Math.abs(yaw);
      if (Math.abs(pitch) > maxAngle) maxAngle = Math.abs(pitch);
      if (Math.abs(roll) > maxAngle) maxAngle = Math.abs(roll);
    }
    if (upperBody2) {
      // 上半身2 反向抵消一点，胸口起伏看起来是「呼吸」而不是整体前倾；
      // 没有上半身（只有上半身2 的模型）时，身体触碰的倾角由这根骨承担
      const pokeBodyPitch = upperBody ? 0 : poke.bodyPitch * pokeAmp.bodyPitchRad;
      const pokeBodyRoll = upperBody ? 0 : poke.bodyRoll * pokeAmp.bodyRollRad;
      let pitch = this._clampAngle((-breath * amp.chestPitchRad * 0.45 + pokeBodyPitch) * blend);
      let roll = this._clampAngle((-sway * amp.chestRollRad * 0.35 + pokeBodyRoll) * blend);
      const scale2 = this._angleScale(pitch, roll, 0);
      if (scale2 < 1) {
        pitch *= scale2;
        roll *= scale2;
      }
      writes += this._writeBone(upperBody2.index, 0, pitch, roll, 0, 0, 0);
      if (Math.abs(pitch) > maxAngle) maxAngle = Math.abs(pitch);
      if (Math.abs(roll) > maxAngle) maxAngle = Math.abs(roll);
    }
    const neckShare = amp.neckShare;
    const pokeNeckShare = pokeAmp.neckShare;
    // v2.0：头部 = 连续微动 × 心情增益 + 随机微目标 + 视线跟随 + 触碰（歪头只进滚转）
    // v2.1：+ 偶发动作池（张望扫视 / 偷看手机低头 / 伸懒腰抬头）
    const headYawBase = yawOsc * amp.headYawRad * headGain + headYawTarget + lookYaw + act.yaw;
    const headPitchBase = pitchOsc * amp.headPitchRad * headGain + headPitchTarget + lookPitch + act.pitch;
    const headRollBase = rollOsc * amp.headRollRad * headGain + tilt * amp.tiltRollRad + act.roll;
    const headPitchPoke = poke.headPitch * pokeAmp.headPitchRad;
    const headRollPoke = poke.headRoll * pokeAmp.headRollRad;
    // 逐轴钳制后再做合成角安全阀（偏航+俯仰+滚转的组合旋转角也 ≤ maxAngleRad）
    let headYawB = headYawBase * blend;
    let headPitchB = (headPitchBase + headPitchPoke) * blend;
    let headRollB = (headRollBase + headRollPoke) * blend;
    const headScale = this._angleScale(headYawB, headPitchB, headRollB);
    if (headScale < 1) {
      headYawB *= headScale;
      headPitchB *= headScale;
      headRollB *= headScale;
    }
    if (neck) {
      const yaw = this._clampAngle(headYawB * neckShare) * 0.5;
      // 触碰的点头按 poke.neckShare 分担（与头部微动的 head.neckShare 各自独立）
      const pitch = this._clampAngle((headPitchBase * blend * neckShare
        + headPitchPoke * blend * pokeNeckShare) * headScale) * 0.5;
      writes += this._writeBone(neck.index, yaw, pitch, 0, 0, 0, 0);
      if (Math.abs(yaw) > maxAngle) maxAngle = Math.abs(yaw);
      if (Math.abs(pitch) > maxAngle) maxAngle = Math.abs(pitch);
    }
    if (head) {
      const yaw = this._clampAngle(headYawB);
      const pitch = this._clampAngle(headPitchB);
      const roll = this._clampAngle(headRollB);
      const bobY = this._clampShift(breath * amp.headBobY * blend);
      writes += this._writeBone(head.index, yaw, pitch, roll, 0, bobY, 0);
      if (Math.abs(bobY) > maxShift) maxShift = Math.abs(bobY);
      if (Math.abs(yaw) > maxAngle) maxAngle = Math.abs(yaw);
      if (Math.abs(pitch) > maxAngle) maxAngle = Math.abs(pitch);
      if (Math.abs(roll) > maxAngle) maxAngle = Math.abs(roll);
    }
    if (shoulderL || shoulderR) {
      // 摆动 + v2.0 呼吸肩联动（吸气微抬、呼气回沉 − 头触碰轻呼气沉肩）+ v2.1 动作池双肩微抬
      // 动态部分受安全阀约束；自然站姿的肩下沉/略前是静态偏移，不进安全阀口径
      const lift = breath * amp.shoulderLiftRad - poke.exhale * pokeAmp.exhaleShoulderRad + act.shoulderLift;
      if (shoulderL) {
        const roll = this._clampAngle((sway * amp.shoulderRollRad + (-armSignL) * lift) * blend);
        writes += this._writeBone(shoulderL.index,
          restL ? restL.shoulderForwardRad * blend : 0, 0,
          (restL ? restL.shoulderDownRad * blend : 0) + roll, 0, 0, 0);
        if (Math.abs(roll) > maxAngle) maxAngle = Math.abs(roll);
      }
      if (shoulderR) {
        const roll = this._clampAngle((-sway * amp.shoulderRollRad + (-armSignR) * lift) * blend);
        writes += this._writeBone(shoulderR.index,
          restR ? restR.shoulderForwardRad * blend : 0, 0,
          (restR ? restR.shoulderDownRad * blend : 0) + roll, 0, 0, 0);
        if (Math.abs(roll) > maxAngle) maxAngle = Math.abs(roll);
      }
    }
    if (armL || armR) {
      // 上臂 = 自然站姿（向下 + 略向前）+ 摆动/呼吸微动 + v2.0 前后轻摆 + 手臂触碰抬起 + v2.1 动作池抬臂
      // （动态部分逐轴受安全阀约束；自然站姿单独记账）
      const pitchBase = this._clampAngle(breath * amp.armRollRad * 0.5 * blend);
      if (armL) {
        if (act.gestureL > 0) {
          // v2.4.0 手势：站姿+微动的 FK 四元数（不含 blend）→ slerp 到 IK 手势四元数 → blend
          let yawF = this._clampAngle(armSignL * (swingL + poke.armL * pokeAmp.armForwardRad + act.armFwdL));
          let rollF = this._clampAngle(sway * amp.armRollRad
            + (-armSignL) * (poke.armL * pokeAmp.armRaiseRad + act.armRaiseL));
          let pitchF = this._clampAngle(breath * amp.armRollRad * 0.5);
          const scaleF = this._angleScale(yawF, pitchF, rollF);
          if (scaleF < 1) { yawF *= scaleF; pitchF *= scaleF; rollF *= scaleF; }
          const gAng = this._blendGestureQuat((restL ? restL.forwardRad : 0) + yawF, pitchF,
            (restL ? restL.downRad : 0) + rollF,
            act.armLQx, act.armLQy, act.armLQz, act.armLQw, act.gestureL, blend);
          writes += this._writeQuat(armL.index);
          if (gAng > maxGesture) maxGesture = gAng;
        } else {
        let yawDyn = this._clampAngle(armSignL * (swingL + poke.armL * pokeAmp.armForwardRad + act.armFwdL) * blend);
        let rollDyn = this._clampAngle((sway * amp.armRollRad
          + (-armSignL) * (poke.armL * pokeAmp.armRaiseRad + act.armRaiseL)) * blend);
        let pitchDyn = pitchBase;
        const scaleL = this._angleScale(yawDyn, pitchDyn, rollDyn);
        if (scaleL < 1) {
          yawDyn *= scaleL;
          pitchDyn *= scaleL;
          rollDyn *= scaleL;
        }
        writes += this._writeBone(armL.index,
          (restL ? restL.forwardRad * blend : 0) + yawDyn, pitchDyn,
          (restL ? restL.downRad * blend : 0) + rollDyn, 0, 0, 0);
        if (Math.abs(yawDyn) > maxAngle) maxAngle = Math.abs(yawDyn);
        if (Math.abs(rollDyn) > maxAngle) maxAngle = Math.abs(rollDyn);
        if (Math.abs(pitchDyn) > maxAngle) maxAngle = Math.abs(pitchDyn);
        }
      }
      if (armR) {
        if (act.gestureR > 0) {
          let yawF = this._clampAngle(armSignR * (swingR + poke.armR * pokeAmp.armForwardRad + act.armFwdR));
          let rollF = this._clampAngle(-sway * amp.armRollRad
            + (-armSignR) * (poke.armR * pokeAmp.armRaiseRad + act.armRaiseR));
          let pitchF = this._clampAngle(breath * amp.armRollRad * 0.5);
          const scaleF = this._angleScale(yawF, pitchF, rollF);
          if (scaleF < 1) { yawF *= scaleF; pitchF *= scaleF; rollF *= scaleF; }
          const gAng = this._blendGestureQuat((restR ? restR.forwardRad : 0) + yawF, pitchF,
            (restR ? restR.downRad : 0) + rollF,
            act.armRQx, act.armRQy, act.armRQz, act.armRQw, act.gestureR, blend);
          writes += this._writeQuat(armR.index);
          if (gAng > maxGesture) maxGesture = gAng;
        } else {
        let yawDyn = this._clampAngle(armSignR * (swingR + poke.armR * pokeAmp.armForwardRad + act.armFwdR) * blend);
        let rollDyn = this._clampAngle((-sway * amp.armRollRad
          + (-armSignR) * (poke.armR * pokeAmp.armRaiseRad + act.armRaiseR)) * blend);
        let pitchDyn = pitchBase;
        const scaleR = this._angleScale(yawDyn, pitchDyn, rollDyn);
        if (scaleR < 1) {
          yawDyn *= scaleR;
          pitchDyn *= scaleR;
          rollDyn *= scaleR;
        }
        writes += this._writeBone(armR.index,
          (restR ? restR.forwardRad * blend : 0) + yawDyn, pitchDyn,
          (restR ? restR.downRad * blend : 0) + rollDyn, 0, 0, 0);
        if (Math.abs(yawDyn) > maxAngle) maxAngle = Math.abs(yawDyn);
        if (Math.abs(rollDyn) > maxAngle) maxAngle = Math.abs(rollDyn);
        if (Math.abs(pitchDyn) > maxAngle) maxAngle = Math.abs(pitchDyn);
        }
      }
    }
    if (elbowL || elbowR) {
      // 前臂微屈（静态偏移）+ v2.0 肘随呼吸微动 / 手臂触碰屈肘 + v2.1 动作池屈肘（左右符号分别带对）
      if (elbowL) {
        if (act.gestureL > 0) {
          const bendF = this._clampAngle(armSignL * (breath * amp.elbowBreathRad
            + poke.armL * pokeAmp.armElbowRad + act.elbowL));
          const gAng = this._blendGestureQuat((restL ? restL.elbowBendRad : 0) + bendF, 0, 0,
            act.elbowLQx, act.elbowLQy, act.elbowLQz, act.elbowLQw, act.gestureL, blend);
          writes += this._writeQuat(elbowL.index);
          if (gAng > maxGesture) maxGesture = gAng;
        } else {
        const bendDyn = this._clampAngle(armSignL * (breath * amp.elbowBreathRad
          + poke.armL * pokeAmp.armElbowRad + act.elbowL) * blend);
        writes += this._writeBone(elbowL.index,
          (restL ? restL.elbowBendRad * blend : 0) + bendDyn, 0, 0, 0, 0, 0);
        if (Math.abs(bendDyn) > maxAngle) maxAngle = Math.abs(bendDyn);
        }
      }
      if (elbowR) {
        if (act.gestureR > 0) {
          const bendF = this._clampAngle(armSignR * (breath * amp.elbowBreathRad
            + poke.armR * pokeAmp.armElbowRad + act.elbowR));
          const gAng = this._blendGestureQuat((restR ? restR.elbowBendRad : 0) + bendF, 0, 0,
            act.elbowRQx, act.elbowRQy, act.elbowRQz, act.elbowRQw, act.gestureR, blend);
          writes += this._writeQuat(elbowR.index);
          if (gAng > maxGesture) maxGesture = gAng;
        } else {
        const bendDyn = this._clampAngle(armSignR * (breath * amp.elbowBreathRad
          + poke.armR * pokeAmp.armElbowRad + act.elbowR) * blend);
        writes += this._writeBone(elbowR.index,
          (restR ? restR.elbowBendRad * blend : 0) + bendDyn, 0, 0, 0, 0, 0);
        if (Math.abs(bendDyn) > maxAngle) maxAngle = Math.abs(bendDyn);
        }
      }
    }

    // ── 眨眼（随机 2.5~5.5s，单次 ~120ms，15% 双连眨；触碰可触发一次；没有 morph 就跳过并计数）──
    const blinkWeight = this._blinkWeight(this.time, params);
    // ── 口型（mouthOpen 0..1 → あ/口パク …；线性 + 时间平滑）──
    const mouthWeight = this._mouthWeight(dt, p);

    this._morphCount = 0;
    const morphs = this.morphs;
    if (morphs.blink >= 0) {
      if (blinkWeight > 0) this.stats.blinkApplied++;
      this._morphEntries[this._morphCount][0] = morphs.blink;
      this._morphEntries[this._morphCount][1] = blinkWeight;
      this._morphCount++;
    } else if (blinkWeight > 0) {
      this.stats.blinkSkipped++;
    }
    const mouthIndex = this._mouthMorphIndex(cfg.mouth.vowel, this.time);
    if (mouthIndex >= 0) {
      if (mouthWeight > 0) this.stats.mouthFrames++;
      this._morphEntries[this._morphCount][0] = mouthIndex;
      this._morphEntries[this._morphCount][1] = mouthWeight;
      this._morphCount++;
    } else if (mouthWeight > 0) {
      this.stats.mouthSkipped++;
    }
    const morphWrites = this._writeMorphs();

    this.ownsPose = writes > 0 || morphWrites > 0;
    this.stats.boneWrites += writes;
    this.stats.morphWrites += morphWrites;
    if (maxAngle > this.stats.maxAngleDeg * idleDEG) this.stats.maxAngleDeg = maxAngle / idleDEG;
    if (maxGesture > this.stats.gestureMaxAngleDeg * idleDEG) this.stats.gestureMaxAngleDeg = maxGesture / idleDEG;
    if (this._maxBoneAngle > this.stats.maxBoneAngleDeg * idleDEG) this.stats.maxBoneAngleDeg = this._maxBoneAngle / idleDEG;
    const restAngle = rest.maxRestAngleRad;
    if (restAngle > this.stats.restAngleDeg * idleDEG) this.stats.restAngleDeg = restAngle / idleDEG;
    this._maxBoneAngle = 0;
    if (maxShift > this.stats.maxShift) this.stats.maxShift = maxShift;
    this.stats.lastBlinkWeight = blinkWeight;
    this.stats.lastMouthWeight = mouthWeight;
    return this.ownsPose;
  }

  /** 状态快照（UI/测试/报告用；不算热路径） */
  getInfo() {
    const bones = Object.create(null);
    for (const id of IDLE_BONE_IDS) {
      const hit = this.bones[id];
      bones[id] = hit ? { index: hit.index, name: hit.name, tier: hit.tier, confidence: hit.confidence, via: hit.via } : null;
    }
    const vowels = Object.create(null);
    for (const vowel of IDLE_MOUTH_VOWELS) {
      const entry = this.morphs.vowels && this.morphs.vowels[vowel];
      if (entry) vowels[vowel] = { index: entry.index, name: entry.name };
    }
    const restBones = Object.create(null);
    for (const id of IDLE_REST_BONE_IDS) {
      const hit = this.restBones[id];
      restBones[id] = hit ? { index: hit.index, name: hit.name, tier: hit.tier, confidence: hit.confidence, via: hit.via } : null;
    }
    return {
      version: this.version,
      overlayMode: this.overlayMode === true,
      enabled: this.enabled,
      blend: this.blend,
      time: this.time,
      height: this.height,
      unitsPerPercent: this.unitsPerPercent,
      frequencies: {
        breathing: this.amplitude.breathHz,
        sway: this.amplitude.swayHz,
        head: this.amplitude.headHz,
        swayDrift: this.amplitude.swayDriftHz,
        armSwing: this.amplitude.armSwingHz,
      },
      /** 设计频率（`IDLE_FREQUENCIES` 的常量，配置没覆盖时与上面一致） */
      designFrequencies: { ...IDLE_FREQUENCIES },
      config: {
        breathing: { ...this.config.breathing },
        sway: { ...this.config.sway },
        head: { ...this.config.head },
        headTarget: { ...this.config.headTarget },
        arm: { ...this.config.arm },
        blink: { ...this.config.blink },
        mouth: { ...this.config.mouth },
        tilt: { ...this.config.tilt },
        look: { ...this.config.look },
        restPose: this.config.restPose === false ? false : { ...this.config.restPose },
        poke: { ...this.config.poke },
        mood: cloneMoodConfig(this.config.mood),
        actions: cloneActionsConfig(this.config.actions),
        maxAngleDeg: this.config.maxAngleDeg,
        maxShiftPercent: this.config.maxShiftPercent,
        seed: this.config.seed,
      },
      amplitude: { ...this.amplitude },
      /** v2.0：头部随机微目标（视线左右扫 / 点头）的配置、当前事件与统计 */
      headTarget: {
        enabled: !this.config.headTarget || this.config.headTarget.enabled !== false,
        minIntervalSec: this.config.headTarget ? this.config.headTarget.minIntervalSec : 0,
        maxIntervalSec: this.config.headTarget ? this.config.headTarget.maxIntervalSec : 0,
        yawDeg: this.config.headTarget ? this.config.headTarget.yawDeg : 0,
        pitchDeg: this.config.headTarget ? this.config.headTarget.pitchDeg : 0,
        minAmpDeg: this.config.headTarget ? this.config.headTarget.minAmpDeg : 0,
        inSec: this.config.headTarget ? this.config.headTarget.inSec : 0,
        holdSec: this.config.headTarget ? this.config.headTarget.holdSec : 0,
        outSec: this.config.headTarget ? this.config.headTarget.outSec : 0,
        staggerSec: this.config.headTarget ? this.config.headTarget.staggerSec : 0,
        active: this._headTargetStart >= 0,
        nextAt: round3(this._nextHeadTargetAt),
        targetYawDeg: round3(this._headTargetYawRad / idleDEG),
        targetPitchDeg: round3(this._headTargetPitchRad / idleDEG),
        targetYawNowDeg: round3(this._headYawTarget / idleDEG),
        targetPitchNowDeg: round3(this._headPitchTarget / idleDEG),
        events: this.stats.headTargetEvents,
        yawEvents: this.stats.headTargetYawEvents,
        pitchEvents: this.stats.headTargetPitchEvents,
        bothEvents: this.stats.headTargetBothEvents,
      },
      /** v2.0：心情/情绪调制（当前平滑后的系数 + 系数表） */
      mood: {
        enabled: this._mood.enabled,
        available: IDLE_MOODS.slice(),
        current: this._moodName,
        default: this._mood.defaultName,
        headGain: round3(this._moodHeadGain),
        breathRate: round3(this._moodBreathRate),
        intervalScale: round3(this._moodIntervalScale),
        table: moodTableInfo(this._mood.table),
        changes: this.stats.moodChanges,
      },
      /** v2.1.0：偶发动作池（动作名/标签/概率/间隔/当前动作/振幅/统计） */
      actions: actionInfo(this),
      /** 自然站姿：每侧符号/绑定已下沉角/实际下旋角（度；排障与验收用） */
      restPose: {
        enabled: this.rest.enabled,
        bindDownDeg: { ...this.rest.bindDownDeg },
        sides: {
          L: this.rest.sides.L ? restSideInfo(this.rest.sides.L) : null,
          R: this.rest.sides.R ? restSideInfo(this.rest.sides.R) : null,
        },
      },
      /** 骨骼触碰（头/身/手臂）的配置与统计 */
      poke: this.getPokeInfo(),
      bones,
      restBones,
      boneCoverage: { found: this.targets.found.slice(), missing: this.targets.missing.slice() },
      restCoverage: { found: this.targets.restFound.slice(), missing: this.targets.restMissing.slice() },
      morphs: {
        blink: this.morphs.blink >= 0 ? { index: this.morphs.blink, name: this.morphs.blinkName, tier: 'semantic' } : null,
        mouth: this.morphs.mouth >= 0 ? { index: this.morphs.mouth, name: this.morphs.mouthName, priority: this.morphs.mouthVowel } : null,
        vowels,
      },
      stats: { ...this.stats },
      standard: this.standard
        ? {
          height: this.standard.height,
          modelScale: this.standard.modelScale,
          coverage: this.standard.coverage,
        }
        : null,
    };
  }

  // ── 内部：写骨骼 / 写 morph ──

  _clampAngle(rad) {
    const limit = this.amplitude.maxAngleRad;
    if (!Number.isFinite(rad)) return 0;
    return rad > limit ? limit : rad < -limit ? -limit : rad;
  }

  /** v2.0：位移安全阀（±maxShiftPercent × 高度，单位 MMD） */
  _clampShift(units) {
    const limit = this.amplitude.maxShiftUnits;
    if (!Number.isFinite(units)) return 0;
    return units > limit ? limit : units < -limit ? -limit : units;
  }

  /**
   * v2.0：多轴组合转角安全阀的缩放系数。欧拉角 (yaw,pitch,roll) 的合成旋转角
   * 不超过三分量平方和开方（`qY⊗qX⊗qZ` 的二阶展开），所以把平方和归一到
   * `maxAngleRad` 以内即可保证整根骨的实际旋转角也 ≤ 安全阀（热路径只算一个 sqrt）。
   */
  _angleScale(yaw, pitch, roll) {
    const n = Math.sqrt(yaw * yaw + pitch * pitch + roll * roll);
    const limit = this.amplitude.maxAngleRad;
    return n > limit && n > 0 ? limit / n : 1;
  }

  _writeBone(index, yaw, pitch, roll, tx, ty, tz) {
    const target = this.target;
    if (this.overlayMode && this._overlayAdditive && this._overlayAdditive.has(index)
      && typeof target.addBonePose === 'function') {
      quatFromYawPitchRoll(yaw, pitch, roll, this._q);
      target.addBonePose(index, this._q[0], this._q[1], this._q[2], this._q[3], tx, ty, tz);
      const addAngle = quatAngle(this._q);
      if (addAngle > this._maxBoneAngle) this._maxBoneAngle = addAngle;
      return 1;
    }
    if (typeof target.setBonePose !== 'function') return 0;
    quatFromYawPitchRoll(yaw, pitch, roll, this._q);
    target.setBonePose(index, this._q[0], this._q[1], this._q[2], this._q[3], tx, ty, tz);
    // 实际写进骨骼的**总**旋转角（自然站姿 + 微动）：只进诊断统计，不参与安全阀判断
    const angle = quatAngle(this._q);
    if (angle > this._maxBoneAngle) this._maxBoneAngle = angle;
    return 1;
  }

  /**
   * v2.4.0：把 `this._q` 里的四元数写进骨骼（目标/overlay 叠加规则与 `_writeBone` 相同）。
   * 手势 IK 四元数走这里；同样把实际旋转角记进 `_maxBoneAngle`（用于 `maxBoneAngleDeg`）。
   */
  _writeQuat(index) {
    const target = this.target;
    const q = this._q;
    if (this.overlayMode && this._overlayAdditive && this._overlayAdditive.has(index)
      && typeof target.addBonePose === 'function') {
      target.addBonePose(index, q[0], q[1], q[2], q[3], 0, 0, 0);
      const addAngle = quatAngle(q);
      if (addAngle > this._maxBoneAngle) this._maxBoneAngle = addAngle;
      return 1;
    }
    if (typeof target.setBonePose !== 'function') return 0;
    target.setBonePose(index, q[0], q[1], q[2], q[3], 0, 0, 0);
    const angle = quatAngle(q);
    if (angle > this._maxBoneAngle) this._maxBoneAngle = angle;
    return 1;
  }

  /**
   * v2.4.0 手势四元数合成（**热路径零分配**）：
   *   qFK = quatFromYawPitchRoll(yawF, pitchF, rollF)（站姿+微动的 FK 四元数，弧度）
   *   q   = slerp(qFK, qGesture, weight)；blend < 1 时再从单位四元数 slerp(blend)
   * 结果写进 `this._q`，返回其旋转角（弧度）。
   */
  _blendGestureQuat(yawF, pitchF, rollF, gx, gy, gz, gw, weight, blend) {
    quatFromYawPitchRoll(yawF, pitchF, rollF, this._gqA);
    quatSlerpInto(this._gqA[0], this._gqA[1], this._gqA[2], this._gqA[3], gx, gy, gz, gw, weight, this._gqB);
    if (blend < 1) {
      quatSlerpInto(0, 0, 0, 1, this._gqB[0], this._gqB[1], this._gqB[2], this._gqB[3], blend, this._q);
    } else {
      this._q[0] = this._gqB[0]; this._q[1] = this._gqB[1];
      this._q[2] = this._gqB[2]; this._q[3] = this._gqB[3];
    }
    return quatAngle(this._q);
  }

  _writeMorphs() {
    const count = this._morphCount;
    if (count <= 0) return 0;
    const target = this.target;
    if (typeof target.applyMorphWeights === 'function') {
      target.applyMorphWeights(this._morphEntries, count);
      return count;
    }
    let writes = 0;
    if (typeof target.applyMorph === 'function') {
      for (let i = 0; i < count; i++) {
        const entry = this._morphEntries[i];
        target.applyMorph(entry[0], entry[1]);
        writes++;
      }
    }
    return writes;
  }

  _randomBetween(min, max) {
    const a = idleNum(min, 0);
    const b = idleNum(max, a);
    const lo = Math.min(a, b);
    const hi = Math.max(a, b);
    return lo + this._rng() * (hi - lo);
  }

  /**
   * 眨眼包络：0 = 睁眼，1 = 闭眼；单次 `closeSec`（默认 120ms）。
   *
   * v2.0：
   *  - 自然眨眼结束后按 `doubleChance`（默认 0.15）概率排第二次（间隔 `doubleGapSec`），
   *    第二次结束时不再连判；下一次自然眨眼仍是从结束时刻起随机 2.5~5.5s；
   *  - 触碰（头）可排一次「强制眨眼」（`_pokeBlinkAt`），不参与双连眨判定；
   *  - 固定 seed → 事件序列完全可复现。
   */
  _blinkWeight(time, params) {
    const cfg = this.config.blink;
    const closeSec = Math.max(0.02, idleNum(cfg.closeSec, 0.12));
    const periodMin = idleNum(cfg.minPeriodSec, 2.5);
    const periodMax = idleNum(cfg.maxPeriodSec, 5.5);
    const doubleChance = idleClamp01(idleNum(cfg.doubleChance, 0.15));
    const doubleGapSec = Math.max(0.06, idleNum(cfg.doubleGapSec, 0.16));
    // 外部参数总线的 eyeBlink（1=睁眼）也生效：取「更闭」的那个
    let external = 0;
    if (params && params.eyeBlink !== undefined) external = 1 - idleClamp01(params.eyeBlink);
    // ── 触碰附带的一次眨眼：到点启动（不排双连眨）──
    if (this._pokeBlinkAt >= 0 && time >= this._pokeBlinkAt) {
      this._pokeBlinkAt = -1;
      if (this._blinkStart < 0) {
        this._blinkStart = time;
        this._blinkForced = true;
        this._blinkPendingDouble = false;
        this.stats.blinkEvents++;
        this.stats.pokeBlinks++;
      }
    }
    // ── 自然眨眼（含双连眨的第二下）到点开始 ──
    if (this._blinkStart < 0 && this._pokeBlinkAt < 0 && time >= this._nextBlinkAt) {
      this._blinkStart = time;
      if (!this._blinkPendingDouble) this._blinkForced = false;
      this.stats.blinkEvents++;
    }
    let w = 0;
    if (this._blinkStart >= 0) {
      const u = (time - this._blinkStart) / closeSec;
      if (u >= 1) {
        this._blinkStart = -1;
        const forced = this._blinkForced;
        const second = this._blinkPendingDouble;
        this._blinkForced = false;
        this._blinkPendingDouble = false;
        if (forced || second) {
          // 触碰触发的眨眼 / 双连眨的第二下：恢复正常随机间隔，不再连判
          this._nextBlinkAt = time + this._randomBetween(periodMin, periodMax);
        } else if (this._rng() < doubleChance) {
          // 小概率「连眨两下」：间隔 0.16s，像真人的抽动
          this._blinkPendingDouble = true;
          this._nextBlinkAt = time + doubleGapSec;
          this.stats.blinkDoubles++;
        } else {
          this._nextBlinkAt = time + this._randomBetween(periodMin, periodMax);
        }
        w = 0;
      } else {
        // 闭得稍快、睁得稍慢（0.45 / 0.55）
        w = u < 0.45 ? smoothstep(u / 0.45) : 1 - smoothstep((u - 0.45) / 0.55);
      }
    }
    const out = Math.max(w, external) * this.blend;
    return idleClamp01(out);
  }

  /** 口型权重：目标（mouthOpen × openGain）→ 时间平滑 */
  _mouthWeight(dt, params) {
    const cfg = this.config.mouth;
    const source = params && params.mouthOpen !== undefined
      ? params.mouthOpen
      : (this._manualMouth === null ? 0 : this._manualMouth);
    const target = idleClamp01(idleNum(source, 0)) * idleClamp01(cfg.openGain);
    // 平滑时间常数：smoothing=0.35 → τ ≈ 0.09s（60fps 下每帧走 17%，跟手但不抖）
    const tau = Math.max(1e-4, idleClamp01(cfg.smoothing) * 0.25);
    const k = dt > 0 ? Math.min(1, dt / tau) : 1;
    this._mouth += (target - this._mouth) * k;
    if (Math.abs(target - this._mouth) < 1e-4) this._mouth = target;
    return idleClamp01(this._mouth) * this.blend;
  }

  /** 口型 morph 选择：'a'..'o' / 'group'（口パク）/ 'auto'（按时间轮换元音） */
  _mouthMorphIndex(vowel, time) {
    const morphs = this.morphs;
    if (vowel === 'group') return morphs.mouth;
    let key = vowel;
    if (key === 'auto') {
      const hold = Math.max(0.04, this.config.mouth.vowelHoldSec);
      const index = Math.floor(time / hold) % IDLE_MOUTH_VOWELS.length;
      key = IDLE_MOUTH_VOWELS[index];
    }
    const entry = morphs.vowels && morphs.vowels[key];
    if (entry) return entry.index;
    return morphs.mouth;
  }

  /**
   * v2.1.0 按权重抽一个动作（1 = glanceAround / 2 = phonePeek / 3 = stretch；0 = 无）。
   * 固定 seed 的 `_rng` → 同一 seed 的动作序列完全可复现。
   */
  _pickAction() {
    const weights = this._actionCfg ? this._actionCfg.weights : null;
    if (!weights || weights.length === 0) return 0;
    const r = this._rng();
    let acc = 0;
    let last = 0;
    for (let i = 0; i < weights.length; i++) {
      if (!(weights[i] > 0)) continue;
      last = i + 1;
      acc += weights[i];
      if (r < acc) return i + 1;
    }
    return last;
  }

  /**
   * v2.1.0 开始一个偶发动作（冷路径：只在动作开始时调用）。
   * 会取消当前头部微目标/歪头并把它们推到动作结束之后（避免叠在一起）；
   * 从**开始时刻**起排下一次（30~90s），并至少留出 动作时长 + 0.5s。
   */
  _beginAction(index) {
    const amp = this._actionAmp ? this._actionAmp[index] : null;
    if (!amp) return false;
    const ac = this._actionCfg;
    this._actionIndex = index;
    this._actionStart = this.time;
    this._actionDir = this._rng() < 0.5 ? -1 : 1;
    // 微目标 / 歪头让位：取消当前事件，下一次推到动作结束 + 1s 之后
    this._headTargetStart = -1;
    this._headTargetYawRad = 0;
    this._headTargetPitchRad = 0;
    this._headYawTarget = 0;
    this._headPitchTarget = 0;
    this._tiltStart = -1;
    const after = this.time + amp.durationSec + 1.0;
    if (this._nextHeadTargetAt < after) this._nextHeadTargetAt = after + this._randomBetween(0, 2);
    if (this._nextTiltAt < after) this._nextTiltAt = after + this._randomBetween(0, 1.5);
    let next = this.time + this._randomBetween(ac.minIntervalSec, ac.maxIntervalSec);
    if (next < this.time + amp.durationSec + 0.5) next = this.time + amp.durationSec + 0.5;
    this._nextActionAt = next;
    this.stats.actionEvents++;
    const name = IDLE_ACTIONS[index - 1] || null;
    const statKey = name ? ACTION_STAT_KEYS[name] : null;
    if (statKey && typeof this.stats[statKey] === 'number') this.stats[statKey]++;
    if (this.stats.actionCounts && name) {
      this.stats.actionCounts[name] = (this.stats.actionCounts[name] || 0) + 1;
    }
    this.stats.lastActionName = name;
    return true;
  }

  /**
   * v2.1.0 手动触发一个偶发动作（冷路径；测试/演示用；不破坏自动排期）。
   * @param {string} name `IDLE_ACTIONS` 里的任意动作名
   * @returns {boolean} 是否开始（已有动作进行中 / 名字未知 / 未启用 → false）
   */
  triggerAction(name) {
    if (!this.enabled) return false;
    if (!this._actionCfg || !this._actionCfg.enabled) return false;
    if (this._actionIndex >= 0) return false;
    const index = IDLE_ACTIONS.indexOf(name) + 1;
    if (index <= 0) return false;
    return this._beginAction(index);
  }

  /**
   * v2.1.0 偶发动作包络（热路径零分配；写进复用的 `_actionOut`）。
   *
   * 触发：无动作时 `time >= _nextActionAt` → 按权重抽取并 `_beginAction`；动作到时结束并清零。
   * 包络：进 `inSec` → 保持 `holdSec` → 出 `outSec`（smoothstep，两端导数为 0）。
   *   - glanceAround：sweep = sin(2πx)（扫右→回中→扫左→回中）；yaw 由 sweep×env 给出，
   *     同时上身轻微反向滚转；
   *   - phonePeek：低头（负 pitch）+ 上身前倾 + 单臂（右）抬起/前摆/屈肘 + 重心轻移；
   *   - stretch：双臂微抬 + 双肘微屈 + 挺胸后仰（负 bodyPitch）+ 抬头（正 pitch）+ 重心/双肩微升。
   * 所有分量都已乘包络并预换算成弧度/MMD 单位；调用方再叠加到既有通道并走安全阀。
   *
   * @returns {number} 1 = 本帧有动作，0 = 无
   */
  _actionEnvelope() {
    const out = this._actionOut;
    this._clearActionOutput();
    const ac = this._actionCfg;
    if (!ac || !ac.enabled) return 0;
    if (this._actionIndex < 0) {
      if (this.time < this._nextActionAt) return 0;
      const picked = this._pickAction();
      if (picked <= 0 || !this._beginAction(picked)) {
        this._nextActionAt = this.time + this._randomBetween(ac.minIntervalSec, ac.maxIntervalSec);
        return 0;
      }
    }
    const idx = this._actionIndex;
    const amp = this._actionAmp ? this._actionAmp[idx] : null;
    const u = this.time - this._actionStart;
    if (!amp || !(u >= 0) || u >= amp.durationSec) {
      this._actionIndex = -1;
      this._actionStart = -1;
      return 0;
    }
    const inSec = amp.inSec;
    const holdEnd = inSec + amp.holdSec;
    let env;
    if (u < inSec) env = smoothstep(u / inSec);
    else if (u < holdEnd) env = 1;
    else env = 1 - smoothstep((u - holdEnd) / amp.outSec);
    let hx = amp.holdSec > 0 ? (u - inSec) / amp.holdSec : 0;
    if (hx < 0) hx = 0;
    else if (hx > 1) hx = 1;
    const d = this._actionDir;
    const phase = 2 * Math.PI * amp.cycles * hx + amp.phase;
    const kind = amp.kind || idx;
    if (kind === 1) {
      // 左右张望：holdSec 是「扫视」时长；sin 两摆（右→左）由 env 负责进出平滑
      const sweep = Math.sin(2 * Math.PI * hx) * env * d;
      out.yaw = sweep * amp.yawRad;
      out.pitch = -env * amp.pitchRad;
      out.bodyYaw = sweep * amp.bodyYawRad;
      out.bodyRoll = -sweep * amp.bodyRollRad;
    } else if (kind === 2) {
      // 偷看手机：dir 决定朝哪侧掏手机/歪头；单臂（右）抬到胸前
      const drift = 0.94 + 0.06 * Math.cos(phase);
      out.pitch = env * amp.pitchRad * drift;
      out.yaw = d * env * amp.yawRad;
      out.roll = d * env * amp.rollRad;
      out.bodyPitch = env * amp.bodyPitchRad;
      out.bodyRoll = d * env * amp.bodyRollRad;
      out.centerShift = d * env * amp.centerShift;
      out.shoulderLift = env * amp.shoulderLiftRad;
      out.armRaiseR = env * amp.armRaiseRRad;
      out.armFwdR = env * amp.armFwdRRad;
      out.elbowR = env * amp.elbowRRad;
    } else if (kind === 3) {
      // 伸懒腰：双臂对称微抬 + 后仰/抬头 + 重心与双肩微升
      out.armRaiseL = env * amp.armRaiseLRad;
      out.armRaiseR = env * amp.armRaiseRRad;
      out.armFwdL = env * amp.armFwdLRad;
      out.armFwdR = env * amp.armFwdRRad;
      out.elbowL = env * amp.elbowLRad;
      out.elbowR = env * amp.elbowRRad;
      out.pitch = env * amp.pitchRad;
      out.bodyPitch = env * amp.bodyPitchRad;
      out.centerLift = env * amp.centerLift;
      out.shoulderLift = env * amp.shoulderLiftRad;
    } else if (kind === 4) {
      // 点头回应：主点头 + 小幅二次点头（hold 段内变化，不是冻结在最低点）
      const beat = Math.sin(phase);
      out.pitch = env * amp.pitchRad * (0.88 + 0.12 * beat);
      out.bodyPitch = env * amp.bodyPitchRad;
      out.shoulderLift = env * amp.shoulderLiftRad;
    } else if (kind === 5) {
      // 轻微鞠躬：前倾 + 低头 + 重心后移 + 双臂自然前收；保持段带轻微呼吸感
      const drift = 0.94 + 0.06 * Math.cos(phase);
      out.bodyPitch = env * amp.bodyPitchRad * drift;
      out.pitch = env * amp.pitchRad;
      out.centerShift = env * amp.centerShift;
      out.armFwdL = env * amp.armFwdLRad;
      out.armFwdR = env * amp.armFwdRRad;
      out.shoulderLift = env * amp.shoulderLiftRad;
    } else if (kind === 6) {
      // 歪头思考：头侧倾/轻转/微低 + 单臂轻抬；躯干反向平衡；保持段轻漂移
      const drift = 0.93 + 0.07 * Math.sin(phase + 0.6);
      out.roll = d * env * amp.rollRad * drift;
      out.yaw = d * env * amp.yawRad * drift;
      out.pitch = env * amp.pitchRad;
      out.bodyRoll = -d * env * amp.bodyRollRad * drift;
      out.shoulderLift = env * amp.shoulderLiftRad;
      if (d >= 0) {
        out.armRaiseR = env * amp.armRaiseRad;
        out.armFwdR = env * amp.armForwardRad;
        out.elbowR = env * amp.elbowRad;
      } else {
        out.armRaiseL = env * amp.armRaiseRad;
        out.armFwdL = env * amp.armForwardRad;
        out.elbowL = env * amp.elbowRad;
      }
    } else if (kind === 7) {
      // 轻挥手：单臂抬起，前臂与上臂用不同相位轻摆；头/上身反向微侧
      const osc = Math.sin(phase);
      const osc2 = Math.sin(phase + 0.55);
      const lift = env * amp.armRaiseRad;
      const fwd = env * (amp.armForwardRad + amp.oscBRad * osc2);
      const bend = env * (amp.elbowRad + amp.oscARad * osc);
      if (d >= 0) {
        out.armRaiseR = lift;
        out.armFwdR = fwd;
        out.elbowR = bend;
      } else {
        out.armRaiseL = lift;
        out.armFwdL = fwd;
        out.elbowL = bend;
      }
      out.roll = d * env * amp.rollRad;
      out.yaw = d * env * amp.yawRad * 0.7;
      out.bodyRoll = -d * env * amp.bodyRollRad;
      out.shoulderLift = env * amp.shoulderLiftRad;
    } else if (kind === 8) {
      // 放松摆臂：左右不同相位前后摆，肘随摆幅轻屈；躯干/头只做很小的跟随
      const wl = Math.sin(phase);
      const wr = Math.sin(phase + 0.85);
      const el = Math.sin(phase + 0.75);
      const er = Math.sin(phase + 1.6);
      out.armFwdL = env * amp.armForwardRad * wl;
      out.armFwdR = env * amp.armForwardRad * wr;
      out.elbowL = env * amp.elbowRad * (0.35 + 0.35 * el);
      out.elbowR = env * amp.elbowRad * (0.35 + 0.35 * er);
      out.bodyYaw = env * amp.bodyYawRad * (0.55 * wl - 0.35 * wr);
      out.yaw = env * amp.yawRad * (0.4 * wl + 0.25 * wr);
      out.roll = d * env * amp.rollRad * 0.5 * wr;
    } else if (kind === 9) {
      // 重心转移：骨盆横移并向同侧倾 + 上身/头反向回正；保持段有轻微重心晃动
      const drift = 0.92 + 0.08 * Math.sin(phase + 0.4);
      out.centerShift = d * env * amp.centerShift * drift;
      out.centerRoll = d * env * amp.centerRollRad * drift;
      out.bodyRoll = -d * env * amp.bodyRollRad * drift;
      out.roll = -d * env * amp.rollRad * drift;
      out.armRaiseL = env * amp.armRaiseRad * 0.6;
      out.armRaiseR = env * amp.armRaiseRad * 0.6;
      out.shoulderLift = env * amp.shoulderLiftRad;
    } else if (kind === 10) {
      // 开心轻跳：两次小幅重心上浮（不是硬起硬落）+ 肩/臂随拍轻抬 + 侧倾微摆
      const bounce = 0.5 - 0.5 * Math.cos(phase);
      const sway = Math.sin(phase * 0.5 + 0.4);
      out.centerLift = env * amp.centerLift * (0.35 + 0.65 * bounce);
      out.bodyPitch = env * amp.bodyPitchRad * (0.7 + 0.3 * bounce);
      out.bodyRoll = env * amp.bodyRollRad * sway;
      out.pitch = env * amp.pitchRad * (0.55 + 0.45 * bounce);
      out.roll = env * amp.rollRad * Math.sin(phase * 0.5 + 0.6);
      const armLevel = env * (0.78 + 0.22 * bounce);
      out.armRaiseL = armLevel * amp.armRaiseLRad;
      out.armRaiseR = armLevel * amp.armRaiseRRad;
      out.armFwdL = armLevel * amp.armFwdLRad;
      out.armFwdR = armLevel * amp.armFwdRRad;
      out.elbowL = armLevel * amp.elbowLRad;
      out.elbowR = armLevel * amp.elbowRRad;
      out.shoulderLift = env * amp.shoulderLiftRad * (0.7 + 0.3 * bounce);
    } else if (kind === 11) {
      // 低头看手：头微低朝抬手侧 + 单臂前收屈肘；保持段带一点呼吸/手的轻移
      const drift = 0.94 + 0.06 * Math.sin(phase);
      out.pitch = env * amp.pitchRad;
      out.yaw = d * env * amp.yawRad * drift;
      out.roll = d * env * amp.rollRad * drift;
      out.bodyPitch = env * amp.bodyPitchRad * drift;
      out.shoulderLift = env * amp.shoulderLiftRad;
      if (d >= 0) {
        out.armRaiseR = env * amp.armRaiseRad;
        out.armFwdR = env * amp.armForwardRad;
        out.elbowR = env * amp.elbowRad;
      } else {
        out.armRaiseL = env * amp.armRaiseRad;
        out.armFwdL = env * amp.armForwardRad;
        out.elbowL = env * amp.elbowRad;
      }
    } else if (kind === 12) {
      // 整理衣领：双手抬到胸前（幅度一高一低，dir 决定哪边更高）+ 头微低看衣领 + 躯干轻转
      const fidget = Math.sin(phase);
      const fidget2 = Math.sin(phase + 1.2);
      let raiseL = amp.armRaiseLRad;
      let raiseR = amp.armRaiseRRad;
      let fwdL = amp.armFwdLRad;
      let fwdR = amp.armFwdRRad;
      let elbowL = amp.elbowLRad;
      let elbowR = amp.elbowRRad;
      if (d < 0) {
        let tmp = raiseL; raiseL = raiseR; raiseR = tmp;
        tmp = fwdL; fwdL = fwdR; fwdR = tmp;
        tmp = elbowL; elbowL = elbowR; elbowR = tmp;
      }
      out.armRaiseL = env * raiseL * (0.94 + 0.06 * fidget);
      out.armRaiseR = env * raiseR * (0.94 - 0.06 * fidget);
      out.armFwdL = env * fwdL;
      out.armFwdR = env * fwdR;
      out.elbowL = env * elbowL * (0.92 + 0.08 * fidget);
      out.elbowR = env * elbowR * (0.92 + 0.08 * fidget2);
      out.pitch = env * amp.pitchRad;
      out.yaw = d * env * amp.yawRad;
      out.roll = d * env * amp.rollRad;
      out.bodyPitch = env * amp.bodyPitchRad;
      out.bodyYaw = d * env * amp.bodyYawRad;
      out.shoulderLift = env * amp.shoulderLiftRad;
    } else if (kind >= 13) {
      // v2.4.0 手势动作：头/躯干/中心/肩仍走旧通道（受 12° / 1.2% 安全阀）；
      // 手臂 = 预计算 IK 四元数 × 保持段小晃动，权重写进 gestureL/gestureR（0..1）。
      const hand = amp.hand || 'auto';
      const useR = hand === 'both' || hand === 'R' || (hand === 'auto' && d >= 0);
      const useL = hand === 'both' || hand === 'L' || (hand === 'auto' && d < 0);
      const lead = hand === 'auto' ? d : (hand === 'L' ? -1 : 1);
      const drift = 0.93 + 0.07 * Math.cos(phase + 0.5);
      const osc = Math.sin(phase);
      out.pitch = env * amp.pitchRad * drift;
      out.roll = lead * env * amp.rollRad * drift;
      out.yaw = lead * env * amp.yawRad;
      out.bodyPitch = env * amp.bodyPitchRad * drift;
      out.bodyRoll = -lead * env * amp.bodyRollRad * drift;
      out.bodyYaw = lead * env * amp.bodyYawRad;
      out.centerShift = lead * env * amp.centerShift;
      out.centerLift = env * amp.centerLift;
      out.shoulderLift = env * amp.shoulderLiftRad;
      // 上臂：绕局部 Z 的轻摆（抬起/放下方向）；前臂：绕局部 Y 的屈伸（armSign 定符号）
      const waHalf = osc * amp.oscArmRad * 0.5;
      const sa = Math.sin(waHalf); const ca = Math.cos(waHalf);
      const weHalf = osc * amp.oscElbowRad * this.armSigns.L * 0.5;
      const seL = Math.sin(weHalf); const ceL = Math.cos(weHalf);
      const weHalfR = osc * amp.oscElbowRad * this.armSigns.R * 0.5;
      const seR = Math.sin(weHalfR); const ceR = Math.cos(weHalfR);
      if (useL && amp.armLQ) {
        out.gestureL = env;
        quatMul(amp.armLQ[0], amp.armLQ[1], amp.armLQ[2], amp.armLQ[3], 0, 0, sa, ca, this._gqA);
        out.armLQx = this._gqA[0]; out.armLQy = this._gqA[1];
        out.armLQz = this._gqA[2]; out.armLQw = this._gqA[3];
        quatMul(amp.elbowLQ[0], amp.elbowLQ[1], amp.elbowLQ[2], amp.elbowLQ[3], 0, seL, 0, ceL, this._gqB);
        out.elbowLQx = this._gqB[0]; out.elbowLQy = this._gqB[1];
        out.elbowLQz = this._gqB[2]; out.elbowLQw = this._gqB[3];
      }
      if (useR && amp.armRQ) {
        out.gestureR = env;
        quatMul(amp.armRQ[0], amp.armRQ[1], amp.armRQ[2], amp.armRQ[3], 0, 0, sa, ca, this._gqA);
        out.armRQx = this._gqA[0]; out.armRQy = this._gqA[1];
        out.armRQz = this._gqA[2]; out.armRQw = this._gqA[3];
        quatMul(amp.elbowRQ[0], amp.elbowRQ[1], amp.elbowRQ[2], amp.elbowRQ[3], 0, seR, 0, ceR, this._gqB);
        out.elbowRQx = this._gqB[0]; out.elbowRQy = this._gqB[1];
        out.elbowRQz = this._gqB[2]; out.elbowRQw = this._gqB[3];
      }
    }
    return 1;
  }

  /**
   * v2.0 头部随机微目标（视线左右扫 / 点头）事件包络。
   *
   * - 间隔：上一事件结束后随机 `minIntervalSec~maxIntervalSec`（× 心情间隔倍率）；
   * - 幅值：每次在 `minAmpDeg ~ yawDeg/pitchDeg` 间随机（默认 1~3°），方向随机（点头多为向下）；
   * - 与歪头错开：歪头进行中不开始新微目标；微目标开始时如果下一次歪头会落在
   *   本事件 + `staggerSec` 内，就把歪头顺延到本事件结束后（保证两者不同时发生）。
   * - 结果写到 `_headYawTarget/_headPitchTarget`（弧度，已乘包络），热路径零分配。
   */
  _headTargetEnvelope() {
    this._headYawTarget = 0;
    this._headPitchTarget = 0;
    const cfg = this.config;
    const tc = cfg.headTarget;
    if (!tc || tc.enabled === false) return;
    const amp = this.amplitude;
    const inSec = Math.max(0.05, idleNum(tc.inSec, 0.55));
    const holdSec = Math.max(0, idleNum(tc.holdSec, 1.0));
    const outSec = Math.max(0.05, idleNum(tc.outSec, 0.75));
    const duration = inSec + holdSec + outSec;
    if (this._headTargetStart < 0) {
      if (this.time < this._nextHeadTargetAt) return;
      // 歪头进行中 → 等它结束再开始（错开）
      if (this._tiltStart >= 0) {
        this._nextHeadTargetAt = this.time + 0.25;
        return;
      }
      this._headTargetStart = this.time;
      this._headTargetYawRad = 0;
      this._headTargetPitchRad = 0;
      const roll = this._rng();
      if (roll < 0.45) {
        // 视线左右扫
        const mag = this._randomBetween(amp.headTargetMinRad, amp.headTargetYawRad);
        this._headTargetYawRad = (this._rng() < 0.5 ? -1 : 1) * mag;
        this.stats.headTargetYawEvents++;
      } else if (roll < 0.8) {
        // 点头 / 轻抬头
        const mag = this._randomBetween(amp.headTargetMinRad, amp.headTargetPitchRad);
        this._headTargetPitchRad = (this._rng() < 0.75 ? -1 : 1) * mag;
        this.stats.headTargetPitchEvents++;
      } else {
        // 边扫边点头
        const yawMag = this._randomBetween(amp.headTargetMinRad, amp.headTargetYawRad);
        const pitchMag = this._randomBetween(amp.headTargetMinRad, amp.headTargetPitchRad);
        this._headTargetYawRad = (this._rng() < 0.5 ? -1 : 1) * yawMag;
        this._headTargetPitchRad = (this._rng() < 0.75 ? -1 : 1) * pitchMag;
        this.stats.headTargetYawEvents++;
        this.stats.headTargetPitchEvents++;
        this.stats.headTargetBothEvents++;
      }
      this.stats.headTargetEvents++;
      // 与歪头错开：把下一次歪头推到本事件结束 + staggerSec 之后
      const stagger = Math.max(0, idleNum(tc.staggerSec, 1.0));
      const eventEnd = this._headTargetStart + duration;
      if (this._nextTiltAt < eventEnd + stagger) {
        this._nextTiltAt = eventEnd + stagger + this._randomBetween(0.2, 0.8);
      }
    }
    const u = this.time - this._headTargetStart;
    if (u >= duration) {
      this._headTargetStart = -1;
      this._headTargetYawRad = 0;
      this._headTargetPitchRad = 0;
      const scale = idleClamp(idleNum(this._moodIntervalScale, 1), 0.5, 2);
      this._nextHeadTargetAt = this.time + this._randomBetween(
        idleNum(tc.minIntervalSec, 4), idleNum(tc.maxIntervalSec, 10)) * scale;
      return;
    }
    let level;
    if (u < inSec) level = smoothstep(u / inSec);
    else if (u < inSec + holdSec) level = 1;
    else level = 1 - smoothstep((u - inSec - holdSec) / outSec);
    this._headYawTarget = this._headTargetYawRad * level;
    this._headPitchTarget = this._headTargetPitchRad * level;
  }

  /**
   * 歪头事件包络：进去/保持/回来三段，返回 -1..1（方向由事件决定）。
   * 没有 head 骨时仍然返回包络（无副作用），由调用方决定是否用。
   */
  _tiltEnvelope() {
    const cfg = this.config.tilt;
    const inSec = Math.max(0.05, idleNum(cfg.inSec, 0.7));
    const holdSec = Math.max(0, idleNum(cfg.holdSec, 1.0));
    const outSec = Math.max(0.05, idleNum(cfg.outSec, 0.9));
    const duration = inSec + holdSec + outSec;
    if (this._tiltStart < 0 && this.time >= this._nextTiltAt) {
      // v2.0：与头部随机微目标错开（正常情况下微目标开始时会顺延歪头；这里兜底）
      if (this._headTargetStart >= 0) {
        this._nextTiltAt = this.time + 0.3;
        return 0;
      }
      this._tiltStart = this.time;
      this._tiltDir = this._rng() < 0.5 ? -1 : 1;
      this.stats.tiltEpisodes++;
    }
    if (this._tiltStart < 0) return 0;
    const u = this.time - this._tiltStart;
    let level;
    if (u < inSec) level = smoothstep(u / inSec);
    else if (u < inSec + holdSec) level = 1;
    else if (u < duration) level = 1 - smoothstep((u - inSec - holdSec) / outSec);
    else {
      this._tiltStart = -1;
      this._nextTiltAt = this.time + this._randomBetween(
        idleNum(cfg.minPeriodSec, 7), idleNum(cfg.maxPeriodSec, 15));
      level = 0;
    }
    return this._tiltDir * level;
  }
}

const EMPTY_PARAMS = Object.freeze({});

/** `getInfo()` 里每侧站姿的可读快照（内部带符号弧度 → 端用户能对账的度） */
function restSideInfo(side) {
  const deg = (rad) => Math.round((rad / idleDEG) * 100) / 100;
  return {
    sign: side.sign,
    elbowFound: side.elbowFound === true,
    bindDownDeg: side.bindDownDeg,
    appliedDownDeg: side.appliedDownDeg,
    downDeg: deg(side.downRad),
    forwardDeg: deg(side.forwardRad),
    shoulderDownDeg: deg(side.shoulderDownRad),
    shoulderForwardDeg: deg(side.shoulderForwardRad),
    elbowBendDeg: deg(side.elbowBendRad),
  };
}

function round3(value) {
  return Math.round(idleNum(value, 0) * 1000) / 1000;
}

function round4(value) {
  return Math.round(idleNum(value, 0) * 10000) / 10000;
}

/** `getInfo()` 里 v2.1 偶发动作池的可读快照（冷路径） */
function actionInfo(idle) {
  const ac = idle._actionCfg;
  const amps = idle._actionAmp || [null];
  const deg = (rad) => round3(rad / idleDEG);
  const g = amps[1] || {};
  const p = amps[2] || {};
  const s = amps[3] || {};
  const durationsSec = {};
  for (let i = 0; i < IDLE_ACTIONS.length; i++) {
    durationsSec[IDLE_ACTIONS[i]] = round3((amps[i + 1] && amps[i + 1].durationSec) || 0);
  }
  const g4 = amps[4] || {};
  const g5 = amps[5] || {};
  const g6 = amps[6] || {};
  const g7 = amps[7] || {};
  const g8 = amps[8] || {};
  const g9 = amps[9] || {};
  const g10 = amps[10] || {};
  const g11 = amps[11] || {};
  const g12 = amps[12] || {};
  // ── v2.4.0 手势动作（IK）：振幅快照 + 每侧腕目标/可达性/预测误差 ──
  const gestureAmplitudes = {};
  const gesturePlans = {};
  for (let k = 0; k < IDLE_GESTURE_ACTIONS.length; k++) {
    const gname = IDLE_GESTURE_ACTIONS[k];
    const ga = amps[13 + k] || {};
    const plan = idle._gesturePlans ? idle._gesturePlans[13 + k] : null;
    const sideReport = (s) => (s ? {
      reachable: s.reachable === true,
      reachError: round4(s.reachError),
      fkError: round4(s.fkError),
      target: s.target.slice(),
      targetWorld: s.targetWorld.slice(),
      wrist: s.wrist.slice(),
      elbow: s.elbow.slice(),
      root: s.root.slice(),
      armAngleDeg: round3(s.armAngleDeg),
      elbowAngleDeg: round3(s.elbowAngleDeg),
      bendDeg: round3(s.bendDeg),
      distance: round4(s.distance),
      reach: round4(s.reach),
      upperLen: round4(s.upperLen),
      lowerLen: round4(s.lowerLen),
    } : null);
    const sL = plan ? sideReport(plan.sides.L) : null;
    const sR = plan ? sideReport(plan.sides.R) : null;
    gestureAmplitudes[gname] = {
      hand: ga.hand || (plan && plan.hand) || 'auto',
      headPitchDeg: deg(-(ga.pitchRad || 0)),
      headRollDeg: deg(ga.rollRad || 0),
      headYawDeg: deg(ga.yawRad || 0),
      bodyPitchDeg: deg(ga.bodyPitchRad || 0),
      bodyRollDeg: deg(ga.bodyRollRad || 0),
      bodyYawDeg: deg(ga.bodyYawRad || 0),
      centerShiftPercent: idle.height > 0 ? round3((ga.centerShift || 0) / idle.height * 100) : 0,
      centerLiftPercent: idle.height > 0 ? round3((ga.centerLift || 0) / idle.height * 100) : 0,
      shoulderLiftDeg: deg(ga.shoulderLiftRad || 0),
      oscArmDeg: deg(ga.oscArmRad || 0),
      oscElbowDeg: deg(ga.oscElbowRad || 0),
      cycles: round3(ga.cycles || 0),
      phase: round3(ga.phase || 0),
      armAngleDeg: round3(Math.max(sL ? sL.armAngleDeg : 0, sR ? sR.armAngleDeg : 0)),
      elbowAngleDeg: round3(Math.max(sL ? sL.elbowAngleDeg : 0, sR ? sR.elbowAngleDeg : 0)),
      reachError: round4(Math.max(sL ? sL.reachError : 0, sR ? sR.reachError : 0)),
      reachable: !!((sL && sL.reachable) || (sR && sR.reachable)),
    };
    gesturePlans[gname] = {
      kind: 13 + k,
      hand: plan ? plan.hand : (ga.hand || 'auto'),
      frameBone: plan ? plan.frameBone : 'upperBody2',
      enabled: !!(plan && plan.enabled),
      reason: plan ? plan.reason : 'no-plan',
      hu: plan ? round4(plan.hu) : 0,
      sides: { L: sL, R: sR },
      anchor: GESTURE_ANCHORS[gname] || null,
    };
  }
  const out = idle._actionOut;
  return {
    enabled: !!(ac && ac.enabled),
    names: IDLE_ACTIONS.slice(),
    labels: { ...IDLE_ACTION_LABELS },
    probabilities: ac ? { ...ac.probabilities } : {},
    minIntervalSec: ac ? ac.minIntervalSec : 0,
    maxIntervalSec: ac ? ac.maxIntervalSec : 0,
    active: idle._actionIndex >= 0,
    activeName: idle._actionIndex >= 0 ? IDLE_ACTIONS[idle._actionIndex - 1] : null,
    activeAgeSec: idle._actionIndex >= 0 ? round3(idle.time - idle._actionStart) : 0,
    nextAt: round3(idle._nextActionAt),
    durationsSec,
    amplitudes: {
      glanceAround: {
        yawDeg: deg(g.yawRad || 0), pitchDeg: deg(g.pitchRad || 0),
        bodyYawDeg: deg(g.bodyYawRad || 0), bodyRollDeg: deg(g.bodyRollRad || 0),
      },
      phonePeek: {
        headPitchDeg: deg(-(p.headPitchRad || 0)), headYawDeg: deg(p.headYawRad || 0),
        headRollDeg: deg(p.headRollRad || 0), bodyPitchDeg: deg(p.bodyPitchRad || 0),
        bodyRollDeg: deg(p.bodyRollRad || 0), armRaiseDeg: deg(p.armRaiseRad || 0),
        armForwardDeg: deg(p.armForwardRad || 0), elbowBendDeg: deg(p.elbowRad || 0),
        shoulderLiftDeg: deg(p.shoulderLiftRad || 0),
        centerShiftPercent: idle.height > 0 ? round3((p.centerShift || 0) / idle.height * 100) : 0,
      },
      stretch: {
        armRaiseDeg: deg(s.armRaiseRad || 0), armForwardDeg: deg(s.armForwardRad || 0),
        elbowBendDeg: deg(s.elbowRad || 0), headPitchDeg: deg(s.headPitchRad || 0),
        bodyPitchDeg: deg(-(s.bodyPitchRad || 0)), shoulderLiftDeg: deg(s.shoulderLiftRad || 0),
        centerLiftPercent: idle.height > 0 ? round3((s.centerLift || 0) / idle.height * 100) : 0,
      },
      nod: {
        headPitchDeg: deg(-(g4.pitchRad || 0)), bodyPitchDeg: deg(g4.bodyPitchRad || 0),
        shoulderLiftDeg: deg(g4.shoulderLiftRad || 0), cycles: round3(g4.cycles || 0),
      },
      bow: {
        bodyPitchDeg: deg(g5.bodyPitchRad || 0), headPitchDeg: deg(-(g5.pitchRad || 0)),
        armForwardDeg: deg(g5.armFwdLRad || 0), shoulderLiftDeg: deg(g5.shoulderLiftRad || 0),
        centerShiftPercent: idle.height > 0 ? round3((g5.centerShift || 0) / idle.height * 100) : 0,
      },
      thinkTilt: {
        headRollDeg: deg(g6.rollRad || 0), headYawDeg: deg(g6.yawRad || 0),
        headPitchDeg: deg(-(g6.pitchRad || 0)), bodyRollDeg: deg(g6.bodyRollRad || 0),
        armRaiseDeg: deg(g6.armRaiseRad || 0), armForwardDeg: deg(g6.armForwardRad || 0),
        elbowBendDeg: deg(g6.elbowRad || 0), shoulderLiftDeg: deg(g6.shoulderLiftRad || 0),
      },
      wave: {
        armRaiseDeg: deg(g7.armRaiseRad || 0), armForwardDeg: deg(g7.armForwardRad || 0),
        elbowBendDeg: deg(g7.elbowRad || 0), elbowWaveDeg: deg(g7.oscARad || 0),
        armWaveDeg: deg(g7.oscBRad || 0), waveCycles: round3(g7.cycles || 0),
        headRollDeg: deg(g7.rollRad || 0), bodyRollDeg: deg(g7.bodyRollRad || 0),
      },
      armSway: {
        armSwayDeg: deg(g8.armForwardRad || 0), elbowSwayDeg: deg(g8.elbowRad || 0),
        cycles: round3(g8.cycles || 0), phase: round3(g8.phase || 0),
        bodyYawDeg: deg(g8.bodyYawRad || 0), headYawDeg: deg(g8.yawRad || 0),
      },
      weightShift: {
        centerShiftPercent: idle.height > 0 ? round3((g9.centerShift || 0) / idle.height * 100) : 0,
        centerRollDeg: deg(g9.centerRollRad || 0), bodyRollDeg: deg(g9.bodyRollRad || 0),
        headRollDeg: deg(g9.rollRad || 0), armRaiseDeg: deg(g9.armRaiseRad || 0),
        shoulderLiftDeg: deg(g9.shoulderLiftRad || 0),
      },
      happyBounce: {
        centerLiftPercent: idle.height > 0 ? round3((g10.centerLift || 0) / idle.height * 100) : 0,
        bounceCycles: round3(g10.cycles || 0), armRaiseDeg: deg(g10.armRaiseLRad || 0),
        armForwardDeg: deg(g10.armFwdLRad || 0), elbowBendDeg: deg(g10.elbowLRad || 0),
        shoulderLiftDeg: deg(g10.shoulderLiftRad || 0), headRollDeg: deg(g10.rollRad || 0),
      },
      lookHands: {
        headPitchDeg: deg(-(g11.pitchRad || 0)), headYawDeg: deg(g11.yawRad || 0),
        headRollDeg: deg(g11.rollRad || 0), armRaiseDeg: deg(g11.armRaiseRad || 0),
        armForwardDeg: deg(g11.armForwardRad || 0), elbowBendDeg: deg(g11.elbowRad || 0),
      },
      collarFix: {
        headPitchDeg: deg(-(g12.pitchRad || 0)), headYawDeg: deg(g12.yawRad || 0),
        bodyYawDeg: deg(g12.bodyYawRad || 0),
        armRaiseDeg: deg(g12.armRaiseLRad || 0), armRaiseAltDeg: deg(g12.armRaiseRRad || 0),
        armForwardDeg: deg(g12.armFwdLRad || 0), armForwardAltDeg: deg(g12.armFwdRRad || 0),
        elbowBendDeg: deg(g12.elbowLRad || 0), elbowBendAltDeg: deg(g12.elbowRRad || 0),
      },
      ...gestureAmplitudes,
    },
    /** v2.4.0 手势动作清单（索引 13..18；与 IDLE_GESTURE_ACTIONS 相同） */
    gestureActions: IDLE_GESTURE_ACTIONS.slice(),
    /** v2.4.0 手势层：安全阀 + 每个手势的腕目标（胸局部系/绑定世界系）、可达性、预测误差 */
    gestures: {
      enabled: !!(idle._gestureCfg && idle._gestureCfg.enabled),
      maxAngleDeg: idle._gestureCfg ? idle._gestureCfg.maxAngleDeg : 0,
      maxElbowBendDeg: idle._gestureCfg ? idle._gestureCfg.maxElbowBendDeg : 0,
      reachMaxRatio: idle._gestureCfg ? idle._gestureCfg.reachMaxRatio : 0,
      reachMinRatio: idle._gestureCfg ? idle._gestureCfg.reachMinRatio : 0,
      stats: {
        activeFrames: idle.stats.gestureActiveFrames,
        maxAngleDeg: round3(idle.stats.gestureMaxAngleDeg),
      },
      actions: gesturePlans,
    },
    out: {
      yawDeg: deg(out.yaw), pitchDeg: deg(out.pitch), rollDeg: deg(out.roll),
      bodyYawDeg: deg(out.bodyYaw), bodyPitchDeg: deg(out.bodyPitch), bodyRollDeg: deg(out.bodyRoll),
      armRaiseLDeg: deg(out.armRaiseL), armRaiseRDeg: deg(out.armRaiseR),
      armFwdLDeg: deg(out.armFwdL), armFwdRDeg: deg(out.armFwdR),
      elbowLDeg: deg(out.elbowL), elbowRDeg: deg(out.elbowR),
      centerLiftPercent: idle.height > 0 ? round3(out.centerLift / idle.height * 100) : 0,
      centerShiftPercent: idle.height > 0 ? round3(out.centerShift / idle.height * 100) : 0,
      centerRollDeg: deg(out.centerRoll),
      shoulderLiftDeg: deg(out.shoulderLift),
      gestureL: round3(out.gestureL),
      gestureR: round3(out.gestureR),
    },
    stats: {
      events: idle.stats.actionEvents,
      glanceAround: idle.stats.actionGlance,
      phonePeek: idle.stats.actionPhonePeek,
      stretch: idle.stats.actionStretch,
      counts: { ...(idle.stats.actionCounts || {}) },
      activeFrames: idle.stats.actionActiveFrames,
      lastAction: idle.stats.lastActionName,
    },
  };
}

/** `getInfo()` 里动作配置的深一层拷贝（冷路径；改它不会影响运行时） */
function cloneActionsConfig(actions) {
  if (!actions || typeof actions !== 'object') return actions;
  const out = { ...actions };
  if (actions.probabilities && typeof actions.probabilities === 'object') {
    out.probabilities = { ...actions.probabilities };
  }
  for (const name of IDLE_ACTIONS) {
    if (actions[name] && typeof actions[name] === 'object') out[name] = { ...actions[name] };
  }
  return out;
}

/** `getInfo()` 里心情系数表的可读快照（冷路径） */
function moodTableInfo(table) {
  const out = {};
  for (const name of Object.keys(table || {})) {
    const f = table[name];
    out[name] = {
      headGain: round3(f.headGain),
      breathRate: round3(f.breathRate),
      targetIntervalScale: round3(f.targetIntervalScale),
    };
  }
  return out;
}

/** `getInfo()` 里心情配置的深一层拷贝（冷路径；表逐项复制，改它不会影响运行时） */
function cloneMoodConfig(mood) {
  if (!mood || typeof mood !== 'object') return mood;
  const out = { ...mood };
  if (mood.table && typeof mood.table === 'object') {
    out.table = {};
    for (const name of Object.keys(mood.table)) {
      out.table[name] = { ...mood.table[name] };
    }
  }
  return out;
}

/** 深一层合并（`breathing`/`sway`/… 这些子对象逐个字段覆盖；数值字段直接覆盖） */
function mergeConfig(base, override) {
  const out = {};
  for (const [key, value] of Object.entries(base)) {
    if (value && typeof value === 'object' && !Array.isArray(value)) out[key] = { ...value };
    else out[key] = value;
  }
  if (override && typeof override === 'object') {
    for (const [key, value] of Object.entries(override)) {
      if (value === undefined) continue;
      if (value && typeof value === 'object' && !Array.isArray(value) && out[key] && typeof out[key] === 'object') {
        out[key] = { ...out[key], ...value };
      } else {
        out[key] = value;
      }
    }
  }
  return out;
}
