@echo off
echo ============================================================
echo   Installing Visual Studio C++ Build Tools for SnipTray Tauri
echo ============================================================
echo.
echo Please click "Yes" on the Windows UAC prompt and wait until installation completes.
echo.
"D:\temp\sniptray_setup\vs_BuildTools.exe" --passive --wait --norestart --add Microsoft.VisualStudio.Workload.VCTools --includeRecommended
echo.
echo Done! You can now close this window and continue building SnipTray.
pause
