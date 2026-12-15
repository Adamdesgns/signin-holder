@echo off
title Sign-in Holder
cd /d "%~dp0"
node holder.mjs
echo.
echo The holder stopped. Close this window.
pause >nul
