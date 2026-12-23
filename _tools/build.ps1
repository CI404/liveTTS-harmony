# 一键编译 + 签名 + 安装
#
# 为什么需要这个脚本：
#   DevEco 的签名配置（build-profile.json5 里的签名口令字段）是加密的。
#   本脚本不改 DevEco 配置，而是先用 hvigor 编出 unsigned HAP，再用 hap-sign-tool 签名。
#   所以流程改成：
#     1. hvigor 编译出 unsigned HAP（build-profile.json5 里已无 signingConfig）
#     2. hap-sign-tool 手动签名（用正确的 .p12 + .p7b + 明文密码）
#     3. hdc 安装
#
# 用法：
#   .\build.ps1              # 编译 + 签名 + 安装
#   .\build.ps1 -NoInstall   # 只编译签名，不装
#   .\build.ps1 -Clean       # 先清 res 缓存（大资源改动后必须）
#
# 构建 flavor（见 docs/BUILD_FLAVOR.md）：
#   .\build.ps1 -NoInstall              # local（默认）= 上架版（商店版）：纯本地、无 INTERNET、无内置 Live2D 运行时、无联网入口
#   .\build.ps1 -NoInstall -Flavor cloud   # cloud = GitHub 版（云端版，GitHub Release 分发）：INTERNET + 云端 LLM/联网工具；Core 自备（见 README）
#   也可用环境变量：$env:BUILD_FLAVOR='cloud'; .\build.ps1 -NoInstall
#   两个 flavor 是**同一个应用包**：bundleName 都是 com.livetts.app、label 都是 $string:app_name（LiveTTS），
#   两 flavor 同包名同版本；证书由使用者自备（默认读取 credentials/ 下的 p12/cer/p7b，见下方变量）。
#   （当前 2.0.1 / 2000001）。不能同机并存：安装一个会覆盖另一个，但同一沙箱 files/ 和公共目录
#   Download/com.livetts.app 保留（记忆/Key/卡片不丢）。
#   cloud 构建期间只临时替换 entry\src\main\module.json5 ← module.cloud.json5（多 INTERNET 权限）；
#   构建结束（无论成败）在 finally 里恢复并做 SHA256 校验。AppScope\app.json5 两 flavor 共用、不切换。
#   产物：entry\build\<target>\outputs\<target>\entry-<target>-unsigned.hap（签名后另有 -signed.hap）。
#
# 签名：
#   两 flavor 默认读取 credentials\livetts.p12 / livetts-debug.cer / LiveTTS-debugDebug.p7b（自备）。
#   密码从环境变量 LIVETTS_KEY_PWD 或 credentials\password.txt 读取，不写入脚本。
#   -ProfileFile 可覆盖 .p7b；详见 README「签名」。

param(
    [switch]$NoInstall,
    [switch]$Clean,
    [switch]$ForceReinstall,
    # 手动指定签名 Profile（.p7b）；不传时两 flavor 都用 credentials\LiveTTS-debugDebug.p7b
    [string]$ProfileFile = '',
    # '' = 不指定（读环境变量 BUILD_FLAVOR，再默认 local）
    [string]$Flavor = ''
)

