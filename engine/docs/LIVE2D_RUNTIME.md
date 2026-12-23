# Live2D 运行时（Cubism Core + `.moc3`）

> 对应实现：`src/adapters/live2d.js` + `src/anim/live2d-idle.js`（程序化待机，§9）·
> 测试：`test/live2d.mjs`（83 条）+ `test/live2d-config.mjs`（启用机制，237 条）+
> `test/live2d-idle.mjs`（程序化待机，688 条）+ `test/motion.mjs` §9（34 条集成）·
> 页面：`test/live2d.html` · 证明截图：`assets/live2d-proof.png`、`docs/evidence/live2d-idle/`
>
> 状态：**MVP 跑通**。真 Cubism Core（06.00.0001）+ 真 Hiyori（`.moc3` v4.0）在 node 无头环境和
> Chrome 浏览器里都能加载、驱动口型/眨眼/视线/情绪，并用 Canvas2D 逐三角形贴图画出完整角色。
>
> **默认关闭**：本后端是「隐蔽参数（hidden flag）」形态 —— 没有任何启用配置时
> `getInfo().enabled === false`、`load()` 给可读「未启用」错误，不加载 Core、不崩。
> 启用方式见 **§2**。

---

## 1. 先读：BYO Core（运行时由用户自备）

依据 [`docs/CONTENT-POLICY.md`](./CONTENT-POLICY.md) §3：

- Live2D `.moc3` 是专有二进制格式，**必须**用 Live2D 官方 Cubism Core 解码；
  解析 moc3、参数求值、网格变形全部在 Core 里完成，不是我们自研的。
- 引擎**不打包、不转售、不反编译** Cubism Core。我们只提供加载器、参数映射、渲染与提示。
- Core 属于 Live2D Proprietary Software License 的 "Redistributable Code"，使用时请遵守
  <https://www.live2d.com/eula/live2d-proprietary-software-license-agreement_en.html>。

### 1.1 用户放置步骤

1. 从 Live2D 官网 <https://www.live2d.com/en/sdk/download/web/> 获取
   **Cubism Core for Web** 的 `live2dcubismcore.min.js`（官方 hosting 地址形如
   `https://cubism.live2d.com/sdk-web/core/live2dcubismcore.min.js`）。
2. 放到：

   ```
   assets/live2d-core/live2dcubismcore.min.js
   ```

   文件名保持 `live2dcubismcore.min.js` 即可；路径也可以用 `?core=` / `bundle.corePath` / `coreSource` 覆盖。
   放好之后**还要显式开启**（§2）—— 默认是关闭的，光放文件不会自动启用。
3. 模型文件（`.moc3` + `.model3.json` + `Textures/`）由用户自行放置，默认示例目录：

   ```
   assets/live2d-hiyori/
     Hiyori.model3.json
     Hiyori.moc3
     Hiyori.physics3.json
     Hiyori.pose3.json
     Hiyori.2048/texture_00.png
     Hiyori.2048/texture_01.png
   ```

   > 仓库里的 Hiyori 是 **Live2D 官方示例模型**（Cubism SDK 的 `Samples/Resources`），
   > 只用于开发验证。按 `CONTENT-POLICY.md` §4，正式分发前必须移除或换成自绘 / CC0 资产。
4. 浏览器里页面必须通过 **http(s)** 打开（`node test/serve.mjs`），
   不能直接 `file://` 打开：Core 的 `<script>`、模型 JSON、`.moc3`、贴图都是同源 fetch，
   `file://` 下会被浏览器拦。node 无头测试不受影响（直接读本地文件）。

### 1.2 少了 Core 会怎样

不会白屏、不会静默失败：`adapter.load()` 抛出可读错误，`test/live2d.html` 会在页面中央显示红色提示，
写明「引擎不分发 Cubism Core、请自行获取并放到 `assets/live2d-core/`」。无头测试
`test/live2d.mjs` 第 1 节专门断言了这条降级路径（错误信息里必须有 `Cubism Core`/`运行时`/路径）。

> 注意区分两种"加载不了"：
>
> - **没开启**（默认状态）→ 错误 `code = 'LIVE2D_NOT_ENABLED'`，文案里让你去开开关（§2）；
> - **开了但 Core 拿不到**（文件没放 / 路径错 / 版本低）→ 没有该 code 的普通错误，文案里带来源路径。
>
> 两者都不白屏、不崩，但外层提示语不同，别搞混。

---

## 2. 启用方式（隐蔽参数）

### 2.1 默认关闭是什么意思

`src/adapters/live2d.js` 是**默认不可用**的：没有任何启用配置时

```js
const adapter = new Live2DAdapter();
adapter.getInfo().enabled;        // false
adapter.getInfo().enabledSource;  // 'none'

await adapter.load({ model3Path: '...' });
// → 抛 Error，err.code === 'LIVE2D_NOT_ENABLED'
//   文案：未启用 / 不分发 Cubism Core 运行时 / 三种入口 / assets/live2d-core / LIVE2D_RUNTIME.md
```

此时**不会**加载 Core、不会读模型文件、`update()` / `render()` 都是安全 no-op、`getStats()` 照常可用。
不想 try/catch 的调用方可以用 `adapter.tryLoad(bundle)`：**不抛错**，返回
`{ ok, enabled, disabled, loaded, error }`（未启用时 `disabled === true`）。

### 2.2 三个入口（优先级从高到低）

| 优先级 | 入口 | 写法 | `getInfo().enabledSource` |
|---|---|---|---|
| 1（最高） | **load 参数** | `load({ live2d: { enabled: true, coreSource } })` | `'load'` |
| 2 | **构造参数** | `new Live2DAdapter({ live2d: { enabled: true, coreSource } })` | `'options'` |
| 3 | **全局变量**（浏览器 / ArkTS 注入） | `globalThis.__ZIYAN_LIVE2D__ = { enabled: true, corePath }` | `'global'` |
| 4 | **环境变量**（node） | `set ZIYAN_LIVE2D={"enabled":true,"corePath":"..."}` | `'env'` |
| 5（最低） | **配置文件内容**（JSON 字符串） | `new Live2DAdapter({ live2dConfig: '{"enabled":true,…}' })` | `'config'` |

合并规则：**逐字段覆盖**，高层只覆盖它给了的字段（`enabled` / `coreSource` / `corePath` / `paramMap`）。

**入口 1 / 2：构造 / load 参数**

```js
import { Live2DAdapter } from './src/adapters/live2d.js';

// 显式开启 + 自备 Core 路径
const adapter = new Live2DAdapter({
  live2d: {
    enabled: true,
    corePath: 'engine/assets/live2d-core/live2dcubismcore.min.js',
    paramMap: { lookX: ['ParamAngleX'], lookY: ['ParamAngleY'] }, // 可选，见 §2.4
  },
});
await adapter.init({ canvas, width: 900, height: 1200, dpr: 1 });
await adapter.load({ model3Path: 'engine/assets/live2d-hiyori/Hiyori.model3.json' });

// 或者全部塞进 load（优先级更高，适合"每张卡片一个配置"）
await adapter.load({
  live2d: { enabled: true, coreSource: { type: 'path', path: '…/live2dcubismcore.min.js' } },
  model3Path: '…/Hiyori.model3.json',
});
```

老写法 `load({ corePath })` 仍然有效：**显式给了 Core 来源就算开启**（`enabledBy === 'core-source'`），
所以现有调用方不用改；想关掉时给 `enabled: false`（显式布尔压过一切，见 §2.5）。

**入口 3 / 4：全局变量 / 环境变量**

```js
// 浏览器页面、ArkTS 的 runJavaScript 里：
globalThis.__ZIYAN_LIVE2D__ = {
  enabled: true,
  coreSource: { type: 'text', text: coreSourceText }, // 见 §2.3
};
```

```powershell
# node（PowerShell）
$env:ZIYAN_LIVE2D = '{"enabled":true,"corePath":"engine/assets/live2d-core/live2dcubismcore.min.js"}'
# 也可以偷懒：只开开关（用默认路径），或直接给路径
$env:ZIYAN_LIVE2D = '1'
$env:ZIYAN_LIVE2D = 'engine/assets/live2d-core/live2dcubismcore.min.js'
```

> 环境变量 / 全局变量是**一个值**：JSON 对象、`1`/`true`/`0`/`false`、或一个 Core 路径，都认。
> 既不是 JSON 也不是路径的值 → 留一条 warning 后忽略（不会崩）。

**入口 5：配置文件内容（JSON 字符串）**

沙箱里由外层把配置**内容**读出来传进来（不需要我们碰文件系统），解析后等价于构造参数：

```js
const adapter = new Live2DAdapter({
  live2dConfig: '{"enabled":true,"coreSource":{"type":"path","path":"E:/…/live2dcubismcore.min.js"}}',
});
// 也可以放在 load 里：load({ configJson: '…' })
```

内容不是合法 JSON 时：**构造期不抛错**，`getInfo().configError` 里给出可读原因、`enabled` 保持
`false`，`load()` 的「未启用」错误里也会带上解析失败原因。

### 2.3 Core 来源：`coreSource` 的三种 `type`

Core 注入从"路径"泛化为"来源"：

| `type` | 字段 | 适用 | 说明 |
|---|---|---|---|
| `path` | `path`（或 `file` / `url`） | node、浏览器 | node 读文件 + 间接 eval；浏览器注入 `<script>`（需同源 http） |
| `text` | `text`（或 `code` / `source`） | ArkTS / 无文件系统环境 | **ArkTS 侧用 `runJavaScript` 直接注入 Core 源码**，web 层不必读沙箱文件 |
| `base64` | `base64`（或 `data`；带 `data:…;base64,` 前缀也认） | 打包 / 跨进程传输 | 解码后走和 `text` 一样的 eval 路径 |

