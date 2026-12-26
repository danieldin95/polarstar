#!/usr/bin/env bash
#
# PolarStar node-manager lifecycle test.
#
# Exercises the manager-side node registry through the same HTTP API the
# dashboard and starctl use:
#
#   add -> list -> edit -> disable -> (aggregated reads skip it) -> enable -> delete
#
# It only touches the node named by POLARSTAR_NODE_NAME (a unique name can be
# supplied) and deletes it again unless POLARSTAR_KEEP=1. The target node must
# already be a reachable LightStar node with a node-scoped service token; this
# script changes manager registration only.
#
# Required:
#   POLARSTAR_NODE_URL=https://10.0.0.11:10010
#   POLARSTAR_NODE_TOKEN=lst_...
#
# Manager auth (one of):
#   POLARSTAR_TOKEN=lst_admin_token
#   POLARSTAR_COOKIE=<session token cookie value>
#   POLARSTAR_USER=admin POLARSTAR_PASSWORD=secret
#
# Optional:
#   POLARSTAR_URL=https://127.0.0.1:10011
#   POLARSTAR_NODE_NAME=polarstar-test-$$
#   POLARSTAR_INSECURE=1          # pass -k to curl (default 1)
#   POLARSTAR_KEEP=1              # leave the node registered on success
#
# The manager must be the standalone PolarStar listener (no local node); the
# scenario therefore uses the API only and does not require libvirt.
for arg in "$@"; do
    if [[ "$arg" == --describe ]]; then
        cat <<'PLAN'
【polarstar-node-manager.sh】PolarStar 节点登记生命周期
预置条件  独立管理面、可访问的 LightStar、curl 和 Python 3。使用专用节点名，开测前会删除同名登记。
输入参数  POLARSTAR_URL、POLARSTAR_NODE_URL、POLARSTAR_NODE_TOKEN（节点 admin 权限）、POLARSTAR_NODE_NAME，管理面使用 POLARSTAR_TOKEN、POLARSTAR_COOKIE 或 POLARSTAR_USER/POLARSTAR_PASSWORD。
测试步骤与状态检查
  1. 读取节点列表并清理同名记录，POST /api/v1/nodes，检查 201、名称和 disabled=false。
  2. PATCH 标签 edited=true，停用节点并检查状态 disabled，聚合实例和错误列表均不应包含该节点。
  3. 启用后确认状态恢复，DELETE 返回 200，再次 GET 返回 404。
预期结果  节点登记按顺序生效并删除，测试输出 all checks passed，退出码 0。
PLAN
        exit 0
    fi
done

set -uo pipefail

URL="${POLARSTAR_URL:-https://127.0.0.1:10011}"
URL="${URL%/}"
NODE_NAME="${POLARSTAR_NODE_NAME:-polarstar-test-$$}"
NODE_URL="${POLARSTAR_NODE_URL:-}"
NODE_TOKEN="${POLARSTAR_NODE_TOKEN:-}"
TOKEN="${POLARSTAR_TOKEN:-}"
COOKIE="${POLARSTAR_COOKIE:-}"
USER="${POLARSTAR_USER:-admin}"
PASSWORD="${POLARSTAR_PASSWORD:-}"
INSECURE="${POLARSTAR_INSECURE:-1}"
KEEP="${POLARSTAR_KEEP:-0}"
TIMEOUT="${POLARSTAR_TIMEOUT:-15}"
TMP="$(mktemp -d)"
CREATED=0
FAIL=0

cleanup() {
    if [ "$CREATED" = "1" ] && [ "$KEEP" != "1" ]; then
        curl "${CURL_OPTS[@]}" "${AUTH[@]}" -m "$TIMEOUT" -o /dev/null \
            -X DELETE "$URL/api/v1/nodes/$NODE_NAME" >/dev/null 2>&1 || true
    fi
    rm -rf "$TMP"
}
trap cleanup EXIT

if [ -z "$NODE_URL" ] || [ -z "$NODE_TOKEN" ]; then
    echo "polarstar-node-manager: POLARSTAR_NODE_URL and POLARSTAR_NODE_TOKEN are required" >&2
    exit 2
fi
if [ -n "$TOKEN" ]; then
    AUTH=(-H "Authorization: Bearer $TOKEN")
elif [ -n "$COOKIE" ]; then
    AUTH=(-H "Cookie: token=$COOKIE")
elif [ -n "$PASSWORD" ]; then
    AUTH=(-u "$USER:$PASSWORD")
else
    echo "polarstar-node-manager: set POLARSTAR_TOKEN, POLARSTAR_COOKIE or POLARSTAR_PASSWORD" >&2
    exit 2
fi
CURL_OPTS=(-sS -m "$TIMEOUT")
if [ "$INSECURE" = "1" ]; then
    CURL_OPTS+=(-k)
