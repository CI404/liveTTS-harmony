<#
.SYNOPSIS
    把 engine/ 源码打包成「单文件经典脚本」（IIFE → window.ZiYanEngine）。

.DESCRIPTION
    为什么要有这个脚本
    ──────────────────
    App 的 Web 组件用 $rawfile('web/index.html') 加载页面，页面里的 <script src> 走
    resource://rawfile 协议。ES module（import/export）在这种协议下容易踩 CORS/协议限制
    （WebView 对 module 脚本的 MIME 与跨域校验比 http 更严），加载失败时表现为
    「白屏 + 控制台一句含糊的报错」，很难排查。所以引擎必须以**经典脚本**形态出现：
    一个 IIFE，把全部符号收进函数作用域，最后只暴露一个 window.ZiYanEngine。

    做了什么
    ────────
    1. 按依赖顺序读入 core / render / adapters 共 10 个 ES module 源文件（只读，绝不修改）；
    2. 去掉每个文件的 import / export 语句，把符号拍平到同一个函数作用域；
    3. 自动消解**同名冲突**（ES module 各有各的作用域，拍平后会撞名：clamp / num /
       DEFAULT_BINDINGS 这类跨后端私有 helper 各有一份）。同一文件内**一致重命名**，
       语义不变；重命名前先做「歧义上下文检查」，一旦某个冲突名被当作属性名 / 对象键 /
       字符串字面量使用，就直接失败，而不是悄悄产出一个语义被改坏的 bundle；
    4. 头部写入：自动生成警告、生成时间、源文件清单、冲突重命名表、正文 sha256，
       以及 CONTENT-POLICY §3 的责任边界（Live2D 运行时由用户自备）；
    5. 输出到 entry/src/main/resources/rawfile/web/engine.bundle.js（随 HAP 打包）。

    幂等性
    ──────
    同样的源码重复跑，正文（以及正文 sha256）逐字节一致，只有头部「生成时间」会变。
    -Check 比的就是正文 sha256：一致 = 产物是最新的；不一致 = 源码改过、产物已过期。

.PARAMETER EngineRoot
    引擎源码根目录，默认 <仓库根>\engine（只读，脚本不会写入其中任何文件）。

.PARAMETER OutFile
    产物路径，默认 <仓库根>\entry\src\main\resources\rawfile\web\engine.bundle.js。

.PARAMETER Check
    只校验、不写文件。产物最新 → 退出码 0；过期或缺失 → 退出码 2（可直接进 CI）。

.EXAMPLE
    .\_tools\build-engine.ps1
    重新生成 bundle。

.EXAMPLE
    .\_tools\build-engine.ps1 -Check
    校验当前 bundle 是否来自最新源码。
#>
[CmdletBinding()]
param(
    [string]$EngineRoot = '',
    [string]$OutFile = '',
    [switch]$Check
)

$ErrorActionPreference = 'Stop'

# ══════════════════════════════════════════════════════════════════════════════
# 0. 基础设置
# ══════════════════════════════════════════════════════════════════════════════

$root = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
if ([string]::IsNullOrWhiteSpace($EngineRoot)) {
    $EngineRoot = Join-Path $root 'engine'
}
if ([string]::IsNullOrWhiteSpace($OutFile)) {
    $OutFile = Join-Path $root 'entry\src\main\resources\rawfile\web\engine.bundle.js'
}
$OutFile = [System.IO.Path]::GetFullPath($OutFile)
$OutDir = Split-Path -Parent $OutFile
$OutName = Split-Path -Leaf $OutFile

function Write-Step([string]$Text) { Write-Host "`n$Text" -ForegroundColor Cyan }
function Write-Ok([string]$Text) { Write-Host "  ok  $Text" -ForegroundColor Green }
function Write-Warn([string]$Text) { Write-Host "  !   $Text" -ForegroundColor Yellow }
function Die([string]$Text) {
    Write-Host "  x   $Text" -ForegroundColor Red
    exit 1
}

