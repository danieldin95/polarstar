# 在 PolarStar ENV 中构建最小 Kubernetes 环境（设计稿）

> **历史记录**　本文保留双节点设计与 §9.6 跨宿主机实测。示例仓库已更名为
> [polar-env](https://github.com/danieldin95/polar-env)。当前部署步骤、角色标签和版本要求见
> [项目环境指南](../project-enviroment.md)。下文的主机名约定仅适用于早期脚本。
> 状态：独立项目 `polar-env` 已实现基础引导。2026-12-20 通过 PolarStar API 完成跨宿主机部署，详见 §9.6。Dashboard 操作见[环境页](../dashboard.zh-CN.md#环境页)。
> 基线：LightStar 2.1.0（`VERSION`），PolarStar Phase C（多成员 + VXLAN + 静态 IPAM，2026-12-17）已实现；调研日期 2026-12-19。
> 范围：ENV 侧复用现有托管集群环境、私有 VXLAN、静态 IP、bootstrap 日志和 TTL；Kubernetes 侧作为项目自动化仓库交付。MVP 不改平台核心。
> 关联：[多节点自动化与拓扑环境](../automation-multi-node.md)、[PolarStar ENV 自动化 skill](../automation/polarstar-env/SKILL.md)、[自动化 skill](../automation/SKILL.md)、[CLI 指南](../cli.md)、[架构说明](../architecture.md)。

<!-- TOC -->
## 目录

- [0. 结论摘要](#0-结论摘要)
- [1. 目标、非目标与假设](#1-目标非目标与假设)
- [2. 总体方案](#2-总体方案)
- [3. 拓扑与创建输入](#3-拓扑与创建输入)
- [4. 自动化仓库与入口](#4-自动化仓库与入口)
- [5. 成员内引导](#5-成员内引导)
- [6. 就绪、结果与生命周期](#6-就绪结果与生命周期)
- [7. 平台现状与硬约束](#7-平台现状与硬约束)
- [8. 平台改动建议](#8-平台改动建议)
- [9. 实施阶段与验收](#9-实施阶段与验收)
- [10. 风险与待确认事项](#10-风险与待确认事项)
- [11. 参考](#11-参考)
<!-- /TOC -->

## 0. 结论摘要

**一句话**：用 PolarStar 的**多成员 ENV** 提供 2 台 VM 和一条隔离的 VXLAN 网段；Kubernetes 由 ENV 的项目自动化在 guest 内自举：master 初始化控制面并等待 worker Ready，worker 通过 overlay 上的短时 rendezvous 取得 join 信息后加入。Kubernetes 逻辑不进入平台核心。

核心决策：

| # | 决策 | 内容 |
| --- | --- | --- |
| D1 | 平台边界 | ENV 只负责建机、网络、静态 IP、日志、TTL/回收；Kubernetes 由项目自动化仓库安装，Platform 不识别 K8s 语义。 |
| D2 | 拓扑 | 一个托管 ENV、两个成员 `master` / `worker`；一条**环境私有 VXLAN**（`10.77.0.0/24`、MTU 1450），overlay 静态 IP 从 `.2` 起；MVP 同节点，跨节点沿用 Phase C。 |
| D3 | 角色与发现 | hostname = `<env>-<member>`；通过显式成员名 + hostname 后缀区分角色；master 地址优先按私有网段约定，扫描 `<env>` 标识作为兜底；长期由通用的成员拓扑下发替代。 |
| D4 | 引导 | 两成员跑同一仓库脚本；master 完成 init + CNI 后，在 overlay IP 上短时发布 `<env>/join.json`；worker 发现后 `kubeadm join`；master 等到 2 个节点 Ready 才退出。不依赖成员间 SSH。 |
| D5 | 发行版 | **kubeadm + containerd + Flannel VXLAN** 为基线；k3s 为轻量备选。版本、apt/镜像源和 CNI 清单全部参数化并锁定。 |
| D6 | 就绪语义 | 用自定义 `postCreate`（`bash k8s/postcreate.sh`）：脚本退出码即集群就绪；成功时每个成员输出唯一 `automation_RESULT rc=0`。manager 的 `ready` 只表示 VM 已创建启动。 |
| D7 | 平台改动 | MVP **零核心改动**；若长期复用，优先补通用的 **P0 成员拓扑下发**，不新增 K8s 专用字段或内建分发。 |
| D8 | 消费方式 | 优先在 ENV 内由自动化消费；外部 `kubectl` 在能访问成员/宿主时通过 SSH 隧道（或后续端口映射）接入，不作为 MVP 目标。 |

## 1. 目标、非目标与假设

### 1.1 目标

- **G1**：一次托管 ENV 创建，得到 1 master + 1 worker 的上游 Kubernetes（kubeadm）集群，且 master 返回成功时两个节点都已 Ready。
- **G2**：节点间流量、kubelet NodeIP 和 API server endpoint 都使用 overlay 静态 IP；两节点 pod 可互通，CoreDNS / Service / ClusterIP 可用。
- **G3**：遵循平台自动化契约：脚本随 Git 仓库版本化、bootstrap 日志可读、结果可被 `polarstar-env`/AI/CI 判定、TTL 可回收。
- **G4**：MVP 不改核心代码；任何后续核心改动必须是通用能力且范围小（见 §8）。
- **G5**：可复现：Kubernetes、containerd、CNI 版本固定，CNI 清单 vendored 进仓库，源和镜像可替换。
- **G6**：失败可诊断：镜像、网络、join、MTU、DNS 等失败能落到逐成员日志并保留现场。

### 1.2 非目标

- 生产级/高可用集群：多 master、stacked etcd 的 HA、etcd 备份恢复、升级。
- 持久化存储（CSI）、Ingress/LoadBalancer、监控/日志栈等平台能力。
- 把 Kubernetes 做成 LightStar 的核心环境类型；在平台内实现 kubeadm/CNI 逻辑。
- 在 VM 内再跑 VM（Kind/KubeVirt）；本设计只需容器运行时，不需要 nested 虚拟化开关。
- 环境成员间共享使用；以 ENV 的 TTL/删除为唯一生命周期边界。
- 外部直连 Kubernetes API；MVP 只提供 SSH 隧道等临时办法。
- 同时验证多种 CNI；基线只固化一种。

### 1.3 假设

- **A1**：已有可用的 PolarStar 管理面与至少一个就绪节点；节点上已有 Ubuntu 24.04 模板（登录用户可 sudo、带 cloud-init）、可用的数据存储和容量。
- **A2**：使用的 token 具备 `env:rw`（例如 `env-automation` 权限组），可读写自己账号的托管环境；模板/镜像/密钥在其目标节点可见。
- **A3**：guest 能通过管理网卡访问 Git 仓库和 apt/镜像源；若不能，按 §10 使用镜像源或离线预置。
- **A4**：环境名和成员名按 §3.2 约束选择，成员显式命名 `master` / `worker`。
- **A5**：版本以实施时的稳定版为准并锁定；本文用调研时的 Kubernetes v1.38.x、kubeadm v1beta4、Ubuntu 24.04（containerd 2.2.x）、Flannel v0.29.x 举例行文。实际版本不同时以 `kubeadm config print init-defaults` 确认字段。

## 2. 总体方案

### 2.1 方案对比

| 方案 | 优点 | 缺点 | 结论 |
| --- | --- | --- | --- |
| A. 平台内建 K8s 环境类型 | 用户体验统一 | 与“技术栈无关”的平台定位冲突；版本/CNI/网络组合维护成本高；改动大 | 不采用 |
| B. ENV 只做基础设施，外部 driver 通过 SSH 编排安装 | 脚本可自由控制；不依赖 guest 自举 | 不是“一次创建即就绪”；要求 driver 能访问成员管理 IP；结果不能由 bootstrap 直接判定 | 仅作调试/兜底 |
| C. ENV 提供 VM + overlay + 静态 IP，guest 内项目自动化自举 | 复用现有全部能力；零核心改动；符合平台自动化模型；bootstrap 结果可判定 | 需 hostname 角色约定与 join 信息 rendezvous；成员并发启动需等待/重试 | **采用（MVP）** |

### 2.2 分工

```
PolarStar manager
  ├─ 账本 / ct- 任务 / VNI 与 IPAM / 逐成员日志 / TTL janitor
  └─ 节点联邦
       └─ node：建 2 台 VM（<env>-master、<env>-worker），各挂管理网卡 + overlay 网卡，注入 cloud-init
            └─ 两台 VM 跑同一份 polar-env 仓库脚本（bootstrap 内）
                 ├─ master：主机准备 → kubeadm init → kubeconfig → CNI → join.json（overlay 18080）
                 │          → 等 2 节点 Ready → 清理临时服务/令牌 → 输出结果
                 └─ worker：主机准备 → 发现 join.json → kubeadm join → 本机健康检查 → 输出结果
```

- 平台保持现有 `ct-` 任务与成员状态语义（VM 级），Kubernetes 就绪以逐成员 bootstrap 结果为准。
- 集群内无需成员间 SSH：两成员只有注入的 SSH 公钥（没有用户私钥），跨成员协调只能靠 overlay HTTP rendezvous。
- 平台不需要内置 K8s 逻辑或 guest agent 来驱动安装：全部由仓库脚本在 bootstrap 内完成。

## 3. 拓扑与创建输入

### 3.1 拓扑

```
env: k8s-dev（托管 ENV，ct- 任务）
私有 VXLAN 段：k8s-net，10.77.0.0/24，MTU 1450，无网关
┌───────────────────────────┐        ┌───────────────────────────┐
│ member: master            │        │ member: worker            │
│ hostname: k8s-dev-master  │        │ hostname: k8s-dev-worker  │
│ mgmt NIC: DHCP/默认路由   │        │ mgmt NIC: DHCP/默认路由   │
│ overlay: 10.77.0.2/24     │◄─VXLAN─►│ overlay: 10.77.0.3/24     │
│ kube-apiserver :6443      │        │ kubelet / kube-proxy      │
│ rendezvous :18080（临时） │        │                           │
└───────────────────────────┘        └───────────────────────────┘
```

- **overlay**：仅用于节点间与 Kubernetes 控制面/数据面，不装默认路由；管理网卡继续提供出网和 DNS。
- **私有网段**：通过请求的 `networks[0]`（或 CLI `--vxlan`）创建，随 ENV 创建和删除；不依赖预先创建的共享 VXLAN 网络和模板选网卡。
- **IPAM**：私有网段按 `members` 顺序从 `.2` 递增；`.1` 作为网关保留但 overlay 不配置网关，广播地址保留。因此 `master` 排第一时 master = `10.77.0.2`、worker = `10.77.0.3`。该约定仅对私有网段成立；共享网络的 IP 受其他环境分配影响，不能假设。请求里的 `member.ip` 会被强制清空，**不能指定/钉住 IP**（`pkg/http/api/cluster_environment.go:225`）。
- **网段名**：JSON 中可以取任意合法名字（示例 `k8s-net`）；CLI `--vxlan` 会把私有网段名固定为 `lab`（`cmd/starctl/cluster.go:682-683`）。网段名只作描述，脚本不要依赖它。
- **placement**：MVP 两个成员放同一节点（不指定 node 时 manager 会选一个具备模板的节点）。需要跨节点时用 `--instance master@node-a --instance worker@node-b --vxlan ...`，并要求节点有可用的 VXLAN underlay（`vxlan-under` 标签或管理地址）；这超出 MVP 验收范围。

### 3.2 命名与角色约定

- 成员 hostname 由节点侧按 ENV 名生成：成员名不等于环境名时为 `<env>-<member>`，成员名等于环境名时为 `<env>`；guest 内 hostname 与节点本地环境名一致。
- **显式使用成员名 `master` / `worker`**：
  - CLI：`--instance master --instance worker`；
  - JSON/SDK：`members: [{"name":"master"},{"name":"worker"}]`；
  - Dashboard：创建环境时把“首个实例名称”填为 `master`，再“添加实例”填 `worker`。首个实例名留空或与环境名相同时，主机名就是环境名，脚本无法从普通环境名识别 master。选择不同宿主机时，显式指定两个节点并添加私有 VXLAN。创建后命令只填一次 `bash k8s/postcreate.sh`，它会在两个实例内分别执行。
- 合成后的 hostname 必须是合法 DNS-1123 label：小写字母/数字/连字符，首尾为字母数字，长度 ≤63。平台 `ValidCatalogName` 允许大写、`_` 和 `.`（`pkg/service/catalog.go:15-21`），所以环境名/成员名要由使用规范和脚本校验自行约束，例如 `k8s-dev` + `master` = `k8s-dev-master`。
- 角色判定：`hostname` 匹配 `*-master` 为 master；匹配 `*-worker` 为 worker；两者都不匹配则脚本报错退出。不要使用环境名恰好以 `-master` 结尾等歧义命名。

### 3.3 模板、规格与密钥

- 模板决定镜像、CPU、内存、磁盘、登录用户和网卡；**指定 template 时成员的 `resources` 只是提示，会被忽略**（`pkg/http/api/v1_environment.go:863-904`）。需要不同规格时，用 API/JSON 给成员分别指定模板。
- 建议模板：Ubuntu 24.04；master 至少 2 vCPU / 4 GiB，worker 至少 2 vCPU / 2 GiB；磁盘 ≥40 GiB（拉取控制面、CNI 和测试镜像）；登录用户可 `sudo`。
- 单模板简化：两个成员共用 2 vCPU / 4 GiB / 40 GiB 模板即可；宿主机至少准备约 4 vCPU / 8 GiB 余量。
- 部署密钥：项目仓库使用节点上已存在的 deploy key secret（`project.auth.type=ssh_deploy_key`、`secretRef=<name>`），节点预检必须能访问仓库；guest 必须能访问同一 Git 地址。
- SSH 公钥：`sshKeys` 注入两个成员，便于创建后从成员 SSH 信息登录 master 取 kubeconfig。

### 3.4 创建请求示例

跨宿主机的 `env.json`（由 `polarstar-env`、SDK 或等价 API 请求提交）：

```json
{
  "name": "k8s-dev",
  "ttl": "4h",
  "template": "ubuntu-24.04-k8s",
  "members": [
    {"name": "master", "node": "node-a"},
    {"name": "worker", "node": "node-b"}
  ],
  "networks": [
    {"name": "k8s-net", "provider": "vxlan-mesh", "prefix": "10.77.0.0/24", "mtu": 1450}
  ],
  "project": {
    "url": "git@git.internal:infra/polar-env.git",
    "ref": "main",
    "postCreate": "bash k8s/postcreate.sh",
    "auth": {"type": "ssh_deploy_key", "secretRef": "polar-env-read"}
  },
  "sshKeys": ["ssh-ed25519 AAAA... me@host"]
}
```

CLI 入口（**当前 CLI 的 cluster environment 没有 `--ttl` 和 `--auto-url`**：TTL 通过 JSON/API 设置，脚本放在项目仓库即可；CLI 可用 `--name`、`--template`、`--instance`、`--vxlan`、`--project-url`、`--secret`、`--ssh-key`、`--post-create`）：

```bash
starctl --url https://<manager>:10011 cluster environment create \
  --name k8s-dev --template ubuntu-24.04-k8s \
  --instance master@node-a --instance worker@node-b --vxlan 10.77.0.0/24 \
  --project-url git@git.internal:infra/polar-env.git --project-ref main \
  --secret polar-env-read --ssh-key ~/.ssh/id_ed25519.pub \
  --post-create 'bash k8s/postcreate.sh'
```

- 示例中的节点名、模板名、仓库 URL、deploy key、SSH 公钥都是占位符，必须替换为节点上真实存在且在目标节点可见的资源；否则预检/创建会被拒绝。
- 需要不同规格时，在 JSON 中给成员加 `template`（如 `{"name":"master","template":"ubuntu-24.04-k8s-master"}`、`{"name":"worker","template":"ubuntu-24.04-k8s-worker"}`）；CLI 的 `--instance` 不支持成员模板。
- 创建返回 `ct-` 任务，manager 串行创建成员、全部启动后置 `state=ready`；这不代表 bootstrap 完成（见 §6）。
- `ttl` 通过 JSON/API 提交，由 manager 的 janitor 回收；clone 不继承 TTL；创建仍在进行时删除会返回 409。上面的 CLI 示例没有设 TTL（环境不会自动过期）；CLI 的 `--ttl` 是 P1 便利项（§8.2）。

## 4. 自动化仓库与入口

### 4.1 仓库布局

项目仓库为独立的 `polar-env`。以下路径相对于该仓库根目录。

```text
polar-env/
├── env.json                     # 创建样例，跨宿主机时按 §3.4 调整成员节点
├── PROJECT.md                   # 参数与实测记录
├── k8s/
│   ├── config.env               # 版本、CIDR、超时等默认值
│   ├── postcreate.sh            # 两成员共用的引导入口
│   ├── host-prep.sh             # 公共主机准备
│   ├── k8s_env.py               # 地址发现、配置与节点校验
│   ├── lib.sh                   # 日志、超时、角色与结果标记
│   ├── kubeadm-init.yaml.tmpl
│   ├── kubeadm-join.yaml.tmpl
│   └── flannel.yaml
└── README.md
```

### 4.2 入口模式

**模式 A（推荐）：自定义 `postCreate` 调仓库脚本**

- 创建请求里 `project.postCreate` 写成 `bash k8s/postcreate.sh`（一行）；平台不再运行内置阶段 runner，而是在 clone 后的仓库目录以登录用户执行这一行。脚本随项目仓库版本化，环境参数见 `k8s/config.env`。
- 脚本自己负责：幂等、全部超时、日志与诊断、失败退出码、成功时每个成员输出唯一一行 `automation_RESULT rc=0`（供 `polarstar-env` 的 `run`/`follow` 判定，见 `docs/automation/polarstar-env/scripts/run_env.py:114-127`）。
- 退出 0 = bootstrap `post-create done` = 集群就绪；非 0 = bootstrap failed。这样“集群可用”与“环境就绪”一致。
- 代价：没有内置 runner 的阶段超时、harness 安装和 AI 分析；脚本输出仍由 bootstrap wrapper 写入串口和 `/var/log/star-bootstrap.log`（日志采集不受影响），但所有超时/重试要自己实现。对本场景（基础设施环境）更合适。

**模式 B（备选）：`.star/auto/` 阶段脚本**

- 两成员的 `10-prepare.sh` 都做安装；master 额外负责 init、CNI 和“两节点 Ready”等待，worker 负责 join 和本机检查；失败则 bootstrap failed。
- `30-case.sh` 做集群验收并决定结果；不存在 `*-case.sh` 是配置错误。runner 的约定是 case 失败仍可能让 bootstrap 成功（`dist/script/post-create.sh:250-280`），所以 readiness 必须在前面的阶段保证。
- 会额外安装 harness/执行 AI 分析（最佳努力）；验收判定依赖 runner 生成的 `automation_RESULT`。worker 没有 admin kubeconfig，验收与 Ready 判定由 master 侧负责，worker 只做本机检查。

### 4.3 参数与版本锁定

默认值写在仓库配置文件中（脚本读取），必要时由 `postCreate` 参数覆盖。建议至少参数化：

- `K8S_VERSION`（例 `v1.38.x`，kubeadm/kubelet/kubectl 同版本）、`KUBE_APT`（`pkgs.k8s.io` 或内网/阿里云镜像）、`IMAGE_REPO`（`registry.k8s.io` 或镜像站）；
- `CNI=flannel`、`FLANNEL_VERSION`、`FLANNEL_IMAGE`、`FLANNEL_CNI_IMAGE`；
- `POD_CIDR=10.244.0.0/16`、`SERVICE_CIDR=10.96.0.0/12`、`OVERLAY_SUBNET=10.77.0.0/24`、`OVERLAY_MTU=1450`；
- `MASTER_MEMBER=master`、`WORKER_MEMBER=worker`、`JOIN_PORT=18080`、`JOIN_TOKEN_TTL=60m`、`WAIT_READY_SECONDS=1200`、`WAIT_JOIN_SECONDS=1800`。

CNI 清单 vendored 进仓库并固定镜像版本；不要运行时拉取 `latest` 清单。

## 5. 成员内引导

### 5.1 角色、身份与发现

- **角色**：读 `hostname`，按 §3.2 判断；失败即退出并打印诊断。
- **自身 overlay IP**：从本机 IPv4 地址里挑 `OVERLAY_SUBNET` 内的地址（`ip -4 -o addr show`），不要假设网卡名（netplan 的逻辑名不保证等于内核名）。
- **master 地址**：`MASTER_IP` 可在 `k8s/config.env` 中指定；默认仅当 `MASTER_MEMBER` 是成员列表第一位且使用私有网段时，约定 `10.77.0.2`（共享网络不能按此假设）。脚本同时实现**扫描兜底**：从自身 IP/掩码计算子网，并发请求候选地址的 `http://<ip>:18080/<env>/join.json`，校验 `environment` 字段与自身环境名后采用。这样共享 VXLAN/重试导致 IP 变化时仍可用。
  - 环境名从 hostname 推导：`${HOSTNAME%-master}` / `${HOSTNAME%-worker}`（成员名固定时成立）；若将来支持任意成员名，改读平台拓扑下发（§8）。
- **rendezvous**：master 计算 `join.json`（`apiServerEndpoint` 为 kubeadm 期望的 `host:port`、`token`、`caCertHashes`、`environment`），仅监听 overlay IP:18080；文件权限 0600，只放到内存目录或临时目录。worker 校验 `environment`、地址与格式；`https://` 只用于独立探活，不写进 `join.yaml`。token 不写入日志、不回显到控制台。join 完成后 master 删除 token，脚本退出时通过 trap 停服务。
  - **安全边界**：token 与 CA hash 同走 overlay 内的明文 HTTP，同一段内的主动 MITM 可以同时替换两者；CA hash 本身不是对 master 的认证。这里依赖私有 VXLAN 的隔离 + 短 TTL + 只绑 overlay IP；该信任模型与限制在 §10.1 明示，更高安全需求需 HTTPS/HMAC 或平台侧注入凭据。

### 5.2 引导时序

| 步骤 | master | worker |
| --- | --- | --- |
| 0 | manager 串行创建两个成员；两个 guest 的 bootstrap 异步、可能交错启动 | 同左 |
| 1 | 公共主机准备（§5.3） | 公共主机准备 |
| 2 | `kubeadm init`（幂等）→ 写登录用户 kubeconfig → 应用 CNI | 等待 join 信息（5s 轮询，带总超时） |
| 3 | `kubeadm token create --ttl 60m` + CA hash → 启动 overlay HTTP rendezvous | 取得 join 信息 → 生成 `join.yaml`（0600）→ `kubeadm join --config` |
| 4 | 轮询 `kubectl get nodes` 直到预期节点数全部 Ready（从 token 创建起上限 20 分钟） | 检查 kubelet/containerd 与本机节点注册（本地检查即可） |
| 5 | 删除 token、停 rendezvous、输出结果与摘要 | 删除临时 join 文件/凭据、输出结果 |
| 6 | 整 ENV 就绪以两个成员 bootstrap 完成且结果 rc=0 为准 | 同左 |

- **master 是最终门槛**：master 的脚本必须在两个节点都 Ready 后才退出；worker 可以更早结束自己的 bootstrap。`polarstar-env` 会等所有成员；即使 worker 先返回，其整体通过仍依赖 master。
- **超时**：join token 60 分钟；worker 等 join.json 上限 30 分钟（与 master init + 镜像拉取的最坏耗时对齐）；master 等 Ready 从 token 创建起上限 20 分钟；整个 bootstrap 预算按约 30–50 分钟设计，ENV `ttl` 建议 4h，留出使用时间。自定义 `postCreate` 没有平台内置超时，**所有长命令（apt、镜像拉取、kubeadm init/join）都要套 `timeout`，脚本要有全局 deadline**；否则串口/日志卡住时环境会一直显示 running。任何等待都必须有上限并输出诊断。
- **失败与重试**：worker 的 `kubeadm join` 失败先 `kubeadm reset -f` 清理，再重新取 join 信息重试一次；仍失败则退出非 0。master 的 `kubeadm init` 前检查 `/etc/kubernetes/admin.conf` 与 API 健康，可跳过；否则失败时 `kubeadm reset -f` 后重来不在 MVP 承诺内（推荐整 ENV 删除重建）。master 等待超时后清理 token/服务并让 bootstrap failed，ENV 保留现场供诊断。
  - **平台 Retry 的边界**：PolarStar Dashboard 的 Retry（`POST /api/v1/cluster/environments/{name}/retry`）只重试 **manager 记录为 `failed` 的创建**（预检/建机/挂网失败，成员已清理）；它按保存的定义重新排队 `ct-` 任务，不改变 bootstrap 脚本。guest 已启动后 `postCreate` 失败时 ENV 仍是 `ready`，Retry 不适用，仍需整 ENV 删除重建（直到成员级 bootstrap rerun 落地，见 §8.2）。
- **幂等**：master 已有健康控制面则跳过 init 并复用；CNI `kubectl apply` 幂等；worker 只有在 kubelet 客户端证书已签发（`/var/lib/kubelet/pki/kubelet-client-current.pem`）、kubelet active 且没有残留 join 状态时才跳过 join，否则先 `kubeadm reset -f` 再重试；worker 是否 Ready 只由 master 判定。本设计不依赖成员级 bootstrap rerun（当前 cluster environment API 未提供环境所有者的成员 rerun 入口）；失败重试以删除/重建整个 ENV 为准。

### 5.3 公共主机准备

两成员相同脚本、幂等执行：

- 关闭 swap：`swapoff -a`，并注释 `/etc/fstab` 中的 swap 行；重启后 `swapon --show` 为空。
- 内核模块：`overlay`、`br_netfilter`、`vxlan`，持久化到 `/etc/modules-load.d/k8s.conf` 并立即 `modprobe`。
- sysctl：`net.ipv4.ip_forward=1`、`net.bridge.bridge-nf-call-iptables=1`、`net.bridge.bridge-nf-call-ip6tables=1`，持久化到 `/etc/sysctl.d/`。
- 包：安装 `containerd`、`conntrack`、`curl`、`gnupg`、`iptables` 等基础包；按 `KUBE_APT` 安装固定版本的 `kubelet`、`kubeadm`、`kubectl`、`cri-tools`（Ubuntu 24.04 仓库没有 `cri-tools`，它来自 Kubernetes apt 仓库；不用 `crictl` 时可用 `ctr -n k8s.io` 替代），`apt-mark hold`。先 `apt-get update`，长步骤加 `timeout`。
- 服务：`systemctl enable containerd kubelet`（kubeadm 会启动/重启 kubelet，但不保证 enable；不 enable 时重启 VM 后节点不会恢复）。
- containerd：Ubuntu 24.04 仓库为 2.x；执行 `containerd config default` 生成配置后，在 2.x 对应插件段设置 `SystemdCgroup = true`，确认 CRI 插件未被禁用，并让 sandbox/pause 镜像与 kubeadm 期望的 pause tag 一致（2.x 为 `pinned_images.sandbox`，1.x 为 CRI 插件 `sandbox_image`）。重启 containerd 并检查 `systemctl is-active` 与 `crictl version`。
- cgroup：确认 `stat -fc %T /sys/fs/cgroup` 为 `cgroup2fs`；kubelet/containerd 均使用 systemd driver；不要切回 cgroup v1。
- DNS：若 `/etc/resolv.conf` 指向 systemd-resolved stub（`127.0.0.53`），在 kubelet 配置里指定 `resolvConf: /run/systemd/resolve/resolv.conf`（或换成普通 resolv 文件），避免 CoreDNS 把上游指回自身；这是需实测项。
- 时间同步：确认 `systemd-timesyncd`/chrony 工作（bootstrap token 与 TLS 对时钟敏感）。
- 防火墙：云镜像默认 ufw inactive；若启用，放行 overlay 上 TCP 6443/10250/10256（10256 为 kube-proxy，可选）、UDP 8472（Flannel）、临时 TCP 18080，以及按需的 NodePort 范围。注意 apiserver 默认监听所有网卡，见 §5.4。
- 诊断信息写入 guest 内固定目录（如 `~/k8s-env-logs/`），包含 kubelet/containerd 日志、kubeadm 日志、`ip addr/route`、`crictl ps`、`kubectl get nodes/events` 等，便于 SSH 回收；若不便采集 `crictl` 输出，用 `ctr -n k8s.io` 替代。

### 5.4 kubeadm 配置

以下为 v1beta4（Kubernetes ≥1.31；调研时 1.38）示例。**kubeadm init/join 没有 `--node-ip` 命令行标志**；v1beta4 的 `kubeletExtraArgs` 是 `{name,value}` 数组（v1beta3 的 map 写法已失效）。换版本时先 `kubeadm config print init-defaults` 核对。

master `kubeadm-init.yaml`：

```yaml
apiVersion: kubeadm.k8s.io/v1beta4
kind: InitConfiguration
localAPIEndpoint:
  advertiseAddress: 10.77.0.2
  bindPort: 6443
nodeRegistration:
  name: k8s-dev-master
  criSocket: unix:///run/containerd/containerd.sock
  kubeletExtraArgs:
    - name: node-ip
      value: 10.77.0.2
---
apiVersion: kubeadm.k8s.io/v1beta4
kind: ClusterConfiguration
kubernetesVersion: v1.38.0        # 由 K8S_VERSION 渲染
imageRepository: registry.k8s.io  # 替换为 IMAGE_REPO；必须与 containerd 的 sandbox/pause 镜像来源一致
networking:
  podSubnet: 10.244.0.0/16
  serviceSubnet: 10.96.0.0/12
apiServer:
  certSANs:
    - 10.77.0.2
    - k8s-dev-master
---
apiVersion: kubelet.config.k8s.io/v1beta1
kind: KubeletConfiguration
cgroupDriver: systemd
# 仅在 /etc/resolv.conf 为 127.0.0.53 stub 时设置：
# resolvConf: /run/systemd/resolve/resolv.conf
```

worker `kubeadm-join.yaml`（由 master 发布的 join 信息填充）：

```yaml
apiVersion: kubeadm.k8s.io/v1beta4
kind: JoinConfiguration
discovery:
  bootstrapToken:
    apiServerEndpoint: 10.77.0.2:6443
    token: <token>
    caCertHashes:
      - sha256:<CA SPKI hash>
nodeRegistration:
  name: k8s-dev-worker
  criSocket: unix:///run/containerd/containerd.sock
  kubeletExtraArgs:
    - name: node-ip
      value: 10.77.0.3
```

- `imageRepository` 放进 `ClusterConfiguration` 才让 `IMAGE_REPO` 生效；`kubeadm init --config` 不能与 `--image-repository` 标志混用。用 `kubeadm config images list --config <init.yaml>` 核对实际镜像；镜像站地址需同时覆盖 containerd sandbox/pause 来源，否则会出现控制面能起、pause 拉不到的错配。
- `localAPIEndpoint.advertiseAddress` 会写入 apiserver 的 `--advertise-address` 并进入证书 SAN；不设置会取默认路由网卡（管理 DHCP IP），这是双网卡场景的头号坑。`certSANs` 再显式加 overlay IP 和 hostname 作保险。
- kubelet `node-ip` 必须设为各自 overlay IP；验收看 `/var/lib/kubelet/kubeadm-flags.env` 含 `--node-ip=10.77.0.x`，`kubectl get nodes -o wide` 的 INTERNAL-IP 是 overlay。
- CA hash 算法：`openssl x509 -pubkey -in /etc/kubernetes/pki/ca.crt | openssl rsa -pubin -outform der 2>/dev/null | openssl dgst -sha256 -hex | sed 's/^.* //'`，加前缀 `sha256:`。
- 用 `kubeadm token create --ttl 60m`（默认 24h）；join 成功后 `kubeadm token delete <token>`；不要用 `--discovery-token-unsafe-skip-ca-verification`；只有 worker 加入，不需要 `--upload-certs`/`certificate-key`。
- **默认 token 也会进日志**：`kubeadm init` 成功后会打印默认 bootstrap token 和 join 命令。执行时加 `--skip-token-print`，并让 init/join 输出进入仅 root 可读的文件；同时清理 init 生成的默认 token（只保留脚本自己创建、短 TTL 的那个），避免 join 凭据出现在串口/bootstrap 日志里。
- **apiserver 默认监听所有网卡**：kubeadm 不设置 `--bind-address` 时 apiserver 监听 `0.0.0.0:6443`，管理网卡上 TCP 可达；只是证书 SAN 不含管理 IP，默认 TLS 校验失败（`tls-server-name` 仍可绕过）。这不是访问设计，而是暴露面：MVP 至少要在管理网卡 deny 6443（ufw/防火墙），或实测后加 `apiServer.extraArgs: [{name: bind-address, value: 10.77.0.2}]` 收紧；收紧不是 kubeadm 默认形态，属于 spike 项。
- master control-plane taint 默认存在：只有 worker 承载工作负载；要在 master 上调度需去 taint（如 `kubectl taint nodes <master> node-role.kubernetes.io/control-plane:NoSchedule-`）或加 toleration。

### 5.5 CNI、MTU 与 CIDR

**基线：Flannel VXLAN。**

- 三个网络必须互不冲突：overlay（`10.77.0.0/24`）、pod（`10.244.0.0/16`）、service（`10.96.0.0/12`）。管理网段未知，部署前在 guest 内用 `ip route` 检查并避免冲突。
- **必须把 Flannel 的通信网卡固定到 overlay**：默认会选默认路由网卡（管理网卡），导致 pod 流量走管理网、public IP 变管理 IP、MTU 也错。用 DaemonSet 的 downward API 把 `status.hostIP`（即 kubelet node-ip，overlay IP）注入 `FLANNELD_IFACE`，或在模板里生成对应参数；需实测确认 `/run/flannel/subnet.env` 与路由。
- **MTU 语义**：Flannel VXLAN 的 `Backend.MTU` 是隧道外侧 MTU，默认取所选网卡 MTU；pod MTU = 该值 − 50。overlay 是 1450，因此留空或写 `"MTU": 1450` 时 pod MTU 为 1400。**不要写成 1400**（会得到 pod MTU 1350）。验收：`/run/flannel/subnet.env` 的 `FLANNEL_MTU=1400`，`ip -d link show flannel.1` 的 MTU 为 1400。
- `net-conf.json` 的 `Network` 与 kubeadm `podSubnet` 一致；CNI 清单写死版本与镜像（`ghcr.io/flannel-io/flannel` 等可用镜像站替换）；`ip-masq` 等保持默认。
- 可选优化（非 MVP，需实测）：overlay 本身是 L2，Flannel `host-gw` 可不做 CNI 封装，pod MTU 为 1450；Flannel VXLAN 的 `DirectRouting` 只对同子网 peer 跳过封装，pod MTU 仍为 1400。两者都依赖节点间的 L2/路由，需重测且不要与基线混用。
- 需要 NetworkPolicy 时替代为 Calico VXLAN：安装 VXLAN manifest（或显式设置 `CALICO_IPV4POOL_VXLAN=Always`、`CALICO_IPV4POOL_IPIP=Never`，pool 创建后再改环境变量不生效），并设置 `IP_AUTODETECTION_METHOD=kubernetes-internal-ip`、`CALICO_IPV4POOL_CIDR=10.244.0.0/16`、`veth_mtu: "1400"`（自动探测可能按默认路由得 1450）。Cilium 资源占用更高、`MTU=1400` 需显式设置（Helm key 为大写 `MTU`），不建议 MVP。

**验证方法**：

- overlay 层：`ping -M do -s 1422 <peer overlay IP>`（1450 字节 IP 包）。
- pod 层：两 pod 间 `ping -M do -s 1372 <pod IP>`（1400 字节 IP 包）；小包通、大包挂基本是 MTU 或封装路径问题。
- DNS：pod 内 `nslookup kubernetes.default.svc.cluster.local`，以及公网域名（验证 systemd-resolved 坑）；CoreDNS 默认 `dnsPolicy: Default` 沿用节点 resolv.conf，经管理网卡出网。
- 镜像拉取失败时查 `kubeadm config images list`、`crictl images`、`kubectl -n kube-system describe pod` 与 events。

## 6. 就绪、结果与生命周期

### 6.1 状态语义

| 观察项 | 含义 |
| --- | --- |
| `ct-` 任务 `done` / ENV `state=ready` | manager 已让每个成员 guest 创建并启动；**bootstrap 可能仍在 guest 内运行**。 |
| `members[].state=ready` | 同上，节点 VM 创建成功。 |
| bootstrap `stage=post-create` `state=done` / `failed` | guest 内 clone、postCreate 的执行结果；失败**不会**回写 manager，ENV 仍可能显示 `ready`（`pkg/http/api/cluster_environment.go:610-647`）。 |
| `automation_RESULT rc=0` | 脚本/runner 的业务结果；`polarstar-env` 要求每个成员 `post-create done` 且日志中恰有一行、rc=0 才判通过。 |
| 成员被单独删除 | 删除本账号成员 guest 会把该成员标为 `deleted`、ENV 标为 `degraded`（`pkg/http/api/cluster_environment_guest.go:178-184`）。`polarstar-env follow` 对非 `ready` 的 ENV 直接返回 1（`run_env.py:145-146`）；日志端点仍可读 `ready`/`degraded` 成员。 |

- 逐成员日志：`GET /api/v1/cluster/environments/{env}/log?member=master`（多成员必须带 `member`）；`polarstar-env` 的 `follow`/`run` 会自动等待全部成员并判定。
- CLI 的 `cluster environment` 目前没有 `log`/`follow`；用 API 或 `polarstar-env` 脚本。创建常用方式：

```bash
export POLARSTAR_URL=https://<manager>:10011
# 以打包后的 skill 或仓库内脚本路径为准
python3 docs/automation/polarstar-env/scripts/run_env.py run ../polar-env/env.json --timeout 3600
python3 docs/automation/polarstar-env/scripts/run_env.py follow k8s-dev
```

- 失败时 ENV 保留现场：先读两个成员的日志与 `~/k8s-env-logs/`，再决定续期或删除重建（仅 `env:rw` 的 owner 没有成员级 rerun 入口；不要单独删成员，否则 ENV 会进入 `degraded`）。若失败发生在**创建阶段**（Dashboard 显示 `failed`），修正模板/仓库/节点问题后可直接用列表行、批量栏或详情页的 **Retry** 重新创建同名 ENV；若成员已创建、只是 `postCreate` 失败（ENV 仍显示 `ready`），仍需删除重建。

### 6.2 创建后访问

- `env:rw` 可读取本账号成员客户机接口，包括 `GET /api/v1/cluster/instances/{uuid}/ssh`（`uuid` 来自环境详情 `members[].instance`）；但返回的地址来自 guest-agent 汇报（双网卡下可能是管理 DHCP IP 或 overlay IP，`pkg/http/api/v1_ssh.go:104-114`），**外部可达性不保证**。请从能路由到该地址的宿主/网络发起 SSH，或由具备 console/WebSSH 权限的账号（guest 密码会话/管理员）使用平台控制台；`env:rw` 本身不授予 console/WebSSH。
- master 上登录用户（模板 DefaultUser）有 kubeconfig：`$HOME/.kube/config`（从 `/etc/kubernetes/admin.conf` 复制并 chown）。`kubectl get nodes`、`kubectl -n kube-system get pods` 应可用；用 `sudo kubectl` 时需显式设置 `KUBECONFIG=/etc/kubernetes/admin.conf`。
- **外部 `kubectl` 不是 MVP 目标**：kube-apiserver 默认监听所有网卡（`0.0.0.0:6443`），overlay 之外的管理网卡 TCP 可达，但证书 SAN 不含管理 IP，默认 TLS 校验失败（`tls-server-name` 仍可绕过）——这不是访问通道，而是暴露面，见 §5.4 与 §10.1。临时办法是从可访问成员的机器做 SSH 端口转发（`-L 6443:10.77.0.2:6443`），kubeconfig 的 server 改为本地转发地址并设置 `tls-server-name: k8s-dev-master`（证书 SAN 含 hostname/overlay IP）。环境成员端口映射目前未纳入环境 API，若要长期外部访问，作为 P1 需求单列（§8）。
- 更符合平台模型的消费方式：把测试/工作负载脚本作为 ENV 自动化的一部分执行，或在已创建的 ENV 里通过 SSH 运行；结果与日志留给随后取证。

### 6.3 生命周期

- **成功**：两个成员 bootstrap 完成且结果 rc=0；ENV 保持运行至 TTL 或手动删除。建议 `ttl` 4h（测试批次可按预算调整），可用 `POST /api/v1/cluster/environments/{name}/renew` 续期；clone 不继承 TTL。
- **失败**：master 等待超时或 worker join 失败时，脚本输出诊断并非 0 退出；ENV 不自动销毁（`cleanupPolicy` 尚未实现），由 TTL 或手动 `DELETE /api/v1/cluster/environments/{name}` 回收。创建仍在进行时删除返回 409。
- **回收**：删除托管 ENV 会删除成员 guest 并释放私有 VXLAN 段、VNI 和 IP；共享 VXLAN 网络保留（只释放成员 IP）。Kubernetes 状态全在 VM 与 etcd 内，随 VM 删除，无需额外清理。
- **重启恢复**：NoCloud 的 network-config 首启后会落盘为持久网络配置，重启时由系统网络服务应用（不是每次由 cloud-init 重新生成）；overlay 地址能否在 kubelet 启动前就绪需在 spike 中实测（必要时调整 `network-online` 依赖或让 kubelet 延迟启动）。kubelet/containerd 安装时已 `systemctl enable`（§5.3）。不作为 MVP 验收硬条件。

## 7. 平台现状与硬约束

以下为 2026-12-19 代码级只读调研结论（设计依据）：

| 事项 | 现状 | 证据 |
| --- | --- | --- |
| 多成员 ENV | 一个 ENV 可含多个成员；每成员是节点上独立的单 VM 环境，共享同一 project/postCreate/auto/sshKeys，成员仅可覆盖 name/node/template/image/clone/resources | `pkg/schema/cluster_environment.go:6-20`、`pkg/http/api/cluster_environment.go:556-569` |
| 成员命名 | 节点本地环境名/guest 名/hostname 三者一致；默认 `<env>-<member>`，成员名等于环境名时为 `<env>` | `pkg/http/api/cluster_environment.go:92-102`、`pkg/http/api/v1_environment.go:865-873` |
| 网络 | 支持环境私有 VXLAN（`networks[]`/`--vxlan`，成员 `.2` 起）与共享 VXLAN（模板选网卡，IP 按最小空闲分配、不可预知）；overlay 无网关，管理网卡 DHCP；请求中的 `member.ip` 被清空，成员 IP 不可指定 | `pkg/http/api/cluster_topology.go:53-65`、`pkg/http/api/cluster_network.go:453-520`、`pkg/http/api/cluster_environment.go:225`、`pkg/cloudinit/cloudinit.go:92-102` |
| guest 元数据 | 无环境/成员身份或 peer 信息；配置 `project.auto` 时已有 `AUTO` 环境变量，且已有 `/var/lib/lightstar-bootstrap/env`（`BOOT_USER`/`BOOT_REPO`/`BOOT_AUTO`/`BOOT_LOG`）；仅 hostname 可用于区分成员 | `pkg/bootstrap/bootstrap.go:971-1000`、`dist/script/post-create.sh:140-143` |
| 就绪语义 | `ct-`/ENV ready 只表示 guest 创建启动；bootstrap 异步，失败不回写 manager | `pkg/http/api/cluster_environment.go:610-647` |
| 资源规格 | template 优先；指定 template 时成员 cpu/mem hints 被忽略，只有 legacy image 路径使用 resources | `pkg/http/api/v1_environment.go:863-904` |
| per-member 自动化 | 不存在 per-member project/postCreate/auto/sshKeys 覆盖 | `pkg/schema/cluster_environment.go:6-20` |
| project.auto | API/UI/SDK 支持；`starctl cluster environment` 不支持（节点本地 `starctl environment` 支持） | `cmd/starctl/cluster.go:519-528`、`cmd/starctl/cluster.go:604-707` |
| UI 成员命名 | 创建多成员时第一个成员名固定为环境名，后续成员才是自定义名 | `pkg/http/static/js/container/polarstar-environments.js:1872-1875` |
| 命名校验 | 平台 `ValidCatalogName` 允许大写/`_`/`.`，不等同 DNS-1123 | `pkg/service/catalog.go:15-21` |
| K8s 支持 | 无内建 k8s/nested 能力；`deploy/k8s` 只是部署 LightStar 自身 | 全仓检索无 kube/k3s/CNI 实现 |

**零核心改动方案的硬约束**：

- 成员共享同一份脚本；角色只能靠 hostname/成员顺序；成员 IP 不可指定/钉住，只能按成员顺序与 IPAM 结果。
- 没有 peer IP；master 地址靠私有网段约定或扫描 + 环境名校验；共享网络的 IP 不可预期。
- 成员并发启动、无启动顺序/屏障；worker 必须自旋等待并处理重试。
- ENV/成员 ready 不能作为集群就绪判据；必须看逐成员 bootstrap 及结果行。
- 同名模板下无法按成员调规格；需要两块模板或 legacy image 路径。
- 环境名/成员名必须自行满足 DNS-1123 且合成 hostname ≤63；UI 首成员命名会破坏 `-master` 后缀约定。

## 8. 平台改动建议

### 8.1 P0：通用的成员拓扑下发（推荐，MVP 之后）

**问题**：目前 guest 只知道自己的 hostname，无法直接知道“我是哪个成员、我的私有 IP、master/peer 的 IP”。纯项目方案因此依赖名称约定和扫描，共享 VXLAN 下还要额外防止认错 master。

**设计**：

- **数据（精简，非 K8s 专用）**：环境名、成员名、自身 hostname/私有 IP、成员列表（含自身）`{name, hostname, ip}`、网络 `{name, prefix, mtu}`。**不要**复用 `EnvironmentNetwork`：它带有 `owner/public/vni/remotes/segments`，跨节点私有网段的 `Segments[].Local` 还可能是节点 underlay/管理地址（回退到节点 URL hostname）。也不携带节点名、管理 IP、deploy key 或任何密钥。
- **传递**：manager 在 `runClusterEnvironmentCreate` 组装 `NodeEnvironmentCreate` 时带上 `topology`（信息在 IP 分配后已完整），并**按成员分别填写** `Member`/`PrivateIP`。网络来源：私有网段取 `record.Networks[0]`；模板选中共享 VXLAN 时 `record.Networks` 为空，需从 `record.SharedNetwork` 经 `clusterNetworkStore().Get` 取网络（类似 `clusterEnvironmentAttachment`，`pkg/http/api/cluster_network.go:549-568`）；无网络时 `Network` 为空。节点 `createEnvironmentForManager` 交给 bootstrap；bootstrap 在 guest 写只读文件 `/etc/lightstar/environment.json`（root:root 0644）。不新增 stage 环境变量；既有的 `AUTO` 导出与 `/var/lib/lightstar-bootstrap/env` 不变，新文件只是可选输入（需在 `docs/automation/SKILL.md` 补充“多成员环境可选读取该文件”）。
- **接口示意**：

```go
type EnvironmentTopologyNetwork struct { // 精简视图，不复用 EnvironmentNetwork
    Name   string
    Prefix string
    MTU    int
}
type EnvironmentPeer struct {
    Name     string
    Hostname string
    IP       string
}
type EnvironmentTopology struct {
    Environment string
    Member      string
    PrivateIP   string
    Network     *EnvironmentTopologyNetwork
    Members     []EnvironmentPeer // 含自身
}
```

`NodeEnvironmentCreate` 增加 `Topology *EnvironmentTopology`（仅节点联邦路径使用，不写进节点持久化环境记录或对外暴露）。

- **缺口与兼容**：
  - 该文件只在首次创建时生成；节点环境记录不保存拓扑，现有 admin/guest 的 bootstrap rerun 只按 `Environment`+catalogAuth 重建（`pkg/http/api/v1_diagnostics.go:213-235`），**不会重写**该文件。MVP 脚本应复用已有文件；若要求 rerun 也刷新，需持久化精简拓扑或由 manager 在代理 rerun 时重新下发（P1）。
  - 旧节点忽略未知 JSON 字段（节点 automation 未启用 DisallowUnknownFields），会静默丢掉拓扑。要保证文件存在，应在节点能力列表增加一项、manager 只对支持节点下发，旧节点回退 hostname+扫描或明确拒绝。
- **安全**：拓扑文件不含凭据；peer 私有 IP 本就属于环境所有者可见信息；只读、非 root 可读（bootstrap 用户需读取）。
- **测试**：单成员/无网络环境不生成或生成空拓扑；多成员私有 VXLAN 与模板共享 VXLAN 两条路径（验证 `record.Networks[0]` 与 `SharedNetwork` 来源）；每个成员的 `Topology.Member`/`PrivateIP` 正确；guest 文件内容与权限；序列化结果不出现管理 IP、underlay、owner/public/VNI/remotes/segments；rerun 复用旧文件；旧节点能力缺失时的降级/拒绝。

**收益**：k8s 脚本按成员名取 master IP，去掉扫描/固定 IP/hostname 角色依赖；对其他多成员拓扑测试也有用。**成本**：schema + manager 创建路径 + 节点 bootstrap + 文档/测试，中等偏小。

### 8.2 P1（按需）

- **per-member 自动化覆盖**：`members[].project`/`postCreate` 或 `auto.dir` 覆盖，用于角色差异更大的场景；当前 1+1 用单脚本分支即可，非必需。
- **bootstrap 状态回写/聚合**：manager 的成员状态区分“VM ready”和“bootstrap ready/failed”，或提供“等待所有成员 bootstrap 完成”的接口，减少日志轮询。
- **启动依赖/屏障**：`dependsOn`/waitFor 成员，替代 worker 自旋等待；可复用拓扑下发。
- **CLI 补齐**：cluster environment 的 `--ttl`、`--auto-*`、成员模板/资源、log/follow；UI 允许多成员时自定义首成员名。
- **rerun 支持**：成员级 bootstrap rerun（含拓扑重下发/持久化）；否则 bootstrap 失败仍只能删除重建 ENV（创建失败的 manager Retry 已提供，见 §6.1）。
- **规格覆盖**：template 与显式 resources 同时给出时允许显式值优先；或文档明确当前语义。
- **外部访问**：把成员端口映射/端口转发纳入环境 API，或提供受控 kubeconfig 导出；需安全评审。
- **命名**：环境/成员名做 DNS-1123 校验或至少警告；不要直接收紧全局 `ValidCatalogName`（会影响既有资源命名）。

### 8.3 不建议

- 在核心增加 `kind: k8s`/`role` 之类专用字段，或内建 kubeadm/CNI 安装逻辑。
- 为 k8s 场景要求 nested 虚拟化或成员间 SSH 密钥共享。

## 9. 实施阶段与验收

### 9.1 Phase 0：Spike（先手工验证，再写仓库脚本）

在现有 ENV 上手工建 2 台 Ubuntu 24.04 + 私有 VXLAN，逐项实测并记录到 `PROJECT.md`：

- overlay 网卡实际名称/MTU、overlay 互 ping 大包；
- Flannel 用 `FLANNELD_IFACE=status.hostIP` 固定网卡是否生效，`/run/flannel/subnet.env` 的 `FLANNEL_MTU` 是否 1400；
- Ubuntu 24.04 云镜像 `/etc/resolv.conf` 与 CoreDNS 行为；
- containerd 2.x 生成配置的 CRI/SystemdCgroup/sandbox 段与 pause tag 对齐；
- apiserver bind-address 收紧（管理网卡是否可达 6443）、双网卡下 node-ip/advertiseAddress 的实际效果；
- worker 先于 master 启动（或 master 很慢）时的等待与总预算；kube-proxy 在 Ubuntu 24.04 上的 iptables-nft 行为；
- 默认 init token 的清理与串口/bootstrap 日志里不出现 join token 的审计；
- 两节点重启后持久网络配置生效、overlay 就绪与 kubelet 启动时序；若走离线/镜像源路径，验证 `ctr -n k8s.io images import`、`imagePullPolicy` 与 sandbox/pause 对齐；
- 镜像源/apt 源实际可达性（调研时 Aliyun `kubernetes-new` 源与 `m.daocloud.io/registry.k8s.io` 可解析，示例 v1.38.0/pause 3.10.1/flannel v0.29.0）；
- 完整流程耗时（下载、init、join、Ready），据此设定超时与 ENV TTL。

退出标准：上述未知项有结论，kubeadm/CNI/subnet/DNS 配置可冻结，手工得到 2 节点 Ready 且 pod 跨节点互通。

### 9.2 Phase 1：自动化仓库 MVP（零核心改动）

- 交付仓库（§4.1）：入口脚本、kubeadm 模板、vendored Flannel 清单、`env.json`、`PROJECT.md`、README。
- 用 CLI/API 创建一次并验证；再用 `polarstar-env` 的 `run/follow` 验证结果判定。
- 文档：本设计中的使用步骤、超时/重试、失败诊断、镜像源替换。

### 9.3 Phase 2（可选）：P0 拓扑下发

- 按 §8.1 实现并补单测/端到端测试；k8s 脚本切换到读取拓扑文件，扫描作为向后兼容兜底。
- 评估后续 P1 项。

### 9.4 验收清单

| ID | 检查 | 方法 | 通过标准 |
| --- | --- | --- | --- |
| A1 | ENV 创建 | `ct-` 任务、环境详情 | 两个成员 `ready`，hostname 为 `<env>-master`/`<env>-worker`，私有 IP 为 `.2`/`.3`（私有网段） |
| A2 | 成员 bootstrap | `log?member=master/worker`、`polarstar-env follow` | 两成员 `stage=post-create state=done` 且唯一 `automation_RESULT rc=0` |
| A3 | 节点与地址 | master 上 `kubectl get nodes -o wide` | 2 节点 Ready，INTERNAL-IP 为 overlay；`kubeadm-flags.env` 含 `--node-ip`；kubeconfig server 为 `10.77.0.2:6443` |
| A4 | 系统组件与 DNS | `kubectl -n kube-system get pods`、pod 内 DNS 查询 | apiserver/etcd/scheduler/controller-manager/CoreDNS/kube-proxy/CNI 均 Running；`kubernetes.default` 与公网域名可解析 |
| A5 | 跨节点 pod 互通 | 两节点各起 pod 互 ping（master 去 taint 或使用带 toleration 的测试 DaemonSet；测试镜像预先准备），含 1400 字节大包 | pod IP 互通；大包不丢；失败时能区分 overlay 与 CNI MTU |
| A6 | Service/ClusterIP | 创建 Service 从 pod 访问 | ClusterIP 和 DNS 访问正常 |
| A7 | 结果判定 | `polarstar-env run/follow` | 返回成功；无结果行/重复结果/缺成员时报 unconfirmed/failed |
| A8 | 回收 | 删除 ENV、查看节点网络/数据存储 | 成员 VM、私有 VXLAN 段/VNI、IP 释放在合理时间内消失；共享网络不被删除 |
| A9 | 失败诊断 | 模拟镜像不可达或错误 iface/join 失败 | bootstrap failed 且日志/诊断文件能定位到阶段；bootstrap 日志不出现 join token/凭据；ENV 可删除或由 TTL 回收 |
| A10 | 重启恢复（非 MVP 硬条件） | 两 VM 重启后检查 | overlay 恢复、kubelet 启动、节点重新 Ready |

### 9.5 粗略工作量（单人）

- Phase 0 Spike：约 0.5–1 人日（取决于镜像源与实测坑）。
- Phase 1 MVP 仓库：约 2–4 人日（脚本、调试、验收）。
- Phase 2 P0 拓扑下发：约 2–3 人日（含测试/文档）。

### 9.6 跨宿主机实测（2026-12-20）

通过 PolarStar API 创建 `k8s-cross-1220`，项目版本 `b8e10b6`，两个实例共用
`bash k8s/postcreate.sh`。两台宿主机均使用 Ubuntu 24.04 的 `u24c4g` 模板。
该次实测走管理面 API，新增的 Dashboard 首个实例名称输入框由本地浏览器测试覆盖。

| 实例 | 宿主机 | 客户机主机名 | Kubernetes InternalIP | 测试 Pod IP |
| --- | --- | --- | --- | --- |
| master | `node-254` | `k8s-cross-1220-master` | `10.77.0.2` | `10.244.0.2` |
| worker | `node-250` | `k8s-cross-1220-worker` | `10.77.0.3` | `10.244.1.4` |

- 管理面 11 秒完成建机，从提交到两个 Kubernetes 节点 Ready 约 10 分 19 秒。
  两个成员的 post-create 均退出 0，各有一行 `automation_RESULT rc=0`。
- 私有 VXLAN 使用 VNI 10023、MTU 1450，Flannel MTU 1400。两个 Pod 分别固定在
  master 和 worker 上，互发 5 个 1372 字节 ICMP 负载，双向均无丢包。
  两边均能解析 `kubernetes.default.svc.cluster.local`。master Pod 通过服务域名和
  ClusterIP 访问 worker Pod 的 HTTP 服务，均得到 `worker`。
- 发现旧脚本漏删默认引导令牌，且 worker 过早读取 Flannel 配置时误报。已在实测环境
  清理并确认引导令牌数为零，后续脚本修复另做离线回归。已回收测试环境、私有网络和
  临时分发到 `node-250` 的镜像与模板。复跑前需确认两个节点均有目标镜像、模板和部署密钥。

## 10. 风险与待确认事项

### 10.1 风险

| 风险 | 影响 | 应对 |
| --- | --- | --- |
| guest 不能直连公网/镜像源 | apt 或镜像拉取失败，bootstrap 卡住 | 参数化 apt 源/镜像站；必要时离线预置（模板预装 + `ctr images import` + vendored 清单 + `imagePullPolicy: IfNotPresent`） |
| Flannel 选错网卡或 MTU 错 | pod 流量走管理网或大包丢失 | `FLANNELD_IFACE` 固定到 overlay；核对 `FLANNEL_MTU=1400` 与大包测试；spike 先验证 |
| containerd 2.x 配置差异/sandbox 不一致 | kubelet 报错或 ImagePullBackOff | 以 `containerd config default` 生成为准；对齐 pause tag；Spike 固化 |
| systemd-resolved stub | CoreDNS 解析异常 | KubeletConfiguration `resolvConf` 指向真实 resolv 文件；pod 内验证 |
| 平台 `ready` 被误当集群就绪 | 用户在集群未就绪时使用 | 文档强调；以 bootstrap/结果为准；P1 可回写状态 |
| 并发启动/无屏障 | worker 早于 master 启动，需等待重试 | 轮询 + 总超时；worker 等 join.json 30 分钟；master 等 Ready 20 分钟；join token 60m |
| 自定义 `postCreate` 无平台内置超时 | 长步骤/串口卡住，环境一直 running | 所有长命令套 `timeout`；脚本全局 deadline；诊断和失败退出码；spike 校准 |
| 命名/UI 首成员 | hostname 无 `-master` 后缀，角色判定失败 | 用显式成员 JSON/CLI；脚本尽早报错；P1 允许 UI 自定义首成员 |
| apiserver 默认监听管理网卡 6443 | 管理网络可探测/尝试连接 apiserver（TLS 校验会失败，但仍是暴露面） | ufw/防火墙在管理网卡 deny 6443；或实测后 `bind-address` 收紧；不把管理 IP 放进证书 SAN |
| 外部无法访问 apiserver | 外部 kubectl 不可用 | 明确 MVP 只在 ENV 内消费；SSH 隧道临时用；P1 端口映射 |
| 成员 SSH 信息中的 IP 外部不一定可达 | 无法直接 SSH 取 kubeconfig/排障 | 从能路由到该地址的宿主访问，或使用具备 console/WebSSH 权限的身份；必要时 P1 端口映射 |
| 单独删除成员使 ENV 进入 `degraded` | `follow` 失败、其余成员仍在 | 不单独删除成员；需要重来就删除重建整个 ENV |
| ENV 容量不足 | VM 起不来或 OOM | 模板 ≥4 GiB master、worker ≥2 GiB；宿主机预留容量；必要时跨节点 |
| failed bootstrap 后 ENV 残留 | 资源占用 | ENV TTL 兜底 + 失败后手动删除；诊断后再回收 |
| token/CA hash 经 overlay 明文 HTTP | 同段内被窃听；主动 MITM 可同时替换 token 与 CA hash；CA hash 不是对 master 的认证 | 只绑 overlay IP、短 TTL、join 后删除 token、不打印到日志；依赖私有 VXLAN 隔离；更高安全需求用 HTTPS/HMAC/平台注入凭据 |
| 版本漂移 | 配置/镜像不匹配 | 锁定 K8s/containerd/CNI 版本；vendored 清单；换版本必须重跑 spike |

### 10.2 待确认事项（默认值供直接采用）

1. **用途**：这个集群主要测什么？（K8s 自身/某 CNI/OpenLAN/上层负载）——决定 CNI 和是否需要 kubeadm。默认：上游 K8s 基线 + Flannel。
2. **分发**：kubeadm + containerd 还是 k3s？默认：kubeadm（标准、CNI 可替换）；k3s 需重新验证 node-ip/flannel iface/token rendezvous。
3. **网络与源**：客户机能否直连公网？内部 apt 源/镜像/registry 地址是什么？默认：参数化，调研时 Aliyun/DaoCloud 可解析的源作为备选。
4. **资源与放置**：同节点还是跨节点？master 4 GiB + worker 2 GiB（或统一 4 GiB）是否可接受？默认：同节点、统一 2 vCPU/4 GiB/40 GiB 模板。
5. **平台改动**：先严格零核心改动，还是 Phase 2 就做 P0 拓扑下发？默认：先零改动 MVP，P0 紧随其后。
6. **外部访问**：是否必须从 ENV 外直接 `kubectl`？默认：不必须，先在 ENV 内自动化/SSH 使用。
7. **TTL/预算**：默认 `ttl=4h`、总 bootstrap 预算约 30–50 分钟（worker 等 join 30 分钟 + master 等 Ready 20 分钟，含安装/拉镜像），是否合适？

## 11. 参考

仓库文档：

- [多节点自动化与拓扑环境](../automation-multi-node.md)（多成员、VXLAN、IPAM、Phase 状态）
- [PolarStar ENV 自动化 skill](../automation/polarstar-env/SKILL.md) 与 [reference](../automation/polarstar-env/references/polarstar.md)
- [自动化 skill](../automation/SKILL.md)（bootstrap、postCreate、`.star/auto` 契约与超时）
- [CLI 指南](../cli.md)（集群环境命令）
- [VXLAN Mesh 实现说明](../vxlan-mesh.md)

外部文档（调研时版本，实施时以实际版本为准）：

- kubeadm v1beta4 配置：<https://kubernetes.io/docs/reference/config-api/kubeadm-config.v1beta4/>
- kubeadm join：<https://kubernetes.io/docs/reference/setup-tools/kubeadm/kubeadm-join/>
- kubelet 命令行参考（`--node-ip`）：<https://kubernetes.io/docs/reference/command-line-tools-reference/kubelet/>
- 安装 kubeadm / 创建集群 / 端口：<https://kubernetes.io/docs/setup/production-environment/tools/kubeadm/install-kubeadm/>、<https://kubernetes.io/docs/setup/production-environment/tools/kubeadm/create-cluster-kubeadm/>、<https://kubernetes.io/docs/reference/networking/ports-and-protocols/>
- 容器运行时（containerd）：<https://kubernetes.io/docs/setup/production-environment/container-runtimes/>
- Flannel 配置与后端（`iface`、`MTU`）：<https://github.com/flannel-io/flannel/blob/master/Documentation/configuration.md>、<https://github.com/flannel-io/flannel/blob/master/Documentation/backends.md>
- Calico MTU / IP 自动探测：<https://docs.tigera.io/calico/latest/networking/configuring/mtu>、<https://docs.tigera.io/calico/latest/networking/ipam/ip-autodetection>
- Cilium Helm 参考：<https://docs.cilium.io/en/stable/helm-reference/>
