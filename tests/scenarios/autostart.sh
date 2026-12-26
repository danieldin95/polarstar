#!/usr/bin/env bash
# Sourced by tests/scenario.sh.
#
# The restart checks need:
#   LIGHTSTAR_TEST_SERVICE_CONTAINER  the LightStar container to restart
#   LIGHTSTAR_TEST_BRIDGE_CONTAINER   a container in the host netns, so the
#                                     test can delete a bridge out of band
# Without them the function is not called; the plain API checks below run in
# the network/datastore/guest scenarios.

if [[ ${BASH_SOURCE[0]} == "$0" && ${1:-} == --describe ]]; then
    cat <<'PLAN'
【autostart】服务重启与自启动恢复
预置条件  可选。测试容器允许重启，测试虚机已关机。
输入参数  LIGHTSTAR_TEST_SERVICE_CONTAINER、LIGHTSTAR_TEST_BRIDGE_CONTAINER，临时网桥及虚机 UUID。
测试步骤与状态检查
  1. 记录 host.json、虚机自启动和 boot ID，手动移除测试网桥。
  2. 重启服务容器，等待登录页恢复，重新登录并检查网桥、已配置的 SR-IOV 及虚机状态。
预期结果  网桥恢复，同一次宿主机启动不会重复拉起虚机。缺少容器时跳过相应检查。
PLAN
    exit 0
fi

scenario_autostart_restart() {
    if [[ -z "$BRIDGE_TEST_CONTAINER" ]]; then
        skip "restart persistence needs LIGHTSTAR_TEST_BRIDGE_CONTAINER"
        return
    fi
    say "autostart: host state is restored on restart, guest autostart does not re-run"

    cli_check "create autostart bridge" bridge create "$AUTOSTART_BRIDGE" || return
    AUTOSTART_BRIDGE_CREATED=1
    if docker exec "$SERVICE_CONTAINER" cat /etc/lightstar/host.json >"$WORK/host.json" 2>/dev/null; then
        if python3 - "$WORK/host.json" "$AUTOSTART_BRIDGE" <<'PY'
import json, sys
data = json.load(open(sys.argv[1]))
assert sys.argv[2] in data.get("bridges", {}), "bridge is not in host.json"
PY
        then
            ok "bridge is recorded in host.json"
        else
            bad "bridge is missing from host.json"
        fi
    else
        skip "host.json is not readable in $SERVICE_CONTAINER"
    fi
    if [[ -s "$WORK/host.json" ]]; then
        python3 - "$WORK/host.json" >"$WORK/sriov.txt" <<'PY'
import json, sys
for name, count in json.load(open(sys.argv[1])).get("sriov", {}).items():
    print(name, count)
PY
        if [[ -s "$WORK/sriov.txt" ]]; then
            while read -r pf want; do
                got=$(docker exec "$SERVICE_CONTAINER" cat "/sys/class/net/$pf/device/sriov_numvfs" 2>/dev/null || true)
                if [[ "$got" == "$want" ]]; then
                    ok "sriov $pf has $want VFs"
                else
                    bad "sriov $pf has '${got:-missing}' VFs, expected $want"
                fi
            done <"$WORK/sriov.txt"
        else
            skip "host.json has no sriov state"
        fi
    fi

    if docker exec "$BRIDGE_TEST_CONTAINER" ip link delete dev "$AUTOSTART_BRIDGE" >/dev/null 2>&1; then
        ok "removed the bridge out of band"
    else
        bad "could not remove the bridge out of band"
        return
    fi

    cli_check "enable guest autostart while shut off" guest autostart "$CREATED_VM" true
    if cli_check "read guest before restart" guest show "$CREATED_VM"; then
        expect autostart True
        expect state shutoff
    fi

    if docker restart "$SERVICE_CONTAINER" >/dev/null 2>&1; then
        ok "restarted $SERVICE_CONTAINER"
    else
        bad "could not restart $SERVICE_CONTAINER"
        return
    fi

    local deadline=$((SECONDS + TIMEOUT))
    while ((SECONDS < deadline)); do
        api GET /ui/login
        [[ "$HTTP_CODE" == 200 ]] && break
        sleep 1
    done
    if [[ "$HTTP_CODE" != 200 ]]; then
        bad "service did not come back after restart"
        return
    fi
    form /ui/login "name=$USER" "password=$PASSWORD"
    api GET /api/hyper
    if [[ "$HTTP_CODE" == 200 ]]; then
        ok "login after restart"
    else
        bad "login after restart" "$HTTP_CODE"
        return
    fi

    # The daemon restores host.json before it decides about autostart, so the
    # bridge deleted above must come back.
    local restored=0
    deadline=$((SECONDS + TIMEOUT))
    while ((SECONDS < deadline)); do
        if cli --json bridge show "$AUTOSTART_BRIDGE" >"$BODY" 2>/dev/null; then
            restored=1
            break
        fi
        sleep 1
    done
    if [[ "$restored" == 1 ]]; then
        ok "bridge restored from host.json"
    else
        bad "bridge was not restored from host.json"
    fi
    if docker exec "$BRIDGE_TEST_CONTAINER" ip link show dev "$AUTOSTART_BRIDGE" >/dev/null 2>&1; then
        ok "bridge link exists after restart"
    else
        bad "bridge link is missing after restart"
    fi
    if [[ -s "$WORK/sriov.txt" ]]; then
        while read -r pf want; do
            if docker exec "$SERVICE_CONTAINER" sh -c "ip -br link show $pf | grep -q ' UP '" >/dev/null 2>&1; then
                ok "sriov $pf is up after restart"
            else
                bad "sriov $pf is down after restart"
            fi
        done <"$WORK/sriov.txt"
    fi

    # The host did not reboot, so the boot-id guard must keep the guest off.
    if cli_check "read guest after restart" guest show "$CREATED_VM"; then
        expect autostart True
        expect state shutoff
    fi
    if docker exec "$SERVICE_CONTAINER" cat /etc/lightstar/autostart.json >"$WORK/autostart.json" 2>/dev/null; then
        if python3 - "$WORK/autostart.json" "$VM_NAME" <<'PY'
import json, sys
data = json.load(open(sys.argv[1]))
assert data.get("bootId"), "boot id is missing"
assert sys.argv[2] in data.get("guests", []), "guest is not registered"
PY
        then
            ok "autostart registry keeps the guest and boot id"
        else
            bad "autostart registry lost the guest or boot id"
        fi
    else
        skip "autostart.json is not readable in $SERVICE_CONTAINER"
    fi

    cli_check "disable guest autostart after restart" guest autostart "$CREATED_VM" false
    if cli_check "remove autostart bridge" bridge remove "$AUTOSTART_BRIDGE"; then
        AUTOSTART_BRIDGE_CREATED=0
    fi
}