# 源码清单：顺序 = 注入顺序 = 依赖顺序。
#   Key  : 给「同名符号」加重命名后缀用的短名（同一文件内一致重命名）
#   Desc : 写进 bundle 头部清单的一句话说明
$Sources = @(
    @{ Rel = 'core\adapter.js';       Key = 'core';   Desc = '渲染后端契约（RendererAdapter / CAP）' }
    @{ Rel = 'core\parameter-bus.js'; Key = 'core';   Desc = '参数总线：引擎唯一真源（ParameterBus / PARAM_SCHEMA）' }
    @{ Rel = 'core\engine.js';        Key = 'core';   Desc = '装配 + 帧循环 + 帧预算（Engine）' }
    @{ Rel = 'render\geometry.js';    Key = 'render'; Desc = '2D 网格工具：三角化 / NDC / 包围盒 / 校验' }
    @{ Rel = 'render\webgl.js';       Key = 'render'; Desc = 'WebGL2 GPU 渲染核心（createRenderer / WebGLRenderer）' }
    # 3D 后端（gltf / pmx / spine / inochi / image）共用的适配器↔渲染器桥：
    # 拍平后 AdapterBridge / SINK_MODE / BLEND_ID / parseCssColor / project3DToNdc 都在这一层，
    # 之前漏收这个文件时只有 Live2D 能跑（它的 submitMesh 不走 AdapterBridge），一上 3D 就 ReferenceError
    @{ Rel = 'render\adapter-bridge.js'; Key = 'bridge'; Desc = '适配器↔渲染器桥（AdapterBridge / NDC / 贴图注册 / 通用 sink）' }
        @{ Rel = 'anim\motion3.js';      Key = 'anim';   Desc = 'motion3.json 解析与采样（四种曲线段）' }
        @{ Rel = 'anim\physics3.js';     Key = 'anim';   Desc = 'physics3.json 摆锤物理求解' }
        @{ Rel = 'anim\pose3.js';        Key = 'anim';   Desc = 'pose3.json 互斥部件切换' }
        @{ Rel = 'anim\vmd.js';          Key = 'anim';   Desc = 'VMD（MMD 动作）解析与采样（Shift-JIS 骨骼/表情名）' }
        @{ Rel = 'anim\vmd-player.js';   Key = 'anim';   Desc = 'VMD 时间轴播放器（骨名映射 + 零分配热路径）' }
    @{ Rel = 'adapters\image.js';     Key = 'image';  Desc = '位图素材后端（ImageAdapter）' }
    @{ Rel = 'adapters\spine.js';     Key = 'spine';  Desc = 'Spine 播放器后端（SpineAdapter）' }
    @{ Rel = 'adapters\inochi.js';    Key = 'inochi'; Desc = 'Inochi2D 后端（InochiAdapter）' }
    @{ Rel = 'anim\live2d-idle.js';   Key = 'l2didle'; Desc = 'Live2D 程序化待机（live2d 依赖）' }
    @{ Rel = 'adapters\live2d.js';    Key = 'live2d'; Desc = 'Live2D 后端（Live2DAdapter；Cubism Core 由用户自备）' }
    @{ Rel = 'adapters\gltf.js';      Key = 'gltf';   Desc = 'glTF / GLB 3D 后端（GltfAdapter）' }
    # PMX 依赖 anim/vmd.js + anim/vmd-player.js（M3 接线），必须排在这两个之后
    @{ Rel = 'anim\mmd-standard.js';   Key = 'std';   Desc = 'MMD 标准骨名/表情语义字典（pmx 依赖，排在 pmx 之前）' }
    @{ Rel = 'anim\mmd-expression.js'; Key = 'expr';   Desc = 'MMD 表情语义分类（pmx 依赖）' }
    @{ Rel = 'anim\idle-pose.js';      Key = 'idle';   Desc = 'MMD 程序化待机（pmx 依赖）' }
    @{ Rel = 'anim\mmd-physics.js';  Key = 'phys';   Desc = 'MMD 刚体/关节物理（PmxAdapter 依赖，必须排在 pmx 之前）' }
    @{ Rel = 'adapters\pmx.js';       Key = 'pmx';    Desc = 'MMD / PMX 3D 后端（PmxAdapter；骨骼蒙皮 + VMD 动作）' }
)

# 挂到 window.ZiYanEngine 上的符号必须都能找到；少一个直接失败，
# 避免引擎重构后悄悄产出一个「少了一半 API」的 bundle。
$RequiredSymbols = @(
    'RendererAdapter', 'CAP', 'PARAM_SCHEMA', 'ParameterBus', 'Engine',
    'createRenderer', 'WebGLRenderer', 'MAX_VERTICES', 'CONTEXT_ATTRIBUTES', 'BLEND',
    'resolveBlendId', 'NDC_VIEW', 'makeTriangle', 'makeQuad', 'transformToNDC',
    'validateMeshInput', 'bounds2D', 'intersectsViewport', 'cullMesh', 'transformPoints',
    'triangulate', 'triangulateFan', 'triangulatePolygon', 'triangleArea', 'triangleCountOf',
    'ImageAdapter', 'SpineAdapter', 'InochiAdapter', 'Live2DAdapter', 'GltfAdapter', 'PmxAdapter',
    'AdapterBridge', 'SINK_MODE', 'BLEND_ID', 'parseCssColor', 'project3DToNdc',
    'VmdPlayer', 'parseVmd'
)

# 构建时合成的新符号（引擎源码里没有）。与源码顶层声明撞名就直接失败。
$SyntheticSymbols = @('VERSION', 'createEngine', 'geometry', 'render', 'meta', 'ZiYanEngine', '__ziyanRoot')

# 名字比较/替换一律用 ordinal（区分大小写）：JS 标识符区分大小写，
# PowerShell 的 @{} / -match 默认不区分，会把 Foo 和 foo 误判成同一个名字。
$Ordinal = [System.StringComparer]::Ordinal

Write-Step '[1/6] 环境校验'
if (-not (Test-Path -LiteralPath $EngineRoot)) {
    Die "引擎源码目录不存在：$EngineRoot（可用 -EngineRoot 指定）"
}
$EngineRoot = (Resolve-Path -LiteralPath $EngineRoot).Path
Write-Ok "引擎源码：$EngineRoot"
Write-Ok "产物路径：$OutFile"

