# 自研引擎 · 全量回归闸门
# 用法：powershell -NoProfile -ExecutionPolicy Bypass -File .\_tools\verify-all.ps1
# 任何一条失败 → 退出码 1。改动引擎后必须先跑这个再谈交付。

$ErrorActionPreference = 'Continue'
$root = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
Set-Location $root

$node = 'C:\Program Files\Huawei\DevEco Studio\tools\node\node.exe'
if (-not (Test-Path $node)) { $node = 'node' }

$suites = @(
  @{ name = 'core+static'; file = 'test\headless.mjs';      min = 146 },
  @{ name = 'spine';       file = 'test\spine.mjs';         min = 219 },
  @{ name = 'image';       file = 'test\image.mjs';         min = 268 },
  @{ name = 'gltf';        file = 'test\gltf.mjs';          min = 262 },
  @{ name = 'live2d';      file = 'test\live2d.mjs';        min = 83  },
  @{ name = 'live2d-gate'; file = 'test\live2d-config.mjs'; min = 237 },
  @{ name = 'live2d-perf'; file = 'test\live2d-perf.mjs';   min = 279 },
  @{ name = 'motion';      file = 'test\motion.mjs';        min = 462 },
    @{ name = 'live2d-idle'; file = 'test\live2d-idle.mjs'; min = 600 },
  @{ name = 'webgl';       file = 'test\webgl.mjs';         min = 304 },
  @{ name = 'webgl-mask';  file = 'test\webgl-mask.mjs';    min = 213 },
  @{ name = 'webgl-depth'; file = 'test\webgl-depth.mjs';   min = 60  },
  @{ name = 'pmx';         file = 'test\pmx.mjs';          min = 285 },
  @{ name = 'pmx-skin';    file = 'test\pmx-skin.mjs';     min = 238 },
  @{ name = 'mmd-m5';      file = 'test\mmd-m5.mjs';       min = 130 },
  @{ name = 'pmx-expression'; file = 'test\pmx-expression.mjs'; min = 291 },
  @{ name = 'pmx-idle';   file = 'test\pmx-idle.mjs';    min = 138 },
  @{ name = 'pmx-v3';     file = 'test\pmx-v3.mjs';      min = 217 },
  @{ name = 'vmd';         file = 'test\vmd.mjs';          min = 200 },
  @{ name = 'mmd-physics'; file = 'test\mmd-physics.mjs';  min = 230 },
  @{ name = 'mmd-generic'; file = 'test\mmd-generic.mjs';  min = 220 },
  @{ name = 'gpu-adapters'; file = 'test\gpu-adapters.mjs';  min = 347 },
  @{ name = 'bench';       file = 'test\bench-live2d.mjs';  min = 37  }
)

$totalPass = 0; $totalFail = 0; $failed = @()
Write-Host ''
Write-Host '=== 自研引擎 · 全量回归 ===' -ForegroundColor Cyan

foreach ($s in $suites) {
  $path = Join-Path $root $s.file
  if (-not (Test-Path $path)) {
    if ($s.min -gt 0) { Write-Host ('  [缺] {0,-12} {1}' -f $s.name, $s.file) -ForegroundColor Yellow; $failed += $s.name }
    continue
  }
  $out = & $node $path 2>&1 | Out-String
  $pass = 0; $fail = 0
  # 只认「结果：N 通过 / M 失败」这一行，避免把测试标题里的"失败"字样当结果
  $resLine = ($out -split "`n" | Where-Object { $_ -match '结果：' } | Select-Object -Last 1)
  if ($resLine -match '结果：\s*(\d+)\s*通过\s*/\s*(\d+)\s*失败') {
    $pass = [int]$matches[1]; $fail = [int]$matches[2]
  } else {
    Write-Host ('  [??] {0,-12} 无法解析结果行' -f $s.name) -ForegroundColor Yellow
    $failed += $s.name
    continue
  }
  $totalPass += $pass; $totalFail += $fail
  $ok = ($fail -eq 0) -and ($pass -ge $s.min)
  if ($ok) {
    Write-Host ('  [OK] {0,-12} {1,4} 通过 / {2} 失败' -f $s.name, $pass, $fail) -ForegroundColor Green
  } else {
    Write-Host ('  [!!] {0,-12} {1,4} 通过 / {2} 失败  (期望 >= {3})' -f $s.name, $pass, $fail, $s.min) -ForegroundColor Red
    $failed += $s.name
  }
}

Write-Host ''
Write-Host ('  合计: {0} 通过 / {1} 失败' -f $totalPass, $totalFail)
if ($failed.Count -gt 0) {
  Write-Host ('  失败套件: ' + ($failed -join ', ')) -ForegroundColor Red
  exit 1
}
Write-Host '  闸门通过：可以交付' -ForegroundColor Green
exit 0
