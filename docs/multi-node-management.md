# LightStar 多节点统一管理设计（PolarStar 中心化管理面 + 单节点自治）

> 语言：本文档仅有简体中文版本。
> 本文保留多节点管理的分阶段设计，部分能力仍属于规划。当前实现见[架构说明](architecture.md)和[数据模型设计](data-model.md)。
> **权限边界已更新**　PolarStar 负责用户授权，仅使用每台 LightStar 的 Admin Token 管理节点。用户身份与授权规则留在管理面。调用链见[权限设计](api-permissions.md#7-双层授权与代理模型)。
> 基线：LightStar 2.1.0（`VERSION`），2026-12-12。
> 范围：在**单个节点保持完整自治**的前提下，设计多个 LightStar 节点的统一注册、统一视图、统一入口、统一创建与放置、跨节点任务与事件；管理面由**中心化组件 PolarStar** 承担（默认独立部署；小规模/单机验证可用 LightStar 的内嵌管理面 同进程形态）。
> 关联：[架构说明](architecture.md) §1/§6/§8、[多节点自动化与拓扑环境](automation-multi-node.md)、[AI 原生测试与交付架构](ai-native-test-delivery.md)、[产品路线图](product-roadmap.md)、[容器与迁移指南](../docker/README.zh-CN.md)。

<!-- TOC -->
## 目录

- [0. 结论摘要（一页纸）](#0-结论摘要一页纸)
- [1. 现状：单节点边界与缺口](#1-现状单节点边界与缺口)
- [2. 目标与非目标](#2-目标与非目标)
- [3. 设计原则](#3-设计原则)
- [4. 总体架构](#4-总体架构)
- [5. 节点模型与注册表](#5-节点模型与注册表)
- [6. 统一管理面 API](#6-统一管理面-api)
- [7. 统一创建与放置](#7-统一创建与放置)
- [8. 单节点自治：承诺与验收](#8-单节点自治承诺与验收)
- [9. 身份、权限与信任](#9-身份权限与信任)
- [10. 跨节点任务与事件](#10-跨节点任务与事件)
- [11. 可观测性、审计与运维](#11-可观测性审计与运维)
- [12. 部署形态与高可用](#12-部署形态与高可用)
- [13. 分阶段实施](#13-分阶段实施)
- [14. 风险与待决策项](#14-风险与待决策项)
- [15. 附录](#15-附录)
<!-- /TOC -->

## 0. 结论摘要（一页纸）

**一句话**：节点是完整的 LightStar；**管理面是一等公民的中心化组件 PolarStar**（独立进程/容器，默认独立部署），只做「节点注册表 + 聚合读 + 路由写 + 放置决策」，不进入节点本地的数据路径。节点不依赖管理面就能完成全部本地工作，管理面故障只损失跨节点能力。

**标识约定**：`P1–P3` 指**实施阶段**；`R1–R6` 指**设计原则**（见 §3）。

PolarStar 可独立运行，也可以由 LightStar 进程在另一端口提供。下文的 manager 指 PolarStar，node 指一个 LightStar 节点。

核心决策：

| # | 决策 | 要点 |
| --- | --- | --- |
| D1 | PolarStar 管理面，LightStar 节点自治 | 独立进程使用各自的配置目录。内嵌形态用 `-cluster:listen` 配置管理端口，独立身份目录见 §9 |
| D2 | 分别保存各自管理的数据 | 节点维护本机资源及节点环境，管理面维护注册、环境参数、部署、资源归属和分配记录 |
| D3 | 单写管理面 + 汇聚读，无共识、无共享库、无消息队列 | 跨节点一致性 = 短 TTL fan-out 读 + 显式 `partial`/`stale` + 幂等键 + 对账；不引入分布式事务与 Raft |
| D4 | 单项执行与跨节点编排 | 每次节点调用面向一个目标。跨节点部署按成员执行，失败时按已确认的资源清理 |
| D5 | 聚合读使用独立命名空间 | 新增 `/api/v1/cluster/*`；节点本地 `/api/v1/instance` 等语义不变；不保留旧的跨节点代理别名 |
| D6 | 两端权限隔离 | PolarStar 完成用户和资源授权，调用 LightStar 时只使用目标节点的 Admin Token。节点保留独立的本地权限 |
| D7 | 放置确定性可复现 | 硬约束过滤 + 整数打分 + `score → name → id` tie-break；创建前 `admission` 无副作用预检；`placements.json` 记录决策与容量预留 |
| D8 | 事件只是通知 | manager 作为每节点 SSE 订阅者，维护每节点水位与集群序号 `ce-<seq>`；不保证跨节点全序，丢失用 `stream.reset` 对账 |
| D9 | 失败不做隐式跨节点重放 | 创建开始后节点失联标记 `outcome:"unknown"`，不做跨节点回滚/重放；**admission 预检失败**（无副作用）可自动换候选（`admissionFallback` 默认 true） |
| D10 | TLS 校验是 P1 先行子项 | 现状 `InsecureSkipVerify: true`（`pkg/http/api/cluster.go:557`、`cmd/starctl/client.go:37`）必须改为默认校验；该修复独立于多节点功能，先于 P1 功能合入，生产禁止明文 HTTP 与节点 URL 环 |
| D11 | 明确非目标 | 跨节点热迁移、分布式存储、统一 libvirt 资源池、自研共识/多主、把节点网络合并为全局二层/三层、用 K8s 替代管理面。**受控 overlay 拓扑是唯一例外**：仅自动化拓扑环境按需创建，由 NetworkProvider 编排、P2/P3 分阶段交付（见[多节点自动化与拓扑环境](automation-multi-node.md)） |
| D12 | 只做增量扩展 | 新端点、新字段；节点本地路径保持不变；节点按**能力**而非版本号降级，滚动升级期间 N/N+1 共存 |

三个阶段：

| 阶段 | 主题 | 交付关键 | 回滚点 |
| --- | --- | --- | --- |
| **P1** | 统一只读 + 去密码 | PolarStar 可独立运行；节点注册表、事实接口、聚合读（partial）、service token；TLS 校验为先行子项；集群健康页 | 删除 `nodes.json`；吊销 service token；节点继续以单节点方式独立运行 |
| **P2** | 生命周期、身份隔离与统一创建 | 注册、心跳、维护、凭据轮换、管理面对象授权、放置和任务 | 暂停注册，恢复手工登记，保留两端身份隔离 |
| **P3** | 韧性与规模化 | PolarStar 只读副本 + 外部租约单写、`managerEpoch` fencing、备份恢复演练、滚动升级编排、mTLS/密钥轮换 | 关闭副本与租约，退回单 PolarStar |

## 1. 现状：单节点边界与缺口

### 1.1 现有能力（已实现）

| 能力 | 实现 | 边界 |
| --- | --- | --- |
| 单节点管理面 | Dashboard、`starctl` 与 `/api/*`、`/api/v1/*` 完整管理本节点的 VM、网络、存储、镜像、模板、环境、任务与证据 | 资源、用户与审计都属于本节点；任务、事件、指标与端口映射在进程内 |
| 本地身份与授权 | 节点有本地用户、令牌和会话 | 需保证管理面账号、会话和资源授权独立 |
| 节点事实 | `/api/hyper`、`/api/v1/health`、指标采样、诊断、日志与证据包 | 只描述本节点；没有跨节点的注册表、健康或聚合读 |
| 单节点客户端 | `starctl --url` 面向一个 LightStar 节点 | 一次只连接一个节点 |
| 审计 | 节点本地 `history.json` 记录写操作、认证与控制台 | 没有跨节点关联 ID |

节点本地的这些能力在引入管理面后保持不变，这也是 R1/R2（节点是唯一事实源、管理面可选）的前提。

### 1.2 结构性限制（设计必须正面解决）

1. **资源没有节点维度**：`schema.Instance` 无 node 字段，所有 handler 签名不带 node；实例归属只在节点本地判定。
2. **跨端归属耦合**。管理面要独立保存资源归属，防止两端同名账号自动获得权限。
3. **没有注册、心跳、版本与能力协商**：节点不可达是黑盒；升级、扩缩容、故障编排无从下手。
4. **没有跨节点数据面聚合**：任务、事件、指标、镜像/模板/环境/证据包都是进程内存或本地 JSON（`pkg/task`、`pkg/event`、`pkg/metrics`、`pkg/service`），逐个节点轮询会 N 倍放大远端负载且无一致性。
5. **WebSocket 与数据面是 manager 直连**：控制台直接 `net.Dial(node.Hostname:port)`，WebSSH 直接拨 guest IP；依赖 manager 到每个节点 guest 网络可达，普通 HTTP 代理无法承载升级/双工。
6. **传输安全默认不达标**：节点的 HTTP 客户端默认跳过 TLS 校验（`InsecureSkipVerify`）、允许明文 `http://`、代理无超时/熔断基准，必须先修复（D10）。

### 1.3 为什么不能继续在节点 API 上临时拼装

- **授权正确性**：在入口侧拼「放行清单 + 归属检查 + 响应过滤」需要三处同步修改，漏一处即越权或误拒。
- **表达力**：逐个节点轮询无法表达「一次查询多个节点」「跨节点按 UUID 定位」「按节点聚合统计」。
- **可运维性**：没有节点身份、健康、能力，无法做注册、排空、升级与故障降级。

结论：多节点管理需要新的中心化管理面（PolarStar）与新的信任模型，而不是在节点 API 上继续做代理。

### 1.4 迁移与兼容策略

- **不读取旧配置**：新管理面不从任何旧版远程节点配置（`zone.json`）导入节点或凭据；该文件已在 LightStar 中退役，不再被读取，可以删除。
- **2.0.1 节点**需要升级至具备令牌自查和联邦 API 的版本。历史 Basic 记录保留在注册表内，无法用于探测和代理。
- **标准接入**使用目标 LightStar 签发的 Admin Token。旧节点升级后需替换登记凭据。
- **节点本地 API 不变**：节点 `/api/*` 与 `/api/v1/*` 的路径与语义保持原样；管理面新增 `/api/v1/nodes/*` 与 `/api/v1/cluster/*`，不保留旧的跨节点代理别名。

## 2. 目标与非目标

### 2.1 目标

| # | 目标 | 可验收结果 |
| --- | --- | --- |
| G1 | **统一入口** | 用户通过管理面访问多个节点，管理面独立维护账号、令牌与审计 |
| G2 | **统一视图** | 实例/网络/存储/镜像/模板/环境/任务/事件/健康可跨节点列出，每项带 `node`，不可达节点显式 `partial` |
| G3 | **统一创建与放置** | 一条 API 在满足约束的节点上创建实例/环境，返回放置决策与集群任务 |
| G4 | **统一运维** | 节点登记/注册、健康、排空、维护、升级窗口、摘除、凭据轮换可编排 |
| G5 | **身份隔离** | 每个节点使用独立、可撤销的 Admin Token。用户归属与审计保留在管理面 |
| G6 | **自治不退化** | manager 全挂时，节点本地 UI/API/CLI/VM/任务/事件/portmap/证据全部正常 |

### 2.2 非目标（明确不做）

- 跨节点热迁移、跨节点内存/磁盘迁移、跨节点统一卷（分布式存储）。
- 把多节点合并成一个 libvirt 资源池；manager 不直接连接任何节点的 libvirt。
- 自研 Raft/Paxos、manager 多主、跨节点分布式事务、共享数据库/消息队列。
- 用 K8s/KubeVirt 替代 LightStar 管理面；把各节点网络平面合并成全局二层/三层，或任意跨节点网络互联。**例外**：自动化测试拓扑环境所需的受控 overlay 段（默认 VXLAN mesh：每环境 VNI + 每节点 bridge + 单播全互联 + 静态 IPAM）由 manager 经 NetworkProvider 编排，Phase C 起分阶段交付；不做全局网络合并，也不让 manager 进入数据面。见[多节点自动化与拓扑环境设计](automation-multi-node.md)。
- 跨节点全局最优调度（放置是「满足约束的确定性选择」，不是全局优化器）。
- 多租户隔离与配额：本设计只在节点模型预留 `tenant` 标签（展示/放置过滤，不构成鉴权边界），与产品路线图 Phase 2 的多租户/配额/LDAP/OIDC 不是同一交付。

## 3. 设计原则

| 原则 | 含义 | 如何强制 |
| --- | --- | --- |
| **R1 节点是唯一事实源** | 资源状态只由节点写入；manager 不复制权威数据 | manager 无 libvirt/存储访问；架构评审拒绝任何 manager 写节点状态文件的路径 |
| **R2 管理面可选** | 节点无需管理面即可启动、登录、管理 VM | 本地账号和本地操作不依赖管理面在线 |
| **R3 单写 + 幂等 + 对账** | 集群元数据单写者；写操作带幂等键；状态以节点为准定期对账 | 无共识协议；manager 重启后对 `ct-` 任务与放置账本向节点对账 |
| **R4 显式降级** | 不完整结果必须标记 `partial`/`stale`，绝不伪装成完整 | 聚合响应携带每节点错误与新鲜度；文档与 SDK 固定该契约 |
| **R5 授权隔离** | 管理面检查动作、对象和可见性，节点检查本地凭据与执行条件 | 只传执行参数和关联标识，不同步管理面用户或权限 |
| **R6 增量扩展** | 只加不改；按能力降级；N/N+1 节点共存 | 节点本地路径不变；能力存在性判定而非版本号比较 |

## 4. 总体架构

### 4.1 角色与职责

| 角色 | 职责 | 明确不负责 |
| --- | --- | --- |
| **node（节点）** | 本地 libvirt/存储/网络/镜像/模板/环境/任务/事件/证据/审计；本地用户与破窗管理；节点事实采集；本地账号与节点凭据校验 | 不感知其他节点；不依赖 manager 运行 |
| **manager（管理面）** | PolarStar 负责注册、聚合、用户授权、代理、放置、部署、任务和管理面审计 | 通过节点 API 工作，无需直接操作 libvirt 或节点数据文件 |
| **client** | Dashboard、`starctl`、Python SDK、AI Agent/CI | — |

### 4.2 逻辑架构

```mermaid
flowchart TB
    Client["Dashboard · CLI · SDK · CI"] -->|管理面用户凭据| Auth
    subgraph manager["PolarStar · 10011"]
        Auth["校验动作、目标与资源归属"]
        Read["聚合读取与可见性过滤"]
        Write["节点路由、放置与任务"]
        Registry[("注册表与节点凭据")]
        Auth --> Read
        Auth --> Write
        Registry --> Calls["按目标节点构造请求"]
        Read --> Calls
        Write --> Calls
    end
    Calls -->|A 的 Admin Token| A["节点 A · LightStar"]
    Calls -->|B 的 Admin Token| B["节点 B · LightStar"]
    Direct["节点本地用户"] -.->|本机账号或令牌| B
    A --> AH["宿主机 A<br/>libvirt、存储与本机状态"]
    B --> BH["宿主机 B<br/>libvirt、存储与本机状态"]
    classDef managerApi fill:#e2edff,stroke:#3668ac,color:#163665
    classDef nodeApi fill:#dcf5ee,stroke:#218578,color:#104b42
    classDef plain fill:#f1f5f9,stroke:#8294aa,color:#20334a
    style manager fill:#f3f7ff,stroke:#91abd1,color:#163665
    class Client,Direct,AH,BH plain
    class Auth,Read,Write,Calls,Registry managerApi
    class A,B nodeApi
```

**图 1 多节点统一管理**　调用方通过 PolarStar 访问集群。管理面负责鉴权与编排，节点执行本机操作。虚线表示独立的节点直连路径。

### 4.3 三条数据路径

| 路径 | 方向 | 机制 | 一致性 |
| --- | --- | --- | --- |
| **路由写** | client → manager → 单个 node | 管理面校验用户与对象，使用目标节点 Admin Token 请求执行，记录审计 | 单节点执行 |
| **聚合读** | manager → 多个 node | 进程内/HTTP fan-out，每节点独立超时，短 TTL 缓存，`partial`/`stale` 显式 | 最终一致；允许缺节点 |
| **后台采集** | manager ↔ node | P1：manager 主动 probe（pull）。P2：节点可选心跳（push，尽力而为）；manager 每节点一条 SSE 订阅 | 派生数据，可重建 |

要点：

- 管理面通过公开的节点 API 调用远端，真实用户留在管理面的审计记录中。
- 同进程对 `localhost` 的部分操作走进程内调用。这是内嵌模式的兼容路径，项目部署仍需选择已注册节点。
- 客户机之间的业务流量通过宿主网络。管理面可代理控制台、WebSSH 以及资源上传下载。

### 4.4 部署形态

| 形态 | 组成 | 适用 | 说明 |
| --- | --- | --- | --- |
| **A 同进程（co-located）** | LightStar 通过 `-cluster:listen` 开启管理面 | 单机验证 | 同进程，管理面身份文件位于 `<conf>/cluster/manager/`，独立于节点账号和凭据 |
| **B PolarStar 独立部署（默认）** | 独立进程/容器 **PolarStar**，独立二进制/镜像、独立发布，不启用 libvirt、存储与网络子系统 | 生产默认 | 节点完全不受管理面存亡影响；PolarStar 可快速重建/滚动升级/独立替换 |
| **C PolarStar 与专用管理主机合并** | PolarStar 与一台仅管理、不承载客户的 LightStar 主机同机部署 | 预算有限、想复用现有安装 | 等价 B；仍单点，需注意资源隔离 |

实际运行方式见[管理面与节点的职责](architecture.md#11-管理面与节点的职责)。独立 PolarStar 默认使用 `/etc/polarstar`。内嵌模式共用节点配置根目录，管理面记录位于 `<conf>/cluster/`。不同进程禁止共用可写配置目录。

### 4.5 为什么中心化组件不破坏节点自治

PolarStar 是中心化的，但它被刻意排除在数据面之外，所以节点自治不依赖它的可用性：

1. **本机资源由节点管理**。独立管理面暂时离线时，节点仍持有 VM、磁盘、本地网络、节点任务和证据。
2. **本地入口不经过 PolarStar**：节点的 Dashboard/API/CLI 直连本地进程，节点可以脱管独立运行（A1/A2）。
3. **管理面访问可撤销**。每个节点签发独立的 Admin Token。撤销令牌后，节点拒绝后续操作。
4. **PolarStar 可重建**：注册表、放置账本、事件水位都是可备份或可重建的集群元数据/派生数据；节点不因 PolarStar 丢失而失联（A7）。
5. **收敛的只是集群级写**：注册、授权、放置是低频、KB 级的单写操作，适合集中；节点本地的高频写仍在本地完成。这也是单 PolarStar 在数十节点规模足够的原因（§12）。

结论：**集中管理面，分散数据面**——中心化组件与节点自治并不矛盾。

## 5. 节点模型与注册表

### 5.1 Node 资源

注册表只保存可写配置与最近一次探测结果；派生字段（`hostname/schema/port`）不落盘。

```jsonc
// GET /api/v1/nodes/node-a（manager）
{
  "name": "node-a",                       // 主键、不可变；DNS label 形式
  "id": "nid-4c1f9a",                     // 节点自报稳定身份，用于发现重装/冒名；首次探测回填
  "url": "https://10.0.0.11:10010",
  "role": "node",                         // node | manager | both（与 -role 同词表）
  "legacy": false,                        // 2.0.1 老节点兼容属性（不是 status.state）
  "tenant": "team-ai",                    // 标签/展示/放置过滤，不是鉴权边界
  "labels": { "site": "sh-a", "gpu": "false", "nested": "true" },
  "capacity":  { "cpu": 32, "memMiB": 131072, "diskGiB": 2000 },  // 申报容量，advisory
  "reserved":  { "cpu": 2, "memMiB": 4096 },                       // 系统保留，放置时扣减
  "auth": {                                // 不再保存用户名/密码
    "type": "service_token",               // 目标节点的管理员 Bearer Token
    "tokenId": "tok-8f2c",
    "secret": "***",                       // 只写不回显
    "scopes": ["admin"]
  },
  "status": {
    "state": "ready",                      // pending|joining|ready|degraded|unreachable|draining|maintenance|quarantined|removed
    "maintenance": false,
    "drain": false,
    "lastSeenAt": "2026-12-12T13:40:02+08:00",
    "consecutiveFailures": 0,
    "message": ""
  },
  "version": { "version": "2.1.0", "commit": "abc123", "apiVersion": "1" },
  "capabilities": ["identity", "facts", "admission", "events.sse", "events.resume",
                   "diagnostics", "logs", "bundle", "idempotency", "batch"],
  "createdAt": "2026-12-12T13:39:50+08:00",
  "updatedAt": "2026-12-12T13:40:02+08:00"
}
```

- `name` 不可变；`id` 只用于检测重装/冒名（重装后变化 → `identityChanged:true`，需管理员确认）。
- `auth.secret` 与现有 `secrets.json` 同级保护：0600 + manager 本地密钥加密；列表/详情永不回显，写操作只进不出。
- `status/version/capabilities` 是探测结果，不落盘；列表接口只返回最近一次探测值，保证响应时间与节点数无关。
- 注册表字段采用扁平结构。`authType=service_token` 对应节点签发的 Admin Token。旧式 `legacy_basic` 记录仅用于升级识别，管理面不再发送节点用户名和密码。

### 5.2 能力协商

manager 每次探测读取节点 `GET /api/v1/node/identity` 的 `capabilities[]`，按**能力存在性**降级，不比较版本号：

| 缺失能力 | 降级行为 |
| --- | --- |
| `facts` | 该节点不进放置候选；聚合读回退为节点本地列表 + TTL；`/nodes/{node}/facts` 返回 `503 capability_missing` |
| `admission` | 该节点 `placementEligible:false`，只参与读与透传写 |
| `events.sse` | 不订阅该节点事件；集群事件 `metadata.partial:true` |
| `identity` | 探测返回 404 时标为旧节点，需升级后重新探测 |

历史 `legacy_basic` 节点会显示 `legacy` 状态。更新节点令牌后可重新探测。

### 5.3 节点状态机

状态转移由「状态表 + 显式动作」定义，不画路径图，避免图与表漂移；任何状态都可由 admin 二次确认后进入 `quarantined` 或 `removed(force)`。

| 状态 | 含义 | 参与放置 | 聚合读 |
| --- | --- | --- | --- |
| `pending` / `joining` | 已登记/已注册，等待身份与首心跳校验 | 否 | 不参与 |
| `ready` | 探测新鲜，可承载资源 | 是 | 正常 |
| `degraded` | 探测过期但在宽限期 | 默认否（可配置） | `stale` + 最后成功时间 |
| `unreachable` | 连续探测失败 | 否 | `partial` + 错误；**不自动摘除** |
| `draining` | 停止新放置，既有资源继续 | 否 | 正常 |
| `maintenance` | drain + 禁止写（除生命周期） | 否 | `stale` |
| `quarantined` | 安全隔离：断开代理/放置，保留数据取证 | 否 | `partial` + `untrusted:true` |
| `removed` | 已摘除；节点身份与 `nodeJoinEpoch` 作废 | 否 | 不参与 |

> `legacy:true` 用于识别旧协议节点。该类节点需升级并登记 Admin Token 才能恢复管理。

**不变式**：状态只由管理面写；重复请求必须幂等（返回同一 generation）；`unreachable` 绝不触发自动删除或自动重建；`maintenance` 下仅允许生命周期写（probe/drain/undrain/remove/rotate），资源写一律以明确错误拒绝。

**2026-12-13 落地**：manager 侧生命周期动作已实现——`POST /api/v1/nodes/{node}/drain|undrain|maintenance|quarantine|release`，标志持久化在 `nodes.json`，探测只刷新基础状态、不覆盖生命周期状态。

- `drain` 目前只改管理面状态（聚合读与普通写继续；新放置联动属 P2，尚无实际放置影响）。
- `maintenance`：聚合读继续；通用代理与 typed 写只允许 `GET/HEAD`，写返回 409 `node_maintenance`；生命周期动作本身仍可用。
- `quarantined`：通用代理与 typed 写全部拒绝（409 `node_quarantined`），聚合读把该节点记为 `node_quarantined` 并使结果 `partial`；解除用 `/release`。
- `disabled`：跳过探测与聚合读（沿用此前实现）；`legacy` 节点的只读限制见 §5.2。

### 5.4 持久化与迁移

下表包含规划文件。实际文件与密钥以[数据模型设计](data-model.md#2-polarstar-管理面)为准。独立 PolarStar 的管理面状态目录默认是 `/etc/polarstar/cluster/`，内嵌模式为 `<conf>/cluster/`。

| 文件 | 内容 | 可重建 |
| --- | --- | --- |
| `nodes.json`、`cluster.key` | 注册信息和使用本地密钥加密的节点凭据 | 成对备份，丢失凭据需重新登记 |
| `placements.json` | 放置账本与容量预留（TTL） | 是（按节点事实对账） |
| `<conf>/tasks.json` | 集群任务 `ct-` | 需备份，节点任务不能还原完整部署过程 |
| `events.json` | 每节点事件水位 | 是（重新订阅，丢失时 `stream.reset`） |
| `join-tokens.json` | 一次性 join token（仅存哈希 + TTL） | 是（重新签发） |

节点侧新增状态（均位于节点 `<conf>`，随节点备份）：

| 文件 | 内容 | 权限/加密 | 可重建 | 损坏处置 |
| --- | --- | --- | --- | --- |
| `node-id` | 节点稳定身份；启动时以 `Cluster.Load local node id <id>` 写入日志 | 0600 | 删除/重装后视为新节点 | 重新注册（`nodeJoinEpoch` 递增） |
| `<conf>/tokens.json` | 节点签发的令牌哈希及元信息 | 0600 | 由节点重新签发 | 轮换并更新管理面注册表 |
| `manager-epoch.json` | 已见最大 `managerEpoch`（fencing） | 0600 | **否**（回退破坏 fencing） | 本地 `allow-epoch-reset` + 强审计 |

- **不导入旧配置**：管理面不从旧版远程节点配置（`zone.json`）导入节点或凭据，启动时也不读取该文件；注册表只由管理员登记（或 P2 自助注册）产生。
- **升级旧节点**。先升级 LightStar，再通过管理面更新该节点的管理员令牌。

## 6. 统一管理面 API

### 6.1 命名空间

| 命名空间 | 侧 | 语义 | 与现状关系 |
| --- | --- | --- | --- |
| `/api/v1/node/*` | 节点 | 节点自我描述与联邦面：`identity`、`facts`、`admission`、`heartbeat`、`register` | 新增 |
| `/api/v1/nodes/*` | manager | 节点注册表 CRUD、状态动作、facts、透传代理 | 新增 |
| `/api/v1/cluster/*` | manager | 聚合读、统一创建、集群任务/事件/健康/审计、join token | 新增；不改节点本地端点 |
| `/api/*`、`/api/v1/*`（其余） | 节点 | 节点本地资源语义，路径与行为不变 | 不变 |

### 6.2 节点事实

节点自己采集事实（manager 只搬运并加探测元数据），避免两套口径：

```jsonc
// 节点侧 GET /api/v1/node/facts?include=catalog,secrets,network
// manager 侧 GET /api/v1/nodes/node-a/facts 在节点响应上增加 fetchedAt/ageMs/transport
{
  "node": "node-a",
  "schema": "lightstar.node-facts/1",
  "collectedAt": "2026-12-12T13:40:01+08:00",
  "fetchedAt": "2026-12-12T13:40:01.180+08:00",
  "ageMs": 180,
  "transport": "http",                     // http | local
  "version": { "version": "2.1.0", "commit": "abc123", "apiVersion": "1" },
  "capabilities": ["identity", "facts", "admission", "events.sse"],
  "cpu":     { "arch": "x86_64", "model": "Xeon 6338", "sockets": 2, "cores": 32, "threads": 64,
               "load1": 3.2, "load5": 2.8, "utilPercent": 21.5 },
  "memory":  { "totalMiB": 131072, "freeMiB": 96200, "availableMiB": 101400, "usedPercent": 22.7 },
  "storage": [ { "name": "datastore@01", "path": "/lightstar/datastore/01",
                 "totalGiB": 2000, "freeGiB": 812, "poolState": "running" } ],
  "network": { "nics": [ { "name": "eth0", "speedMbps": 10000, "rxBps": 1200000, "txBps": 810000 } ],
               "bridges": [ { "name": "virbr0", "type": "nat", "active": 3 } ] },
  "instances": { "total": 12, "running": 9, "shutoff": 2, "other": 1,
                 "allocCpu": 24, "allocMemMiB": 49152 },
  "status":  { "state": "ready", "maintenance": false, "drain": false },
  "labels":  { "site": "sh-a" },
  "catalog": { // 仅 include=catalog
    "images": ["ubuntu-24.04.qcow2"], "templates": ["ubuntu-24.04"],
    "imageArch": {"ubuntu-24.04.qcow2": "x86_64"}, "templateArch": {"ubuntu-24.04": "x86_64"}
  },
  "secrets": ["deploy-key-ai"]                                                    // 仅名字
}
```

- 查询参数：`include=`（`catalog,secrets,network`，默认不含大块）、`fresh=true` 绕过缓存、`timeoutMs`。
- 新鲜度：基础事实 TTL 10s、实例仍为 2s；`catalog`/`network`/`secrets` 可选块按请求采集、不缓存。节点响应带 `collectedAt`，manager 侧补 `fetchedAt/ageMs/transport`（`http` 或 `local`），AI 消费者据此判断 stale。
- `GET /api/v1/nodes` **不逐节点探测**，只返回注册表快照；需要实时数据用 `POST /nodes/{node}/probe` 或 facts。
- **2026-12-13 落地**：上述契约已实现并扩展——CPU 增加 `model`/`threads`/`load5`，内存增加 `availableMiB`/`usedPercent`，存储增加 `path`/`poolState`；`network` 块（NIC 的 `name/mac/mtu/linkUp/driver`，bridge 的 `name/network/type`；速率与 rx/tx 采样暂未提供）、`catalog`（镜像/模板名）与 `secrets`（仅名称）仅在对应 `include` 时返回，未知 include 忽略。节点侧 `timeoutMs` 只做参数对齐（本地采集同步执行，不强制中断）；manager 的 `GET /api/v1/nodes/{node}/facts` 支持 `?fresh&include&timeoutMs`，`timeoutMs` 作为单节点 deadline（默认 2000、上限 10000）。`legacy_basic` 节点只探测 `/api/health`，不提供 facts。

### 6.3 聚合读契约

所有 `/api/v1/cluster/*` 列表返回同一封装（节点本地端点保持原样）：

```jsonc
// GET /api/v1/cluster/instances?nodes=node-a,node-b&label=...&limit=50&timeoutMs=1500
{
  "items": [
    { "node": "node-a", "uuid": "5f0c3e2a-...", "name": "env-1", "state": "running",
      "maxCpu": 4, "maxMem": 8388608, "owner": "alice",
      "labels": { "lightstar.io/environment": "env-1" } },
    { "node": "node-b", "uuid": "8a7b1d44-...", "name": "env-9", "state": "shutoff",
      "maxCpu": 2, "maxMem": 4194304, "owner": "bob", "labels": {} }
  ],
  "metadata": {
    "total": 2, "size": 2, "offset": 0,
    "partial": true,                        // 有节点失败/超时/能力缺失
    "stale": true,                          // 至少一个应答节点用了超龄缓存
    "generatedAt": "2026-12-12T13:40:03+08:00",
    "cache": "mixed",                       // hit | miss | mixed
    "staleNodes": ["node-a"],               // 数据来自超龄缓存但仍在期限内
    "nodes": [
      { "node": "node-a", "result": "ok",          "latencyMs": 12,   "items": 1,
        "cached": true, "stale": true, "capturedAt": "2026-12-12T13:40:01+08:00",
        "lastSuccessAt": "2026-12-12T13:40:01+08:00" },
      { "node": "node-b", "result": "timeout",     "latencyMs": 1502, "items": 0,
        "error": "node_timeout", "lastSuccessAt": "2026-12-12T13:39:40+08:00" },
      { "node": "node-c", "result": "unreachable", "latencyMs": 0,    "items": 0,
        "error": "node_unavailable", "lastSuccessAt": "" }
    ]
  },
  "errors": [
    { "node": "node-b", "code": "node_timeout",    "message": "deadline exceeded after 1500ms", "retryable": true },
    { "node": "node-c", "code": "node_unavailable", "message": "connect: connection refused",    "retryable": true }
  ]
}
```

契约规则：

1. **每项带 `node`**：由 manager 的包装类型注入（`struct{ Node string; ... }`），不改节点本地 schema。
2. **参数**：`nodes`（逗号分隔或重复）、`label`、`state`、`tenant`、`limit`（默认 100/上限 1000）、`offset`、`sort`（`node|name|createdAt|-createdAt`，默认 `node,name`）、`timeoutMs`（单节点 deadline，默认 2000/上限 10000）、`partial`（默认 true）、`fresh`。
3. **排序**：先按节点名字节序，再按资源名/创建时间，保证同输入同输出。
4. **分页**：`total` 只统计「已应答节点」；跨节点 offset 在资源增删下不稳定，文档明确「穷举导出按节点逐个翻页」，不伪装全局快照。
5. **缓存与新鲜度**：实例/网络/数据存储 2s，镜像/模板/环境 5s，tasks/events 不缓存；响应 `Cache-Control: no-store`（按用户过滤，禁止中间层缓存）；缓存项带 `generatedAt`，超龄只标记 `stale` 并在 `metadata.staleNodes[]` 列出，不阻塞。每个节点条目带 `capturedAt`（数据采集时刻）与 `lastSuccessAt`（最近一次成功探测），供调用方判断数据年龄。
6. **鉴权**。PolarStar 验证用户的接口权限，以各节点 Admin Token 拉取数据，返回前按管理面的可见性策略逐项过滤。节点的同名账号或本地 owner 不能作为管理面授权依据。
7. **超时与并发**：单节点独立超时；全局 fan-out 并发 ≤16（读）/≤8（写），每节点读 8/写 2；超时节点 >20% 时缩短 deadline 并返回 partial。
8. **单资源定位**：`GET /cluster/instances/{uuid}` 以 UUID 跨节点解析，重复 UUID 返回 `409 ambiguous_uuid`；按名称必须带 `?node=`，缺失返回 `409 ambiguous_name`（名称是节点作用域）。
9. **降级开关**：`partial=false` 时任一节点失败直接返回 `503 nodes_unavailable`，不返回部分 `items`；默认 `partial=true`。每节点 `result` 取 `ok|timeout|unreachable|error|capability_missing|skipped`，`errors[]` 是 `nodes[].error` 的展开，二者必须一致。

### 6.4 可聚合 / 不可聚合

| 资源 | 聚合 | 说明 |
| --- | --- | --- |
| 实例、网络、数据存储、镜像、模板、环境 | ✅ `cluster/*` | 无状态元数据读，TTL 可接受 |
| 任务、证据包 manifest | ✅ `cluster/tasks`、`cluster/bundles` | 任务索引/摘要；bundle 内容与 task 详情走节点代理；审计汇总见 P3（`cluster/audit`） |
| 宿主指标历史 | ⚠️ `cluster/metrics` 按节点独立序列 | 时钟偏差下不做跨节点对齐、不合并曲线 |
| 实例 facts（status/diagnostics/logs/diff） | ❌ 单实例代理 | UUID 可跨节点定位，但事实必须来自所属节点 |
| portmap 端口映射 | ❌ | 映射在节点进程内存，ID 节点本地，重启失效 |
| WebSSH / 控制台 / WebSocket | ❌（需显式中继） | 有状态长连接；P1 保持 manager 直连节点，P3 可选节点侧中继 |
| 客户机 usage 历史（1h 内存） | ❌ | 只允许最新值进入 facts |
| 用户/Token/会话/Secret | ❌ | 节点本地身份材料；跨节点统一身份见 §9 |
| DHCP 租约、网桥/SR-IOV 等宿主执行态 | ❌ | 节点本地；IP 已由实例 facts 呈现 |

### 6.5 路由写

| 通道 | 路径 | 语义 |
| --- | --- | --- |
| **节点代理写** | `ANY /api/v1/nodes/{node}/proxy/api/...` | 管理面检查路由、动作与对象，重建认证头，使用节点 Admin Token 调用并审计 |
| **集群语义写（窄）** | `POST /api/v1/cluster/instances`、`POST /api/v1/cluster/environments` | 唯一需要放置的写；其余写一律透传 |

- manager 不实现资源逻辑，避免与节点行为漂移；启动/停止/删除/快照/portmap/bundle/诊断重跑等全部透传。
- 幂等键两层处理：
  - 节点代理写由管理面重建认证头，保留 `Idempotency-Key`，并通过 `X-LightStar-Request-Id` 关联审计。
  - 集群创建：管理面缓存 `(user, key, bodySha256)`，同键不同体返回 `409 idempotency_conflict`；下发节点的键派生为 `<key>@<node>`，在**节点进程未重启且资源名唯一约束**下，保证管理面丢缓存后重试仍能去重；只有 2xx 才写入缓存。节点侧幂等当前只覆盖实例创建（`pkg/http/api/v1_instance.go:202`），environment/task 的幂等与重启后降级语义属 P2 交付（见 §13.2）。
- 错误映射（错误体加性扩展 `node/retryable/upstreamStatus/details`，只解析 `code/message` 的旧客户端不受影响）：

| 场景 | HTTP | code |
| --- | --- | --- |
| 节点返回 4xx | 原样 | 原样 code + `error.node` |
| service token 失效/被吊销 | 502 | `node_auth`（`retryable:false`） |
| 连接拒绝/DNS/TLS 失败 | 503 | `node_unavailable`（`retryable:true`） |
| 代理超时 | 504 | `node_timeout` |
| 节点 5xx | 502 | `node_error` |
| 聚合读全部节点失败 | 503 | `nodes_unavailable` + `errors[]` |
| 无满足约束的节点 | 422 | `unsatisfiable_constraints` + `details[]` |
| 显式钉住节点不可放置 | 409 | `node_not_placeable` |
| 同键不同体 | 409 | `idempotency_conflict` |

错误码词表（管理面与节点共用，稳定可编程）：

| code | HTTP | 侧 | retryable | 触发 |
| --- | --- | --- | --- | --- |
| `node_auth` | 502 | 管理面 | false | service token 失效/被吊销 |
| `node_unavailable` | 503 | 管理面 | true | 连接拒绝/DNS/TLS 失败 |
| `node_timeout` | 504 | 管理面 | true | 单节点 deadline 超时 |
| `node_error` | 502 | 管理面 | true | 节点 5xx |
| `nodes_unavailable` | 503 | 管理面 | true | 聚合读全部节点失败 |
| `capability_missing` | 503 | 管理面/节点 | false | 节点缺所需能力（如 facts） |
| `unsatisfiable_constraints` | 422 | 管理面 | false | `details[].reason` 取 `image_missing`/`template_missing`/`secret_missing`/`insufficient_capacity`/`name_conflict`/`node_draining` |
| `node_not_placeable` | 409 | 管理面 | false | 显式钉住节点不可放置 |
| `ambiguous_uuid` / `ambiguous_name` | 409 | 管理面 | false | 跨节点重复 UUID / 同名 |
| `idempotency_conflict` | 409 | 管理面/节点 | false | 同键不同体 |
| `unsupported` | 422 | 节点 | false | 请求超出节点能力/版本 |

admission 的节点错误码（`insufficient_capacity` 等）进入管理面响应时保持原 code，并放入 `unsatisfiable_constraints.details[].reason`，避免同一失败在两处叫不同名字。

### 6.6 统一创建与放置

```jsonc
// POST /api/v1/cluster/environments
// 请求头：Authorization: Bearer <token>；Idempotency-Key: env-7f3c
{
  "name": "env-1",
  "template": "ubuntu-24.04",
  "project": { "url": "git@github.com:acme/repo.git", "ref": "main",
               "auth": { "type": "ssh_deploy_key", "secretRef": "deploy-key-ai" } },
  "sshKeys": ["ssh-ed25519 AAAA... user@ci"],
  "placement": {
    "node": "",                                  // 非空则钉住，跳过打分
    "selector": { "site": "sh-a" },              // 匹配 node.labels
    "avoid": ["node-c"],
    "affinity": [ { "key": "lightstar.io/environment", "op": "notin", "values": ["env-1"] } ],
    "spread": true,
    "capacity": { "cpu": 4, "memMiB": 8192, "diskGiB": 40 },
    "allowPartial": false,
    "admissionFallback": true,                   // admission 无副作用拒绝时换候选
    "retryOnOtherNode": false                    // 创建已开始后的隐式重放（D9，默认关闭）
  }
}
```

```jsonc
// 202 Accepted
{
  "taskId": "ct-3b9d1e07",
  "name": "env-1",
  "state": "pending",
  "node": "node-a",
  "decision": {
    "strategy": "spread/headroom/v1",
    "weights": { "headroom": 60, "load": 25, "spread": 15 },
    "candidates": [
      { "node": "node-a", "score": 81450, "admitted": true },
      { "node": "node-b", "score": 76200, "admitted": true },
      { "node": "node-c", "score": 0, "rejected": "maintenance" }
    ],
    "factsAgeMs": { "node-a": 3200, "node-b": 4100 },
    "decidedAt": "2026-12-12T13:40:05+08:00"
  }
}
```

## 7. 统一创建与放置

### 7.1 硬约束（过滤，不满足即淘汰）

1. `status.state == ready`；非 `maintenance`、非 `drain`；`role != manager`。
2. `tenant` 与 `selector` 匹配节点 `labels`；`avoid` 排除。
3. 镜像/模板在该节点 `catalog` facts 中存在；`secretRef` 在该节点 `secrets` facts 中存在（否则 `unsatisfiable_constraints:secret_not_available`）。
4. 容量余量 `capacity - reserved - 已分配 ≥ 请求`（以节点 facts 为准，manager 只做初筛）。
5. 亲和/反亲和基于聚合实例 `labels` 求值；`spread` 按同环境/同租户已放置比例。
6. 节点能力满足请求（缺失 `admission` 的节点不可放置）。

### 7.2 打分与 tie-break

- 整数打分（满分 100000，避免浮点跨平台差异）：
  `score = 600 × min(cpuHeadroomPct, memHeadroomPct) + 250 × (100 − cpuUtilPct) + 150 × spreadPct`，
  其中 `spreadPct = 100 − 同环境/同租户已放置占比`。策略常量版本化为 `spread/headroom/v1`。
- 排序：`score` 降序 → `node.name` 字节序升序 → `node.id` 升序；同输入同结果，便于回放与复现故障。
- 显式 `placement.node` 时只用该节点，不回退。

### 7.3 创建流程与失败语义

```mermaid
sequenceDiagram
  participant C as Client
  participant M as manager
  participant N as node-a
  C->>M: POST /api/v1/cluster/environments (Idempotency-Key)
  M->>M: 认证 + 管理面资源授权 + 读注册表/facts
  M->>N: POST /api/v1/node/admission（无副作用预检）
  N-->>M: 200 {admitted:true}
  M->>M: placements.json 记录决策 + 容量预留 TTL
  M-->>C: 202 {taskId: ct-...}
  M->>N: POST /api/v1/environment（幂等键 key@node）
  N-->>M: 202 {taskId: t-...}
  M->>N: GET /api/v1/task/t-...（轮询 / 事件推进）
  N-->>M: state=done
  M-->>C: GET /api/v1/cluster/tasks/ct-... => state=done
```

- **admission 无副作用**：节点在创建任何资源前判定 `admitted` 或返回稳定错误码（`insufficient_capacity`/`image_missing`/`template_missing`/`secret_missing`/`name_conflict`/`node_draining`），两处使用同一幂等键。
- 失败处理：
  - admission 拒绝（无副作用）且 `admissionFallback:true`（默认）→ 取下一个候选（最多 3 个），任务 stage `placement.retry`；全部失败 → 422 + 逐候选原因。创建一旦开始，是否换节点只由 `retryOnOtherNode`（默认 false）控制。
  - 创建已开始后节点失联 → 任务 `failed`，`outcome:"unknown"`，保留 `node`；**不做跨节点回滚**（无分布式事务）。调用方用同一幂等键重试，或到该节点执行 `DELETE /api/v1/task/{id}?withInstances=true`（已有清理语义）。
  - 批量创建：每实例独立放置、独立任务，`allowPartial` 控制是否接受部分成功；不提供跨节点 all-or-nothing。
  - 节点满/不可达：不排队（无 MQ），立即 422/503 由调用方决策。

### 7.4 容量与预留

- 节点 facts 是容量真相；注册表的 `capacity/reserved` 只是申报值（advisory）。
- `placements.json` 记录 `{id, node, requestHash, capacityReservation, ttl, decidedAt}`，默认 TTL 10 分钟；manager 重启后据此恢复决策与预留，过期后以节点实际状态为准。
- 预留只用于并发创建时防止 herd 超卖；**创建是否成功以节点 admission/创建结果为准**，manager 不直接扣减节点容量。

## 8. 单节点自治：承诺与验收

### 8.1 七条承诺（P1 起必须始终成立）

| # | 承诺 | 验收方式 |
| --- | --- | --- |
| A1 | manager 全挂时，节点本地 UI/API/CLI/VM 生命周期/任务/事件/portmap/证据全部正常 | 停 manager，跑节点本地 e2e 场景 |
| A2 | 节点可独立启动。PolarStar 无需 libvirt 即可提供管理面 | 验证两端分别启动，独立管理面不初始化宿主自动恢复、存储或网络 |
| A3 | manager 重启不改变任何节点资源状态（manager 只经由节点公开 API 写） | 对比重启前后节点资源清单 |
| A4 | 节点可随时吊销 manager 的访问（删除 service token 即断） | 吊销后 manager 全部调用 502 `node_auth` |
| A5 | 网络分区时双方都只做本地写，不产生双主 | 注入分区，验证无第二个注册表写者、无重复放置 |
| A6 | 节点本地 JSON 损坏或回滚不影响其他节点 | 单节点恢复演练，逐项覆盖 §5.4 节点侧状态（node-id/tokens/manager-epoch） |
| A7 | manager 数据丢失可重建：重新登记节点并采集 facts，不丢节点资源 | 空 manager 从备份重建，核对资源与放置无重复 |

### 8.2 故障矩阵

| 故障 | 节点本地 | manager 管理面 | 聚合读 | 放置/写 |
| --- | --- | --- | --- | --- |
| manager 停止/重启 | 正常 | 不可用 | 不可用 | 拒绝（明确错误） |
| manager↔node 断网 | 正常 | 该节点 `unreachable` | `partial` | 该节点拒绝新放置 |
| 节点进程重启 | 中断后恢复 | 心跳/bootId 变化 → `degraded` → 恢复 | `stale` 后恢复 | 窗口内排除 |
| 节点宕机/宿主故障 | 不可用 | `unreachable`，不自动摘除 | `partial` | 排除 |
| manager 数据损坏 | 正常 | 不可用 | 不可用 | 拒绝；从备份恢复 |
| 节点 JSON 损坏 | 局部不可用 | facts/心跳异常 | `partial` | 隔离该节点 |
| 时钟偏移 | 正常 | 告警；`lastSeen` 用 manager 接收时刻 | 事件时间不可排序 | 核对两端时钟和令牌有效期 |

### 8.3 对实现方式的硬性要求

1. 节点不得反向依赖 manager：P1 只有 manager 拉取；P2 心跳是可选、尽力而为，manager 不可达时节点不得重试阻塞或改变本地行为。
2. manager 不读写节点配置文件、不直连 libvirt、不共享节点存储；所有动作经节点 API。
3. 节点对 manager 的每次调用照常审计（`token:<name>` + requestId），manager 身份不是豁免。
4. 每个进程使用独立的配置和数据目录。仅同进程的内嵌管理面使用节点的 `<conf>`，见[架构说明](architecture.md#4-核心资源与持久化)。
5. 节点提供本地破窗管理（本地 admin 登录 / `LIGHTSTAR_BREAK_GLASS`），manager 不可用时运维仍能接管。

## 9. 身份、权限与信任

### 9.1 两端各自管理账号

PolarStar 用户只在管理面登录并获得资源权限。管理面调用每台 LightStar 时使用
该节点签发的 Admin Token。节点保留自己的用户、角色、会话和权限设置。
两端同名账号没有隐含关联。直连 LightStar 只受本地权限约束。

### 9.2 身份与凭据

| 调用路径 | 凭据 | 授权和审计 |
| --- | --- | --- |
| 用户或 CI → PolarStar | 管理面会话或令牌 | 管理面校验调用者、节点、对象与动作，记录实际操作者 |
| PolarStar → LightStar | 每节点独立的 Admin Token | 节点验证本地管理员凭据，检查执行条件，记录本地凭据和操作结果 |
| 本地用户 → LightStar | 节点会话或令牌 | 节点按自己的规则处理，与 PolarStar 的共享和归属无关 |

### 9.3 管理面 scope 与节点 Admin Token

`cluster:r`、`cluster:rw`、`env:rw` 等只在管理面生效。管理面调用节点时不能
转发调用者的认证头或 Cookie，也不能把这些 scope 换算成节点用户权限。
标准接入使用由目标节点管理员签发且具备 `admin` scope 的 Bearer Token。
仅有 `node-service` 权限组或旧协议 Basic 凭据时会被拒绝，详见
[API 权限设计](api-permissions.md#7-双层授权与代理模型)。

### 9.4 代理与审计

PolarStar 在调用前校验请求方法、目标路径、节点状态和资源标识，拒绝未授权请求。
聚合查询还要过滤结果，控制台和 WebSSH 需要校验具体实例或目标地址。
管理面记录用户、操作和结果。节点只记录本地执行身份。请求 ID 可关联两端审计，
不得用于授权。

### 9.5 资源归属

实例归属按 `(node, UUID)` 关联，其他资源按类型、节点和资源标识关联。
环境参数和部署独立保存各自的访问策略。管理面变更 owner、公开或定向共享时，
不修改节点用户、权限文件或本地实例归属。缺少可信映射时普通用户不能靠节点
同名账号获得权限。

### 9.6 风险与验证

| 场景 | 设计要求 |
| --- | --- |
| 聚合读取超出用户可见范围 | 管理面在返回前逐项过滤，普通用户不能绕过聚合路径读取整个集合 |
| 用户指定其他节点或同名实例 | 校验目标节点、UUID 与资源映射，拒绝时不发出对应节点操作 |
| 凭据泄露或节点失陷 | 隔离受影响节点，撤销并轮换对应令牌，核查两端审计 |
| 管理面失陷 | 所有登记凭据均需核查和轮换。保留节点独立的本地审计和运维入口 |
| 内嵌部署的旧共享账号 | 重新建立管理面账号，核对存量归属和待撤销的节点凭据，验证跨端凭据不能复用 |

### 9.7 传输与保存

管理面访问节点应使用 HTTPS 并校验证书，可通过 `-cluster:ca` 指定 CA。
节点令牌由管理面加密保存在 `cluster/nodes.json`，依赖 `cluster/cluster.key`。
凭据不得返回客户端或写入日志。连接地址限定为已登记节点，禁止递归代理。

### 9.8 升级和归属核对

内嵌管理面独立加载 `<conf>/cluster/manager/` 下的用户、令牌、会话、审计和 Agent 认证。
旧部署按管理面归属、节点和 UUID 核实，成员引导还要匹配环境标签。
未认领资源默认由管理员管理。具体步骤见[身份隔离与升级](data-model.md#身份隔离与升级)。

## 10. 跨节点任务与事件

### 10.1 任务命名空间

- 节点任务保持 `t-<hex>`（现有 `pkg/task/task.go:99-105`）；集群任务新增 `ct-<hex>`，由管理面自己的任务注册表持久化。
- 引用格式统一 `node:id`（如 `node-a:t-1a2b`），避免裸 ID 跨节点歧义。
- 子任务在节点侧仍是普通节点任务，节点重启语义不变（运行中任务标记 `state=failed`、`errorCode=interrupted`）。

任务状态与字段（与 `pkg/task` 对齐，`pkg/task/task.go:19-23`；集群任务只增加扩展字段）：

| 字段 | 取值 | 说明 |
| --- | --- | --- |
| `state` | `pending` / `running` / `done` / `failed` | 终态只有 `done` / `failed` |
| `errorCode` | `interrupted` / `placement_failed` / `node_unreachable` / ... | `failed` 的稳定原因 |
| `stage` | `placement` / `create` / `bootstrap.clone` / `task.cleanup` / ... | 由子任务 stage 映射 |
| `outcome`（集群任务扩展） | `known` / `unknown` | 创建已开始但节点失联时为 `unknown` |

集群创建响应只返回任务引用 `{taskId, state}`，统一用 `state`，不再出现 `status` 字段。

```jsonc
// GET /api/v1/cluster/tasks/ct-3b9d1e07
{
  "id": "ct-3b9d1e07",
  "op": "environment.create",
  "user": "alice",
  "state": "running",
  "stage": "bootstrap.clone",              // 由子任务 stage 映射
  "progress": 55,
  "target": "env-1",
  "node": "node-a",
  "subtasks": [
    { "node": "node-a", "taskId": "t-9f1c2a",
      "state": "running", "stage": "bootstrap.clone", "progress": 55,
      "errorCode": "", "checkedAt": "2026-12-12T13:40:09+08:00" }
  ],
  "placement": { "strategy": "spread/headroom/v1", "node": "node-a" },
  "createdAt": "2026-12-12T13:40:05+08:00",
  "startedAt": "2026-12-12T13:40:05+08:00",
  "reconciledAt": ""
}
```

- 进度以子任务为真相：管理面每秒刷新子任务（TTL 1s），不持久化节点进度。
- 管理面重启：对 running 的 `ct-` 任务向节点对账，能取到终态则采纳，否则标 `state=failed`、`errorCode=interrupted`、`outcome=unknown` 并写 `reconciledAt`。
- 清理：`DELETE /api/v1/cluster/tasks/{id}` 只删管理面记录；`?withInstances=true` 透传节点（沿用现有「只允许终态任务」校验）。

### 10.2 集群事件

```text
GET /api/v1/cluster/events
请求头：Last-Event-ID: ce-1042（可选）；Accept: text/event-stream
响应头：X-LightStar-Event-Id: ce-1043
        X-LightStar-Node-Watermarks: node-a=e-77,node-b=e-12
SSE 帧：
id: ce-1043
data: {"id":"ce-1043","seq":1043,"type":"instance.ready","time":"...",
       "user":"token:ci-read","node":"node-a","data":{"name":"env-1","uuid":"5f0c..."}}
```

- 管理面订阅各节点 `GET /api/v1/events`（每节点一条长连接，带 `Last-Event-ID`），归一化后写入有界环形缓冲并赋集群序号 `ce-<seq>`；节点上报的 `localhost` 改写为真实节点名。
- 去重：以 `(node, 节点事件 id)` 去重后入环；`seq` 只表示 manager 的到达顺序，**不是全局因果序**；`time` 来自各节点时钟，消费方不得按它排序。
- 水位持久化：每节点最后处理的节点事件 ID 写入 `events.json`，重启后续订；节点已滚出缓冲时回 `stream.reset`，manager 转发 `stream.reset`（`reason:"node_watermark_expired"`）提示对账。
- 客户端只持有集群 ID；manager 重启导致环形缓冲丢失 → 客户端收 `stream.reset` 后经 `cluster/*` 读对账。**事件只是通知，关键状态以读为准**（与 `docs/ai-native-test-delivery.md` §5.4 一致）。
- manager 宕机期间节点本地事件流照常；集群流恢复后不补发历史（无持久消息日志）。

## 11. 可观测性、审计与运维

### 11.1 集群健康与状态事件

- `GET /api/v1/cluster/health`（admin）：汇总 + 每节点 `{name, state, lastSeen, version, capabilities, capacity, draining, untrusted, lastError}`；UI 显示 `partial/degraded` 横幅与「最后成功时间」。
- 状态事件（manager 事件总线，带集群 `seq` 与 `node` 字段）：`node.registered`、`node.ready`、`node.degraded`、`node.unreachable`、`node.drained`、`node.maintenance.enter/exit`、`node.quarantined`、`node.removed`、`node.credential.rotated`、`breaker.open/close`、`reconcile.mismatch`。

### 11.2 审计

- PolarStar 记录请求 ID、实际操作者、目标节点和动作。LightStar 按节点调用凭据审计，使用请求 ID 关联，不接收管理面用户身份。
- 补齐现状缺口（2026-12-13 已落地）：`/ext/ws/tcp` 与 `/ext/ws/proxy` 的代理尝试现已记录（用户、目标、节点、结果）；集群 API 响应统一 `Cache-Control: no-store`。
- 禁止记录密码、service token 明文、bundle 内容；日志字段统一 `node/state/requestId/actor/token/managerEpoch`。

### 11.3 SLO 与告警（设计目标）

| 指标 | 口径 | 目标 |
| --- | --- | --- |
| 节点本地 API 可用性 | 节点自身 2xx/3xx（与 manager 无关） | ≥99.9%/月 |
| 集群聚合读可用性 | 含 `partial` 的成功响应 | ≥99.5%/月 |
| 心跳新鲜度 | `now − lastSeen` | p99 < 2× 间隔（默认 30s） |
| 聚合读延迟 | p95（≤32 节点） | <1.5s |
| manager RTO / RPO | 故障恢复 / 数据丢失窗口 | RTO ≤5min / RPO ≤1min |
| 审计对账 | 两端 `requestId` 不匹配数 | 0 |
| service token / 证书年龄 | 距创建/轮换、剩余有效期 | token ≤180d；证书 ≥30d |
| 时钟偏移 | 节点与 manager 差 | ≤30s |

### 11.4 Dashboard 与 CLI

- Dashboard：节点 Dashboard 保持单节点视图与本地语义；**集群视图**（节点卡片/健康、跨节点实例/环境/任务列表、不可达横幅）由 PolarStar 提供。独立 PolarStar Dashboard 使用 PolarStar 标识与 favicon（见[多节点管理 MVP](multi-node-mvp.md) §11.1），节点 Dashboard 保留 LightStar 标识。
- `starctl`：新增 `starctl cluster node list|add|remove|probe|drain|undrain|maintenance|rotate|quarantine`、`starctl cluster task get/list`、`starctl cluster instance create --placement ...`；现有单节点命令保持兼容。
- AI Agent/CI：统一走 `/api/v1/cluster/*` 与 node 作用域的透传路径；用户 token 需要 `cluster:r` / `cluster:rw`（见 §9.3 与 §14.2 待决策 11）。

## 12. 部署形态与高可用

- 部署形态见 §4.4。生产默认 **PolarStar 独立部署**（形态 B/C），不承载客户机，节点与管理面解耦升级；PolarStar 有独立发布节奏，节点只依赖其公开契约。
- **单 manager 足够**（数十节点）：manager 不在数据路径，正常成本是聚合 fan-out 与低频写；节点本地可用性不受影响。可用性目标分层：节点 ≥99.9%，集群管理面 ≥99.5%（允许 partial），manager RTO ≤5min。
- **P3 HA**：按投入排序——① 冷备（快照 + 备机，人工切换，RTO 5–15min）；② 主动/待机 + 外部租约（K8s Lease/etcd lease 选主，新 leader 递增 `managerEpoch`，节点 fencing，RTO <1min，推荐）；③ 多副本只读 + 单写（读扩展，写代理到 leader）。**不做自研共识/多主**。
- manager 数据与备份：

| 数据 | 属性 | 备份/恢复 |
| --- | --- | --- |
| `cluster/nodes.json` | 集群权威 | 15min 快照 + 变更 journal 外送；RPO ≤1min；恢复后逐节点校验 token |
| 节点 Admin Token | 每节点独立，管理面加密保存 | 随注册表和 `cluster/cluster.key` 备份，泄露后轮换受影响的凭据 |
| 资源归属与可见性 | PolarStar 权威 | 随管理面一起备份，恢复时核对资源 UUID |
| `placements.json` | 派生（TTL） | 不备份；重启后按节点事实对账 |
| 集群任务 | PolarStar 保存 | 随管理面备份，重启后核对中断任务的实际执行结果 |
| manager 审计 | manager 权威 | 每日外送日志 sink；与节点审计 `requestId` 对账 |

恢复演练验收：空 manager 从快照 + journal 恢复后，全部节点仍可本地服务；聚合读恢复；无重复放置；审计缺口可解释。

## 13. 分阶段实施

### 13.1 P1：统一只读 + 去密码（约 1–1.5 人月）

> 第一刀是[多节点管理 MVP](multi-node-mvp.md)：只读集群视图 + PolarStar 最小进程 + service token，约 23 人日；截至 2026-12-12 已实现并部署到 100.100.5.254——PolarStar 以独立容器/进程监听 `10011`（独立配置/用户库/注册表与独立 Dashboard），节点监听 `10010` 只保留节点功能；已支持 guest/network 的创建与生命周期管理。落地范围、验收与回滚见该文档 §11，本文 P1 的其余项（放置/身份隔离/HA）在其后交付。

- 独立的 `cmd/polarstar` 提供节点登记、探测、聚合读、代理与集群健康页。节点提供身份和事实接口。旧式 Basic 记录需要更新凭据。
- 先行子项（独立 PR，不依赖多节点功能）：TLS 默认校验（D10）。
- P1 早期曾支持旧式 Basic 和有限权限令牌，现行接入要求见 §9。
- 回滚：删 `nodes.json`；吊销 service token；节点继续以单节点方式独立运行。
- 验收（设计级）：A1/A2/A4/A7 成立；PolarStar 在无 libvirt 环境可启动并只做控制面；聚合读对不可达节点返回 `partial` 不伪造；管理面任何文件无明文密码（自动检查）；token 吊销 ≤1 请求生效；不读取旧版远程节点配置；旧版节点升级后使用 Admin Token 接入。

#### 13.1.1 P1 落地状态（2026-12-13）

> 本节记录 2026-12-13 的历史实现。旧式 Basic 接入已停用，现行权限要求见 §9。

已落地：

- **节点 HTTP 客户端复用与分请求超时**：manager→node 共用 HTTP 客户端与连接池，按请求设置 deadline（读 2s、写 30s），聚合读 `timeoutMs` 可配（默认 2000、上限 10000）；写操作不再统一受 3s 上限约束。
- **聚合读缓存与陈旧兜底**：manager 侧缓存 instances/networks/datastores 2s、templates/images 5s；缓存超过 TTL 但在 stale 窗口内时继续返回旧值并后台刷新，标记 `stale`/`staleNodes`，每节点带 `cached`/`stale`/`capturedAt`。
- **聚合查询契约**：支持 `timeoutMs`（默认 2000、上限 10000）、`fresh=true`、`partial=false`（任一节点失败直接 503 `nodes_unavailable`），以及节点 label/tenant 过滤、`sort`、`limit`/`offset`。
- **environments 聚合与 Dashboard**：`GET /api/v1/cluster/environments` 与节点侧 `GET /api/v1/node/environments`（`node:facts:r`），复用同一缓存/分页/partial 契约；PolarStar Dashboard 新增 Environments 页与侧栏计数（名称/节点/owner/template/project/instance/createdAt，项目 URL 仅渲染 http(s) 链接，实例链接到现有 guest 详情）。
- **跨节点单实例解析**：`GET /api/v1/cluster/instances/{uuid}` 按 UUID 跨节点解析，重复返回 409 `ambiguous_uuid`；`/by-name/{name}` 必须带 `?node=`，缺失返回 409 `ambiguous_name`。
- **通用写代理**：`ANY /api/v1/nodes/{node}/proxy/api/...`、`/proxy/ext/...` 原样透传；`Idempotency-Key` 透传、注入 `X-LightStar-Request-Id`、service token 鉴权、节点错误映射、深度=1 环检测；WebSocket 路径仍走专用路由。
- **探测语义对齐设计**：`lastSeen < 90s` 为 `ready`；`lastSeen ≥ 90s` 且连续失败 <3 次为 `degraded`；连续 3 次失败为 `unreachable`。
- **审计**：manager 历史记录带 `requestId` + `node`；WebSocket 控制台/SSH 代理尝试纳入审计；集群 API 响应统一 `Cache-Control: no-store`。
- **通用代理**仅对已通过管理面路径与资源授权的请求使用节点凭据，具体限制见[代理模型](api-permissions.md#7-双层授权与代理模型)。
- **节点接入认证与按节点 TLS（第二批）**：`POST /api/v1/nodes` 支持 `authType`（`service_token`/`legacy_basic`）、`username`/`password`（仅 `legacy_basic`，加密存储、只写不回显）与按节点 `insecure`；`PATCH /api/v1/nodes/{node}` 可改 `insecure`/`authType`/凭据/`role`/`tenant`/`capacity`/`reserved`；`insecure` 只对 `https://` 节点生效，全局 `-cluster:insecure` 保留为实验兜底。
- **`legacy_basic` 只读接入（2.0.1）**：legacy_basic 节点以 HTTP Basic 探测 `/api/health`（存活 + 版本），状态显示 `legacy`；不参与实例/网络/存储/环境聚合读（结果中按 `capability_missing` 计入 `partial`），通用代理只允许 `GET/HEAD` 且仅节点 `/api/` 路径，写返回 409 `node_read_only`；service_token 节点探测到联邦面 404 时也会降级为 `legacy` 并提示升级。
- **facts 契约扩展（第二批）**：节点 `GET /api/v1/node/facts` 支持 `include=catalog,network,secrets`、`fresh`、`timeoutMs`；基础事实缓存 TTL 10s（实例仍 2s），可选块按请求采集；新增 CPU `model/threads/load5`、内存 `availableMiB/usedPercent`、存储 `path/poolState`、`network` 块（NIC 名称/MAC/MTU/链路/驱动，bridge 名称/网络/类型）、`catalog` 镜像/模板名与 `secrets` 仅名称；manager 侧补 `fetchedAt/ageMs/transport`（见 §6.2）。
- **节点模型与生命周期（第二批）**：注册表支持 `role`/`tenant`/`capacity`/`reserved` 与 `legacy` 标志；`drain`/`maintenance`/`quarantined` 标志持久化并映射 `draining`/`maintenance`/`quarantined` 状态；`POST /api/v1/nodes/{node}/drain|undrain|maintenance|quarantine|release` 已实现；`maintenance` 下读继续、写拒绝（409 `node_maintenance`），`quarantined` 下代理与聚合读均断开，`drain` **当前只改管理面状态**（放置联动属 P2）。
- **管理面用户 scope（第二批）**：用户 token 支持 `cluster:r`（读）与 `cluster:rw`（写），预设组 `cluster-read`/`cluster-write`；admin 会话与 `admin` scope 不变；集群响应带 `X-LightStar-Request-Id` 与 `Cache-Control: no-store`。
- **CLI 与 PolarStar Dashboard（第二批）**：`starctl cluster node add|update` 的认证/insecure/role/tenant/capacity 参数、`drain|undrain|maintenance|quarantine|release`、`cluster environments`、`cluster instance get|by-name`；`cluster node list|show` 展示 AUTH/INSECURE 与生命周期状态；Dashboard 节点页支持 auth/insecure/生命周期操作与编辑。PolarStar 自有 Users 页（账号 + Access Tokens，只展示 cluster 预设）、10011 的 `/api/user` 与 Token API 已接入，账号/Token 与节点库相互独立；节点 Token UI 不显示 cluster 预设，节点 API 也拒绝 cluster scope。

P1 尚未交付：完整 CLI/Dashboard 覆盖收尾；能力协商扩展（更细的能力→降级矩阵）；TLS 默认校验先行子项（D10，`starctl` 仍默认跳过校验，需 `--verify`）。P2/P3 不变；mTLS 属 P3。

实现位置：`pkg/http/api/cluster.go`、`pkg/http/api/cluster_proxy.go`、`pkg/http/api/cluster_cache.go`、`pkg/http/api/node_facts.go`、`pkg/service/cluster.go`、`pkg/service/tokens.go`、`pkg/http/cluster_ws.go`、`cmd/starctl/cluster.go` 与 `pkg/http/static/js/container/cluster.js`。

### 13.2 P2：生命周期 + 身份隔离 + 统一创建（约 2–3 人月）

- **优先级**：P2 的第一个消费者是[多节点自动化与拓扑环境](automation-multi-node.md)的 Phase C（跨节点拓扑放置）。放置、集群任务/事件先按该文档 Phase C 的验收交付（拓扑成员跨节点落位、`ct-` 任务/事件可编排），再扩展到通用实例创建/任务场景；Phase A/B 的单成员与单节点多成员环境不等待 P2。
- 交付：join token/自助注册/心跳/bootId；drain/undrain/maintenance/quarantine/remove/rejoin；凭据轮换；管理面对象授权与结果过滤；节点侧幂等覆盖 environment/task（含重启后降级）；既有 `/api/*` 透传路径 scope 化；统一创建 + 放置 + `placements.json`；集群任务与事件；双审计对账。
- 两端独立管理账号和资源权限。用户授权在管理面完成，节点验证本地 Admin Token 与执行条件。
- 回滚时可暂停注册，撤销相关凭据并恢复手工登记。禁止回退到转发用户令牌。
- 验收（设计级）：同名账号不互相授权，失效的节点管理员令牌被拒；join token 重放被拒；drain 后无新放置且既有实例不中断；manager 停止 24h 节点本地可用；manager 重启后任务/放置对账无重复；分区不产生第二个写者；审计 `requestId` 两端可对账；节点本地 `/api/*` 与 `/api/v1/*` 仍可用。

### 13.3 P3：韧性与规模化（约 2–4 人月）

- 交付：PolarStar 只读副本 + 单写租约 + `managerEpoch` fencing；备份/恢复演练；滚动升级编排与 N-1 兼容窗口；mTLS/双 key 轮换；跨节点审计汇总与外部 sink；SLO 看板；可选节点侧 WebSSH/控制台中继；可选的镜像复制/预热（放置前确保镜像可用）。
- 回滚：关闭副本/租约退回单 manager；单节点二进制回滚；密钥回退到旧 key 重叠期。
- 验收（设计级）：主备切换 <1min 且无重复生命周期写；低 epoch 请求被节点拒绝；滚动升级期间版本偏移 ≤1 且无客户机中断；恢复演练满足 RTO/RPO；告警演练覆盖 breaker/心跳/证书/时钟。

### 13.4 依赖与门禁

- 依赖：TLS 校验与节点 URL 环检测作为 **P1 先行子项**（独立 PR，可先合入）；它不依赖多节点功能。
- **阶段编号映射**：本设计的 P1/P2/P3 与产品路线图的 Phase 1/2/3 不是同一编号——P1 是路线图 Phase 1 之后的增强（路线图 §2 已按 PolarStar 口径记录多节点能力，落地时同步细化）；P2 对应路线图 Phase 2 的多节点/HA 方向；P3 属 Phase 2 之后。落地时同步回写路线图 §2 现状表、§5.2 Out 列表与风险表。
- P1 门禁：确认「可聚合资源」矩阵与 `partial` 字段评审通过；安全评审覆盖 §9.6 的风险。
- P2 验收包括跨端权限隔离、节点令牌轮换、危险操作检查和回滚演练。
- P3 门禁：故障演练（杀 leader、断网、时钟偏移、备份恢复、证书过期）全部通过；SLO 连续 30 天达标。

## 14. 风险与待决策项

### 14.1 主要风险

| # | 风险 | 缓解 | 阶段 |
| --- | --- | --- | --- |
| R1 | manager 上的节点凭据泄露 | service token + 加密 + 每节点独立 + 轮换 + 审计 | P1 |
| R2 | service token 泄露 | 最小 scope、180d 轮换、吊销、P3 mTLS | P1/P2 |
| R3 | 节点凭据泄露或管理面失陷 | 按节点撤销和轮换凭据，核对两端审计，保留独立的本地运维入口 | P2/P3 |
| R4 | 节点被攻破 | `quarantined`、撤 token、证据失格、重新加入需确认 | P2 |
| R5 | 跨节点越权读写 | 管理面按节点、资源 ID 和动作授权，聚合结果逐项过滤 | P1/P2 |
| R6 | 双主/脑裂（HA 或旧备份恢复） | 单写 + `managerEpoch` fencing + 节点持久最大 `managerEpoch` + 显式 `managerEpoch` reset；副本只读 | P3 |
| R7 | 网络抖动被误判并摘除 | 不自动摘除；宽限期 + 告警；摘除需二次确认 | P1 |
| R8 | manager 长期不可用 | 节点本地管理 + 破窗；远程写 fail-closed；SLO 声明 | P1/P2 |
| R9 | fan-out 放大拖垮节点/manager | 并发上限、deadline、熔断、缓存/stale、批量分片 | P1 |
| R10 | 升级/版本偏移导致误写 | 能力协商、N-1 窗口、drain 后升级、`capability_missing` | P2/P3 |
| R11 | 授权迁移（`uuid`→`node/uuid`）歧义 | dual-read 迁移 + 一次性迁移报告；空列表=无权限 | P1 |
| R12 | AITD/Sidecar 绕过管理面直连节点 | 节点仍要求 本地凭据；约定只读 token；文档化 | P2 |
| R13 | 普通用户借用管理面的节点管理员权限 | 代理只允许已授权的动作和目标，覆盖 HTTP 和 WebSocket | P1 |

### 14.2 待决策（实现前需确认）

1. 高危写（`destroy`/`undefine`/数据存储 `clean`/证据删除）是否必须节点本地二次确认，还是允许 manager 管理员在强审计下直接执行。
2. 节点被攻破后历史证据/日志是否默认失格；恢复节点需要重装还是仅轮换凭据。
3. manager 长期不可用期间，是否允许本地管理员临时接管远程用户授权。
4. 已确定用户授权只在管理面完成。存量归属映射的核验和迁移顺序见 §9.8。
5. 2.x 是否接受「单 manager + 冷备」作为默认可用性等级，还是 P2 即要求主备。
6. 旧节点升级后需重新验证注册表中的节点身份及管理员令牌。
7. 审计保留期与是否强制外部日志 sink。
8. AITD/Sidecar 是否允许每节点直连只读（推荐允许，需节点 token 与审计约定）。
9. 跨节点授权是否支持组/标签级授予（当前只有用户/实例粒度）。
10. `tenant` 标签是否在 P2 进入放置与审计字段（建议只保留字段，隔离留到后续）。
11. 用户 Token 的 cluster scope 与现有预设如何组合（建议 `ci-*` 自动含 `cluster:r`，`admin-*` 含 `cluster:rw`）。

### 14.3 与 AI 原生交付层的边界

- `docs/ai-native-test-delivery.md` 中的 Guard 仍是**每节点唯一写入口**，Sidecar 只读；manager 不得成为绕过 Guard 的第二写路径。
- manager 的 service token 与 AITD 凭据分离、各自可吊销；AITD 可经 manager 聚合读事实，也可按每节点只读 token 直连节点（待决策 8）。
- 证据可信性由节点采集侧保证；**只信 manager 转述的证据不可信**，消费方必须校验节点签名或走独立只读路径。

## 15. 附录

### A. 端点总表（新增部分）

| 方法 | 路径 | 侧 | 语义 | 关键约束 |
| --- | --- | --- | --- | --- |
| GET | `/api/v1/node/identity` | 节点 | 身份/版本/能力自述 | service token；返回 nodeId |
| GET | `/api/v1/node/facts` | 节点 | 节点事实 | `?include=catalog,secrets,network&fresh&timeoutMs`；基础 TTL 10s |
| GET | `/api/v1/node/environments` | 节点 | 节点自动化环境列表 | `node:facts:r`；仅元数据，供 `cluster/environments` 聚合 |
| POST | `/api/v1/node/admission` | 节点 | 无副作用放置预检 | 创建前判定，错误码稳定 |
| POST | `/api/v1/node/heartbeat` | 节点 | 心跳（P2） | 尽力而为；`seq/bootId/容量/能力` |
| POST | `/api/v1/node/register` | 节点 | 自助注册（P2） | join token 单次 + 幂等 |
| GET | `/api/v1/nodes` | manager | 注册表列表 | `?status=&role=&tenant=&label=`；`cluster:r` 只读可访问 |
| POST | `/api/v1/nodes` | manager | 登记节点 | admin 或 `cluster:rw`；同名幂等；`authType=service_token` 带目标节点 Admin Token |
| GET | `/api/v1/nodes/{node}` | manager | 节点详情 | 凭据脱敏；含 `authType/legacy/insecure/role/tenant/capacity/reserved` |
| PATCH | `/api/v1/nodes/{node}` | manager | url/token/labels/role/tenant/capacity/reserved/insecure/auth | admin 或 `cluster:rw`；改 url 触发重探测；`insecure` 仅对 https 且可显式传 false 关闭 |
| DELETE | `/api/v1/nodes/{node}` | manager | 注销 | admin 或 `cluster:rw`；有实例 409；`?force` 仅移除注册 |
| POST | `/api/v1/nodes/{node}/probe` | manager | 强制探测 | 异步刷新状态/facts |
| POST | `/api/v1/nodes/{node}/drain`、`/undrain`、`/maintenance` | manager | 生命周期动作 | 目标态幂等；`drain` 当前只改管理面状态（放置联动属 P2）；`maintenance` 写拒绝 |
| POST | `/api/v1/nodes/{node}/rotate-credential` | manager | 轮换 service token | 双凭据宽限期 |
| POST | `/api/v1/nodes/{node}/quarantine`、`/release` | manager | 安全隔离 / 解除隔离 | admin 或 `cluster:rw`；隔离即停代理与聚合读，`release` 解除 |
| POST | `/api/v1/cluster/join-token` | manager | 签发一次性 join token | admin；`{node,ttl≤24h,labels,rejoin}` |
| GET | `/api/v1/nodes/{node}/facts` | manager | 事实（缓存 + 探测元数据） | `?fresh&include&timeoutMs`；manager 补 `fetchedAt/ageMs/transport` |
| GET | `/api/v1/nodes/{node}/token` | manager | 节点 service token 的权限 | 转发节点 `/api/v1/token/self`；不含密钥；`legacy_basic` 或本地节点 409/400 `no_service_token` |
| ANY | `/api/v1/nodes/{node}/proxy/api/...`、`.../proxy/ext/...` | manager | 透传节点 API | 幂等头原样；深度=1，禁环；拒绝 `legacy_basic`；maintenance 拒写、quarantined 全拒 |
| GET | `/api/v1/cluster/health` | manager | 节点状态汇总 | 逐节点状态 |
| GET | `/api/v1/cluster/instances` | manager | 聚合实例 | §6.3 参数 |
| GET | `/api/v1/cluster/instances/{uuid}` | manager | UUID 跨节点解析 | 重复 → 409 |
| GET | `/api/v1/cluster/instances/by-name/{name}` | manager | 按名称（需 `?node=`） | 缺失 → 409 |
| GET | `/api/v1/cluster/networks`、`/datastores` | manager | 聚合网络/存储 | 仅元数据 |
| DELETE | `/api/v1/cluster/datastores/{name}` | manager | 删除存储池 | `?node=` 必填；转发到所属节点，节点校验 `node:datastores:rw` |
| DELETE | `/api/v1/cluster/datastores/{name}/volumes/{volume}` | manager | 删除存储卷 | `?node=` 必填；转发到所属节点；被客户机引用时 409 |
| GET | `/api/v1/cluster/images`、`/templates` | manager | 聚合镜像/模板 | 仅元数据 |
| GET | `/api/v1/cluster/environments` | manager | 聚合环境 | 仅元数据；节点侧 `node:facts:r` |
| GET | `/api/v1/cluster/tasks`、`/tasks/{id}` | manager | 集群任务 | `t-`/`ct-` 引用 `node:id` |
| DELETE | `/api/v1/cluster/tasks/{id}` | manager | 清理记录 | `?withInstances` 透传 |
| GET | `/api/v1/cluster/events` | manager | 合并 SSE | `Last-Event-ID`、`stream.reset` |
| GET | `/api/v1/cluster/bundles`、`/metrics` | manager | 证据摘要 / 指标 | 内容或序列按节点；`/cluster/audit` 汇总属 P3 |
| POST | `/api/v1/cluster/instances`、`/environments` | manager | 统一创建 + 放置 | 恒 202 + `ct-` 任务 |

节点本地 `/api/*` 与 `/api/v1/*` 保持原样；管理面不保留旧跨节点代理别名。

manager 端点（`/api/v1/nodes*`、`/api/v1/cluster*`）接受管理员会话，或带 `cluster:r`（读）/`cluster:rw`（写）的用户 token（`admin` scope 全量放行）；节点联邦端点（`/api/v1/node/*`）由管理面使用节点 Admin Token 调用。集群响应统一带 `X-LightStar-Request-Id` 与 `Cache-Control: no-store`。

### B. 术语

| 术语 | 含义 |
| --- | --- |
| node / manager | 自治节点 / 集群管理面角色 |
| PolarStar | 管理面，可独立部署，也可通过 LightStar 的 `-cluster:listen` 内嵌启动 |
| managerEpoch | 管理面写入代；HA 选主/恢复时递增，节点持久化已见最大值并拒绝更低值 |
| nodeJoinEpoch | 节点身份代；重新加入/重装时递增，重新核实凭据和资源映射 |
| 聚合读 | manager 并行读取多个节点并合并，允许 `partial` |
| 路由写 | 管理面完成授权后，使用目标节点的 Admin Token 路由单次写操作 |
| 放置 | 在满足约束的节点中做确定性选择 |
| admission | 节点侧无副作用的创建预检 |
| 水位 | 每节点已处理事件 ID，用于续传与去重 |

### C. 与现有代码的映射（实现落点，仅设计定位）

| 现状 | 目标 |
| --- | --- |
| `pkg/service/cluster.go`、`pkg/schema/cluster.go` | 节点注册表、状态与聚合模型（`nodes.json`） |
| `pkg/http/api/cluster_ops.go`、`pkg/http/api/node.go` | 管理面透传代理与聚合读；加超时、并发、环检测、TLS 校验 |
| `pkg/http/api/node.go`、`pkg/http/api/cluster.go` | 节点联邦面 `/api/v1/node/*` 与管理面 `/api/v1/nodes`、`/api/v1/cluster` 资源 API |
| 新增 `pkg/cluster/` | 注册表、放置、聚合读、资源授权、任务索引、事件水位 |
| 新增 `cmd/polarstar` | 独立中心化组件：装配注册表/聚合读/放置/资源授权/任务与事件索引，复用 `pkg/cluster` 与服务层；不初始化 libvirt/存储/网络 |
| 新增节点 `pkg/http/api/v1_node.go` | `identity/facts/admission/heartbeat/register` |
| `pkg/http/api/v1.go` 与路由 | 注册 `cluster/*` 端点；能力声明与版本头 |
| `pkg/http/audit.go`、`pkg/schema/history.go` | 增加 `requestId`/actor/epoch；补 WS 审计 |
| `pkg/task`、`pkg/event` | 新增集群任务/事件类型与水位持久化；节点侧语义不变 |
| `pkg/http/static/js/*`、`cmd/starctl` | 集群视图、节点管理、`starctl cluster` 子命令 |
| `docs/` | 本文档与架构/路线图交叉引用 |

### D. 与现有文档的关系

- 现状与模块职责以[架构说明](architecture.md)为准；本文不替代架构说明。
- 产品目标与阶段以[产品路线图](product-roadmap.md)为准；本文是该路线图「多节点」议题的设计展开，落地时需回写路线图。
- 上层 AI 控制循环与交付门禁见 [AI 原生测试与交付架构](ai-native-test-delivery.md)；本文只定义 manager 与节点之间的契约，不改变上层判定边界。
- 部署步骤见[容器与迁移指南](../docker/README.zh-CN.md)、[二进制安装](../dist/README.zh-CN.md)与 [Kubernetes 示例](../deploy/k8s/README.zh-CN.md)；多节点部署落盘时需补充 PolarStar 的部署拓扑章节。
- 聚合查询、选点与部署回收的当前范围见[架构说明](architecture.md#55-跨节点部署与回收)，用户授权边界见[认证与权限](architecture.md#6-认证与权限)。
- AITD 侧需补一句：跨节点事实可由管理面聚合读提供，但 Guard 仍是每节点唯一写入口，判定边界不变。
