# PolarStar 与 LightStar 架构说明

> 本文仅有简体中文版本，按当前仓库实现描述运行方式与关键流程。
> 第 6 节说明管理面与节点的授权边界。数据结构、关联键及恢复规则见
> [数据模型设计](data-model.md)，部署步骤见[容器与迁移指南](../docker/README.zh-CN.md)。

PolarStar 管理多个 LightStar 节点。用户可以保存一套环境参数，多次部署到不同节点，
查看每个成员的引导结果，最后按部署统一回收。LightStar 也可以独立运行，直接管理
一台 Linux 宿主机上的虚拟机、网络和存储。

PolarStar 保存部署和资源分配记录，LightStar 持有本机环境和自动化元数据，
libvirt、宿主机及文件系统提供实际运行状态。系统使用本地文件保存管理数据，
无需外部数据库或消息队列。

<!-- TOC -->
## 目录

- [1. 总体架构](#1-总体架构)
  - [1.1 管理面与节点的职责](#11-管理面与节点的职责)
  - [1.2 AI 控制循环与接口契约](#12-ai-控制循环与接口契约)
- [2. 源码目录与模块职责](#2-源码目录与模块职责)
  - [2.1 接入与展示](#21-接入与展示)
  - [2.2 业务逻辑与资源适配](#22-业务逻辑与资源适配)
  - [2.3 libvirt、宿主网络与文件系统](#23-libvirt宿主网络与文件系统)
- [3. 服务启动与请求处理](#3-服务启动与请求处理)
  - [3.1 启动顺序](#31-启动顺序)
  - [3.2 请求链路](#32-请求链路)
  - [3.3 接口分工](#33-接口分工)
- [4. 核心资源与持久化](#4-核心资源与持久化)
  - [4.1 数据归属](#41-数据归属)
  - [4.2 配置文件](#42-配置文件)
  - [4.3 存储布局与迁移](#43-存储布局与迁移)
- [5. 关键业务流程](#5-关键业务流程)
  - [5.1 从模板创建实例](#51-从模板创建实例)
  - [5.2 节点创建项目环境](#52-节点创建项目环境)
  - [5.3 就绪检测、SSH 与端口映射](#53-就绪检测ssh-与端口映射)
  - [5.4 宿主重启后的恢复](#54-宿主重启后的恢复)
  - [5.5 跨节点部署与回收](#55-跨节点部署与回收)
- [6. 认证与权限](#6-认证与权限)
- [7. 部署与运行依赖](#7-部署与运行依赖)
- [8. 可观测性与当前边界](#8-可观测性与当前边界)
- [9. 开发与验证入口](#9-开发与验证入口)
<!-- /TOC -->

## 1. 总体架构

```mermaid
flowchart TB
    U["Dashboard · CLI · SDK · CI"]
    P["PolarStar · 10011<br/>用户鉴权、资源归属与审计"]
    O["聚合查询、选点与部署编排"]
    R[("管理面存储<br/>节点、参数、部署、分配")]
    A["节点 A · LightStar 10010"]
    B["节点 B · LightStar 10010"]
    HA["宿主机 A<br/>libvirt、网络、磁盘"]
    HB["宿主机 B<br/>libvirt、网络、磁盘"]
    U -->|管理面凭据| P
    P --> O
    P <--> R
    O -->|A 的 Admin Token| A
    O -->|B 的 Admin Token| B
    L["节点本地用户"] -.->|节点凭据| B
    A --> HA
    B --> HB
    HA --- Net["跨宿主 VXLAN"]
    HB --- Net
    classDef manager fill:#e2edff,stroke:#3668ac,color:#163665
    classDef nodeApi fill:#dcf5ee,stroke:#218578,color:#104b42
    classDef plain fill:#f1f5f9,stroke:#8294aa,color:#20334a
    class P,O,R manager
    class A,B,Net nodeApi
    class HA,HB,L,U plain
```

PolarStar 调用每个已注册节点时，使用该节点签发的 Admin Token。
跨主机的虚拟机流量经过宿主网络，管理面负责配置和协调。节点本地入口可独立使用。
当前凭据兼容路径与身份隔离情况见[认证与权限](#6-认证与权限)。

### 1.1 管理面与节点的职责

| 运行方式 | 默认监听与配置目录 | 运行边界 |
| --- | --- | --- |
| 独立 PolarStar | `10011`，`/etc/polarstar` | 只聚合已注册节点，无本机虚拟化连接。启动管理面探测和部署到期停机 |
| LightStar 内嵌 PolarStar | `10010` 和 `10011`，`/etc/lightstar` | 同进程运行，两端使用独立的身份存储。本机可作为 `localhost` 参与聚合，项目部署仍从注册表选择节点 |
| 仅 LightStar | `10010`，`/etc/lightstar` | 通过 `-cluster:listen=` 关闭管理面监听，仅对外提供节点入口 |

独立部署时应为管理面及各节点分别分配配置目录。内嵌时，管理面将用户、会话、令牌、
审计和 Agent 认证存入 `<conf>/cluster/manager/`。LightStar 继续使用 `<conf>/`。
两端共享任务引擎。首次设置管理面密码和升级步骤见[身份隔离与升级](data-model.md#身份隔离与升级)。

| 场景 | PolarStar | LightStar |
| --- | --- | --- |
| 查询 | 并发读取节点，按用户过滤，标注部分失败和缓存时间 | 查询 libvirt、宿主网络、存储与本机元数据 |
| 操作单个资源 | 校验动作和目标，路由到指定节点，维护管理面归属 | 校验节点凭据和资源，执行创建、修改或删除 |
| 部署项目 | 解析参数，选点，分配网络和地址，按成员跟踪进度 | 创建单机环境，准备磁盘和 cloud-init，提供串口日志与接入信息 |
| 测试与取证 | 汇总成员状态，授权访问具体资源 | 提供任务、状态、诊断、日志、事件和证据包 |

主要入口包括[独立管理面](../cmd/polarstar/main.go)、[节点进程](../cmd/lightstar/main.go)、
[管理面路由](../pkg/http/cluster_server.go)和[节点路由](../pkg/http/server.go)。
[多节点统一管理设计](multi-node-management.md)保留早期方案和阶段目标。

### 1.2 AI 控制循环与接口契约

下图展示上层 AI 测试平台怎样使用节点 API。控制循环通过 Sidecar 读取事实，
由 Guard 校验写入请求并执行获准的动作。上层平台负责判定和交付，LightStar 负责
执行与取证。图中以直连节点为例，走集群入口时 Guard 使用 PolarStar 的用户令牌，
节点管理员令牌仅由 PolarStar 持有。

```mermaid
flowchart TB
    CI["CI 触发 / 人工审批"] --> Loop
    Loop["AI 控制循环<br/>观察、决策、行动、学习"]
    Loop -->|请求执行| Guard["Guard · 写入控制<br/>权限、证据、预算、回滚"]
    Loop <-->|读取事实| Read["Sidecar · 只读采集<br/>事件订阅、按需拉取、对账"]
    Loop --> Report["业务判定与交付门禁<br/>测试报告、审批、审计"]
    Guard -->|获准的写操作| Run["LightStar 执行接口<br/>环境创建与回收、证据采集"]
    Read <-->|REST / SSE| Observe["LightStar 事实接口<br/>状态、事件、日志、诊断"]
    Read --> Facts[("环境事实与证据索引")]
    classDef action fill:#fff0df,stroke:#b76521,color:#71370d
    classDef fact fill:#dcf5ee,stroke:#218578,color:#104b42
    classDef control fill:#e2edff,stroke:#3668ac,color:#163665
    class Guard,Run action
    class Read,Facts,Observe fact
    class CI,Loop,Report control
```

CI 和 Agent 可通过管理面发起跨节点部署，也可以直连节点创建单机环境。
下表中路径均相对 `/api/v1`。管理面和节点分别验证各自的客户端凭据。

| 步骤 | PolarStar 管理面 | LightStar 节点 |
| --- | --- | --- |
| 创建 | `POST /cluster/envs/{name}/deployments` | `POST /environment` 或 `POST /instance` |
| 跟踪 | `GET /cluster/tasks/{id}`，ID 以 `ct-` 开头 | 异步请求查询 `GET /task/{id}`，ID 以 `t-` 开头 |
| 检查 | 部署详情和成员 `/log?member=…` | `GET /instance/{id}/status`、`GET /environment/{name}/log` |
| 诊断 | 按节点及实例标识访问已授权的诊断功能 | 实例的 `diagnostics`、`logs`、`diff`，通过 `POST /instance/{id}/bundle` 采集证据 |
| 清理 | `DELETE /cluster/envs/{name}/deployments/{deployment}` | `DELETE /environment/{name}` 或 `DELETE /instance/{id}` |

管理面创建任务完成后，客户机可能仍在执行 Git 克隆和初始化。自动化程序还需读取
每个成员的引导状态、检查实际连接和业务探针，再由测试框架判定业务结果。需要在删除
客户机后回看现场时，应在清理前创建证据包。上层交付服务及门禁设计见
[AI 原生测试与交付架构](ai-native-test-delivery.md)。

## 2. 源码目录与模块职责

```text
polarstar/
├── cmd/
│   ├── polarstar/       # 独立管理面、节点探测、集群回收与 OpenLAN 操作
│   ├── lightstar/       # 服务入口、参数解析与模块初始化
│   └── starctl/         # CLI：认证、资源管理与自动化命令
├── pkg/
│   ├── http/
│   │   ├── api/         # 资源 API、v1 自动化 API、资源访问检查
│   │   └── static/      # Dashboard 页面、JS、CSS、控制台与 SSHy
│   ├── service/         # 账号、注册表、归属、部署、网络与节点自动化元数据
│   ├── schema/          # API 数据结构、资源模型与自动启动注册表
│   ├── compute/         # 虚拟机、设备、快照和 Domain XML
│   ├── network/         # libvirt 网络、Linux 网桥、VLAN/VXLAN、SR-IOV
│   ├── storage/         # 数据存储、文件卷、镜像克隆与路径转换
│   ├── virsh/           # virsh 子进程调用、输出解析与临时 XML
│   ├── cloudinit/       # cloud-config、meta-data 与 NoCloud seed ISO
│   ├── bootstrap/       # Git 仓库预检与项目初始化脚本
│   ├── diagnostics/     # 环境侧故障词表与判定（error_class/suggested_action）
│   ├── evidence/        # 证据包存储：manifest、sha256、索引与保留策略
│   ├── autostart/       # 宿主网络恢复、资源启动顺序与恢复进度
│   ├── task/            # 后台任务状态与 tasks.json
│   ├── event/           # 内存事件总线、事件水位与最近事件缓冲
│   ├── metrics/         # 宿主机 CPU/网卡历史与客户机 CPU/内存采样
│   ├── portmap/         # 客户机 TCP 端口的用户态转发
│   ├── janitor/         # 过期扫描与回收调度
│   ├── openlan/         # 可选的 OpenLAN 接入和配置
│   ├── libstar/         # 日志、序列化、HTTP、systemd 通知等公共工具
│   └── hoster/          # 宿主信息结构。资源管理实现主要在上述模块
├── python/              # 自动化 SDK、示例及测试
├── docs/                # 架构、数据模型、Dashboard、CLI 与自动化指南
├── docker/              # 服务与 libvirtd 镜像、Compose、入口脚本
├── dist/                # 原生安装包资源、配置示例与 systemd 单元
├── deploy/k8s/          # Kubernetes 部署示例
├── tests/scenarios/     # 资源管理与自动化的端到端场景
├── misc/                # 示例、Ansible、截图与学习资料
├── vendor/              # 随仓库提供的 Go 依赖
├── Makefile             # 构建、打包、镜像与测试入口
└── go.mod               # Go 模块与版本要求
```

### 2.1 接入与展示

`pkg/http` 使用 Gorilla mux 注册路由、登录页、静态文件和代理。Dashboard 的
HTML 位于 `static/ui`，交互逻辑位于 `static/js`，采用 JavaScript 模块、jQuery、
Bootstrap 与模板资源。页面由 Go 模板注入用户和初始配置信息，再调用 API 获取资源。
静态文件通过 `-static:dir` 指定目录提供，部署时需随服务分发。

`cmd/starctl` 解析 CLI 参数并通过 HTTP 调用服务。管理工作站无需安装 libvirt。
CLI 与 Dashboard 共用服务端权限和资源操作，命令用法见 [CLI 指南](cli.md)。

### 2.2 业务逻辑与资源适配

管理面和节点共用 `schema` 与 `service` 包，各自读取独立的身份存储。
[管理面 API](../pkg/http/api/cluster.go)负责节点注册、并发聚合、授权与路由。
[环境定义](../pkg/http/api/cluster_environment_definition.go)处理清单和参数，
[部署编排](../pkg/http/api/cluster_environment.go)协调节点和网络，
[目录复制](../pkg/http/api/cluster_catalog_copy.go)按需分发镜像、模板和密钥。

LightStar 的[节点 API](../pkg/http/api/node.go)接收管理面请求。节点 API 和本地
用户 API 复用计算、网络、存储及项目引导逻辑。例如管理面创建一个成员时会调用
[节点自动化入口](../pkg/http/api/node_automation.go)，再由节点的
[环境创建逻辑](../pkg/http/api/v1_environment.go)准备客户机。

`pkg/diagnostics` 用本机可观察的信息判定环境故障。`pkg/evidence` 把日志、
脱敏 XML、诊断和快照引用写入带 SHA-256 的证据包。创建证据包会写文件，
还可能创建 libvirt 快照，读取已有证据与新建采集应分别授权。

### 2.3 libvirt、宿主网络与文件系统

```mermaid
flowchart TB
    Local["节点 UI · CLI · CI"] -->|本地凭据| API
    Manager["PolarStar"] -->|节点 Admin Token| API
    API["LightStar · 10010<br/>HTTP 与 WebSocket 鉴权"]
    API --> Auto["项目环境<br/>模板、引导与 cloud-init"]
    API --> Ops["资源操作<br/>实例、快照、网络与存储"]
    API --> Support["公共服务<br/>任务、审计与接入"]
    Auto --> Ops
    Auto --> Conf[("本机 JSON 与密钥")]
    Support --> Conf
    Ops -->|virsh| CPU["libvirt / QEMU / KVM"]
    Ops -->|系统命令| Net["网桥、VXLAN、SR-IOV"]
    Ops -->|qemu-img| Disk["镜像与磁盘"]
    classDef service fill:#dcf5ee,stroke:#218578,color:#104b42
    classDef plain fill:#f1f5f9,stroke:#8294aa,color:#20334a
    classDef manager fill:#e2edff,stroke:#3668ac,color:#163665
    class API,Auto,Ops,Support service
    class Local,CPU,Net,Disk,Conf plain
    class Manager manager
```

- **计算与虚拟网络**通过 `pkg/virsh` 启动 `virsh --connect <URI>` 子进程，
  查询或修改 libvirt 资源，并生成和解析 Domain、Network、Snapshot XML。
- **宿主网络**由 `pkg/network` 结合系统命令和 sysfs 管理，涉及 Linux 网桥、
  VLAN、VXLAN 和 SR-IOV。用于恢复的配置写入 `host.json`。
- **目录存储与镜像**使用本地目录和 `datastores.json` 管理，磁盘文件操作依赖
  文件系统和 `qemu-img`。存储包还保留了对原有 libvirt 存储池的兼容路径。

节点需要能连接 libvirt，并能访问资源对应的本地路径。
仅把 `-hyper` 改成远程 URI，不会自动把宿主网络操作和文件操作移到远程执行。

## 3. 服务启动与请求处理

### 3.1 启动顺序

**独立管理面**加载账号、节点注册表、环境定义、部署、网络分配、归属和任务记录，
关闭本机 `localhost` 聚合，设置节点 TLS 和探测周期。随后启动集群过期扫描、节点探测
及管理面 HTTP 服务。该进程无需访问节点的 libvirt socket 或磁盘目录。

**节点进程**按以下顺序初始化。

1. 解析监听地址、libvirt URI、配置、静态资源及证书目录，初始化日志和宿主指标采样。
2. 加载 `service.SERVICE`、任务和证据包索引，启动服务元数据周期保存。
3. 连接计算和存储后端，导入编号目录池或创建默认数据存储，加载自动启动及宿主网络配置。
4. 初始化网络、节点过期扫描、控制台和端口映射，启动节点 HTTP 服务。
5. 若 `-cluster:listen` 非空，启动内嵌管理面。后台启动节点探测及宿主恢复。

HTTP 监听与宿主恢复并发进行。`/api/health` 用于存活检查。节点认证后的
`/api/v1/health` 还返回 `libvirt.ok`，调用方应在创建资源前检查。

### 3.2 请求链路

- **聚合查询**。PolarStar 校验用户的接口访问权限，并发读取节点，合并本地管理记录，
  过滤不可见资源。客户端应检查 `metadata.partial`、`metadata.stale`、`metadata.nodes`
  及 `errors`。部分节点超时后返回的空列表不能证明资源已删除。
- **单节点写入**。管理面解析节点与资源标识，检查调用者的操作权限、对象归属和节点
  生命周期，再使用目标节点凭据调用节点 API。跨节点创建由第 5.5 节的编排流程协调。
- **直连节点**。LightStar 独立认证并检查本地权限，调用本机资源模块。适用的写操作
  写入审计。WebSocket 连接还需校验控制台或 TCP 目标。

[管理面缓存](../pkg/http/api/cluster_cache.go)按节点和请求区分，可返回注明
`stale` 的历史结果并后台刷新。

传统 `/api/...` 的部分 GET 响应采用按用户及请求 URI 区分的短期内存缓存，过软过期
时间后可先返回旧值并在后台刷新，硬过期后重新查询。`/api/` 下的写操作会使读缓存
失效。`/api/v1/...`、上传和历史指标等路径不走该缓存。
实现见[缓存策略](../pkg/http/cache.go)。

### 3.3 接口分工

| 监听端 | 路径 | 职责 |
| --- | --- | --- |
| 两端分别提供 | `/ui`、`/static/…`、用户、令牌和审计 API | 加载对应 Dashboard，管理本端身份与审计记录 |
| PolarStar | `/api/v1/nodes`、`/api/v1/nodes/{node}/…` | 注册、探测、节点生命周期、按节点代理 HTTP 或 WebSocket |
| PolarStar | `/api/v1/cluster/…` | 跨节点资源、目录复制、参数和部署、网络、集群任务及可选 OpenLAN 接入 |
| LightStar | `/api/v1/node/…` | 向管理面提供身份、事实、实例操作、单机环境与拓扑网段接口 |
| LightStar | `/api/v1/instance`、`/api/v1/environment`、`/api/v1/task` 等 | 单机自动化、观察、诊断和清理 |
| LightStar | `/api/instance`、`/api/network`、`/api/datastore`、`/ext/ws/…` 等 | 本地资源、控制台和 TCP 转发 |

具体路由见[管理面注册](../pkg/http/cluster_server.go)、[集群接口](../pkg/http/api/cluster.go)、
[节点注册](../pkg/http/server.go)及[节点 v1 接口](../pkg/http/api/v1.go)。

## 4. 核心资源与持久化

### 4.1 数据归属

| 信息 | 以哪一侧为准 | 关键关联 |
| --- | --- | --- |
| 环境参数和版本 | PolarStar | 参数名用于寻址，定义 ID 区分同名重建，版本号说明创建时的配置版本 |
| 部署、成员、放置、回收时间 | PolarStar | 部署名定位一次运行，`members[].node` 和 `members[].instance` 定位节点及域 UUID |
| 管理面上的资源访问策略 | PolarStar | 资源类型、节点、资源 ID 或名称。环境定义和部署各自保存策略 |
| 节点环境、目录、标签、SSH 配置 | LightStar | 单机环境关联一个实例 UUID，本机附加元数据按实例名称读取 |
| VM、快照、网络、磁盘和卷 | 节点的 libvirt、宿主网络与实际文件 | 域 XML、网段 ID、VNI、磁盘路径及 backing chain |
| 节点事实与聚合响应 | 由当前观测和缓存生成 | 检查每个节点的采样时间、错误与缓存状态 |

[数据模型设计](data-model.md)用一套参数部署两台虚拟机，说明记录怎样关联、
如何追踪一次创建、哪些状态重启后会改变。

### 4.2 配置文件

路径相对各进程的 `-conf`。两端共用[加载代码](../pkg/service/service.go)，下面按
业务职责归类。内嵌模式中同一个目录可以同时存在两份 `environments.json`。

| 归属 | 文件或目录 | 用途 |
| --- | --- | --- |
| 管理面 | `cluster/nodes.json`、`cluster/cluster.key`、`cluster/openlan.enc` | 注册配置、节点调用凭据和可选的 OpenLAN 连接 |
| 管理面 | `cluster/environment-definitions.json`、`cluster/environments.json` | 可复用参数和实际部署，后者还保存成员及私网分配 |
| 管理面 | `cluster/networks.json`、`cluster/owners.json` | 独立共享 VXLAN 和资源归属 |
| 各身份目录 | `auth.json`、`session.json`、`tokens.json`、`history.json` | 身份、授权和审计。节点另用 `permission.json` 管理本地路由权限 |
| 各进程 | `tasks.json`、`cluster/node-id` | 本进程任务、持久化的本地身份标识 |
| 各身份目录 | `catalog.json`、`catalog.key` | 按账号管理的 Agent 认证和配置 |
| 节点 | `images.json`、`templates.json`、`secrets.json`、`secret.key` | 镜像、模板和部署密钥 |
| 节点 | `environments.json`、`instances.json` | 单机项目环境、实例附加信息 |
| 节点 | `datastores.json`、`host.json`、`autostart.json`、`autostart-progress.json` | 目录池、宿主网络、自动启动顺序和进度 |
| 节点 | `bundles/` | 证据包，可通过 `-bundle:dir` 或 `LIGHTSTAR_BUNDLE_DIR` 指定其他目录 |

备份时保存各端实际使用的文件和配套密钥。恢复原节点时保留 `cluster/node-id`，
再对照管理面的注册身份、成员 UUID 和网络分配。每个进程需要独立的写入目录。
配置、libvirt 定义和磁盘应在同一维护窗口备份。

### 4.3 存储布局与迁移

默认数据根为 `/lightstar/datastore/`，例如 `datastore@01:/ubuntu.qcow2` 对应
`/lightstar/datastore/01/ubuntu.qcow2`。Compose 将宿主的
`${LIGHTSTAR_ROOT:-/opt/lightstar}/data` 挂载为 `/lightstar`。

启动时会导入符合编号和路径规则的已有 libvirt 目录池，保留 UUID 和磁盘路径。
目录池注册表还记录移除状态，避免旧 libvirt 定义在重启后重新引入已删除的数据存储。
Linked clone 依赖源镜像作为 backing file，迁移时必须保留依赖链。full clone
复制为独立磁盘。实现见[目录注册](../pkg/storage/directory.go)和
[镜像操作](../pkg/storage/image.go)。

## 5. 关键业务流程

### 5.1 从模板创建实例

1. API 校验认证、权限、标签与模板引用，读取模板及其镜像元数据。
2. 应用模板默认资源和克隆方式，检查目标数据存储与源文件。
3. 使用文件操作或 `qemu-img` 创建实例磁盘。有 cloud-init 配置时生成 NoCloud seed ISO。
4. 构造 Domain XML，通过 `virsh` 定义实例，并按请求决定是否启动。
5. 保存实例标签和所有者。v1 创建发布事件并返回结果。批量创建通过后台任务执行。

[单实例创建](../pkg/http/api/v1_instance.go)默认同步，可通过 `?async=true` 或
请求体的 `async` 字段提交后台任务。批量创建使用后台任务。节点的单实例创建支持
`Idempotency-Key`，缓存保存在进程内。实现见[实例编排](../pkg/http/api/create.go)
和[镜像与模板](../pkg/http/api/v1_catalog.go)。

### 5.2 节点创建项目环境

直连节点可通过 `POST /api/v1/environment?async=true` 提交任务。管理面调用
`POST /api/v1/node/automation/environments` 时同步等待节点返回成员的实例标识。

1. 私有仓库可使用 deploy key，先在仓库登记公钥。
2. 创建请求指定模板或镜像、项目 URL/ref、必要的 Secret 引用和用户 SSH 公钥。
3. 服务端调用 `git ls-remote` 预检仓库访问，并生成用于克隆和可选 `postCreate`
   命令的 cloud-config。
4. 复用实例创建逻辑，将用户公钥、项目引导数据和必要的 deploy key 写入 seed ISO，
   定义并启动客户机。
5. 保存环境与实例关联并返回初始接入信息。环境记录保存失败时尝试清理已创建的客户机。
   `POST /api/v1/environment/{name}/clone` 按已有环境记录重放同一套创建参数（模板/镜像、
   clone 方式、项目与凭据、SSH 公钥），只替换名字并使用新的客户机与引导运行。
6. 客户机首次启动执行 cloud-init，克隆项目并运行初始化命令。deploy key 安装到登录
   用户的 `~/.ssh/lightstar_deploy_key`（独立自动化仓库单独 key 为
   `lightstar_auto_deploy_key`）并保留，仅清理 `/var/lib/lightstar-bootstrap` 下的
   暂存副本。若镜像/模板里已带有非空的仓库目标路径，引导
   脚本先把它移到 `<路径>.bak-<UTC 时间戳>` 再克隆，避免 `git clone` 因目标目录已
   存在而失败。
7. 实例 XML 为每个客户机声明 `<serial type='pty'><log file='...'/></serial>`，
   串口输出落盘到数据存储目录下的 `<guest>/console.log`。引导脚本把克隆与
   `postCreate` 的输出和阶段标记（`== star-bootstrap stage=... state=... rc=...`）
   写到串口，同时在客户机内保留 `/var/log/star-bootstrap.log` 供 SSH 查看。
   `GET /api/v1/environment/{name}/log` 读取宿主侧 console.log 并解析出阶段与
   日志尾段，`starctl environment log` 和 Dashboard 的「引导日志」复用同一接口。
   命令在客户机启动后执行，创建任务不等待它们完成。读取过程不依赖
   客户机内的 agent 或 SSH。
   引导脚本会把 `post-create.sh` 和 `BOOT_USER/BOOT_REPO/BOOT_LOG` 保存在客户机
   `/var/lib/lightstar-bootstrap`。诊断面板的「重新引导」（`POST .../bootstrap/rerun`）
   由服务端按环境记录重建同一份引导脚本，连同 deploy key/known_hosts 暂存内容通过
   qemu-guest-agent 在客户机内重跑。已有完整工作区直接复用，缺失时才重新 clone，
   并沿用同样的 start/stage/end 标记发布 transcript，因此引导日志与 verdict 会随
   重新引导更新。

部署私钥在服务端加密保存，引导时会进入 seed ISO 和客户机初始化数据。
删除客户机内的临时文件也不等于抹除 ISO 或 cloud-init 缓存中的副本，需按
凭据材料保护相关磁盘。实现见[环境 API](../pkg/http/api/v1_environment.go)、
[项目引导](../pkg/bootstrap/bootstrap.go)和[cloud-init](../pkg/cloudinit/cloudinit.go)。

### 5.3 就绪检测、SSH 与端口映射

状态 API 优先通过 guest agent 获取 IP，回退到 DHCP 租约，探测 TCP 22 端口。
当前 `ready` 表示实例运行、已发现 IP 且 SSH TCP 可达。它不确认用户认证成功，也
不确认 Git 克隆或 `postCreate` 已执行完毕。需要确认时读取引导日志（见 5.2 第 7 步）。
客户机详情页的「控制台日志」和 `GET /api/v1/instance/{id}/console-log` 读取同一个
宿主侧 console.log 尾段（默认 128 KiB，可用 `?bytes=` 调整），但不解析引导阶段，
主要用于排查客户机启动失败。只有客户机所有者或管理员可以读取。

SSH 信息 API 还支持为没有 cloud-init 的实例登记手工地址。WebSSH 在浏览器中
处理 SSH 协议，支持密码或私钥登录。Ed25519/RSA 私钥在浏览器内解析并签名，
只把公钥与签名发到会话里。服务端通过 WebSocket 转发 TCP 字节，并
限制目标为当前用户可访问的客户机地址。用户态端口映射由 `pkg/portmap` 维护 TCP listener，默认绑定 `0.0.0.0`
（所有网卡），每个映射也可选择 `127.0.0.1` 或某个宿主网卡地址。配置
`-public:host` / `LIGHTSTAR_PUBLIC_HOST` 只改变返回的连接地址。映射保存在
内存中，服务重启后需要重新创建。

实现见[状态接口](../pkg/http/api/v1_status.go)、[SSH API](../pkg/http/api/v1_ssh.go)
和[WebSocket 代理](../pkg/http/ext.go)。

### 5.4 宿主重启后的恢复

自动恢复等待 libvirt 可用，首次运行导入原有自动启动配置，并关闭对应 libvirt
自动启动标志，由 LightStar 按 **宿主网络 → 数据存储 → 虚拟网络 → 客户机** 的顺序启动。

恢复使用宿主 boot ID 区分宿主重启与同一次启动内的服务重启。同一次宿主启动中
重启服务不会重新拉起用户主动关机的客户机。首次导入只登记配置，后续宿主重启
才应用资源自动启动。恢复记录已完成的资源步骤，并重试失败的恢复过程。
实现见[自动恢复](../pkg/autostart/run.go)与[进度记录](../pkg/autostart/progress.go)。

### 5.5 跨节点部署与回收

1. **保存参数**。通过 `/api/v1/cluster/envs` 保存可复用配置，保存和克隆只产生
   参数记录。每次部署独立命名，保留来源定义的 ID 和版本。删除参数保留已有部署。
2. **选点**。管理面解析 Git 清单、已保存参数与本次覆盖，或使用调用者提交的完整
   参数副本。允许指定默认节点或逐成员指定节点。自动选择会考虑节点状态、目录、
   架构和能力。无私网且模板未选共享 VXLAN 时，成员必须共用一个节点。
3. **分配网络**。每次部署可指定最多 3 张私网，管理面分配 VNI、静态 IP 和网段。
   共享 VXLAN 则使用独立的网络记录。节点负责配置实际网桥、隧道和转发表。
   详见[VXLAN Mesh](vxlan-mesh.md)和[网络分配模型](data-model.md#4-网络和地址分配)。
4. **执行与观察**。管理面记录 `ct-` 任务和部署，返回 HTTP 202。后台准备网段，
   逐个调用节点创建环境，记录实例 UUID、成员状态和进度。任务完成后仍需读取部署
   详情及各成员的引导状态。客户机脚本失败时可保留现场排查。
5. **停机与删除**。项目环境默认有效期 365 天，支持续期。管理面负责整个部署的有效期，
   节点成员没有第二份到期时间。到期后管理面核验成员并请求关机，保留部署和资源。
   手动删除时先核验成员，清理节点环境，再
   清理私网或释放共享 IP，最后移除部署记录。失败时查看任务、成员和网段状态。

独立 `polarstar` 启动[部署到期扫描](../pkg/http/api/cluster_environment_janitor.go)，
`lightstar` 启动[节点回收器](../pkg/http/api/v1_instance_reclaim.go)。两者默认间隔
30 秒，`-janitor=0` 关闭相应扫描。**内嵌管理面目前只启动节点回收器**，需要自动关闭
到期部署的虚拟机时应使用独立 PolarStar。

## 6. 认证与权限

**设计约束是 PolarStar 的用户权限只在管理面生效。PolarStar 统一使用每台 LightStar
签发的 Admin Token 管理该节点。** 两端分别管理账号、角色、令牌、会话与资源归属。
PolarStar 用户无需在节点上拥有同名账号。管理面授权成功只允许执行本次已核准的操作。

| 请求 | 谁做授权决定 | 执行身份与记录 |
| --- | --- | --- |
| 用户、CI 或 SDK 访问 PolarStar | PolarStar 检查角色、scope、资源归属、共享范围和目标节点 | 管理面记录真实操作者、动作、节点、对象和结果 |
| PolarStar 调用 LightStar | 管理面先校验动作和具体对象，节点校验本地 Admin Token 和资源约束 | HTTP、代理和 WebSocket 只使用目标节点的管理员凭据。节点记录本地调用身份，可用请求 ID 关联 |
| 用户直连 LightStar | LightStar 检查本地账号、令牌权限和实例分配 | 节点独立审计，管理面授权不产生本地登录权 |

管理面不得向节点透传用户的认证头、Cookie、角色或共享规则，也不能将管理面
`owner` 写成节点权限。节点返回的资源标识用于关联管理面记录。同名用户或节点上的
公开标记不能直接给管理面用户授权。管理面变更归属或共享时只更新管理面记录。
节点管理员令牌保存在服务端，禁止返回浏览器或写入日志。

[节点凭据校验](../pkg/http/api/cluster_token.go)通过 `GET /api/v1/token/self` 核实
`admin` scope，覆盖编排、代理、镜像传输和 WebSocket。仅有 `node-service` 权限组
或旧式 Basic 凭据时无法执行节点操作。登录管理面的身份只用于本端授权和审计。
节点独立决定资源的本地归属，跨端通过节点、UUID、环境标签与网络分配 ID 核对对象。
升级时需[核对存量账号与资源映射](data-model.md#身份隔离与升级)。

两端的用户入口支持 Bearer Token、会话及 HTTP Basic。访问令牌的明文仅在创建时返回，
签发端保存哈希，`GET /api/v1/token/self` 可查看调用令牌的权限和有效期。
具体实现见[API 权限说明](api-permissions.md)、[审计模块](../pkg/http/audit.go)、
[HTTP 代理](../pkg/http/api/cluster_proxy.go)和[WebSocket 代理](../pkg/http/cluster_ws.go)。

## 7. 部署与运行依赖

| 方式 | 服务与 libvirt 的关系 | 目录与网络要求 |
| --- | --- | --- |
| 独立 PolarStar | 通过节点 API 工作 | 持久化管理面配置，保证能访问各节点。读取 Git 清单需要 Git，远程接入可选 [OpenLAN](openlan.md) |
| 原生 LightStar | systemd 启动服务，默认连接 `qemu:///system` | 分发静态资源、配置和证书，提供系统工具与文件访问权限 |
| Compose 仅客户端 | LightStar 容器连接宿主 libvirt socket | 挂载配置、数据和 socket。使用 host 网络及所需网络管理权限 |
| Compose 完整测试栈 | LightStar 与 libvirtd/QEMU 两个容器 | 共享 socket，磁盘路径一致。libvirtd 需要 KVM/TUN 与特权配置 |
| Kubernetes 示例 | 按清单部署相关容器 | 仍依赖宿主虚拟化能力、网络权限和持久卷，不改变单进程管理模型 |

LightStar 默认监听 `0.0.0.0:10010`，PolarStar 默认监听 `0.0.0.0:10011`。
同机运行独立管理面时，给节点传 `-cluster:listen=`，容器可设
`LIGHTSTAR_CLUSTER_LISTEN=off`，避免争用端口。原生启动按 `-crt:dir` 配置证书路径。容器入口脚本
在存在可用的 `crt`、`key` 时传入证书目录。静态资源和原生配置分别由
`-static:dir`、`-conf` 指定，容器环境变量由入口脚本转换成启动参数。

LightStar 节点的核心运行依赖包括 `virsh`、可连接的 libvirt/QEMU、`qemu-img` 与宿主网络工具。
项目预检和初始化还需要 `git`、SSH 工具和用于 seed ISO 的
`genisoimage` / `mkisofs` / `xorriso`。自动注入配置的客户机镜像需要 cloud-init，
SSH 接入需要 sshd，guest agent 可改善地址发现。

磁盘路径必须在 LightStar 与 QEMU 所在环境中一致且可访问。采用容器化 libvirtd 时，
还需持久化其虚拟机/网络定义目录。只保留 LightStar 配置卷不足以恢复完整系统。
操作步骤见[容器指南](../docker/README.zh-CN.md)、
[原生安装](../dist/README.zh-CN.md)和[Kubernetes 示例](../deploy/k8s/README.zh-CN.md)。

## 8. 可观测性与当前边界

`pkg/metrics` 每 30 秒采样宿主 CPU 与物理网卡速率，在内存中保留 24 小时，供
`/api/hyper/history` 查询。同一周期内用一次 `virsh domstats`（含 `--block`）
采集全部活动客户机的 CPU 时间、balloon 内存与块设备吞吐，最新值供
`/api/instance/usage` 查询，每台客户机最近 1 小时的序列供
`/api/instance/usage/history` 查询（只保存在内存，不落盘）。宿主历史还会在每个
采样点记录所有客户机磁盘吞吐的合计值，供性能卡片使用。

- **可重建的观察结果**。节点事件通过 SSE 发布，最近事件和水位只在进程内有效。
  管理面探测和聚合缓存也保存在内存中。断线或重启后应按节点、实例 UUID 和部署名
  重新读取状态。
- **分步写入及故障恢复**。管理面与节点各自保存任务。重启将未完成任务标为
  `failed`，错误码为 `interrupted`。远端动作可能已经成功，需要核实后再重试。
  部署创建失败会尝试清理，保留的 `partial` 记录需要逐项核验。共享网络更新在返回前保存新状态，
  写入失败会恢复原值。详见
  [过期、删除与故障恢复](data-model.md#7-过期删除与故障恢复)。
- **持久化范围**。管理面和节点使用进程内锁，不能通过多进程共享配置目录实现并发写。
  LightStar 启动周期保存，独立 PolarStar 入口未启动同一循环，审计等依赖定期刷新的
  数据需要单独核实落盘情况。
- **选点范围**。目前支持按成员选择节点、按架构和目录匹配节点、跨节点部署及回收。
  容量提示不能保证资源预留成功，最终结果取决于节点执行。后续规划见[产品路线图](product-roadmap.md)。

## 9. 开发与验证入口

构建工具链见 [go.mod](../go.mod)。可用 `go build -mod=vendor ./cmd/polarstar ./cmd/lightstar`
验证两端编译。`make starctl` 构建 CLI，`make bin` 打包
原生服务与客户端，`make image` 构建 LightStar 和 libvirtd 镜像。

`go test ./...` 运行 Go 测试。端到端测试通过真实 LightStar HTTP 服务验证资源
管理，`make test-e2e` 对应 `tests/scenario.sh`，`make test-automation` 对应
`tests/automation.sh`。这些场景需要测试宿主，会创建和删除临时虚拟化资源，
配置与覆盖范围见[测试指南](../tests/README.zh-CN.md)。

修改接口时同时检查 handler、`schema`、CLI、SDK 与 Dashboard 的调用。修改持久化时
检查首次加载、已有配置兼容和重启恢复。修改磁盘与网络时使用相关端到端场景验证
底层状态。相关测试见[数据模型验证](data-model.md#8-设计约束与验证)。文档导航见[文档索引](README.md)。