$ErrorActionPreference = 'Continue'
# 改名安全：按脚本位置推项目根，写死路径会在项目改名后编到别处去
$root = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
# flavor：参数 > 环境变量 BUILD_FLAVOR > local（商店版）
if (-not $PSBoundParameters.ContainsKey('Flavor') -and $env:BUILD_FLAVOR) {
    $Flavor = $env:BUILD_FLAVOR
}
$Flavor = ($Flavor + '').Trim().ToLower()
if ($Flavor.Length -eq 0) { $Flavor = 'local' }
if ($Flavor -ne 'local' -and $Flavor -ne 'cloud') {
    Write-Host "  x 未知 flavor: '$Flavor'（只支持 local / cloud，见 docs/BUILD_FLAVOR.md）" -ForegroundColor Red
    exit 1
}
$flavorLabel = if ($Flavor -eq 'cloud') { '不上架版（云端版，GitHub 分发）' } else { '上架版（商店版，纯本地）' }
# hvigor 的 product / target 名：local flavor 对应 default（默认产物目录 entry\build\default），
# cloud flavor 对应 cloud。输出目录与产物名都跟 target 名走。
$productName = if ($Flavor -eq 'cloud') { 'cloud' } else { 'default' }
$targetName = $productName
$buildDir = "$root\entry\build\$productName"
$res = "$buildDir\intermediates\res"
$devEco = 'C:\Program Files\Huawei\DevEco Studio'
$node = "$devEco\tools\node\node.exe"
$hvigor = "$devEco\tools\hvigor\bin\hvigorw.js"
$java = "$devEco\jbr\bin\java.exe"
$signTool = "$devEco\sdk\default\openharmony\toolchains\lib\hap-sign-tool.jar"
$hdc = "$devEco\sdk\default\openharmony\toolchains\hdc.exe"
$device = if ($env:LIVETTS_DEVICE) { $env:LIVETTS_DEVICE.Trim() } else { '' }

# ---------- 包名 / flavor 契约（2026-12-19：两 flavor 同包名 com.livetts.app、同证书、同版本） ----------
$bundleName = 'com.livetts.app'
$expectedLabel = '$string:app_name'
$appJson = "$root\AppScope\app.json5"

$cred = "$root\credentials"
$p12 = "$cred\livetts.p12"
$cer = "$cred\livetts-debug.cer"
$p7b = "$cred\LiveTTS-debugDebug.p7b"
# 签名 profile：两 flavor 共用 credentials\LiveTTS-debugDebug.p7b（bundle-name=com.livetts.app）
$signProfile = $p7b
if ($ProfileFile -ne '') {
    if (-not (Test-Path -LiteralPath $ProfileFile)) {
        Write-Host "  x 指定的签名 Profile 不存在: $ProfileFile" -ForegroundColor Red
        exit 1
    }
    $signProfile = (Resolve-Path -LiteralPath $ProfileFile).Path
}
# ⚠️ 不要叫 $pwd：它是 PowerShell 的自动变量（当前目录）。
# 若把密码变量命名成 $pwd，Set-Location 之后传下去的 keystore 密码会变成路径 →
# 11014003 keystore password was incorrect。签名密码从环境变量 LIVETTS_KEY_PWD 读取；
# 也支持 credentials\password.txt（单行）。均未设置时在环境校验阶段报错退出。
$ksPwd = $env:LIVETTS_KEY_PWD
if ([string]::IsNullOrWhiteSpace($ksPwd)) {
    $pwdFile = Join-Path $cred 'password.txt'
    if (Test-Path -LiteralPath $pwdFile) {
        $ksPwd = ([System.IO.File]::ReadAllText($pwdFile, [System.Text.Encoding]::UTF8)).Trim()
    }
}
$keyAlias = if ($env:LIVETTS_KEY_ALIAS) { $env:LIVETTS_KEY_ALIAS.Trim() } else { 'livetts' }

$unsignedDir = "$buildDir\outputs\$targetName"
$unsignedHap = "$unsignedDir\entry-$targetName-unsigned.hap"
$signedHap = "$unsignedDir\entry-$targetName-signed.hap"

