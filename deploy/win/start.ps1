# start.ps1 · Windows 本机启动（机房 / 办公室）
# 用法：右键「使用 PowerShell 运行」，或 schtasks 注册开机自启
$ErrorActionPreference = 'Stop'
$AppDir = Split-Path -Parent (Split-Path -Parent $MyInvocation.MyCommand.Path)
Set-Location $AppDir
if (-not $env:PORT) { $env:PORT = '3000' }
$node = (Get-Command node -ErrorAction SilentlyContinue).Source
if (-not $node) {
  $local = Join-Path (Split-Path -Parent $AppDir) 'node.exe'
  if (Test-Path $local) { $node = $local } else { throw '未找到 node.exe' }
}
Write-Host "启动 地球秘境 · 公网课堂  PORT=$($env:PORT)"
& $node server.js
