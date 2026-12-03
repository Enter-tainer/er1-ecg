# 把 ecg-core 编译成浏览器可用的 wasm 包。
#
# 本机两个前提（见 rust/README.md）：
#   1. zstd 的 C 后端要能出 wasm → 用 scoop 的 clang
#   2. MSVC 的 cl.exe 写不了 %TEMP% → 把 TMP/TEMP 指到工作区
#
# 用法：
#   pwsh -File rust/build-wasm.ps1                 # 输出到 cf/web/src/wasm
#   pwsh -File rust/build-wasm.ps1 -OutDir .tmp/x  # 输出到别处

param(
    [string]$OutDir = "../cf/web/src/wasm",
    [switch]$NoOpt
)

$ErrorActionPreference = "Stop"

$repo = Split-Path -Parent $PSScriptRoot
$tmp = Join-Path $repo ".tmp\rusttmp"
New-Item -ItemType Directory -Force -Path $tmp | Out-Null
$env:TMP = $tmp
$env:TEMP = $tmp

# zstd-sys 的 cc 调用需要能产 wasm 的 C 编译器
$env:CC = "clang"
$env:AR = "llvm-ar"

Push-Location $PSScriptRoot
try {
    # wasm-pack 把 --out-dir 当作**相对包目录**的路径解析，所以必须给绝对路径
    $absOut = [System.IO.Path]::GetFullPath((Join-Path $PSScriptRoot $OutDir))
    New-Item -ItemType Directory -Force -Path $absOut | Out-Null

    $args = @("build", "ecg-core", "--release", "--target", "web", "--out-dir", $absOut, "--out-name", "ecg_core")
    if ($NoOpt) { $args += "--no-opt" }

    Write-Host "wasm-pack $($args -join ' ')" -ForegroundColor Cyan
    & wasm-pack @args
    if ($LASTEXITCODE -ne 0) { throw "wasm-pack 失败（exit $LASTEXITCODE）" }

    $wasm = Join-Path $absOut "ecg_core_bg.wasm"
    if (Test-Path $wasm) {
        $size = (Get-Item $wasm).Length
        Write-Host ("wasm 产出: {0}  ({1:N0} 字节, {2:N2} MB)" -f $wasm, $size, ($size / 1MB)) -ForegroundColor Green
    }
    else {
        Write-Warning "没找到 $wasm，检查 wasm-pack 输出"
    }
}
finally {
    Pop-Location
}