```js
// ArkTS：把 Core 文件读成字符串后 runJavaScript 注入，再在 web 层里：
await adapter.load({
  live2d: { enabled: true, coreSource: { type: 'text', text: coreSourceText } },
  model3Path,
});

// 打包传输：
await adapter.load({
  live2d: { enabled: true, coreSource: { type: 'base64', base64: coreBase64 } },
  model3Path,
});
```

- 归一化函数是公开的：`normalizeCoreSource(raw)`（纯函数，非法输入抛**可读**错误）、
  `describeCoreSource(source)`（打日志用）。
- 已经加载过的 Core 会复用（`adapter.coreReadyMs === 0`）；要让 `text` / `base64` 真正重新执行一遍，
  传 `forceCoreReload: true`（`load({ …, forceCoreReload: true })`）—— 无头测试就是这么证明
  这两种来源都真的能跑的。
- 浏览器里 `type: 'path'` 依赖同源 `<script>`；`text` / `base64` 走间接 eval，不依赖 `<script>` 标签。

### 2.4 参数映射：`paramMap` 只覆盖给出的键

`paramMap` 和卡片里的 `bundle.params` 是两套东西：

| | 语义 |
|---|---|
| `bundle.params` | 卡片自带映射：数组 = **完全替换**默认表；对象 = 按通道整体重建（旧行为，未改动） |
| `paramMap`（隐蔽参数） | 配置里的**增量覆盖**：只覆盖给出的键，其余键保持 `bundle.params` / 默认 |

```js
paramMap: {
  mouthOpen: ['ParamMouthOpenY'],                    // 字符串 / 字符串数组
  eyeBlink: ['ParamEyeLOpen', 'ParamEyeROpen'],
  lookX: ['ParamAngleZ'],                           // 该键原有条目整体替换
  lookY: [{ to: 'ParamAngleY', sign: -1 }],         // entry 对象也行
  time: null,                                       // null = 删掉这个通道
}
```

规则：

1. **只覆盖给出的键**：没写的 `eyeBlink` / `mood` / `time` 不受影响；
2. **按键整体替换**：某键原来的所有条目先移除，再按新值重建（想保留就写全）——所以上例
   `lookX: ['ParamAngleZ']` 会同时移除原来的 `ParamAngleX` / `ParamEyeBallX` / `ParamBodyAngleX`；
3. `null` 或 `[]` = 删掉该通道的映射；
4. **映射到模型里不存在的参数不报错**：跳过并在 `mappingStats` 里计数（见 §2.5），
   所以同一个 `paramMap` 可以给一串模型共用；
5. `paramMap` 不是对象（比如传了个字符串）→ `load()` 抛可读错误（`code = 'LIVE2D_BAD_PARAM_MAP'`）。

### 2.5 怎么读开关状态 / 排错

```js
adapter.getInfo();
// {
//   name: 'live2d', loaded: false, caps: 9,
//   enabled: false,                 // ← 开关状态（load 之前就能读）
//   enabledSource: 'none',          // 'load' | 'options' | 'global' | 'env' | 'config' | 'none'
//   enabledBy: 'none',              // 'flag'（显式布尔）| 'core-source'（给了来源）| 'none'
//   coreSourceType: 'path',         // 本次/将要用的来源类型
//   coreSourceLabel: 'path:…',      // 来源描述（path 绝对路径 / inline:text(228042 字符)）
//   paramMapOverrides: ['lookX'],   // 被 paramMap 覆盖的键
//   configError: null,              // 配置文件内容解析失败的原因
//   configWarnings: [],             // 配置层告警（非布尔 enabled、被忽略的取值等）
// }

adapter.getStats();  // 额外带 enabled / enabledSource / coreSourceType / mapping{entries,resolved,unknown,…}
adapter.mappingStats;
// { entries: 11, resolved: 10, unknown: 1, unknownIds: ['ParamNope'],
//   overriddenKeys: ['lookX'], removedEntriesByOverride: 3, source: 'paramMap' }
adapter.unknownParamCount;          // === mappingStats.unknown
adapter.missingParams;              // Set，未知参数 ID（warnings 里也有一句）
Live2DAdapter.isEnabled(options);   // 静态门面：不构造实例，直接问"这套配置开不开"
```

### 2.6 为什么默认关闭

依据 [`docs/CONTENT-POLICY.md`](./CONTENT-POLICY.md) §3：

- **我们不分发 Cubism Core**，Core 由使用者自备并**自行遵守 Live2D 的许可**。
- 默认关闭让"没有 Core 的仓库/安装包"**在代码层面也没有激活路径**：不配置就加载不了，
  不存在"顺手内置一个运行时"的模糊地带，也不会有"忘记检查许可就用了"的默认行为。
- 关闭时仍然是**优雅降级**（`CONTENT-POLICY.md` §4 第 3 条）：有可读文案、不白屏、不崩。
- 开关只能在配置里开（代码里没有硬编码的 `enabled = true`），所以"是否使用 Core"这件事
  永远落在一个显式配置上，可审计。

---

## 3. 支持的子集（当前）

| 能力 | 状态 | 说明 |
|---|---|---|
| 加载 Cubism Core | ✅ | node：读文件 + 间接 eval + 等运行时 ready；浏览器：注入 `<script>` + 等 ready；也可用 `text` / `base64` 注入（§2.3） |
| `.moc3` 解析 | ✅ | `Core.Moc.fromArrayBuffer` → `Core.Model.fromMoc` |
| `.model3.json` | ✅ | 读 `FileReferences.Moc` / `Textures` / `Groups`；Physics/Pose/Motions/UserData/DisplayInfo 只解析引用，见 §5 |
| 参数驱动 | ✅ | 口型、眨眼、视线、情绪、时间（呼吸）；按 **参数 ID** 查找，模型没有就跳过并计数 |
| 网格渲染 | ✅ | Canvas2D 逐三角形仿射贴图（`Mesh` 能力位），支持按 draw order 排序、opacity、双面 mesh |
| 遮罩 | ⚠️ 降级（Canvas2D）/ ✅（WebGL） | Canvas2D：用「遮罩 drawable 的三角网格」做 `clip()` 简单裁切；**WebGL 直连：模板遮罩（stencil）**，多遮罩交集 + 相邻同源复用（见 §5.2、`docs/WEBGL_RENDERER.md` §3.5） |
| 物理 / 姿势 / 动作 | ❌ TODO | 已读到引用并记录 warning，不应用 |
| 混合模式 | ❌ TODO | 一律 `source-over`。Cubism 5.3 的 `blendModes` 是 `(alpha<<8)|color`，MVP 不解析 |
| multiply/screen 颜色 | ❌ TODO | 不应用（Hiyori 全白，视觉无影响） |
| offscreen 渲染目标 | ❌ TODO | Core 会给负的 render order，MVP 跳过并计数 |
| WebGL 渲染 | ❌ TODO | 目前是 Canvas2D 软件光栅化，约 20–25 fps @ 900×1200；移动端需要 WebGL/降低分辨率 |

能力位：`getInfo()` → `{ name: 'live2d', loaded, enabled, caps: CAP.MESH | CAP.TEXTURE_SWAP }`（`caps = 9`）。

---

## 4. 参数映射约定

### 4.1 语义

`ParameterBus`（`src/core/parameter-bus.js`）是唯一真源，适配器只读快照、不写回：

| 总线参数 | 范围 | 映射到模型参数（默认） | 说明 |
|---|---|---|---|
| `mouthOpen` | 0..1 | `ParamMouthOpenY` | 首选 `model3.json` 的 `Groups[LipSync].Ids`；没有才回退 `ParamMouthOpenY` |
| `eyeBlink` | 0..1 | `ParamEyeLOpen` / `ParamEyeROpen` | **1 = 睁眼，0 = 闭眼**，和模型参数同义，不要取反 |
| `lookX` | -1..1 | `ParamAngleX`、`ParamEyeBallX`、`ParamBodyAngleX`（×0.5） | 头部 + 眼球 + 身体微转 |
| `lookY` | -1..1 | `ParamAngleY`、`ParamEyeBallY` | 总线上 +1 = 向下；模型 Y 轴向上，所以 `sign: -1` |
| `mood` | 字符串 | `ParamMouthForm` / `ParamEyeLSmile` / `ParamEyeRSmile` / `ParamCheek` | `MOOD_TABLE` 按**相对偏移**写入，换模型也成立 |
| `time` | 秒 | `ParamBreath` | 1.9 rad/s 的呼吸；模型没有该参数自动跳过 |
| `speaking` | bool | — | 目前不映射（口型由 `mouthOpen` 包络驱动） |

写入规则（`mode`）：

- `unit`：`value = lo + (hi - lo) * clamp01(input)`，`lo/hi` 默认取模型参数的 min/max；可被条目里的 `min`/`max` 覆盖（如眼睛限制在 0..1，因为 Hiyori 的 `ParamEyeLOpen` 上限是 1.2）。
- `signed`：`value = default + sign*scale*clamp(input,-1,1)*((max-min)/2)`，再 clamp 回参数范围。
- `breath`：`value = default + sin(time*speed)*(max-min)/2*scale`。
- `mood`：`value = default + MOOD_TABLE[mood][key] * (max-min)/2`；未知 mood 回退 `neutral`。

所有写入前都会 `clamp` 到该参数自己的 min/max，**找不到的参数名直接跳过**并把名字记进
`adapter.missingParams` 与 warnings（`mappingStats.unknown` 是计数，见 §2.5）。

### 4.2 卡片 `params` 怎么覆盖默认映射

`bundle.params` 支持两种写法（覆盖顺序：`bundle.params` > `model3.json Groups` > 默认表；
配置态的 `paramMap` 再叠在它上面，见 §2.4）：

**对象写法（推荐，按总线参数覆盖）：**

