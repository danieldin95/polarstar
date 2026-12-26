#!/usr/bin/env bash
# Sourced by tests/scenario.sh.

if [[ ${BASH_SOURCE[0]} == "$0" && ${1:-} == --describe ]]; then
    cat <<'PLAN'
【network】NAT、DHCP 和 DNS
预置条件  已登录，节点能创建临时 libvirt 网络。
输入参数  测试网桥、10.77.0.0/24、8.8.8.8、1.1.1.1 和 lab.local。
测试步骤与状态检查
  1. 创建 NAT，列出网络并用 UUID 查询自动生成的地址范围。
  2. 切换自启动，检查配置、XML 的 forwarder 和 domain，停止并启动网络。
预期结果  DHCP 为 10.77.0.2 至 10.77.0.254，DNS 与域名一致，状态切换成功。
PLAN
    exit 0
fi

scenario_network() {
    say "network: create NAT with DNS and an auto-generated DHCP range, then change its state"
    cli_check "create $NET_NAME" network create "$NET_NAME" --bridge "$BRIDGE_NAME" \
        --mode nat --address 10.77.0.1 --prefix 24 \
        --dns 8.8.8.8,1.1.1.1 --domain lab.local || return
    CREATED_NET="$NET_NAME"
    if cli_check "list networks" network list; then
        local uuid
        uuid=$(find_item name "$NET_NAME" uuid)
        if [[ -n "$uuid" ]]; then
            CREATED_NET="$uuid"
            ok "$NET_NAME is listed"
        else
            bad "$NET_NAME is missing"
        fi
    fi
    cli_check "disable network autostart" network autostart "$CREATED_NET" false
    if cli_check "show network configuration" network show "$CREATED_NET"; then
        expect autostart False
        expect bridge "$BRIDGE_NAME"
        expect range.0.start 10.77.0.2
        expect range.0.end 10.77.0.254
        expect dns.0 8.8.8.8
        expect dns.1 1.1.1.1
        expect domain lab.local
    fi
    cli_check "enable network autostart" network autostart "$CREATED_NET" true
    if cli_check "read enabled network autostart" network show "$CREATED_NET"; then
        expect autostart True
    fi
    if libvirt_enabled; then
        libvirt_autostart_off net-info "$CREATED_NET"
    fi
    cli_check "disable network autostart" network autostart "$CREATED_NET" false
    if cli_check "read network autostart after disable" network show "$CREATED_NET"; then
        expect autostart False
    fi
    if cli_check "dump network XML" network xml "$CREATED_NET"; then
        grep -q '<network' "$BODY" && ok "network XML" || bad "network XML missing"
        grep -q '<forwarder addr=.8.8.8.8.' "$BODY" && ok "network XML carries DNS" || bad "network XML misses DNS"
        grep -q '<domain name=.lab.local.' "$BODY" && ok "network XML carries DNS domain" || bad "network XML misses DNS domain"
    fi
    cli_check "stop network" network stop "$CREATED_NET"
    cli_check "start network" network start "$CREATED_NET"
    cli_check "list this network's DHCP leases" network leases "$CREATED_NET"
    if cli_check "read active network state" network show "$CREATED_NET"; then
        expect state active
    fi
}
