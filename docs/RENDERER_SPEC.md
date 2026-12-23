# 官方 Cubism Web 渲染器 · 行为规格（对标实现用）

> **开源整理说明**：本文是开发期设计/实现记录的整理版，保留供参考；文中提到的 `verify-all-app.ps1`、`verify-build-flavor.ps1`、`DEVICE_QA_*` 等为开发期内部 QA / 证据，不随本仓库提供。`<local-workdir>`、`<private-cards>` 表示开发机本地目录或未分发的私有测试资产；当前可执行入口以仓库根 README 与 `_tools/` 为准。

> 状态：只读研究 + 规格产出，**不含任何产品代码改动**。
> 目的：把「原版到底怎么画」写成可逐项实现的规格，让我们（自研引擎 `src/render/webgl.js` + `src/adapters/live2d.js`）
> 按规格对标，而不是继续做现象级 patch。
>
> 每条结论后面标 `依据：` 指向具体文件 + 函数/符号；无法证实的写 **未确认（依据：…）**。

---

## 0. 基准与术语

### 0.1 两条"官方"路径：必须先选定基准

| 路径 | 组成 | 在本项目中的角色 |
|---|---|---|
| **旧路径（A/B 基准）** | `<repo>\entry\src\main\resources\rawfile\web\lib\cubism4.min.js`（Cubism 4 框架）+ PixiJS，`app.js` 调用 | **原版截图 `o1..o6.jpeg` 就是它**。凡"对标原版"一律以它为准 |
| **新路径（规格补充）** | `CubismSdkForWeb-5-r.5\Framework\src`（Cubism 5-r.5 框架） | 提供更完整的实现细节；与 4.x 的差异逐条标注 |

两者在遮罩生成上的**算法完全一致**（已逐字比对 4.x 打包产物与 5-r.5 源码），差异只在
「清屏时机 / 是否支持 offscreen / blendMode 全表 / multiply-screen color / WebGL2 buffer copy」。

> 依据：`cubism4.min.js` 中的 `setupClippingContext` 与 `Framework\src\rendering\cubismclippingmanager.ts`
> + `cubismrenderer_webgl.ts::CubismClippingManager_WebGL.setupClippingContext` 逐行比对；
> 4.x 打包产物里 `highPrecision` 字符串出现 0 次 → **旧路径根本没有高精度遮罩分支**。

### 0.2 术语

- **drawable / 艺术网格**：Core 的 `model.drawables`，索引 0..count-1。
- **遮罩组（clipping context）**：一组「遮罩源 ID 列表」相同的被遮罩 drawable 共享一个上下文
  （`findSameClip` 判定：ID 集合相同即同一组）。依据：`cubismclippingmanager.ts::findSameClip`。
- **遮罩源（mask source）**：`drawables.masks[i]` 里指向的 drawable，它的**形状**构成遮罩。
- **cell（子矩形）**：遮罩图集里分配给一个遮罩组（也可能是一个通道）的矩形区域。

### 0.3 我们代码里对应的符号（后文 §7 要对照）

| 主题 | 我们的位置 |
|---|---|
| 绘制序 | `src/adapters/live2d.js::_syncDrawSequence` / `_planFrame` |
| 遮罩列表 | `src/adapters/live2d.js::_buildMaskList` |
| 遮罩 pass | `src/render/webgl.js::_drawMaskedRunOffscreen` / `_drawMaskedRunNoReuse` / `_drawMaskedRunBody` |
| 遮罩 shader | `src/render/webgl.js::maskFragmentShaderSource` |
| 混合 | `src/render/webgl.js::_applyBlend` + `BLEND` / `resolveBlendId` |
| 透明度 | `src/adapters/live2d.js::_planFrame`（`effOpacity`） → `webgl.js::submitMesh`（`a_alpha` 顶点属性） |
| 纹理 | `src/render/webgl.js::registerTexture` / `_applyInitialState` |
| 视口 | `src/adapters/live2d.js::_computeView` / `_writeNdcPositions` |

---

## 1. 绘制顺序

> **适用范围**：本规格描述的是 **2D 合成器**（Live2D / spine / image / inochi）的绘制顺序 ——
> 它靠**提交顺序（画家顺序）**表达前后，`renderOrders` 就是唯一真相源，不允许被重新排序。
> **3D 后端（PMX / glTF）不走这条**：它们用 WebGL 的**真深度缓冲**（`DEPTH_TEST + LESS` + 逐顶点
> NDC z）决定前后，渲染器把 2D 与 3D 分成互不干扰的两条路径（3D 相关实现与证据见
> `docs/PMX_RUNTIME.md` §5.6、`docs/WEBGL_RENDERER.md` §3.7）。换句话说：本文件的所有顺序规则
> **对 2D 一字节都不许变**，3D 则完全不依赖它。

### 1.1 `renderOrders` 的语义：它是**排名（rank）**，不是绘制值

`model.getRenderOrders()` 返回 `renderOrders[i]`，语义是「drawable `i` 的绘制序号」，
取值范围 `0..(drawableCount+offscreenCount-1)`，**越小越先画**。

官方排序实现（一次 O(n) 桶排序，不做比较排序）：

```
// 依据：cubismrenderer_webgl.ts::CubismRenderer_WebGL.drawObjectLoop (L896-937)
total = drawableCount + offscreenCount
for i in 0..total-1:
    rank = renderOrders[i]
    if i < drawableCount:  sortedIndex[rank] = i            ; sortedType[rank] = DRAWABLE
    else:                  sortedIndex[rank] = i - drawableCount ; sortedType[rank] = OFFSCREEN
for r in 0..total-1: renderObject(sortedIndex[r], sortedType[r])
```

注意：
- 数组是**按 rank 反查**填的，**rank 可能不连续/重复**（模型里 rank 由 Core 保证唯一，但代码不校验）。
- drawable 与 offscreen **混在同一个 rank 空间**里排序（`getRenderOrders()` 返回的是 Core 合并后的全量
  数组）。依据：`cubismmodel.ts::getRenderOrders` → `this._model.getRenderOrders()`；`drawObjectLoop` 用
  `renderOrder[i]` 同时索引两类对象。

### 1.2 可见性判定

绘制单个 drawable 的第一道闸：

```
// 依据：cubismrenderer_webgl.ts::drawDrawable (L970-974)
if (!model.getDrawableDynamicFlagIsVisible(i)) return;   // 直接 return，连遮罩都不算
```

`getDrawableDynamicFlagIsVisible` = `Core.Utils.hasIsVisibleBit(dynamicFlags[i])` = **bit0**。
依据：`cubismmodel.ts::getDrawableDynamicFlagIsVisible`（L1341-1344）；
`live2dcubismcore.js` 中 `Utils.hasIsVisibleBit` 实现为 `bitfield & (1<<0)`。

> ⚠️ **精确位表（已从 Core JS 反查，可直接实现）**
> - `constantFlags`（静态）：bit0 = Additive，bit1 = Multiplicative，bit2 = DoubleSided，bit3 = InvertedMask
> - `dynamicFlags`（每帧）：bit0 = IsVisible，bit1 = VisibilityDidChange，bit2 = OpacityDidChange，
>   bit3 = DrawOrderDidChange，bit4 = RenderOrderDidChange，bit5 = VertexPositionsDidChange，
>   bit6 = BlendColorDidChange
>
> 依据：`Core\live2dcubismcore.js` 里 `Utils.has*Bit` 的 `(1 << n)` 常量。
> 交叉验证：`<local-workdir>/_scratch\xya-drawables.json` 中 22 个非 0 blend 的 drawable，其 `cflags`
> 恰好是 `5`（bit0+bit2，加算）或 `6`（bit1+bit2，乘算），全部带 bit2（双面）。

官方**没有**在渲染时检查 `opacity == 0` 就跳过：它照样调用 draw（只是 `u_baseColor.a = 0`）。
是否跳过属于性能选择，不影响像素结果。

### 1.3 offscreen 的收尾

主循环结束后，若还有"未提交"的 offscreen，逐级向父 offscreen 传播（每传播一次就把当前 offscreen
合成到父级）。依据：`drawObjectLoop` 末尾的 `while (this._currentOffscreen != null) submitDrawToParentOffscreen(...)`。
**我们目前没有 offscreen 概念**（`live2d.js::_planFrame` 里 `index < 0` 计数为 `offscreenSkips` 并跳过）。

### 1.4 我们的现状与差异

| 项 | 官方 | 我们 | 结论 |
|---|---|---|---|
| rank 语义 | `sorted[rank] = index` | `seq[rank] = index`（`_syncDrawSequence`） | ✅ 一致 |
| 排序稳定性/缓存 | 每帧线性重建（容量预分配） | 签名比较，变化才重建 | ✅ 等价且更省 |
| offscreen | 参与同一 rank 空间并渲染 | 直接跳过 | ❌ 见 §7-#8 |
| 可见性 | 只查 bit0 | 只查 bit0（`hasIsVisibleBit`） | ✅ 一致 |
| 剔除 | 无视口剔除（只 CULL_FACE） | 额外做 NDC 包围盒剔除 | ⚠️ 属于优化，但**遮罩源被剔除会导致遮罩形状缺失**（见 §2.10） |
| 透明度=0 | 照画 | `effOpacity <= 0.002` 直接跳过 | ⚠️ 副作用见 §4.2 |

---

## 2. 遮罩（ClippingManager）— 全篇最重要的一章

### 2.0 两套实现，默认是哪套

| 实现 | 触发条件 | 遮罩缓冲 | 每帧重画次数 |
|---|---|---|---|
| **图集式（默认）** `setupClippingContext` | `isUsingHighPrecisionMask()==false`（**默认值**） | 每 buffer 一张 `256×256`（默认），RGBA8 | 每帧 **1 次**（整张图集） |
| 高精度式 `setupMatrixForHighPrecision` + `drawDrawable` | `useHighPrecisionMask(true)`；或 `model.isBlendModeEnabled()` 强制打开 | 同一张 256²（**尺寸不变**） | 每个被遮罩 drawable **前**重画一次 |

依据：`cubismrenderer.ts::CubismRenderer` 构造函数把 `_useHighPrecisionMask = false`（L247）；
`initialize()` 里 `if (model.isBlendModeEnabled()) this.useHighPrecisionMask(true)`（L43-53）；
`cubismrenderer_webgl.ts::doDrawModel` 用 `isUsingHighPrecisionMask()` 二选一（L826-839）。
**旧路径（4.x）打包产物里没有 highPrecision 分支** → 原版截图 100% 走图集式。

> 对 XYA 模型（155 drawable / 38 个带遮罩 / 20 个 multiplicative）：Core 6 的 `blendModes` 非空
> 会令 `isBlendModeEnabled()` 为 true 吗？**未确认**。`cubismmodel.ts::isBlendModeEnabled` 读的是
> Core 是否提供 blendModes 字段（Cubism 5.3+ 模型才有）。XYA 是 4.x 模型（`blendModes` 非空是 Core 6
> 的默认行为）—— 依据：`<local-workdir>/_scratch\xya-drawables.json` 里 `blend` 字段有 0/1/2 三种且与 `cflags` 位一致，
> 说明它等价于老的 additive/multiplicative 位，而非 5.3 的 colorBlend 全表。**结论：按图集式对标。**

### 2.1 遮罩缓冲：尺寸、创建、清屏颜色（最容易搞错的一点）

```
// 依据：cubismclippingmanager.ts 构造函数 L41  _clippingMaskBufferSize = 256
//      cubismrenderer_webgl.ts::startUp L1657-1670  按 getRenderTextureCount() 建 _drawableMasks[i]
//      cubismrendertarget_webgl.ts::createRenderTarget L115-181
maskRT = RGBA8, 尺寸 = getClippingMaskBufferSize()²  (默认 256×256)
         WRAP  = CLAMP_TO_EDGE
         FILTER= LINEAR / LINEAR          // 唯一一处"软边"来源
```

**清屏颜色是纯白 `(1,1,1,1)`，不是透明黑**：

```
// 依据：cubismrenderer_webgl.ts L219-222（5.x）/ cubism4.min.js setupClippingContext
gl.clearColor(1.0, 1.0, 1.0, 1.0);
gl.clear(gl.COLOR_BUFFER_BIT);
```

原因写在源码注释里（`cubismclippingmanager` 与 renderer 两处都有）：
> 「(仮仕様) 1 が無効（描かれない）領域、0 が有効（描かれる）領域」

即：**缓冲里存的是"未被覆盖度" `1 - coverage`**。采样时必须再取 `1 - texel`。
这就是 shader 里 `clipMask = (1.0 - texture2D(...)) * u_channelFlag` 的来历。

