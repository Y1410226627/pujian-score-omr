# 谱见 · 听歌制谱引擎自检
#
# 检查：Python 版本、torch/muscriptor 是否可导入、ffmpeg、HuggingFace 登录、
#       模型缓存是否已下载，并调用 audio_score.probe_engine() 给出最终结论。
#
# 用法：
#   powershell -ExecutionPolicy Bypass -File tools\check-audio-engine.ps1
#   ... -PythonExe "D:\pujian-audio\venv\Scripts\python.exe"

param(
    [string]$PythonExe = ""
)

$ErrorActionPreference = "Continue"
$Repo = Split-Path -Parent $PSScriptRoot

function Resolve-AudioPython {
    if ($PythonExe) { return $PythonExe }
    if ($env:PUJIAN_AUDIO_PYTHON) { return $env:PUJIAN_AUDIO_PYTHON }
    foreach ($candidate in @(
        "D:\pujian-audio\venv\Scripts\python.exe",
        (Join-Path $Repo ".venv-audio\Scripts\python.exe")
    )) {
        if (Test-Path $candidate) { return $candidate }
    }
    return ""
}

$python = Resolve-AudioPython
Write-Host "== 谱见 · 听歌制谱引擎自检 ==" -ForegroundColor Cyan
if (-not $python) {
    Write-Host "✗ 没找到音频环境：请先运行 tools\install-audio-engine.ps1" -ForegroundColor Red
    exit 1
}
if (-not (Test-Path $python)) {
    Write-Host "✗ PUJIAN_AUDIO_PYTHON 指向的文件不存在：$python" -ForegroundColor Red
    exit 1
}
Write-Host "音频环境：$python"

Write-Host "`n[1] Python 与依赖"
& $python -c "import sys, sysconfig; print('python', sys.version.split()[0], '| soabi', sysconfig.get_config_var('SOABI')); print('free-threaded =', bool(sysconfig.get_config_var('Py_GIL_DISABLED')))"
& $python -c "import torch; print('torch', torch.__version__, '| cuda', torch.cuda.is_available())"
& $python -c "import muscriptor; print('muscriptor', getattr(muscriptor, '__version__', '?'))"

Write-Host "`n[2] ffmpeg"
$ffmpeg = (Get-Command ffmpeg -ErrorAction SilentlyContinue).Source
if ($ffmpeg) {
    & ffmpeg -version 2>$null | Select-Object -First 1
} else {
    Write-Host "✗ PATH 里没有 ffmpeg（可设置 FFMPEG_EXECUTABLE 指向 ffmpeg.exe）" -ForegroundColor Red
}

Write-Host "`n[3] HuggingFace 登录与模型缓存"
$hf = Join-Path (Split-Path -Parent $python) "hf.exe"
if (Test-Path $hf) {
    & $hf auth whoami
} else {
    Write-Host "（没找到 hf.exe，跳过登录检查）" -ForegroundColor Yellow
}
$hfHome = if ($env:HF_HOME) { $env:HF_HOME } else { Join-Path $env:USERPROFILE ".cache\huggingface" }
$hub = Join-Path $hfHome "hub"
if (Test-Path $hub) {
    Get-ChildItem $hub -Directory -Filter "models--MuScriptor*" -ErrorAction SilentlyContinue |
        ForEach-Object { Write-Host "  已缓存模型：$($_.Name)" }
} else {
    Write-Host "  还没有模型缓存（首次转写会自动下载 small，约 393 MB）" -ForegroundColor Yellow
}

Write-Host "`n[4] 引擎探测（audio_score.probe_engine）"
$env:PUJIAN_AUDIO_PYTHON = $python
& $python (Join-Path $Repo "audio_score.py") --probe
if ($LASTEXITCODE -ne 0) {
    Write-Host "✗ 探测失败，请看上面的原因" -ForegroundColor Red
    exit 1
}

Write-Host ""
Write-Host "自检完成。若 available=true，就可以在谱见里点「听歌制谱」了。" -ForegroundColor Green
Write-Host "如果提示模型未授权：先在 HuggingFace 接受 MuScriptor 条款并 hf auth login。"
