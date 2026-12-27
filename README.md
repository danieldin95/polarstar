# PolarStar

<a href="README.en.md" title="Switch to English"><img align="right" src="misc/images/lang-en.svg" alt="English"></a>

**让每一次测试变得可靠，让每一次部署变得便捷。**

PolarStar 基于 KVM 和 libvirt，为每个项目创建独立的开发测试环境。把 Git 仓库、虚拟机规格和私网配置保存为一套环境参数，就能为不同分支分别部署，也能在同一台测试机上定时拉取代码、运行测试并归档日志。

[快速上手](#快速上手) · [创建项目环境](#创建第一个项目环境) · [定时重跑测试](#定时重跑测试) · [部署集群](#部署集群) · [接入网络](#接入网络) · [文档索引](docs/README.md)

![PolarStar 仪表盘示例，展示两台宿主机上的六台虚拟机、项目部署状态和存储用量](misc/images/polarstar-dashboard.zh-CN.png)

## 快速上手

**LightStar** 在每台宿主机上管理虚拟机、快照、网络和存储。**PolarStar** 负责跨节点调度、镜像分发和项目部署。以下命令在已有 KVM、libvirt 和 Docker Compose 的 Linux 主机上启动一个 LightStar 节点及其内嵌的 PolarStar 管理面。

```bash
git clone https://github.com/danieldin95/lightstar.git
cd lightstar
LIGHTSTAR_SOCKET=/var/run/libvirt \
  docker compose -f docker/docker-compose.yml up -d --build lightstar
```

节点和管理面各有独立的 `admin` 账号，没有通用默认密码。升级会保留原密码，如果仍在使用旧版默认密码，请立即重置。全新安装时，等容器启动后分别设置密码。每条命令只显示一次新密码，请分开保存。如果已配置账号，请跳过对应命令。重置密码会使该账号的现有会话失效。

```bash
# LightStar 节点
docker exec lightstar starctl passwd-reset --conf /etc/lightstar --generate
# 内嵌 PolarStar 管理面
docker exec lightstar starctl passwd-reset --conf /etc/lightstar/cluster/manager --generate
```

| 入口 | 登录地址 | 登录后 |
| --- | --- | --- |
| LightStar | `http://<宿主机>:10010/ui` | 直接管理本机资源。只做单机管理可从这里开始。 |
| PolarStar | `http://<宿主机>:10011/ui` | 在 **集群** 中注册节点，再到 **环境** 部署项目。 |

已配置证书时使用 HTTPS。数据目录、证书和独立管理面的配置见[容器部署指南](docker/README.zh-CN.md)。

<details>
<summary>查看 PolarStar 登录页</summary>

![PolarStar 深色主题登录页，可使用密码或访问令牌登录](misc/images/polarstar-login.zh-CN.png)

</details>

### 注册部署节点

内嵌管理面会显示 `localhost`，但项目部署只调度已注册的节点。**要在本机部署项目，也需要用本机的网络地址注册一次。**

在每台目标宿主机上运行以下命令，输入该 **LightStar 节点** 的管理员密码。示例签发的令牌有效期为 30 天，到期前请在管理面更新。

```bash
docker exec -it lightstar bash -c '
  read -rsp "LightStar admin password: " LIGHTSTAR_PASSWORD && echo &&
  export LIGHTSTAR_PASSWORD &&
  starctl --url http://127.0.0.1:10010 token create polarstar-node --scope admin --expires 720h
'
```

在 PolarStar 的 **集群** 页添加节点，填写名称（如 `node-a`）、管理面可达的节点地址（如 `http://10.0.0.11:10010`）和上一步输出的 `token`。等节点状态变为 **就绪** 后再部署。

## 创建第一个项目环境

在 **环境参数** 中保存配置后，每次 **项目部署** 都会使用一份独立的参数副本。例如，可以用同一套配置分别部署主分支和待合并分支，同时运行两套环境。

1. **准备实例模板。** 在 **资源目录** 选择已有模板，或先注册支持 cloud-init 的镜像，再用它创建模板。确认每个目标节点都有该模板、底层镜像和所需的部署密钥。
2. **保存参数。** 打开 **环境 → 环境参数 → 创建环境**，填写环境名和 Git 仓库地址。通过 SSH 拉取代码时需选择部署密钥。登录虚拟机的 SSH 公钥在客户机配置中单独添加。新建或复制环境参数时，为每台实例选择 **实例模板**。部署时会保留模板的网卡配置，还可按需添加最多 3 个私有 VXLAN 网络。也可以点击 **导入**，选择本地 JSON 文件或从 Git 仓库根目录读取 `env.json` 或 `env.<项目名>.json`。
3. **部署实例。** 在 **项目部署 → 添加部署** 中选择参数，点击 **下一步**。填写部署名，确认分支、实例和节点。默认自动放置实例，也可为每台实例指定节点。点击 **部署** 后才会创建虚拟机。
4. **检查结果。** 打开部署详情，在 **已部署实例** 中核对节点、IP 和运行状态。点击 **引导日志** 查看控制台输出、代码检出和初始化过程。

**已有的纯镜像参数** 仍可从 **镜像库** 选择镜像。默认网卡会接入目标节点的 `private` 网络，请确认该网络已启用并配置了网桥。

![跨节点部署示例，api-test 和 build-runner 通过 test-net 通信，可分别查看引导日志](misc/images/polarstar-deployment.zh-CN.png)

**团队复用。** 将环境参数设为 **公开**，有部署权限的同事即可创建自己的私有部署。只想让一位同事查看时，选择 **私有 → 共享给**。参数与部署分别设置[可见性](docs/visibility.md)。

共享参数时，参数所有者名下被引用的模板、镜像（含模板底层镜像）和 SSH 登录公钥也会随之共享。**项目仓库和自动化仓库的部署密钥需要在每个目标节点单独授权。** 详见[管理面指南](docs/dashboard.zh-CN.md)。

**到期停机。** 未指定有效期时，部署向导默认填入 **3 天**。请在部署详情中核对到期时间，每次续期最远可选当天起 365 天。**到期后平台会关闭虚拟机，保留部署记录、虚拟机、磁盘和网络。** 续期后可手动开机。

## 定时重跑测试

例如，可以让同一部署的所有实例每天凌晨 2 点测试 `main` 分支。

1. 将[测试脚本](docs/automation/templates/star-auto/README.md)放在项目的 `.star/auto/` 目录或独立的自动化仓库中。部署时留空 **创建后命令**，使用默认执行流程。
2. 确保所有实例已就绪并运行，且 QEMU Guest Agent 支持 `guest-exec`。打开 **环境 → 定时重跑**，点击 **创建计划**，在弹框中勾选一个或多个部署。
3. 选择 **每天**、`02:00` 和 `Asia/Shanghai`，核对接下来三次执行时间，点击 **保存并启用**。

列表会显示最近一次运行的结果。点击部署名可编辑计划，点击历史记录数可查看运行历史。勾选多个计划可批量删除，运行历史和日志会保留。

![定时重跑示例，展示每日计划、三次运行的提交号、测试结果以及日志预览和下载入口](misc/images/polarstar-schedule.zh-CN.png)

每轮都会重新检出代码。在 **运行历史** 中按实例或提交号筛选，点击 **预览**，可在运行中查看 `bootstrap.log` 的检出和初始化进度，或切换到 `star-auto.log` 查看用例输出。预览每 5 秒刷新一次。归档后，点击 **下载** 可打包获取该实例本轮的全部日志及已生成的 AI 复核报告。计划不会自动开机或续期。详见[调度规则、归档期限和 API](docs/bootstrap-schedule.md)。

## 部署集群

要验证应用能否跨节点通信，或演练数据库故障切换，可以从 [polar-env](https://github.com/danieldin95/polar-env) 的样例创建独立环境。PolarStar 按实例分配宿主机和私网地址，仓库脚本根据实例标签自动安装和配置各个节点。

| 环境 | 部署内容 | 适合验证 | 创建后命令 |
| --- | --- | --- | --- |
| Kubernetes（K8s） | 1 个控制平面节点和 1–15 个工作节点 | 跨宿主机 Pod 通信、DNS 解析和 Service 访问 | `k8s/auto` |
| Kubernetes + OVN | 每台虚拟机安装 Open vSwitch，在 Kubernetes 中部署 OVN。Pod 网络仍使用 Flannel | OVN 控制面是否就绪、各节点是否注册为 Chassis | `ovn/auto` |
| PostgreSQL 16 | 3 台虚拟机直接运行 PostgreSQL、Patroni 和 etcd，组成一主两备集群 | 流复制、主库故障切换和客户端重连 | `postgresql/auto` |

在 **环境 → 环境参数 → 创建环境** 中将项目仓库设为 `git@github.com:danieldin95/polar-env.git`，按[项目环境指南](docs/project-enviroment.md)填写实例标签和私有 VXLAN 网段。选择部署密钥，并在 **创建后命令** 中填入表中对应的命令。自定义命令会替代定时重跑所需的默认执行流程。实例启动后，查看各自的引导日志并检查集群状态。

Kubernetes 已在两台宿主机上完成部署验证，OVN 已在单台宿主机的两台虚拟机上验证。**PostgreSQL 部署脚本目前仅通过离线测试**，请在隔离的测试环境中使用。

## 接入网络

接入网络通过 OpenVPN 将开发者的电脑连接到节点的 `private` 网络。环境内的私有 VXLAN 用于实例间通信。请先[部署独立管理面](docker/README.zh-CN.md#polarstar集群管理面容器)并[配置 OpenLAN](docs/openlan.md)。快速上手中的内嵌管理面不提供此功能。

1. 管理员打开 **网络 → 接入网络 → polar**，配置 OpenVPN，选择要发布的节点，预览并应用路由变更。每个节点需有名为 `private` 的活动 IPv4 NAT 网络，网段互不重叠。
2. 在[管理页](docs/dashboard.zh-CN.md#openlan-管理页)下载个人配置 `polar.ovpn`。在 OpenLAN 中为账户绑定唯一的 VPN 地址，并单独允许该地址访问目标实例的 SSH 端口。
3. 将配置导入 OpenVPN 客户端，连接后使用实例在 `private` 网络上的 IP 地址和 SSH 密钥登录。配置文件含个人凭据，请勿共享。

## 文档与工具

CI 和 AI Agent 可以使用管理面签发的 `env-automation` 令牌创建环境、跟踪任务、收集日志并回收资源。

- **使用与部署** · [Dashboard](docs/dashboard.zh-CN.md) · [二进制安装](dist/README.zh-CN.md) · [跨节点网络](docs/vxlan-mesh.md)
- **接入自动化** · [starctl CLI](docs/cli.md) · [Python SDK](python/README.md) · [API 与权限](docs/api-permissions.md) · [CI 示例](docs/automation.md) · [Agent 技能](docs/automation/README.md)
- **开发与贡献** · [架构](docs/architecture.md) · [测试](tests/README.zh-CN.md) · [GPL-3.0 许可](LICENSE)
