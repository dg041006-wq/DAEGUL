@echo off
chcp 65001 >nul
title STAYSCENE OFFICE
cd /d "%~dp0"
where node >nul 2>nul
if errorlevel 1 (
  echo [STAYSCENE] Node.js가 필요합니다. 열리는 페이지에서 LTS 버전을 설치한 뒤 이 파일을 다시 실행하세요.
  start https://nodejs.org/ko
  pause
  exit /b 1
)
if not exist node_modules (
  echo [STAYSCENE] 처음 실행: 필요한 파일을 설치합니다. 몇 분 걸릴 수 있습니다...
  call npm ci
  if errorlevel 1 ( pause & exit /b 1 )
)
echo [STAYSCENE] 앱을 준비하는 중...
call npm run build
if errorlevel 1 ( pause & exit /b 1 )
node dist-server\server\local.js
pause
