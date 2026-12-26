# PolarStar 与 LightStar 数据模型设计

> 本文使用简体中文，按仓库中的 Go 模型、读写路径和测试描述当前实现。
> 服务拓扑见[架构说明](architecture.md)，接口授权见[API 权限说明](api-permissions.md)。
> 可见性部分包含当前工作区的共享功能。第 5 节区分目标权限边界与当前实现。

**PolarStar 记录一次部署想创建什么、放在哪些节点、由谁管理、何时回收。LightStar
记录本机如何创建每台虚拟机，并从 libvirt、宿主网络和文件系统读取实际状态。**
两端通过节点 API 交换请求和结果。定位一台成员虚拟机要同时拿到节点名和实例 UUID。

**权限边界**　PolarStar 在管理面完成用户授权，统一使用目标 LightStar 签发的
Admin Token 管理该节点。两端用户及权限相互独立。

<!-- TOC -->
## 目录

- [1. 一次部署怎样关联两端](#1-一次部署怎样关联两端)
- [2. PolarStar 管理面](#2-polarstar-管理面)
- [3. LightStar 节点](#3-lightstar-节点)
- [4. 网络和地址分配](#4-网络和地址分配)
- [5. 身份与可见性](#5-身份与可见性)
- [6. 写入顺序与状态判读](#6-写入顺序与状态判读)
- [7. 过期、删除与故障恢复](#7-过期删除与故障恢复)
- [8. 设计约束与验证](#8-设计约束与验证)
<!-- /TOC -->

## 1. 一次部署怎样关联两端

假设保存了名为 `lab` 的环境参数，用第 3 版创建部署 `run-42`。它包含
`api` 和 `db` 两个成员，分别放在 `node-a` 和 `node-b`，共用一张部署私网。
下面的 ID 均为示意值。图中实线表示记录内的包含关系或本地关联，虚线表示跨记录引用，
这些引用由应用校验。

```mermaid
flowchart TB
    subgraph manager["PolarStar 管理面"]
        E["环境参数 lab<br/>id E1 · revision 3"] -.->|可创建多次| D["部署 run-42<br/>envId E1 · envRevision 3"]
        D -.->|taskId| T["本次任务 ct-42"]
        D --> A["成员 api · node-a · U1"]
        D --> B["成员 db · node-b · U2"]
        D --> N["私网 lab-net · VNI 10000"]
    end
    subgraph na["LightStar · node-a"]
        EA["节点环境 run-42-api"] --> VA["域 U1 · run-42-api"]
        VA --> MA["按实例名查 InstanceMeta"]
        SA["网段 10000 · ct-42"]
    end
    subgraph nb["LightStar · node-b"]
        EB["节点环境 run-42-db"] --> VB["域 U2 · run-42-db"]
        VB --> MB["按实例名查 InstanceMeta"]
        SB["网段 10000 · ct-42"]
    end
    A -.-> EA
    B -.-> EB
    N -.-> SA
    N -.-> SB
    style manager fill:#f3f7ff,stroke:#91abd1,color:#163665
    style na fill:#edf9f6,stroke:#74ac9f,color:#104b42
    style nb fill:#edf9f6,stroke:#74ac9f,color:#104b42
    classDef managerItem fill:#e2edff,stroke:#3668ac,color:#163665
    classDef localItem fill:#dcf5ee,stroke:#218578,color:#104b42
    class E,D,A,B,N,T managerItem
    class EA,VA,MA,SA,EB,VB,MB,SB localItem
```

| 问题 | 查询位置 | 例子中的关联 |
| --- | --- | --- |
| 复用的参数现在是什么 | 管理面 `GET /api/v1/cluster/envs/lab` | 当前版本可能已大于 3 |
| 这次实际部署了什么 | 管理面 `GET /api/v1/cluster/envs/lab/deployments/run-42` | 查 `members[]`、网络和 `envRevision` |
| 创建操作是否完成 | 管理面 `GET /api/v1/cluster/tasks/ct-42` | `target=run-42`，重试后查询新的 `taskId` |
| 哪台主机上的哪台虚拟机 | 管理面 `GET /api/v1/cluster/instances/U1?node=node-a` | `members[].node` 和 `members[].instance` |
| 节点保存了怎样的项目配置 | 在 node-a 查询 `GET /api/v1/environment/run-42-api` | `instance=U1`，`instanceName=run-42-api` |
| Git 克隆和初始化结果如何 | 在 node-a 查询 `GET /api/v1/environment/run-42-api/log` | 解析该实例的串口日志，需节点访问权限 |

**三个容易混淆的名字**分别是参数名 `lab`、部署名 `run-42` 和节点环境名
`run-42-api`。同一管理面内，部署名在所有定义及兼容创建入口之间共用一个命名空间。
成员名只需在部署内唯一。节点环境名通常为 `<部署名>-<成员名>`，成员名为空或与部署名
相同时沿用部署名。直连节点创建的单机环境可以独立存在，没有上游部署记录。

## 2. PolarStar 管理面

### 保存的记录

下表中的路径相对管理面配置根目录。独立进程默认用 `/etc/polarstar`，内嵌管理面
共用 LightStar 的 `-conf`。文件结构以[加载入口](../pkg/service/service.go)及各自的
保存函数为准。列表接口的分页、统计和权限过滤结果不承担恢复职责。

| 记录及实现 | 文件与查找键 | 持久化内容 |
| --- | --- | --- |
| [节点注册](../pkg/service/cluster.go) | `cluster/nodes.json`，以注册名为键的对象 | URL、远端 `nodeId`、认证方式、加密凭据、标签、容量提示、禁用和维护等标志 |
| [环境参数](../pkg/service/cluster_environment_definition.go) | `cluster/environment-definitions.json`，数组，加载后按 `name` 索引 | `id`、`revision`、`source`、`parameters`、所有者和时间 |
| [项目部署](../pkg/service/cluster_environment.go) | `cluster/environments.json`，数组，按部署 `name` 索引 | 来源、`spec`、成员、网络、当前任务、状态、错误和到期时间 |
| [共享 VXLAN](../pkg/service/cluster_network.go) | `cluster/networks.json`，数组，按网络 `name` 索引 | 分配 ID、VNI、前缀、对端、各节点网段、地址分配和状态 |
| [资源归属](../pkg/service/cluster_owner.go) | `cluster/owners.json`，数组，按 `(kind, node, uuid)` 索引 | 资源名称、所有者、访问设置、更新人和时间 |
| [后台任务](../pkg/task/task.go) | `tasks.json`，数组，加载后按 `id` 索引 | 管理面任务以 `ct-` 开头，记录动作、目标、用户、进度和结果 |
| [OpenLAN 连接](../pkg/service/cluster_openlan.go) | 可选的 `cluster/openlan.enc` | 加密保存管理面配置的连接，部署挂载的凭据另行管理 |

### 节点身份与聚合读

注册名用于路由和关联成员。LightStar 在本机 `cluster/node-id` 保存稳定身份，
管理面把探测到的 `nodeId` 记入注册表，供识别重复注册。恢复原节点应保留该文件。
复制主机建立新节点时应生成独立身份。内嵌模式下的 `localhost` 用于本机聚合，
项目部署的选点逻辑遍历已注册节点，部署到本机也要注册可访问的节点地址。

[节点事实](../pkg/schema/cluster.go)中，`NodeIdentity` 描述版本、能力和节点身份，
`NodeFacts` 汇总采样时间、CPU、内存、存储、网络和可选目录。维护、排空、隔离等
标志持久化，最近探测结果和事实缓存在内存中。聚合列表在节点返回值上补充
`node` 和访问策略，客户端需要检查以下字段。

| 返回值 | 读法 |
| --- | --- |
| `metadata.partial`、`metadata.nodes[]`、`errors[]` | 有节点失败时逐个检查原因，列表中缺少实例不能证明实例已删除 |
| `metadata.stale`、`staleNodes`、各节点 `capturedAt` | 结果可能包含以前的采样，核对时间后再操作 |
| `metadata.cache`、各节点 `cached` | 命中缓存仍可能在有效期内。实例、网络、数据存储的缓存期为 2 秒，目录为 5 秒，超过 30 秒需重新读取 |

缓存以节点和请求为单位，详见[聚合读实现](../pkg/http/api/cluster_cache.go)。
不同节点的采样时刻可以不同。管理面重启后靠重新探测和查询重建这些视图。

### 从参数到部署

[环境模型](../pkg/schema/cluster_environment.go)将可复用参数
`ClusterEnvironmentDefinition` 与一次运行 `ClusterEnvironmentRecord` 分开。

1. **保存或克隆参数**。新定义生成新 `id`，`revision` 从 1 起。替换配置递增版本，
   原记录只保留当前内容。保存时去掉参数里的部署名、顶层及成员的节点选择。
   导入返回草稿，`POST /api/v1/cluster/envs/{name}/placement` 返回可编辑的部署默认值。
   这两步都不预留虚拟机、网络或地址。
2. **解析输入**。常规路径读取 `source` 指向的 Git 清单，合并已保存的
   `parameters`，清掉节点选择，再应用本次 `overrides`。对象递归合并，数组整体替换，
   `null` 删除对应键。请求中的 `source` 可替换默认来源。清单仓库与客户机内
   `project.url` 指向的项目仓库作用不同。
3. **提交完整参数副本时**，直接用本次 `parameters`，不能同时传 `source` 或
   `overrides`。若同时声明非零 `envRevision`，要求 `envId` 与当前定义匹配，
   版本介于 1 和当前版本之间。服务使用调用方提供的副本，无法按版本号取回历史全文。
4. **确定放置**。使用部署名、`node` 和按成员名指定的 `memberNodes`，补齐未选节点的
   成员。筛除禁用、排空、维护、隔离、不可达或旧协议节点，结合目录、架构与所需能力
   选点，优先原生架构。缺少目录信息的节点可能作为后备，最终由节点校验资源。
5. **保存本次结果**。部署记录保留 `environment`、`envId`、`envRevision` 和使用的
   `source`。创建成功后 `spec` 由首个成员的节点返回值整理，多成员的镜像、规格、
   标签、数据盘、节点和 UUID 应逐项读 `members[]`。变更定义不会修改已有部署。
   要重现运行还应记录实际 Git 提交和镜像摘要，分支名与镜像名都可能指向新内容。

[定义与部署接口](../pkg/http/api/cluster_environment_definition.go)按定义名和 ID 共同关联，
同名重建不会接管原部署。`deploymentCount` 只统计调用方可见的关联部署。删除定义
保留部署，原定义已删除、同名换了 ID 或调用方看不到它时，部署视图可返回
`detached=true`。仍可按原定义名和部署名访问有权限的部署详情。

| 管理面入口，均相对 `/api/v1/cluster` | 返回或创建的模型 |
| --- | --- |
| `GET /envs` | 当前可读的环境参数 |
| `POST /envs/{name}/deployments` | 从参数创建一次部署，返回管理面任务 |
| `GET /envs/{name}/deployments` | 此定义当前 ID 对应的可见部署记录 |
| `GET /deployments` | 跨定义的部署摘要，含已脱离来源的记录，只列 `envRevision > 0` 的部署 |
| `POST /environments` | 兼容入口，直接创建管理面环境，通常没有定义版本 |
| `GET /environments` | 聚合节点环境与管理面记录，按名称折叠已纳管的成员，并补充引导状态 |

## 3. LightStar 节点

### 本机资源的关联

```mermaid
flowchart LR
    P["项目环境 Environment"] -->|template| T["模板 Template"]
    T -->|image| I["镜像 Image"]
    P -->|可直接选 image| I
    I -->|datastore 和 file| F["数据存储中的镜像文件"]
    P -->|project.auth.secretRef| K["部署密钥 Secret"]
    P -->|instance UUID| G["libvirt 域"]
    G -->|实例名| M["InstanceMeta"]
    G -->|磁盘路径| V["实例卷"]
    V -.->|linked 克隆的 backing file| F
    G -->|网卡| L["虚拟网络或网桥"]
    G -.->|采集时关联 UUID| B["取证包 Bundle"]
    classDef meta fill:#dcf5ee,stroke:#218578,color:#104b42
    classDef host fill:#f1f5f9,stroke:#8294aa,color:#20334a
    class P,T,I,K,M,B meta
    class F,G,V,L host
```

每个节点有独立的名称空间。同名模板在两个节点上可能引用不同文件。
[目录复制](../pkg/http/api/cluster_catalog_copy.go)由管理面显式发起，目标节点
保存自己的镜像、模板或密钥，后续修改需分别处理。

| 模型与文件 | 本机键或引用 | 数据来源与边界 |
| --- | --- | --- |
| [目录池](../pkg/storage/directory.go) `datastores.json` | 编号名称，记录 UUID 和路径 | `Removed` 防止重新导入已移除的池。容量和卷来自存储后端 |
| [镜像](../pkg/schema/image.go) `images.json` | `name` → `datastore`、`file` | 记录格式、架构、字节数和 SHA-256。镜像文件单独保存 |
| [模板](../pkg/schema/template.go) `templates.json` | `name` → `image` | 版本是属性，按名称查找。提供 CPU、内存、初始用户、网卡等默认值 |
| [项目环境](../pkg/schema/environment.go) `environments.json` | 节点环境名 → `instance`、`instanceName` | 一个环境关联一台虚拟机。保存项目、可选自动化仓库、SSH 公钥、登录用户、数据盘、网络分配 ID 等 |
| [实例附加信息](../pkg/service/instancemeta.go) `instances.json` | **按实例名称**查找 | 标签、节点侧 owner、手工 SSH 地址、生命周期和实例到期时间。已有 libvirt 域可能没有附加记录 |
| [实例视图](../pkg/schema/instance.go) `Instance` | libvirt 域 UUID 和名称 | 域 XML、当前状态、设备和附加信息组合成响应。磁盘、快照和网络配置另有实际存储 |
| [宿主网络](../pkg/network/hoststate.go) `host.json` | 网桥名、SR-IOV 设备、以 VNI 为键的 `segments` | 保存恢复所需配置。当前链路、转发表和虚拟网络状态还要查询宿主及 libvirt |
| [自动启动](../pkg/schema/autostart.go) `autostart.json` | 资源列表和 `bootId` | [恢复进度](../pkg/autostart/progress.go)另存 `autostart-progress.json`，区分宿主重启和进程重启 |
| [证据包](../pkg/evidence/evidence.go) `bundles/` | `index.json`、`<id>/manifest.json`、条目文件 | 以 `instanceUuid` 关联采集对象，保存摘要、快照引用和采集时间。删除客户机后仍可按保留策略读取 |

例如 `datastore@01:/ubuntu.qcow2` 对应默认路径
`/lightstar/datastore/01/ubuntu.qcow2`。使用 `linked` 克隆时，子盘持续依赖
源镜像的 backing chain。使用 `full` 时复制独立磁盘。恢复目录前应核对 UUID、
镜像摘要和实际路径，并确保 LightStar 与 QEMU 能看到相同的文件。

### 节点环境与普通实例

[节点环境创建](../pkg/http/api/v1_environment.go)复用实例创建逻辑。节点将环境名写到
实例标签 `lightstar.io/environment`，把域 UUID、名称和实际登录用户回填到环境。
普通实例可独立创建，不要求有项目环境。虚拟机重建后可能沿用旧名称并获得新 UUID。

成员可覆盖模板或镜像、克隆方式、规格、标签及数据盘。同一成员同时指定模板和镜像时
优先使用模板。省略 `dataDisks` 会继承部署默认值，显式 `[]` 可取消继承。
成员选择多个网络或需要数据盘时，管理面还会检查目标节点的相应能力。

## 4. 网络和地址分配

未配置部署私网、模板也未选共享 VXLAN 时，同一部署的成员必须位于同一节点。
跨节点时由管理面记录分配，LightStar 按 `TopologySegment` 配置本机网桥、VXLAN 和转发表。

| 设计项 | 部署私网 | 共享 VXLAN |
| --- | --- | --- |
| 生命周期 | 随一次部署创建和清理 | 独立创建，可供多个部署使用 |
| 管理面模型 | `ClusterEnvironmentRecord.networks[]` | `ClusterNetworkRecord`，部署以 `sharedNetwork` 引用网络名 |
| 分配标识 | 本次创建任务 `ct-…` | 网络自己的 `cn-…` |
| 地址记录 | 成员的 `networks[i]` 对应 `ips[i]`，`ip` 为主地址 | `allocations["部署名/成员名"]` → 静态 IP，成员保留 `ip` |
| 清理 | 核对成员后按 VNI 和分配 ID 删除各节点网段 | 按部署名前缀释放地址，保留共享网络与其他部署的分配 |

- 两类网络共同使用 VNI **10000 至 16383**。管理面在进程锁内检查两份记录，
  节点用 `(vni, id)` 校验分配归属，防止旧任务误删后来复用同一 VNI 的网段。
- 每次部署最多 3 张私网，使用 `vxlan-mesh`，关闭 DHCP。同一部署内前缀不能重叠。
  成员未指定网络时接入全部私网，按声明顺序分配地址，保留首个主机地址并排除广播地址。
  例如前缀 `10.77.0.0/24` 上先后加入的两个成员得到 `10.77.0.2` 和 `10.77.0.3`。
- 管理面 `segments[]` 记录该网络在哪些节点配置、各自的本地端点和执行结果。
  节点 `host.json` 的 `segments` 存本地网段参数，成员环境持有 `segmentId`。
  排查连通性还需核对网卡挂接、底层网络可达性及宿主转发表。

详见[拓扑类型](../pkg/schema/topology.go)、[私网编排](../pkg/http/api/cluster_topology.go)、
[共享网络编排](../pkg/http/api/cluster_network.go)和[节点网段操作](../pkg/network/topology.go)。
[OpenLAN](openlan.md)提供可选的远程接入，账号的 VPN 租约与部署的生命周期分别管理。

## 5. 身份与可见性

### 管理面与节点的权限边界

两个系统分别维护自己的账号、会话、令牌和资源权限。**PolarStar 的授权到管理面为止。**
LightStar 只校验本节点签发给管理面使用的管理员 Bearer Token（下称 Admin Token），
保留节点自身的资源、状态和参数校验。两边同名的账号没有隐含关系。

| 边界 | 允许的数据 | 禁止的行为 |
| --- | --- | --- |
| 用户 → PolarStar | 管理面会话或令牌、目标资源和动作 | 通过通用代理、控制台或 SSH 绕过管理面权限检查 |
| PolarStar 内部 | 用户、角色、scope、资源 owner、公开及定向共享策略、操作者审计 | 将这些权限复制到节点账号或资源权限中 |
| PolarStar → LightStar | 目标节点的 Admin Token、执行参数、资源标识、请求关联 ID | 透传用户 Token、Cookie、角色、授权范围或用管理面用户名指定节点 owner |
| LightStar → PolarStar | UUID、名称、状态、错误等执行结果 | 用节点同名账号、节点 owner 或公开标记给管理面用户自动授权 |

管理面在调用节点**之前**检查动作、目标节点和对象归属。聚合读还要按管理面策略
逐项过滤结果。缺少归属映射的资源应先由管理面管理员认领，普通用户不能靠名字匹配
取得权限。缺少或失效的 Admin Token 应停止该节点调用，禁止回退到调用者凭据。

假设 `run-42` 的所有者 Alice 把部署只读共享给普通用户 Bob。PolarStar 允许 Bob 查看部署状态，
在管理面拒绝 Bob 的删除请求，节点收不到这次删除。Alice 删除部署时，管理面记录
Alice 和目标 UUID，再用各目标节点的 Admin Token 执行。节点审计记录本地凭据，
两端可用请求 ID 关联日志。LightStar 无需建立 Alice 或 Bob 账号。

### 认证数据与凭据

| 数据 | 保存方式及作用 |
| --- | --- |
| 账号、会话和授权 | `auth.json` 保存账号、角色、密码哈希及认证版本，`session.json` 保存会话，`permission.json` 保存路由规则。[令牌库](../pkg/service/tokens.go)在 `tokens.json` 按令牌哈希查找 owner、scope 和有效期 |
| 节点调用凭据 | 管理面需代表用户向节点发起请求，在 `cluster/nodes.json` 中加密保存各节点的 Admin Token。现有格式还可存旧协议密码。与 `cluster/openlan.enc` 一起依赖 `cluster/cluster.key` |
| [部署密钥](../pkg/service/secret.go) | 节点 `secrets.json` 按名称保存公钥元信息及可选的加密私钥，依赖 `secret.key`。项目和自动化仓库通过 `auth.secretRef` 引用 |
| [Agent 认证](../pkg/service/catalog_auth.go) | `catalog.json` 与 `catalog.key` 成对管理。管理面按部署所有者取默认认证快照，通过节点创建请求下发，空快照也明确传递，避免回退到其他账号的凭据 |
| [审计](../pkg/service/history.go) | `history.json` 保存操作记录，内存列表最多 20,000 条。管理面和远端节点各记录本端观察到的调用 |
| [邮件告警](../pkg/alert/manager.go) | 管理面 `cluster/alerts/settings.json` 保存 SMTP 发送配置，`history.json` 保存投递历史，`users.json` 按用户名保存个人接收邮箱与订阅事件；SMTP 密码由 `alert.key` 以 AES-GCM 加密。全局配置与个人接收配置分离 |

部署密钥、客户机 SSH 公钥及 Agent 认证是客户机初始化的输入，只用于相应的
工作负载。它们不授予 PolarStar 或 LightStar API 权限。

### 资源归属

管理面用 `ClusterOwnerRecord` 表达资源与 PolarStar 账号的关联。`uuid` 是历史字段名，
实例使用真实 UUID，模板、镜像、密钥、网络和数据存储通常使用资源名。缺少 `kind`
的旧记录按实例处理。共享 VXLAN 使用管理面标识 `PolarStar` 作为 `node`。
更改管理面归属或可见性只需更新管理面的相应记录。
定义和部署直接保存各自的策略，资源归属表负责实例等独立资源。

**工作区中的共享功能**将 `public` 和单个 `sharedTo` 作为两种互斥的附加可见性。
定义和部署各自持有访问设置，单独改变可见性不会递增参数版本。公开参数允许具备
部署权限的其他用户复制参数或创建自己的部署，定向共享只增加读权限。共享部署不会连带授权
来源参数、成员控制台或引导日志。细则见[资源可见性](visibility.md)。

部署参数和快照可能暴露仓库地址、启动命令等内容。凭据应使用引用，避免把私钥或
令牌写入可共享字段。引导时私钥可能进入 seed ISO 和客户机，备份也需按凭据保护。

### 身份隔离与升级

独立 PolarStar 和 LightStar 分别以各自的 `-conf` 为身份目录。
[内嵌模式](../pkg/service/embedded_manager.go)下，LightStar 仍使用 `<conf>`，
PolarStar 使用 `<conf>/cluster/manager`。两个目录分别保存 `auth.json`、`session.json`、
`tokens.json`、`history.json`、`catalog.json` 和 `catalog.key`。原有节点注册表、部署、
网络及归属记录继续保存在 `<conf>/cluster`。同进程仍共享任务引擎。

1. **建立管理员账号**。节点和管理面可以分别预置 `auth.json`。首次启动时，缺少该文件的服务只创建一个
   `admin`，初始随机密码不输出、不保存明文。用下列命令设置登录密码，认证文件会自动重载。
   已有账号会继续使用，损坏的认证文件会使启动失败。
2. **核对旧账号**。旧共享库留在节点端。管理面重新建立账号、令牌和 Agent 认证。
   按原归属和共享记录核实用户名后再分配账号，避免新用户接管同名旧资源。
   节点端另行撤销不再需要的旧账号、令牌和会话。
3. **更新节点凭据**。在每台 LightStar 上签发带 `admin` scope 的令牌，按节点登记。
   [管理面校验](../pkg/http/api/cluster_token.go)调用目标节点的 `GET /api/v1/token/self`。
   仅缓存成功结果，最长一分钟，地址、令牌或 TLS 客户端变化后重新验证。
   节点仍逐次校验撤销和有效期。旧 Basic 记录保留供替换，`node-service` 单独使用无法通过校验。
4. **核实存量资源**。优先读取管理面归属表。缺少实例映射时，只接受管理面中归属一致的
   `ready` 成员与 `(node, UUID)` 的匹配。其余未认领资源默认为管理面 `admin` 私有。
   节点上的历史 owner 不会被批量改写，需由节点管理员独立核查。

```bash
# 仅为需要初始化或重置的账号执行对应命令，按实际 -conf 调整路径
starctl passwd-reset --conf /etc/lightstar --generate
starctl passwd-reset --conf /etc/lightstar/cluster/manager --generate
starctl passwd-reset --conf /etc/polarstar --generate
```

[部署创建](../pkg/http/api/cluster_environment.go)只把工作负载参数发给节点。
节点将联邦环境与实例元数据记在本地 `admin` 名下，忽略旧管理面带来的访问策略。
[日志与引导状态](../pkg/http/api/cluster_environment_guest.go)核对节点、UUID、实例名和环境标签。
删除和失败补偿核对环境名、成员 UUID、实例名及适用的网段分配 ID，向节点附带
`instance` 参数。节点删除前再次校验记录和实际客户机，拒绝删除同名替代实例。

## 6. 写入顺序与状态判读

[部署编排](../pkg/http/api/cluster_environment.go)对客户端异步执行，对单个节点同步
请求创建。下图展示成功路径。网络资源和各成员分步提交，任意一次远程调用都可能中断。

```mermaid
sequenceDiagram
    participant C as 用户或 CI
    participant P as PolarStar
    participant S as 管理面存储
    participant L as 目标 LightStar
    participant V as libvirt 与客户机
    C->>P: 提交部署请求
    P->>P: 授权、解析参数、选择节点
    P->>S: 预留地址或 VNI，写入任务和 creating 记录
    P-->>C: 202，返回 taskId
    opt 部署有私网
        P->>L: 在参与节点创建网段
        L-->>P: 确认分配 ID 和 VNI
    end
    loop 逐个成员
        P->>L: POST /api/v1/node/automation/environments
        L->>V: 准备磁盘、seed，定义并启动域
        L->>L: 保存实例元数据与节点环境
        L-->>P: 返回节点环境、UUID 和接入信息
        P->>S: 回填成员、登记归属、更新进度
    end
    P->>S: 部署 ready，任务 done
    C->>P: 查询部署详情或成员日志
    P->>L: 核验成员，读取引导状态
    P-->>C: 返回当前观察结果
```

| 层次 | 典型状态 | 该状态可以回答的问题 |
| --- | --- | --- |
| 管理面或节点任务 | `pending` → `running` → `done` / `failed` | 后台操作是否完成。管理面查询 `/api/v1/cluster/tasks/{id}`，节点查询 `/api/v1/task/{id}` |
| 部署持久化记录 | `creating`、`ready`、`failed`、`partial`、`degraded` | 资源是否创建完成，是否存在清理失败或成员被删除。经管理面单独删除已就绪成员，可使该成员变为 `deleted`、部署变为 `degraded` |
| 部署列表和详情的 `state` | `running`、`shutoff`、`paused`、`mixed`、`unknown` 等 | 创建完成后按节点读取实例状态。已知状态不一致时为 `mixed`，任一成员无法核实时为 `unknown`。创建中、失败、降级等状态优先保留 |
| 部署详情的 `bootstrap.state` | `pending`、`running`、`unknown`、`failed`、`done` | 在响应副本上汇总成员引导阶段。读取失败或阶段不完整不能推断成功 |
| [实例状态](../pkg/http/api/v1_status.go) | `ready=true` | 域运行中、发现 IP 且 SSH TCP 可达。登录凭据和业务服务仍需验证 |
| 业务结果 | 由 CI 或测试框架记录 | 测试是否通过、是否发布 |

以 `run-42` 为例，`GET /api/v1/cluster/deployments` 和部署详情都可能显示 `running`，
同时[引导状态](../pkg/http/api/cluster_environment_bootstrap.go)显示 `failed`。
这表示虚拟机都在运行，但某个成员的客户机脚本失败。此时先查
`GET /api/v1/cluster/envs/lab/deployments/run-42/log?member=db`。
多成员部署必须指定成员。引导失败保留客户机，并且不触发重新创建。

[任务存储](../pkg/task/task.go)按创建时间最多写入最近 1,000 条记录，终态任务
可以删除。任务 ID 仍可作为已保存的网段分配标识。节点的[事件总线](../pkg/event/event.go)
默认在内存中保留 1,024 条事件。事件水位、幂等缓存、指标和端口转发都会受重启影响，
重连应重新查询资源。需要跨删除保留诊断材料时，先[创建证据包](../pkg/http/api/v1_bundle.go)。

## 7. 过期、删除与故障恢复

### 一份资源由谁回收

创建时 `ttl` 和 `expiresAt` 互斥，以解析后的 RFC3339 `expiresAt` 判断到期。
[时间规则](../pkg/schema/ttl.go)区分独立实例和项目环境。

| 资源 | 到期时间的权威字段 | 回收入口 |
| --- | --- | --- |
| 单独创建的节点实例 | `InstanceMeta.expiresAt`，省略时无期限，相对 TTL 最长 30 天 | [节点回收器](../pkg/http/api/v1_instance_reclaim.go) |
| 直连节点创建的环境 | `Environment.expiresAt`，默认及最长 365 天 | 节点回收环境及其客户机 |
| 管理面项目部署 | `ClusterEnvironmentRecord.expiresAt`，默认及最长 365 天 | [管理面到期任务](../pkg/http/api/cluster_environment_janitor.go)逐台关机，保留部署和资源。下发给节点的成员清空 TTL 和到期时间 |

环境续期必须延后当前到期时间。回收前重新检查环境到期时间，避免清理已续期的部署。
[独立 PolarStar](../cmd/polarstar/main.go)启动部署到期扫描，
[LightStar](../cmd/lightstar/main.go)只启动节点回收器。两者的 `-janitor` 默认
30 秒，设为 0 时关闭。**内嵌管理面当前没有启动部署到期扫描**，到期后不会自动关机。

到期时管理面在部署锁内复核有效期，核对实例归属、UUID、名称和环境标签后发送正常关机请求。
后续扫描确认关机并写入 `expiryStopped`。续期会清除此标记，虚拟机需要手动开机。

手动删除部署时，先核对部署、任务、成员 UUID 和网段分配，
再请求删除节点环境和客户机，清理私网或释放共享网络地址，最后移除管理面记录。
节点不可达或网段清理失败时需保留记录排查。仅删除环境参数不会触发这条路径。

### 失败和重启

| 情况 | 实现行为 | 排查或恢复 |
| --- | --- | --- |
| 部分成员创建失败 | 尝试清理已创建成员，网络相关清理报错时可进入 `partial` | 先核对节点环境、实际域和网段。只有 `failed` 可用创建重试，重试生成新的 `ct-` 任务并重新检查分配 |
| 进程启动时发现未完成任务 | `pending` / `running` 改为 `failed`，`errorCode=interrupted` | 任务记录不会自动续跑。重试前核实远端执行结果 |
| 加载处于 `creating` / `deleting` 的部署 | 默认改为 `failed`。若 `networks[]` 非空则改为 `partial`，处于 `creating` 的成员改为 `unknown` | 只设置 `sharedNetwork` 的部署不满足上述私网条件，也要查共享网络地址分配 |
| 加载处于 `creating` / `deleting` 的共享网络 | 改为 `partial` 并记录中断原因 | 对照管理面网络 ID、VNI、各节点 `host.json` 和实际网段，确认后再清理或重建 |

### 并发保护

| 数据或操作 | 保护范围 | 发生冲突时 |
| --- | --- | --- |
| PolarStar 参数与部署 | 参数名和部署名分别占用。写入前核对已授权记录的身份与版本 | 同名重建、旧参数编辑或与删除重叠的续期返回 HTTP 409 |
| 归属与可见性 | 同一资源的 `owner`、`public`、`sharedTo` 按一个版本提交 | 旧授权快照不能覆盖新的归属或分享对象 |
| LightStar 环境与虚机 | 环境名、虚机名和已解析的 UUID。创建任务保留名字直到元数据落盘或失败清理结束 | 同一资源的冲突操作返回 409。回收前重新核对版本与到期时间，跳过已变化的记录 |
| 网络与卷 | 托管网络、节点网络和实际卷路径分别占用。IP 分配表在存储写锁内更新 | 拒绝并发修改同一目标。写入失败恢复原分配表 |

`version` 标识一次保存的快照。`revision` 表示参数内容的修订号，单独调整可见性
只更换快照版本。读取和写入时复制嵌套的标签、成员、地址、网络和节点事实，
避免调用方通过共享引用改动存储。旧记录加载时补齐缺失的版本，下次保存时写入文件。

操作占用仅在当前进程内有效。不同资源可分别取得占用，保存同一 JSON 文件和检查
跨资源磁盘引用仍会串行执行。托管 VXLAN 的归属写入失败时会尝试恢复网络文件，
进程中断或恢复写入本身失败时仍需核对两份文件。可运行
[并发回归脚本](../tests/scenarios/concurrency.sh) 复核这些行为。

### 持久化边界与备份

服务在进程内加锁，多数元数据通过[临时文件加重命名](../pkg/service/credentials.go)
替换单个 JSON 文件。多个文件、节点 HTTP 请求及 libvirt 变更之间没有共同事务。
每个配置目录只应由一个进程写入。LightStar 启动两秒一次的 `Service.Loop`，
独立 PolarStar 依赖各写路径主动保存，不能依赖该定时刷新。

[共享网络更新](../pkg/service/cluster_network.go)在写锁内修改独立副本，将新记录纳入
本次原子保存。写入失败时恢复内存原值。成功返回后立即重载即可读到最新的网段和
网络状态。旧版本遗留的 `creating` 或 `deleting` 仍按中断处理，重载为 `partial` 后
需要对照各节点网段判断实际进度。

备份前应暂停相关写入，按同一时间点保存管理面与各节点的配置目录、密钥、节点身份、
libvirt 定义和数据存储，另行保存自定义证据包目录。恢复后先核对 `nodeId` 和注册名，
再用 `(node, UUID)` 对照成员和资源归属，最后核对 VNI、分配 ID、磁盘路径及过期记录。
管理面备份不能单独还原客户机磁盘。

## 8. 设计约束与验证

| 约束 | 可复核的测试或验收方式 |
| --- | --- |
| 保存参数不创建机器，同名重建不接管旧部署 | [定义生命周期、放置与副本测试](../pkg/http/api/cluster_environment_definition_test.go) |
| 私网分配、共享地址和删除互不干扰 | [私网生命周期](../pkg/http/api/cluster_topology_test.go)、[共享网络](../pkg/http/api/cluster_network_test.go)、[节点网段归属](../pkg/network/topology_test.go) |
| 创建完成与成员引导结果分别判断 | [成员检查与引导汇总](../pkg/http/api/cluster_environment_guest_test.go) |
| 续期不被旧回收任务误删，重启能识别中断 | [部署 TTL](../pkg/http/api/cluster_environment_ttl_test.go)、[部署重载](../pkg/service/cluster_environment_test.go)、[任务重载](../pkg/task/task_test.go) |
| 内嵌模式凭据互不通用 | [同名管理员、跨端登录和重载](../pkg/http/embedded_manager_test.go) |
| 管理面权限留在本端，节点凭据独立校验 | [节点令牌与轮换](../pkg/http/api/cluster_token_test.go)、[资源归属和代理](../pkg/http/api/cluster_owner_test.go)、[联邦环境创建与删除](../pkg/http/api/node_automation_test.go) |
| 网络更新成功可立即重载，失败恢复原值 | [共享网络存储测试](../pkg/service/cluster_network_test.go) |
