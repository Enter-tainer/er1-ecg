<#
.SYNOPSIS
    Windows 侧一条命令：把 iOS 源码整目录同步到 Mac、远端用 build_ipa.sh 编译打包、把 .ipa 拉回本地。

.DESCRIPTION
    为什么主实现是 PowerShell：本机沙箱里 bash.exe / wsl.exe 都跑不起来（WSL E_ACCESSDENIED、
    Git Bash 无法创建 signal pipe），所以 Windows 侧「一条命令」用 PowerShell 实现。
    同目录另有 build_remote.sh（POSIX 版），在 macOS / Linux / Git Bash 下可用。

    兼容 Windows PowerShell 5.1 与 PowerShell 7+（本机只有 5.1，故不依赖 7 的语法）。

    流程（每步都打印，失败立刻非零退出）：
      1) 参数与本地路径检查
      2) 检查 ssh 连通性
      3) 本地 staging：整目录复制 + 排除规则（不维护文件清单）
      4) 清空远端 <RemoteRoot>/src/ 后 scp 上去
      5) 远端跑 toolchain/build_ipa.sh（日志实时打印）
      6) 失败：远端输出原样回传 + exit 1；成功：.ipa 拉回本地并打印大小 + sha256

.EXAMPLE
    # 默认就是 ER1RRBridge 那套参数，一条命令：
    powershell -NoProfile -ExecutionPolicy Bypass -File ios\toolchain\build_remote.ps1
    # 产物：out\ER1RRBridge.ipa

.EXAMPLE
    # smoke 自测（用 ios\toolchain\smoke 当 app，产物 out\smoke\SmokeTest.ipa）
    powershell -NoProfile -ExecutionPolicy Bypass -File ios\toolchain\build_remote.ps1 -Smoke

.EXAMPLE
    # 全参数写法
    powershell -NoProfile -ExecutionPolicy Bypass -File ios\toolchain\build_remote.ps1 `
        -Src ios\app -Core ios\core -Plist ios\app\Info.plist -Name ER1RRBridge -Out out\ER1RRBridge.ipa
#>
[CmdletBinding()]
param(
    [string]$Src = "ios\app",                     # 源码目录（整目录同步）
    [string]$Core = "ios\core",                   # C 核心目录（不存在就跳过）
    [string]$Plist = "ios\app\Info.plist",        # Info.plist 模板
    [string]$Name = "ER1RRBridge",                # .app 名 = 可执行名 = CFBundleExecutable
    [string]$Out = "out\ER1RRBridge.ipa",         # 本地产物路径
    [string]$BundleId = "com.mgt.er1rrbridge",    # CFBundleIdentifier
    [string]$Assets = "ios\assets",               # AppIcon 目录（维护者所有）
    [string[]]$Framework = @("CoreBluetooth"),    # 额外链接框架（其余由 build_ipa.sh 默认带）
    [string[]]$Include = @(),                     # 额外 -I 路径（相对远端 src 根）
    [string]$RemoteRoot = "/Users/<you>/lepu-ios",  # 远端工作根
    [string]$SshHost = "mgt@<your-host>",       # ssh 目标
    [switch]$Adhoc,                               # ad-hoc 签名（默认不签，SideStore 重签）
    [switch]$Smoke,                               # smoke 自测模式
    [switch]$Quiet,                               # 远端构建不打印警告（CI 用）
    [switch]$SyncOnly                             # 只同步不编译
)

$ErrorActionPreference = 'Stop'

# 远端输出是 UTF-8；控制台默认 936 会把中文弄成乱码
try {
    $utf8 = New-Object System.Text.UTF8Encoding($false)
    [Console]::OutputEncoding = $utf8
    $OutputEncoding = $utf8
}
catch {
    Write-Host "[build_remote] ! 无法把控制台切到 UTF-8，中文日志可能乱码（不影响构建）"
}

$script:StepNo = 0
function Step([string]$msg) { $script:StepNo++; Write-Host ""; Write-Host "[$script:StepNo] $msg" -ForegroundColor Cyan }
function Ok([string]$msg) { Write-Host "    OK  $msg" -ForegroundColor Green }
function Info([string]$msg) { Write-Host "    .   $msg" }
function Warn([string]$msg) { Write-Host "    !   $msg" -ForegroundColor Yellow }
function Fail([string]$msg) {
    Write-Host ""
    Write-Host "[build_remote] 失败：$msg" -ForegroundColor Red
    exit 1
}

# 写 UTF-8 无 BOM 文本（远端 shell 脚本必须是 LF、无 BOM、无 CR）
function Write-TextFile([string]$path, [string]$text) {
    $enc = New-Object System.Text.UTF8Encoding($false)
    $text = $text.Replace("`r`n", "`n")
    $text = $text.Replace("`r", "")
    [System.IO.File]::WriteAllText($path, $text, $enc)
}

