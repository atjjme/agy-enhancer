@echo off
chcp 65001 >nul
title Antigravity Enhancer - Uninstall & Stop Service

echo ====================================================
echo    Antigravity Enhancer Uninstall
echo ====================================================
echo.
echo [1/3] Removing startup autostart shortcut...
powershell -NoProfile -ExecutionPolicy Bypass -Command "$startupDir = [Environment]::GetFolderPath([Environment+SpecialFolder]::Startup); foreach ($name in @('AntigravityEnhancer.lnk', 'AntigravityReaderEnhancer.lnk')) { $p = Join-Path $startupDir $name; if (Test-Path $p) { Remove-Item -Path $p -Force } }; Write-Host 'Startup shortcut cleanup completed.'"

echo.
echo [2/3] Cleaning Antigravity shortcut debug flags...
powershell -NoProfile -ExecutionPolicy Bypass -Command "$wsh = New-Object -ComObject WScript.Shell; $dirs = @((Join-Path $env:APPDATA 'Microsoft\Windows\Start Menu\Programs'), (Join-Path $env:APPDATA 'Microsoft\Internet Explorer\Quick Launch\User Pinned\TaskBar'), [Environment]::GetFolderPath('Desktop'), [Environment]::GetFolderPath('CommonDesktopDirectory')) | Where-Object { $_ -and (Test-Path $_) }; foreach ($dir in $dirs) { $rec = ($dir -like '*Start Menu\Programs*'); $files = if ($rec) { Get-ChildItem -LiteralPath $dir -Filter '*.lnk' -Recurse -ErrorAction SilentlyContinue } else { Get-ChildItem -LiteralPath $dir -Filter '*.lnk' -ErrorAction SilentlyContinue }; foreach ($f in $files) { try { $sc = $wsh.CreateShortcut($f.FullName); if ([string]$sc.TargetPath -match '\\antigravity\.exe$' -and [string]$sc.Arguments -match '(?i)--remote-debugging-port(?:=\d+|\s+\d+)?') { $cleaned = [System.Text.RegularExpressions.Regex]::Replace([string]$sc.Arguments, '(?i)(?:^|\s+)--remote-debugging-port(?:=\d+|\s+\d+)?', ' ').Trim(); $cleaned = [System.Text.RegularExpressions.Regex]::Replace($cleaned, '\s{2,}', ' '); $sc.Arguments = $cleaned; $sc.Save(); Write-Host ('Cleaned shortcut: ' + $f.FullName) } } catch {} } }; Write-Host 'Antigravity shortcut cleanup completed.'"

echo.
echo [3/3] Stopping background daemon...
powershell -Command "Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -like '*loader.js*' -or $_.CommandLine -like '*settings-server.js*' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force; Write-Host ('Stopped process PID: ' + $_.ProcessId) }; Get-Process agy-tray -ErrorAction SilentlyContinue | Stop-Process -Force"

echo.
echo 🎉 Uninstalled successfully. Service stopped.
echo.
if /i "%1" neq "--nopause" pause