> 💡 这是一个**语义级**差异：我们清 0 并直接采样（`webgl.js::maskFragmentShaderSource` 里
> `float pos = clamp(m.r + m.g + m.b, 0.0, 1.0)`）。数学上两者可互换，但**必须全链路一致**：
> 清屏、写入混合方程、采样公式三者只能配套改。我们的实现是自洽的（§2.10），
> 所以这不是"bug"，而是**无法与官方逐帧逐像素对齐的偏差**（见 §7-#3）。

### 2.2 遮罩源的写入：覆盖度 = 遮罩源自己的**贴图 alpha**

```
// 依据：Framework\Shaders\WebGL\fragshadersrcsetupmask.frag （全文 25 行，4.x 打包产物中同款）
//       cubismshader_webgl.ts::setupShaderProgramForMask L835-957
isInside = step(rect.x, x/w) * step(rect.y, y/w) * step(x/w, rect.z) * step(y/w, rect.w)
gl_FragColor = u_channelFlag * texture2D(s_texture0, v_texCoord).a * isInside
```

其中：
- `v_myPos = u_clipMatrix * a_position`（`vertshadersrcsetupmask.vert`），`x/w,y/w` 即 NDC；
- `u_baseColor = (2*L.x-1, 2*L.y-1, 2*L.right-1, 2*L.bottom-1)`，`L = _layoutBounds`
  （`cubismshader_webgl.ts` L923-932）→ **cell 的 NDC 矩形**，用来把绘制硬裁在本 cell 内；
- `u_channelFlag` 取 `_channelColors[_layoutChannelIndex]`，四值分别 `(1,0,0,0) (0,1,0,0) (0,0,1,0) (0,0,0,1)`
  （`cubismclippingmanager.ts` L53-58）。

写入的混合方程：

```
// 依据：cubismshader_webgl.ts L934-938
blendFuncSeparate(ZERO, ONE_MINUS_SRC_COLOR,  ZERO, ONE_MINUS_SRC_ALPHA)
```

即 `dst = dst * (1 - src)`。因为初值是 1，一个 cell 内经过 k 个遮罩源后：

```
dst.channel = Π (1 - a_k)        // a_k = 第 k 个源在该像素的 texture-alpha * isInside
```

**由此得到三条铁律：**

1. **覆盖度来自贴图 alpha，不来自网格剪影**。
   遮罩源网格里"贴图透明"的区域**不构成遮罩**。这是官方与"用三角形覆盖面积当遮罩"最本质的区别。
2. **遮罩源不使用自己的 opacity，也不使用 multiply/screen color**。
   setup-mask shader 没有 `u_baseColor.g` 以外的颜色输入，也没有 drawable opacity。
   → 一个 opacity=0 的"纯遮罩用"艺术网格，其遮罩**仍然完全生效**。
3. **`isInside` 会把遮罩硬裁在 cell 内**。若某遮罩源的形状超出「该组所有被遮罩 drawable 的包围盒 +
   5% margin」，超出的部分**会被切掉**（官方已知瑕疵，见 §2.5）。

### 2.3 通道与 cell 的分配（`setupLayoutBounds`）

官方把「最多 36 个遮罩组」塞进 **一张** 256² 纹理的 RGBA 四个通道里，每个通道内部再按 1/2/4/9 宫格切分。
规则（`cubismclippingmanager.ts::setupLayoutBounds` L656-834）：

```
maxCount = (renderTextureCount<=1) ? 36 : 32*renderTextureCount
if usingClipCount<=0 or > maxCount:            // 超限兜底：全部塞进 channel 0、整张图
   每个 context: channel=0, bounds=(0,0,1,1), buffer=0; return

layoutCountMaxValue = (renderTextureCount<=1) ? 9 : 8
countPerSheet = ceil(usingClipCount / renderTextureCount)
divCount      = floor(countPerSheet / 4)       // 每通道基础个数
modCount      = countPerSheet % 4              // 前 modCount 个通道各 +1

for rtIndex in 0..renderTextureCount-1:
  for channel in 0..3:                          // 0:R 1:G 2:B 3:A
    layoutCount = divCount + (channel < modCount ? 1 : 0)   // ± reduce 修正
    if   layoutCount == 0: 不使用
    elif layoutCount == 1: bounds=(0,0,1,1)              // 整通道
    elif layoutCount == 2: 左右 0.5 切，bounds=(i*0.5,0,0.5,1)
    elif layoutCount <= 4: 2×2，   bounds=( (i%2)*0.5, floor(i/2)*0.5, 0.5, 0.5 )
    elif layoutCount <= 9: 3×3，   bounds=( (i%3)/3, floor(i/3)/3, 1/3, 1/3 )
    else: 报错 + 兜底 (0,0,1,1)
```

要点：
- **一个遮罩组只占一个通道**（`_layoutChannelIndex`），不是"多遮罩源各占一通道"。
  多遮罩源是在**同一通道**里连乘叠加的（§2.4）。
- 只有 `usingClipCount<=4` 时，每组才能拿到整通道（256² 全尺寸）；`5..8` 组时降到 2 分/4 分；
  `9..36` 组时每组只有 85×85 的 cell。**XYA 有 15~20 个遮罩组** → 落在 3×3 档，
  即**每个遮罩组的有效分辨率约 85×85**，远小于屏幕。**原版的遮罩边缘天生是"低分辨率 + 双线性放大"的软边**。
- 官方**每帧只清一次整张图集**（图集式），然后在同一帧内画完所有组。

### 2.4 并集还是交集？——**并集（软 OR）**

由 §2.2 的连乘式直接推出：

```
coverage(p) = 1 - Π_k (1 - a_k(p))
maskVal(p)  = 1 - texel(p) = coverage(p)            // 单通道
```

shader 侧写法（逐字）：

```glsl
// 依据：Framework\Shaders\WebGL\fragshadersrcmaskpremultipliedalpha.frag L25-28
vec4 clipMask = (1.0 - texture2D(s_texture1, v_clipPos.xy / v_clipPos.w)) * u_channelFlag;
float maskVal = clipMask.r + clipMask.g + clipMask.b + clipMask.a;
col_formask = col_formask * maskVal;
```

**逐字公式**：

```
maskVal = (1 - maskTex.r)*flag.r + (1 - maskTex.g)*flag.g
        + (1 - maskTex.b)*flag.b + (1 - maskTex.a)*flag.a
```

由于 `flag` 只有一个分量是 1（其余 0），求和等价于"取出本组那一通道"。
→ **`r+g+b+a` 的求和不是为了做三通道并集，而是为了"不知道是哪一通道时也能取到那一个"**。
这一点极易误读（我们 `webgl.js` 的注释里就有"通道相加（并集）"的说法，见 §2.10）。

**多遮罩源 = 并集**（任一源覆盖即可见），不是交集。
若两个源 a1=a2=1（硬覆盖），coverage = 1；若边缘 a=0.5/0.5，coverage = 0.75（比任一源更"实"）。
这与"交集"（min）在语义上完全不同。

### 2.5 遮罩组包围盒与 5% margin（决定"遮罩会不会被切"）

```
// 依据：cubismclippingmanager.ts::calcClippedDrawableTotalBounds L841-933
//      + cubismrenderer_webgl.ts L149-200（图集式）
allClippedDrawRect = ∪ (每个"被本组遮罩的 drawable"当前顶点包围盒)     // 模型坐标
tmpBounds = allClippedDrawRect.expand(0.05*w, 0.05*h)
scaleX = layoutBounds.width  / tmpBounds.width
scaleY = layoutBounds.height / tmpBounds.height
_matrixForMask = (模型 → NDC)    上面 §2.2 的 isInside 用它裁
_matrixForDraw = (模型 → UV)     各被遮罩 drawable 采样遮罩图集用它
```

⚠️ 三个**官方自有瑕疵**（我们不该"修好"，否则 A/B 对不上）：
1. `allClippedDrawRect` 只统计被遮罩 drawable 的包围盒，**不统计遮罩源自己的包围盒**。
   若遮罩源比被遮罩者大，超出的部分被 `isInside` 硬切。
2. 可见性不参与包围盒计算（`drawDrawable` 里才判 `IsVisible`）。
   被隐藏的 drawable 仍会把 `allClippedDrawRect` 撑大 → cell 被稀释 → 遮罩精度下降。
3. `calcClippedDrawableTotalBounds` 里 `_isUsing` 的赋值**写在 for 循环体内**（L917-931），
   当被裁列表为空时不会复位（只在函数尾部...实际没有尾部赋值）→ **未确认**它对"空组"的实际行为。
   依据：源码 L856-932 的结构，赋值确实在循环内。

### 2.6 反向遮罩：它属于**被遮罩者**，不属于遮罩源

```
// 依据：cubismshader_webgl.ts::setupShaderProgramForDrawable L255-258、L449-454
masked       = renderer.getClippingContextBufferForDrawable() != null
invertedMask = model.getDrawableInvertedMaskBit(index)    // ← index = 正在画的这个 drawable
offset       = masked ? (invertedMask ? 2 : 1) : 0
shaderSet    = NormalPremultipliedAlpha + offset          // +2 = inverted 变体
```

- 4.x 用**两套独立 shader**（`zt` = inverted 版）；5.x 用 `u_invertMaskFlag` uniform。
  两者公式：
  - 正：`col *= maskVal`
  - 反：`col *= (1.0 - maskVal)`
- `getDrawableInvertedMaskBit` = `Core.Utils.hasIsInvertedMaskBit(constantFlags[i])` = **constantFlags bit3**。
- **遮罩缓冲的构建过程与 inverted 完全无关**：遮罩照常写进通道、照常相加。

> ⚠️ 我们不认这个语义：`live2d.js::_buildMaskList` L2868 是从**遮罩源**的 `constantFlags[source]`
> 读 bit3。官方的 bit 在**被遮罩 drawable**身上。XYA 模型没有任何 drawable 置 bit3
> （`xya-drawables.json` 里 `cflags` 只有 4/5/6）→ **本模型不触发**，但这是明确的语义错误（§7-#6）。

### 2.7 被遮罩 drawable 的绘制 pass（何时切 FBO）

**图集式（默认）**：

```
doDrawModel():
  preDraw()                                  // 关 scissor/stencil/depth，开 blend
  if drawableClippingManager:
      preDraw()
      [确保 _drawableMasks[i] 尺寸 == bufferSize，否则重建]
      setupClippingContext(...)  ────────────┐  // 内部：viewport(0,0,256,256)
                                             │  //      bindFramebuffer(maskRT)
                                             │  //      clear(1,1,1,1)
                                             │  //      画所有遮罩源
                                             │  //      viewport 复原；bind 回 lastFbo
  preDraw()                                  │
  drawObjectLoop(lastFbo)  ← 全部画在主 FBO   ┘
```

- 切 FBO 的地方只有遮罩生成；**本体始终画在主帧缓冲**。
- 图集式下「被遮罩 drawable 绘制」= 普通 draw，只是 `_clippingContextBufferForDraw` 非空 →
  选 masked shader、绑 `TEXTURE1 = maskRT`、传 `_matrixForDraw` + `u_channelFlag`。
  依据：`cubismshader_webgl.ts::setupShaderProgramForDrawable` L415-455。
- **高精度式**则相反：在 `drawDrawable()` 内部，每个被遮罩 drawable **之前**重画一次它自己的遮罩：
  `viewport(0,0,256,256)` → `bindFramebuffer(maskRT)` → `clear(1,1,1,1)` → 画该组的遮罩源 →
  `endDraw()` → viewport 复原 → `preDraw()`。依据：`cubismrenderer_webgl.ts::drawDrawable` L988-1052。
  高精度式的 `_matrixForDraw` 还要 **额外乘 `mvp^-1`**（因为遮罩 RT 与主 FBO 尺寸/坐标系不同，
  需要让 UV 在屏幕空间对齐）。依据：`cubismclippingmanager.ts::setupMatrixForOffscreenHighPrecision` L446-449。

### 2.8 同一 drawable 多个遮罩 / 遮罩源自身也被遮罩

- **同一 drawable 多个遮罩源** → 同一组、同一通道、连乘 → **并集**（§2.4）。这是 Cubism 编辑器的定义：
  给一个艺术网格挂多个裁剪遮罩 = 取所有遮罩形状的并集。