```js
await adapter.load({
  corePath: '../assets/live2d-core/live2dcubismcore.min.js',
  model3Path: '../assets/live2d-hiyori/Hiyori.model3.json',
  params: {
    // 字符串 / 数组 / entry 对象数组都可以
    mouthOpen: 'ParamMouthOpenY',
    eyeBlink: ['ParamEyeLOpen', 'ParamEyeROpen'],
    lookX: [
      { to: 'ParamAngleX' },
      { to: 'ParamEyeBallX' },
      { to: 'ParamBodyAngleX', scale: 0.3 },
    ],
    lookY: [
      { to: 'ParamAngleY', sign: -1 },
      { to: 'ParamEyeBallY', sign: -1 },
    ],
    time: 'ParamBreath',
    mood: 'ParamMouthForm',
  },
});
```

**数组写法（完全替换默认表，适合特殊模型）：**

```js
params: [
  { from: 'mouthOpen', to: 'ParamMouthOpenY', mode: 'unit' },
  { from: 'eyeBlink', to: 'ParamEyeLOpen', mode: 'unit', max: 1 },
  { from: 'eyeBlink', to: 'ParamEyeROpen', mode: 'unit', max: 1 },
  { from: 'lookX', to: 'ParamAngleX', mode: 'signed' },
];
```

条目的全部字段：`{ from, to, mode, scale?, sign?, min?, max?, speed?, key? }`。
`from` 必须是总线参数名（`mouthOpen` / `eyeBlink` / `lookX` / `lookY` / `mood` / `time`），
`to` 必须是 moc3 里的参数 ID。不写 `mode` 时按 `from` 推断。

### 4.3 `load(bundle)` 可用字段

```js
{
  corePath,          // Core 的 .js 路径（浏览器是 URL，node 是文件路径）—— 老写法，等同 coreSource.path
  coreSource,        // { type: 'path' | 'text' | 'base64', … }，见 §2.3（优先于 corePath）
  forceCoreReload,   // true = 丢掉已加载的 Core 重新执行一遍（验证 text/base64 来源时用）

  live2d,            // 隐蔽参数：{ enabled, coreSource, corePath, paramMap }，见 §2
  live2dConfig,      // 隐蔽参数：配置文件内容（JSON 字符串），也可用 configJson
  paramMap,          // 隐蔽参数：按总线参数名覆盖映射，见 §2.4

  model3Path,        // .model3.json 路径
  baseDir,           // Moc/Textures 的解析基准目录，默认 model3.json 所在目录
  params,            // 见 §4.2
  images,            // node 无头测试用：直接注入 Image 兼容对象数组（浏览器忽略）
  background,        // 画布底色，默认 '#0b0f16'
  coreTimeoutMs,     // 等 Core 运行时 ready 的超时，默认 5000

  // 调试开关（页面里用 window.__live2d.adapter.options 改也行）
  zoom,              // 视图缩放，默认 1
  ignoreMasks,       // true = 不裁切（排查"画面问题是不是遮罩造成的"）
  flatShading,       // true = 每个 drawable 一个纯色（排查网格/绘制顺序）
}
```

**node 无头测试没有 `Image`/PNG 解码**，所以要验证贴图渲染路径必须传 `images`（`test/live2d.mjs`
就是这么做的：2 个 2048² 的占位对象）。不传时 `textures` 为空，所有带贴图的 drawable 被跳过、
只画背景——**这是明确的降级，不会崩**，并会写入 warning。

---

## 5. 渲染管线与已知降级

每帧 `update(dt, params)`：

1. 把总线值做指数平滑（口型 τ=30ms、眨眼 τ=16ms、视线 τ=55ms），避免音频包络抖动；
2. 按 §4 的映射写 `model.parameters.values`；
3. `model.update()` —— 由 Core 重新求值网格（**这一步才是口型真的动了的原因**）。

`render()`：

1. 清屏 + 底色；
2. 用 `canvasinfo` 把模型画布（Hiyori：2976×4175，Origin 在中心，`PixelsPerUnit=2976`）
   等比适配到视口，Y 轴翻转（模型 Y 向上，Canvas Y 向下）；
3. 按 `getRenderOrders()` 反转出来的 rank 顺序遍历 drawable。为什么不用 `drawables.drawOrders`
   直接排序：`drawOrders` 有大量并列值（Hiyori 前 14 个 drawable 全是 500），同一层内部的先后
   全靠 `getRenderOrders()` 给出的全局绘制序号，两者不是一回事；
4. 对每个 drawable：可见性 / opacity / 顶点索引 / 贴图 / 遮罩检查 → 逐三角形
   `clip(三角形) + transform(仿射) + drawImage(整张贴图)`。

### 5.1 两个必须注意的坑（已在代码注释里标出）

- **`getRenderOrders()` 不是"第 i 个要画的 drawable"**，而是"drawable i 的 rank"。
  官方 renderer 会反转成 `_sortedObjectsIndexList[rank] = drawable`。直接按数组顺序画会把
  后发层（脸/眼睛）画在底层下面 —— 现象就是"整张脸是黑的/被头发盖住"。
- **Cubism 的 UV 是 V 轴向上**（OpenGL 习惯）：`v=0` 是贴图底部。Canvas2D 的 `drawImage`
  以左上角为原点，所以必须 `V = (1 - v) * height`。不翻的话脸会采样到发丝/透明区，
  整张脸变透明（这个现象很好认）。

### 5.2 遮罩

**WebGL 直连路径（推荐，已实现）**：`submitMesh(renderer)` 在直连模式下为每个带遮罩的 drawable
额外传 `mesh.mask = [{id, positions, uvs, indices}]`（本帧同帧 NDC 顶点，池化列表/元素 → 热路径零分配），
渲染器用模板缓冲做「先画遮罩源覆盖区（关色彩写入）→ `stencilFunc(EQUAL, n)` 画本体」：

- `maskCounts[i] = 1`：单源裁切；`> 1`：**交集**（hk416 有 2 个 `maskCounts = 3` 的 drawable）；
- 遮罩源的顶点每帧与本体**同帧**刷新（`_buildMaskList` 用帧标记保证），不会滞后一帧；
- 相邻 drawable 若遮罩源完全相同，渲染器复用已经写好的模板值（省掉遮罩源重画）；
- 反向遮罩（`masks[i] < 0` 或遮罩源 `constantFlags` bit3）降级为「不裁切」并计入
  `renderStats.maskInverted`（模板计数表达不了「减去」）。

**Canvas2D 降级路径**：

- `maskCounts[i] > 0`：把 `masks[i]` 里的遮罩 drawable 的三角形拼成一条 Path2D 做
  `ctx.clip()`（交集语义按顺序 clip）。这是"简单裁切"，不是官方的离屏遮罩，
  好处是零额外 FBO、不会崩。
- 遮罩 drawable 带 `constantFlags` 反向遮罩位（`Utils.hasIsInvertedMaskBit`，bit3）时，
  普通 clip 表达不了"减去"，**直接跳过这个 drawable** 并计入 `renderStats.skippedMasked`。
- `renderStats.masked` / `skippedMasked` / `maskInverted` 会在 HUD 和 `adapter.getStats()` 里暴露出来。

### 5.3 混合模式 / 颜色

- `drawables.blendModes` 非 0 时记一次 warning 并继续按 `source-over` 画
  （`renderStats.unknownBlend` 计数）。Cubism 5.3 的编码是 `(alphaBlend << 8) | colorBlend`，
  MVP 不解析；Hiyori 的 134 个 drawable 全是 Normal，所以当前画面不受影响。
- `multiplyColors` / `screenColors` 未应用，同样是 TODO（Hiyori 全白）。

### 5.4 三角形接缝

逐三角形 `clip` 会有抗锯齿缝。处理办法：把 clip 三角形从质心向外扩约 **2.5 CSS px**
（`pad = 2.5 / scale`）。相邻三角形在贴图上是连续的，重叠采样不会串色，但能盖住发丝状细缝。
如果以后换更高分辨率/更密网格，这个值可以按缩放系数调。

---

## 6. 验证

### 6.1 无头（node，不需要浏览器）

```powershell
cd engine
node test/live2d.mjs         # 渲染/驱动/口型证明：83 条
node test/live2d-config.mjs  # 隐蔽参数（启用机制）：237 条
```

`test/live2d.mjs` 当前结果：**83 通过 / 0 失败**（约 220 ms），关键断言：

- Core 06.00.0001 加载成功；`moc` 解析成功；Hiyori `drawable = 134`、`parameter = 70`、`offscreen = 0`；
- 能找到 `ParamMouthOpenY`（index 19，范围 [0,1]）；
- `model3.json` 的 2 张贴图引用被解析，`Groups.LipSync` 的 `ParamMouthOpenY` 被尊重；
- **口型证明**（`adapter.snapshotVertices()` + `adapter.diffVertices()`）：
  - `mouthOpen: 0 → 1` 后，`ParamMouthOpenY` 收敛到 1；
  - 321 个顶点分量、6 个 drawable 发生变化，`maxΔ = 0.009165` 模型单位（>1e-4 的判定门槛）；
  - 变化的 drawable 全部在嘴部区域（bbox 中心 `|x|<0.15, y>0.2`），集中在 `ArtMesh44..49`；
  - `mouthOpen` 回 0 后网格复原（与闭嘴快照 `maxΔ < 1e-5`）——证明变形由口型参数驱动，不是随机抖动；
- 默认映射连跑 60 帧：`ParamMouthOpenY` / `ParamEyeLOpen` / `ParamAngleX` / `ParamMouthForm` /
  `ParamBreath` 全程有限且在动，渲染坐标无 NaN，所有 drawable 顶点无 NaN；
- 缺 Core / 缺 model3.json 两个错误路径都抛可读错误，`loaded` 保持 false；
- `dispose()` 后 `render()` 是安全 no-op。

`test/live2d-config.mjs` 当前结果：**237 通过 / 0 失败**（约 330 ms），专测"开关"：