# ══════════════════════════════════════════════════════════════════════════════
# 1. 工具函数
# ══════════════════════════════════════════════════════════════════════════════

function Get-Sha256Hex([string]$Text) {
    $bytes = [System.Text.Encoding]::UTF8.GetBytes($Text)
    $sha = [System.Security.Cryptography.SHA256]::Create()
    try { $hash = $sha.ComputeHash($bytes) } finally { $sha.Dispose() }
    return (-join ($hash | ForEach-Object { $_.ToString('x2') }))
}

function Format-KB([long]$Bytes) {
    return [string]::Format([System.Globalization.CultureInfo]::InvariantCulture, '{0:N1} KB', ($Bytes / 1024.0))
}

function Read-SourceText([string]$FullPath) {
    # 显式 UTF-8：引擎源码本身是「无 BOM + LF」，这里顺手统一换行，避免 CRLF 混进来
    $text = [System.IO.File]::ReadAllText($FullPath, [System.Text.UTF8Encoding]::new($false))
    if ($text.Length -gt 0 -and [int]$text[0] -eq 0xFEFF) { $text = $text.Substring(1) }
    return ($text -replace "`r`n", "`n")
}

# JS 关键字匹配统一走 [regex]::IsMatch（默认区分大小写），不用 -match
function Test-JsLine([string]$Line, [string]$Pattern) {
    return [regex]::IsMatch($Line, $Pattern, [System.Text.RegularExpressions.RegexOptions]::None)
}

<#
    把一个 ES module 正文拍平：
      - 整条 import（含跨行 `import {` … `} from '…';`）整段丢弃；
      - `export default X;` 整行丢弃（X 本身还是普通声明）；
      - `export { A, B as C };` 整行丢弃（只是对外再导出，符号已在作用域里）；
      - `export const|let|var|class|function|async function` → 去掉 `export ` 前缀。
    保留全部注释与实现，不改动任何代码语义。
#>
function ConvertTo-FlatBody([string]$Text, [string]$RelPath) {
    $lines = $Text -split "`n"
    $kept = [System.Collections.Generic.List[string]]::new()
    $skipImport = $false

    for ($i = 0; $i -lt $lines.Count; $i++) {
        $line = $lines[$i]
        $lineNo = $i + 1

        if ($skipImport) {
            # import 语句必须自己带分号；否则继续吞下一行会连代码一起吞掉 —— 宁可失败
            if (Test-JsLine $line '^\s*(const|let|var|class|function|export|import)\b') {
                throw "${RelPath}:${lineNo} 的 import 语句似乎没有以分号结尾，继续吞行会吃掉代码，请修正源文件"
            }
            if (Test-JsLine $line ';\s*$') { $skipImport = $false }
            continue
        }
        if (Test-JsLine $line '^\s*import\b') {
            if (-not (Test-JsLine $line ';\s*$')) { $skipImport = $true }
            continue
        }
        if (Test-JsLine $line '^\s*export\s+default\b') {
            continue
        }
        if (Test-JsLine $line '^\s*export\s*\{') {
            if (-not (Test-JsLine $line '\}')) {
                throw "${RelPath}:${lineNo} 出现了跨行 re-export，脚本未支持，请人工确认：$line"
            }
            continue
        }
        if ($line -cmatch '^(?<indent>\s*)export\s+(?<rest>(?:async\s+)?(?:const|let|var|class|function)\b.*)$') {
            $line = $Matches['indent'] + $Matches['rest']
        } elseif ($line -cmatch '^\s*export\b') {
            throw "${RelPath}:${lineNo} 出现未识别的 export 形式，请先在 build-engine.ps1 里补规则：$line"
        }

        # 拍平后所有文件共享同一作用域：顶层解构声明会绕过同名冲突检测，直接拒绝
        if ($line -cmatch '^(const|let|var)\s*[\[\{]') {
            throw "${RelPath}:${lineNo} 顶层解构声明会绕过同名冲突检测，请改写为普通声明：$line"
        }
        $kept.Add($line)
    }
    return ($kept -join "`n")
}

# 取正文里的顶层声明名（按出现顺序、文件内去重）
function Get-TopLevelDecls([string]$Body) {
    $names = [System.Collections.Generic.List[string]]::new()
    $seen = [System.Collections.Generic.HashSet[string]]::new($Ordinal)
    foreach ($line in ($Body -split "`n")) {
        $name = $null
        if (Test-JsLine $line '^async\s+function\s+(?<name>[A-Za-z_$][\w$]*)') {
            $name = [regex]::Match($line, '^async\s+function\s+(?<name>[A-Za-z_$][\w$]*)').Groups['name'].Value
        } elseif (Test-JsLine $line '^(const|let|var|class|function)\s+(?<name>[A-Za-z_$][\w$]*)') {
            $name = [regex]::Match($line, '^(const|let|var|class|function)\s+(?<name>[A-Za-z_$][\w$]*)').Groups['name'].Value
        }
        if ($name -and $seen.Add($name)) { $names.Add($name) }
    }
    return $names
}