function Step($n, $msg) { Write-Host "`n[$n] $msg" -ForegroundColor Cyan }
function Rel([string]$p) {
    if ($p.StartsWith($root + '\')) { return $p.Substring($root.Length + 1) }
    return $p
}
function Sha256OfFile([string]$p) {
    return (Get-FileHash -LiteralPath $p -Algorithm SHA256).Hash
}
function Read-TextUtf8([string]$p) {
    return [System.IO.File]::ReadAllText($p, [System.Text.Encoding]::UTF8)
}
function Get-Json5BundleName([string]$path) {
    $t = Read-TextUtf8 $path
    $t = [regex]::Replace($t, '/\*[\s\S]*?\*/', '')
    $t = [regex]::Replace($t, '(?m)//.*$', '')
    $m = [regex]::Match($t, '"bundleName"\s*:\s*"([^"]+)"')
    if ($m.Success) { return $m.Groups[1].Value }
    return ''
}
function Get-Json5Label([string]$path) {
    $t = Read-TextUtf8 $path
    $t = [regex]::Replace($t, '/\*[\s\S]*?\*/', '')
    $t = [regex]::Replace($t, '(?m)//.*$', '')
    $m = [regex]::Match($t, '"label"\s*:\s*"([^"]+)"')
    if ($m.Success) { return $m.Groups[1].Value }
    return ''
}
# p7b 是 PKCS#7 包着 profile JSON：取其中第一个 "bundle-name" 字段（只用来看绑定关系，不验签）
function Get-ProfileBundleName([string]$p7bPath) {
    try {
        $bytes = [System.IO.File]::ReadAllBytes($p7bPath)
        $txt = [System.Text.Encoding]::UTF8.GetString($bytes)
        $m = [regex]::Match($txt, '"bundle-name"\s*:\s*"([^"]+)"')
        if ($m.Success) { return $m.Groups[1].Value }
    } catch {
        # 读不了就当未知
        return ''
    }
    return ''
}
Add-Type -AssemblyName System.IO.Compression.FileSystem -ErrorAction SilentlyContinue
function Get-HapEntryText([string]$hapPath, [string]$entryName) {
    $zip = [System.IO.Compression.ZipFile]::OpenRead($hapPath)
    try {
        $entry = $zip.GetEntry($entryName)
        if ($null -eq $entry) { return '' }
        $sr = New-Object System.IO.StreamReader($entry.Open(), [System.Text.Encoding]::UTF8)
        try { return $sr.ReadToEnd() } finally { $sr.Close() }
    } finally {
        $zip.Dispose()
    }
}
# 校验 HAP 的 module.json / pack.info：bundleName=com.livetts.app + label=$string:app_name（两 flavor 相同）
function Test-HapManifest([string]$hapPath, [string]$what) {
    $okAll = $true
    try {
        $modTxt = Get-HapEntryText $hapPath 'module.json'
        if ($modTxt.Length -eq 0) {
            Write-Host ("  x " + $what + " 里找不到 module.json") -ForegroundColor Red
            return $false
        }
        $mod = $modTxt | ConvertFrom-Json
        $gotBundle = [string]$mod.app.bundleName
        $gotLabel = [string]$mod.app.label
        if ($gotBundle -eq $bundleName) {
            Write-Host ("  ok " + $what + " module.json bundleName=" + $gotBundle) -ForegroundColor Green
        } else {
            Write-Host ("  x " + $what + " module.json bundleName='" + $gotBundle + "'，期望 '" + $bundleName + "'") -ForegroundColor Red
            $okAll = $false
        }
        if ($gotLabel -eq $expectedLabel) {
            Write-Host ("  ok " + $what + " module.json label=" + $gotLabel) -ForegroundColor Green
        } else {
            Write-Host ("  x " + $what + " module.json label='" + $gotLabel + "'，期望 '" + $expectedLabel + "'") -ForegroundColor Red
            $okAll = $false
        }
        $packTxt = Get-HapEntryText $hapPath 'pack.info'
        if ($packTxt.Length -eq 0) {
            Write-Host ("  x " + $what + " 里找不到 pack.info") -ForegroundColor Red
            return $false
        }
        $pack = $packTxt | ConvertFrom-Json
        $packBundle = [string]$pack.summary.app.bundleName
        if ($packBundle -eq $bundleName) {
            Write-Host ("  ok " + $what + " pack.info bundleName=" + $packBundle) -ForegroundColor Green
        } else {
            Write-Host ("  x " + $what + " pack.info bundleName='" + $packBundle + "'，期望 '" + $bundleName + "'") -ForegroundColor Red
            $okAll = $false
        }
    } catch {
        Write-Host ("  x 读取/校验 " + $what + " 失败: " + $_.Exception.Message) -ForegroundColor Red
        return $false
    }
    return $okAll
}

# ---------- 0. 环境校验 ----------
Step 0 '环境校验'
foreach ($f in @($node, $hvigor, $java, $signTool, $hdc)) {
    if (-not (Test-Path $f)) { Write-Host "  x 缺少: $f" -ForegroundColor Red; exit 1 }
}
foreach ($f in @($p12, $cer, $p7b)) {
    if (-not (Test-Path $f)) { Write-Host "  x 缺少: $f" -ForegroundColor Red; exit 1 }
}
if ([string]::IsNullOrWhiteSpace($ksPwd)) {
    Write-Host '  x 未找到签名密码：请设置环境变量 LIVETTS_KEY_PWD，或写入 credentials\password.txt' -ForegroundColor Red
    exit 1
}
Write-Host '  ok 所有工具和证书都在'
Write-Host ("  flavor: " + $Flavor + "（" + $flavorLabel + "） bundleName=" + $bundleName + " label=" + $expectedLabel) -ForegroundColor Cyan

# AppScope/app.json5 是两个 flavor 共用的应用级清单（2026-12-19 起不再有单独的 cloud 应用级清单）：
# 先确认 bundleName=com.livetts.app、label=$string:app_name，再记录 SHA256，供构建后校验未被改动。
if (-not (Test-Path -LiteralPath $appJson)) {
    Write-Host "  x 缺少 AppScope/app.json5" -ForegroundColor Red
    exit 1
}
$appBundle = Get-Json5BundleName $appJson
if ($appBundle -ne 'com.livetts.app') {
    Write-Host ("  x AppScope/app.json5 的 bundleName='" + $appBundle + "'，期望 com.livetts.app（两 flavor 统一包名）") -ForegroundColor Red
    exit 1
}
$appLabel = Get-Json5Label $appJson
if ($appLabel -ne '$string:app_name') {
    Write-Host ("  x AppScope/app.json5 的 label='" + $appLabel + "'，期望 `$string:app_name") -ForegroundColor Red
    exit 1
}
$appHashBefore = Sha256OfFile $appJson
Write-Host ("  ok 构建前 AppScope/app.json5：bundleName=" + $appBundle + " label=" + $appLabel + "（两 flavor 共用，SHA256=" + $appHashBefore + "）")

# ---------- 1. 可选：清理 res 缓存 ----------
# 为什么：restool 删除大文件（88MB 的 mel2wav.ms / 2.4GB 模型）时会失败，
# 报 11204003 "Failed to delete the directory or file"。
# 构建前杀掉 node 进程再强删，是唯一可靠的办法。
if ($Clean -or (Test-Path $res)) {
    Step 1 '清理 res 缓存（防 11204003）'
    Get-Process -Name node -ErrorAction SilentlyContinue | Stop-Process -Force -ErrorAction SilentlyContinue
    Start-Sleep -Seconds 2
    if (Test-Path $res) {
        cmd /c "rmdir /s /q `"$res`"" 2>&1 | Out-Null
        Start-Sleep -Seconds 1
    }
    Write-Host ("  ok res 存在: " + (Test-Path $res))
}

# ---------- 2. 编译 unsigned ----------
Step 2 ('编译（hvigor，无签名，flavor=' + $Flavor + ' bundleName=' + $bundleName + '）')
$env:DEVECO_SDK_HOME = "$devEco\sdk"
Set-Location $root
$hvigorArgs = @('--mode', 'module', '-p', ('product=' + $productName), '-p', ('module=entry@' + $targetName), 'assembleHap', '--no-daemon')
$moduleJson = "$root\entry\src\main\module.json5"
$cloudModuleJson = "$root\entry\src\main\module.cloud.json5"
$coreLibDir = "$root\entry\src\main\resources\rawfile\web\lib"
# 商店版（local）不内置任何 Live2D 运行时：Core 与 Cubism4 Framework 一起在构建期间临时移出
# （2026-12-17 决定：cubism4.min.js 也从 local HAP 剔除；pixi.min.js 保留）。
# 源码保留这些文件供 cloud 构建内置（构建结束后 finally 按字节恢复）。
$localExcludedLibNames = @('live2dcubismcore.r5.min.js', 'live2dcubismcore.min.js', 'cubism4.min.js')
$localManifestText = ''
$swapped = $false
$appRestoreOk = $true
$coreBackup = @{}
$out = @()

# 联网版（cloud / GitHub 版）构建时必须内置 R5 Core；缺文件直接报错，避免产出「没 Core 的联网包」。
if ($Flavor -eq 'cloud') {
    $needCore = Join-Path $coreLibDir 'live2dcubismcore.r5.min.js'
    if (-not (Test-Path -LiteralPath $needCore)) {
        Write-Host ('  x 缺少联网版内置 Core: ' + $needCore) -ForegroundColor Red
        exit 1
    }
    $needFramework = Join-Path $coreLibDir 'cubism4.min.js'
    if (-not (Test-Path -LiteralPath $needFramework)) {
        Write-Host ('  x 缺少联网版内置 Cubism 4 框架: ' + $needFramework) -ForegroundColor Red
        exit 1
    }
}
try {
    Write-Host '  ok 两个 flavor 共用 AppScope/app.json5（com.livetts.app / $string:app_name），不切换'
    if ($Flavor -eq 'cloud') {
        # 联网版：临时把 module.json5 换成含 INTERNET 的联网版清单（构建结束必恢复）。
        if (-not (Test-Path $cloudModuleJson)) {
            Write-Host "  x 缺少联网版清单: $cloudModuleJson" -ForegroundColor Red
            exit 1
        }
        $localManifestText = [System.IO.File]::ReadAllText($moduleJson, [System.Text.Encoding]::UTF8)
        $cloudManifestText = [System.IO.File]::ReadAllText($cloudModuleJson, [System.Text.Encoding]::UTF8)
        [System.IO.File]::WriteAllText($moduleJson, $cloudManifestText, (New-Object System.Text.UTF8Encoding($false)))
        $swapped = $true
        Write-Host '  ok 已临时启用联网版清单（含 ohos.permission.INTERNET）' -ForegroundColor Yellow
        Write-Host '  ok 联网版将内置 rawfile/web/lib/{live2dcubismcore.r5.min.js, live2dcubismcore.min.js, cubism4.min.js}' -ForegroundColor Cyan
    } else {
        # 商店版：清单必须不含 INTERNET；若上次构建异常残留了联网清单，明确报错而不是带病构建。
        if ((Get-Content -Raw -Encoding UTF8 $moduleJson) -match '"name"\s*:\s*"ohos\.permission\.INTERNET"') {
            Write-Host '  x module.json5 里出现了 ohos.permission.INTERNET（商店版不允许）；请先恢复商店版清单' -ForegroundColor Red
            exit 1
        }
        # 商店版（local）不内置 Live2D 运行时（Core + Cubism4 Framework）：构建期间把 rawfile 里的
        # live2dcubismcore*.js 与 cubism4.min.js 一起临时移出（finally 恢复源码），
        # 这样 HAP / res 产物不含这两个运行时；pixi.min.js 保留不动；源码保留给 cloud 构建使用。
        foreach ($cn in $localExcludedLibNames) {
            $cp = Join-Path $coreLibDir $cn
            if (Test-Path -LiteralPath $cp) {
                $coreBackup[$cp] = [System.IO.File]::ReadAllBytes($cp)
                Remove-Item -LiteralPath $cp -Force
            }
        }
        foreach ($cn in $localExcludedLibNames) {
            if (Test-Path -LiteralPath (Join-Path $coreLibDir $cn)) {
                Write-Host ('  x 无法从 rawfile 移除 ' + $cn + '（商店版不允许内置 Live2D 运行时）') -ForegroundColor Red
                exit 1
            }
        }
        Write-Host ('  ok 已临时移除 rawfile 中的 Live2D 运行时（Core + cubism4.min.js，共 ' + $coreBackup.Count + ' 个文件，构建后恢复源码；pixi.min.js 保留）') -ForegroundColor Yellow
    }
    $out = & $node $hvigor @hvigorArgs 2>&1
} finally {
    # 两 flavor 都不应改动 AppScope/app.json5：构建后比对 SHA256
    $afterHash = Sha256OfFile $appJson
    if ($afterHash -eq $appHashBefore) {
        Write-Host ("  ok 构建后 AppScope/app.json5 原样未变（SHA256=" + $afterHash + "）") -ForegroundColor Cyan
    } else {
        $appRestoreOk = $false
        Write-Host ("  x AppScope/app.json5 在构建期间被改动：before=" + $appHashBefore + " after=" + $afterHash) -ForegroundColor Red
    }
    if ($swapped) {
        # 无论编译成功/失败/中断，都恢复商店版清单（module.json5 是商店包的唯一清单）
        [System.IO.File]::WriteAllText($moduleJson, $localManifestText, (New-Object System.Text.UTF8Encoding($false)))
        Write-Host '  ok 已恢复商店版清单（module.json5 不含 INTERNET）' -ForegroundColor Cyan
    }
    if ($coreBackup.Count -gt 0) {
        # 无论编译成功/失败/中断，都恢复源码里的 Core（cloud 构建依赖它；商店版只是打包时排除）
        foreach ($key in @($coreBackup.Keys)) {
            [System.IO.File]::WriteAllBytes($key, $coreBackup[$key])
        }
        Write-Host ('  ok 已恢复 rawfile 中的 Live2D Core 源码（' + $coreBackup.Count + ' 个文件）') -ForegroundColor Cyan
    }
}
if (-not $appRestoreOk) {
    Write-Host '  x AppScope/app.json5 状态校验失败，停止后续签名/安装' -ForegroundColor Red
    exit 1
}
$ok = $out | Select-String -Pattern 'BUILD SUCCESSFUL'
if (-not $ok) {
    $out | Select-String -Pattern 'ERROR|Error Message|BUILD FAILED' | Select-Object -First 10 | ForEach-Object { Write-Host ('  ' + $_.Line) -ForegroundColor Red }
    Write-Host '  编译失败' -ForegroundColor Red
    exit 1
}
$out | Select-String -Pattern 'BUILD SUCCESSFUL' | ForEach-Object { Write-Host ('  ' + $_.Line.Trim()) -ForegroundColor Green }

if (-not (Test-Path $unsignedHap)) {
    # 产物名按 target 命名；找不到期望名字时退而扫描该 flavor 输出目录里的 *-unsigned.hap
    $auto = Get-ChildItem -LiteralPath $unsignedDir -Filter '*-unsigned.hap' -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($auto) {
        $unsignedHap = $auto.FullName
        $signedHap = $auto.FullName -replace '-unsigned\.hap$', '-signed.hap'
    } else {
        Write-Host "  x 没找到 unsigned HAP: $unsignedHap" -ForegroundColor Red
        exit 1
    }
}

# 编译产物清单核对：bundleName / label 必须与 flavor 约定一致，否则不进入签名
Write-Host ("`n  校验 unsigned HAP 清单: " + (Rel $unsignedHap)) -ForegroundColor Cyan
if (-not (Test-HapManifest $unsignedHap 'unsigned HAP')) {
        Write-Host '  x unsigned HAP 的 bundleName/label 不符合约定（com.livetts.app / $string:app_name；构建缓存有问题？）' -ForegroundColor Red
    exit 1
}
$unsignedMeta = Get-Item -LiteralPath $unsignedHap

# ---------- 3. 手动签名 ----------
Step 3 '手动签名（hap-sign-tool）'
$profileBundle = Get-ProfileBundleName $signProfile
$profileMismatch = $profileBundle -ne $bundleName
Write-Host ("  签名 profile: " + (Rel $signProfile) + "（bundle-name=" + $profileBundle + "）")
if ($profileMismatch) {
    Write-Host ("  ! 该 profile 绑定 " + $profileBundle + "，与目标 bundleName " + $bundleName + " 不一致（签名预计失败；仍执行一次以记录工具原始报错）") -ForegroundColor Yellow
}
if (Test-Path $signedHap) { Remove-Item $signedHap -Force }
$signOut = & $java -jar $signTool sign-app `
    -keyAlias $keyAlias -signAlg 'SHA256withECDSA' -mode 'localSign' `
    -appCertFile $cer -profileFile $signProfile `
    -inFile $unsignedHap -keystoreFile $p12 -outFile $signedHap `
    -keyPwd $ksPwd -keystorePwd $ksPwd 2>&1
$signText = (@($signOut) | ForEach-Object { $_.ToString() }) -join "`n"
$signOk = $false
if (Test-Path $signedHap) {
    if ($profileMismatch) {
        # 签名工具可能不校验 bundle-name 就产出 signed HAP；这种包装不上，不能当成交付物
        Write-Host ("  ! 签名工具产出了 signed HAP，但 profile 绑定 " + $profileBundle + " ≠ " + $bundleName + "，该包不可用，已删除") -ForegroundColor Red
        Remove-Item -LiteralPath $signedHap -Force -ErrorAction SilentlyContinue
    } else {
        Write-Host '  校验 signed HAP 清单:' -ForegroundColor Cyan
        if (Test-HapManifest $signedHap 'signed HAP') {
            $signOk = $true
        } else {
            Write-Host '  ! signed HAP 清单校验失败，已删除' -ForegroundColor Red
            Remove-Item -LiteralPath $signedHap -Force -ErrorAction SilentlyContinue
        }
    }
}
if ($signOk) {
    $mb = [math]::Round((Get-Item $signedHap).Length / 1MB, 2)
    $bytes = (Get-Item $signedHap).Length
    Write-Host ("  ok 签名完成: " + $mb + " MB（" + $bytes + " B） -> " + (Rel $signedHap)) -ForegroundColor Green
} else {
    if ($profileMismatch) {
        Write-Host '  签名失败：Profile 的 bundle-name 与目标包名不一致（hap-sign-tool 的 Sign Hap success 不代表设备可安装）。工具输出：' -ForegroundColor Red
    } else {
        Write-Host '  签名失败，hap-sign-tool 输出：' -ForegroundColor Red
    }
    $signText -split "`n" | Where-Object { $_.Trim().Length -gt 0 } | Select-Object -Last 14 | ForEach-Object {
        Write-Host ('    ' + $_.TrimEnd()) -ForegroundColor Red
    }
    Write-Host ('  当前 profile 绑定: ' + $profileBundle + '；目标 bundleName: ' + $bundleName) -ForegroundColor Red
    Write-Host '  签名失败' -ForegroundColor Red
    exit 1
}

# ---------- 4. 安装 ----------
if (-not $NoInstall) {
    if (-not (Test-Path $signedHap)) {
        Write-Host "`n  x 没有可安装的 signed HAP（签名失败）。请检查 Profile 后重试，或先用 -NoInstall。" -ForegroundColor Red
        exit 1
    }
    Step 4 '安装到设备'
    if ([string]::IsNullOrWhiteSpace($device)) {
        Write-Host '  x 未设置 LIVETTS_DEVICE（hdc 目标序列号）。只想编译/签名请加 -NoInstall。' -ForegroundColor Red
        exit 1
    }
    $devList = & $hdc list targets 2>&1
    if (-not (($devList -join [Environment]::NewLine).Contains($device))) {
        Write-Host "  x 设备未连接（期望 $device）" -ForegroundColor Red
        Write-Host ($devList | ForEach-Object { '    ' + $_ })
        exit 1
    }
    # ★ 不卸载！用 `install -r` 覆盖安装，保留应用数据（模型、卡、授权目录）。
    #
    # 为什么之前要卸载：我以为「签名变了必须先卸」（对应 9568320）。
    # 但实际只要**签名相同**（我们每次都用同一套 p12/p7b 手动签名），
    # `install -r` 就能直接升级，数据全部保留。
    # 每次卸载会清空沙箱 → 模型丢了、卡丢了、download_dir.txt 也丢了。
    #
    # ★★ 2026-11-29 修正：以前这里「-r 失败就自动卸载重装」是**危险默认值**。
    #    实际发生过一次：install -r 明明成功（输出 "msg:install bundle successfully."），
    #    但判定逻辑没匹配上，于是走了卸载分支 —— 差点把 2.4 GB 模型和已装卡清掉。
    #    现在改成：**永不自动卸载**；确实需要清装时由人显式加 -ForceReinstall。
    $instOut = & $hdc -t $device install -r $signedHap 2>&1
    # 把输出统一成纯文本再判断：hdc 的 stderr 会变成 ErrorRecord，
    # 直接 `-join` 可能拿不到 msg 字段里的 "successfully"。
    $instText = (@($instOut) | ForEach-Object { $_.ToString() }) -join "`n"

    if ($instText -match '(?i)success') {
        Write-Host '  ok 安装成功（覆盖安装，数据保留）' -ForegroundColor Green
    } elseif ($ForceReinstall) {
        Write-Host '  按 -ForceReinstall 要求卸载重装（会清空沙箱数据）...' -ForegroundColor Yellow
        # 卸载当前包（两 flavor 同一个 bundleName=com.livetts.app）
        & $hdc -t $device uninstall $bundleName 2>&1 | Out-Null
        Start-Sleep -Seconds 2
        $instOut = & $hdc -t $device install $signedHap 2>&1
        $instText = (@($instOut) | ForEach-Object { $_.ToString() }) -join "`n"
        if ($instText -match '(?i)success') {
            Write-Host '  ok 重装成功（数据已清）' -ForegroundColor Green
        } else {
            $instText -split "`n" | ForEach-Object { Write-Host ('  ' + $_) -ForegroundColor Red }
            Write-Host '  重装失败' -ForegroundColor Red
            exit 1
        }
    } else {
        Write-Host '  安装失败，hdc 原始输出：' -ForegroundColor Red
        $instText -split "`n" | ForEach-Object { if ($_.Trim()) { Write-Host ('  ' + $_) -ForegroundColor Red } }
        Write-Host '' 
        if ($instText -match '9568320|9568289|signature|签名') {
            Write-Host '  看起来是签名冲突。若确认要清空数据重装：' -ForegroundColor Yellow
            Write-Host '    .\_tools\build.ps1 -ForceReinstall' -ForegroundColor Yellow
            Write-Host '  注意：会删掉沙箱里的模型副本、已装卡、目录授权记录（公共目录里的源文件不受影响）。' -ForegroundColor Yellow
        } else {
            Write-Host '  不是签名冲突。先别急着卸载，看上面的报错。' -ForegroundColor Yellow
        }
        exit 1
    }
}

Write-Host "`n✅ 全部完成（flavor=$Flavor，$flavorLabel，bundleName=$bundleName）" -ForegroundColor Green
Write-Host ("   AppScope/app.json5 最终 SHA256: " + (Sha256OfFile $appJson) + "（构建前 " + $appHashBefore + "）")
if (Test-Path $signedHap) {
    Write-Host ("   产物: " + (Rel $signedHap) + "（" + [math]::Round((Get-Item $signedHap).Length / 1MB, 2) + " MB，已签名）")
} else {
    Write-Host ("   产物: " + (Rel $unsignedHap) + "（" + [math]::Round($unsignedMeta.Length / 1MB, 2) + " MB，未签名）") -ForegroundColor Yellow
}
