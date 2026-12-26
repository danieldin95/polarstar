#!/usr/bin/env bash
# Sourced by tests/scenario.sh.

if [[ ${BASH_SOURCE[0]} == "$0" && ${1:-} == --describe ]]; then
    cat <<'PLAN'
【dashboard】资源统计和审计
预置条件  已登录，starctl 可连接节点。
输入参数  --url 和登录账号，audit --csv 导出。
测试步骤与状态检查
  1. 执行 hyper、hyper stats、guest stats 和 guest usage，核对 hyper.name、instance.total 和采样时间 at。
  2. 列出网桥、DHCP 租约与审计记录，检查 CSV 首行从 User 到 TokenId 的列名及顺序。
预期结果  查询均成功，at 和 metadata.total 是数字，审计表头完整。
PLAN
    exit 0
fi

scenario_dashboard() {
    say "dashboard: resource counts, topology and audit"
    if cli_check "hypervisor details" hyper; then
        [[ -n "$(get hyper.name)" ]] && ok "hypervisor has an address" || bad "hypervisor address missing"
    fi
    if cli_check "dashboard resource counts" hyper stats; then
        [[ -n "$(get instance.total)" ]] && ok "instance total is present" || bad "instance total missing"
    fi
    cli_check "guest capacity statistics" guest stats
    if cli_check "guest resource usage" guest usage; then
        [[ "$(get at)" =~ ^[0-9]+$ ]] && ok "guest usage sample time" || bad "guest usage sample time missing"
        [[ "$(get metadata.total)" =~ ^[0-9]+$ ]] && ok "guest usage metadata" || bad "guest usage metadata missing"
    fi
    cli_check "host bridges" bridge list
    cli_check "all DHCP leases" network leases
    cli_check "audit log" audit
    if cli audit --csv >"$WORK/audit.csv" && head -n 1 "$WORK/audit.csv" | grep -qx 'User,Date,Client,Action,Method,URL,Target,Status,Message,TokenOwner,TokenId'; then
        ok "audit CSV header"
    else
        bad "audit CSV export"
    fi
}