<#
    重命名前的「歧义上下文」检查。
    本仓库的引擎源码里，所有冲突名都只作为普通标识符出现（0 处属性访问 / 对象键 / 字符串），
    所以「整文件一致重命名」是安全的。但引擎以后可能改，一旦冲突名出现在下面四种上下文，
    重命名就会改坏语义 —— 此时**直接失败**，让人显式处理，而不是悄悄生成一个坏 bundle：
      ① x.NAME       属性访问
      ② NAME:        对象键 / 标签
      ③ { NAME }     对象字面量简写（重命名会改掉键名）
      ④ 'NAME'       字符串字面量（可能是按名查表）

    ③ 是唯一可以被构建期安全修正的：把 `{ NAME }` / `, NAME }` 改成 `"NAME": NAME`
    （键名用字符串字面量保住原名，值仍然参与重命名），语义完全不变。所以它不再直接失败，
    而是由 Rename-DeclInBody 先做「简写桥接」再整文件重命名 —— PMX/MMD 后端的 pmxMath
    导出对象就属于这一种（`pmxMath.quatNormalize` 的键必须保持 quatNormalize）。
#>
function Assert-SafeToRename([string]$Body, [string]$Name, [string]$RelPath) {
    $e = [regex]::Escape($Name)
    $quote = '[' + "'" + '"' + '`' + ']'
    $risks = @(
        @{ What = "属性访问（obj.$Name）";        Pattern = '(?<![\w$])\.\s*' + $e + '(?![\w$])' }
        @{ What = "对象键 / 标签（${Name}:）";    Pattern = '(?<![\w$])' + $e + '\s*:' }
        @{ What = "字符串字面量（'$Name'）";      Pattern = $quote + $e + $quote }
    )
    $hits = @()
    foreach ($risk in $risks) {
        if ([regex]::IsMatch($Body, $risk.Pattern)) { $hits += $risk.What }
    }
    if ($hits.Count -gt 0) {
        $detail = ($hits -join '、')
        throw @"
$RelPath 里的顶层符号 "$Name" 与前面的文件重名，
并且它在歧义上下文里出现过：$detail
整文件一致重命名会改坏语义，脚本拒绝继续。
处理方式（任选其一）：
  1) 在引擎源码里给这个符号换个专属名字（推荐：跨后端重名的私有 helper 本该带前缀）；
  2) 把该上下文改成不依赖名字的形式（例如对象字面量里显式写 "键名: $Name"）。
"@
    }
    # ③ 对象字面量简写：可安全修正，返回给 Rename-DeclInBody 做桥接
    return [int]([regex]::Matches($Body, '(?<=[{,])\s*' + $e + '\s*(?=[,}])')).Count
}

<#
    把模块里某个顶层符号的「声明 + 全部引用」整文件一致重命名。
      1) 若存在对象字面量简写 `{ NAME }`，先改写成 `"NAME": NAME`（键名保住原名）；
      2) 再按「不是属性访问 / 不在字符串里」的标识符匹配替换成 NEW；
    NewName 与 Name 必须都是普通标识符（构建脚本自己生成，`名字__短键`）。
#>
function Rename-DeclInBody([string]$Body, [string]$Name, [string]$NewName, [int]$ShorthandCount) {
    $e = [regex]::Escape($Name)
    if ($ShorthandCount -gt 0) {
        $Body = [regex]::Replace($Body, '(?<=[{,])(\s*)' + $e + '(\s*)(?=[,}])', ('$1"' + $Name + '": ' + $Name + '$2'))
    }
    # 排除前置 .（属性访问）与三种引号（字符串字面量 / 已桥接的键名）
    $lead = '(?<![\w$.' + '"' + "'" + '`' + '])'
    $pattern = $lead + $e + '(?![\w$])'
    return [regex]::Replace($Body, $pattern, $NewName)
}

# ══════════════════════════════════════════════════════════════════════════════
# 2. 读入 + 拍平
# ══════════════════════════════════════════════════════════════════════════════

Write-Step '[2/6] 读入并拍平源文件（去掉 import / export）'

