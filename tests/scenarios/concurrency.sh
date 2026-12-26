#!/usr/bin/env bash
# Isolated concurrency regression scenarios for PolarStar and LightStar.
# Run from any directory. No host credentials, libvirt or registered nodes.
for arg in "$@"; do
    if [[ "$arg" == --describe ]]; then
        cat <<'PLAN'
【scenarios/concurrency.sh】并发与持久化回归
预置条件  仓库源码和 vendor、支持 -race 的 Go、CGO、C 编译器和 Python 3。无需部署服务。
输入参数  位置参数为正整数轮数，默认 1；可选 Node.js 22+。
测试步骤与状态检查
  1. 对 service 和 http/api 运行 go test -race，检查并发写入和失败回滚。
  2. 编译临时 PolarStar，在回环地址并发创建和编辑同名环境，核对 201、200、409 与磁盘记录。
  3. 用 Node.js 检查 Dashboard 版本条件，再清理临时目录。
预期结果  无竞态，每轮只有一个写入者成功，旧版本不能覆盖新对象。缺少 Node.js 22+ 时仅跳过前端检查。
PLAN
        exit 0
    fi
done

set -euo pipefail
cd "$(dirname "$0")/../.."
count=${1:-1}
if [[ ! $count =~ ^[1-9][0-9]*$ ]] || (( $# > 1 )); then
    echo "Usage: $0 [repeat-count | --describe]" >&2
    exit 2
fi
work=$(mktemp -d "${TMPDIR:-/tmp}/polarstar-concurrency.XXXXXXXX")
trap 'rm -rf "$work"' EXIT
go test -mod=vendor -race -count="$count" -run '^(TestConcurrency|TestImageDownloadConcurrentSameFile$)' -v ./pkg/service ./pkg/http/api
go build -mod=vendor -o "$work/polarstar" ./cmd/polarstar
python3 tests/scenarios/concurrency.py "$work/polarstar" "$count"
if command -v node >/dev/null && node -e 'process.exit(Number(process.versions.node.split(".")[0]) >= 22 ? 0 : 1)'; then
    node tests/scenarios/concurrency.mjs
else
    echo "SKIP dashboard version checks (requires Node.js 22+)"
fi