- **默认关闭**：无配置时 `getInfo().enabled === false`、`load()` 抛 `code = 'LIVE2D_NOT_ENABLED'`
  的可读错误（提到 Cubism Core / 运行时 / 三种入口 / `assets/live2d-core` / 本文档），
  `adapter.core === null`、`tryLoad()` 不抛错、`update/render/getStats` 全是安全 no-op；
- **三个入口**：构造参数 / load 参数 / 全局变量 / 环境变量 / 配置文件内容，
  分别断言 `getInfo().enabledSource`（`options` / `load` / `global` / `env` / `config`）；
- **`coreSource` 三种来源**：`path` / `text`（把 Core 文件读成字符串）/ `base64`（带 `data:` 前缀），
  都用**真 Core + 真 Hiyori** 跑通（`forceCoreReload: true` 保证真的重新执行代码，而不是命中缓存）；
- **`paramMap`**：只覆盖给出的键、按键整体替换（`lookX → ParamAngleZ` 后 `ParamAngleX` 不再被驱动）、
  `null` 删除通道、映射到不存在参数时**跳过 + 计数**（`mappingStats.unknown` /
  `unknownParamCount`）且渲染照常出图；
- **优先级**：load > options > global > env > config；`enabled: false` 是 kill switch；
- **老写法兼容**：`load({ corePath })` 仍然可用（`enabledBy === 'core-source'`）。

同时 `node test/headless.mjs` 仍是 **146 通过 / 0 失败**（本后端没有改动核心与 static 后端）。

### 6.2 浏览器

```powershell
cd engine
node test/serve.mjs
# 打开 http://127.0.0.1:8787/test/live2d.html
```

页面内容：Hiyori 全屏渲染 + 口型/眨眼/视线滑块 + 情绪下拉 + 「模拟说话」+ 真实 FPS / 帧数 /
Core 版本 / 网格统计 / warnings HUD。鼠标在画布内移动 = 视线。
查询参数：`?core=…&model=…&zoom=…&mouth=…&noblink=1`（`noblink=1` 关掉自动眨眼，便于复现截图）。

> 页面用的是老写法 `loadAsset({ corePath, model3Path })`（显式给 Core 来源），所以照旧可用。

### 6.3 可视证明（headless Chrome + CDP）

`assets/live2d-proof.png`（900×1200）就是这么截的：

- 页面 HUD 显示 `Core 06.00.0001`、`134 drawable · 3366 三角形/帧`、`ParamMouthOpenY = 0.550`、FPS；
- 画面里能清楚看到 Hiyori 的**五官**：蓝色大眼睛（含高光）、眉毛、鼻子、张开的嘴（牙齿/舌头）、腮红，
  以及头发、水手服、开衫、裙子、袜子、皮鞋；
- 截图参数：`http://127.0.0.1:8787/test/live2d.html?noblink=1`，viewport 900×1200，`deviceScaleFactor=1`。

复现方式（零第三方依赖，Node 24 自带 `fetch` / `WebSocket`；脚本思路）：

```js
// 1) 启动 chrome --headless=new --remote-debugging-port=9339 --window-size=900,1200
// 2) fetch http://127.0.0.1:9339/json/list → 拿 page 的 webSocketDebuggerUrl
// 3) CDP: Runtime.enable / Page.enable / Emulation.setDeviceMetricsOverride(900x1200,1)
// 4) Page.navigate 到上面的 URL
// 5) 轮询 Runtime.evaluate：
//    window.__live2d.ready && window.__live2d.frames > 30 && window.__live2d.eyesOpen() > 0.85
// 6) 再等 600ms 让 HUD 刷新 → Page.captureScreenshot({format:'png'}) → 写 assets/live2d-proof.png
```

页面暴露的截图探针（`window.__live2d`）：`ready` / `frames` / `error` /
`eyesOpen()` / `stats()` / `adapter` / `engine`。

---

## 7. 排错

| 现象 | 原因 / 处理 |
|---|---|
| 页面/日志出现「Live2D 后端未启用」、`err.code === 'LIVE2D_NOT_ENABLED'` | 这是**默认关闭**。按 §2 开开关：构造/load 参数、`__ZIYAN_LIVE2D__`、`ZIYAN_LIVE2D` 或 `live2dConfig` |
| 页面中央红色提示「需要 Live2D Cubism Core 运行时」 | 已开启但没放 Core，或路径不对；按 §1.1 放 `assets/live2d-core/live2dcubismcore.min.js`，或用 `?core=` / `corePath` |
| `coreSource.type 不认识` / `err.code === 'LIVE2D_BAD_CORE_SOURCE'` | `coreSource` 只支持 `path` / `text` / `base64`，见 §2.3 |
| `paramMap 必须是对象` / `err.code === 'LIVE2D_BAD_PARAM_MAP'` | `paramMap` 是"按总线参数名覆盖"的对象，不是数组（数组走 `bundle.params`），见 §2.4 |
| 配了 `enabled: true` 但 `getInfo().enabled` 还是 false | 看 `enabledSource` / `configWarnings`：环境变量不是 JSON/路径会被忽略；非布尔 `enabled` 会被忽略并告警；`enabled: false` 显式关闭优先级最高（§2.2） |
| 改了 `paramMap` 但某个参数不动 | 该键的映射被**整体替换**了（旧条目已移除）；看 `adapter.mappingStats.unknownIds` 确认是不是映射到了不存在的参数 |
| 浏览器控制台 `Core 脚本加载失败` | 页面用 `file://` 打开了；用 `node test/serve.mjs` 起 http。或改用 `coreSource.type = 'text'` 注入 |
| `moc3 解析返回 null` | Core 版本低于 moc3 版本（Hiyori 是 moc3 v4.0，Core 4+ 即可；新版模型请用新版 Core） |
| 画面全黑/脸全黑 | 检查是否改过 `getRenderOrders()` 的反转逻辑；检查 Core/Model 是否 `loaded` |
| 脸透明/纹理错位 | 检查 UV 的 V 轴是否做了 `1-v`（§5.1） |
| 有细线/接缝 | 调大 `_drawDrawable()` 里的 `pad`（默认 2.5 CSS px） |
| 帧率低 | Canvas2D 逐三角形是 MVP；TODO：WebGL + 合批 + 降 dpr/分辨率，或用 `options.zoom` 降低可见区域 |
| node 下画面只有背景 | node 没有 `Image`/PNG 解码，需传 `bundle.images`；无头测试就是注入 mock 图片 |

---

## 8. TODO（按优先级）

1. **WebGL 渲染**：把逐三角形 Canvas2D 换成 WebGL（一次 drawElements/drawable），预期 60fps。
   渲染器（`src/render/webgl.js`）与适配器直连（`submitMesh(renderer)`）已实现。
2. **混合模式**：WebGL 已解析 0/1/2 = normal/additive/multiplicative（3 = screen 为家族约定），
   见 `docs/WEBGL_RENDERER.md` §3.6；`multiplyColors/screenColors` 仍未应用。
3. **遮罩**：WebGL 已用 stencil 实现（含多遮罩交集、相邻同源复用，§5.2）；剩余 TODO 是
   **反向遮罩**（当前降级为不裁切）与官方 `ClippingManager` 的离屏 alpha 语义。
4. **Physics / Pose / Motions**：`*.physics3.json`、`*.pose3.json`、`*.motion3.json` 的应用。
5. **offscreen 渲染目标**：`renderOrders` 的负数项。
6. 帧预算联动：超预算时自动降 dpr / 跳帧（核心 `Engine` 已有统计，后端还未消费）。
7. 贴图预乘 alpha / mipmap 等细节对齐官方 shader。
8. **配置 UI**：把 §2 的 `enabled` / `coreSource` / `paramMap` 暴露成卡片设置页（当前只有代码入口）。

---

## 9. 程序化待机（procedural idle，`live2d-idle.js`，2026-12-14 新增）

> 实现：`src/anim/live2d-idle.js`（**v1.0.0**，独立可测、零依赖）· 适配器接线：`src/adapters/live2d.js`。
> 测试：`test/live2d-idle.mjs`（**688 条**，模块 + 适配器）· 动作让位/零分配回归：`test/motion.mjs` §9（+34 条）。
> 证据：`docs/evidence/live2d-idle/`（3 帧 PNG + `frames.json` + `amplitude-and-perf.md` + `metrics.json`）。

### 9.1 为什么 / 做了什么

用户反馈「Live2D 动作太呆」。之前 Live2D 的「待机」只有卡片 `Motions.Idle` 一条路：
hk416 的 Idle 首尾差 30° 被 `_idleLoopSafe` 判为不可循环（拒绝启用），结果停在绑定姿势；
而很多卡片根本没有 Idle 动作。**程序化待机**不依赖任何 motion3 文件、不逐模型调参：
在参数总线上叠一层保守的实时动作，让角色在没有动作播放时也「像活人」。

- 默认 **关**（保守默认，既有行为/测试逐帧不变）；宿主页 load 后调用 `setIdleEnabled(true)` 打开
  （或构造/load 时传 `idle: { enabled: true }`，见 §9.5）。
- 与 3D 侧 `src/anim/idle-pose.js` v2.0.0 对齐：非对称呼吸、双频重心漂移、随机头部微目标、
  偶尔歪头、双连眨 15%、mood 调制、合成角安全阀；并额外有时间总线/触摸指针/eyeBlink 协调。
- 跨模型通用：语义解析 22 个标准角色，找不到的参数**跳过并计数**，不抛错、不影响其它角色。

### 9.2 语义参数解析（跨模型通用）

`resolveLive2DIdleParams(ids)`（load 时跑一次，冷路径）对 `model.parameters.ids` 做三轮匹配：
**① 原始名精确** → **② 归一化精确**（去掉 `Param`/`Parameter` 前缀、大小写、下划线/连字符）→
**③ 有界模糊**（归一化后编辑距离 ≤1，只在未认领 ID 上做，避免把 `ParamAngleY` 模糊成 `ParamAngleX`）。
解析结果在 `adapter.getIdleInfo().paramInfo`：