- **遮罩源自身也被遮罩（嵌套）** → **官方不递归**。
  `setupShaderProgramForMask` 里**完全没有** `s_texture1` / `u_channelFlag` 的遮罩采样；
  `drawMeshWebGL` 里 `isGeneratingMask()` 分支直接走 mask shader。
  依据：`cubismshader_webgl.ts::setupShaderProgramForMask` 全文（L835-957）无 mask 采样；
  `cubismrenderer_webgl.ts::drawMeshWebGL` L1078-1086。
  → 即使遮罩源 drawable 自己有 `masks[]`，生成遮罩时也**按它的完整形状**画，不带任何裁剪。
- 遮罩源**可以同时**是普通可见 drawable（既要被画出来、又要当遮罩）：两个 pass 互不影响。

### 2.9 "顶点没变就跳过重画遮罩" —— 一个需要小心对待的官方分支

```
// 依据：cubismclippingmanager.ts L203-211（5.x）/ cubism4.min.js setupClippingContext
if (!model.getDrawableDynamicFlagVertexPositionsDidChange(clipDrawIndex)) continue;
```

配合"图集每帧清成白"，这条分支理论上会导致：**只要清过屏，未重画的遮罩组就变成全白 → 该组被遮罩的
drawable 整块消失**。

而 `CubismModel.update()` 是 `this._model.update(); this._model.drawables.resetDynamicFlags();`
（`cubismmodel.ts` L196-201，4.x 打包产物同款），即 **update 之后立刻把 dynamicFlags 清零**。
→ 绘制期 `bit5` 理应全为 0 → 所有遮罩源都被 `continue` 跳过 → 遮罩全白 → 遮罩对象全消失。

**这与实测矛盾**（原版截图 `o1..o6.jpeg` 里眼/嘴的遮罩正常），说明上述某一步的理解不完整。
**未确认（依据：`cubismmodel.ts` L196-201 与 `cubismclippingmanager.ts` L203-211 的组合语义，
以及 `resetDynamicFlags` 在 wasm 内的真实行为无法静态读出）。**

下面两条是实测可判定的候选解释，任选其一即可判定（见 §8 判据 T-2.9）：
- (a) `resetDynamicFlags()` 实际是把"变更位"**置位**成"需要重画"，不是清零；
- (b) 绘制发生在 `update()` 之前 / 另一条调用路径（pixi 封装里 `_model.update()` 与 `drawModel()` 的
  先后与官方 demo 不同）。

> **实现建议：不复刻这条分支。** 我们每帧无条件重画遮罩源（`webgl.js` 现在就是这样），
> 在正确性上只会更安全；代价是每帧多几个 drawElements。把它记为"官方行为的未确认点"。

### 2.10 我们的遮罩实现 vs 官方（逐项）

> 2026-12-12 第二轮：`maskMode='offscreen'` 已按 §2.1~§2.5 **重写成 256² 图集 cell 版**
> （实现与实测见附录 C.2/C.4）。下表是重写后的逐项对照；**默认仍是 `stencil`**（理由见 C.1/C.4/C.5.8）。
> **2026-12-14 更正（附录 C.5）**：「适配器没传遮罩贴图」不成立 —— 贴图一直在传、覆盖度确实取自
> 源贴图 alpha；上轮看不出差别的根因是台架 sink 没转发 `setMaskMode`。无贴图源的兜底已改成
> 「白纹理剪影 + `maskNoTexture` 计数」（原先整段跳过 ⇒ 被遮罩图层整块消失）。

| 维度 | 官方（4.x 旧路径 = 基准） | 我们（`webgl.js` offscreen 模式，图集版） | 判定 |
|---|---|---|---|
| 缓冲尺寸 | 256×256（每组 cell 256² / 128² / 85² 视组数） | **256×256 RGBA8**（`MASK_ATLAS_SIZE`），与画布尺寸无关 | ✅ 一致 |
| 缓冲数量 | 1 张（`renderTextureCount=1`），全模型共用 | 1 张，全模型共用 | ✅ |
| 清屏 | 每帧**一次**，整张清成 **白(1,1,1,1)** | 每帧**一次**，整张清成 **白(1,1,1,1)**（`blendFuncSeparate` 的语义前提） | ✅ 一致 |
| 覆盖度来源 | 遮罩源**贴图 alpha** × isInside | 源贴图 alpha × isInside（`maskSourceFragmentShaderSource`）。适配器**一直在传** `mask[i].texture`（`_gpuMaskLists[m].texture`），覆盖度确实取自贴图 alpha（C.5.3 实测：xya alpha 版比剪影版少覆盖 7.1% 图集纹理元）；**没有可用贴图的源**退回 1×1 白纹理 = 网格剪影并计 `stats.maskNoTexture`（C.5.5） | ✅ 已接通（无贴图源按剪影降级且可观测） |
| 通道 / cell | 一组一通道；通道内 1/2/4/9 宫格（`setupLayoutBounds`） | 同左：`_buildMaskAtlas` 按官方算法分配（1→整通道 / 2→左右半 / 3~4→2×2 / 5~9→3×3 / ≤36 组） | ✅ 一致 |
| 写入混合 | `ZERO, ONE_MINUS_SRC_COLOR`（连乘 `1-a`） | `ZERO, ONE_MINUS_SRC_COLOR`（+ alpha 通道 `ZERO, ONE_MINUS_SRC_ALPHA`） | ✅ 一致 |
| 采样公式 | `Σ (1-tex)·flag` | `1 - dot(tex, u_channelFlag)`（数学等价，少 3 次加法） | ✅ 等价 |
| 反向遮罩 | 被遮罩者的 constantFlags bit3 → inverted shader | 被遮罩者 bit3 → `u_invertMask` → `1-maskVal`；**源反向**（负索引/源 bit3）图集表达不了 → 该段单独退回 stencil 并计数 | ✅ 语义一致（源反向走降级） |
| 组隔离 | cell + `isInside` 硬裁 + 5% margin + 每帧全清 | 同左：`matrixForMask`（源 → cell NDC + isInside）+ `matrixForDraw`（本体 → cell UV）+ 组包围盒 5% margin | ✅ 一致 |
| 遮罩源被剔除 | 不受可见性/包围盒剔除影响 | 遮罩源顶点走 NDC 缓冲，本体被剔除不影响遮罩源（`_gpuMaskStamp` 兜住同帧性） | ✅ 已处理 |
| 嵌套遮罩 | 不递归 | 不递归 | ✅ |
| 每个带遮罩 run 的 pass 数 | 1 次全帧（图集式） | **1 次全帧**：唯一遮罩组各画一次源（XYA 34 段 → 7 组 → 1 次整张 clear + 9 次源 draw） | ✅ 一致 |

**必须记住的两条结论：**
1. 官方「`clipMask.r+g+b+a` 求和」≠「多通道并集」。它只是"我只开了一个通道，求和就把那一个取出来"。
   真正的并集发生在**同一通道的连乘** `1-Π(1-a)` 上。
2. 官方遮罩的覆盖度**只认贴图 alpha**。任何"用三角形面积当遮罩"的做法都会**系统性过覆盖**。
   图集版把这条链路实现了，适配器也一直把遮罩源的贴图交过来；**只有「源没有可用贴图」时**
   才退回 1×1 白纹理剪影（计 `stats.maskNoTexture`）—— 那是降级不是常规路径（C.5.5）。

---

## 3. 混合模式

### 3.1 两代映射：`constantFlags` 位 vs `blendModes`

| 代 | 数据来源 | 语义 |
|---|---|---|
| Cubism ≤5.2（**旧路径就是这代**） | `constantFlags` bit0/bit1 | 只有 Normal / Additive / Multiplicative 三种 |
| Cubism 5.3+ | `drawables.blendModes`，`(alphaBlend<<8) \| colorBlend` | colorBlend 18 种 × alphaBlend 5 种 |

`cubismmodel.ts::getDrawableBlendMode`（4.x 语义）：`bit0 → Additive`，`bit1 → Multiplicative`，否则 Normal。
5.x 的 `getDrawableColorBlend/getDrawableAlphaBlend` 读 `blendModes`。

**Core 的数值表（已从 `live2dcubismcore.js` 反查，可直接实现）**：

```
ColorBlend: Normal=0, AddCompatible=1, MultiplyCompatible=2, Add=3, AddGlow=4,
            Darken=5, Multiply=6, ColorBurn=7, LinearBurn=8, Lighten=9, Screen=10,
            ColorDodge=11, Overlay=12, SoftLight=13, HardLight=14, LinearLight=15,
            Hue=16, Color=17            (-1 = None)
AlphaBlend: Over=0, Atop=1, Out=2, ConjointOver=3, DisjointOver=4   (-1 = None)
```
依据：`Core\live2dcubismcore.js` L218-262。

> ⚠️ 常见误解："0=normal, 1=add, 2=multiply, 3=screen"。
> 实际 **3 = ColorBlend_Add（不是 screen）**，**10 才是 Screen**。
> 我们 `webgl.js::resolveBlendId` 的注释写着 `3 = screen`，`_applyBlend` 把 3 映射成
> `ONE/ONE_MINUS_SRC_COLOR` —— 语义错位（§7-#7）。

### 3.2 `glBlendFuncSeparate` 映射表（官方，预乘 alpha 约定下）

| 模式 | srcRGB | dstRGB | srcA | dstA | 公式（预乘源 S=Cs·Sa） |
|---|---|---|---|---|---|
| **Normal** | ONE | ONE_MINUS_SRC_ALPHA | ONE | ONE_MINUS_SRC_ALPHA | `Cs·Sa + Cd·(1-Sa)` |
| **Additive** | ONE | ONE | **ZERO** | **ONE** | `Cs·Sa + Cd`；**alpha 不变** |
| **Multiplicative** | **DST_COLOR** | ONE_MINUS_SRC_ALPHA | **ZERO** | **ONE** | `Cd·Cs·Sa + Cd·(1-Sa)`；Sa=1 时精确 `Cd·Cs` |
| 5.3 全表（非兼容模式） | ONE | ZERO | ONE | ZERO | 由 shader 自己完成合成 + `copyBuffer` 取底图 |

依据：`cubismshader_webgl.ts::setupShaderProgramForDrawable` L340-374（4.x 同款）；
5.3 分支 L311-336（`srcColor=ONE, dstColor=ZERO` + `CubismRenderTarget_WebGL.copyBuffer` 预拷帧缓冲）。

**关键细节：官方用 `blendFuncSeparate`，alpha 通道单独指定。**
Additive/Multiplicative 的 `srcA=ZERO, dstA=ONE` 意味着**不改变目标 alpha**。
我们 `webgl.js::_applyBlend` 用的是 `blendFunc`（RGB 与 A 同一组因子）→ 加算/乘算时 alpha 会累加，
在"画布带 alpha 合成到页面"的场景下会让画面偏实/偏亮。

### 3.3 预乘 alpha 约定（**强制**，不是可选）

```
// 依据：cubismshader_webgl.ts L235-237
if (!renderer.isPremultipliedAlpha()) CubismLogError('NoPremultipliedAlpha is not allowed');
```

- demo 固定 `usePremultiply = true`（`lappmodel.ts` L533-534、L572）。
- 纹理上传：`pixelStorei(UNPACK_PREMULTIPLY_ALPHA_WEBGL, 1)`（`lapptexturemanager.ts` L96-103）。
- `getModelColorWithOpacity`：`a *= opacity; r*=a; g*=a; b*=a`（`cubismrenderer.ts` L128-137）。
- shader：`texColor * u_baseColor`，两侧都是预乘（`fragshadersrcpremultipliedalpha.frag`）。
- 于是 `u_baseColor = (o, o, o, o)` 时：`out.rgb = tex.rgb·o`，`out.a = tex.a·o` —— **颜色也被 opacity 乘**，
  这正是预乘不变式。

我们的实现：`_applyInitialState` 里设了 `UNPACK_FLIP_Y_WEBGL` 与 `UNPACK_PREMULTIPLY_ALPHA_WEBGL` 都为 true，
fragment 里 `vec4(texel.rgb*v_alpha, texel.a*v_alpha)` → **等价** ✅。
唯一风险：这是**全局 GL 状态**，任何第三方（Pixi 共存、截图、其它上传路径）改了 `pixelStorei` 就会静默错色；
且裸 RGBA 上传（`registerTexture` 的 `source.data` 分支）不受该 flag 影响，需调用方自己预乘（代码注释已说明）。

### 3.4 我们的偏差（结论）

1. 缺 `blendFuncSeparate` → 加算/乘算的 alpha 通道错（§7-#4）。
2. `colorBlend` 只认 1 和 2，其余（Screen/Overlay/SoftLight/…）静默退化成 Normal
   （`live2d.js` L3200-3201）。XYA 只有 0/2 → 本模型不触发。
