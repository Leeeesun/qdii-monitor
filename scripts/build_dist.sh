#!/usr/bin/env bash
# M8: 构建仅包含前端白名单静态资产的 dist/ 目录，停止发布 .github/、scripts/、tests/、lib/ 及中间缓存 JSON
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
DIST_DIR="${ROOT_DIR}/dist"

rm -rf "${DIST_DIR}"
mkdir -p "${DIST_DIR}/data"

# 1. 白名单根目录静态文件
cp "${ROOT_DIR}/index.html" "${DIST_DIR}/index.html"
cp "${ROOT_DIR}/_headers" "${DIST_DIR}/_headers"

# 2. 白名单 data JSON（仅前端实际消费的 4 个文件）
DATA_FILES=(
  "funds.json"
  "market.json"
  "etf_history.json"
  "fund_history.json"
)
for f in "${DATA_FILES[@]}"; do
  if [[ ! -f "${ROOT_DIR}/data/${f}" ]]; then
    echo "ERROR: missing required data file: data/${f}" >&2
    exit 1
  fi
  cp "${ROOT_DIR}/data/${f}" "${DIST_DIR}/data/${f}"
done

# 3. M9: 若已放入自托管 Chart.js（vendor/chart.umd.min.js），一并复制到 dist/vendor/
if [[ -f "${ROOT_DIR}/vendor/chart.umd.min.js" ]]; then
  mkdir -p "${DIST_DIR}/vendor"
  cp "${ROOT_DIR}/vendor/chart.umd.min.js" "${DIST_DIR}/vendor/chart.umd.min.js"
else
  echo "WARN: vendor/chart.umd.min.js not found yet (see DONE.md for expected file and SHA-256 hash)." >&2
fi

echo "Built dist/ successfully:"
(cd "${DIST_DIR}" && find . -type f | sort)