| 分组 | 角色（22） | 说明 |
|---|---|---|
| head | `angleX/Y/Z` | `ParamAngleX/Y/Z`（别名 `AngleX`、`PARAM_ANGLE_X` 等） |
| body | `bodyAngleX/Y/Z` | `ParamBodyAngleX/Y/Z` |
| breath | `breath` / `chest` / `shoulder` | `ParamBreath` / `ParamChest` / `ParamShoulder` |
| eye | `eyeLOpen/ROpen`、`eyeLSmile/RSmile`、`eyeBallX/Y` | `ParamEyeLOpen`、`ParamEyeROpen`、`ParamEyeBallX/Y`… |
| mouth | `mouthOpen` / `mouthForm` / `cheek` | `ParamMouthOpenY` / `ParamMouthForm` / `ParamCheek`（hk416 的 `PARAM_CHEEK` 也算别名命中） |
| secondary | `hairFront/Back/Side/Ahoge` | `ParamHairFront` 等；有物理的模型由物理 + 待机各自负责（§9.4） |

- **别名/模糊实测**：`PARAM_CHEEK`、`param_eye_l_open`、`param_mouth_open_y` 归一化命中；
  `ParamAnglX` / `ParamAnglY` / `ParamHairFrnt` 模糊命中；`Param_Angle_Rotation_*`、`PARAM_HAIR_FLUFFY`、
  `PARAM_RAGE`、`PARAM_TEAR`、`ParamFoo` **不会**被误认领。
- 每个参数只认领一个角色、每个角色只认领一个参数；`roles` / `methods`（`exact|normalized|fuzzy|null`）
  / `missing` / `missingCount` / `byGroup` / `matchCounts` / `fuzzyMatches` 都可查。
- 真实模型覆盖（同一套默认参数）：Hiyori **20/22**（缺 chest/hairSide）、xya **15/22**
  （缺 chest/shoulder/cheek/hair*）、hk416 **17/22**（缺 chest/shoulder/eyeL/R Smile/hairAhoge；`PARAM_CHEEK` 命中）、
  春田（本地卡）**19/22**（缺 chest/shoulder/hairAhoge）。
- 只有 **写槽**（`angleX/Y/Z`、`bodyAngleX/Y/Z`、`breath`、`chest`、`shoulder`、`eyeLOpen/ROpen`、
  `eyeBallX/Y`、`hairFront/Back/Side/Ahoge`）会写 Core 参数；`mouthOpen/mouthForm/cheek/eyeLSmile/eyeRSmile`
  只解析、不写（口型由总线、嘴角/腮红/笑眼由既有 `mood` 映射负责）。

### 9.3 动作层（默认值，**全部可配**）

所有字段通过 `options.idle` / `load({ idle })` 深合并覆盖（`src/anim/live2d-idle.js` 的
`LIVE2D_IDLE_DEFAULTS` 是唯一默认表；不按模型调任何数字）：

| 段 | 默认 | 行为 |
|---|---|---|
| `seed` | `0x2f6e2b1` | mulberry32 随机种子；固定 seed 完全可复现（测试/截图） |
| `breath` | `hz 0.25`（4s 周期）、`inhaleFraction 0.42`、`amplitude 0.55`、`bodyLiftDeg 0.35`、`chestFrac 0.28`、`shoulderFrac 0.12` | **非对称呼吸**：吸气 1.68s / 呼气 2.32s（`asymmetricBreathWave`，峰值固定在 phase=0.42）；`ParamBreath` 目标 `default + (max-default)×0.55×wave`，身体/胸/肩微起伏 |
| `sway` | `hz 0.1`（10s）、`driftHz 0.037`（27.03s）、`driftWeight 0.3`、`driftPhase 1.7`、`bodyAngleX 1.3°`、`bodyAngleZ 0.5°`、`bodyZOffsetSec 1.1`、`headCounterRatio 0.45`、`hairLagSec 0.28`、`hairFront/Back/Side/Ahoge 0.12/0.10/0.08/0.14` | **双频重心漂移**：0.1Hz 主摆 + 0.037Hz 漂移（非整数比，避免机械周期）；头部**反向补偿** = `-bodyAngleX × 0.45`；头发按滞后相位轻摆（半幅比例） |
| `headTarget` | `enabled true`、`minIntervalSec 4`、`maxIntervalSec 10`、`minAmpDeg 1`、`yawDeg 3`、`pitchDeg 2.2`、`inSec 0.55`、`holdSec 1.0`、`outSec 0.75`、`staggerSec 1.0` | **随机头部微目标**：每次扫视/点头幅度 1~3°（pitch 1~2.2°），间隔 4~10s（首次 0.4~0.7×min 间隔），缓入/保持/缓出；与歪头事件错开 |
| `tilt` | `enabled true`、`minPeriodSec 7`、`maxPeriodSec 15`、`rollDeg 5.5`、`minAmpDeg 3`、`inSec 0.7`、`holdSec 1.2`、`outSec 0.9` | **偶尔歪头**：7~15s 一次，幅度 3~5.5°，目标事件优先（歪头自动避开目标） |
| `look` | `enabled true`、`yawDeg 3.5`、`pitchDeg 2.8`、`bodyRatio 0.35`、`eyeBallGain 0.55`、`attackSec 0.22`、`releaseSec 0.9` | **视线跟随**：`setIdlePointer(x,y)` 归一化 -1..1（x 向右、y 向下），头/眼/身体平滑趋近；松手 0.9s 时间常数回中；默认关闭指针时无输出 |
| `blink` | `enabled true`、`minPeriodSec 2.4`、`maxPeriodSec 5.8`、`closeSec 0.085`、`holdSec 0.045`、`openSec 0.12`、`doubleChance 0.15`、`doubleGapSec 0.16`、`minOpen 0.04`、`respectEyeBlink true`、`externalBlinkHoldSec 8`、`externalBlinkThreshold 0.98` | **随机节律眨眼 + 15% 双连眨**；与外部 `eyeBlink` 自动协调（§9.4） |
| `mood` | `enabled true` + 系数表 | `mood` 调制：happy 头部×1.3 / 摆动×1.12 / 头事件间隔×0.8；sad 呼吸×0.8 / 摆动×0.82；angry 呼吸×1.14 / 摆动×1.15；relaxed 呼吸×0.9；系数平滑 0.9s；未知回退 neutral；`mood.enabled=false` 永远 neutral |
| `speaking` | `enabled true`、`nodDeg 0.85`、`nodHz 2.1`、`nodPhase 0.7` | **说话时**轻微节奏性点头（只写 AngleY，不碰口型；`speaking` 由总线传入） |
| `safety` | `maxHeadDeg 10`、`maxBodyDeg 6`、`maxHairFrac 0.5`、`maxEyeBall 1` | **合成角安全阀**：先裁剪合成偏移，写回前再按参数自身 min/max 裁剪；NaN/非有限跳过 |
| `gainTauSec` / `yieldTauSec` | `0.22` / `0.18` | 开关/blend 平滑、显式动作让位平滑（不硬切） |

`out`（`getIdleInfo().out`）是**未乘增益**的原始分量：`angleX/Y/Z`、`bodyAngleX/Y/Z` 单位度；
`breath` ∈ [0,1]；`chest/shoulder/hair*` 是半幅比例；`eyeOpen` ∈ [minOpen,1]；`eyeBallX/Y` ∈ [-1,1]；
`gain` 是当前生效增益（`enabled/blend` 平滑 × 让位平滑）。

### 9.4 合成顺序 / 优先级 / 与 eyeBlink、口型、物理的关系

每帧 `update()` 的参数顺序（`src/adapters/live2d.js`）：

1. **还原**上一帧待机写过的参数（`idle.revert(values)`，热路径只遍历预分配槽）；
2. `_applyParameters()`：总线映射（口型/眨眼/视线/情绪/呼吸）；
3. `_updateMotion()`：待机底层 motion3（`setAutoIdle`）+ 显式动作（motion 曲线）；
4. `_applyInputOverrides()`：口型/眨眼/视线再写一次，**赢过动作**；
5. `_updatePhysics()`：物理求解（读 2~4 的干净基准）；
6. `_updateProcIdle()`：**程序化待机**（最后写参数，随后 `_updatePose()` + `model.update()`）。

由此得到的关系：

- **显式动作让位**：`ctx.motionWeight = _motion.active ? _motion.weight : 0`；模块用 `yieldGain`
  平滑到 `1 - motionWeight`。动作权重 1 时待机增益 0（不再叠加），动作淡出/结束自动恢复；
  `TapHead`/`TapBody` 与未来 VMD 都走同一个 `_motion` 权重。`setAutoIdle` 的 motion3 Idle 与程序化待机
  可以同时开：Idle 动作给较大姿态，程序化待机叠底层微动（不冲突）。
- **与 `eyeBlink` 协调（不叠黑、不打架）**：
  1) 写眼睛用 **min 合成**：`min(当前睁眼归一化, 待机 eyeOpen)`，只会更闭/保持，不会把外部闭上的眼睛抬开；
  2) 检测到外部 `eyeBlink < 0.98`（Engine 自动眨眼 / 宿主 `updateBlink`）时，本模块**让出自己的眨眼节律**
     8s（`respectEyeBlink`）——外部持续眨眼时待机不再叠自己的眨眼；外部停掉后自己再按随机节律眨；
     宿主仍应保留自己的自动眨眼（或关掉它，让程序化待机接管 2.4~5.8s 随机节律 + 15% 双连眨）。
- **口型完全不写**：`ParamMouthOpenY` / `ParamMouthForm` 由总线驱动；`speaking=true` 只在 AngleY 上叠
  轻点头（≤0.85°）。`ParamMouthOpenY` 仍被语义解析（覆盖统计），但不在写槽里。
