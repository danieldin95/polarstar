#!/usr/bin/env bash
# Sourced by tests/scenario.sh. Explicit URI enables host-side checks; an
# optional container runs virsh there, with the same URI when supplied.

if [[ ${BASH_SOURCE[0]} == "$0" && ${1:-} == --describe ]]; then
    cat <<'PLAN'
【libvirt】核对宿主机状态
预置条件  可选。virsh 必须指向与服务相同的虚拟化环境。
输入参数  LIGHTSTAR_TEST_LIBVIRT_URI 或 LIGHTSTAR_TEST_LIBVIRT_CONTAINER，可组合使用。
测试步骤与状态检查
  1. 运行 virsh uri，检查连接是否成功。
  2. 用测试资源标识执行 net-info 或 dominfo，检查 Autostart 字段。
预期结果  libvirt 自启动保持 no 或 disable。未配置 URI 和容器时不执行。
PLAN
    exit 0
fi

libvirt_enabled() {
    [[ -n "$LIBVIRT_CONTAINER" || -n "$LIBVIRT_URI" ]]
}

libvirt_cmd() {
    local connection=()
    [[ -z "$LIBVIRT_URI" ]] || connection=(-c "$LIBVIRT_URI")
    if [[ -n "$LIBVIRT_CONTAINER" ]]; then
        docker exec -e LC_ALL=C "$LIBVIRT_CONTAINER" virsh "${connection[@]}" "$@"
    else
        LC_ALL=C virsh "${connection[@]}" "$@"
    fi
}

libvirt_autostart_off() {
    local kind=$1 resource=$2 info
    if ! info=$(libvirt_cmd "$kind" "$resource" 2>&1); then
        bad "cannot inspect libvirt resource $resource; check the test hypervisor target" "$info"
    elif grep -Eq '^Autostart:[[:space:]]+(no|disable)[[:space:]]*$' <<<"$info"; then
        ok "libvirt autostart stays off"
    else
        bad "libvirt autostart is not disabled for $resource" "$info"
    fi
}
