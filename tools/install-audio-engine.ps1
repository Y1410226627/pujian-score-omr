# 谱见 · 听歌制谱引擎安装（Windows PowerShell）
#
# 做什么：
#   1. 找一个「标准 CPython」（不能是 3.13t 自由线程版——opencv/torch 没有对应 wheel）；
#   2. 在 ASCII 路径（默认 D:\pujian-audio\venv）建独立虚拟环境；
#   3. 安装 muscriptor、huggingface_hub、librosa、mido（后两者用于自动校准时间轴/速度）；
#   4. 把 PUJIAN_AUDIO_PYTHON 写入用户环境变量；
#   5. 打印 HuggingFace 授权步骤（模型是 gated，必须用户本人接受条款）。
#
# 用法：
#   powershell -ExecutionPolicy Bypass -File tools\install-audio-engine.ps1
#   ... -Root "D:\pujian-audio" -NoPersistEnv
#   ... -PythonExe "C:\Python312\python.exe"   # 已知标准 Python 时直接指定

param(
    [string]$Root = "D:\pujian-audio",
    [string]$PythonExe = "",
    [string]$IndexUrl = "",
    [switch]$NoPersistEnv
)

$ErrorActionPreference = "Stop"
$Repo = Split-Path -Parent $PSScriptRoot
$Probe = "import sys,sysconfig;print(sysconfig.get_config_var('Py_GIL_DISABLED') or 0)"

Write-Host "== 谱见 · 听歌制谱引擎安装 ==" -ForegroundColor Cyan
Write-Host "项目目录：$Repo"
Write-Host "安装目录：$Root"

function Test-StandardPython([string]$File, [string[]]$PrefixArgs) {
    try {
        $arguments = @($PrefixArgs) + @("-c", $Probe)
        $output = & $File @arguments 2>$null
        if ($LASTEXITCODE -ne 0) { return $false }
        return ("$output".Trim() -eq "0")
    } catch {
        return $false
    }
}

$chosen = $null
if ($PythonExe) {
    if (-not (Test-StandardPython $PythonExe @())) {
        throw "指定的 Python 不可用，或是 3.13t 自由线程版：$PythonExe`n请换用 python.org 的标准 CPython 3.12/3.13。"
    }
    $chosen = @{ File = $PythonExe; Args = @() }
} else {
    $candidates = @(
        @{ File = "py"; Args = @("-3.12") },
        @{ File = "py"; Args = @("-3.13") },
        @{ File = "py"; Args = @("-3") },
        @{ File = "python"; Args = @() }
    )
    foreach ($candidate in $candidates) {
        if (Test-StandardPython $candidate.File $candidate.Args) {
            $chosen = $candidate
            break
        }
    }
}

if (-not $chosen) {
    throw @"
没有找到可用的标准 CPython（3.12 / 3.13，64 位，非 3.13t 自由线程版）。
请先安装 python.org 的 Windows installer（勾选 Add python.exe to PATH），再重跑本脚本；
或用 -PythonExe "C:\路径\python.exe" 指定。
"@
}

Write-Host "使用 Python：$($chosen.File) $($chosen.Args -join ' ')" -ForegroundColor Green
New-Item -ItemType Directory -Force -Path $Root | Out-Null
$venv = Join-Path $Root "venv"
if (-not (Test-Path (Join-Path $venv "Scripts\python.exe"))) {
    Write-Host "创建虚拟环境：$venv"
    & $chosen.File @($chosen.Args) -m venv $venv
} else {
    Write-Host "复用已有虚拟环境：$venv"
}

$venvPy = Join-Path $venv "Scripts\python.exe"
Write-Host "升级 pip…"
& $venvPy -m pip install --upgrade pip

Write-Host "安装 muscriptor、huggingface_hub 与自动校准依赖（首次约 2–4 GB，取决于 torch）…"
$pipArgs = @("-m", "pip", "install", "--no-cache-dir",
    "muscriptor==0.4.0", "huggingface_hub[cli]", "librosa", "mido")
if ($IndexUrl) { $pipArgs += @("-i", $IndexUrl) }
& $venvPy @pipArgs
if ($LASTEXITCODE -ne 0) {
    throw "pip 安装失败。可尝试加镜像：-IndexUrl https://pypi.tuna.tsinghua.edu.cn/simple （该镜像若无 cp313 wheel，请去掉镜像用默认源）。"
}

if (-not $NoPersistEnv) {
    [Environment]::SetEnvironmentVariable("PUJIAN_AUDIO_PYTHON", $venvPy, "User")
    Write-Host "已写入用户环境变量 PUJIAN_AUDIO_PYTHON=$venvPy（新开的窗口生效）" -ForegroundColor Green
} else {
    Write-Host "未写入环境变量；请在启动谱见前设置：`$env:PUJIAN_AUDIO_PYTHON='$venvPy'" -ForegroundColor Yellow
}

Write-Host ""
Write-Host "下一步：接受模型条款（必须由你本人操作，程序不能代点）" -ForegroundColor Yellow
Write-Host "  1. 登录 https://huggingface.co"
Write-Host "  2. 打开并同意：https://huggingface.co/MuScriptor/muscriptor-small"
Write-Host "     （可选：muscriptor-medium / muscriptor-large）"
Write-Host "  3. 创建 Read token：https://huggingface.co/settings/tokens"
Write-Host "  4. 登录命令行："
Write-Host "     `"$venv\Scripts\hf.exe`" auth login"
Write-Host "     或先设置 `$env:HF_TOKEN='hf_...'"
Write-Host "  5. 验证：`"$venv\Scripts\hf.exe`" auth whoami"
Write-Host ""
Write-Host "完成后运行自检：powershell -ExecutionPolicy Bypass -File tools\check-audio-engine.ps1"
Write-Host "提示：首次转写会自动下载模型（small 约 393 MB），请保持联网。" -ForegroundColor Cyan