- **呼吸接管 `ParamBreath`（替换式）**：默认 `time → ParamBreath` 是单频正弦（`_applyParameters` 写）；
  待机启用时用 `default + (max-default)×0.55×wave` 替换（`gain=1`）；关闭/让位（gain→0）时自动回到旧正弦。
  其它角色全是**加性**偏移（角度/身体/眼球/头发/胸肩），`gain` 缩放。
- **非总线参数不累加**：`ParamAngleZ`、`ParamBodyAngleY/Z`、`ParamChest`、无物理的头发等不在 paramMap 里，
  每帧开头 `revert()` 先还原上一帧保存的基准值，再叠当帧偏移；不会越跑越大。
- **与物理**：待机在物理**之后**写；下一帧开头先 revert，物理看到的仍是干净基准（自己的上一帧输出 +
  总线/动作/覆盖），因此物理状态不被待机偏移污染。物理输出参数（如头发/裙摆）上：
  物理写入后待机再叠自身的滞后摆动（或由物理先跟随总线/动作）；这是为了绕开 xya 把 `ParamBodyAngle*`
  当作物理输出（小角度有死区、且会覆盖待机）的问题——xya 的待机身体摆动因此由待机直接写。
  待机角度**不**作为物理输入（设计取舍；若需要头发物理跟随待机，需另排顺序/喂输入，见 §9.8）。
- **脏帧/降帧**：待机 `gain>0` 时每帧都在变，`update()` 会置 `_dirty=true / _idle=false`，
  `skipUnchanged` 与 `idleFps` 自动让路（和 motion/idle 层一致），不会把待机冻住。

### 9.5 API 与配置

```js
// 1) 构造/load 时整套配置（enabled 默认 false；这里显式打开）
const adapter = new Live2DAdapter({
  live2d: { enabled: true, corePath: '…/live2dcubismcore.min.js' },
  idle: {
    enabled: true,          // 不写就是关
    seed: 0x2f6e2b1,
    breath: { inhaleFraction: 0.42 },
    headTarget: { yawDeg: 3, pitchDeg: 2.2 },
    blink: { doubleChance: 0.15 },
    mood: { enabled: true },
  },
});
await adapter.init({ canvas, width: 720, height: 960, dpr: 1 });
await adapter.load({ model3Path: '…/Hiyori.model3.json' });

// 2) load 后打开（跨 load/切卡保留；同一适配器不必重复调用）
adapter.setIdleEnabled(true);
adapter.setIdleBlend(0.5);          // 0..1；0 = 回基准（呼吸回旧正弦）
adapter.setIdlePointer(0.8, 0.25);  // 归一化 x 向右 / y 向下；松手：
adapter.clearIdlePointer();

// 3) 状态 / 排错（冷路径，返回新对象；load 前也可调用）
const info = adapter.getIdleInfo();
// info: { version, loaded, enabled, configured:{enabled,blend}, blend, gain, active, time, seed,
//         resolved, methods, missing, missingCount, resolvedCount, totalRoles, writableCount,
//         byGroup, paramInfo, stats, out, state, limits, pointer, lastFrameMs, lastChanged }
adapter.getStats().idle;              // 同上（getStats 里带一份）
adapter.getAnimInfo().idle;           // 同上；lastFrame.idleMs = 待机阶段耗时
```

- `options.idle` / `load({ idle })` 支持布尔（`true`/`false` 只切 enabled）或对象；对象里
  `enabled` / `blend` 单独处理，其余字段**深合并**进动作参数（可多次 load 累加）。
- `load({ idle: { blend: 0.8 } })` 只改 blend；`setIdleEnabled/setIdleBlend` 的设置与 options 跨 load 保留；
  指针目标在每次 load 时清空。`getIdleInfo()` 在 load 前返回配置态（`resolvedCount: 0`）。
- `idleState()` 仍是**旧 motion3 Idle 层**的状态（`_idleLayer`，供 `setAutoIdle` 测试/排错）；
  程序化待机请用 `getIdleInfo()`，不要混淆。
- 待机模块解析/初始化失败（如模型参数异常）只在 `warnings` 里记一条、`_procIdle=null`，不影响加载/渲染。

### 9.6 验证与证据（2026-12-14）

```powershell
cd engine
node test/live2d-idle.mjs          # 688 通过 / 0 失败（~2.9s）
node test/motion.mjs               # 514 通过 / 0 失败（原 480，+34 待机集成）
node test/live2d-idle-report.mjs   # 生成 docs/evidence/live2d-idle/amplitude-and-perf.md + metrics.json
node test/live2d-idle-shots.mjs    # 生成 3 帧 PNG + frames.json（需本机 Chrome）
```

- **`test/live2d-idle.mjs`（688 断言）覆盖**：语义解析（标准/别名/模糊/缺失/不误匹配/空输入）；
  非对称呼吸波（peak=inhaleFraction、上升<下降、单调、值域）；双频重心波（|v|≤1、t 与 t+10s 差异 >0.2、
  driftWeight=0 退化单频）；seed 可复现/reset；随机头微目标（1~3°、4~10s 间隔、首事件、两事件不同时活跃）；
  歪头（3~5.5°、7~15s）；眨眼（节律随机、双连眨多 seed 概率 ≈0.15、minOpen、min 合成、外部 eyeBlink 让位与恢复）；
  mood（幅度/频率、关掉、未知、平滑）；说话点头（范围/不写口型）；指针（方向/趋近/回中/clamp/可关）；
  缺参数降级（子集/全缺/空/非法范围）；安全阀（极端配置+非法 ctx/dt 无 NaN、不越界）；revert 防累加；
  blend 0.5 减半；yield 让位/恢复；模块级热路径零分配；适配器集成（4 模型、真 Core、零分配）。
- **`test/motion.mjs` §9（34 条）**：默认关不改变旧行为；`load({idle})` 打开后头/身/眨眼/口型/顶点；
  外部 eyeBlink 协调；指针；显式动作让位与恢复；blend；30 帧热路径零分配；关闭回基准（呼吸回旧正弦）。
- **闸门**：`powershell -File .\_tools\verify-all.ps1` → **21 套件 / 5,909 通过 / 0 失败**（原 5,875；
  motion 套件 +34）。新增的 `test/live2d-idle.mjs` 因本轮改动范围不含 `_tools/`，**尚未写入闸门**；
  建议 lead 在 `_tools/verify-all.ps1` 的 `$suites` 里加一行（建议 `min = 600`，本机 4 模型实跑 688）：
  `@{ name = 'live2d-idle'; file = 'test\live2d-idle.mjs'; min = 600 },`
- **跨模型（同套默认参数，30s，seed 固定）**：Hiyori / xya / hk416 / 春田 的动作幅度完全一致（同参数、同 seed）：
  AngleX range **4.37°**、AngleY **3.96°**、AngleZ（歪头）**6.20°**、BodyX **2.38°**、BodyY **0.70°**、
  BodyZ **0.99°**、Breath **0.55**（0→0.55）；ParamEyeLOpen 0.040~0.056（闭）↔ 1.000（睁）；
  30s 事件：头微目标 4 次 / 歪头 2 次 / 眨眼 6 回合。全部参数在模型自身 min/max 内、顶点无 NaN。
- **性能（Node v24.14.1，CPU 侧；详见 `docs/evidence/live2d-idle/amplitude-and-perf.md`）**：
  待机层热路径 **0 分配**（`allocStats.hotAllocs=0`，Array.prototype/Object.keys/Float32Array 探针全 0）；
  待机层微基准（`revert+update+apply` 20,000 帧均值）**0.36~0.74 µs/帧**（Hiyori 0.74、xya 0.36、hk416 0.37、春田 0.38）；
  `_animProfile.idleMs`（`update+apply`）**0.7~2.6 µs/帧**；`update()` 总耗时（含 Core）改前→改后：
  Hiyori 94.1→105.0 µs、xya 679.6→724.2 µs、hk416 143.8→161.6 µs、春田 60.4→63.4 µs
  （总耗时受 JIT/GC/机器影响，±几~几十 µs；稳定口径看待机层微基准）。
- **同相机 3 帧**（Hiyori，720×960，zoom=1，seed 固定，画布 `toDataURL()` 直出）：
  `docs/evidence/live2d-idle/frame-1.png`（头部右摆 +2.04°、身体左摆 -0.96°、睁眼）、
  `frame-2.png`（头部左摆 -2.21°、身体右摆 +1.23°、睁眼）、
  `frame-3.png`（歪头 -3.05°、眨眼闭眼 ParamEyeLOpen=0.058、身体 +1.07°）；
  像素差（阈值 8）：1↔2 **27,285 px（3.95%）**、1↔3 **27,702 px（4.01%）**、2↔3 **12,723 px（1.84%）**，
  变化包围盒 `x 231..505, y 70..886`（头到身）；快照与差见 `frames.json`。

### 9.7 宿主页接线

宿主页（`entry/src/main/resources/rawfile/web/engine-host.html`）需要的最小接线如下：

1. **构建/打包（必须，否则 App 里没有新代码）**：App 用的是 `engine.bundle.js`，由
   `_tools/build-engine.ps1` 的 `$Sources` 显式清单拍平。新模块 `src/anim/live2d-idle.js`
   必须加到清单里、排在 `adapters\live2d.js` **之前**（唯一 Key，例如）：

   ```powershell
   @{ Rel = 'anim\live2d-idle.js'; Key = 'l2didle'; Desc = 'Live2D 程序化待机（live2d 依赖）' }
   ```

   然后重新构建引擎 bundle 并推到 App 资源。**未加清单/未重建时，旧 bundle 里没有
   `setIdleEnabled` 等方法**——宿主页应做特性检测：
   `if (adapter && typeof adapter.setIdleEnabled === 'function') adapter.setIdleEnabled(true);`

