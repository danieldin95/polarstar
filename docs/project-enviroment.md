# PolarStar 项目环境指南

在 PolarStar 中创建一个 ENV，可以把多台虚拟机、专用网络和项目初始化脚本一起交付给开发者。
PolarStar 负责实例放置、分配地址、执行引导和到期停机。项目仓库
[danieldin95/polar-env](https://github.com/danieldin95/polar-env)（原 `k8s-env`）提供应用安装脚本和环境样例。

| 场景 | 实例拓扑 | 仓库样例 | 适用范围 |
| --- | --- | --- | --- |
| Kubernetes | 1 个 master 和 1 个或多个 worker | `env.json` | 测试调度、跨宿主机 Pod 通信、DNS 和 Service |
| Kubernetes + OVN | 同上，每台 VM 再运行 OVS | `env.ovn.json` | 在 Kubernetes 上验证 OVN 控制面和 Chassis 注册 |
| PostgreSQL 16 | 3 台 VM，一主两备 | `env.postgresql.json`（仅通过离线测试） | 验证流复制、自动切换和旧主库重新加入 |

<!-- TOC -->
## 目录

- [创建项目环境](#创建项目环境)
- [部署 Kubernetes](#部署-kubernetes)
- [验证 Kubernetes 和 OVN](#验证-kubernetes-和-ovn)
- [PostgreSQL 高可用方案](#postgresql-高可用方案)
- [续约与回收](#续约与回收)
<!-- /TOC -->

## 创建项目环境

1. 在 [Dashboard 的环境页](dashboard.zh-CN.md#环境页)打开 **创建环境**。填写名称并设置 TTL，
   例如 `1` 天。JSON 样例中的 `4h` 适用于 API。跨宿主机测试时，为每个实例明确选择节点，
   确认每个目标节点都具备所选模板、镜像和部署密钥。
2. 模板选择节点上的虚拟网络，管理网卡通过 DHCP 获取地址，用于 SSH 和拉取项目依赖。
   在 **添加网络** 中另建 ENV 私有 VXLAN，接入所有需要互通的实例，MTU 设为 `1450`，VNI 留空自动分配。
   确认各宿主机的 VXLAN 底层地址互通，私有网段与管理网、Pod 和 Service 网段互不重叠。
3. 在 **项目仓库** 中填写 `git@github.com:danieldin95/polar-env.git`，选择分支或标签并测试访问。
   复用仓库中的 JSON 时，检查 `project.url`、目标节点、模板、密钥引用、VNI 和登录公钥是否适合本环境。
4. 在 **客户机配置 → 创建后命令** 中填写对应的引导命令，并添加自己的 SSH 公钥。
   所有实例都执行这条命令，从 `/etc/polar` 读取各自的角色。使用预装 Python 3 和 Bash 的 Ubuntu 24.04 模板。
   如果创建后命令和自动化仓库都留空，当前 `polar-env` 只输出使用说明，不会部署集群。

实例标签可以逗号分隔，例如 `worker=true,zone=east`。Bootstrap 将每个标签写成单独一行。
平台根据实例总数生成 `nodes`，并写入环境名。以下是三实例环境中一台 worker 的部分内容。

```text
lightstar.io/cluster-environment=k8s-dev
nodes=3
worker=true
zone=east
```

标签在客户机内以明文保存。不要在标签中填写密码、令牌或私钥。

## 部署 Kubernetes

以 `k8s-dev` 为例，选用下表前两行即可跨宿主机部署。需要多个 worker 时，在创建时加入第三行或更多实例。
将唯一的 `master=true` 实例排在首位，便于 worker 通过私网的 `.2` 地址获取加入信息。
其余实例各设 `worker=true`，共 2–16 个实例。这里的 `nodes=3` 包括 master。

| 实例名称 | 放置节点 | 模板示例 | 实例标签 |
| --- | --- | --- | --- |
| `master` | `node-254` | `u24c4g` | `master=true` |
| `worker` | `node-250` | `u24c4g` | `worker=true,zone=east` |
| `worker-2`（可选） | `node-250` | `u24c4g` | `worker=true,zone=east` |

根据要测试的组件选择一组网络和命令，网段需与对应脚本的 `OVERLAY_SUBNET` 一致。

| 环境 | 私有 VXLAN | 创建后命令 |
| --- | --- | --- |
| `k8s-dev` | `10.77.0.0/24` | `k8s/auto` |
| `ovn-dev` | `10.78.0.0/24` | `ovn/auto` |

两种脚本都会准备 containerd 和 kubeadm。master 在私网地址上初始化控制面，安装 Flannel，
并短时提供加入集群所需的信息。各 worker 通过私网获取加入信息并执行 `kubeadm join`。
master 等待预期数量的节点全部就绪。无需分别配置两套创建后命令。

OVN 方案还会在每台 VM 安装 OVS，并在 Kubernetes 的 `openstack` 命名空间部署 OVN
数据库、northd 和各节点的控制器。Pod 网络仍使用 Flannel。

## 验证 Kubernetes 和 OVN

在环境详情逐台打开 **Bootstrap Log**。所有实例引导成功后，ENV 才会显示 `ready`。
检查每个实例的创建后命令已成功完成，且日志中各有一行 `automation_RESULT rc=0`。
登录 master 后执行以下命令。

```sh
kubectl get nodes -o wide
kubectl get pods -A -o wide
```

- 节点数应与实例数相同，所有节点均为 `Ready`，`INTERNAL-IP` 与环境详情中的 VXLAN 地址一致。
- 检查 CoreDNS 和 Flannel 状态。将两个测试 Pod 分别调度到不同宿主机的节点上，
  从一个 Pod 解析 `kubernetes.default.svc.cluster.local`，再通过 Service 访问另一个 Pod。
- OVN 环境还需执行 `kubectl -n openstack get pods -o wide`，检查控制面 Pod 就绪且每个节点都有控制器。
  确认 OVN 中注册的 Chassis 数量与实例数一致。
- worker 等待超时时，先检查 master 日志、每台实例的 `/etc/polar`、私网地址和跨宿主机连通性。

**已有实测**　2026-12-20 使用 `b8e10b6` 在 `node-254` 和 `node-250` 跨宿主机部署两个实例，
约 10 分 19 秒后两节点均为 `Ready`。跨节点 Pod 互通、DNS 和 ClusterIP HTTP 访问通过。
这次测试仅覆盖双实例，多 worker 仅做过离线模拟。详见[原始设计与实测记录](report/20261220-kubernetes-design.md#96-跨宿主机实测2026-12-20)。

## PostgreSQL 高可用方案

使用 `env.postgresql.json` 样例，或在 **创建后命令** 中填写 `postgresql/auto`。
脚本在三台全新的 VM 上安装 PostgreSQL 16、Patroni 和 etcd，无需 Kubernetes。
**目前仅通过离线测试**，请使用隔离的临时环境。默认采用异步复制，故障切换时可能丢失尚未复制的事务。

### 实例与网络

创建独立的 `postgresql-dev` 环境。三台 VM 都接入 `postgresql-net` 私有 VXLAN，
前缀 `10.79.0.0/24`，MTU `1450`。按下表顺序接入，脚本会核对成员编号和私网地址。

| 实例 | 实例标签 | 预期私网地址 |
| --- | --- | --- |
| `pg1` | `postgresql=true,index=1` | `10.79.0.2` |
| `pg2` | `postgresql=true,index=2` | `10.79.0.3` |
| `pg3` | `postgresql=true,index=3` | `10.79.0.4` |

平台自动注入 `nodes=3`。`index` 是唯一成员编号，用于生成成员名和核对地址。
Patroni 动态选主，三台 VM 都可能成为主库。无需配置 `master=true` 或 `worker=true`。

每台 VM 运行一个 etcd 成员。三成员集群需要[至少两个成员维持多数派](https://etcd.io/docs/v3.6/faq/)。
只有 `node-254` 和 `node-250` 时，可按 2+1 放置做功能测试。运行两个成员的宿主机离线会使 etcd 失去多数派。
若要验证任意一台宿主机故障后仍能切换，需把三台 VM 分散到三台独立宿主机。

### 选主、复制与访问

1. 引导脚本先核对 `/etc/polar` 和私网地址，建立三成员 etcd 集群，再由 Patroni 协调选主。
   主库接受写入，两台备库通过 PostgreSQL 物理流复制持续回放主库的变更。
2. 私网承载 PostgreSQL 连接及复制（TCP `5432`）、Patroni API（`8008`）、
   etcd 客户端与成员通信（`2379`、`2380`）。首次引导时，`pg2` 和 `pg3` 通过 TCP `18081`
   向 `pg1` 申请证书。签发依赖私网隔离，请勿接入其他实例。
3. 样例不配置 VIP。为应用创建数据库和账号后，可在 libpq 中列出三个私网地址并设置
   `target_session_attrs=read-write`，切换后重新连接可写节点。若应用运行在另一个 Kubernetes ENV，
   还需单独配置跨环境路由和访问控制。

### 验收条件

在任一成员上执行以下命令，确认有一个 Leader 和两个 Replica。

```sh
sudo -n -u postgres timeout 20 patronictl -c /etc/polar-postgresql/patroni.yml list
```

- **选主**　检查 etcd 三个成员健康，Patroni 只报告一个主库。分别在三台 VM 上执行
  [`SELECT pg_is_in_recovery();`](https://www.postgresql.org/docs/16/functions-admin.html)。
  主库应返回 `false`，两台备库均返回 `true`。
- **复制**　在主库查询 [`pg_stat_replication`](https://www.postgresql.org/docs/16/monitoring-stats.html#MONITORING-PG-STAT-REPLICATION-VIEW)，
  确认两个备库地址均处于 `streaming` 状态。在主库写入并提交一条带唯一标识的测试记录，限时检查两台备库都能读到。
- **故障切换**　在隔离测试环境中模拟当前主库失效，确认剩余两台仍有多数派、仅一台新主库可写。
  客户端重连并验证新的写入。恢复原主库后，确认它作为备库重新加入，并能读到切换后写入的记录。

## 续约与回收

新建 ENV 的 TTL 最长为 365 天。到期前 7 天，环境列表和详情页会显示提醒。可在详情页续约，每次最多延长至续约时刻起 365 天。
到期后虚拟机关机，部署、虚拟机、磁盘和网络均保留。手动删除部署会回收实例和环境私有网络。需要保留的数据库备份、测试结果和日志应提前导出到环境之外。