$modules = [System.Collections.Generic.List[object]]::new()
$totalSrcBytes = [long]0
foreach ($entry in $Sources) {
    $full = Join-Path $EngineRoot ('src\' + $entry.Rel)
    if (-not (Test-Path -LiteralPath $full)) { Die "缺少源文件：$full" }
    $text = Read-SourceText $full
    try {
        $flat = ConvertTo-FlatBody -Text $text -RelPath $entry.Rel
    } catch {
        Die $_.Exception.Message
    }
    $size = (Get-Item -LiteralPath $full).Length
    $totalSrcBytes += $size
    $decls = Get-TopLevelDecls $flat
    $modules.Add([pscustomobject]@{
            Rel     = ($entry.Rel -replace '\\', '/')
            Key     = $entry.Key
            Desc    = $entry.Desc
            Size    = $size
            Body    = $flat
            Decls   = $decls
            Renames = [System.Collections.Generic.List[object]]::new()
        })
    if (-not $Check) {
        Write-Host ("       src/{0,-26} {1,10}  {2,3} 个顶层声明" -f ($entry.Rel -replace '\\', '/'), (Format-KB $size), $decls.Count)
    }
}

# 拍平后还残留 import/export，说明规则没覆盖到（产物会语法错误），立刻失败
foreach ($m in $modules) {
    $leftover = [regex]::Matches($m.Body, '(?m)^\s*(import|export)\b')
    if ($leftover.Count -gt 0) {
        Die "$($m.Rel) 拍平后仍残留 $($leftover.Count) 条 import/export，请检查脚本规则"
    }
}

# ══════════════════════════════════════════════════════════════════════════════
# 3. 消解同名冲突（同一文件内一致重命名）
# ══════════════════════════════════════════════════════════════════════════════

Write-Step '[3/6] 消解同名冲突'

$owner = [System.Collections.Generic.Dictionary[string, string]]::new($Ordinal)  # 名字 → 首个声明它的文件
$renameCount = 0
foreach ($m in $modules) {
    foreach ($name in $m.Decls) {
        if (-not $owner.ContainsKey($name)) {
            $owner[$name] = $m.Rel
            continue
        }
        if ($owner[$name] -eq $m.Rel) { continue }  # 同一文件内重复声明（浏览器/JS 会自然覆盖），不动
        $shorthand = Assert-SafeToRename -Body $m.Body -Name $name -RelPath $m.Rel
        $newName = $name + '__' + $m.Key
        $m.Body = Rename-DeclInBody -Body $m.Body -Name $name -NewName $newName -ShorthandCount $shorthand
        $m.Decls = Get-TopLevelDecls $m.Body
        $m.Renames.Add([pscustomobject]@{ Old = $name; New = $newName })
        $renameCount++
        if (-not $Check) {
            Write-Host ("       {0,-24} {1} → {2}" -f $m.Rel, $name, $newName) -ForegroundColor DarkGray
        }
    }
}

# 重命名后再扫一遍：拍平作用域里不允许还有同名顶层声明
$finalOwner = [System.Collections.Generic.Dictionary[string, string]]::new($Ordinal)
foreach ($m in $modules) {
    foreach ($name in $m.Decls) {
        if ($finalOwner.ContainsKey($name)) {
            Die ("拍平后仍存在同名顶层声明：{0}（{1} 与 {2}）。请在该后端里给它加专属前缀。" -f $name, $finalOwner[$name], $m.Rel)
        }
        $finalOwner[$name] = $m.Rel
    }
}

# 必须能被 window.ZiYanEngine 引用到的符号，一个都不能少
$missing = @($RequiredSymbols | Where-Object { -not $finalOwner.ContainsKey($_) })
if ($missing.Count -gt 0) {
    Die ("引擎源码里找不到这些必需符号（API 约定变了？）：" + ($missing -join ', '))
}
$clash = @($SyntheticSymbols | Where-Object { $finalOwner.ContainsKey($_) })
if ($clash.Count -gt 0) {
    Die ("构建合成的符号与引擎源码顶层声明撞名：" + ($clash -join ', ') + '；请在 build-engine.ps1 里改名字')
}
Write-Ok ("作用域干净：{0} 个唯一顶层符号，{1} 处同名冲突已重命名" -f $finalOwner.Count, $renameCount)

# ══════════════════════════════════════════════════════════════════════════════
# 4. 拼装 bundle 正文
# ══════════════════════════════════════════════════════════════════════════════

Write-Step '[4/6] 拼装 IIFE 正文'

# 引擎版本唯一来源：<EngineRoot>\package.json 的 version
$engineVersion = '0.0.0-unknown'
$pkgPath = Join-Path $EngineRoot 'package.json'
if (Test-Path -LiteralPath $pkgPath) {
    try {
        $pkg = ConvertFrom-Json (Read-SourceText $pkgPath)
        if ($pkg.PSObject.Properties.Name -contains 'version' -and $pkg.version) { $engineVersion = [string]$pkg.version }
    } catch {
        Write-Warn "package.json 解析失败，VERSION 回退为 $engineVersion"
    }
} else {
    Write-Warn "没有 package.json，VERSION 回退为 $engineVersion"
}

$generatedAt = (Get-Date).ToString('yyyy-MM-ddTHH:mm:sszzz')
$engineRootDisplay = $EngineRoot -replace '\\', '/'
if ($EngineRoot.StartsWith($root + '\', [System.StringComparison]::OrdinalIgnoreCase)) {
    $engineRootDisplay = ($EngineRoot.Substring($root.Length + 1)) -replace '\\', '/'
}
$rootDisplay = '.'
$buildScriptDisplay = '_tools/build-engine.ps1'
$moduleCount = $modules.Count

$code = [System.Collections.Generic.List[string]]::new()
$code.Add('(function () {')
$code.Add("'use strict';")
$code.Add('')
$code.Add('// 本文件由 _tools/build-engine.ps1 自动生成：全部源文件已拍平到本函数作用域内。')
$code.Add('// 作用域纪律：这里的每个顶层声明都唯一（同名冲突已在构建期重命名，见文件头）。')
$code.Add('')

for ($i = 0; $i -lt $modules.Count; $i++) {
    $m = $modules[$i]
    $code.Add('')
    $code.Add('// ═══════════════════════════════════════════════════════════════════════════')
    $code.Add(("// [{0}/{1}] src/{2} — {3}" -f ($i + 1), $moduleCount, $m.Rel, $m.Desc))
    if ($m.Renames.Count -gt 0) {
        $pairs = @($m.Renames | ForEach-Object { "$($_.Old) → $($_.New)" })
        $code.Add(("//        冲突重命名：{0}" -f ($pairs -join '，')))
    }
    $code.Add('// ═══════════════════════════════════════════════════════════════════════════')
    $code.Add('')
    foreach ($line in ($m.Body -split "`n")) { $code.Add($line) }
}

$sourcesJs = (($modules | ForEach-Object { "'src/" + $_.Rel + "'" }) -join ', ')

$footerTemplate = @'

// ═══════════════════════════════════════════════════════════════════════════
// bundle 级补充（引擎源码里没有，构建时合成）
// ═══════════════════════════════════════════════════════════════════════════

/**
 * 引擎版本。唯一来源：@@ENGINEROOT@@/package.json 的 version 字段。
 * 注意这是**源码版本**，不是 bundle 的生成序号；bundle 自身信息见 meta。
 */
var VERSION = '@@VERSION@@';

/**
 * 创建引擎实例的工厂，等价于 `new Engine(options)`，省掉装配样板。
 * @param {{adapter?: object, bus?: ParameterBus, budgetMs?: number}} [options]
 * @returns {Engine}
 */
function createEngine(options) {
  return new Engine(options || {});
}

/**
 * geometry 命名空间：2D 网格工具。
 * 拍平后这些函数本来就在同一作用域，这里只是聚成一个对象，方便按需取用。
 */
var geometry = Object.freeze({
  NDC_VIEW: NDC_VIEW,
  isFloat32Array: isFloat32Array,
  isIndexArray: isIndexArray,
  vertexCountOf: vertexCountOf,
  triangleCountOf: triangleCountOf,
  validateMeshInput: validateMeshInput,
  bounds2D: bounds2D,
  intersectsViewport: intersectsViewport,
  cullMesh: cullMesh,
  transformPoints: transformPoints,
  transformToNDC: transformToNDC,
  makeQuad: makeQuad,
  makeTriangle: makeTriangle,
  triangulateFan: triangulateFan,
  triangulateStrip: triangulateStrip,
  triangulatePolygon: triangulatePolygon,
  triangulate: triangulate,
  triangleArea: triangleArea
});

/** render 命名空间：WebGL 渲染核心的公开入口（初始化失败一律返回 null，不抛） */
var render = Object.freeze({
  createRenderer: createRenderer,
  WebGLRenderer: WebGLRenderer,
  MAX_VERTICES: MAX_VERTICES,
  CONTEXT_ATTRIBUTES: CONTEXT_ATTRIBUTES,
  BLEND: BLEND,
  resolveBlendId: resolveBlendId
});

/**
 * bundle 元信息（只读）。设备上排查「这份 bundle 是哪来的」先看它。
 * injectedAt 每次生成都会变；正文 sha256 只写在文件头（正文自述哈希会自相矛盾）。
 */
var meta = Object.freeze({
  name: 'ZiYanEngine',
  namespace: 'window.ZiYanEngine',
  format: 'iife-classic-script',
  file: '@@OUTNAME@@',
  version: VERSION,
  injectedAt: '@@GENERATEDAT@@',
  engineRoot: '@@ENGINEROOT@@',
  buildScript: 'build-engine.ps1',
  moduleCount: @@MODULECOUNT@@,
  sources: [@@SOURCES@@],
  // Live2D 运行时（Cubism Core）由用户自备，本项目不分发 Cubism Core（CONTENT-POLICY §3）
  live2dRuntime: 'user-supplied'
});

// ── 唯一对外出口 ────────────────────────────────────────────────────────────
var ZiYanEngine = {
  // 任务约定的公开 API
  VERSION: VERSION,
  createEngine: createEngine,
  ParameterBus: ParameterBus,
  Engine: Engine,
  createRenderer: createRenderer,
  ImageAdapter: ImageAdapter,
  SpineAdapter: SpineAdapter,
  InochiAdapter: InochiAdapter,
  Live2DAdapter: Live2DAdapter,
  GltfAdapter: GltfAdapter,
  PmxAdapter: PmxAdapter,

  // 附加（接入方按需取用，不属于最小约定）
  RendererAdapter: RendererAdapter,
  PARAM_SCHEMA: PARAM_SCHEMA,
  CAP: CAP,
  geometry: geometry,
  render: render,
  meta: meta,
  // PMX/MMD 宿主页要用：VmdPlayer 需要「一次性动作 + 循环动作」两个实例同时存在
  VmdPlayer: VmdPlayer,
  parseVmd: parseVmd
};

// rawfile 页面用 window 取；Worker / 无 window 环境（node 冒烟）退回 globalThis
var __ziyanRoot = (typeof window !== 'undefined' && window) ? window
  : ((typeof globalThis !== 'undefined') ? globalThis : null);
if (__ziyanRoot) {
  __ziyanRoot.ZiYanEngine = ZiYanEngine;
  if (typeof globalThis !== 'undefined' && globalThis !== __ziyanRoot) {
    globalThis.ZiYanEngine = ZiYanEngine;
  }
}

})();
'@

