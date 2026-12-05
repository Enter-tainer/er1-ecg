# run_tests.ps1 —— ER1 回读引擎一键编译 + 全量测试（Windows / PowerShell 7+）
#
# 用法：
#   pwsh -File ios/core/tests/run_tests.ps1              # 全绿 exit 0
#   pwsh -File ios/core/tests/run_tests.ps1 -Verbose     # 打印引擎日志/状态 JSON 样例
#   $env:CC = 'gcc'; pwsh -File ios/core/tests/run_tests.ps1
#   $env:CFLAGS_EXTRA = '-fsanitize=address'; pwsh -File ios/core/tests/run_tests.ps1
#     （与 run_tests.sh 一致：附加编译/链接参数。ASAN 运行前把 clang 的
#       .../lib/clang/20/lib/windows 目录加进 PATH，否则找不到 clang_rt.asan_dynamic-x86_64.dll）
#
# 判定门禁：-std=c99 -Wall -Wextra -Werror，任何警告=编译失败。
param(
    [switch]$Verbose
)
$ErrorActionPreference = 'Stop'

$here = Split-Path -Parent $MyInvocation.MyCommand.Path
$core = Split-Path -Parent $here
$cc = if ($env:CC) { $env:CC } else { 'clang' }
$exe = Join-Path ([System.IO.Path]::GetTempPath()) ("er1_file_sync_test_{0}.exe" -f $PID)

# CFLAGS_EXTRA：空格分隔（与 run_tests.sh 的 ${CFLAGS_EXTRA} 行为一致）。
# 典型：'-fsanitize=address'、'-fsanitize=address,undefined'、'-O0 -g'。
$extra = @()
if ($env:CFLAGS_EXTRA) {
    $extra = @($env:CFLAGS_EXTRA -split '\s+' | Where-Object { $_ -ne '' })
}
$cflags = @('-std=c99', '-Wall', '-Wextra', '-Werror', '-O2') + $extra
$sources = @(
    (Join-Path $core 'er1_frame.c'),
    (Join-Path $core 'er1_file_sync.c'),
    (Join-Path $here 'er1_sim.c'),
    (Join-Path $here 'er1_file_sync_test.c')
)

Write-Host "== compiler: $cc"
Write-Host "== flags   : $($cflags -join ' ')"
& $cc @cflags '-I' $core @sources '-o' $exe
if ($LASTEXITCODE -ne 0) {
    throw "compile failed (exit $LASTEXITCODE)"
}

try {
    Write-Host "== run     : $exe"
    $runArgs = @()
    if ($Verbose) { $runArgs += '--verbose' }
    & $exe @runArgs
    exit $LASTEXITCODE
}
finally {
    Remove-Item -LiteralPath $exe -Force -ErrorAction SilentlyContinue
}
