@echo off
cd /d "%~dp0"
if exist "D:\IA\tools\node\node.exe" set "PATH=D:\IA\tools\node;%PATH%"
call npm install
call npm run dist
echo.
echo Done: see the dist\ folder
pause