$footerValues = [ordered]@{
    '@@VERSION@@'     = $engineVersion
    '@@OUTNAME@@'     = $OutName
    '@@GENERATEDAT@@' = $generatedAt
    '@@ENGINEROOT@@'  = $engineRootDisplay
    '@@MODULECOUNT@@' = [string]$moduleCount
    '@@SOURCES@@'     = $sourcesJs
}
$footer = $footerTemplate
foreach ($key in $footerValues.Keys) { $footer = $footer.Replace($key, [string]$footerValues[$key]) }

if ($footer -match '@@[A-Z]+@@') { Die ('footer 里有未替换的占位符：' + $Matches[0]) }
foreach ($line in ($footer -split "`n")) { $code.Add($line) }

$body = ($code -join "`n")

# 正文 sha256 必须只取决于源码：
#   正文里唯一的「时间」是 meta.injectedAt（设备上排查版本用），
#   所以算哈希前把它归一化成固定标记，否则每次重跑哈希都变，-Check 就失去意义。
$timeToken = '<generated-at>'
$bodyForHash = $body.Replace($generatedAt, $timeToken)
$bodyHash = Get-Sha256Hex $bodyForHash

# ══════════════════════════════════════════════════════════════════════════════
# 5. 生成文件头
# ══════════════════════════════════════════════════════════════════════════════