$ExcludeDirs = @('core_stub', 'tests', 'test', 'tools', '.git', '.svn', '.hg', 'node_modules', '__pycache__', '.venv')
$ExcludeFilePatterns = @('*.pyc', '*.pyo', '*.o', '*.dSYM', '.DS_Store', 'Thumbs.db', '*.ipa', '*.zip')

function Test-ExcludedFile([string]$fileName) {
    foreach ($p in $ExcludeFilePatterns) { if ($fileName -like $p) { return $true } }
    return $false
}

# 递归复制，应用排除规则；返回复制的文件数
function Copy-Tree([string]$From, [string]$To) {
    $count = 0
    if (-not (Test-Path -LiteralPath $To)) { New-Item -ItemType Directory -Force -Path $To | Out-Null }
    foreach ($item in (Get-ChildItem -LiteralPath $From -Force)) {
        if ($item.PSIsContainer) {
            if ($ExcludeDirs -contains $item.Name) { Write-Verbose "skip dir $($item.FullName)"; continue }
            $count += Copy-Tree -From $item.FullName -To (Join-Path $To $item.Name)
        }
        else {
            if (Test-ExcludedFile $item.Name) { Write-Verbose "skip file $($item.FullName)"; continue }
            Copy-Item -LiteralPath $item.FullName -Destination (Join-Path $To $item.Name) -Force
            $count++
        }
    }
    return $count
}

# ---------------------------------------------------------------------------
# -Smoke 覆盖默认参数
# ---------------------------------------------------------------------------
if ($Smoke) {
    $Src = "ios\toolchain\smoke"
    $Core = ""
    $Plist = "ios\toolchain\smoke\Info.plist"
    $Name = "SmokeTest"
    $Out = "out\smoke\SmokeTest.ipa"
    $BundleId = "com.mgt.er1rrbridge.smoke"
}

# ---------------------------------------------------------------------------
# 路径解析
# ---------------------------------------------------------------------------
$ScriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$RepoRoot = (Resolve-Path (Join-Path $ScriptDir '..\..')).Path
function Resolve-RepoPath([string]$p) {
    if ([System.IO.Path]::IsPathRooted($p)) { return $p }
    return (Join-Path $RepoRoot $p)
}

Step "参数与本地检查"
Info "仓库根     = $RepoRoot"
$SrcPath = Resolve-RepoPath $Src
$PlistPath = Resolve-RepoPath $Plist
$OutPath = Resolve-RepoPath $Out
$AssetsPath = if ($Assets) { Resolve-RepoPath $Assets } else { "" }
$CorePath = if ($Core) { Resolve-RepoPath $Core } else { "" }
$BuildIpa = Join-Path $ScriptDir 'build_ipa.sh'

