@echo off
cd /d "%~dp0"
echo Starting Antigravity Chrome Bridge on http://127.0.0.1:9333 ...
node bridge\server.mjs
pause
