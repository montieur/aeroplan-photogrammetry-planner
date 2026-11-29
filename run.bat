@echo off
setlocal
cd /d "%~dp0"
echo AeroPlan - arranque via Google Chrome (servidor local)
python "%~dp0main.py" %*
if errorlevel 1 pause
endlocal