if (-not (Test-Path -LiteralPath $SrcPath -PathType Container)) { Fail "源码目录不存在：$SrcPath" }
if (-not (Test-Path -LiteralPath $PlistPath -PathType Leaf)) { Fail "Info.plist 不存在：$PlistPath" }
if (-not (Test-Path -LiteralPath $BuildIpa -PathType Leaf)) { Fail "找不到 build_ipa.sh：$BuildIpa" }
$HaveCore = ($CorePath -ne "") -and (Test-Path -LiteralPath $CorePath -PathType Container)
$HaveAssets = ($AssetsPath -ne "") -and (Test-Path -LiteralPath $AssetsPath -PathType Container)

Info "源码目录   = $SrcPath"
Info "核心目录   = $(if ($HaveCore) { $CorePath } else { '(无，跳过)' })"
Info "Info.plist = $PlistPath"
Info "产物       = $OutPath"
Info "图标目录   = $(if ($HaveAssets) { $AssetsPath } else { '(无，跳过图标)' })"
Info "额外框架   = $(if ($Framework) { $Framework -join ', ' } else { '(无)' })"
Info "额外 -I    = $(if ($Include) { $Include -join ', ' } else { '(无)' })"
Info "远端       = ${SshHost}:$RemoteRoot/src"
Info "ad-hoc     = $([bool]$Adhoc)"

# ---------------------------------------------------------------------------
# ssh 连通性
# ---------------------------------------------------------------------------
Step "检查 ssh 连通性"
$sshOut = & ssh -o BatchMode=yes -o ConnectTimeout=10 $SshHost 'echo __SSH_OK__' 2>&1
if ($LASTEXITCODE -ne 0 -or (($sshOut -join "`n") -notmatch '__SSH_OK__')) {
    Write-Host ($sshOut -join "`n")
    Fail "ssh 连不上 $SshHost（先配免密：ssh-copy-id 或手工拷公钥）"
}
Ok "ssh 可用"

# ---------------------------------------------------------------------------
# staging
# ---------------------------------------------------------------------------
Step "本地 staging（整目录同步；排除目录：$($ExcludeDirs -join ', ')）"
$StageRoot = Join-Path ([System.IO.Path]::GetTempPath()) ("lepu-stage-" + [guid]::NewGuid().ToString('N').Substring(0, 8))
New-Item -ItemType Directory -Force -Path $StageRoot | Out-Null
$total = 0
$n = Copy-Tree -From $SrcPath -To (Join-Path $StageRoot 'app')
Ok "app    <- $Src（$n 个文件）"; $total += $n
if ($HaveCore) {
    $n = Copy-Tree -From $CorePath -To (Join-Path $StageRoot 'core')
    Ok "core   <- $Core（$n 个文件）"; $total += $n
}
if ($HaveAssets) {
    $n = Copy-Tree -From $AssetsPath -To (Join-Path $StageRoot 'assets')
    Ok "assets <- $Assets（$n 个文件）"; $total += $n
}

