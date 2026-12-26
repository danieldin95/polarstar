#!/usr/bin/env bash
# Sourced by tests/automation.sh.
#
# Capability check for the Python SDK in python/polar. It runs the same
# client a user would import against the same server and fixtures, so a change
# that breaks the SDK is caught by the automation run instead of by consumers.

if [[ ${BASH_SOURCE[0]} == "$0" && ${1:-} == --describe ]]; then
    cat <<'PLAN'
【automation/sdk】Python SDK
预置条件  Python 3、仓库内 python/polar 和可访问的 LightStar。
输入参数  --url、--token 或登录账号，套件生成的镜像、模板与虚机标识。
测试步骤与状态检查
  1. 通过 sdk_check.py 读取健康、资源列表、实例状态和 SSH 信息。
  2. 查询不存在的资源并检查异常映射，汇总每行 PASS、FAIL、SKIP。
预期结果  已有资源可见，404 映射为 not_found。缺少 SDK 或 Python 时跳过。
PLAN
    exit 0
fi

scenario_sdk() {
    module_begin "sdk"

    if ! command -v python3 >/dev/null 2>&1; then
        skip "Python SDK checks (python3 is not available)"
        module_end
        return
    fi
    if [[ ! -f "$ROOT/python/polar/client.py" ]]; then
        skip "Python SDK checks (python/polar is missing)"
        module_end
        return
    fi

    local auth_args=() verify_args=()
    if [[ "$AUTH_MODE" == bearer ]]; then
        auth_args=(--token "$BEARER")
    else
        auth_args=(--user "$USER" --password "$PASSWORD")
    fi
    [[ "$INSECURE" == 1 ]] || verify_args=(--verify)

    local out
    if ! out=$(PYTHONPATH="$ROOT/python" python3 "$ROOT/tests/scenarios/automation/sdk_check.py" \
        --url "$URL" "${auth_args[@]}" ${verify_args[@]+"${verify_args[@]}"} \
        --image "${IMAGE_NAME:-}" --template "${TPL_NAME:-}" --guest "${VM_NAME:-}" 2>&1); then
        bad "Python SDK checks crashed" "$(head -c 300 <<<"$out")"
        module_end
        return
    fi

    local line label
    while IFS= read -r line; do
        case "$line" in
            PASS\ *) ok "${line#PASS }" ;;
            SKIP\ *) skip "${line#SKIP }" ;;
            FAIL\ *) label="${line#FAIL }"; bad "$label" ;;
        esac
    done <<<"$out"

    module_end
}
