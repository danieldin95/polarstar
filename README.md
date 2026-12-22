# PolarStar

<a href="README.en.md" title="Switch to English"><img align="right" src="misc/images/lang-en.svg" alt="English"></a>

**让开发测试更简单，让每次交付更可靠**

PolarStar 是基于 KVM 和 libvirt 的多节点开发测试环境平台。选好镜像和 Git 仓库，就能按需创建开发机，也能用项目样例部署 Kubernetes、OVN 和 PostgreSQL 测试环境。开发者可以通过 VPN 接入私网，用 SSH 登录实例。CI 和 AI Agent 可以通过 API 检查启动结果、收集日志并回收环境。

> **单机环境**可直接使用 **LightStar**。PolarStar 统一管理多个节点，支持跨主机调度、镜像分发和私有网络。

[快速上手](#快速上手) · [部署集群](#部署集群) · [接入网络](#接入网络) · [Dashboard 指南](docs/dashboard.zh-CN.md) · [文档索引](docs/README.md)

![PolarStar 仪表盘示例，展示两个节点的健康状态、跨节点运行的 Kubernetes 实例和存储用量](misc/images/polarstar-dashboard.zh-CN.png)

## 从代码到可用环境

| 场景 | PolarStar 可以做什么 |
| --- | --- |
| 个人开发 | 从模板或镜像创建虚拟机，注入 SSH 公钥，首次启动时克隆仓库并执行初始化命令。 |
| 多机联调 | 把服务端、客户端和数据库放进同一个环境，分别选择节点、镜像和私有网络，跨宿主机通信。 |
| 远程开发 | 通过 OpenVPN 访问已授权的实例，用私网地址登录，无需为每台虚拟机开放公网 SSH 端口。 |
| CI 与 AI Agent 测试 | 用限权令牌创建环境，跟踪任务，读取引导日志和诊断结果，按需下载证据包。 |
| 资源管理 | 在 Dashboard 管理虚拟机、快照、网络和存储，按环境设置有效期，自动回收过期资源。 |

## 快速上手

在已安装 KVM、libvirt 和 Docker Compose 的 Linux 主机上运行以下命令。节点容器默认同时启动内嵌的 PolarStar 管理面。

```bash
git clone https://github.com/danieldin95/lightstar.git
cd lightstar
docker build -f docker/Dockerfile -t lightstar:2.1.0 .
LIGHTSTAR_SOCKET=/var/run/libvirt \
  docker compose -f docker/docker-compose.yml up -d --no-build lightstar
```

内嵌 PolarStar 首次启动会创建独立的管理员账号。若未预置管理面账号文件，执行以下命令设置密码，并保存命令输出。

```bash
docker exec lightstar starctl passwd-reset --conf /etc/lightstar/cluster/manager --generate
```

- **PolarStar 多节点管理** · 打开 `http://<宿主机>:10011/ui`，使用各节点签发的 `admin` 令牌[注册节点](docker/README.zh-CN.md#polarstar集群管理面容器)，包括本机。
- **LightStar 单机环境** · 打开 `http://<宿主机>:10010/ui`，直接管理本机资源。

已配置证书时使用 HTTPS。首次登录后请立即修改管理员密码。初始登录、数据目录和独立部署步骤见[容器部署指南](docker/README.zh-CN.md)。

## 创建第一个项目环境

1. 在 PolarStar 的 **资源目录** 注册支持 cloud-init 的镜像，或使用已有模板。
2. 打开 **环境 → 环境参数 → 创建环境**，填写环境名和 Git 仓库地址。首个实例名留空时沿用环境名。私有仓库可选择部署密钥。
3. 按需添加实例和最多 3 个私有 VXLAN 网络。网络默认连接全部实例，可分别勾选。保存环境参数。
4. 在 **项目部署 → 添加部署** 选择刚保存的参数，点击 **下一步**，检查设置后点击 **部署**。打开部署详情，点击实例旁的 **引导日志** 查看控制台输出。

新环境默认保留 **365 天**。到期前 7 天，列表和详情页会提醒续约。每次续约可从当天起保留最多 365 天。**过期后会自动删除环境及其实例**，需长期保留的数据请提前导出。

## 部署集群

要验证应用能否跨节点通信，或演练数据库故障切换，可以从 [polar-env](https://github.com/danieldin95/polar-env) 的样例创建独立环境。PolarStar 按实例分配宿主机和私网地址，仓库脚本根据实例标签自动安装和配置各个节点。

| 环境 | 部署内容 | 适合验证 | 创建后命令 |
| --- | --- | --- | --- |
| Kubernetes（K8s） | 1 个控制平面节点和 1–15 个工作节点 | 跨宿主机 Pod 通信、DNS 解析和 Service 访问 | `k8s/auto` |
| Kubernetes + OVN | 每台虚拟机安装 Open vSwitch，在 Kubernetes 中部署 OVN。Pod 网络仍使用 Flannel | OVN 控制面是否就绪、各节点是否注册为 Chassis | `ovn/auto` |
| PostgreSQL 16 | 3 台虚拟机直接运行 PostgreSQL、Patroni 和 etcd，组成一主两备集群 | 流复制、主库故障切换和客户端重连 | `postgresql/auto` |

在 **环境 → 环境参数 → 创建环境** 中将项目仓库设为 `git@github.com:danieldin95/polar-env.git`，按[项目环境指南](docs/project-enviroment.md)填写实例标签和私有 VXLAN 网段。每套集群只需填写一次 **创建后命令**。实例启动后，查看各自的引导日志并检查集群状态。

Kubernetes 已在两台宿主机上完成部署验证，OVN 已在单台宿主机的两台虚拟机上验证。**PostgreSQL 部署脚本目前仅通过离线测试**，请在隔离的测试环境中使用。

## 接入网络

接入网络通过 OpenVPN 将开发者的电脑连接到节点的 `private` 网络。环境内的私有 VXLAN 用于实例间通信。请先[部署独立管理面](docker/README.zh-CN.md#polarstar集群管理面容器)并[配置 OpenLAN](docs/openlan.md)。快速上手中的内嵌管理面不提供此功能。

1. 管理员打开 **网络 → 接入网络 → polar**，配置 OpenVPN，选择要发布的节点，预览并应用路由变更。每个节点需有名为 `private` 的活动 IPv4 NAT 网络，网段互不重叠。
2. 在[管理页](docs/dashboard.zh-CN.md#openlan-管理页)下载个人配置 `polar.ovpn`。在 OpenLAN 中为账户绑定唯一的 VPN 地址，并单独允许该地址访问目标实例的 SSH 端口。
3. 将配置导入 OpenVPN 客户端，连接后使用实例在 `private` 网络上的 IP 地址和 SSH 密钥登录。配置文件含个人凭据，请勿共享。

## 文档与工具

- **使用与部署** · [Dashboard](docs/dashboard.zh-CN.md) · [二进制安装](dist/README.zh-CN.md) · [跨节点网络](docs/vxlan-mesh.md)
- **接入自动化** · [starctl CLI](docs/cli.md) · [Python SDK](python/README.md) · [API 与权限](docs/api-permissions.md) · [CI 示例](docs/automation.md) · [Agent 技能](docs/automation/README.md)
- **开发与贡献** · [架构](docs/architecture.md) · [测试](tests/README.zh-CN.md) · [GPL-3.0 许可](LICENSE)