2. **打开待机**：在 Live2D 加载成功分支（现有 `adapter.setAutoIdle(true)` 附近）加一句
   `adapter.setIdleEnabled(true);`（或新卡片配置在 `new Live2DAdapter({ idle: { enabled: true } })` /
   `load({ idle: { enabled: true } })` 里打开）。**切卡**时：
   - 同一个 adapter 实例重新 `load()`：enabled/blend/options 已跨 load 保留，无需重复调用；
   - 每张卡新建 adapter：加载成功后要再调一次 `setIdleEnabled(true)`（指针目标在 load 时清空）。
   现有 `setAutoIdle(true)` 可保留（motion3 Idle 层与程序化待机可同时开，程序化待机会让位给 Tap 动作）；
   若卡片自身 Idle 动作已验证很好看，也可以 `setAutoIdle(false)` 只留程序化待机。

3. **眨眼**：宿主 `updateBlink()` / `Engine` 自动眨眼**不需要改**：程序化待机检测到外部 `eyeBlink`
   就会让出自己的眨眼节律（min 合成兜底，不叠黑）。若想看到待机自己的 2.4~5.8s 随机节律 + 15% 双连眨，
   则需要宿主停掉自动眨眼（不再每帧写 `bus.set('eyeBlink', …)`，或 `noblink` 逻辑），二者选一。

4. **触摸/指针（可选）**：若想让待机额外跟随指针，在现有 pointermove / touchmove 里加
   `adapter.setIdlePointer(nx, ny)`（nx/ny ∈ [-1,1]，x 向右、y 向下），在 pointerleave/touchend 调
   `adapter.clearIdlePointer()`。若宿主已经用 `lookX/lookY` 驱动视线，**可跳过**（两者是相加关系，别重复驱动）。

5. **开关/配置入口**：可把 `setIdleEnabled(false)` 接到省电/后台/设置页；`setIdleBlend(v)` 做强度调节；
   `getIdleInfo()` 可用于 HUD 显示解析覆盖/当前 gain/耗时。指针/口型/情绪仍走现有总线，不受影响。

6. **性能注意**：默认关时零影响；打开后每帧都是脏帧，`idleFps` / `skipUnchanged` 自动让路（不会卡待机）。
   若后台不可见，可主动 `setIdleEnabled(false)`。`_animProfile.idleMs` / `getStats().idle` 可直接观测待机成本。

### 9.8 已知限制 / TODO

- **默认关**：必须宿主页调用 `setIdleEnabled(true)`（或配置 `idle.enabled`）才会动；这是为了不改变旧行为和旧测试。
- **构建清单**：`_tools/build-engine.ps1` 的 `$Sources` 已包含 `anim/live2d-idle.js`（排在 `adapters/live2d.js` 之前），`engine.bundle.js` 已重建。
- **测试**：`test/live2d-idle.mjs` 已列入 `_tools/verify-all.ps1` 的套件清单（需要自备 Live2D Core 与模型夹具，见 `test/README.md`）。
- **待机角度不是物理输入**：待机在物理之后写，头发/裙摆物理不会被待机头部摆动驱动（头发由待机滞后摆动直接补；
  xya 的 BodyAngle 是物理输出，必须由待机在物理之后写才不被覆盖）。若以后要「物理跟随待机」，需把待机头/身
  偏移在物理前也喂一份输入（注意 xya 物理 BodyAngle 输出的死区/覆盖）。
- **外部 eyeBlink 冷却 8s**：宿主自动眨眼持续存在时，待机自己的双连眨不会出现（这是有意协调）；关掉宿主自动眨眼即可看到。
- **默认固定 seed**：跨会话/跨模型随机序列相同（便于复现/取证）；想让每张卡不同可在配置里传 `idle.seed`。
- 头部/歪头事件在极端 mood（happy 间隔 ×0.8）或与另一事件重叠时会顺延（`staggerSec`），统计里的间隔可能略超
  nominal 上限；纯目标/纯歪头（关掉另一方）时严格落在 4~10s / 7~15s（测试已覆盖）。
- 嘴型/笑眼/腮红不在待机写槽内（由 bus 的 `mouthOpen` / `mood` 既有映射负责）；待机只解析它们用于覆盖率统计。

## 10. 语义情绪 / 表情（`setEmotion`，2026-12-15 新增）

> 一句话：在 `mood`（4 档嘴角/笑眼/腮红）之外，给 Live2D 角色一套**语义情绪** ——
> happy / angry / sad / surprised / blush / tear / blink / smile / neutral；优先用模型自带的
> `.exp3.json` 表情，没有就走 Cubism 标准表情参数兜底，再没有就**优雅跳过**。
> 实现：`src/adapters/live2d.js`；测试：`test/live2d.mjs` §6、`test/live2d-idle.mjs` §3.x。

### 10.1 API

```js
import { Live2DAdapter, LIVE2D_EMOTIONS, normalizeLive2DEmotion } from './src/adapters/live2d.js';

const adapter = new Live2DAdapter({
  live2d: { enabled: true, corePath: '…' },
  emotion: { holdSec: 3, smoothSec: 0.22 },   // 可选：默认 hold 3s / 平滑 0.22s
});
await adapter.init({ canvas, width: 720, height: 960, dpr: 1 });
await adapter.load({ model3Path: '…/Hiyori.model3.json' });

adapter.setEmotion('happy');                       // 目标权重 1；3s 后自动淡回 neutral
adapter.setEmotion('smile', 0.65);                  // 轻微表情（权重 0.65，同样 3s 衰减）
adapter.setEmotion('blush', 1, { holdSec: 0 });     // 不自动衰减，直到下一次 setEmotion / clearEmotion
adapter.setEmotion('shy');                          // 别名 → blush；'笑顔' → happy；'surprise' → surprised
adapter.setEmotion('excited');                      // 未知 → false（missed+1，当前情绪不变）
adapter.clearEmotion();                             // = setEmotion('neutral')；按 smoothSec 淡出

adapter.listEmotions();          // 9 项：{ name, available, source, expressionName, targets:[{id,op,amount}], active, weight }
adapter.getEmotionInfo();        // 当前/请求/权重/目标/剩余 hold/计划/表达式列表/统计/items
adapter.getStats().emotion;      // 同上（getStats 里带一份）

// 与 PMX 表情 API 对齐的别名（Live2D 侧语义 = 9 个情绪）
adapter.setExpression('angry');          // 默认 holdSec=0（不自动衰减）
adapter.resetExpression('angry');        // 当前/最近请求的是它 → clearEmotion；否则 false
adapter.listExpressions();               // = listEmotions()
```

- `weight`：0..1（省略/非法 = 1；0 等价 neutral）；切换表情时权重从 0 平滑淡入（避免上一张表情直接跳成新表情）。
- `options.holdSec`：保持秒数，到点目标权重归 0，再按 `smoothSec` 淡回 neutral（默认 3s；0 = 不自动衰减）。
- `options.smoothSec`：权重平滑时间常数（默认 0.22s；构造参数 `emotion` 可改默认）。
- **返回值**：接受并生效（或 neutral / clearEmotion）→ `true`；未知名字 → `false` 且 `emotionStats.missed++`；
  模型无任何对应参数/表达式或尚未 load → `false` 且 `emotionStats.skipped++`，不抛错、不改变已有情绪。
- **热路径零分配**：`_applyEmotion` / `_revertEmotion` 只用标量与 load 时预分配的数组（`test/live2d-perf.mjs` 279 项仍全绿）。

### 10.2 映射优先级

1. **模型自带 `.exp3.json` 表达式**（`model3.json` → `FileReferences.Expressions: [{Name, File, …}]`）：
   名字按语义别名命中（`笑顔` / `happy` / `joy` → happy、`mad` → angry、`照れ` → blush…），
   按官方 `Blend` 写参数：`Add`（参数单位加 `Value`）、`Multiply`（当前值 × `Value`）、
   `Overwrite`（向 `Value` 线性混合）；缺省 `Add`。表达式里的参数在本模型不存在时逐个跳过。
   加载失败/文件缺失/JSON 坏只记 `warnings` + `expressionFailed`，模型照常加载。
2. **通用参数兜底**（没有命中表达式，或表达式的参数在本模型一个都不存在 → 回退）：
   Cubism 标准表情参数，**精确 ID 优先，其次归一化匹配**（去 `Param`/`Parameter` 前缀、小写、去下划线/连字符）；
   所以 Hiyori 的 `ParamCheek` 与 hk416 的 `PARAM_CHEEK` / `PARAM_TEAR` 走同一张表。
   `ADD` 的值是「参数范围一半」的比例（0.75 = 半幅 × 0.75），`mul` 是乘性系数，`set` 是 0..1 范围分数。
3. 一个可写目标都没有 → 优雅跳过（`available:false`、`source:'none'`、`setEmotion` 返回 false）。

| 情绪 | 通用参数兜底（Hiyori 实测 7/9/9/6/6/8/4/6 个目标：happy/angry/sad/surprised/blush/tear/blink/smile） |
|---|---|
| `happy` | `ParamEyeLSmile`/`ParamEyeRSmile` ADD 0.75 · `ParamCheek` 0.7 · `ParamMouthForm` 0.55 · `ParamMouthOpenY` 0.18 · `ParamBrowLY`/`ParamBrowRY` 0.18 |
| `smile` | eyeSmile×2 0.5 · cheek 0.32 · mouthForm 0.45 · browY×2 0.08 |
| `angry` | browY×2 −0.6 · browAngle×2 −0.55 · browForm×2 −0.35 · mouthForm −0.55 · cheek 0.2 · mouthOpen 0.12 |
| `sad` | browY×2 0.45 · browAngle×2 0.5 · browForm×2 0.3 · mouthForm −0.6 · eyeOpen×2 `mul 0.88` |
| `surprised` | browY×2 0.65 · browForm×2 0.3 · mouthOpen 0.5 · mouthForm −0.1 |
| `blush` | cheek 0.9 · eyeSmile×2 0.25 · browY×2 0.1 · mouthForm 0.08 |
| `tear` | `ParamTearL/R`/`ParamTear` 0.9 · browY×2 0.35 · browAngle×2 0.4 · mouthForm −0.45 · eyeOpen×2 `mul 0.9` · cheek 0.15 |
| `blink` | `ParamEyeLOpen`/`ParamEyeROpen` `set 0.03`（绝对目标：几乎闭合）· browY×2 0.12 |
| `neutral` | 无目标（只清除） |

