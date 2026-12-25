# PolarStar 部署 OpenLAN

PolarStar 可连接管理节点上已有的 OpenLAN Switch，也可接入单独运行的 Switch 容器。远程用户通过 OpenVPN 接入，
用实例的 `private` 地址和 SSH 密钥登录。OpenLAN 管理防火墙和源地址转换，
LightStar 节点与实例无需安装 OpenLAN，也无需配置 VPN 地址池的回程路由。

[部署前检查](#部署前检查) · [复用已有 Switch](#复用已有-switch) · [独立运行 Switch](#独立运行-switch) · [开通访问](#开通访问) · [验收与撤销](#验收与撤销)

## 部署前检查

根据 Switch 的网络模式选择一个 PolarStar 连接配置。示例默认通过本机地址访问管理 API，也支持管理节点可达的远程 HTTPS 地址。
如 Switch 使用其他端口，设置 `OPENLAN_API_PORT`。

| Switch 网络模式 | PolarStar 连接配置 | 管理 API 默认地址 |
| --- | --- | --- |
| 宿主网络（254） | [docker-compose.openlan-host.yml](../docker/docker-compose.openlan-host.yml) | `https://127.0.0.1:10000` |
| Docker 网桥 | [docker-compose.polarstar-openlan.yml](../docker/docker-compose.polarstar-openlan.yml) | `https://localhost:11000` |

两个配置都会设置 `POLARSTAR_OPENLAN_DIR`，让独立 PolarStar 读取挂载的连接凭据。
未挂载凭据时，也可通过「网络 → 接入网络 → 连接设置」手动接入独立网桥模式的 Switch。
填写 HTTPS 地址（域名或 IP，可带端口）和 Token，测试并保存后生效。CA 证书可选。
留空时优先使用已保存的 CA，其次使用挂载的 `ca.crt`，两者都没有时使用系统信任库。
`Insecure` 默认关闭。勾选后仍使用 HTTPS，但跳过服务端证书校验，仅建议在测试环境中使用。
未指定互联参数时采用
Docker 示例的网关 `172.31.255.1` 和网段 `172.31.255.0/29`。自定义部署请设置
`POLARSTAR_OPENLAN_GATEWAY` 和 `POLARSTAR_OPENLAN_TRANSIT`。宿主模式仍需挂载 `host.json`。
「接入网络」中的「OpenLAN Web 控制台」默认指向远程 Switch 的 HTTPS 地址。
若 API 使用回环地址，链接使用浏览器访问 PolarStar 的主机名和当前 Switch 的 HTTPS 端口。
若使用独立域名或反向代理，可在启动 PolarStar 前设置
`POLARSTAR_OPENLAN_CONSOLE_URL=https://openlan.example.org/`。地址只接受 HTTPS，请勿附带凭据、查询参数或片段。
Docker 网桥示例只向宿主机回环地址发布管理端口，远程浏览器需使用可达的控制台入口。
控制台链接不会更改端口绑定，也不会传递 PolarStar 的登录凭据。

**新建 `polar` 默认使用 `169.254.169.254/32`，并开启 `snat=openvpn`**。
已有网络保留原网桥地址。PolarStar 只管理专用网络 `polar`，不要复用业务网络。

| 对象 | 地址 | 作用 |
| --- | --- | --- |
| OpenLAN 网络 `polar` | 默认 `169.254.169.254/32` | Switch 网桥只占一个地址。现有网络沿用实际网桥地址 |
| OpenVPN 入口 | 例 `100.100.5.254:1194/tcp` | 客户端建立隧道时连接的可达地址 |
| OpenVPN 地址池 | 例 `192.168.232.0/24` | 分配给隧道客户端，独立于网桥和实例网段 |
| 254 的 `private` | `192.168.236.0/24` | 管理宿主直连的实例网段 |
| 250 的 `private` | `192.168.251.0/24` | 通过 `100.100.5.250` 到达的实例网段 |

`polar` 仅承载接入 VPN。下载的配置会忽略服务端推送的 `169.254.169.254` 路由，
避免改变客户端到本地元数据服务的路径。节点私网路由仍照常下发。

每个节点使用一个名为 `private` 的运行中 IPv4 NAT 网络。节点之间的前缀必须唯一，
并与 VPN 地址池、管理网、Docker 互联段和业务网段错开。已有合规网络可直接使用。
节点私网独立于 Create Env 的最多三个环境私网，环境到期不会删除它。
节点需启用 IPv4 转发。通过管理网确认下一跳可达，并检查 libvirt 转发与实例回程。

需要 32 个可用地址时，预留 1 个网关和 31 个 DHCP 地址。`/27` 扣除网络和广播地址
只剩 30 个，最小可用前缀为 `/26`。已有 `/24` 也可限制 DHCP 范围，无需改前缀。
例如 250 的网关为 `192.168.251.1`，DHCP 范围为 `192.168.251.2–192.168.251.32`。

缺少 `private` 时，在「网络 → 创建网络」选择目标节点和 NAT，显式填写网关、前缀及
DHCP 起止地址。模板网卡选择对应的 **Virtual Network**。节点按网络名解析本地网桥。
发布路由前核对实例确实连接了该网络。

## 复用已有 Switch

从仓库根目录执行。沿用原 Compose 项目名、基础文件、镜像版本和 `POLARSTAR_ROOT`。
以下示例使用 root 和默认目录。管理 API 证书需覆盖 `localhost`。

### 准备连接和宿主策略

复制 CA。已有专用 Token 时跳过签发并保留原文件。如果 `polar` 尚不存在，
可在 Switch 中先建网，或在挂载策略后使用 Dashboard 的「连接设置」创建。
手工创建时选择 `openlan` provider、默认网桥地址和 `snat=openvpn`，保存网络。

```bash
umask 077
base=/opt/polarstar/openlan
install -d -m 700 "$base" "$base/client"
sw=openlan-switch-1
docker cp "$sw:/var/openlan/cert/ca.crt" "$base/client/ca.crt"
docker exec "$sw" bash -ec '
  umask 077
  tmp=$(mktemp /run/polar-admin.XXXXXXXX)
  trap "rm -- $tmp" EXIT
  openlan token create --name polarstar-manager --role network-admin \
    --network polar --ttl 30d --out "$tmp" >/dev/null
  cat "$tmp"
' > "$base/client/token.new" && test -s "$base/client/token.new" &&
  mv "$base/client/token.new" "$base/client/token"
```

在 `$base/client/host.json` 固定允许的节点、前缀和下一跳。
通过 `127.0.0.1:10000` 连接 Switch，校验专用 CA 和 `localhost`。
专用管理 Token 有效期 30 天。到期前重新签发并原子替换文件，验证 `status` 后吊销旧 Token。
无需重启管理容器。

```json
{
  "listen": "100.100.5.254:1194",
  "vpn": "192.168.232.0/24",
  "nodes": {
    "node-254": {"prefix":"192.168.236.0/24","nexthop":"local"},
    "node-250": {"prefix":"192.168.251.0/24","nexthop":"100.100.5.250"}
  }
}
```

新建网络时使用 `host.json` 的 `bridge`（省略时为 `169.254.169.254/32`），新建 OpenVPN 时使用 `vpn`。
已有网络以 Switch 实际网桥和 VPN 地址池为准。在 OpenLAN 后台修改后，刷新「接入网络」即可，
无需改写 `host.json`。PolarStar 会校验地址范围及其与节点私网、监听地址、远端下一跳的冲突。
`local` 使用当前网桥 IP 发布本机直连网段，内核保留直连路由。远端下一跳仍由宿主策略指定。
如后台同时修改了路由，请确认本机路由的下一跳与新网桥 IP 一致。PolarStar 不会自动覆盖不匹配的路由。

### 挂载到 PolarStar

已使用节点 Compose 时将它作为首个 `-f` 参数。以下命令只重建管理容器。

```bash
docker compose -f docker/docker-compose.polarstar.yml \
  -f docker/docker-compose.openlan-host.yml up -d --no-deps polarstar
```

接下来按[开通访问](#开通访问)操作。也可在配置好 OpenLAN ACL 后使用宿主模式命令。
`plan` 会核对策略中**全部**注册节点的私网，前缀不符时停止。
确认计划后才执行 `apply`，它会发布策略中的全部节点并开启 OpenVPN SNAT。
若只需发布部分节点，请使用 Dashboard。避免同时通过 CLI 和 Dashboard 写入。

```bash
docker exec polarstar polarstar -openlan status
docker exec polarstar polarstar -openlan plan
# 确认计划后执行
docker exec polarstar polarstar -openlan apply
docker exec polarstar polarstar -openlan status
```

## 独立运行 Switch

[docker-compose.openlan.yml](../docker/docker-compose.openlan.yml) 只启动 OpenLAN。
Switch 使用镜像的默认启动命令和证书。宿主机需支持 TUN 和特权容器。
从仓库根目录执行以下命令，无需安装或启动 PolarStar。

```bash
export OPENLAN_ROOT=/opt/openlan
install -d -m 700 "$OPENLAN_ROOT"/{config,vpn,secret}
docker compose -p openlan-vpn -f docker/docker-compose.openlan.yml up -d --wait --wait-timeout 420
```

沿用已有数据时，将 `OPENLAN_ROOT` 指向原有的 Switch 数据目录。已有自定义证书的部署
需保留对应的证书挂载和信任配置。默认管理 API 绑定本机 `11000` 端口。
OpenVPN 默认只发布到 `127.0.0.1:1194/tcp`。对外开放前先配置访问规则，
再设置 `OPENLAN_BIND` 和 `OPENLAN_PORT` 并重新执行部署命令。

### 可选的 PolarStar 接入

在同一台管理机上，给 PolarStar 加载 Docker 网桥模式的连接配置。保持原 Compose
项目名和其他覆盖文件。使用「连接设置」提供 Switch 的专用 Token 和可选的 CA，
也可参考上文的凭据挂载方式，使用实际的 Switch 容器名。此模式无需 `host.json`。

```bash
docker compose -f docker/docker-compose.polarstar.yml \
  -f docker/docker-compose.polarstar-openlan.yml up -d --no-deps polarstar
```

两端的 `OPENLAN_API_PORT`、`OPENLAN_TRANSIT` 和 `OPENLAN_GATEWAY` 需一致。
默认 Switch 地址为 `172.31.255.2`，网关为 `172.31.255.1`。远端节点需能经管理宿主
返回 Switch 地址。网桥模式默认使用 PolarStar 的访问主机和 `OPENLAN_PORT` 发布端口。
如果 VPN 有独立入口，可在管理端设置 `OPENLAN_PUBLIC=vpn.example.org:1194`
（对应容器内的 `POLARSTAR_OPENLAN_PUBLIC`），覆盖下载配置中的主机和端口。

## 开通访问

1. 以管理员身份打开「网络 → 接入网络」，点击右上角的「连接设置」。使用挂载的凭据，或填写
   HTTPS URL、仅限 `polar` 的 `network-admin` Token 和可选的 CA。测试确认 `polar` 缺失时再新建。
   若创建需要更高权限，可提供一次性 Token。测试成功后保存连接。
2. 在 OpenLAN 的 `polar` 网络中配置并保存默认拒绝策略。**防火墙规则由 OpenLAN 管理**。
   PolarStar 不安装宿主防火墙服务，也不按用户维护放行列表。
3. 在管理页新建或编辑 OpenVPN。TCP 可填 `:1194` 监听全部 IPv4 接口，
   或使用具体的 `IPv4:端口`。端口范围为 1024–65535。宿主模式仍按 `host.json` 限制监听地址。
   选择要发布的全部节点，确认 SNAT 显示 `scope · openvpn`，点击「应用」。
   漏选已发布的节点会撤回其路由。监听或路由变更可能需要客户端重连。
4. 点击「下载配置」，选择格式并点击「生成新口令并下载」。管理员可从「接入网络」面板首次下载。
   两种格式的 `remote` 默认使用访问 PolarStar 的域名或 IP 和 VPN 端口。
   例如通过 `https://polar.example.org:10011` 下载，VPN 端口为 `1194` 时，
   配置中会写入 `remote polar.example.org 1194`。使用反向代理时请保留原始 `Host`，
   并确保该地址的 VPN 端口可达。通过 `localhost` 下载时，优先回退到宿主策略 IP 或具体的监听 IP。
   使用密码登录的 Guest 可在「网络 → 接入网络」查看自己的 VPN 状态、下载配置和续期。
   连接设置、路由管理和 OpenLAN 控制台仅对管理员开放。
   默认的 **内嵌（Inline）** 将账号和口令写入 `polar.ovpn` 的 `<auth-user-pass>` 段。
   客户端不支持内嵌认证时，选择 **兼容（Compatible）** 并解压 `polar.zip`。
   可导入 `polar.ovpn`，按提示输入 `auth.txt` 第一行的账号和第二行的口令。
   如需自动登录，在解压目录中执行 `openvpn --config polar-auto.ovpn`，保留同目录的 `auth.txt`。
   两份配置共用一组凭据。请限制压缩包和解压文件的访问权限。
   系统按当前登录名签发账户，
   例如 `daniel` 对应 `daniel@polar`，租期约 24 小时。文件内含独立随机口令，请勿共享。
   PolarStar 不保存可取回的 VPN 明文口令。每次下载任一格式都会生成新口令，
   所有使用旧口令的设备重新连接时都要换用新凭据。只需要延长有效期时，请选择「续期」。
5. 在 OpenLAN 为用户绑定唯一 VPN 地址，核对实例归属后，只允许该客户端访问
   目标实例的 TCP 22。确保允许规则优先于默认拒绝规则。导入配置，连接后核对
   客户端地址和路由，再用实例 SSH 密钥登录。VPN 认证和实例访问授权分别生效。

### 查询和续期

「接入网络」面板和 OpenLAN 管理页均显示当前账户和本地时区的到期时间。
PolarStar 通过 `GET /api/vpn/client/polar` 查询当前账户的 OpenVPN 客户端登录状态。
仅匹配 `polar` 网络中当前账户的 `state=success` 会话，已分配静态地址的离线客户端不计为在线。
在线时显示 VPN IP 和登录时间，查询失败时显示状态未知。点击「刷新」可重新查询。
直接点击账户旁的「续期」，输入天数或选择新到期日期，核对后点击「确认续期」。

- 默认从原到期日顺延 7 天。已过期时从今天起算，日期以 OpenLAN 服务器为准。
- 最晚可选今天后 365 天。不足 7 天时默认选最晚日期。连续续期也不能超出上限。
- OpenLAN 按整点记录。续期保留原口令和 SSH 权限，无需重新下载配置。

旧版带 `ps-` 前缀的账户不会自动改名。升级后首次使用请下载同名账户的配置，
在 OpenLAN 核对地址绑定和授权，旧账户按原租期到期。若已有同名账户不属于
PolarStar 管理，系统会拒绝覆盖。

自定义连接使用 `cluster.key` 加密，保存到 `cluster/openlan.enc`，优先于只读挂载。
仅修改 URL 时，Token 留空会沿用已保存或挂载的 Token。测试和保存都会将 Token 发送到新地址，
请先核对地址。验证失败时保留原配置。更换 CA 或开启 `Insecure` 需重新输入 Token。轮换时更新对应来源，
验证成功再吊销旧 Token。两个容器应使用相同时区。

## 跨节点路径

以下为[双宿主复测](report/20261220-openlan-host.md)的临时测试地址。
OpenLAN 使用 `snat=openvpn`，由 Switch 在出口做一次 MASQUERADE。

```text
OpenVPN 客户端 192.168.232.2
  → 254 的 OpenLAN 网络 polar（核对源地址、目标地址和 TCP 端口）
    ├─ 直连 virbr0，源地址转换为 192.168.236.1
    │   → 本地测试端点 192.168.236.220:22
    └─ 经 100.100.5.250，源地址转换为 100.100.5.86
        → 250 的 virbr1 → 远端测试端点 192.168.251.40:22
```

远端实例回复给 `100.100.5.86`，254 根据连接跟踪还原客户端地址，经隧道返回。
出口地址取决于路由和网卡，可能与 VPN 入口 `100.100.5.254` 不同。

## 验收与撤销

- **连接成功但 SSH 超时**。检查客户端是否收到目标前缀、实例是否接入 `private`、
  OpenLAN ACL 是否命中，以及目标节点能否将回复送回 Switch 出口。再核对宿主转发、
  libvirt 网络和实例 SSH 服务。管理 API 可达不代表私网转发可用。
- **验证授权**。默认拒绝时无法建立 SSH。临时授权后分别测试本机和远端，
  检查服务端看到的来源。撤权后用新连接复测，已有会话需单独断开。
- **撤销访问**。先在 OpenLAN 移除允许规则并保存，再断开会话、禁用账号或回收地址。
  只撤回路由无法代替撤权。停用 OpenVPN 会断开客户端并撤回 `polar` 的所有私网路由。
  保留各节点已有的 NAT 网络和其他 OpenLAN 网络。

### 常用检查

- 管理连接失败时检查 HTTPS 地址、证书信任配置、Token 权限和有效期。节点服务 Token
  至少需要 `node:networks:r`。应用失败时按提示检查节点私网和监听地址。
- 在 Switch 容器内运行 `openlan acl --name polar rule list` 查看授权，
  用 `ip route` 检查下一跳。新建网络不会自动替用户授权 SSH。
- 停用后确认监听和专用路由已撤销，再吊销专用 Token，从 PolarStar 的部署命令中移除
  对应的连接配置文件并重建管理容器。保留原有 Switch 及其持久化配置。

[Dashboard 指南](dashboard.zh-CN.md#openlan-管理页) · [管理员 API](api-permissions.md)
