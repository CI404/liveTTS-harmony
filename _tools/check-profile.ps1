# 检查签名 Profile 里有没有「天气服务」能力
#
# 为什么需要这个：
#   Weather Service Kit 的 1011900001 "Capability is not configured"
#   唯一可能的原因是 **Profile 里没有被授权天气服务能力**（不是权限问题、不是代码问题）。
#   天气服务会对 Profile 文件做鉴权，Profile 是 AGC 签发的，本地改不了。
#
# 判据（关键）：
#   "app-services-capabilities" 里必须出现天气服务相关项。
#   现在只有 com.huawei.service.iap（支付），所以必然 1011900001。
#
# 用法：
#   .\check-profile.ps1                       # 检查默认的 credentials\LiveTTS-debugDebug.p7b
#   .\check-profile.ps1 -Path <新p7b路径>      # 检查你从 AGC 重新下载的 Profile

param(
    [string]$Path = (Join-Path (Split-Path $PSScriptRoot -Parent) 'credentials\LiveTTS-debugDebug.p7b')
)

$ErrorActionPreference = 'Continue'

if (-not (Test-Path $Path)) {
    Write-Host "找不到 Profile: $Path" -ForegroundColor Red
    exit 1
}

Write-Host "检查: $Path" -ForegroundColor Cyan
Write-Host ""

# p7b 是 PKCS#7，里面包了一段 JSON（Profile 本体）
$bytes = [System.IO.File]::ReadAllBytes($Path)
$txt = [System.Text.Encoding]::UTF8.GetString($bytes)
$start = $txt.IndexOf('{')
if ($start -lt 0) {
    Write-Host "  这不是有效的 Profile（找不到 JSON 段）" -ForegroundColor Red
    exit 1
}

# 从第一个 { 开始做括号配平，取出完整 JSON（后面还有证书二进制，不能直接 rfind '}'）
$depth = 0
$end = -1
$inStr = $false
$esc = $false
for ($i = $start; $i -lt $txt.Length; $i++) {
    $c = $txt[$i]
    if ($esc) { $esc = $false; continue }
    if ($c -eq '\') { $esc = $true; continue }
    if ($c -eq '"') { $inStr = -not $inStr; continue }
    if ($inStr) { continue }
    if ($c -eq '{') { $depth++ }
    elseif ($c -eq '}') {
        $depth--
        if ($depth -eq 0) { $end = $i; break }
    }
}

if ($end -lt 0) {
    Write-Host "  JSON 段不完整" -ForegroundColor Red
    exit 1
}

$json = $txt.Substring($start, $end - $start + 1)
try {
    $p = $json | ConvertFrom-Json
} catch {
    Write-Host ("  JSON 解析失败: " + $_.Exception.Message) -ForegroundColor Red
    exit 1
}

Write-Host "=== 基本信息 ==="
Write-Host ("  bundle-name : " + $p.'bundle-info'.'bundle-name')
Write-Host ("  type        : " + $p.type)                       # debug / release
Write-Host ("  apl         : " + $p.'bundle-info'.apl)           # normal / system_basic
Write-Host ("  issuer      : " + $p.issuer)
Write-Host ""

Write-Host "=== ACL（受限权限）==="
$acls = @()
if ($p.acls -and $p.acls.'allowed-acls') { $acls = @($p.acls.'allowed-acls') }
if ($acls.Count -eq 0) {
    Write-Host "  （空）"
} else {
    foreach ($a in $acls) { Write-Host ("  " + $a) }
}
Write-Host ""

Write-Host "=== 已开通的服务能力（天气的关键就在这一栏）==="
$svc = $null
if ($p.'app-services-capabilities') { $svc = $p.'app-services-capabilities' }
if ($null -eq $svc) {
    Write-Host "  没有 app-services-capabilities 字段" -ForegroundColor Yellow
} else {
    $names = @($svc.PSObject.Properties.Name)
    if ($names.Count -eq 0) {
        Write-Host "  （空）"
    } else {
        foreach ($n in $names) { Write-Host ("  " + $n) }
    }
}
Write-Host ""

# ---- 结论 ----
$hasWeather = $false
$svcText = ''
if ($svc) {
    $svcText = ($svc | ConvertTo-Json -Depth 8 -Compress)
    if ($svcText -match '(?i)weather') { $hasWeather = $true }
}

Write-Host "=== 结论 ==="
if ($hasWeather) {
    Write-Host "  这个 Profile 里【有】天气服务能力。" -ForegroundColor Green
    Write-Host "  如果天气仍然报 1011900001，那就不是 Profile 的问题了，请把 App 日志发我。"
} else {
    Write-Host "  这个 Profile 里【没有】天气服务能力。" -ForegroundColor Yellow
    Write-Host ""
    Write-Host "  这就是 1011900001 的直接原因。要做的是："
    Write-Host "    1) AGC -> 开发与服务 -> 我的项目 -> 选 com.livetts.app"
    Write-Host "       -> 「开放能力管理」（旧版叫「API 管理」）"
    Write-Host "       -> 勾选「天气服务 / Weather Service Kit」-> 保存"
    Write-Host "    2) AGC -> 证书、APP ID 和 Profile -> Profile -> 重新申请（新建一个）"
    Write-Host "       天气服务对 Profile 做鉴权，旧 Profile 不会自动获得新能力。"
    Write-Host "    3) 把新的 .p7b 覆盖到 credentials\LiveTTS-debugDebug.p7b"
    Write-Host "    4) 再跑一次本脚本，确认这一栏出现 weather 字样"
    Write-Host ""
    Write-Host "  如果在第 1 步找不到「天气服务」开关："
    Write-Host "    官方文档自己写着「Weather Service Kit 当前仅面向系统应用开放，暂不对外开放」，"
    Write-Host "    个人开发者需要走邮件/工单申请接入资格，审核通过后开关才会出现。"
}
