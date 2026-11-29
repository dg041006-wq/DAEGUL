#!/bin/bash
# STAYSCENE OFFICE — Mac에서 더블클릭으로 실행 (이 창을 닫으면 앱이 멈춥니다)
cd "$(dirname "$0")"
if ! command -v node >/dev/null 2>&1; then
  echo "[STAYSCENE] Node.js가 필요합니다. 열리는 페이지에서 LTS 버전을 설치한 뒤 다시 실행하세요."
  open "https://nodejs.org/ko"
  read -n 1 -s -r -p "아무 키나 누르면 닫힙니다"
  exit 1
fi
if [ ! -d node_modules ]; then
  echo "[STAYSCENE] 처음 실행: 필요한 파일을 설치합니다. 몇 분 걸릴 수 있습니다..."
  npm ci || { read -n 1 -s -r; exit 1; }
fi
echo "[STAYSCENE] 앱을 준비하는 중..."
npm run build || { read -n 1 -s -r; exit 1; }
caffeinate -dimsu node dist-server/server/local.js