3. `alphaBlend` **完全未实现**（`(alpha<<8)|color` 的上半字节被丢弃）→ 若模型用了 Atop/Out 变形就全错。
4. 混合模式编号语义错位（3 被当成 screen）。

---

## 4. 透明度与颜色

### 4.1 组合公式（逐字）

```glsl
// 依据：Framework\Shaders\WebGL\fragshadersrcpremultipliedalpha.frag
vec4 texColor = texture2D(s_texture0, v_texCoord);
texColor.rgb = texColor.rgb * u_multiplyColor.rgb;
texColor.rgb = (texColor.rgb + u_screenColor.rgb * texColor.a) - (texColor.rgb * u_screenColor.rgb);
vec4 color = texColor * u_baseColor;
gl_FragColor = vec4(color.rgb, color.a);
```

各因子来源：

| uniform | 官方取值 | 依据 |
|---|---|---|
| `u_baseColor` | `getModelColorWithOpacity(drawableOpacity)`；**blendMode 模式下退化为 `(o,o,o,o)`** | `cubismshader_webgl.ts` L473-488 |
| `u_multiplyColor` | `drawables.multiplyColors[i]`（默认 1,1,1,1） | `cubismmodel.ts::getDrawableMultiplyColor` L1118 |
| `u_screenColor` | `drawables.screenColors[i]`（默认 0,0,0,0） | 同上 L1141 |

- **顶点色 / 每顶点 alpha：不存在。** 不透明度是**每个 drawable 一个 uniform**。
  我们没有 per-drawable uniform，而是把 opacity 写进 `a_alpha` 顶点属性（等值填充），数学等价 ✅（代价：换 opacity 要重传 alpha 流）。
- 4.x（旧路径）**没有** multiply/screen 两个 uniform —— `u_multiplyColor`/`u_screenColor` 是 5.x 新增。
  → **对标旧路径时，这两个特性不实现才是对的**。

### 4.2 `drawable opacity` 与 `part opacity` 的真实关系（**重要**）

官方渲染路径里**从不出现 part opacity**：`cubismshader_webgl.ts` / `cubismrenderer_webgl.ts` 全文没有
`getPartOpacityByIndex` 的调用；`u_baseColor` 只用 `getDrawableOpacity`。

那 part opacity 是怎么起作用的？**由 Core 在 `update()` 里烘焙进 `drawables.opacities`**：

