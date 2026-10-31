@echo off
rem Thaliris Observatory one-click launcher: double-click to start (or just open the browser if already running).
chcp 65001 >nul
title Thaliris Observatory
cd /d "%~dp0"
where node >nul 2>nul
if errorlevel 1 (
  echo.
  echo [Observatory] 错误：未找到 Node.js。请从 https://nodejs.org 安装 Node.js 24 或更高版本，然后重新双击本文件。
  echo.
  pause
  exit /b 1
)
node scripts\launch.mjs %*
set RC=%errorlevel%
if not "%RC%"=="0" (
  echo.
  echo [Observatory] 已退出，错误码 %RC%。按任意键关闭窗口。
  pause >nul
)
exit /b %RC%
