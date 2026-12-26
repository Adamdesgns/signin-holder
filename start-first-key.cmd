@echo off
title Sign-in Holder
cd /d "%~dp0"
node --disable-sigusr1 holder.mjs --first-key
echo.
echo The holder stopped. Close this window.
pause >nul
