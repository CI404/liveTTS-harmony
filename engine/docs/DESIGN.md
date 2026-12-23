# 引擎设计

## 1. 分层

```
           ┌──────────────── ParameterBus（唯一真源）────────────────┐
           │ mouthOpen 0..1  eyeBlink 0..1  lookX/Y -1..1            │
           │ mood: neutral|happy|angry|sad  time: 秒  speaking: bool │
           └───────────────────────┬─────────────────────────────────┘
                                   │ 每帧 snapshot（只读）
                    ┌──────────────┼──────────────┬──────────────┐
              StaticAdapter   InochiAdapter   GltfAdapter    (SpineAdapter 可选)
              切层/位移        网格变形+物理      骨骼+morph
```

**约束**：适配器**不得**修改总线；只能用 `update(dt, params)` 里拿到的只读快照。
这样才能保证「换后端不改业务代码」。

## 2. ParameterBus

- 固定参数名（白名单），避免拼写错误扩散
- `set(name, v)` 会 clamp 到 schema 范围
- `snapshot()` 返回冻结对象，每帧复用同一个缓冲区（避免 GC 抖动）
- 支持订阅：`on(name, cb)`，用于触发一次性动作（如眨眼完成）

内置参数：

| 名称 | 范围 | 来源 |
|---|---|---|
| `mouthOpen` | 0..1 | VITS 音频包络（每 20 ms 一档） |
| `eyeBlink` | 0..1 | 引擎内部自动眨眼（随机间隔） |
| `lookX` / `lookY` | -1..1 | 触摸/鼠标位置归一化 |
| `mood` | 字符串 | 情绪识别结果 |
| `time` | 秒 | 帧循环累计 |
| `speaking` | bool | 是否在播放语音 |

## 3. 帧循环与帧预算

```
tick(now):
  dt = clamp(now - last, 0, 100ms)     # 后台回来时 dt 会很大，必须钳制
  bus.set('time', t += dt/1000)
  自动眨眼状态机 → bus.set('eyeBlink', ...)
  params = bus.snapshot()
  adapter.update(dt, params)
  adapter.render()
  若单帧超预算（> 16.7ms）：降低渲染分辨率 / 跳帧（记录并告警）
```

**为什么要帧预算**：这个引擎最终跑在手机上，Live2D 时代我们吃过
「主线程被吃掉导致口型停摆」的亏。预算逻辑放在核心层，所有后端共享。

## 4. 适配器契约

```js
class RendererAdapter {
  async init({ canvas, width, height, dpr }) {}  // 只做资源准备，不画
  async load(bundle) {}                          // bundle 由调用方给（URL/meta）
  update(dt, params) {}                          // 只读 params
  render() {}                                    // 画一帧
  resize(w, h, dpr) {}
  dispose() {}
  getInfo() { return { name, loaded, fps } }
}
```

`Engine` 只认这 7 个方法。新增格式 = 新增一个文件。

## 5. 口型映射（三个后端怎么落地）

| 后端 | 机制 | 实现要点 |
|---|---|---|
| Static | 切换嘴部图层（closed/half/open） | 按 `mouthOpen` 分三档，交叉淡入 |
| Inochi2D | 参数绑定到网格顶点偏移 | `mouthOpen` 驱动嘴部 deformer 的权重 |
| glTF | morph target weight | 直接给 `mouth_open` morphtarget |

## 6. 为什么不追 Live2D `.moc3`

专有二进制格式。自研它 = 从「用官方 SDK」变成「对抗版权方」，
法律风险更高、工程量数月级、格式一更新就白干。
**只做检测 + 提示「需自备授权」**。

## 7. 里程碑

| 阶段 | 内容 | 验收 |
|---|---|---|
| M0 | 核心三件套 + 无头测试 | `node test/headless.mjs` 全绿 |
| M1 | StaticAdapter + 浏览器测试页 | 浏览器里能看到角色眨眼/张嘴 |
| M2 | InochiAdapter（.inx → .inp） | 加载真实 Inochi2D 模型并驱动口型 |
| M3 | 接入 liveTTS | App 里切换后端不崩，旧卡照跑 |