fi

pass() { printf 'PASS %s\n' "$1"; }
fail() { printf 'FAIL %s\n' "$1"; FAIL=$((FAIL + 1)); }
check() { if [ "$1" = "0" ]; then pass "$2"; else fail "$2"; fi; }

# request METHOD PATH [BODY] -> writes $TMP/body and returns the HTTP status.
request() {
    local method="$1" path="$2" body="${3:-}"
    local code
    if [ -n "$body" ]; then
        code=$(curl "${CURL_OPTS[@]}" "${AUTH[@]}" -o "$TMP/body" -w '%{http_code}' \
            -H 'Content-Type: application/json' -X "$method" \
            --data "$body" "$URL$path")
    else
        code=$(curl "${CURL_OPTS[@]}" "${AUTH[@]}" -o "$TMP/body" -w '%{http_code}' \
            -X "$method" "$URL$path")
    fi
    printf '%s' "$code"
}

json_check() {
    # json_check <python expression over d>; d is the decoded body
    python3 - "$TMP/body" "$1" <<'PY'
import json, sys
d = json.load(open(sys.argv[1]))
try:
    ok = bool(eval(sys.argv[2], {"d": d}))
except Exception as exc:
    print("bad assertion %r: %s" % (sys.argv[2], exc), file=sys.stderr)
    ok = False
sys.exit(0 if ok else 1)
PY
}

status=$(request GET /api/v1/nodes)
if [ "$status" != "200" ]; then
    echo "polarstar-node-manager: cannot list nodes (HTTP $status): $(cat "$TMP/body")" >&2
    exit 1
fi
if ! json_check "isinstance(d.get('items'), list)"; then
    fail "node list envelope"
else
    pass "node list envelope"
fi

# Start from a clean slate so an interrupted previous run can be repeated.
request DELETE "/api/v1/nodes/$NODE_NAME" >/dev/null

status=$(request POST /api/v1/nodes \
    "{\"name\":\"$NODE_NAME\",\"url\":\"$NODE_URL\",\"token\":\"$NODE_TOKEN\",\"labels\":{\"suite\":\"node-manager\"}}")
if [ "$status" = "201" ] && json_check "d.get('name') == '$NODE_NAME' and not d.get('disabled')"; then
    CREATED=1
    pass "add"
else
    fail "add (HTTP $status: $(cat "$TMP/body"))"
fi

status=$(request GET /api/v1/nodes)
if [ "$status" = "200" ] && json_check "any(i.get('name') == '$NODE_NAME' for i in d.get('items', []))"; then
    pass "list contains added node"
else
    fail "list contains added node"
fi

status=$(request PATCH "/api/v1/nodes/$NODE_NAME" '{"labels":{"suite":"node-manager","edited":"true"}}')
if [ "$status" = "200" ] && json_check "not d.get('disabled') and d.get('labels', {}).get('edited') == 'true'"; then
    pass "edit"
else
    fail "edit (HTTP $status: $(cat "$TMP/body"))"
fi

status=$(request POST "/api/v1/nodes/$NODE_NAME/disable" '')
if [ "$status" = "200" ] && json_check "d.get('disabled') is True and d.get('status', {}).get('state') == 'disabled'"; then
    pass "disable"
else
    fail "disable (HTTP $status: $(cat "$TMP/body"))"
fi

status=$(request GET "/api/v1/cluster/instances?node=$NODE_NAME")
if [ "$status" = "200" ] && json_check "not any(i.get('node') == '$NODE_NAME' for i in d.get('items', [])) and not any(e.get('node') == '$NODE_NAME' for e in d.get('errors', []))"; then
    pass "disabled node is skipped by aggregated reads"
else
    fail "disabled node is skipped by aggregated reads (HTTP $status: $(cat "$TMP/body"))"
fi

status=$(request POST "/api/v1/nodes/$NODE_NAME/enable" '')
if [ "$status" = "200" ] && json_check "not d.get('disabled') and d.get('status', {}).get('state') != 'disabled'"; then
    pass "enable"
else
    fail "enable (HTTP $status: $(cat "$TMP/body"))"
fi

status=$(request DELETE "/api/v1/nodes/$NODE_NAME")
if [ "$status" = "200" ]; then
    CREATED=0
    pass "delete"
else
    fail "delete (HTTP $status: $(cat "$TMP/body"))"
fi
status=$(request GET "/api/v1/nodes/$NODE_NAME")
if [ "$status" = "404" ]; then
    pass "deleted node is gone"
else
    fail "deleted node is gone (HTTP $status)"
fi

if [ "$FAIL" -ne 0 ]; then
    echo "polarstar-node-manager: $FAIL check(s) failed" >&2
    exit 1
fi
echo "polarstar-node-manager: all checks passed"