# Info.plist：在 $Src 内就跟着 app 走；否则单独放 _plist/
$srcFull = [System.IO.Path]::GetFullPath($SrcPath).TrimEnd('\')
$plistFull = [System.IO.Path]::GetFullPath($PlistPath)
if ($plistFull.StartsWith($srcFull + '\', [System.StringComparison]::OrdinalIgnoreCase)) {
    $RemotePlist = 'app/' + $plistFull.Substring($srcFull.Length + 1).Replace('\', '/')
    Ok "Info.plist 在源码目录内 -> 远端 $RemotePlist"
}
else {
    New-Item -ItemType Directory -Force -Path (Join-Path $StageRoot '_plist') | Out-Null
    Copy-Item -LiteralPath $PlistPath -Destination (Join-Path $StageRoot '_plist\Info.plist') -Force
    $RemotePlist = '_plist/Info.plist'
    Ok "Info.plist 在源码目录外 -> 单独同步为 $RemotePlist"
}

# 构建脚本
New-Item -ItemType Directory -Force -Path (Join-Path $StageRoot 'toolchain') | Out-Null
Copy-Item -LiteralPath $BuildIpa -Destination (Join-Path $StageRoot 'toolchain\build_ipa.sh') -Force

# staging 内所有 .sh 统一转成 LF / 无 BOM
Get-ChildItem -LiteralPath $StageRoot -Recurse -Force | Where-Object { -not $_.PSIsContainer -and $_.Name -like '*.sh' } | ForEach-Object {
    $t = [System.IO.File]::ReadAllText($_.FullName)
    Write-TextFile $_.FullName $t
}
Ok "staging 共 $total 个源文件 -> $StageRoot"

# ---------------------------------------------------------------------------
# 远端准备（先清空，保证幂等）
# ---------------------------------------------------------------------------
Step "清空远端 $RemoteRoot/src 并传输"

$prepScript = @'
set -e
mkdir -p '{{ROOT}}' '{{ROOT}}/out' '{{ROOT}}/build'
rm -rf '{{ROOT}}/src'
mkdir -p '{{ROOT}}/src'
echo __PREP_OK__
'@
$prepScript = $prepScript.Replace('{{ROOT}}', $RemoteRoot)
$prepFile = Join-Path $StageRoot 'prep.sh'
Write-TextFile $prepFile $prepScript

& scp -q -o BatchMode=yes $prepFile "${SshHost}:/tmp/lepu_prep.sh"
if ($LASTEXITCODE -ne 0) { Fail "scp prep.sh 失败" }
& ssh -o BatchMode=yes $SshHost 'bash /tmp/lepu_prep.sh'
if ($LASTEXITCODE -ne 0) { Fail "远端 mkdir/rm 失败" }
Ok "远端 src/ 已清空"

foreach ($d in @('app', 'core', 'assets', 'toolchain', '_plist')) {
    $local = Join-Path $StageRoot $d
    if (-not (Test-Path -LiteralPath $local)) { continue }
    & scp -q -r -o BatchMode=yes $local "${SshHost}:$RemoteRoot/src/"
    if ($LASTEXITCODE -ne 0) { Fail "scp 目录 $d 失败" }
    Info "已传 $d"
}
Ok "传输完成"

# 远端 .sh 去 CR + chmod
$crScript = @'
set -e
cd '{{ROOT}}/src'
for f in $(find . -type f -name '*.sh'); do
  tr -d '\015' < "$f" > "$f.tmp"
  mv "$f.tmp" "$f"
done
chmod +x toolchain/build_ipa.sh
echo __CR_OK__
'@
$crScript = $crScript.Replace('{{ROOT}}', $RemoteRoot)
$crFile = Join-Path $StageRoot 'crfix.sh'
Write-TextFile $crFile $crScript
& scp -q -o BatchMode=yes $crFile "${SshHost}:/tmp/lepu_crfix.sh"
if ($LASTEXITCODE -ne 0) { Fail "scp crfix.sh 失败" }
& ssh -o BatchMode=yes $SshHost 'bash /tmp/lepu_crfix.sh'
if ($LASTEXITCODE -ne 0) { Fail "远端 CR 修正失败" }

if ($SyncOnly) {
    Remove-Item -Recurse -Force $StageRoot -ErrorAction SilentlyContinue
    Step "SyncOnly：已同步，未编译"
    Ok "远端源码：${SshHost}:$RemoteRoot/src"
    exit 0
}

# ---------------------------------------------------------------------------
# 远端编译
# ---------------------------------------------------------------------------
Step "远端编译（日志实时输出）"

$remoteIpa = "$RemoteRoot/out/$Name.ipa"
$fwArgs = ($Framework | ForEach-Object { "-f '$_'" }) -join ' '
$incArgs = (@('core', '.') + $Include | Select-Object -Unique | ForEach-Object { "-I '$_'" }) -join ' '
$adhocArg = ''
if ($Adhoc) { $adhocArg = '-A' }
$assetsArg = '--no-icon'
if ($HaveAssets) { $assetsArg = '--assets assets' }
$quietArg = ''
if ($Quiet) { $quietArg = '-q' }
$ts = (Get-Date).ToUniversalTime().ToString('yyyy-MM-ddTHH:mm:ssZ')

$buildScript = @'
set -uo pipefail
cd '{{ROOT}}/src'
echo '--- 远端构建开始（{{TS}}）---'
bash toolchain/build_ipa.sh \
  -s app \
  -p '{{PLIST}}' \
  -n '{{NAME}}' \
  -o '{{OUT}}' \
  -b '{{BID}}' \
  {{ASSETS}} \
  {{INC}} \
  {{FW}} \
  {{QUIET}} \
  {{ADHOC}}
rc=$?
echo "--- 远端构建结束（rc=$rc）---"
exit $rc
'@
$buildScript = $buildScript.Replace('{{ROOT}}', $RemoteRoot).Replace('{{TS}}', $ts).Replace('{{PLIST}}', $RemotePlist).Replace('{{NAME}}', $Name).Replace('{{OUT}}', $remoteIpa).Replace('{{BID}}', $BundleId).Replace('{{ASSETS}}', $assetsArg).Replace('{{INC}}', $incArgs).Replace('{{FW}}', $fwArgs).Replace('{{QUIET}}', $quietArg).Replace('{{ADHOC}}', $adhocArg)
$buildFile = Join-Path $StageRoot 'remote_build.sh'
Write-TextFile $buildFile $buildScript

& scp -q -o BatchMode=yes $buildFile "${SshHost}:/tmp/lepu_build.sh"
if ($LASTEXITCODE -ne 0) { Fail "scp 构建脚本失败" }

& ssh -o BatchMode=yes $SshHost 'bash /tmp/lepu_build.sh'
$buildRc = $LASTEXITCODE
if ($buildRc -ne 0) {
    Write-Host ""
    Write-Host "[build_remote] 失败：远端编译/校验退出码 $buildRc，上面是远端原样输出。" -ForegroundColor Red
    Write-Host "[build_remote] 远端源码保留在 ${SshHost}:$RemoteRoot/src，可手动复跑：" -ForegroundColor Red
    Write-Host "    ssh $SshHost 'cd $RemoteRoot/src && bash toolchain/build_ipa.sh -s app -p $RemotePlist -n $Name -o $remoteIpa -b $BundleId $assetsArg'" -ForegroundColor Red
    Remove-Item -Recurse -Force $StageRoot -ErrorAction SilentlyContinue
    exit 1
}
Ok "远端编译 + 内置校验全部 PASS"

# ---------------------------------------------------------------------------
# 拉回
# ---------------------------------------------------------------------------
Step "拉回 .ipa"
$outDir = Split-Path -Parent $OutPath
if (-not (Test-Path -LiteralPath $outDir)) { New-Item -ItemType Directory -Force -Path $outDir | Out-Null }
& scp -q -o BatchMode=yes "${SshHost}:$remoteIpa" $OutPath
if ($LASTEXITCODE -ne 0) { Fail "scp 拉回失败：${SshHost}:$remoteIpa" }
if (-not (Test-Path -LiteralPath $OutPath)) { Fail "拉回后本地没有文件：$OutPath" }

$fi = Get-Item -LiteralPath $OutPath
$sha = (Get-FileHash -LiteralPath $OutPath -Algorithm SHA256).Hash.ToLower()
Ok "产物：$($fi.FullName)"
Info "大小  ：$($fi.Length) 字节（$([math]::Round($fi.Length / 1KB, 1)) KB）"
Info "SHA256：$sha"

Remove-Item -Recurse -Force $StageRoot -ErrorAction SilentlyContinue

Write-Host ""
Write-Host "[build_remote] 完成：$OutPath" -ForegroundColor Green
Write-Host "[build_remote] 安装：把 .ipa 交给 SideStore 导入（它会重签名；本包未签名或仅 ad-hoc）" -ForegroundColor Green
exit 0
