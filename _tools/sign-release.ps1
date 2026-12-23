# sign-release.ps1 - 用自备的 release Profile 给两个 flavor 的 unsigned HAP 签名（可选）
#
# 输入（先运行 _tools\build.ps1 -NoInstall [-Flavor cloud|local] 生成 unsigned HAP）：
#   local -> entry\build\default\outputs\default\entry-default-unsigned.hap
#   cloud -> entry\build\cloud\outputs\cloud\entry-cloud-unsigned.hap
# 输出：
#   dist\release\LiveTTS-<ver>-github-signed.hap
#   dist\release\LiveTTS-<ver>-store-signed.hap
# 证书（自备，不随仓库分发）：
#   credentials\release\release.p12  release.cer  Release-Profile.p7b
# 密码：环境变量 LIVETTS_RELEASE_KEY_PWD（必填；不写入脚本、不回显）
# 别名：-KeyAlias，或环境变量 LIVETTS_RELEASE_KEY_ALIAS，默认 livetts_release
# 说明：Release Profile / 证书需与包名 com.livetts.app 匹配；商店上架签名应使用
#       AppGallery Connect 签发的 release Profile。没有自备证书时请改用 DevEco Studio 签名。
param(
    [string]$Version = '',
    [string]$KeyAlias = ''
)
$ErrorActionPreference = 'Continue'
$root = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
$devEco = 'C:\Program Files\Huawei\DevEco Studio'
$java = "$devEco\jbr\bin\java.exe"
$signTool = "$devEco\sdk\default\openharmony\toolchains\lib\hap-sign-tool.jar"
$rel = Join-Path $root 'credentials\release'
$p12 = Join-Path $rel 'release.p12'
$cer = Join-Path $rel 'release.cer'
$profile = Join-Path $rel 'Release-Profile.p7b'

if (-not $Version) {
    $appTxt = [System.IO.File]::ReadAllText((Join-Path $root 'AppScope\app.json5'), [System.Text.Encoding]::UTF8)
    $m = [regex]::Match($appTxt, '"versionName"\s*:\s*"([^"]+)"')
    if ($m.Success) { $Version = $m.Groups[1].Value }
}
if (-not $Version) { Write-Host 'x 无法从 AppScope\app.json5 读取 versionName；请用 -Version 指定'; exit 1 }
if (-not $KeyAlias) {
    $KeyAlias = if ($env:LIVETTS_RELEASE_KEY_ALIAS) { $env:LIVETTS_RELEASE_KEY_ALIAS.Trim() } else { 'livetts_release' }
}
$pass = $env:LIVETTS_RELEASE_KEY_PWD
if ([string]::IsNullOrWhiteSpace($pass)) {
    Write-Host 'x 未设置环境变量 LIVETTS_RELEASE_KEY_PWD（release 密钥库密码）'; exit 1
}
foreach ($f in @($java, $signTool, $p12, $cer, $profile)) {
    if (-not (Test-Path -LiteralPath $f)) { Write-Host ("x 缺少文件: " + $f); exit 1 }
}

$outDir = Join-Path $root 'dist\release'
New-Item -ItemType Directory -Force -Path $outDir | Out-Null
$logDir = Join-Path $outDir 'logs'
New-Item -ItemType Directory -Force -Path $logDir | Out-Null

Add-Type -AssemblyName System.IO.Compression.FileSystem -ErrorAction SilentlyContinue
function Get-HapText([string]$hapPath, [string]$entryName) {
    $zip = [System.IO.Compression.ZipFile]::OpenRead($hapPath)
    try {
        $e = $zip.GetEntry($entryName)
        if ($null -eq $e) { return '' }
        $sr = New-Object System.IO.StreamReader($e.Open(), [System.Text.Encoding]::UTF8)
        try { return $sr.ReadToEnd() } finally { $sr.Close() }
    } finally { $zip.Dispose() }
}