Write-Step '[5/6] 生成文件头'

$sourceLines = [System.Collections.Generic.List[string]]::new()
for ($i = 0; $i -lt $modules.Count; $i++) {
    $m = $modules[$i]
    $sourceLines.Add((' *   [{0,2}] src/{1,-26} {2,10}  {3}' -f ($i + 1), $m.Rel, (Format-KB $m.Size), $m.Desc))
}

$renameLines = [System.Collections.Generic.List[string]]::new()
foreach ($m in $modules) {
    if ($m.Renames.Count -eq 0) { continue }
    $pairs = @($m.Renames | ForEach-Object { "$($_.Old) → $($_.New)" })
    $renameLines.Add((' *   {0,-24} {1}' -f $m.Rel, ($pairs -join '，')))
}
if ($renameLines.Count -eq 0) { $renameLines.Add(' *   （本次无需重命名）') }

$headerTemplate = @'
/*!
 * @@OUTNAME@@ — 自研引擎单文件产物（经典脚本 / IIFE，挂 window.ZiYanEngine）
 * ─────────────────────────────────────────────────────────────────────────────
 * ⚠  自动生成，请勿手改！
 *
 *      改引擎逻辑：改 @@ENGINEROOT@@/src/**，然后重跑
 *                  @@BUILDSCRIPT@@
 *      改产物内容：改 build-engine.ps1，不要直接编辑本文件（下次生成必被覆盖）
 *
 * 生成时间   : @@GENERATEDAT@@
 * 引擎版本   : @@VERSION@@（取自 @@ENGINEROOT@@/package.json → version）
 * 源文件     : @@MODULECOUNT@@ 个 / @@SRCSIZE@@
 * 产物大小   : 约 @@OUTSIZE@@（本文件，UTF-8 / LF）
 * 正文 sha256: @@BODYHASH@@
 *              （只覆盖注释头之后的正文，且把 meta.injectedAt 归一化成 <generated-at>
 *                再算 —— 所以同源码重跑恒定不变，与生成时间无关；
 *                `build-engine.ps1 -Check` 用它判断当前产物是否已过期。）
 *
 * ── 源文件清单（注入顺序 = 依赖顺序）─────────────────────────────────────────
@@SOURCELIST@@
 *
 * ── 同名冲突处理 ─────────────────────────────────────────────────────────────
 * ES module 每个文件各有一层作用域，拍平到同一个函数作用域后会撞名（引擎里
 * clamp / num / lerp / DEFAULT_BINDINGS 这类跨后端私有 helper 各有各的一份）。
 * 构建期按「首次出现者保留原名、后来者加 __<文件短名> 后缀」处理，并且是
 * **整文件一致重命名**（声明与所有引用一起改），所以文件内语义完全不变。
 *
@@RENAMELIST@@
 *
 * ── 内容与运行时责任边界（摘 @@ENGINEROOT@@/docs/CONTENT-POLICY.md §3）──────
 *   | 格式            | 我们是否分发运行时 | 说明                                 |
 *   | Inochi2D (INP1) | 是，自研实现       | BSD-2，合规，附 LICENSE 即可         |
 *   | Spine           | 是，自研解析器     | 不分发 Esoteric Runtimes，不触发约束 |
 *   | glTF / GLB      | 是，自研           | 开放规范                             |
 *   | Live2D .moc3    | 否，不分发         | Cubism Core 是专有二进制，不能打包   |
 *
 *   Live2D 运行时（Cubism Core）由用户自备，本项目不分发 Cubism Core。
 *   引擎只提供「能放」，不提供「放什么」：检测到 .moc3 但用户没放运行时，
 *   走 LIVE2D_NOT_ENABLED 的优雅降级（可读提示，不崩、不静默白屏）。
 *   仓库里不得出现任何第三方角色资产；示例资源只能是自绘或明确 CC0/可商用。
 * ─────────────────────────────────────────────────────────────────────────────
 */
'@