- `csmGetPartOpacities` 写入后，`csmUpdateModel` 会把 part opacity 乘进该 part 下所有 drawable 的 opacity，
  并沿父 part 链传播。依据（外部文档）：
  [NativeCoreAPIReference_jp_r8](https://docs.live2d.com/wp-content/uploads/2021/02/NativeCoreAPIReference_jp_r8.pdf)
  「親パーツへの不透明度操作は子の不透明度へも適用されます」；
  [Purism Core API](https://github.com/sakuramotion/purismcore/blob/1069334965522df5d0b791e97f01e26b19c45456/docs/API.md)
  「Part opacity multiplies into all drawables in that part. Child part opacity is multiplied by parent opacity during the update.」
- 反向证据（框架侧）：`CubismPose` 只写 `setPartOpacityByIndex` 来实现"部件互换淡入淡出"，
  若 Core 不烘焙，pose 的淡入淡出在画面上就完全不可见。

**结论：`drawables.opacities[i]` 已经是「art mesh opacity × 父 part 链 opacity」。**

> ❌ 我们当前：`live2d.js::_planFrame` L3010-3012
> ```js
> const partOpacity = ... partOpacities[parentPart] ...;
> const effOpacity = clamp01(opacities[index] * partOpacity);
> ```
> **这是第二次乘**，结果 ≈ `o²`。只有 part opacity ∈ {0,1}（pose 硬切换）时无感；
> **一旦 part opacity 取中间值（眨眼/表情过渡、pose 淡入淡出过程），所有相关图层会明显偏透明**。
>
> 标注：**未完全确认**（无法静态反编译 wasm 验证；依据为 3 条间接证据 + 框架零调用）。
> §8 判据 **T-4.2** 给出 10 分钟的实测确认方法 —— **在改代码前必须先跑这条判据**。

### 4.3 我们的偏差

| 项 | 官方 | 我们 |
|---|---|---|
| opacity 传递 | per-drawable uniform | per-vertex `a_alpha`（等价） |
| part opacity | Core 已烘焙，框架不再乘 | **再乘一次** → `o²` |
| multiply/screen color | 5.x 有 / 4.x 无 | 无（= 4.x 基准 ✅） |
| 0 透明度 | 照画（结果一样） | `<=0.002` 直接跳过（省 draw，像素等价） |

---

## 5. 纹理与 UV

| 项 | 官方 | 依据 | 我们 | 判定 |
|---|---|---|---|---|
| MIN_FILTER | `LINEAR_MIPMAP_LINEAR` + `generateMipmap` | `lapptexturemanager.ts` L82-120 | `LINEAR`（无 mipmap） | ❌ 缩小采样质量差一个档次 |
| MAG_FILTER | `LINEAR` | 同上 | `LINEAR` | ✅ |
| WRAP_S/T | 未设置 → 默认 `REPEAT` | 同上（没写 wrap） | `CLAMP_TO_EDGE` | ⚠️ 单张图集内不会有差别；跨图集边界重复时才不同 |
| 预乘 | `UNPACK_PREMULTIPLY_ALPHA_WEBGL=1` | 同上 | 同（全局 pixelStore） | ✅ |
| Y 翻转 | `pixelStore` **不翻**，在**顶点/片元着色器里翻 V**：`v_texCoord.y = 1.0 - v_texCoord.y` | `vertshadersrc.vert`、`vertshadersrcmasked.vert`、`vertshadersrcsetupmask.vert` | `UNPACK_FLIP_Y_WEBGL=1` + UV 原样用 | ✅ 等价（翻转点不同，结果相同） |
| UV 归一化 | Core `vertexUvs` 已经是 0..1（不是像素坐标） | `cubismshader_webgl.ts` 直接把 `getDrawableVertexUvs()` 传 `vertexAttribPointer`，无任何缩放 | 同 | ✅ |
| 遮罩 RT | `CLAMP_TO_EDGE` + `LINEAR/LINEAR` | `cubismrendertarget_webgl.ts` L136-139 | `CLAMP_TO_EDGE` + `LINEAR` | ✅ |
| 异方性过滤 | `getAnisotropy()>0` 时对每张纹理设 `TEXTURE_MAX_ANISOTROPY_EXT` | `cubismrenderer_webgl.ts::preDraw` L1545-1555 | 无 | ⚠️ 默认 0 → 官方的默认路径也不用（demo 未调用 setAnisotropy）→ 无影响 |

> **mipmap 是本项目症状 4（下颌/脸颊虚线状杂点）的头号嫌疑**：模型贴图 2048²，屏幕上一个头只有
> 200~300 px 宽 → 缩小倍率约 6~10×。没有 mipmap 时，`LINEAR` 采样在这么强的缩放下会产生强烈走样，
> 表现为**细描边（下颌线、发丝）断成虚线/麻点**。官方 demo 有 `generateMipmap` + `LINEAR_MIPMAP_LINEAR`。
> 但**旧路径（pixi-live2d-display）是否用 mipmap 未确认**——依据：`app.js` 走 `PIXI.live2d.Live2DModel.from()`
> 内部自行管纹理，PIXI v6 默认 `MIPMAP_MODES.OFF`。**必须以原版截图 o1..o6 的实际锐度为准**
> （§8 判据 T-5）。若原版也没有 mipmap，则该症状另有主因（见 §7-#2/#3 的遮罩协议）。

---

## 6. 其它

### 6.1 抗锯齿 / 描边

- 官方**没有**几何抗锯齿：demo 建上下文时未开 MSAA（`lappglmanager.ts` 未传 `antialias`）→
  边缘质量完全依赖贴图 alpha 与遮罩纹理的 `LINEAR` 采样。
- **描边不是渲染器特性**：Cubism 的"线"就是贴图里画好的像素。没有任何 stroke/outline pass。
- 唯一"软件 AA"来自两处：① 贴图 alpha 的边缘渐变；② 遮罩图集 256² 被放大时的双线性插值。

### 6.2 背面剔除与面向

```
// 依据：cubismrenderer_webgl.ts::drawMeshWebGL L1068-1076 / ::preDraw L1537
preDraw():      gl.frontFace(gl.CW)          // 与下一行的 CCW 配对，实际以 drawMesh 为准
drawMeshWebGL(): gl.frontFace(gl.CCW)        // "Cubism SDK OpenGL 里 mask 与 art mesh 都以 CCW 为正面"
                 isCulling() ? enable(CULL_FACE) : disable(CULL_FACE)
```
`isCulling = model.getDrawableCulling(i) = !hasIsDoubleSidedBit(constantFlags[i])`（`cubismmodel.ts` L340-352）。
注意 **遮罩源与本体各自使用自己的 culling**（`setupClippingContext` L213、`drawDrawable` L1057）。

XYA 模型全部 drawable 都置了 bit2（双面）→ `culling=false` → **全模型不做剔除**。
我们完全不碰 `CULL_FACE` → 对该模型**结果一致** ✅（换模型才可能出问题）。

### 6.3 offscreen（Cubism 5.x 专有）

- 目的：把一组 drawable 先画进独立的 RT，再整体与背景做 blend（发光、叠加组）。
- 结构：`CubismOffscreenRenderTarget_WebGL`，尺寸 = 模型渲染目标尺寸；`_offscreenList[i]`，
  按 part 层级 `setParentPartOffscreen` 组织父子传播。
- 关键步骤：`addOffscreen()` 里 `beginDraw(oldFBO) → clear(0,0,0,0) → viewport`；
  `drawOffscreen()` 里生成该 offscreen 的遮罩 → `drawOffscreenWebGL()` 用 `s_renderTargetIndexArray`
  （两个三角形铺满）把 RT 贴回父 FBO，然后 `_currentOffscreen = getOldOffscreen()`。
- 依据：`cubismrenderer_webgl.ts` L1119-1403、`cubismoffscreenrendertarget_webgl.ts`、`cubismoffscreenmanager.ts`。
- XYA 模型没有 offscreen（`getOffscreenCount()==0`，依据 `xya-drawables.json` 无 offscreen 字段）
  → **本模型可暂不实现**，但要在接口层留位。

### 6.4 视口与矩阵链（与 `_computeView` 对照）

官方链路（demo）：

```
mvp = projection(宽高比补偿) × viewMatrix(CubismViewMatrix: screenRect + scale + pan/zoom 限幅) × modelMatrix(CubismModelMatrix)
顶点着色器： gl_Position = u_matrix * a_position      // a_position 就是模型坐标，Y 向上，无额外翻转
```

- `CubismModelMatrix` 构造时 `setHeight(2.0)` → 模型画布高度映射成 2 个逻辑单位；
  `setupFromLayout(layout)` 再按 `model3.json` 的 `layout`（width/height/center_x/center_y/top/bottom/left/right）
  做等比缩放 + 平移。依据：`cubismmodelmatrix.ts` L22-29、L160-205。
- `CubismViewMatrix` 只影响**交互**（拖拽平移、双指缩放、`clamp` 到 `maxScreenRect`），
  真正把逻辑坐标映射到裁剪空间的只有 `projection × modelMatrix`（demo 里 viewMatrix 是单位阵 + scale(1)）。
  依据：`lappview.ts::initialize` L44-78、`lapplive2dmanager.ts::onUpdate` L93-112。
- **拖动的正确语义**：改 `viewMatrix` 的平移 → 模型在画布内移动，超出画布的部分被**画布边界**裁掉。
  官方从不移动 canvas 元素本身。

我们：`live2d.js::_computeView` 直接算 `scale/offsetX/offsetY`（模型单位 → CSS px），
`_writeNdcPositions` 再做 `px → NDC`（含 Y 翻转）。**数学上等价**，且 `offsetX/offsetY` 是画布内平移
（不是移动 canvas 元素）→ 拖动截断问题在结构上已经解决 ✅。
与官方唯一实质差异是**取景策略**：官方按 `setHeight(2.0)` + 宽高比补偿做"铺满"，我们按
`min(w/modelW, h/modelH)` 做"完整可见的等比适配"。这是产品选择，**不属于缺陷**，但会导致
同等窗口下两者模型尺寸不同 → **做 A/B 像素对比时必须先对齐取景**（§8 判据 T-G）。

---

## 7. 差距矩阵（按用户可见影响排序）

> 症状编号：**S1 白眼球（眨眼过程中一只眼整块变白、虹膜消失）**；**S2 眼皮上方暗影带**；
> **S3 鼻下嘴部错误像素块**；**S4 下颌/脸颊虚线状杂点、发丝横穿脸**；**S5 拖动截断**。
> "能修掉"列给出**最可能**的对应关系；凡标 ⓘ 的是机制上必然相关、但因果链未完全证实（需按 §8 判据确认）。

| # | 项 | 官方做法 | 我们当前 | 影响（用户可见） | 实施难度 | 建议顺序 | 能修掉 |
|---|---|---|---|---|---|---|---|
| 1 | **遮罩覆盖度来源** | `channelFlag · textureAlpha · isInside`：遮罩形状 = 遮罩源**贴图 alpha** 的实际像素 | **已接通**（2026-12-14 实测，附录 C.5）：图集版按 `channelFlag · textureAlpha · isInside` 采样**遮罩源自己的贴图**（适配器一直有传）；默认档 `stencil` 仍是 1 bit 几何边界。**无可用贴图的源**退回 1×1 白纹理剪影并计 `stats.maskNoTexture`（跳过会让被遮罩图层整块消失，C.5.2）。实测量级：xya 上 alpha vs 剪影 **360 px**（max 83）、alpha vs none 3,679 px、图集覆盖度 46,836 vs 50,427（−7.1%）；hk416 Live2D 上 alpha vs 剪影 **2,763 px**（max 188） | 遮罩在 xya 上的可见差异只有眼/嘴边缘 360 px（M1/M2/M3 三档不可分，C.5.8）；想在用户可见尺度上验证「比剪影更接近原版」，要用 hk416 这类有半透明遮罩源的模型（真机 A/B 待跑）。无贴图兜底已修，避免「图层消失」硬故障 | 中（已实施） | 1 | **S2、S3（量级未证实）** |
| 2 | **part opacity 重复相乘** | Core 已把 part opacity 烘焙进 `drawables.opacities`；渲染层不再乘 | `live2d.js::_planFrame` L3010-3012 `opacities[i] * parts.opacities[parentPart]` → `o²` | part opacity 取中间值的那几帧，相关图层整体偏透明：虹膜/眼白层在眨眼过渡中变淡 → **露出底层白色 = 一只眼整块变白**；表情/pose 过渡期整脸发灰 | **低**（删一行 + 判据确认） | **2**（先跑判据 T-4.2） | **S1** ⓘ |
| 3 | **遮罩缓冲协议**（图集语义） | 单张 256²、**每帧一次整张清白**、每组一个 cell（3×3 时 ≈85×85）、5% margin、`isInside` 硬裁；不同组的遮罩**物理隔离** | **已按官方重写**（`maskMode='offscreen'`，附录 C.4）：256² RGBA8、`setupLayoutBounds` 分 cell、每帧一次清白、5% margin、`matrixForMask`/`matrixForDraw`。默认仍走 `stencil`（1 bit 模板、每段清一次） | 默认档的差异只剩「边缘是 1 bit 硬边 vs 双线性软边」；图集档已对齐但**默认不开**（设备 A/B 待补，见 C.4） | 中高（已实施） | 3 | **S1、S3、S4** ⓘ |
| 4 | **混合的 alpha 通道** | `blendFuncSeparate`：Add → `(ONE,ONE,ZERO,ONE)`；Mul → `(DST_COLOR,1-SA,ZERO,ONE)`，**不动目标 alpha** | 代码已按此表实现，但 **`useSeparateBlend` 默认关闭**（见附录 C / C.3） | ⚠️ **暂不实施：待 alpha 政策决议**。实测开启后嘴部整块变白（与已发布版差 **35,052 px**）：我们的画布是 `alpha:true` + 预乘输出，Add/Mul 不再累加目标 alpha 会让 `rgb > a`，预乘合成器按预乘解释就是过曝白。官方能这么做是因为角色底下总有不透明底图。要上这条得先定 alpha 政策（先画到不透明白底 RT 再 blit，或对 Add/Mul 保留双通道 `blendFunc`） | **待决议** | 4（暂缓） | —（需先定 alpha 政策） |
| 5 | **纹理缩小过滤** | demo：`MIN=LINEAR_MIPMAP_LINEAR` + `generateMipmap` | `webgl.js::registerTexture` L990-994：`MIN=LINEAR`，无 mipmap | 贴图 2048² 在 ~300px 宽的头上缩小 6~10×，无 mipmap 的 `LINEAR` 强走样：**细描边断成虚线/麻点**（下颌线、发丝） | 低（`generateMipmap` + 换 MIN_FILTER；注意 NPOT→WebGL1 需 2 的幂或走 WebGL2） | 5 | **S4** ⓘ |
| 6 | **反向遮罩的取值对象** | `getDrawableInvertedMaskBit(**被遮罩的 drawable**)` → 选 inverted shader，`col *= (1-maskVal)` | `live2d.js::_buildMaskList` L2868 从**遮罩源**的 `constantFlags[source]` 读 bit3 | XYA 无 bit3 → **本模型不触发**；换模型后凡是用到"反选遮罩"的图层会整块反相（该显示的没了、该没的出来了） | 低 | 6 | —（预防） |
| 7 | **colorBlend/alphaBlend 全表** | 18 colorBlend × 5 alphaBlend；非兼容模式走"拷帧缓冲 + shader 内合成"（WebGL2 `blitFramebuffer`） | `live2d.js` L3200：只认 1→add、2→multiply，其余退 Normal；alphaBlend 丢弃；`webgl.js` 里 3 被当 Screen | XYA 只出现 0/2 → 本模型无感；含 Screen/Overlay/SoftLight 的模型会**整层错色** | 高（要 framebuffer copy + 18 个合成函数） | 7（按需） | — |
| 8 | **multiply / screen color** | 5.x：`u_multiplyColor`/`u_screenColor` 参与颜色计算；4.x：**没有** | 无 | **对标旧路径：正确，不用做**；对标 5.x：所有用了 multiplyColor 的模型会偏色。⚠️ 别误当 bug 修 | 低 | 8（先定基准） | —（取决于基准） |
| 9 | **offscreen 渲染目标** | 参与同一 rank 空间；父子层级传播；blend 前先画进独立 RT | `live2d.js::_planFrame` L3003：`index<0` 直接 `offscreenSkips++` 跳过 | XYA/Hiyori 无 offscreen → 无感；含 offscreen 的模型**整组图层消失** | 高 | 9 | — |
| 10 | **背面剔除 / frontFace** | 每个 drawable 按 `!IsDoubleSided` 开关 `CULL_FACE`，`frontFace(CCW)` | 全程 `disable(CULL_FACE)` | XYA 全双面 → 无感；单面模型的反面网格会**多画一层**（描边变粗/阴影泄漏） | 低 | 10 | — |
| 11 | **取景/视口策略** | `setHeight(2.0)` + 宽高比补偿（铺满）；视图矩阵只负责交互 | `min(w/mW, h/mH)` 等比适配（完整可见）；画布内平移 | 两者模型**尺寸不同** → A/B 像素对比失准（不是缺陷，但会误导排查）；**S5 拖动截断**在结构上已解决（画布内平移） | 低（只需对齐 A/B 取景） | 11 | **S5**（已解决，需固化判据） |
| 12 | **"顶点未变跳过遮罩源"分支** | 存在该分支 + 每帧清白 → 语义自相矛盾（§2.9） | 我们没有 → 每帧无条件重画 | 无（我们更安全）；但**它解释了"为什么不能照抄官方"** | — | 记录 | — |

### 7.1 三句话总结

1. **遮罩的真实语义**：`覆盖度 = 遮罩源贴图 alpha`；多源 **并集** `1-Π(1-a)`；缓冲存"1-覆盖度"；
   反向是**被遮罩者**的属性；遮罩源自身**不递归**被遮罩。
2. **混合的真实映射**：预乘 alpha 前提下 `Normal=ONE/1-SA`、`Add=ONE/ONE（alpha 不动）`、
   `Mul=DST_COLOR/1-SA（alpha 不动）`，必须用 `blendFuncSeparate`；颜色编号 3 是 Add、10 才是 Screen。
3. **我们最大的三个偏差**：① 默认档 `stencil` 的遮罩边界是 **1 bit 几何边界**（官方是贴图 alpha
   的双线性软边）；图集档已按贴图 alpha 实现（2026-12-14 接通，xya 上两者只差 360 px/帧，
   见 C.5.3），但**默认未切**；② part opacity 二次相乘（眨眼过渡期整块变透明 → 白眼球）；
   ③ 无贴图源的兜底曾是「整段跳过」（⇒ 被遮罩图层整块消失），2026-12-14 已改成
   「白纹理剪影 + `maskNoTexture` 计数」。

---

## 8. 验收判据（真机 A/B）

### 8.0 通用准备

- 原版基准图：`<local-workdir>/_scratch\o1..o6.jpeg`（原版）、`q1..q4.jpeg`（引擎版）、
  `_z-chin-cmp.png` / `_z-mouth-cmp.png` / `_z2-cmp.png`（放大对照）、`eye*`/`q-eyes*.png`（眼部特写）。
- **先对齐取景**（否则所有像素判据失效）：见判据 **T-G**。
- 统一冻结参数后逐帧对比：把 `ParamEyeLOpen/ParamEyeROpen`、`ParamMouthOpenY`、`AngleX/Y/Z` 写成固定值，
  每一步只改一个参数，截一张。

### 8.1 各项判据表

| 编号 | 对应 §7 项 | 怎么截 | 怎么量化 | 通过标准 |
|---|---|---|---|---|
| **T-G** | 取景对齐 | 同一窗口尺寸、同一参数、模型静止 1 帧 | 分别测两版**头顶到下巴的像素高度**（或脸部 landmarks 的 bbox） | 两版模型包围盒高度差 < 1% |
| **T-1** | #1 遮罩覆盖语义 | 只开一个遮罩组：给 XYA 的 `ArtMesh90`（`masks=[1]`, `blend=2` 乘算）截图；关掉该遮罩（`ignoreMasks`）再截 | 统计「遮罩外区域」的像素数：官方应为 0；我们 `maskMode='offscreen'` 也应≈0（C.5 已按贴图 alpha 实现） | 与官方同参数同 ROI 的差异像素 < 0.5%；并检查 `stats.maskNoTexture === 0` |
| **T-2** | #2 part opacity | 把某个 part 的 opacity 手动设为 0.5（`setPartOpacityByIndex`），其余不变，截 1 帧 | 读回 Core 的 `drawables.opacities[i]`：若**已经是 0.5**（未改前是 1）→ Core 已烘焙；再比对两版该层亮度 | 两版该层亮度差 < 2/255 |
| **T-3** | #3 遮罩缓冲协议 | ① 正常帧；② 把「遮罩组复用」开关关掉（强制每段重跑 pass）；③ 只播口型（`ParamMouthOpenY` 扫 0→1，头/眼完全静止）各截 1 帧 | ②③ 与官方同参数帧的差异像素比例；重点看**眼周/嘴周是否有整块消失** | 三组都 < 0.5%，且**无整块区域**（连通域面积 > 200px 的差异块数 = 0） |
| **T-4** | #4 blend alpha 通道 | 找一帧加算层最亮帧（眼睛高光/腮红），截 1 帧 | 取该 ROI 的 RGB 均值与 alpha（读 `gl.readPixels` 或离屏 RT 回读） | RGB 均值差 < 2/255；alpha 差 < 1/255 |
| **T-5** | #5 mipmap | 缩放到「头高 ≈ 200px」（强缩小）后截 1 帧 | 沿下颌轮廓取一条 1px 宽的路径，统计**相邻像素亮度跳变 > 40/255 的次数**（虚线度） | 与官方相差 < 20%（先判定官方是否有 mipmap，见下注） |
| **T-6** | #6 反向遮罩 | 造一个 inverted 遮罩用例（或挑一个有 bit3 的模型） | 被遮罩区域应当是「遮罩形状之外」可见 | 与官方逐像素一致 |
| **T-4.2** | part opacity 语义确认（**必做前置**） | 在两个引擎里都把 `parts.opacities[part]` 写成 0.5，读取 `drawables.opacities[drawableOfThatPart]` | 读回值 == 0.5 → Core 已烘焙（我们不能再乘）；读回值 == 1.0 → 需要自己乘 | 这条判据跑完再决定是否删 `_planFrame` 里的乘法 |
| **T-2.9** | §2.9 未确认点 | 在官方 demo 里把模型**完全冻结**（不更新参数、不 update），连续截 3 帧 | 第 2/3 帧里被遮罩的 drawable 是否消失 | 消失 → 官方确实每帧清白+跳过；不消失 → `resetDynamicFlags` 语义与我理解不同 |

> T-5 注：先确认**旧路径**（pixi-live2d-display）是否启用了 mipmap —— 直接看原版截图 `o1..o6.jpeg`
> 下颌线的锐度即可初判：原版若下颌线连续干净而引擎版是麻点，说明原版确有 mipmap 或等价方案。

### 8.2 症状 → 判据 → 修复项的追溯表

| 症状 | 首查判据 | 若失败，改 §7 的项 |
|---|---|---|
| S1 白眼球 | T-4.2 → T-3 | #2（part opacity）→ #3（遮罩协议） |
| S2 眼皮暗影带 | T-1 → T-4 | #1（覆盖语义）→ #4（blend alpha） |
| S3 嘴部错像素 | T-1 → T-3 | #1 → #3 |
| S4 下颌/脸颊杂点 | T-5 → T-1 | #5（mipmap）→ #1（过覆盖的遮罩边） |
| S5 拖动截断 | T-G | #11（画布内平移，已解决，固化成判据） |

### 8.3 建议实施顺序（与 §7 表一致）

```
阶段 A（不改行为，先立基准）
  A1. T-G 取景对齐 + 固化 A/B 截图脚本（同参数、同窗口、同冻结帧）
  A2. T-4.2 确认 Core 是否烘焙 part opacity  ← 决定 #2 怎么改
  A3. T-2.9 确认官方 skip 分支语义（影响我们要不要复刻）

阶段 B（低风险高收益，1~2 天）
  B1. #2 part opacity（按 A2 结论，删或保留乘法）
  B2. #4 blendFuncSeparate（纯 GL 状态，改动局部，可独立回归）
  B3. #6 反向遮罩取值对象（一行，防未来模型踩坑）

阶段 C（核心正确性，3~5 天）
  C1. #1 遮罩覆盖改用贴图 alpha（采样遮罩源自己的贴图）—— ✅ 已完成（2026-12-14，附录 C.5）：
      适配器一直在传贴图；本轮补齐「无贴图源 → 白纹理剪影兜底 + maskNoTexture 计数」
  C2. #3 遮罩缓冲改图集语义（256² + cell 布局 + 5% margin + isInside + 每帧一次清白）—— ✅ 已完成（C.4）

阶段 D（画质/兼容，按需）
  D1. #5 mipmap（按 T-5 结论）
  D2. #7 colorBlend/alphaBlend 全表、#8 multiply/screen（先定基准：4.x 还是 5.3）
  D3. #9 offscreen、#10 culling
```

---

## 附录 A：本规格引用的官方源码位置

| 主题 | 文件 | 关键符号/行 |
|---|---|---|
| 遮罩组划分 / cell 布局 / 矩阵 | `Framework\src\rendering\cubismclippingmanager.ts` | `initializeForDrawable` L98、`findSameClip` L210、`setupLayoutBounds` L656、`createMatrixForMask` L603、`calcClippedDrawableTotalBounds` L841、`_channelColors` L53 |
| 遮罩 pass / 绘制循环 / 状态 | `Framework\src\rendering\cubismrenderer_webgl.ts` | `setupClippingContext` L58、`doDrawModel` L793、`drawObjectLoop` L896、`drawDrawable` L970、`drawMeshWebGL` L1068、`preDraw` L1531、`startUp` L1637 |
| shader 装配 / 混合因子 | `Framework\src\rendering\cubismshader_webgl.ts` | `setupShaderProgramForDrawable` L230、`setupShaderProgramForMask` L835 |
| 遮罩合成公式 / 反向 | `Framework\Shaders\WebGL\fragshadersrcmaskpremultipliedalpha.frag`、`...maskinvertedpremultipliedalpha.frag` | L25-28 / L25-27 |
| 遮罩写入公式 | `Framework\Shaders\WebGL\fragshadersrcsetupmask.frag` | L19-24 |
| 本体颜色公式 | `Framework\Shaders\WebGL\fragshadersrcpremultipliedalpha.frag` | L18-22 |
| UV 翻转 | `Framework\Shaders\WebGL\vertshadersrc.vert` 等三个 vert | `v_texCoord.y = 1.0 - v_texCoord.y` |
| 遮罩 RT 参数 | `Framework\src\rendering\cubismrendertarget_webgl.ts` | `createRenderTarget` L115-181 |
| 基类语义（opacity / 预乘 / 高精度开关） | `Framework\src\rendering\cubismrenderer.ts` | `initialize` L43、`getModelColorWithOpacity` L128、`useHighPrecisionMask` L211、`_useHighPrecisionMask` L247、`CubismClippingContext` L334-413 |
| Core 取值语义 / 位定义 | `Framework\src\model\cubismmodel.ts` | `update` L196、`getDrawableCulling` L340、`getRenderOrders` L1010、`getDrawableOpacity` L1107、`isUsingMasking` L1309、`getDrawableDynamicFlagIsVisible` L1341 |
| 位定义反查 | `Core\live2dcubismcore.js` | `Utils.has*Bit`（L218-262 附近） |
| 纹理参数 / 预乘 | `Samples\TypeScript\Demo\src\lapptexturemanager.ts` | L72-125 |
| 预乘开关 | `Samples\...\lappmodel.ts` | L533、L572 |
| 矩阵链 | `Framework\src\math\cubismmodelmatrix.ts`、`cubismviewmatrix.ts`；`Samples\...\lapplive2dmanager.ts` L93-112 | — |
| **旧路径基准** | `<repo>\entry\src\main\resources\rawfile\web\lib\cubism4.min.js` | `setupClippingContext`、`fragshadersrcsetupmask`、`fragshadersrcmaskpremultipliedalpha` 同款字符串 |

## 附录 B：本规格里"未确认"的清单

| 项 | 未确认的内容 | 依据 |
|---|---|---|
| §2.9 | 「顶点未变跳过重画遮罩」+「每帧清白」的组合语义 | `cubismmodel.ts` L196-201 与 `cubismclippingmanager.ts` L203-211 的组合；`resetDynamicFlags` 的 wasm 内实现无法静态读出 |
| §4.2 | Core 是否把 part opacity 烘焙进 `drawables.opacities` | 框架侧零调用（强间接证据）+ 外部文档；无法反编译 wasm。**必须跑 T-4.2** |
| §5 | 旧路径（pixi-live2d-display）是否启用 mipmap | `app.js` 用 `PIXI.live2d.Live2DModel`，内部纹理策略未读；官方 demo 是开 mipmap 的 |
| §2.0 | 5.x 框架对 XYA（Core 6）会不会判成 `isBlendModeEnabled()` 而强制高精度遮罩 | `isBlendModeEnabled` 的判据未逐行读；旧路径无此分支，故不影响对标原版 |

---

## 附录 C：实施记录（2026-12-12，真机 A/B）

### C.1 三项 maskMode 真机同帧对比 → 默认切回 stencil

同一台机（<device>）、同一参数、每种模式各采 6~8 帧、各自挑「虹膜像素最多」帧，
与备份包原版 `<local-workdir>/_scratch/o1..o6.jpeg` 对照。

> ⚠️ 图像文件说明：`<local-workdir>/_scratch/maskmode-ab.png` / `maskmode-ab-3col.png` 在第二轮被
> **PC 台架的复算版覆盖**（内容仍是「原版 / stencil / offscreen / none」四栏，但引擎帧来自
> `<local-workdir>/_scratch/abrig`，不是真机）。下表的**真机数字保留不改**；台架复算数字见 C.4。

量化（脚本 `<local-workdir>/_scratch/maskmode-ab.py`，ROI 由虹膜 bbox 推导，横向可比）：

| 组 | 睁眼帧虹膜像素 | M1 嘴部杂色% | M2 眼影带皮肤亮度 | M3 下颌孤立暗点 |
|---|---|---|---|---|
| 原版 o6 | 2562 | 71.65 | 210.1 | 908 |
| stencil | 3397 | 66.86 | 214.6 | 660 |
| offscreen | 3426 | 67.43 | 215.1 | 680 |
| none | 3428 | 65.96 | 213.8 | 716 |

结论：**三档在用户可见尺度上无法区分**，三项症状（嘴部杂色块 / 眼皮暗影带 / 下颌虚线）
在三档下**都已不可见**；差异量级（M1 1.5 个百分点、M2 1.3/255、M3 ±56 点）都在姿态/眨眼
相位噪声以内。

因此 **默认 = `stencil`**（宿主页 `applyMaskPolicy()` 里写死了理由）：
- 不额外占一张全屏 RGBA 纹理（2585×1828 ≈ 18.9 MB）与 FBO，路径更老更稳；
- 不依赖 offscreen 那套仍有未解决项的语义。

`offscreen` 保留为可选：`?maskMode=offscreen`（排障）或 `adapter.options.maskMode = 'offscreen'`；
`none` 只用于对照。

### C.2 offscreen 未解决项的**真正根因**（2026-12-12 第二轮，PC 侧定位）

上一轮把「遮罩对画面无可观测影响」归因成「遮罩 FBO 的 `gl.clear` 未生效」，**这个判断是错的**。
按上一轮自己定的下一步做了探针（整张读回），根因是三个各自独立的 bug，**clear 一直是好的**：

1. **`u_hasPositive` 恒为 0（真凶）**：`_drawMaskedRunBody()` 里写的是
   `gl.uniform1f(hasPositive, run.maskNormalCount > 0 ? 1 : 0)`，而 `run.maskNormalCount`
   **从来没有被赋值**（`_rebuildIndexBuffer` 只写了 `record.maskNormalCount`）→ `undefined > 0`
   = `false` → `u_hasPositive = 0` → 片元里 `maskVal = mix(1.0, 采样值, 0.0) ≡ 1.0`
   → **遮罩数学上被完全旁路**，且不报任何错。
   证据（台架）：`rig.renderer._runs[i].maskNormalCount === undefined`（`typeof` 打出来是
   `"undefined"`）；而把 `run.bodyInverted` 翻成 1（它**有**值）能立刻改变 3035 个像素。
2. **探针自己的 FBO 绑定陷阱**：`debugReadMask()` 读完像素后无条件 `bindFramebuffer(null)`。
   探针插在「clear 之后 / 画源之前」，于是**后续的遮罩源全画到默认帧缓冲上**，
   覆盖度一个 texel 都没落进图集 —— 读回永远是白的，看起来正好像「clear 没生效」。
   修法：读回后按之前的绑定恢复（`_maskFboBound`）。
3. **`gl.disable(gl.BLEND)` 泄漏**（图集版重写时踩到）：BLEND 是**帧级不变量**，全文件只在
   `_init` 里开过一次。图集 pass 收尾时关掉后没人再开 → 之后**每一帧**都没有混合，
   预乘 alpha 的透明像素（RGB=0）把已画内容整块擦成黑：真机/本地表现是
   「身体、衣服整块消失，只剩头发和腿」。修法：收尾恢复 `enable(BLEND)`，并在 `_drawRuns`
   开头每帧兜一次。

> 保留下来的历史坑（仍然有效）：`gl.uniform1i` 只作用于**当前绑定的 program**，
> `_ensureMaskProgram()` 里必须先 `useProgram` 再设 sampler 默认值。

### C.3 其它已落地 / 已暂缓

- **已落地**：§7-#6 反向遮罩语义改到「被遮罩者」`constantFlags bit3`
  （适配器 `cmd.maskInverted` → 渲染器 `u_invertMask` → `col *= (1-maskVal)`；XYA 无 bit3，
  本模型无视觉变化，属为后续模型修正）。
- **已落地（默认关）**：§7-#5 mipmap 能力
  `registerTexture(key, img, {mipmap:true})` → `generateMipmap` + `LINEAR_MIPMAP_LINEAR`
  （POT / WebGL2 守卫，失败静默退回单级，计数 `stats.mipmapTextures`）。
- **已落地（默认关）**：§7-#4 `blendFuncSeparate`（`useSeparateBlend = true` 才启用），
  原因见 §7 表格 #4 行：**待 alpha 政策决议**。
- **枚举已修正**：Core `colorBlend` 数值表（0/1/2/3/4/6/10…，3=Add、10=Screen）
  已按 §3.1 实现，未识别值回退 Normal 并计入 `stats.unknownBlend`。

### C.4 §7-#3 256² 图集 cell 版：已实现（`maskMode='offscreen'`，**默认仍 stencil**）

**实现**（`src/render/webgl.js`，文件内符号即规格）：

| 规格项 | 落点 |
|---|---|
| 256×256 RGBA8 / CLAMP / LINEAR | `MASK_ATLAS_SIZE`、`_ensureMaskTarget()`（与画布尺寸解耦，不再占 18.9 MB 全屏纹理） |
| 每帧一次「整张清白(1,1,1,1)」 | `_buildMaskAtlas()` 步骤 4：`viewport(0,0,256,256)` + `clearColor(1,1,1,1)` + `clear` |
| 覆盖度存 `1-coverage` | 写源混合 `blendFuncSeparate(ZERO, ONE_MINUS_SRC_COLOR, ZERO, ONE_MINUS_SRC_ALPHA)` |
| 采样取 `1-texel` | `maskVal = 1 - dot(texel, u_channelFlag)`（官方 `Σ(1-tex)·flag` 的等价写法） |
| 组的划分（`findSameClip`） | 同一 run 的「源 slot + 顶点数 + 反向位」签名相同 → 同组 |
| cell 分配（`setupLayoutBounds`） | 1 组→整通道；2→左右半；3~4→2×2；5~9→3×3；>36 组→超出的段退回 stencil |
| `matrixForMask`（isInside 硬裁） | `maskSourceVertexShaderSource`：NDC→组包围盒→cell NDC + 片元 `step(0..1)` |
| `matrixForDraw`（模型→cell UV） | `maskVertexShaderSource`：`ndc01 → (ndc01-box)/box → cellBox` |
| 5% margin | `_buildMaskAtlas()` 步骤 2：组包围盒各外扩 5%（官方 `allClippedDrawRect.expand`） |
| 反向遮罩 | 本体的 bit3 → `u_invertMask`；**源反向**（负索引/源 bit3）→ 该段退回 stencil（`stats.maskAtlasMixed`） |
| 探针（可断言） | `debugMaskProbe=N` → 每轮在 clear 后 / 画源后各读回**整张** 256²（`_maskProbe`）；`debugReadMaskAll()` 随时手工读 |

**PC 侧实测（`<local-workdir>/_scratch/abrig` 台架，2584×1828，与原版同取景；eyeBlink=1、mouthOpen=0）**

| 组 | 虹膜像素 | M1 嘴部杂色% | M2 眼影带皮肤亮度 | M3 下颌孤立暗点 |
|---|---|---|---|---|
| 原版 o1..o6（挑最大帧） | 2562 | 71.65 | 210.1 | 908 |
| `stencil`（当前默认） | 3296 | 67.33 | 214.8 | 622 |
| `offscreen`（图集版） | 3291 | 67.32 | 214.8 | 622 |
| `none`（对照） | 3296 | 67.33 | 214.8 | 622 |

- **图集版与 stencil 的差异**：整帧 354 个像素（强差异 58 个，max 78/255），集中在眼/嘴边缘；
  图集版与 `none` 差 3800 像素 ⇒ **遮罩确实在裁**（不是空转）。
- **三项症状没有回归**：M1/M2/M3 与 stencil 的差分别是 0.01 个百分点 / 0.0 / 0，远在噪声内。
- ~~**它也没有「明显更接近原版」**：原因是适配器只把遮罩源的**几何**交给渲染器、
  没给**贴图**，渲染器按契约退回 1×1 白贴图 ⇒ 覆盖度仍等于网格剪影（过覆盖）⇒
  遮罩恒 ⊇ 本体 ⇒ 几乎不产生裁切。§7-#1 的「贴图 alpha」还差**适配器侧一行**（给
  `mask[i].texture`），这属于 `src/adapters/live2d.js`，不在本轮改动范围。~~
  > ⚠️ **这一条已被 C.5（2026-12-14）证伪**：适配器一直在传 `mask[i].texture`，图集覆盖度也确实
  > 取自源贴图 alpha（xya 实测 alpha 版比剪影版少覆盖 3,591/50,427 个图集纹理元）。
  > 当时「看不出差别」的真正原因是**台架 sink 没转发 `setMaskMode`**（见 C.5.1）。
- **因此默认仍是 `stencil`**：`webgl.js` 构造函数默认值 = `'stencil'`，宿主页
  `applyMaskPolicy()` 也钉 `maskMode='stencil'`（App 侧那个文件不在本轮改动范围）。
  只有**引擎直连**的调用方（台架 / `test/live2d-webgl.html`）会因为
  `Live2DAdapter.options.maskMode` 的旧默认 `'offscreen'` 而跑图集版 —— 这也是本轮
  真 GL 测试能把图集版一路测通的原因。图集版保留为
  `?maskMode=offscreen` / `adapter.options.maskMode='offscreen'` 的 opt-in。

**测试**：`test/webgl-mask.mjs` 的 mock 上下文新增「离屏 FBO + 整张读回」模拟，
新增 §12 图集用例（clear 后覆盖度必为 0、画源后必非 0；1/2/4/5/9/17 组的 channel+cell
逐档对照官方 `setupLayoutBounds`；源反向/超 36 组/坏 FBO 的降级；30 帧零分配）
与 §13 真 Core（Hiyori）端到端；`--browser` 的 382 条断言（真 GL 像素对比）也全绿。

> **真机 A/B 待补**：设备 `<device>` 本轮被借去做上架版调试，未做装机截图。
> 台架结论只能说明「协议与像素行为对得上」，不能替代真机。切默认前必须在真机上重跑
> C.1 那套「同帧三模式 + 挑睁眼最大帧」的对比，并确认 §7-#1 的贴图 alpha 已接通。

### C.5 §7-#1「覆盖度 = 贴图 alpha」收口（2026-12-14，PC 台架，无设备）

> **本节更正 C.1/C.4 的两条结论**（那两条来自上一轮台架失效）：适配器**一直在传**遮罩源贴图；
> 「图集全白」的后果**不是「不裁切」，而是被遮罩图层整块消失**。以下数字全部为 2026-12-14 实跑。

#### C.5.1 台架陷阱（上轮 A/B 看不出差别的真正根因）
`Live2DAdapter._syncMaskMode()` 只认 sink 上的 `getMaskMode / setMaskMode` 两个方法。
`<local-workdir>/_scratch/abrig/engine.html` 的 sink 是**包装对象**（转发 beginFrame/endFrame/registerTexture/
submitMesh/stats），当时**没转发**这两个方法 ⇒ `_syncMaskMode` 静默跳过 ⇒ 渲染器一直停在构造函数
默认的 `stencil` ⇒ `maskPasses=0`。修法：sink 显式转发 `getMaskMode/setMaskMode`（顺带
`debugReadMask/debugReadMaskAll`）。修后同机同帧实测（xya，2584×1828）：

```
maskMode=offscreen  maskPasses=1  maskGroups=7  maskDraws=9  maskPassReuse=27  stencilClears=0
```

#### C.5.2 上轮两条误判（作废）
1. **「适配器没传 `mask[i].texture`」不成立**：`_gpuMaskLists[m].texture =
   _gpuTextureKeys[cache.textureIndices[src]]` 确实在传；台架台账 `_maskGroupPool[*].srcTextures`
   全是真贴图（`id=1`，不是白纹理/0），`_maskProbe.afterSources` = `maxCoverage 255 /
   coveredTexels 46,836`（xya）。
2. **「图集全白 = 不裁切」是反的**：图集里存的是 `1 - 覆盖度`、清屏纯白 ⇒ 覆盖度 0 ⇒
   本体 `maskVal = 1 - dot(texel, channelFlag) = 0` ⇒ **该 drawable 整块透明**。
   实测（把适配器的遮罩源贴图全换成未注册 key ⇒ `_resolveTexture → null`、`run.maskTextures=null`、
   `maskDraws=0`、探针 `max=0 / covered=0`）：画面与 `none` 差 **10,186 px（max 246）**，
   消失的正是全部被遮罩图层。⇒ **无贴图源的兜底只能是「白纹理剪影」，绝不能是「跳过」。**

#### C.5.3 同帧三模式（alpha / 剪影 / none）量化
条件：xya、`eyeBlink=1 / mouthOpen=0`、2584×1828；取景按「渲染出的角色 bbox」对齐原版
（本机 1028..1564 × 285..1534 vs 原版 o6 1024..1569 × 290..1546，比例误差 <1%）。
差异用 max-channel（PIL）统计，变化像素阈值 0 / 24：

| 对比 | changed>0 | changed>24 | max |
|---|---|---|---|
| alpha vs none | **3,679** | 371 | 141 |
| 剪影 vs none | **3,394** | 314 | 141 |
| alpha vs 剪影 | **360** | 52 | 83 |
| stencil vs none | 3,363 | 319 | 141 |
| stencil vs alpha | 329 | 52 | 83 |
| 无贴图（**修复前**）vs none | **10,186** | 3,190 | 246 |
| 无贴图（**修复后**）vs 剪影 | **0** | 0 | 0 |

图集覆盖度（`_maskProbe.afterSources`，256² 纹理元）：**alpha 46,836** vs **剪影 50,427**
（per 通道 `35328/22555/22739/25941` vs `40199/24509/23444/29205`）⇒ 真实贴图 alpha 比剪影
少覆盖 **3,591 个图集纹理元（−7.1%）**，落到整帧是 **360 px（max 83，>24 仅 52 px）**，
集中在眼/嘴边缘。

⇒ **§7-#1 在 xya 上可测但量级很小**：alpha 版比剪影版多裁 360 px；stencil（几何边界）与
alpha（贴图半透明边界）只差 329 px。

#### C.5.4 alpha<255 的遮罩源分布（§7-#1 的定量前提）
台架页面内 `rig.maskSourceAlphaStats(4)`：把每个**唯一遮罩源 drawable** 的贴图载入 2D canvas，
按其 UV 三角形「重心 + 3 个顶点内点」采样（纹理上传用 `UNPACK_FLIP_Y_WEBGL`，取样按
`y = (1-v)·H`）：

| 模型 | 唯一遮罩源 | 采样点 | alpha=255 | 0<alpha<255 | alpha=0 | alpha 均值 |
|---|---|---|---|---|---|---|
| xya（App 当前模型） | 9 | 10,864 | 68.1% | 9.9% | 22.0% | 187.2 / 255 |
| hk416 Live2D（`<private-cards>/hk416_src/live2d`） | 9 | 1,284 | 67.9% | 14.4% | 17.7% | 193.5 / 255 |

两个模型的遮罩源都**确实有 32% 的 alpha<255 采样点**（主要是三角形内但贴图透明的区域 + 边缘
半透明）；xya 上这些点大多不与可见本体像素重叠，所以整帧差异只有 360 px。**hk416 上量级大得多**：
alpha vs 剪影 **2,763 px（max 188，>24 280 px）**、stencil vs alpha 2,655 px、图集覆盖度
58,941 vs 61,296（−3.8%）。⇒ **后续真机 A/B 应该用 hk416 这类「有半透明遮罩源」的模型**，
xya 只能证明链路通了。

#### C.5.5 渲染器改动（`webgl.js`，只动遮罩段）
- `_buildMaskAtlas()` 写源循环：`if (tex && maskIndexCount>0)` → **`tex` 缺失/未注册/已是白纹理时
  退回 `this._whiteTexture` 并继续画**，同时 `stats.maskNoTexture++`；`grp.srcTextures[m]` 在**建组时**
  就落到兜底值（台账里能看到 `white`，而不是排障时一脸 `null`）。
- 新增每帧计数 `stats.maskNoTexture`（`beginFrame` 清零）：本帧「用白纹理剪影兜底」的源 draw 次数。
  判据：`maskNoTexture ≤ maskDraws`；正常模型应为 0。
- 台架实测：正常 xya `maskNoTexture=0 / maskDraws=9`；9 个源贴图全换未注册 key →
  `maskNoTexture=9 / maskDraws=9`，画面与剪影版**逐像素相同（0 px）**。

#### C.5.6 测试与验证
`test/webgl-mask.mjs` 的 mock 上下文新增「1×1 贴图 alpha → 图集覆盖度」模拟（写入按
`dst *= (1-a)`），新增 §12.9~12.12 共 **34 条**断言：
半覆盖（alpha=128 ⇒ 覆盖度 128，不是 255）；无贴图源 / 不给 `texture` 字段 ⇒ 白纹理兜底 +
`maskNoTexture=1` + 覆盖度 255（修复前是 0）；源反向仍退 stencil 且不计 `maskNoTexture`、
本体反向 + 源无贴图仍走图集；cell 边界无缝 + `1-texel` 采样公式 + highp 遮罩 UV +
`debugReadMask` 钳制。全套 **334 条**（原 300）。全量闸门实跑：**5,378 通过 / 0 失败**
（20 套件；基线 5,309 → 本轮 webgl-mask +34、其它套件由并行任务各自 +35，故合计 5,378）。

#### C.5.7 台架坑：改 `_maskGroupPool[*].srcTextures` 活不过一帧
遮罩组是**每帧重建**的对象池 —— `_buildMaskAtlas` 只在本帧已建的组里查签名，新建组会用
`run.maskTextures` 重新填 `srcTextures`。所以「把池里的 srcTextures 换成白纹理来做剪影版」
**一帧后就被冲掉**，两帧其实都是 alpha 版 ⇒ 得到「alpha ≡ 剪影、diff=0」的假象（本轮踩过一次）。
正确改法见附录 D 的 `rig.maskSilhouette()` / `rig.maskTexturesUnavailable()`。

#### C.5.8 默认档：**仍保持 `stencil`（本轮不切）**
- xya 上三项症状指标（M1/M2/M3）在 alpha / 剪影 / none / stencil 之间**完全不可分**（见下表），
  offscreen 没有可测的用户可见收益；
- offscreen 每帧多一次 256² 图集 pass（台架 `maskPassMs` 0.1~6 ms，取决于机器与组数），
  stencil 只在带遮罩 run 上清模板（xya 34 次/帧）；
- 能体现 offscreen 价值的是 hk416 这类模型（alpha vs 剪影 2,763 px），但那需要**真机** A/B 定档；
- ⇒ 建议顺序：① 本轮先把「无贴图兜底」落地（已做，避免图层消失的硬故障）→ ② 真机用 hk416
  重跑 C.1 流程（同帧三模式 + 挑睁眼最大帧 + M1/M2/M3 + 眼缘像素差）→ ③ 若 alpha 版明显更接近
  原版再切默认；切的时候三处一起改：`webgl.js` 构造函数默认值、宿主页 `applyMaskPolicy()`、
  适配器 `options.maskMode`。

M 指标（对齐取景；算法同 `<local-workdir>/_scratch/abrig/maskmode-ab-local.py`，ROI 由虹膜 bbox 推导）：

| 组 | 虹膜像素 | M1 嘴部杂色% | M2 眼影带皮肤亮度 | M3 下颌孤立暗点 |
|---|---|---|---|---|
| 原版 o6（6 帧里虹膜最多） | 2,562 | 71.65 | 210.1 | 908 |
| 原版 o1..o6 区间 | 2,328–2,562 | 67.40–74.03 | 209.5–210.6 | 827–908 |
| alpha | 3,271 | 65.69 | 215.4 | 659 |
| 剪影 | 3,279 | 65.71 | 215.4 | 659 |
| none | 3,284 | 65.70 | 215.4 | 659 |
| stencil | 3,279 | 65.71 | 215.4 | 659 |
| 无贴图（修复后） | 3,279 | 65.71 | 215.4 | 659 |

> 引擎版与原版之间的 M1/M2/M3 差距来自 §7 里其它已记录项（part opacity / mipmap / 混合等），
> **不是遮罩档位造成的**：三个遮罩档位之间只差 0.01~0.02 个百分点 / 0.0 / 0。

#### C.5.9 证据文件（PC 台架产物，非交付物）
- 同帧三模式：`<local-workdir>/_scratch/abrig/mask-alpha/mE/{C-alpha,C-silhouette,C-none,C-stencil,C-notex}.png`
  （修复后用 `mE/`；修复前对照用 `mD/`，两者 alpha/silhouette/none 逐像素相同 ⇒ 兜底改动无回归）
- 面部三栏拼图：`mask-alpha/three+orig.png`（xya vs 原版 o6）、`mask-alpha/hk-three.png`（hk416）
- 取景对齐/差异脚本：`mask-alpha/analyze.py`、`montage.py`；探针步骤：`stepsC.json`

## 附录 D：`<local-workdir>/_scratch/abrig` 台架用法（逐项回归）

目的：**不动真机**就能对单个渲染项做逐像素 A/B 与开关实验，真机只用于最终验收。

```
启动服务（一次）：  node <local-workdir>/_scratch\abrig\serve.mjs        # 127.0.0.1:8799
整帧出图：          node <local-workdir>/_scratch\abrig\shot.mjs out.png --w=800 --h=1828 --focus=0,0.52,2.01
带运行时开关：      ... --js="rig.dropMasks=true"     # 关遮罩
                   ... --js="rig.skip.add(2)"         # 跳过某个 drawableIndex
                   ... --js="rig.adapter.options.maskMode='stencil'"
仅看某几个图层：    ... --js="rig.only=[25,144]"
读回遮罩纹理：      node <local-workdir>/_scratch\abrig\eval.mjs "JSON.stringify(rig.readMask(0.42,0.45))"
```

- `serve.mjs` 直接按**源码**（`engine\src\**`）供给浏览器，改完存盘即可重跑，无需 `build-engine`；
  换模型：`$env:ABRIG_MODEL='engine/assets/live2d-hiyori'; $env:ABRIG_ENTRY='Hiyori.model3.json'`；
- `engine.html` 里 `rig` 暴露：`focus(cx,cy,spanY)`（模型坐标取景）、`skip/only/orderLimit/
  dropMasks/blendOverride`、`snapshotOnly()`（固定参数单帧）、`readMask()`、`bboxOf(i)`；
- **第二轮新增（踩坑后的正确用法）**：
  - `probe-mask.mjs`：多步驱动（每一步跑一段 js → 单帧 → 截图 → 读回/统计），
    用 `--stepsFile=xxx.json` 传步骤，避免 PowerShell 引号地狱；
  - **2026-12-14 更新（原坑已修）**：`engine.html` 的 sink 现在**显式转发** `getMaskMode/setMaskMode`
  （以及 `debugReadMask/debugReadMaskAll`），所以 `rig.adapter.options.maskMode='offscreen'` 会真的
  传到渲染器；确认生效看 `rig.renderer.getMaskMode()` 与 `stats.maskPasses>0`。上一版「必须直接调
  `rig.renderer.setMaskMode(mode)`、否则四模式截图逐像素相同」的坑，根因就是包装 sink 没转发
  （详见 C.5.1），**现在两条路都可用**，但排障时建议仍用 `getMaskMode()` 复核一次；
- **2026-12-14 新增台架 helper**（`engine.html` 内，均靠内部状态做 A/B，不改渲染器代码）：
  - `rig.maskSilhouette(true/false)`：把每个 run 的 `maskTextures` 换成 1×1 白纹理 ⇒ 剪影版；
  - `rig.maskTexturesUnavailable(true/false)`：把适配器遮罩源贴图换成**没注册过的 key** ⇒
    复现「无贴图源」路径（经 `_applyMaskList → _resolveTexture` 真实链路）；
  - `rig.maskGroupTextures()`：本帧每个遮罩组实际绑定的贴图台账（`1` = 真贴图 id、`"white"` = 兜底）；
  - `rig.maskSourceAlphaStats(perTri)`：按 UV 采样每个唯一遮罩源的**贴图 alpha 直方图**（C.5.4）；
  - ⚠️ 剪影 A/B **不要**改 `_maskGroupPool[*].srcTextures`（每帧重建，改完一帧就恢复，见 C.5.7）；
  - 取景别再依赖 `rig.focus()`（它把 CSS/设备像素混着算，`adapter.options.zoom` 的语义
    是相对 fit 的倍率）。对齐原版（2584×1828）的做法：`--w=1292 --h=914 --dpr=2`，然后在页面里
    `adapter.options.zoom=0.91983; offsetX=offsetY=0`（zoom=1 出图后按模型 bbox 比例反解）；
  - 一眼判定「遮罩有没有生效」：`rig.renderer.debugMaskProbe=1` 后取一帧，
    读 `rig.renderer._maskProbe`（`afterClear` 必须 `allZeroCoverage`，
    `afterSources` 必须 `maxCoverage>0`）；或随时 `rig.renderer.debugReadMaskAll()`；
- 逐项回归套路：① 原参数出图存基线 → ② 只改一项再出图 → ③ `PIL.ImageChops.difference`
  比 `mean / max / changed>8` 像素数 → ④ 姿态抖动会让同代码两帧也差 ~600 px / max 23，
  所以判据用「远大于 600 才算差异」；
- 真机只在这两步用：`build.ps1` 装机 + `snapshot_display -t png`（**必须用 png**，
  jpeg 会在细笔画上产生假「虚线」）+ `<local-workdir>/_scratch/pick-eyes-best.py` 挑睁眼最大帧。

---

### C.6 默认遮罩切 **offscreen**（2026-12-17，真机 HK416 眼睑截断 RCA）

> 本节**推翻 C.1 / C.4 / C.5.8 的「默认仍 stencil」**结论。完整 RCA + 证据见 App 仓库
> `docs/EYE_ISSUE_RCA_2026-12-17.md`、`<local-workdir>/_evidence/eye-rca-20261217/`。

- **症状**：真机 HK416（Live2D）截图「双眼像半睁 / 虹膜上缘被一条直线切掉 / 上眼睑边缘截断」。
- **根因**：Live2D 宿主页 `applyMaskPolicy()` 把默认遮罩钉在 `maskMode='stencil'`（1 bit **几何剪影**）。
  hk416 的虹膜 `eyeball02/eyeball03` 由 `eyeback/eyeback2`（眼白）遮罩（`eyeball02→[24 eyeback]`、
  `eyeball03→[56 eyeback2]`、`eyeoutline→[22 eyeball02]`、`eyehighR→[24]`、`eyeoutline2→[58 eyeball03]` …，
  共 14 个带遮罩 drawable / 9 个源 / 全部正向）。stencil 沿遮罩源**网格三角边**硬切虹膜上缘；
  官方 Cubism（pixi-live2d-display / cubism4.min.js）走离屏遮罩缓冲，覆盖度取遮罩源**贴图 alpha**
  （半透明/双线性过渡）→ 边缘柔和，无硬切线。
- **对照**（2584×1828，官方 pixi 7.4.2 + Core 5.1.0 vs 本引擎真 Core，同取景 zoom=0.94/offY=27.42、
  `eyeBlink=1 / mouthOpen=0 / mood=neutral`，逐像素）：

  | 对比 | mean | max | >24 px | >64 px | bbox(>24) |
  |---|---:|---:|---:|---:|---|
  | **offscreen vs 官方** | 0.0027 | 36 | **12** | 0 | (1065,825)-(1331,1089) |
  | **stencil vs 官方** | 0.0132 | 197 | **701** | 101 | (1065,791)-(1584,1089) |
  | none vs 官方 | 0.1530 | 239 | 14444 | 1277 | (875,317)-(1742,1089) |
  | stencil vs offscreen | — | 198 | 726 | 102 | (1088,791)-(1584,988) |

  眼 ROI（x1030–1620 / y760–1010）内：stencil vs 官方 455 px>24；offscreen vs 官方 2 px>24。
  hk416 图集计数：`maskGroups=5 / maskDraws=5 / maskPasses=1 / maskPassReuse=5 / maskNoTexture=0 /
  maskAtlasOverflow=0 / maskAtlasMixed=0 / maskFallbacks=0 / stencilClears=0`（12 个遮罩 drawable
  按组复用）；stencil 路径 `maskDraws=10 / stencilClears=10`。
- **修法**：宿主页 `applyMaskPolicy()` 默认 `mode='offscreen'`（`?maskMode=stencil|none`、`?masks=0`
  仍可排障回退）；`Live2DAdapter.options.maskMode` 默认本来就是 `'offscreen'`；
  `WebGLRenderer` 构造默认**保留 `'stencil'`**（mock 无 FBO 自动降级、直连测试口径不变，
  真实宿主在首帧前由 `_syncMaskMode()` 推成 `'offscreen'`）。
- **回归锁**：`test/webgl-mask.mjs` §14（mock FBO + 真 Core + 真 hk416：offscreen 端到端计数、
  组源全是真贴图、maskDraws<ΣmaskCounts）、`test/live2d.mjs` §6.7b（hk416 遮罩计划 + 默认 offscreen）、
  App `_tools/verify-switch-release.mjs`（host 默认 offscreen + 排障入口保留 + adapter 默认 offscreen）。
- **残余**：真实宿主在个别真机上下文上若 `_offscreenMaskApi=false` 会自动降级回 stencil（计数
  `maskFallbacks`）；反向遮罩源仍逐段回退 stencil（hk416 没有）。图集每帧一次 FBO pass，显存多一张
  256² RGBA8（0.25 MB）。