$specs = @(
    @{ flavor = 'cloud'; label = 'GitHub (cloud)'; src = Join-Path $root 'entry\build\cloud\outputs\cloud\entry-cloud-unsigned.hap'; name = "LiveTTS-$Version-github-signed.hap" },
    @{ flavor = 'local'; label = 'Store (local)'; src = Join-Path $root 'entry\build\default\outputs\default\entry-default-unsigned.hap'; name = "LiveTTS-$Version-store-signed.hap" }
)
$allOk = $true
foreach ($s in $specs) {
    Write-Host ("`n== release sign " + $s.flavor + " ==")
    if (-not (Test-Path -LiteralPath $s.src)) {
        Write-Host ("x 缺少 unsigned HAP: " + $s.src + "（请先运行 _tools\build.ps1 -NoInstall -Flavor " + $s.flavor + "）")
        $allOk = $false
        continue
    }
    $out = Join-Path $outDir $s.name
    if (Test-Path -LiteralPath $out) { Remove-Item -LiteralPath $out -Force }
    $signOut = & $java -jar $signTool sign-app -keyAlias $KeyAlias -signAlg 'SHA256withECDSA' -mode 'localSign' -appCertFile $cer -profileFile $profile -inFile $s.src -keystoreFile $p12 -outFile $out -keyPwd $pass -keystorePwd $pass 2>&1 | Out-String
    Set-Content -LiteralPath (Join-Path $logDir ("sign-" + $s.flavor + ".log")) -Value $signOut -Encoding UTF8
    if (-not (Test-Path -LiteralPath $out)) {
        Write-Host ("x sign-app 失败（" + $s.flavor + "）")
        ($signOut -split "`n" | Where-Object { $_ -match 'ERROR|Error|failed|keyAlias' } | Select-Object -First 8) | ForEach-Object { Write-Host ('   ' + $_.Trim()) }
        $allOk = $false
        continue
    }
    # verify-app：提取内嵌 profile + 证书链并核对 bundle-name / profile 类型
    $cc = Join-Path $logDir ("verify-" + $s.flavor + "-chain.cer")
    $pp = Join-Path $logDir ("verify-" + $s.flavor + "-profile.p7b")
    if (Test-Path $cc) { Remove-Item $cc -Force }
    if (Test-Path $pp) { Remove-Item $pp -Force }
    $va = & $java -jar $signTool verify-app -inFile $out -outCertChain $cc -outProfile $pp 2>&1 | Out-String
    Set-Content -LiteralPath (Join-Path $logDir ("verify-" + $s.flavor + ".log")) -Value $va -Encoding UTF8
    if (-not (Test-Path -LiteralPath $pp)) {
        Write-Host ("x verify-app 未提取到 profile（" + $s.flavor + "）")
        ($va -split "`n" | Select-Object -Last 6) | ForEach-Object { Write-Host ('   ' + $_.Trim()) }
        $allOk = $false
        continue
    }
    $ptxt = [System.Text.Encoding]::UTF8.GetString([System.IO.File]::ReadAllBytes($pp))
    $bm = [regex]::Match($ptxt, '"bundle-name"\s*:\s*"([^"]+)"')
    $tm = [regex]::Match($ptxt, '"type"\s*:\s*"([^"]+)"')
    $pb = if ($bm.Success) { $bm.Groups[1].Value } else { '(none)' }
    $pty = if ($tm.Success) { $tm.Groups[1].Value } else { '(none)' }
    $modTxt = Get-HapText $out 'module.json'
    $mod = $modTxt | ConvertFrom-Json
    $mb = [math]::Round((Get-Item -LiteralPath $out).Length / 1MB, 2)
    $bytes = (Get-Item -LiteralPath $out).Length
    $sha = (Get-FileHash -LiteralPath $out -Algorithm SHA256).Hash
    $ok = ($pb -eq 'com.livetts.app') -and ($pty -eq 'release') -and ([string]$mod.app.bundleName -eq 'com.livetts.app') -and ([string]$mod.app.label -eq '$string:app_name')
    if ($ok) {
        Write-Host ("OK " + $s.flavor + " -> " + $s.name + " | " + $bytes + " B (" + $mb + " MB) | SHA256 " + $sha + " | profile bundle=" + $pb + " type=" + $pty + " | module bundle=" + [string]$mod.app.bundleName + " label=" + [string]$mod.app.label)
    } else {
        Write-Host ("x 校验失败（" + $s.flavor + "）：profile bundle=" + $pb + " type=" + $pty + " module bundle=" + [string]$mod.app.bundleName + " label=" + [string]$mod.app.label)
        $allOk = $false
    }
}
if (-not $allOk) { Write-Host "`nrelease signing FAILED"; exit 1 }
Write-Host "`nrelease signing OK (both flavors)"
exit 0