$headerValues = [ordered]@{
    '@@OUTNAME@@'     = $OutName
    '@@GENERATEDAT@@' = $generatedAt
    '@@VERSION@@'     = $engineVersion
    '@@ENGINEROOT@@'  = $engineRootDisplay
    '@@BUILDSCRIPT@@' = $buildScriptDisplay
    '@@MODULECOUNT@@' = [string]$moduleCount
    '@@SRCSIZE@@'     = (Format-KB $totalSrcBytes)
    '@@BODYHASH@@'    = $bodyHash
    '@@SOURCELIST@@'  = (($sourceLines -join "`n"))
    '@@RENAMELIST@@'  = (($renameLines -join "`n"))
}
$header = $headerTemplate
foreach ($key in $headerValues.Keys) { $header = $header.Replace($key, [string]$headerValues[$key]) }

$content = $header + "`n" + $body
if (-not $content.EndsWith("`n")) { $content += "`n" }
# 产物大小回填（@@OUTSIZE@@ 只在文件头出现一次；12 字符占位 → 8 字符实际值，
# 一轮替换后的差异不足 1 字节的 KB 显示精度，不影响可读性）
$content = $content.Replace('@@OUTSIZE@@', (Format-KB ([System.Text.Encoding]::UTF8.GetByteCount($content))))
if ($content -match '@@[A-Z]+@@') { Die ('文件头里还有未替换的占位符：' + $Matches[0]) }

# ══════════════════════════════════════════════════════════════════════════════
# 6. 写出 / 校验
# ══════════════════════════════════════════════════════════════════════════════

if ($Check) {
    Write-Step '[6/6] 校验产物是否最新（-Check）'
    if (-not (Test-Path -LiteralPath $OutFile)) {
        Write-Host "  x   产物不存在：$OutFile" -ForegroundColor Red
        exit 2
    }
    $existing = Read-SourceText $OutFile
    $hit = [regex]::Match($existing, '正文 sha256:\s*([0-9a-f]{64})')
    if (-not $hit.Success) {
        Write-Host '  x   产物头部没有 sha256 标记，无法判断（请重新生成）' -ForegroundColor Red
        exit 2
    }
    if ($hit.Groups[1].Value -eq $bodyHash) {
        Write-Ok ('产物已是最新：正文 sha256 一致（{0}…）' -f $bodyHash.Substring(0, 16))
        exit 0
    }
    Write-Host '  x   产物已过期（源码改过但没重新生成）' -ForegroundColor Red
    Write-Host ("      产物内记录：{0}" -f $hit.Groups[1].Value)
    Write-Host ("      当前源码得：{0}" -f $bodyHash)
    Write-Host ("      修法      ：{0}" -f $buildScriptDisplay)
    exit 2
}

Write-Step '[6/6] 写出产物并自校验'

if (-not (Test-Path -LiteralPath $OutDir)) {
    New-Item -ItemType Directory -Force -Path $OutDir | Out-Null
}
# 产物统一 LF：脚本自身的换行风格可能经 here-string 泄漏进来，而回读校验会归一化
$content = $content -replace "`r`n", "`n"
$content = $content -replace "`r", "`n"

[System.IO.File]::WriteAllText($OutFile, $content, [System.Text.UTF8Encoding]::new($false))

# 回读自校验：内容、编码、换行都必须原样落地
$readback = Read-SourceText $OutFile
if ($readback -cne $content) { Die '回读内容与生成内容不一致（编码或换行被改写了？）' }
$head2 = [System.IO.File]::ReadAllBytes($OutFile)
if ($head2.Length -gt 2 -and $head2[0] -eq 0xEF -and $head2[1] -eq 0xBB -and $head2[2] -eq 0xBF) { Die '产物被写成了 UTF-8 BOM' }
if ($readback.Contains("`r")) { Die '产物里出现了 CR，本仓库统一 LF' }
$final = Get-Item -LiteralPath $OutFile
Write-Ok ("已写出：{0}" -f $OutFile)
Write-Ok ("大小：{0}（源合计 {1}，体积比 {2:N2}x）" -f (Format-KB $final.Length), (Format-KB $totalSrcBytes), ($final.Length / [double]$totalSrcBytes))
Write-Ok ("正文 sha256：{0}" -f $bodyHash)
Write-Ok ("顶层符号：{0} 个；同名冲突重命名：{1} 处" -f $finalOwner.Count, $renameCount)

# 顺手检查验证页是否还指向正确的 bundle 名（改名/搬家时立刻发现）
$testPage = Join-Path $OutDir 'engine-test.html'
if (Test-Path -LiteralPath $testPage) {
    if (-not (Read-SourceText $testPage).Contains('src="./engine.bundle.js"')) {
        Write-Warn 'engine-test.html 里没有 <script src="./engine.bundle.js">，验证页可能已失效'
    }
} else {
    Write-Warn '没有找到 engine-test.html（验证页缺失，_tools/verify-engine-bundle.ps1 会失败）'
}

Write-Host "`n✅ bundle 生成完成" -ForegroundColor Green
Write-Host "   产物: $OutFile" -ForegroundColor Green
Write-Host "   验证: $buildScriptDisplay -Check" -ForegroundColor Green
