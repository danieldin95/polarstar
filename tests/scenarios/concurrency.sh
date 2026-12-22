#!/usr/bin/env bash
# Isolated concurrency regression scenarios for PolarStar and LightStar.
# Run from any directory. No host credentials, libvirt or registered nodes.
set -euo pipefail
cd "$(dirname "$0")/../.."
count=${1:-1}
if [[ ! $count =~ ^[1-9][0-9]*$ ]] || (( $# > 1 )); then
    echo "Usage: $0 [repeat-count]" >&2
    exit 2
fi
work=$(mktemp -d "${TMPDIR:-/tmp}/polarstar-concurrency.XXXXXXXX")
trap 'rm -rf "$work"' EXIT
go test -mod=vendor -race -count="$count" -run '^(TestConcurrency|TestImageDownloadConcurrentSameFile$)' -v ./pkg/service ./pkg/http/api
go build -mod=vendor -o "$work/polarstar" ./cmd/polarstar
python3 tests/scenarios/concurrency.py "$work/polarstar" "$count"
if command -v node >/dev/null && node -e 'process.exit(Number(process.versions.node.split(".")[0]) >= 22 ? 0 : 1)'; then
    node --experimental-default-type=module tests/scenarios/concurrency.mjs
else
    echo "SKIP dashboard version checks (requires Node.js 22+)"
fi