- 参数 ID 候选组：`eyeLSmile/eyeRSmile`（`ParamEyeLSmile` / `ParamEyeSmileL` / `PARAM_EYE_L_SMILE`）、
  `cheek`（`ParamCheek` / `PARAM_CHEEK`）、`browLY/RY`、`browLAngle/RAngle`、`browLForm/RForm`、
  `mouthForm`、`mouthOpen`（`ParamMouthOpenY`）、`eyeLOpen/ROpen`、`tearL/tearR/tear`（含 `PARAM_TEAR` 单参数）。
- 同一情绪对同一参数只写一次（如 `ParamTear` 单参数不会同时被 tearL/tearR 写两遍而放大）。

### 10.3 叠加顺序 / 自动衰减 / 无残留

```
参数基准(_applyParameters) → motion3 → 输入覆盖(口型/眨眼/视线) → **情绪(_applyEmotion)**
  → physics → 程序化待机(live2d-idle) → Core update
```

- 与官方 updater 顺序一致：`Motion → EyeBlink → Expression → Drag/look → Breath → Physics`（口型/眨眼/视线最优先）。
- **帧开始先 revert**：`_revertEmotion()` 按倒序把上一帧情绪写过的参数还原为「情绪前值」（只碰自己写过的下标），
  所以未被总线映射的参数（眉毛/泪/腮红）在自动衰减/清除/切换后也会回到基准，不残留；
  motion / physics 每帧仍能读到「含情绪」的最终值。
- 自动衰减时间线：`setEmotion('happy')` → hold 3s（`holdRemainingSec` 递减）→ 目标权重 0 → 指数淡出
  （`smoothSec=0.22`，约 1.2~1.5s 到 0）→ `current='neutral'`、`plan=null`、`decays+1`；期间权重每帧平滑。
- 参数范围兜底：写参数后 clamp 到模型自身 `minimumValues/maximumValues`；NaN 不写入。

### 10.4 测试与证据（2026-12-15）

- `test/live2d.mjs` 从 86 → **205 条断言（+119）**，新增 §6：
  9 个规范名与别名归一化（含 `shy`/`笑顔`/`照れ`/`surprise`/大小写/未知/非字符串）；
  无表情参数模型的降级（8 个非 neutral 全部不可用、不抛错）；`PARAM_CHEEK`/`PARAM_TEAR` 归一化命中；
  `.exp3` 的 `Add`/`Multiply`/`Overwrite` 与缺失参数跳过/全缺失回退；未 load 适配器降级；
  Hiyori 真模型：happy 抬高 cheek/eyeSmile/brow/mouthForm、权重 0.5 精确半幅、holdSec=0.3 自动衰减到 neutral
  且 4 个参数回基准（含未映射的 brow 无残留）、blink 闭眼 to 0.03、clearEmotion 恢复、`setExpression/resetExpression`
  不自动衰减、happy→surprised 切换不残留；hk416（夹具在场）验证 `PARAM_CHEEK`/`PARAM_TEAR`；
  临时 `model3.json` + 3 个 `.exp3`（1 个缺失）验证表达式优先、坏文件只降级、全缺失回退参数兜底。
- `test/live2d-idle.mjs` 从 688 → **715 条断言（+27）**，新增 §3.x「情绪 × 指针 lookAt」：
  指针跟手/方向/头部跟随量（同 seed 无指针对照 +2.8°）· 平滑换边不瞬移 · 松手回中但情绪保留 ·
  清情绪后腮红/笑眼回基准、视角保持回中 · 情绪+指针 60 帧 `hotAllocs=0`、不重建静态缓存、无 NaN。
- 宿主页 PC 实跑（headless Chrome + 真 Hiyori + 重建后的 `engine.bundle.js`）：**30/30 通过** ——
  `vits.setEmotion('happy')` → 0.9s 后适配器 current=happy / weight=0.98 / source=parameters、ParamCheek 抬高；
  ~4.7s 后自动回 neutral 且 ParamCheek 回基准；`shy`→blush；悬停移动 → `setIdlePointer` active、ParamEyeBallX/Y 跟手；
  移到中央回中；tap 头部 → smile(0.65)、tap 身体 → surprised(0.5)、抬手后 pointer.active=false；
  `setMood('angry')` → bus.mood=angry → 情绪 angry；mood 3s 过期 → 双方 neutral；`setMood('shy')` → blush。
- 闸门见 `docs/AVATAR_FEEL.md`（引擎 `verify-all.ps1` 23 套件全绿；App `verify-engine-bundle.ps1` PASS）。

## 11. 宿主页接线（`engine-host.html`，2026-12-15 已改）

> 约束：本轮只改 `engine-host.html` 与引擎源码 + 重建 bundle；**未改 Index.ets / EngineBridge.ets**。
> 下面是 ArkTS 侧要接入时可直接照抄的调用行（给 lead / 集成）。

### 11.1 已暴露的宿主页 API

```js
window.vits.setEmotion('happy');               // 返回 boolean（Live2D 模型接受 → true）
window.vits.setEmotion('smile', 0.65);         // 带权重；hold 默认 3000ms
window.vits.setEmotion('blush', 1, 1500);      // 自定义 holdMs；0 = 不自动衰减
window.vits.setEmotion('shy');                 // 别名 → blush；未知 → false
window.vits.clearEmotion();
window.vits.getEmotion();                      // { name, weight, until, holdMs, names, backend, adapter:{current,weight,targetWeight,holdRemainingSec,source} }

window.ZiYanHost.setEmotion('happy');          // 同上（ArkTS 经 EngineBridge 调 ZiYanHost 这一套）
window.ZiYanHost.clearEmotion();
window.ZiYanHost.getEmotion();
window.ZiYanHost.setParams({ emotion: 'sad', emotionWeight: 0.8 });   // 与 mood 并列
window.__ZIYAN_PROBE__.emotion();              // 只读探针（排障）
```

ArkTS（`EngineBridge` 既有的 `runJavaScript` 通道；**仅供参考，本轮不改 ArkTS**）：

```ts
// 情绪随对话文本 / 轻点变化：3s 自动回 neutral（宿主页 tick 负责）
this.controller.runJavaScript("window.vits.setEmotion('happy')");
// 或者走 ZiYanHost：
this.controller.runJavaScript("window.ZiYanHost.setEmotion('smile', 0.65)");
// 只要旧入口也能带出 Live2D 表情：window.vits.setMood('shy') → bus.mood=shy → blush
```

### 11.2 宿主页内部行为

- **`setMood(name)` → `bus.mood`（既有 5 词）→ 语义情绪**：`tick` 检测到 `bus.snapshot().mood` 变化时，
  在 Live2D 后端调用 `setEmotion(MOOD_TO_EMOTION[mood], 1, 0)`（`neutral/happy/sad/angry/shy→blush`）；
  不自动衰减（holdMs=0），由既有 `moodUntil(3s)` → `bus.mood='neutral'` → 清情绪，保持单一时间源。
  显式 `vits.setEmotion` 不受影响（bus.mood 不变时不会覆盖它）。
- **显式 `setEmotion`**：记录 `emotion = { name, weight, until }`，`until = now + 3000`（`EMOTION_HOLD_MS`），
  转调 `adapter.setEmotion(name, weight, { holdSec })`；`tick` 中到点 `setEmotion('neutral')`。
  PMX 后端：不转调（返回 false），状态仍记录、到点自动清，不崩；3D 表情继续走 `setExpression`。
- **tap（650ms 长按判定不变）**：`playTapMotion(zone)` 改为按部位优先动作组
  （头：TapHead→缺则 TapBody；身：TapBody→缺则 TapHead），并附轻微情绪：
  `head → setEmotion('smile', 0.65)`、`body → setEmotion('surprised', 0.5)`（3s 自动回 neutral）。
  旧逻辑「头/身都先 TapHead 再 TapBody」保留为缺组回退，`onTap(zone)` 上报不变。
- **指针 / 触摸 LookAt**：
  - `lookAtPosition(x, y)` 归一化 `nx, ny ∈ [-1,1]`（x 向右、y 向下）→ `bus.set('lookX'/'lookY', nx/ny × 0.8)`
    **并** `adapter.setIdlePointer(nx, ny)`（Live2D 程序化待机平滑趋近：attack 0.22s / release 0.9s）；
  - `pointerdown` / 捕获中的 `pointermove` 照旧跟手；**未按下的悬停移动**（桌面鼠标）也跟手（不进拖动/长按状态）；
  - `pointerup` / `pointercancel` 且无剩余手指 → `clearLookAt()`（bus 归零 + `adapter.clearIdlePointer()`）；
    还有手指则继续跟随剩下那根；`pointerleave` 且无按住 → 同上；`tick` 里 `lookUntil` 1.2s 过期也走 `clearLookAt()`；
  - 指针只影响视线/头部，不影响 `mood`/情绪/长按/拖动/捏合状态机（`test/framing` 等 App 闸门仍过）。

### 11.3 构建 / 闸门

- `_tools/build-engine.ps1` 的 `$Sources` 已包含 `anim\live2d-idle.js`、`adapters\live2d.js`、
  `anim\idle-pose.js`（本轮未新增模块文件 → 清单无需改）；已重建
  `entry/src/main/resources/rawfile/web/engine.bundle.js`（以仓库内实际文件为准）。
- 生成后可用 `_tools/build-engine.ps1 -Check` 校验产物与源码一致。
- 宿主页 inline script `node --check` 通过（语法）。
