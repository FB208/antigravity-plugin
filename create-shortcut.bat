@echo off
setlocal

rem Create Start Menu and Desktop shortcuts for Antigravity (Plugin)
set "PLUGIN_DIR=%~dp0"
if "%PLUGIN_DIR:~-1%"=="\" set "PLUGIN_DIR=%PLUGIN_DIR:~0,-1%"

powershell -NoProfile -ExecutionPolicy Bypass -Command "$dir=$env:PLUGIN_DIR; $vbs=Join-Path $dir 'launch-antigravity.vbs'; $icon=Join-Path $env:LOCALAPPDATA 'Programs\antigravity\Antigravity.exe,0'; $ws=New-Object -ComObject WScript.Shell; foreach($lnk in @((Join-Path $env:APPDATA 'Microsoft\Windows\Start Menu\Programs\Antigravity (Plugin).lnk'),(Join-Path $env:USERPROFILE 'Desktop\Antigravity (Plugin).lnk'))){ $sc=$ws.CreateShortcut($lnk); $sc.TargetPath=Join-Path $env:WINDIR 'System32\wscript.exe'; $sc.Arguments='\"'+$vbs+'\"'; $sc.WorkingDirectory=$dir; $sc.IconLocation=$icon; $sc.Description='Start Antigravity with Effort & Model Switcher Plugin'; $sc.Save(); Write-Host ('Created: '+$lnk) }"

echo.
pause
