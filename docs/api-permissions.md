# PolarStar 与 LightStar API 及权限设计

> 状态：**当前实现对账 + 设计评审稿**（2026-12-18 权限修复后更新）。
> 基线：LightStar / PolarStar `2.1.2-rc`，包含多节点 P1、Automation Phase A 与当前工作区的增量改动。
> 范围：两套控制面的 API 分层、身份/凭据、scope、授权判定链、代理授权、节点生命周期门禁，以及当前实现中的风险点。
> 关联文档：[多节点统一管理](multi-node-management.md)、[多节点管理 MVP](multi-node-mvp.md)、[多节点自动化与拓扑环境](automation-multi-node.md)、[架构说明](architecture.md)、[Dashboard 指南](dashboard.md)。

<!-- TOC -->
## 目录

- [0. 摘要](#0-摘要)
- [1. 控制面边界](#1-控制面边界)
- [2. 身份与凭据模型](#2-身份与凭据模型)
- [3. Scope 与权限组](#3-scope-与权限组)
- [4. LightStar 节点 API](#4-lightstar-节点-api)
- [5. PolarStar 管理面 API](#5-polarstar-管理面-api)
- [6. 权限矩阵](#6-权限矩阵)
- [7. 双层授权与代理模型](#7-双层授权与代理模型)
- [8. 节点生命周期门禁](#8-节点生命周期门禁)
- [9. API 约定：错误、缓存、审计](#9-api-约定错误缓存审计)
- [10. 风险与设计缺口](#10-风险与设计缺口)
- [11. 改进建议](#11-改进建议)
- [12. 代码入口](#12-代码入口)

## 0. 摘要

**权限边界**　PolarStar 在管理面完成用户授权，统一使用目标 LightStar 节点
签发的 **Admin Token** 管理该节点。两端的用户、会话、角色、scope、资源所有者和
共享策略相互独立。管理面用户无需在节点创建同名账号，节点也不接受管理面用户授权。

- PolarStar 负责用户可执行的动作、对象归属、可见性、代理目标及操作者审计。
- LightStar 负责验证本地管理员凭据并执行节点资源操作。直连用户遵循该节点自己的权限。
- 第 7 节描述跨端调用链。内嵌登录和更换节点凭据见[身份隔离与升级](data-model.md#身份隔离与升级)。

### 当前实现摘要

1. 节点 API 分为 legacy `/api/*`、Automation `/api/v1/*`、Federation `/api/v1/node/*` 三层，授权方式不同；
2. manager API 以 `/api/v1/nodes*`、`/api/v1/cluster/*` 为主，另有 manager 自己的 `/api/user` 与 `/api/v1/token`；
3. `cluster:r`、`cluster:rw`、`catalog:r` 和 `env:rw` 只用于 manager，`node:*` 只用于节点联邦。
4. **legacy `/api/*` 的 token 授权已统一（2026-12-18）**：token 不再继承 owner 的 admin 角色放行 legacy，而是按统一 scope 映射判定（见 §4.2/§4.7/§10.1）；manager `/api/user*` 对 token 要求 admin 角色 + `admin` scope；
5. 代理在管理面审计用户操作，节点按本地调用凭据审计。请求 ID 用于关联两端记录。
6. manager 的 Codex/DeepSeek 认证**按账号隔离（2026-12-19）**：admin 和每个 guest 各有自己的独立认证记录；每个账号默认管理自己的记录，管理员身份可用 `?user=<账号>` 代管其他账号。manager 上 guest 密码会话与具有 `env:rw`（环境自动化）或 `catalog:rw`（所属资源 · 读写）的 guest token 都可保存/清除/测试/下载自己的认证；只读 scope 只能读取自己的状态；节点 listener 的密码 guest 会话仍被拒绝。环境创建与重新引导使用环境 owner 自己的认证；owner 未配置时不注入、不回退到管理员或节点 catalog。旧单账号 `catalog.json` 加载为 admin 的记录；
7. **PolarStar 管理面 guest-owned token 的权限上限（2026-12-19）**：管理面 guest 账号名下的 token 只能拥有 `env-automation`（`catalog:r`、`env:rw`）、`owner-admin`（`catalog:rw`、`image:rw`、`guest:rw`、`network:rw`）和 `cluster-read`（`cluster:r`）这三组及其细粒度子集；`cluster:rw` 与 `admin` scope 只允许 admin 账号名下的 token。两个签发入口对 guest owner 返回 422，已存在的违规 guest token 在认证时被拒绝，Dashboard 在所属账号为 guest 时隐藏并清除集群读写和管理员全部权限。管理员选择全部权限时直接签发 `admin` scope。节点 listener 上 guest 名下的节点侧 scope（`instance:*`、`template:*`、`secret:*`、`node:*`）不受这三组限制，但 guest token 两端都不得携带 `admin` scope。

## 1. 控制面边界

| 组件 | 默认端口/角色 | 负责 | 不负责 |
|---|---|---|---|
| LightStar node | `10010`，节点本地 | libvirt、VM、网络、存储、镜像、模板、项目环境、任务、事件、本地用户、本地审计与证据 | 不感知其他节点；不依赖 manager 运行 |
| PolarStar manager | `10011`，管理中心 | 节点注册/探测/生命周期、聚合读、统一创建与放置、集群环境、集群任务、通用代理、manager 用户/token | 保存部署和分配记录，节点持有本机环境与 VM 运行事实 |
| LightStar 内嵌管理面 | 同进程双端口 | 通过 `-cluster:listen` 配置管理端口 | 管理面身份单独存入 `<conf>/cluster/manager/` |

### 1.1 两个 listener 的隔离

- 节点 listener 挂载节点 Dashboard、节点 API、节点本地 Automation、Federation `/api/v1/node/*`；
- manager listener 挂载 PolarStar Dashboard、manager API、manager 用户/token、跨节点代理；
- manager 的 `/api/v1/cluster/*` 和 `/api/v1/nodes/*` 不会出现在节点 listener 上，反之亦然；
- 代码入口：[cluster_server.go](../pkg/http/cluster_server.go)。

### 1.2 数据归属

LightStar 保存节点环境和本机元数据，读取本机资源状态。PolarStar 保存管理面归属、
环境参数、部署、网络分配及 `ct-` 任务。管理面缓存的节点数据有时效，聚合结果带
`cached`、`stale`、`lastSuccessAt` 等信息。

## 2. 身份与凭据模型

### 2.1 节点用户与 manager 用户

| 用户体系 | 角色 | 用途 |
|---|---|---|
| 节点用户 | `admin` / `guest` | 节点 Dashboard 登录、节点本地资源与 Automation 管理 |
| Manager 用户 | `admin` / `guest` | PolarStar 登录，管理员管理账号和集群，普通用户按接口权限、资源归属与可见性访问 |

独立部署的两套用户库互相独立。

- 节点与 manager 的初始 admin 账号可能相同，但之后不会自动同步；
- 节点专用令牌不能在 manager 认证，管理面专用令牌也不能直接认证到节点。
- 管理面到节点的标准调用只使用对应节点的 Admin Token，调用者的权限只在管理面生效。
- manager 的 guest 会话**不读取节点侧的 `permission.json`**：管理面有自己的授权矩阵（guest 密码会话在 manager 具有 owner 自助能力，见 §3.3.3；节点 listener 的 guest 仍只读），节点 guest 权限文件只作用于节点 Dashboard 的 legacy `/api/*`。

### 2.2 认证方式

节点与 manager 均支持：

1. **会话 Cookie**：登录成功后写入 `token` cookie；会话绑定用户的 `authVersion`，改密码/吊销后失效；
2. **HTTP Basic**：用户名 + 密码；也支持“用户名 + API token”形式；
3. **Bearer API token**：`lst_` 前缀，创建时只返回一次明文，服务端存哈希；
4. **Token 登录会话**：用 token 建立会话时，会话记录 token ID；token 被吊销/过期后会话一并失效。

节点侧还有一层 **guest 权限文件**：非 admin 会话访问 legacy Dashboard API 时，按 `permission.json` 的 path/method 规则判断。

### 2.3 token 身份如何解析

`GetUser` 解析 Bearer token 后，会：

- 找到 token owner 用户；
- 把 owner 的角色（`admin` / `guest`）带入 `user.Type`；
- 把 token 的 scope 带入 `user.Scopes`；
- 把 token name/id 带入 `user.Token` / `user.TokenId`。

因此：**token 的权限 = owner 角色 + token scope 的组合**。在 `/api/v1/*` 上主要由 scope 决定；在 legacy `/api/*` 上按统一的 legacy scope 映射判定（admin scope 全权，节点资源按 `node:*`/`instance:*`/目录 scope 映射，manager `/api/user*` 需 admin 角色 + admin scope），owner 角色不再单独放行 legacy。

### 2.4 Manager 登记的节点凭据

标准部署为每台 LightStar 分别登记该节点管理员签发、具备 `admin` scope 的 Bearer
Token。管理面在服务端保存凭据，调用节点时按目标选择。管理面自己的管理员令牌
只适用于管理面。节点的 `node-service` 是一组有限权限，与 `admin` scope 不等价。

注册字段 `service_token` 只指定 Bearer 传输方式。管理面还会向目标节点验证实际 scope。

| authType | 凭据 | 能力 |
|---|---|---|
| `service_token`（默认） | 节点签发的 Admin Token | 通过 `GET /api/v1/token/self` 确认 `admin` 后执行管理操作。令牌加密保存，接口不回显 |
| `legacy_basic` | 历史记录 | 禁止新登记和远端调用。编辑节点并换成 Admin Token |
| `localhost` | 同进程本地调用 | 仅内嵌模式支持。管理面独立执行资源授权，不向节点分配同名账号 |

节点记录还包含：

- `nodeId`：节点稳定身份；
- `insecure`：仅对该节点跳过 TLS 校验（实验室/自签证书）；
- `disabled`、`drain`、`maintenance`、`quarantined`：manager 侧生命周期；
- `labels`、`capacity`、`version`、`capabilities`：调度与展示元数据。

### 2.5 通过 PolarStar 更换 HTTPS 服务证书

以下接口要求 HTTPS 和管理员权限。节点接口同时检查调用者对目标节点的访问权限。

| 路径 | 管理对象 |
|---|---|
| `/api/v1/cluster/certificate` | 当前 PolarStar 服务 |
| `/api/v1/nodes/{node}/certificate` | 已登记的 LightStar 节点 |

`GET` 返回当前证书信息和校验告警。用 `POST` 校验证书，再用 `PUT` 重新校验并安装。
两个请求均以 JSON 提交 PEM 格式的 `certificate` 和 `key`，请求体上限为 128 KiB。
新证书的 SAN 须覆盖目标地址。响应不包含私钥。

当节点或集群跳过 TLS 校验时，`GET` 返回 `requiresFingerprint: true`。此时
`POST` 和 `PUT` 还须传入从可信节点控制台取得的 `currentFingerprint`，即当前
服务证书的 SHA-256 十六进制指纹。管理面不会自动信任探测结果。指纹只用于本次
请求，不改变节点登记信息。正常启用 TLS 校验的节点仍按原有信任库和主机名校验。
换证使用独立的 TLS 连接验证节点管理员令牌，并调用 LightStar 的
`PUT /api/v1/node/certificate`，不复用普通集群连接或权限缓存。

## 3. Scope 与权限组

### 3.1 细粒度 scope

| 类别 | scope | 含义 |
|---|---|---|
| 实例 | `instance:r` / `instance:rw` | 节点实例只读/读写 |
| 目录 | `template:r` / `template:rw` | 模板只读/读写 |
| 镜像 | `image:r` / `image:rw` | 镜像只读/读写、上传/下载 |
| 部署密钥与 Agent 认证 | `secret:r` / `secret:rw` | deploy key 读写；`/api/v1/catalog/auth*`：状态读取按 `secret:r/rw`、`catalog:r/rw`、`cluster:r/rw`；**修改/测试/导出/下载明文凭据还要求 admin 角色 + `admin` scope（token）或管理员会话** |
| 节点身份 | `node:identity:r` | 节点身份读取 |
| 节点事实 | `node:facts:r` | 节点 facts 和节点资源趋势读取 |
| 节点实例联邦 | `node:instances:r` / `node:instances:rw` | 节点实例联邦读/写 |
| 节点网络联邦 | `node:networks:r` / `node:networks:rw` | 节点网络联邦读/写 |
| 节点存储联邦 | `node:datastores:r` / `node:datastores:rw` | 节点存储联邦读/写、删除 |
| 节点目录联邦 | `node:catalog:r` | 节点模板/镜像/环境名称读取 |
| 集群 | `cluster:r` / `cluster:rw` | manager 读/写 |
| 集群目录 | `catalog:r` / `catalog:rw` | 读取聚合模板、镜像和密钥公开信息；`catalog:rw` 可管理 owner 为自己的模板、密钥和本人账号的 Codex/DeepSeek 认证（按账号隔离，见 §3.3.2） |
| 集群环境 | `env:rw` | 管理本账号的托管环境，读取引导日志，继承 `guest:rw` |
| 管理面客户机 | `guest:rw` | 管理 owner 为自己的客户机（公开客户机只读） |
| 管理面网络 | `network:rw` | 管理 owner 为自己的网络（公开网络只读） |
| 全权 | `admin` | 所有 v1 端点 |

### 3.2 权限组

| 组 | 展开为 | 使用方 |
|---|---|---|
| `instance-read` | `instance:r` | 节点 |
| `instance-write` | `instance:rw` | 节点 |
| `catalog-read` | `template:r`、`image:r`、`secret:r` | 节点 Automation |
| `catalog-write` | `template:rw`、`image:rw`、`secret:rw` | 节点 Automation |
| `node-service` | 全部 `node:*` + `template:*`、`image:*`、`secret:*` | 节点 service token |
| `cluster-read` | `cluster:r` | manager |
| `cluster-write` | `cluster:r` + `cluster:rw` | manager |
| `env-automation` | `catalog:r` + `env:rw` | PolarStar 环境自动化 |
| `owner-admin` | `catalog:rw` + `image:rw` + `guest:rw` + `network:rw` | PolarStar owner 自管理资源与**本人账号**的 Codex/DeepSeek 认证（不能管理其他账号的认证） |

管理面权限组对 guest 所属账号开放 `cluster-read`、`env-automation` 和 `owner-admin`；`cluster-write` 只允许 admin 所属账号。token 可以只带某组的细粒度子集（例如 guest 名下的 `catalog:rw`、`image:rw`），这些子集不超出上述三组的并集；`cluster:rw` 与 `admin` scope 对 guest owner 一律拒绝。

### 3.3 令牌签发与使用范围

`NormalizeScopesForRole` 在创建 token 时做两层限制：

- PolarStar 接受 `cluster:r`、`cluster:rw`、`catalog:r`、`catalog:rw`、`env:rw`、`guest:rw`、`network:rw`、共享的 `image:r`/`image:rw` 和 `admin`。节点专用 scope 返回 422。owner 为 guest 时 `cluster:rw` 与 `admin` 再由 `ValidateTokenScopesForOwner` 拒绝（422）。
- 节点接受节点侧 scope、共享的 `image:r`/`image:rw` 和 `admin`。管理面专用 scope 返回 422。两个签发入口 `/api/v1/token` 和 `/api/user/{name}/token` 都检查角色。
- manager token 省略 scope 时默认 `cluster:r`；
- 节点 token 省略 scope 时默认 `instance:rw`。

`ValidateTokenScopesForOwner` 再按 **token 所属账号的角色** 限制一次：owner 为 guest 时，`admin` 与 `cluster:rw` scope 返回 422 `invalid_token`（因此 guest 不能签发 `cluster-write`，也不能单独授予 `admin`）；`env-automation`、`owner-admin`、`cluster-read` 及其细粒度子集仍可签发。该检查在 `/api/v1/token` 与 `/api/user/{name}/token` 两个签发入口、按目标 owner 的实际角色执行，admin 账号名下的 token 不受限。该限制对两个 listener 都生效：`admin` scope 对 guest token 一律禁止；节点 listener 本就不接受 `cluster:rw`/manager 组，节点侧 scope（`instance:*`、`template:*`、`secret:*`、`node:*`）仍可签发给 guest。已存在的违规 guest token（例如升级前签发的 guest-owned `cluster:rw`/`admin`）在认证阶段被拒绝：Bearer/Basic 返回 401，token 登录失败，由该 token 建立的会话也会失效；`HasScope` 对 guest token 同样不会把 `admin` 或 `cluster:rw` 视为已授予，作为纵深防御。

内嵌部署使用两套独立令牌库。登录和访问受保护的接口时，服务端用 `ValidateTokenScopesForRole`
检查令牌的全部 scope 是否适用于当前端口。此检查也覆盖令牌生成的会话。
两端均支持 `admin` scope，仅在各自签发端有效。guest 所属账号的 token 不得携带。

### 3.3.1 guest 自助管理自己的 token

PolarStar 管理面的 `/api/v1/token` 允许 **guest 账号**（密码会话或 guest-owned token）管理自己名下的 token；节点 listener 的 `/api/v1/token` 仍只允许管理员，legacy `/api/user/{name}/token` 也仍只允许管理员。

- **范围**：guest 密码会话和 guest-owned token 可以 `GET /api/v1/token`（只返回 owner 为自己的 token）、`POST /api/v1/token`（owner 固定为自己；body `user` 为其他账号返回 403）、`DELETE /api/v1/token/{id}`（只能吊销自己的 token，其他账号返回 403，未知 id 返回 404）。`GET /api/v1/token?user=<其他账号>` 返回 403。
- **创建限制**：guest 密码会话可以签发 guest 允许的任意管理面 scope（`cluster:r`、`catalog:r/rw`、`env:rw`、`image:r/rw`、`guest:rw`、`network:rw` 及其组合，即三组及其子集）；`admin`/`cluster:rw` 仍由 `ValidateTokenScopesForOwner` 返回 422 `invalid_token`。guest-owned token 还只能签发 **scope 不超过自身** 的 token：请求展开后的每个 scope 必须已在该 token 的 scope 中，否则返回 403 `forbidden`（例如 `env-automation` token 只能签发 `catalog:r`+`env:rw` 的子集，不能签发 `cluster-read` 或 `owner-admin`；`owner-admin` token 不能签发 `env-automation`）。细粒度 scope 同样适用。
- **管理员不变**：管理员会话和 admin 角色 + `admin` scope token 仍可列出/签发/吊销任意账号的 token；admin-owned 但没有 `admin` scope 的 token（如 `cluster:r`、`catalog:rw`）仍不能管理 token（403）。guest token 可以吊销自己账号名下的其他 token（包括 scope 更宽的 sibling token），因为其 owner 相同。
- **Dashboard**：guest 登录后侧栏出现 **访问令牌** 页（`#/tokens`），只列出自己账号的 token，没有所属账号选择器与过滤；创建对话框只显示当前身份可签发的权限组（密码 guest 为三组；guest token 只显示其 scope 完整覆盖的组），并显示子集限制提示。管理员仍使用 **用户 → 访问令牌** 页管理所有账号。

### 3.3.2 按账号隔离的 Agent 凭据

manager 的 `/api/v1/catalog/auth*` 按账号保存 Codex/DeepSeek 认证（`catalog.json` 为 `{"version":2,"owners":{<账号>:<记录>}}`；旧单账号格式加载为 admin 的记录）。环境使用其 owner 账号的记录；每个账号有自己的默认提供方（`active`）：

- **目标账号**：所有 endpoint 默认操作调用者自己的记录；`?user=<账号>` 选择其他账号，只有管理员身份（管理员会话，或 admin 角色 + `admin` scope 的 token）可用，且目标账号必须存在（否则 422 `unknown_user`）。guest 不能读取、写入、清除、导出或下载其他账号（含 admin）的认证。
- **读取状态**（`GET /api/v1/catalog/auth`）：自己的记录允许 `catalog:r/rw`、`cluster:r/rw`、`secret:r/rw`、`env:rw` 或 admin scope；管理员会话通过；manager 上的 guest 密码会话也可读取自己的记录（不能选择其他账号）。节点 listener 的密码 guest 会话仍返回 403。读取其他账号需要管理员身份。
- **写入/清除/默认切换/测试访问/`/export`/`/download`**：manager 上的 guest 密码会话可操作自己的记录；guest token 操作自己的记录需要 `env:rw`（环境自动化）、`catalog:rw`（所属资源 · 读写）、节点上的 `secret:rw`，或 admin scope/管理员会话（节点上的密码 guest 仍不允许）；操作其他账号需要管理员身份。admin-owned 但缺写 scope 的 `cluster:r` token 只能读自己的状态；admin-owned `catalog:rw`/`env:rw` token 可以管理自己的记录但不能选择其他账号。
- **环境注入**：PolarStar 创建集群环境与代理 rerun 时传递 owner 的快照（即使为空也显式传递，节点不回到自己的 catalog 或 admin 的记录）；owner 快照读取失败时创建/代理 rerun 直接失败（`catalog_auth`），不会继续转发或回退。节点本地环境创建与 rerun 读取节点 catalog 中 `environment.Owner` 的记录。owner 未配置时不会注入 Codex 认证（并清理本功能写入的托管文件）。删除账号会同时删除其认证记录。
- **Dashboard**：管理员可在 Codex 认证页通过所属账号选择器查看/保存/清除/测试/下载任意账号的认证；manager 上的 guest 密码会话和拥有 `env:rw` 或 `catalog:rw` 的 guest token 管理自己的认证但没有该选择器；`cluster:r`/`catalog:r` 等只读 token 只显示自己的状态摘要与禁用的 **测试访问** 按钮。节点 listener 默认操作调用者自己的账号，管理员身份同样可以用 `?user=` 指定其他账号（节点 UI 没有账号选择器），但密码 guest 会话在节点上仍无权管理 Codex 认证。
- **升级与回滚**：旧单账号 `catalog.json` 加载为 admin 的记录。升级前依赖全局认证的 guest 属主环境，在 guest 配置自己的认证前不会获得 Codex 认证（可让 guest 配置认证或把环境改为 admin 属主）。v2 格式旧版二进制不可读，回滚旧镜像前必须同时恢复升级备份中的 `catalog.json`（会丢失升级后新增的按账号认证），否则旧版会在下次写入时覆盖按账号记录。
- **后端探测**：`*/test` 允许请求任意绝对 http(s) 地址（含内网/回环），manager 上的 guest 密码会话和具备自身写权限的 guest token 也能探测自己的后端；该操作不保存配置，错误详情最多 500 字符。

### 3.4 node-service 的当前范围

当前 `node-service` 已包含：

```text
node:identity:r
node:facts:r
node:instances:r/rw
node:networks:r/rw
node:datastores:r/rw
node:catalog:r
template:r/rw
image:r/rw
secret:r/rw
```

`node-service` 可用于直接访问节点的受限接口。PolarStar 管理节点需要单独的
`admin` scope。已签发令牌的权限不会随权限组定义更新，升级时应重新签发并替换登记凭据。


### 3.3.3 Guest 管理自己的环境、catalog 资源与客户机（manager，2026-12-19）

`GET /api/v1/cluster/envs` 和 `GET /api/v1/cluster/deployments` 分别列出环境参数和项目部署。
管理面的 Guest 密码会话可以调用 `POST /api/v1/cluster/envs/import`。使用令牌时需要环境写权限。
提交 `url`（HTTPS 仓库地址）及可选的 `ref`（分支或标签），
返回根目录下的 `env.json` 和 `env.<项目名>.json` 普通文件，按文件名排序。每个 `files[]` 条目包含 `path`，
有效清单提供 `draft`，无效清单提供 `error`。单文件上限为 1 MiB，单次预读上限为 16 MiB。
仅返回路径时可携带同一仓库和 `path` 再次请求。扫描不会保存参数，确认后逐项将选中的 `draft` 提交至 `POST /api/v1/cluster/envs`。
保存或复制环境参数时会移除 `node` 和 `members[].node`。历史参数或仓库清单中的节点也不会用于新部署。
`POST /api/v1/cluster/envs/{name}/placement` 使用部署写权限，返回 `defaults`、`envId`、`envRevision`、实例名和可选的就绪节点，不分配资源。
Dashboard 将编辑后的完整 `defaults` 作为 `parameters` 提交，携带来源标识和版本。单实例使用 `node`，
多实例使用 `memberNodes`。提交完整副本时不能同时指定 `source` 或 `overrides`，服务端不会再次拉取仓库。
项目 SSH 仓库需要 `project.auth.type=ssh_deploy_key` 和 `project.auth.secretRef`，自动化 SSH 仓库可以沿用该密钥。
删除环境参数后，已有项目部署仍按部署所有者校验，原路径可用于查询、重试、续期和删除。
向 `POST /api/v1/cluster/envs/{name}/deployments` 提交 `{"name":"run-1"}` 即可自动放置。
可用 `overrides.node` 指定默认节点，或用 `memberNodes` 按实例名选择节点，例如 `{"db":"node-a","web":"node-b"}`。
指定节点不会替换原有实例参数。
环境参数与项目部署各自保存顶层布尔字段 `public` 和可选的单个账号名 `sharedTo`，默认私有且不共享。
复制参数、从 Git 或本地 JSON 导入和新建部署均不继承来源的可见性。替换参数时同时省略两个字段会保留原来的可见性。
单独修改可见性时，提交 `{"public":false,"sharedTo":"bob"}` 可授予一个账号只读权限。
提交 `{"public":false}` 撤销共享，`{"public":true}` 公开并清除接收者。以下操作不增加参数版本。
参见[资源可见性与定向共享](visibility.md)。

- `PUT /api/v1/cluster/envs/{name}/visibility` 修改环境参数的可见性。
- `PUT /api/v1/cluster/envs/{name}/deployments/{deployment}/visibility` 修改指定部署的可见性。来源参数删除后仍使用原路径。

Guest 密码会话和仅具有 `env:rw` 的令牌可读取自己的记录、公开记录和共享给自己的记录，只能修改本账号的记录。
Guest 密码会话和 `env:rw` 令牌可对自己的参数或他人的 Public 参数调用 `POST .../clone`、`POST .../placement` 和 `POST .../deployments`。
参数副本和新部署归调用者，默认私有。模板、镜像和部署密钥仍按调用者校验。公开参数不授予修改或删除原参数的权限。
仅通过 Shared to 获得读取权限的账号不能调用上述三个接口。关联部署列表和计数按当前账号过滤。
公开部署包含该次配置快照，来源参数、客户机及引导日志独立鉴权。
`cluster:r` 保留跨账号读取权限，管理员和 `cluster:rw` 可跨账号修改可见性。

- **范围**：仅 PolarStar 管理面（10011）的 guest 密码会话；节点 listener 的 guest 密码会话仍只读（节点 Codex/目录管理仍由 admin 或带 scope 的 token 负责）。guest-owned token 的权限不变，仍按显式 scope（`env:rw`、`catalog:rw`、`image:rw` 等）控制。
- **环境**：manager guest 密码会话可以 `GET /api/v1/cluster/environments`（只看到自己的环境）、创建（`POST /api/v1/cluster/environments`，owner 固定为自己）、查看/日志、重命名式克隆（`POST .../{name}/clone`）、重试失败创建（`POST .../{name}/retry`）和删除（`DELETE .../{name}`，包括批量删除）自己名下的环境；其他 owner 的记录返回 404。创建向导的 `*/proxy/api/v1/environment/preflight` 也对该会话放行；环境创建仍只允许引用自己可见（自己或 public）的模板/镜像/密钥。
- **创建和克隆模板**时，Guest 从 `GET /api/v1/cluster/images?node={node}` 选择目标节点上的公共镜像或本人的私有镜像。仅定向共享的私有镜像可以查看，不能用于创建模板。管理面在转发创建请求前重新校验镜像权限，权限不足时返回 404。
- **Catalog**：manager guest 密码会话可以在节点代理上创建自己的模板/镜像/部署密钥（`POST /api/v1/nodes/{node}/proxy/api/v1/{template,image,secret,...}`）、读取/下载自己的镜像数据与部署密钥公钥、删除自己的资源、对自己资源执行 `catalog/copy`（分发）和 `PUT /api/v1/cluster/{resource}/{id}/owner`（owner 只能为自己，可切换 public/private）；manager 用所有权账本记录 owner=guest，节点侧仍由 manager service token 执行。他人资源在列表/详情中不可见或只读；guest 资源行显示行内操作，公开/他人资源不显示操作；catalog 任务历史对 guest 保持只读（不显示选择框/删除）。**私钥材料不经通用节点代理暴露**：`/proxy/api/v1/secret/{name}/private-key` 对非管理员会话/令牌统一 403（即使是 owner 或 public secret）；catalog copy 在 manager 内部直接用节点 service token 读取私钥，不经过该代理。**datastore 策略**：镜像是跨 owner 共享的基础设施写入目标，image 创建/上传与 catalog copy 的目标 datastore 仍按调用者可选择的 datastore 名称执行（与既有 `image:rw` token 行为一致，不额外按 datastore owner 拒绝）；guest UI 的 Add image 使用过滤后的聚合 datastore 列表（只显示 guest 可见的 datastore，不调用节点本地 legacy 列表），模板/镜像/密钥的引用仍按 owner/public 校验。
- **客户机**：manager guest 密码会话可以对**自己名下**的客户机执行生命周期操作（`POST /api/v1/cluster/instances/{id}/action`：start/shutdown/reset/destroy）、删除（`DELETE /api/v1/cluster/instances/{id}`）、设置 owner/可见性（`PUT /api/v1/cluster/instances/{id}/owner`，owner 只能为自己，可切换 public/private；不能转给其他账号），以及通过节点代理访问自己的客户机数据：镜像导出（`/proxy/api/v1/instance/{id}/export`）、诊断/日志/diff/bundle（`/proxy/api/v1/instance/{id}/...`）和 `GET/DELETE /proxy/api/v1/bundle/{id}`（按 bundle 的 `instanceUUID` 归属校验；`/api/v1/bundle` 集合仍不可用）。其他 owner 的客户机（即使是 public）对这些写操作、导出和诊断均返回 404；console/SSH 仍只对自己名下的客户机启用。guest-owned token 的权限不变，仍按 `guest:rw` 等显式 scope 控制。
- **审计**：manager guest 密码会话可读取自己的审计记录（`/api/audit`、`/api/audit/meta`、`/api/audit/export`）；`user` 过滤被强制为自己，`meta` 只返回自己的筛选维度，CSV 只导出自己的记录（§5.7）。guest-owned token 仍不可读。
- **节点可见性**：guest 密码会话可读取节点信息（`GET /api/v1/nodes`、`/api/v1/nodes/{node}`、`/api/v1/nodes/{node}/facts` 与 `/api/v1/cluster/health` 的节点摘要；名称/状态/标签/容量/事实概要，即使节点是 admin-owned/private），用于展示与选择环境/目录目标；**节点 service-token 元数据**（`/api/v1/nodes/{node}/token`）仍对 guest 密码会话返回 404，节点写操作仍拒绝。模板/镜像/密钥/网络/存储/客户机资源仍按 owner/public 过滤，默认 admin-owned 私有资源不会因节点可见而暴露。
- **仍拒绝**：节点/网络/存储写、创建客户机、其他 owner 客户机的写/导出/诊断、`node/instances` 与 `node/facts` 等节点管理代理、`/api/v1/bundle` 集合、任务记录删除、管理用户/其他账号 token/Codex 认证、`?user=<其他账号>`；`POST /api/v1/nodes` 等管理员接口仍 403。manager middleware 放行环境创建/克隆/删除、catalog copy、catalog 资源 owner 端点、catalog 节点代理路径、环境预检、自己客户机的 action/delete/owner 与实例/证据包代理；handler 再按对象归属校验，节点 listener 不挂载这些 manager 路由。
- **Dashboard**：guest 密码会话的环境页出现 **Create environment**（可复制自己或公开的环境参数，仅自己的环境支持删除和批量选择）；Catalog 页出现各资源页签的 Add 按钮，且只对自己拥有的 catalog 行显示 Distribute / Set owner / Download / Delete 操作；模板/镜像/密钥创建/访问走同一 manager 节点代理。客户机列表/详情显示全部 VM 操作，自己名下的 start/shutdown/reset/force off/delete/set owner/export image/diagnostics/console/SSH 按状态启用，其他人的按钮可见但禁用。原来的「只读」侧栏徽章不再显示（其他页面仍保持只读），节点壳不变。
- **验证**：Go 测试覆盖 manager guest 密码会话的环境创建/克隆/删除、catalog 代理创建/下载/删除、owner/visibility、catalog copy 校验、自己客户机的 action/delete/owner/export/diagnostics 与非 owner 拒绝、middleware allow-list；浏览器覆盖 guest 创建环境、创建模板、分发/设置 owner/删除自己的资源、自己客户机操作、他人操作禁用、任务页只读；live 权限套件覆盖 guest 密码会话的 deploy key 创建/公钥下载/设置 owner/删除、环境/目录授权校验、自己客户机电源操作/owner/诊断与 admin-owned 资源拒绝。节点 listener 的 guest 密码拒绝仍由 Go 测试覆盖。

## 4. LightStar 节点 API

### 4.1 分层总览

| 层 | 路径前缀 | 用途 | 主要授权 |
|---|---|---|---|
| 公共 | `/api/health`、`/ui/login`、`/ui/console`、`/ext/ws/graphics` | 健康检查、登录、控制台壳 | 中间件放行；具体 handler 再校验 |
| Legacy Dashboard | `/api/*` | 节点本地 Dashboard 资源管理 | admin 角色；guest 权限文件 + 归属；token 仅少量元数据例外 |
| Automation v1 | `/api/v1/*`（不含 `/api/v1/node/*`） | 模板、镜像、deploy key、实例、环境、任务、事件、证据 | `requireScope` / 归属检查 |
| Federation v1 | `/api/v1/node/*` | 给 manager 的节点联邦 API | `nodeScopeAllowed`：admin 会话或对应 `node:*` scope |
| Token/用户 | `/api/v1/token`、`/api/v1/token/self`、`/api/user` | 节点本地 token、用户管理 | admin 角色 + `admin` scope（token 管理）；节点上 guest 自助管理不开放 |
| WebSocket | `/ext/ws/graphics`、`/ext/ws/proxy/*` | noVNC / WebSSH | 会话/token 身份 + 实例归属/SSH host 授权 |

### 4.2 Legacy Dashboard API

典型路由：

- `/api/instance*`：实例列表、详情、启动/关机/暂停/快照/磁盘/网卡/图形等；
- `/api/network*`：网络、网桥、VLAN/VXLAN、lease、stats；
- `/api/datastore*`：存储池、卷、启停、清理、stats；
- `/api/hyper*`：节点状态、历史、静态信息；
- `/api/user*`、`/api/me`：节点用户；
- `/api/audit*`：审计；
- `/api/iso`、`/api/physical`、`/api/sriov`、`/api/proxy/tcp`、`/api/upload*` 等。

授权特点：

- admin 会话直接放行；
- guest 会话必须匹配 `permission.json` 的 path/method 规则，并由 handler 再做实例归属检查；
- token 身份不再继承 owner 的 `Type` 放行 legacy，而是走 `pkg/http/legacy_token.go` 的统一 scope 映射（见 §4.7）：admin scope 全权放行；`/api/me` 任意 token；`/api/user*`、`/api/audit*` 仅 admin scope（user handler 还要求 admin owner 角色）；资源路径映射到 `instance:*`/`node:instances:*`、`node:networks:*`、`node:datastores:*`、`image/template/node:datastores`、`node:facts:r` 等；未映射路径 admin-only；
- token 元数据例外保留：GET `/api/bridge` 需要 `template:rw`（或 `node:networks:r`），GET `/api/datastore` 需要 `image:rw`（或 `node:datastores:r`）。

### 4.3 Automation v1

主要端点组：

| 组 | 端点 |
|---|---|
| 模板 | `GET/POST /api/v1/template`、`DELETE /api/v1/template/{name}` |
| 镜像 | `GET/POST /api/v1/image`、`POST /api/v1/image/upload`、`POST /api/v1/image/download`、`POST /api/v1/image/preflight`、`POST /api/v1/instance/{id}/export`（关机客户机磁盘展平并注册为镜像，需 `instance:rw` + `image:rw`）、`DELETE /api/v1/image/{name}` |
| deploy key | `GET/POST /api/v1/secret`、`GET /api/v1/secret/{name}/public-key`、`GET /api/v1/secret/{name}/private-key`（catalog sync 导出，`secret:rw`）、`POST /api/v1/secret/import`（catalog sync 导入，`secret:rw`）、`DELETE /api/v1/secret/{name}` |
| 实例 | `GET/POST /api/v1/instance`、`POST /api/v1/instance/batch`、`GET /api/v1/instance/{id}`（UUID 或名称）、`POST /api/v1/instance/{id}/action`（`start`/`stop`/`force-stop`/`suspend`/`resume`/`reset`，`instance:rw`）、`POST /api/v1/instance/{id}/renew`（续期）、`DELETE /api/v1/instance/{id}`（`?force=true` 先关机）、`DELETE /api/v1/instance?label=...&confirm=true`（按 label 批量回收，默认 dry-run）、`POST /api/v1/instance/gc`（立即跑一次到期回收，默认 dry-run）、`PUT /api/v1/instance/{id}/owner` |
| 项目环境 | `/api/v1/environment`、`/api/v1/environment/{name}/...`（含 preflight、ssh、clone、bundle、log、diagnostics、bootstrap/rerun、renew）、`POST /api/v1/environment/gc`（到期回收，默认 dry-run） |
| 任务 | `/api/v1/task`、`/api/v1/task/{id}` |
| 事件/证据 | `/api/v1/events`、`/api/v1/bundle/...` |
| token | `/api/v1/token`、`/api/v1/token/self`、`/api/v1/token/{id}` |

授权特点：

- `requireScope`：匿名 401；token 需要命中 scope；密码/会话身份还要求 admin 角色；
- 实例/环境等资源 handler 还会调用 `CanAccessInstance` / 环境归属检查；
- 默认对读取宽松，写入严格；`template:r`、`image:r` 的读取在很多 handler 中对已认证身份开放，但写操作要求 RW scope。

生命周期（`lifecycle`）：实例创建（`POST /api/v1/instance`、`batch`、PolarStar 集群创建）接受 `lifecycle` 字段，取值 `ephemeral`（默认，一次性测试机）或 `persistent`（开发机，跨空闲期保留、连接时唤醒）；非法值 422 `invalid_lifecycle`。该字段保存在节点 `instances.json`（不是 domain XML），并在 `GET /api/v1/instance`、`/by-name/{name}`、`/{id}` 以及 `action` 响应里回填（无记录的旧实例读作 `ephemeral`）。`POST /api/v1/instance/{id}/action` 返回 `{message,action,name,uuid,lifecycle}`，调用方随后用 `GET /api/v1/instance/{id}` 轮询状态；`stop` 为 ACPI 关机、`force-stop` 为强制断电、`suspend`/`resume` 对应 libvirt 挂起/恢复，失败返回 500 `action_failed`、未知动作 400 `invalid_action`。

TTL 与回收（LS-1a/1b）：创建/批量/集群创建接受 `ttl`（如 `30m`）或绝对 `expiresAt`（两者只能取其一，最大 30 天；非法 422 `invalid_ttl`），解析成 RFC3339 写入 `instances.json` 的 `expiresAt`，并在实例读接口回填。`POST /api/v1/instance/{id}/renew` 用同样的 `ttl`/`expiresAt` 续期（也可用查询参数），返回 `{name,expiresAt}`。节点上 `pkg/janitor` 按 `-janitor`（默认 30s，0 关闭）周期扫描：到期实例先关机再走 Dashboard 同款删除（磁盘、快照、autostart、端口映射、seed/console 目录），随后删除 `instances.json` 元数据与指向它的环境记录，并发出 `instance.expired` 事件；单个实例失败不影响其余，失败项记日志。`DELETE /api/v1/instance?label=k=v&confirm=true` 是批量回收：默认 dry-run 返回 `matched[]`，`confirm=true` 后返回 `deleted[]`/`failed[]`；`all=true` 才允许不带 label。`POST /api/v1/instance/gc` 立即跑一次到期回收，同样默认 dry-run（`confirm=true` 执行）。以上写操作都要求 `instance:rw`，批量回收只覆盖调用者可访问的实例。

批量创建的失败补偿：`POST /api/v1/instance/batch` 在某个成员创建失败时默认回滚已创建的成员（关机 → Dashboard 同款删除 → 清元数据/环境记录），任务 `error` 里记录回滚数量；`partialOk: true` 保留已创建成员，`keep: true` 保留现场供排查。实例创建成功但元数据落盘失败时同样补偿删除该 guest，避免留下"清单里不存在"的机器。

**环境 TTL** 适用于 `POST /api/v1/environment` 和 `POST /api/v1/cluster/environments`。
新建环境默认保留 365 天。可选 `ttl`（例如 `30m`、`2h`、`30d`）或 RFC3339 格式的
`expiresAt`，两者互斥，均不得超过从现在起 365 天。非法请求返回 422 `invalid_ttl`。
使用 `POST /api/v1/environment/{name}/renew` 或
`POST /api/v1/cluster/environments/{name}/renew` 续约，新到期时间必须晚于原到期时间。
管理面按环境归属校验写权限，托管部署到期后逐台请求正常关机，保留部署、虚拟机、磁盘和网络。
节点本地环境由节点回收，可用 `POST /api/v1/environment/gc` 预览，`confirm=true` 执行。
管理面默认每 30 秒扫描一次，`-janitor 0` 可关闭扫描。确认到期部署的虚拟机已关机后发出 `environment.expired` 事件。

托管部署支持 `POST /api/v1/cluster/envs/{name}/deployments/{deployment}/power`。
请求体示例为 `{"action":"reboot","targets":[{"node":"node-a","instance":"uuid-1"}]}`。
支持 `start`、`shutdown` 和 `reboot`。权限沿用部署写入权限，并检查实例归属。可通过
`If-Match` 校验部署版本。管理端拒绝重复目标和非本部署成员，按节点、UUID 和环境标签核验虚拟机。
响应中的 `items` 按请求顺序返回每台实例的处理结果。`submitted` 表示节点已接收操作请求。
重启时会等待正常关机，超时、部署到期或身份校验失败时不会继续开机。

### 4.4 Federation v1

端点：

```text
/api/v1/node/identity
/api/v1/node/facts
/api/v1/node/history
/api/v1/node/history/interval
/api/v1/node/instances
/api/v1/node/instances/{id}
/api/v1/node/instances/{id}/action
/api/v1/node/instances/{id}
/api/v1/node/networks
/api/v1/node/networks/{name}
/api/v1/node/networks/{name}/action
/api/v1/node/networks/{name}/dns
/api/v1/node/images/{name}/data
/api/v1/node/datastores
/api/v1/node/datastores/{name}
/api/v1/node/datastores/{name}/volumes
/api/v1/node/datastores/{name}/stats
/api/v1/node/templates
/api/v1/node/images
/api/v1/node/environments
/api/v1/node/automation/environments
/api/v1/node/automation/environments/{name}
/api/v1/node/topology/segments
/api/v1/node/topology/segments/{vni}
```

`.../stats`（datastore 与 network）接受 `?range=1h|6h|24h`，默认 `1h`：1h 返回 30s 原始采样点，6h 按 1min、24h 按 5min 聚合（保留 24h 历史）；非法值返回 422 `invalid_range`，manager 的 `/api/v1/cluster/.../stats` 校验后把 `range` 原样透传给节点。

授权：

- admin 会话：允许；但 `/api/v1/node/topology/segments` 只接受带对应 scope 的节点 service token，无 token 的管理员会话返回 403；
- token：必须具有精确的 `node:identity:r`、`node:facts:r`、`node:instances:r/rw`、`node:networks:r/rw`、`node:datastores:r/rw`、`node:catalog:r` 等 scope；
- 节点环境的 `attachment`（模板选中的 VXLAN 网络成员）除 `node:instances:rw` 外还需要 `node:networks:rw`；环境创建时 manager 读取模板需要 `node:catalog:r`；拓扑段读写沿用 `node:networks:r/rw`，没有单独的 `node:topology:*` scope；
- guest 会话：不允许；
- 不按实例归属过滤：federation 面向机器身份，默认看到本节点全部资源。

### 4.5 Token 与用户 API

- `/api/v1/token`：创建、列表、删除节点本地 token；
- `/api/v1/token/self`：token 自描述，返回 name、owner、scopes、groups、expiry；
- `/api/user`、`/api/user/{name}/token`：节点本地用户与 token 管理；
- 节点 token 管理要求 admin 角色 + `admin` scope；`self` 仅要求 token 身份。PolarStar 管理面的 `/api/v1/token` 例外地允许 guest 自助管理自己的 token（见 §3.3.1），节点 listener 不开放该自助入口。
- legacy `/api/user*` 对 token 身份同样要求 admin 角色 + `admin` scope（管理员会话不受影响）；因此 admin-owned `cluster:r` token 不能读取用户列表或通过 `/api/user/{name}/token` 签发 token。

### 4.6 WebSocket

- `/ext/ws/graphics`：noVNC；`CanAccessInstance` 校验实例归属；
- `/ext/ws/proxy/{target}`：WebSSH；校验目标 host 是否属于可访问实例；
- 图形/SSH 的审计记录见节点 audit。

### 4.7 节点侧的授权顺序

```text
1. 公共路径？ -> 放行
2. 未认证？   -> /ui 跳登录，其他 401
3. token 身份且非 /api/v1 /api/* -> nodeLegacyTokenAllowed 统一 scope 映射（§4.2）；拒绝则 403 JSON
4. 是否 /api/v1/ token？ -> 交给 handler 按 scope 判定
5. 是否 token 元数据例外？ -> GET bridge/datastore 按 scope 放行（已在映射中处理）
6. 管理员会话（或 manager 读取的 guest）-> 放行 legacy
7. guest 权限文件是否允许？ -> 允许 / 403
8. handler 内部再做归属、scope、节点目标校验
```

token 在 legacy `/api/*` 上不再靠 owner 角色 `admin` 放行（§10.1 已修复）；manager 侧的 `/api/user*` 在 handler 中额外检查 admin 角色 + admin scope，`/api/audit*` 保留“管理员角色 + 集群读取”例外（admin-owned `cluster:r` token 仍可只读审计）。

## 5. PolarStar 管理面 API

### 5.1 分层总览

| 层 | 路径 | 用途 | 授权 |
|---|---|---|---|
| 公共 | `/api/health`、静态资源、`/ui/login` | 健康检查、登录 | 放行 |
| UI | `/ui`、`/ui/console` | PolarStar Dashboard、控制台 | `/ui` 按身份和权限显示页面，控制台授权见 §5.6 |
| 节点注册/生命周期 | `/api/v1/nodes*` | 注册、编辑、删除、probe、disable/enable、drain、maintenance、quarantine、facts、token 自检 | `clusterAccessAllowed`（guest 会话只读） |
| 聚合读/typed 写 | `/api/v1/cluster/*` | 实例、网络、存储、模板、镜像、环境、任务、健康 | 集群权限或对应资源权限（见 §5.2） |
| 邮件发送/接收设置 | `/api/v1/cluster/alerts*` | SMTP 发送配置、全局测试、用户邮箱接收订阅与投递记录 | 全局发送设置/投递记录：`cluster:r` 读取、`cluster:rw` 修改/测试；用户邮箱清单与指定用户测试需 `cluster:rw`；`/subscription` 允许任一已认证账号修改自己的接收设置，manager guest 密码会话仅能写/测试自己的订阅 |
| Manager 用户/token | `/api/user`、`/api/v1/token` | PolarStar 自己的用户与 token | 管理员会话；token 访问 `/api/user*` 还须 admin owner 角色 + `admin` scope；`/api/v1/token` 另外允许 guest 密码会话/guest token 自助管理自己的 token（§3.3.1）；`/api/me` 任意 token |
| Manager 审计 | `/api/audit`、`/api/audit/meta`、`/api/audit/export` | 管理面自己的写操作审计（含归属到节点的转发写） | admin 会话/具备集群读取权限的管理员令牌；manager guest 密码会话仅自己的记录（见 §5.7） |
| 通用代理 | `/api/v1/nodes/{node}/proxy/api/...`、`.../proxy/ext/...` | 鉴权后通过节点凭据调用目标 API | admin 会话或资源/cluster token（token 只能代理自己可见/有权限的资源项，集合 GET/HEAD 一律 403）；manager guest 密码会话仅限 catalog 资源、环境预检、自己客户机的实例路径（export/diagnostics/logs/diff/bundle 等）与归属自己的证据包条目，且只操作自己的资源（§3.3.3）；私钥材料对非管理员一律 403（§5.5） |
| 代理 WS | `/api/v1/nodes/{node}/proxy/ext/ws/graphics`、`.../ws/proxy/{target}` | 跨节点 noVNC / WebSSH | 同控制台（见 §5.6） |

### 5.2 clusterAccessAllowed

管理面的 HTTP 接口通过 `authorizeCluster` 检查集群权限。下列目录、环境、成员客户机和任务接口接受相应的资源 scope。

```text
未认证                                  -> 401
admin 会话                              -> 允许（读写）
guest 会话 + GET/HEAD                   -> 允许（只读）
guest 会话 + 写                         -> 403（administrator or cluster:rw access required）
token 且有 admin / cluster:rw          -> 允许（读写）
token 且有 cluster:r，且 GET/HEAD      -> 允许（只读）
token 且有 catalog:r                   -> GET templates、images、secrets
token 且有 env:rw                      -> 本账号托管环境读写、引导日志查询，继承 guest:rw
其他                                    -> 403
```

上表是通用集群权限检查。普通用户还能通过限定的自助接口访问自己的资源。
[通用代理](../pkg/http/api/cluster_proxy.go)先用 `ManagerGuestProxyAllowed` 检查普通
会话可申请的路径，再由 `proxyOwnerGuard` 核对资源权限。节点管理员令牌的能力
不能用来扩大管理面用户的权限。仅配置 `node-service` 权限组时，管理面会在凭据检查阶段拒绝代理，返回 `node_auth`。

同时设置：

- `X-LightStar-Request-Id`；
- `Cache-Control: no-store`；
- 请求 ID 会透传给节点，供 manager/node 审计关联。

### 5.3 节点注册与生命周期 API

| 方法 | 路径 | 说明 | 权限 |
|---|---|---|---|
| GET | `/api/v1/nodes` | 节点列表 | cluster:r 或 admin |
| POST | `/api/v1/nodes` | 注册节点 | cluster:rw / admin |
| GET | `/api/v1/nodes/{node}` | 节点详情 | cluster:r / admin |
| PATCH | `/api/v1/nodes/{node}` | 编辑 URL/token/labels 等 | cluster:rw / admin |
| DELETE | `/api/v1/nodes/{node}` | 删除登记 | cluster:rw / admin |
| POST | `/api/v1/nodes/{node}/probe` | 立即探测 | cluster:rw / admin |
| POST | `/api/v1/nodes/{node}/disable` | 停用 | cluster:rw / admin |
| POST | `/api/v1/nodes/{node}/enable` | 启用并立即探测 | cluster:rw / admin |
| POST | `/api/v1/nodes/{node}/drain` | 进入 drain | cluster:rw / admin |
| POST | `/api/v1/nodes/{node}/undrain` | 退出 drain | cluster:rw / admin |
| POST | `/api/v1/nodes/{node}/maintenance` | 维护模式 | cluster:rw / admin |
| POST | `/api/v1/nodes/{node}/quarantine` | 隔离 | cluster:rw / admin |
| POST | `/api/v1/nodes/{node}/release` | 解除隔离 | cluster:rw / admin |
| PUT | `/api/v1/nodes/{node}/history/interval` | 修改节点资源采样间隔，请求体 `{"interval":30}`，可选 5、10、15、30、60 秒；节点写入配置目录的 `host-history.json` 并立即唤醒采集循环 | cluster:rw / admin |
| GET | `/api/v1/cluster/dashboard/history?node={node}&range=2h&width=600` | 单节点资源趋势。将 `node={node}` 换为 `scope=all` 汇总可见节点，返回参与数 `reporting` 和总数 `total`。仪表盘提供 2h（默认）、8h、24h、48h，接口兼容 15m、1h、6h，图宽支持 120–1000。返回当前采样间隔（默认 10 秒）、绘图步长、各段峰值和最新值，网络收发和磁盘读写（`diskRead`、`diskWrite`）单位为 B/s，磁盘使用率 `disk` 为百分比，负值代表缺失 | 与仪表盘和节点可见性一致，节点端需 node:facts:r |
| GET | `/api/v1/nodes/{node}/facts` | 节点事实 | cluster:r / admin |
| GET | `/api/v1/nodes/{node}/token` | 查看节点 service token 的 scope（不返回明文）；与 `/api/v1/nodes/{node}` 一样受节点可见性过滤（不可见返回 404 `node_not_found`） | cluster:r / admin（或可见该节点的资源 scope token） |

### 5.4 聚合读与 typed 写

`/api/v1/cluster/*` 的典型端点：

| 组 | 端点 |
|---|---|
| 实例 | `GET /api/v1/cluster/instances`、`GET .../instances/{id}`、`GET .../instances/by-name/{name}`、`POST .../instances`、`POST .../instances/{id}/action`、`PUT .../instances/{id}/owner`、`DELETE .../instances/{id}` |
| 网络 | `GET /api/v1/cluster/networks`、`.../networks/{name}`、`POST .../networks`、`.../networks/{name}/action`、`PUT .../networks/{name}/dns?node={node}`、`DELETE .../networks/{name}` |
| 存储 | `GET /api/v1/cluster/datastores`、`.../datastores/{name}`、`.../volumes`、`.../stats`、`DELETE` 存储池/卷 |
| 目录 | `GET /api/v1/cluster/templates`、`GET /api/v1/cluster/images`、`GET /api/v1/cluster/secrets` |
| 集群环境 | `GET/POST /api/v1/cluster/environments`、`GET/DELETE .../environments/{name}`、`POST .../clone`、`POST .../{name}/retry`（重试失败创建）、`POST .../{name}/renew`（续期） |
| 集群任务 | `GET /api/v1/cluster/tasks`、`GET/DELETE /api/v1/cluster/tasks/{id}`（DELETE 仅删除已完成/失败记录） |
| Catalog 分发 | `POST /api/v1/cluster/catalog/copy`（202 + `ct-` 任务，op `cluster.catalog.copy`） |
| 邮件发送/接收设置 | `GET/PUT /api/v1/cluster/alerts/settings`（发送配置）、`POST .../settings/test`（请求体可选 `{"username":"alice"}` 测试该用户接收邮箱）、`GET .../alerts/users`（账号及当前接收设置）、`PUT .../alerts/users/{username}`（管理员设置 guest 接收邮箱）、`GET/PUT .../alerts/subscription`（当前账号接收设置）、`POST .../subscription/test`、`GET /api/v1/cluster/alerts?limit=100` |
| 健康 | `GET /api/v1/cluster/health` |

独立 PolarStar 的管理员可在首次接入前使用下方的 [OpenLAN 连接设置](openlan.md)接口。
未挂载凭据且尚未保存连接时，`GET/PUT /api/v1/cluster/openlan` 返回 `404 openlan_not_configured`。
成功响应中的 `consolePort` 是 Switch 的 HTTPS 端口。若返回 `consoleURL`，Dashboard 优先用该地址打开独立控制台。
Dashboard 点击「应用」直接提交 PUT，服务端在写入前校验配置。
API 客户端可选用 `POST /api/v1/cluster/openlan/plan` 预览。若随 PUT 提交预览返回的
`revision`，当前配置或目标网段发生变化时返回 `409 openlan_changed`。
读取和修改 OpenLAN 网络配置均要求管理员身份。使用 API Token 时还须有 `admin` scope。节点服务 Token
需有 `node:networks:r`。只在管理端读取 OpenLAN 的专用 `network-admin` Token，范围限 `polar`。

预览和应用均提交完整的 `nodes`（最多 64 个注册节点）及 `openvpnSubnet`。
启用 VPN 时省略 `snat` 默认使用 `openvpn`。可选的 `listen` 支持 `IPv4:端口` 或 `:1194`，
省略时保留已有监听。停用需显式提交 `{"nodes":[],"snat":"disable","openvpnSubnet":""}`。
防火墙与实例 SSH 授权由 OpenLAN 管理。以下接口的前缀为 `/api/v1/cluster/openlan`。
使用密码登录的 Guest 也可调用 `GET /lease`、`POST /lease/renew` 和 `POST /profile`。
这三个接口只操作登录者的 VPN 账户。Guest 租期响应中的 `canDownload` 表示当前能否签发配置。
Guest 无法查看控制台、连接设置和发布路由，资源范围的 Token 不获得 VPN 权限。

| 接口 | 操作 |
| --- | --- |
| `GET /connection` | 查看 HTTPS 地址、网络名称、网桥地址、凭据来源及 `insecure` 状态。首次手动配置只需 URL 和 Token，CA 可选。不会返回密钥或证书内容 |
| `POST /connection/test` | 验证候选连接，不写入配置。与保存和创建接口一样，仅修改 URL 时省略或留空 `token` 会向新地址发送当前 Token |
| `PUT /connection` | 验证后保存连接。默认校验证书，`insecure=true` 跳过校验。仅修改 URL 可沿用 Token。更换 CA 或开启 `insecure` 须重新传入 Token。传 `{"reset":true}` 恢复部署配置 |
| `POST /connection/create` | 确认缺失后创建专用网络，默认网桥 `169.254.169.254/32`，开启 `snat=openvpn`。可选的 `createToken` 仅本次使用 |
| `GET /lease` | 只查询当前登录名对应的 `用户名@polar`，返回 `account`、`exists`、`expired` 和可选的 RFC 3339 时间 `leaseTime`。账户存在时返回 `client.state`（`online`、`offline` 或 `unknown`），在线时可含 VPN 地址 `client.address` 和 RFC 3339 登录时间 `client.connectedAt`。可续期时 `renewal` 提供 `baseDate`、`defaultDate`、`maxDate` |
| `POST /lease/renew` | 提交查询到的 `leaseTime` 和 `renewDate`（`YYYY-MM-DD`）。日期必须晚于基准日，最远为今天后 365 天，越界返回 `422`。默认日期顺延 7 天并受上限约束。账户缺失或租期已变化返回 `409 openlan_lease_changed` |
| `POST /profile` | 需请求头 `X-PolarStar-Profile: rotate`。默认 `format=inline` 返回 `polar.ovpn`。`?format=compatible` 返回 `polar.zip`，含 `polar.ovpn`、`polar-auto.ovpn` 和 `auth.txt`。每次签发只轮换一次当前登录者的 VPN 口令，附件禁止缓存 |

删除虚拟网络时，节点和管理端会检查模板引用。优先按网络名匹配，只有网桥的旧网卡
按网桥匹配。若存在引用，返回 `409 network_in_use` 和 `error.forceAllowed=true`。
管理员可在 `error.templates` 中查看模板名称。确认影响后，可在删除请求中添加
`force=true` 查询参数，例如 `DELETE /api/v1/cluster/networks/lab?node=node-a&force=true`。
该参数也适用于节点 DELETE、`remove` 操作和旧版 Dashboard 删除接口。强制删除不改变
权限检查，不修改模板，也不能删除仍有环境使用的托管 VXLAN 网络。

`PUT /api/v1/cluster/networks/{name}/dns?node={node}` 只修改 NAT 网络的上游 DNS 和本地域名。
请求体如 `{"dns":["192.0.2.53","2001:db8::53"],"domain":"lab.lan"}`。省略字段保留原值，
`{"dns":[],"domain":""}` 清空两项。管理面校验网络写权限和归属，转发到远程节点时需要
`node:networks:rw`。配置有变化时，活动网络会重启，可能短暂影响客户机连接。

授权：

- 仅持有 `env-automation` 时，环境列表来自管理面账本。详情、删除、克隆和续期均检查环境所有者，其他账号的环境返回 404。权限按账号划分，同一账号的令牌共享该账号的环境。
- `GET /api/v1/cluster/environments/{name}/log` 读取 bootstrap 输出。多成员环境用 `?member=<成员名>` 选择成员。管理面核对成员的节点、UUID、实例名、所有者和环境标签。创建任务完成后，客户机内的 clone 和 post-create 仍可能运行。
- `env:rw` 在鉴权时单向继承 `guest:rw`，适用于已有令牌。权限组展开结果、令牌记录和自助签发的 scope 子集检查保持不变。仅有 `guest:rw` 时不能管理环境。

| 客户机接口（前缀为 `/api/v1/cluster/instances`） | 可执行操作 |
|---|---|
| `GET /`、`POST /` | 列出可见客户机、创建本账号的独立客户机 |
| `GET /{uuid}`、`GET /by-name/{name}?node=<节点>` | 读取可见客户机的详情 |
| `GET /{uuid}/usage`、`GET /{uuid}/snapshots`、`GET /{uuid}/ssh` | 查看用量、快照列表和 SSH 连接信息 |
| `POST /{uuid}/action` | `start`、`shutdown`、`reset`、`suspend`、`resume`、`destroy`（强制关机） |
| `DELETE /{uuid}?node=<节点>` | 删除已关机的客户机。如果属于托管环境，成员标记为 `deleted`，环境标记为 `degraded` |

- `env:rw` 可对本账号的环境成员及独立客户机使用 `GET` 和 `POST /api/v1/nodes/{node}/proxy/api/v1/instance/{uuid}/bundle` 查询和采集证据包。按证据包 ID 访问文件单独鉴权。
- `env:rw` 可读取节点、存储和健康信息，查询节点任务和本账号的集群任务，删除本账号已结束的集群任务。它不授予网络、镜像或集群管理写权限。
- 权限组可叠加。额外授予 `cluster:r` 会扩大读取范围，环境写入仍限本账号。需要最小权限时只选 `env-automation`。
- 写操作还要求具体节点可用（disabled/quarantine/maintenance 门禁）；
- **public 只读**：`owner=admin, public=true` 或 owner 为其他账号的公开资源，对非 owner 只读；typed 客户机 `action`/`DELETE` 对非 owner 的 public 客户机返回 404 `instance_not_found`（owner 与管理员可用，代理路径同样写时要求 owner）。
- manager 的聚合读返回 `nodes[]`、`errors[]`、`partial`、`metadata`，不因一个节点失败而整体失败。

### 5.4.1 Catalog 跨节点分发（copy）

`POST /api/v1/cluster/catalog/copy` 把一个或多个 node 的 deploy key / image / template 复制到另一个 node（旧路径 `/catalog/sync` 已更名为 `/catalog/copy`）：

```json
{"target":"node-b",
 "groups":[{"source":"node-a","resources":["images","templates"],
            "names":{"images":["ubuntu"],"templates":["ubuntu-24.04"]}},
           {"source":"node-c","resources":["secrets"],"names":{"secrets":["gh-deploy"]}}],
 "datastore":""}
```

- **整批只创建一个 `ct-` 任务**：接口先校验目标节点、每个源节点的门禁和目标 datastore，然后立即返回 `202`；复制在 manager 后台按 `groups` 顺序执行，请求结束不影响任务，客户端可关闭对话框、断开连接，再用 `GET /api/v1/cluster/tasks/{id}` 跟踪；PolarStar 任务中心同时聚合节点任务与 manager 的 `ct-` 任务（`node` 显示为 `PolarStar`），已完成/失败的 `ct-` 任务可通过 `DELETE /api/v1/cluster/tasks/{id}` 清理记录；
- 单源调用方仍可发 `{"source","resources","names"}`（等价于一个 group）；同一源节点在 `groups` 里出现多次会合并（资源取并集、`names` 取并集，先出现的顺序优先）；
- 只复制目标节点不存在的同名资源，重复执行幂等（已有项记为 skipped，不覆盖、不删除）；
- 带控制台密码的模板在分发时保留原密码。PolarStar 使用两端节点的 admin Bearer token 通过 HTTPS 直连 `POST /api/v1/node/automation/template-transfer/export` 和 `.../import` 转交 bcrypt 哈希。节点代理、交互会话及普通模板 API 均不提供哈希。任一节点不支持时，该模板分发失败。
- 每个 group 内固定依赖顺序 `secrets → images → templates`（模板引用镜像）；`names` 为空表示全量；
- PolarStar Catalog 的每个分发入口都只提交所选条目：行 Actions 的 Distribute、详情弹窗的 Distribute 或批量栏的 Distribute 都按源节点分组后一次提交，模板会一并提交它引用的镜像（`resources:["images","templates"]`）；
- `datastore` 仅用于 image：为空时优先目标节点同名 datastore，否则第一个可用 datastore；
- 返回 `202 {"taskId":"ct-...","sources":["node-a","node-c"],"source":"node-a","target":"node-b","state":"pending"}`（`source` 仅在单源请求中出现，保留给旧调用方），任务可通过 `GET /api/v1/cluster/tasks/{id}` 轮询；`items` 逐项记录 `secret/x: created|skipped|failed: ...`，多源任务带源节点前缀（`node-a/image/ubuntu: created`），`stage` 为 `secrets|images|templates|done`；
- 实现路径：manager 用节点 service token 读源节点 automation API（secret 列表/私钥导出、image 列表、template 列表），把 image 字节从 `GET /api/v1/node/images/{name}/data` 流式转发到目标节点 `POST /api/v1/image/upload`，再用目标节点 automation API 创建 secret/template；
- 授权：`cluster:rw` token 或 admin 会话；源/目标节点需为 `service_token` 接入的新版本节点（旧节点缺 automation/新端点会逐项失败并提示 `capability_missing`），目标节点处于 disabled/quarantine/maintenance/legacy_basic 时直接拒绝；
- 安全：私钥导出/导入只允许 `secret:rw`（manager 的 node service token），私钥不写 manager 磁盘、不入日志；所有目标写操作由节点审计（`token:<name>`）。该接口适合受信节点之间分发，不用于跨租户复制凭据。

### 5.5 通用代理

路径：

```text
/api/v1/nodes/{node}/proxy/{rest}
```

其中 `rest` 只能以 `/api/` 或 `/ext/` 开头，且拒绝 `..` 路径穿越。

处理流程：

1. `Cluster.Proxy` 检查管理面调用者。普通密码会话只能请求允许的目录、环境预检、客户机和证据包路径，仍需检查对象权限。
2. 节点状态检查：
   - disabled -> 409 `node_disabled`；
   - quarantine -> 409 `node_quarantined`；
   - maintenance 且非 GET/HEAD -> 409 `node_maintenance`；
   - unreachable -> 503；
   - 旧 Basic 凭据无法通过管理面校验，返回 `node_auth`。
3. 拒绝 `Upgrade` 请求（WS 走专用路由）；
4. 拒绝 `X-LightStar-Proxy-Depth` 非空（防代理环路）；
5. `proxyOwnerGuard` 按角色、scope 和对象授权。非管理员不能代理集合查询。所有人都通过管理面接口变更归属，代理拒绝 `PUT .../owner`。资源创建请求剔除管理面 `owner`、`public` 和 `sharedTo`。
6. 不转发调用者的 `Authorization` 和 `Cookie`。管理面根据目标节点重建认证头，标准部署使用节点 Admin Token。
7. 转发 `X-LightStar-Request-Id`、`Idempotency-Key`；
8. 响应 401/403 收口为 `node_auth`，5xx 收口为 `node_error`；
9. 写操作后失效该节点的聚合缓存。

### 5.6 跨节点 WebSocket

- 路由：`/api/v1/nodes/{node}/proxy/ext/ws/graphics`、`.../ws/proxy/{target}`；
- 管理员会话和具备集群读取权限的管理员令牌可访问任意客户机。guest 密码会话仅能访问自己名下的客户机。`env-automation` 令牌访问控制台和 WebSSH 时也要通过客户机归属校验。
- 节点侧用节点 service token 打开 WS；
- manager 记录 WS 审计记录（打开/拒绝/节点不存在/拨号失败等）。

### 5.7 Manager 审计 API

manager listener 注册的是 `Manager: true` 版本（读管理面自己的记录）；节点 listener 的
`/api/audit*` 保持既有语义（见本节末）。

| 方法 | 路径 | 说明 | 授权 |
|---|---|---|---|
| GET | `/api/audit` | 分页读取管理面审计，按时间倒序 | 管理员；manager guest 密码会话（仅自己） |
| GET | `/api/audit/meta` | 返回 `users`、`actions`、`nodes` 三个去重排序后的筛选值（`nodes` 为 manager 独有） | 管理员；manager guest 密码会话（仅自己记录的分面） |
| GET | `/api/audit/export` | 把匹配筛选的全部记录导出为 CSV 附件 | 管理员；manager guest 密码会话（仅自己） |

管理员会话可以读取全部审计记录；使用令牌时还须具备集群读取权限（`cluster:r`、`cluster:rw`
或 `admin`）。**manager guest 密码会话**也可以读取自己的记录：`GET`、`meta`、CSV `export` 均
强制/收窄到 `user == 自己`，`?user=<其他账号>` 被覆盖；`meta.users` 只返回自己，`actions`/`nodes`
仅来自自己的记录。guest-owned token 和只有资源权限的令牌仍返回 403；匿名请求返回 401。
成功响应与 handler 返回的错误都带 `Cache-Control: no-store`。

`GET /api/audit` 的查询参数：

| 参数 | 说明 |
|---|---|
| `q` | 全文搜索，覆盖 user、tokenOwner、tokenId、action、method、url、target、result、client、node、requestId |
| `user`、`action`、`node` | 精确匹配。`user` 可匹配账号或 `token:<name>`，`node` 为记录归属的集群节点 |
| `method` | 忽略大小写匹配 |
| `statusClass` | 1–5，对应 1xx–5xx |
| `from`、`to` | RFC3339、不带时区的日期时间或纯日期；纯日期按服务器本地时区，`to` 取当日末尾 |
| `limit` | 1–500，默认 50，超过 500 截为 500 |
| `offset` | 从 0 开始的偏移 |

响应为 `{items, metadata:{size,total,offset}}`；非法参数返回 400
`{"error":{"code":"invalid_filter","message":"invalid audit filter: ..."}}`。

`GET /api/audit/export` 复用同一组筛选参数，忽略分页（导出全部匹配），表头为
`Date,User,Action,Method,URL,Target,Node,RequestId,Status,Result,Client,TokenOwner,TokenId`（13 列，比节点
侧多 `Node`、`RequestId`），文件名为 `audit-<YYYYMMDD-HHMMSS>.csv`，字符串字段做表格
公式注入转义。

Token 登录成功、退出、受审计的 API 写操作及控制台连接均记录认证时的 `tokenOwner`
和 `tokenId`。同名 Token 可按 ID 区分。密码登录及旧记录没有这些字段。
Token 认证失败时不记录未经验证的 Token 信息。审计不会保存认证令牌原文或哈希。
独立版 PolarStar 每 2 秒保存变更的审计记录，正常退出时再次保存。

manager 中间件为每个非 GET 的 `/api` 写请求写一条记录——既包括管理面
本地写（`/api/user`、`/api/v1/token`、`/api/v1/nodes*` 等，`user` 为 `token:<name>` 时
表示 token 身份），也包括经 `/api/v1/nodes/{node}/proxy/...` 转发的写；转发写记为
`node.proxy.create|update|delete`（按方法），`node` 取路径中的节点（也接受 `?node=`
归属），`requestId` 取 `X-LightStar-Request-Id`（缺失时生成）。`clusterAccessAllowed`
为每个 cluster 请求生成/回显该响应头，代理再把它透传给节点；节点审计记录同一 ID，因此
两端可按 requestId 对账。

节点 listener 的 `/api/audit*` 行为不变：GET 仍允许 guest 读取自己的记录（`user` 被强制
过滤为本人），`/api/audit/meta` 与 `/api/audit/export` 仍仅 admin，meta 响应仍只有
`users`/`actions`，CSV 仍为不含 `Node`、`RequestId` 的 11 列。

## 6. 权限矩阵

### 6.1 LightStar 节点

| 身份 | legacy `/api/*` | Automation `/api/v1/*` | Federation `/api/v1/node/*` | `/api/v1/token` | `/api/user` |
|---|---|---|---|---|---|
| 未认证 | 仅公共路径 | 401 | 401 | 401 | 401 |
| 节点 admin 会话 | 全部 | 全部 | 全部 | 允许 | 允许 |
| 节点 guest 会话 | 权限文件 + 归属 | 多数 403；个别按归属 | 403 | 403 | 403 |
| 节点 token | 按 legacy scope 映射（§4.2）；`/api/user*`、`/api/audit*` 需 admin scope | 按 scope | 按 node scope | admin 角色 + admin scope | admin 角色 + admin scope |
| 节点 `node-service` 权限组 | 按 legacy scope 映射（node:* / template / image / secret，无 admin scope） | 按其 scope | 按其 node scope | 不允许 | 不允许 |

### 6.2 PolarStar Manager

| 身份 | `/api/v1/nodes*` | `/api/v1/cluster/*` | `/api/v1/nodes/*/proxy` | `/api/user` | `/api/v1/token` | UI / WS |
|---|---|---|---|---|---|---|
| 未认证 | 401 | 401 | 401 | 401 | 401 | 登录跳转 |
| manager admin 会话 | 全部 | 全部 | 全部 | 允许 | 允许 | 允许 |
| manager guest 密码会话 | 只读节点放置信息 | 按可见性读取和按归属自助管理，见 §3.3.3 | 限定的目录、预检、客户机与证据包路径，见 §5.5 | 403 | 仅自己账号的 token | 可见资源与已授权的控制台、SSH |
| manager `cluster:r` token | 只读，owner/public 过滤 | 只读，owner/public 过滤 | 资源项只读；集合 GET/HEAD 403 | 403（需 admin 角色 + admin scope） | admin-owned：403（缺 admin scope）；guest-owned：仅自己账号 | 仅可见资源；审计只读例外（admin owner + cluster:r；guest 密码会话仅自己） |
| manager `cluster:rw` token | 读写，owner/public 过滤 | 读写，owner/public 过滤 | 资源项读写、集合 POST 创建（owner 自己/空）；集合 GET/HEAD 403 | 403（需 admin 角色 + admin scope） | admin 角色 + admin scope（实际 403） | 仅可见资源 |
| manager `env-automation` token | 403 | 目录只读、本账号环境和客户机读写、任务及引导日志查询 | 403 | 403 | 自己账号的 token（创建受自身 scope 子集限制） | 环境、客户机、目录、节点和存储视图及自己的访问令牌页 |
| manager `admin` token | 全部 | 全部 | 全部 | 允许 | 允许 | 允许 |

说明：

- 管理面资源的 `owner` 引用 PolarStar 账号。归属记录按资源类型、节点和资源 ID 存在
  `<conf>/cluster/owners.json`，定义和部署在自己的记录内保存归属与可见性。
- `PUT /api/v1/cluster/instances/{id}/owner?node={node}` 查询节点确认目标实例，
  更新管理面归属和共享设置。转交给其他账号要求管理面管理员权限。
- 查看资源不自动获得控制台、SSH、诊断和日志访问权。管理面代理需校验实例及连接目标。
- 节点 `instances.json` 中的 owner 属于节点本地权限。跨端成员核验见 §10.3，内嵌身份目录见 §10.5。
- 矩阵中的 `cluster:rw` 与 `admin` 行只适用于 **admin 账号名下** 的 token；guest 账号名下只能有 `cluster:r`、`catalog:r/rw`、`env:rw`、`image:r/rw`、`guest:rw`、`network:rw`（即 `cluster-read`、`env-automation`、`owner-admin` 及其子集）。guest-owned `cluster:rw`/`admin` token 签发返回 422，存量 token 认证失败；UI 新建 token 选择 guest 所属账号时隐藏 **Cluster · read/write**。
- manager 的 cluster token 只能访问 manager API；
- manager 的 `/api/user*` 允许管理员会话以及 **admin owner 角色 + admin scope** 的令牌；仅有资源权限或 admin-owned 但缺 `admin` scope 的令牌返回 403。`/api/v1/token` 对 guest 另有自助例外（§3.3.1）；节点 listener 不开放。`/api/audit*` 除“管理员角色 + 集群读取”例外（admin-owned `cluster:r` token 可只读）外，manager guest 密码会话可读取自己的记录（§5.7）。
- 管理面密码登录用户可以通过 `PUT /api/user/{name}/password` 修改本人的登录密码。
  `name` 必须与登录账号一致，`old` 必须通过当前密码验证，`new` 为非空的新密码，
  长度上限为 72 字节。令牌身份无法调用此接口。保存后，管理面更新认证版本，
  本账号原有会话立即失效，已签发的 API 令牌和节点账号保持不变。
- 管理面普通用户可自助管理本人令牌、Agent 认证和授权范围内的资源，见 §3.3.3。
  共享和公开对环境参数、部署与客户机独立生效，见[可见性说明](visibility.md)。
- manager 审计 `/api/audit*` 对管理员（使用令牌时还须具备集群读取权限）和 manager guest 密码会话（仅自己的记录）开放；guest-owned token 仍拒绝（见 §5.7）。

## 7. 双层授权与代理模型

### 7.1 目标调用链

```text
浏览器 / CLI / SDK / CI
   │  管理面的用户会话或令牌
   ▼
PolarStar
   │  1. 校验调用者、动作、目标节点、资源归属和可见性
   │  2. 拒绝越权调用，记录真实操作者及目标
   │  3. 允许时构造节点请求，只使用该节点的 Admin Token
   ▼
LightStar
   │  4. 校验本地管理员令牌和资源执行条件
   │  5. 执行操作，按本地凭据记录审计，返回资源标识和结果
   ▼
libvirt / 存储 / 网络 / Automation
```

管理面必须在发往节点前校验具体动作和资源，聚合读取还要在响应前过滤不可见记录。
这条规则适用于直接调用、通用 HTTP 代理、控制台、SSH、后台任务和重试。管理面凭据
不能转交给节点，节点的 Admin Token 不能返回客户端。缺少或失效时该节点调用失败。

管理面将 `owner`、`public` 和 `sharedTo` 保存在自己的记录中。变更共享或归属不改变
LightStar 的用户及资源权限。节点独立的本地权限也不能直接为管理面用户授权。
请求 ID 仅用于日志关联。客户机 SSH 公钥和项目引导凭据仅供客户机使用。

### 7.2 节点调用与校验

[HTTP 代理](../pkg/http/api/cluster_proxy.go)、[WebSocket 代理](../pkg/http/cluster_ws.go)、
后台任务和目录复制都通过[节点凭据校验](../pkg/http/api/cluster_token.go)。
管理面只缓存成功的权限确认，最长一分钟。令牌、节点地址或 TLS 客户端变更会触发重新校验。
节点仍逐次检查令牌。未通过时停止管理操作，保留凭据诊断和更新入口。

## 8. 节点生命周期门禁

| 状态 | 聚合读 | 普通代理写 | 生命周期操作 | 说明 |
|---|---|---|---|---|
| `ready` | 正常 | 允许 | 允许 | — |
| `disabled` | 跳过该节点 | 409 `node_disabled` | enable 允许 | 停止探测；保留登记 |
| `quarantined` | 返回 `node_quarantined` | 409 | release 允许 | 安全隔离 |
| `maintenance` | 允许 | 409 `node_maintenance` | 允许 | 只允许读和生命周期操作 |
| `draining` | 允许 | 当前允许 | 允许 | drain 目前主要是状态标记，尚未强制禁止写入 |
| `legacy` | capability 错误 | 409 `node_read_only` | 允许 | 2.0.1 节点升级路径 |
| `unreachable` | 返回 `node_unavailable` | 503 | 允许 | 探测失败 |

注意：跨节点 WS 当前没有应用上述门禁，是 §10 中的不一致点。

## 9. API 约定：错误、缓存、审计

### 9.1 错误

v1 端点使用统一错误 envelope：

```json
{"error":{"code":"forbidden","message":"cluster:rw (write) scope required"}}
```

manager 的聚合读还会在成功响应中带：

- `partial`：是否存在节点级错误；
- `errors[]`：节点、错误码、消息、是否可重试；
- `lastSuccessAt`、`capturedAt`：数据新鲜度。

**并发写入**　参数和部署使用响应中的 `version`。PolarStar 归属接口使用资源的
`accessVersion`，该值独立于网络等资源自身的版本。编辑参数、更新可见性或写入
归属时，把相应版本放入请求体的 `version` 或请求头 `If-Match`。删除参数或部署、
更新或删除托管网络、续期或删除 LightStar 环境时可用 `If-Match`。
LightStar 虚机的 `metadataVersion` 可作为 `If-Match` 用于更新归属、续期和 SSH 地址。
`version_conflict` 表示已读快照过期。收到 HTTP 409 后重新读取资源并核对修改，
尤其要检查同名重建后的身份。同一资源正在处理其他操作时也可能返回 409。
兼容旧客户端时允许省略版本，此时服务端无法判断用户先前打开的页面是否过期。
详见[数据模型](data-model.md#并发保护)。

### 9.2 缓存

- manager 聚合读按资源设置短 TTL（实例/网络/存储约 2s，镜像/模板/环境约 5s）；
- 节点级缓存标记 `cached` / `stale`；
- 代理写操作后 manager 立即失效对应节点缓存；
- manager 响应设置 `Cache-Control: no-store`。

### 9.3 审计与关联

- manager 为每个 cluster 请求生成 `X-LightStar-Request-Id`；
- manager 的写操作和 WS 尝试写入 manager 审计；写操作指非 GET 的 `/api` 写，转发写在管理面记为 `node.proxy.<verb>` 并归属目标节点（见 §5.7）；
- manager 通过 `/api/audit`、`/api/audit/meta`、`/api/audit/export` 读取管理面审计，仅 admin 角色，响应 `no-store`；
- 代理把请求 ID 透传给节点，节点 audit 记录同一 ID；
- 代理透传 `Idempotency-Key`，供节点做幂等。

## 10. 风险与设计缺口

### 10.1 Legacy `/api/*` 的 token 授权（2026-12-18 已统一修复）

旧实现中节点中间件对 `user.Type == "admin"` 直接放行 legacy `/api/*`，token 继承 owner 角色导致 admin-owned 低权限 token（以及 manager 的 `cluster:r` token）可读写节点 legacy 管理 API、管理 manager 用户并签发 admin-scope token。现在：

- token 身份在 legacy `/api/*` 走 `pkg/http/legacy_token.go` 的统一 scope 映射（admin scope 全权；节点资源按 `instance:*`/`node:instances:*`、`node:networks:*`、`node:datastores:*`、`image/template/node:datastores`、`node:facts:r` 等映射；`/api/user*`、`/api/audit*` admin-only；`/api/me` 任意 token；未映射路径 admin-only）；
- manager `/api/user*` 对 token 要求 admin owner 角色 + `admin` scope（管理用户/签发 token 仍需两者）；`/api/audit*` 保留管理员角色 + 集群读取例外；manager legacy 写操作要求 admin scope；
- 仅持有 `node-service` 权限组时可按 scope 直连节点，无法通过管理面的管理员令牌校验。
- 节点 admin 会话、节点 guest 的 permission.json、manager guest 视图（2026-12-19 起含 owner 自助，见 §3.3.3）不受影响。

节点 Admin Token 具备完整的本机管理权限，代理必须在管理面检查路由、动作和资源。
仅持有管理面读取权限的账号不能借用节点令牌扩大操作范围。

### 10.2 WebSocket 代理权限不一致（P1）

- 管理员名下的令牌须具备集群读取权限才能访问控制台和 WebSSH，`cluster:r` 仍可访问交互式会话。
- WebSocket 已校验节点 Admin Token。禁用、隔离、维护等状态的处理仍需与 HTTP 代理统一。

### 10.3 管理面授权与节点归属

[集群环境创建](../pkg/http/api/cluster_environment.go)保留管理面归属，节点按本地规则写入。
[成员核验](../pkg/http/api/cluster_environment_guest.go)检查节点、UUID、实例名与环境标签。
清理还核对适用的网络分配 ID。归属表缺失时可匹配管理面已就绪的成员记录，
未认领资源默认由管理面 `admin` 私有。节点账号名和公开标记不授予管理面权限。

### 10.4 管理员令牌的保护

每台节点使用独立的 Admin Token。保护 `cluster/nodes.json` 与 `cluster/cluster.key`。
轮换时先签发新令牌并替换登记凭据，确认节点探测正常后撤销旧令牌。

### 10.5 内嵌管理面的身份存储

两个监听器分别加载账号、会话、令牌、审计和 Agent 认证。管理面使用
`<conf>/cluster/manager/`。初始密码设置和旧账号核对见[身份隔离与升级](data-model.md#身份隔离与升级)。

### 10.6 资源可见性与操作权限

列表、详情和聚合应使用同一套管理面可见性策略。使用公开参数发起部署仍需部署权限。
部署密钥的定向共享允许接收账号在授权节点上为项目和自动化仓库使用该密钥。
引导会把私钥写入虚拟机，撤销共享不影响已有副本。共享不会授予管理面私钥下载、修改或删除权限。普通用户能管理自己的实例，不应借助
通用代理获取其他用户的日志、凭据或控制台。接口细则见 §3.3.3 和 §5.5。

### 10.7 Dashboard 浏览器防护

LightStar 和 PolarStar 在认证前检查写请求的来源。浏览器跨站或同站跨源提交会收到
HTTP 403。检查也覆盖 WebSocket 握手和会注销会话的 `GET /ui/login`。
服务端使用 `Sec-Fetch-Site` 和 `Origin`，两者缺失时检查 `Referer`。没有这些
浏览器请求头的 CLI 和 SDK 继续使用原有认证。反向代理应保留外部 Host 和端口。
管理面校验浏览器来源后，以自己的节点凭据转发请求，移除浏览器来源与 Cookie。

每个监听器独立限制 `POST /ui/login`。从首次尝试起的 60 秒内，同一账号最多
允许 5 次密码失败，同一来源 IP 最多允许 10 次密码或令牌失败。正在验证的请求
先占用名额，验证成功后释放。触发限制时返回 HTTP 429，`Retry-After` 给出等待秒数。
计数保存在进程内，重启后清空。来源取 TCP 对端地址，反向代理后的用户可能共享
同一个 IP 限额。多副本部署应在入口层补充统一限流。

登录页与主面板通过 CSP 的 `frame-ancestors 'none'` 和 `X-Frame-Options: DENY`
禁止嵌入。登录页脚本只允许同源文件。主面板仍使用 art-template 在运行时编译
模板，脚本策略保留 `'unsafe-eval'`。两个页面均禁止内联脚本，允许内联样式。
noVNC 仅允许同源嵌入，每次响应为内联脚本生成独立的随机 nonce。

### 10.8 其他

- 项目部署已排除 `drain` 节点，其他写入路径仍需逐项核对。
- cluster scope 粒度较粗，`cluster:rw` 是 manager 的大权限；
- `insecure` 逐节点关闭 TLS 校验，只适合实验室；
- 代理把节点 401/403 收口为 `node_auth`，排障需要 `/nodes/{node}/token` 辅助。

## 11. 改进建议

### P0：先修权限绕过（2026-12-18 已完成）

1. ~~对 token 身份访问 legacy `/api/*` 要求 `admin` scope，或只允许 `user.Token == ""` 的会话~~（2026-12-18 已完成统一 legacy scope 映射：admin scope 全权、节点资源按 scope 映射、`/api/user*`/`/api/audit*` admin-only；见 §4.2/§10.1）；
2. ~~manager `/api/user` 等 legacy 管理 API 统一要求 `admin` scope~~（2026-12-18 已完成：admin 角色 + admin scope）；
3. ~~通用代理优先限制到 `/api/v1/` 白名单；若保留 `/api/*`，必须显式校验节点 scope~~（2026-12-18 已完成：集合 GET/HEAD 一律 403，资源项按 owner/scope，节点侧 legacy 按 scope 映射）；

### P1：统一代理与 WS

4. 对齐 WebSocket 和普通代理的节点生命周期检查。
5. 在管理面保留用户审计，节点只记录本地调用凭据，通过请求 ID 关联。
6. 已统一校验各节点的 Admin Token，禁止回退到调用者凭据。

### P2：长期治理

7. 内嵌身份存储已独立，升级时检查旧账号、共享对象和资源归属。
8. 把 cluster scope 拆细（实例、网络、存储、catalog、环境），避免 `cluster:rw` 一揽子授权；
9. 为权限矩阵建立契约测试，覆盖 admin 会话、guest 会话、cluster token、node service token、legacy node；
10. 补充节点生命周期、同名账号隔离、资源归属及代理拒绝请求的测试。

## 12. 代码入口

| 主题 | 文件 |
|---|---|
| Manager 路由、聚合读、typed 写、`clusterAccessAllowed` | [pkg/http/api/cluster.go](../pkg/http/api/cluster.go) |
| Manager 通用代理、节点凭据与生命周期门禁 | [pkg/http/api/cluster_proxy.go](../pkg/http/api/cluster_proxy.go) |
| Manager 节点 token 自检 | [pkg/http/api/cluster_token.go](../pkg/http/api/cluster_token.go) |
| Manager 审计 API（列表/筛选/meta/CSV） | [pkg/http/api/audit.go](../pkg/http/api/audit.go) |
| Manager 写审计、action 派生与 request ID | [pkg/http/server.go](../pkg/http/server.go)、[pkg/http/audit.go](../pkg/http/audit.go) |
| 审计存储、筛选、分页与 facets | [pkg/service/history.go](../pkg/service/history.go) |
| Manager 用户账号 | [pkg/http/api/user.go](../pkg/http/api/user.go) |
| Manager token 路由与角色隔离 | [pkg/http/api/token.go](../pkg/http/api/token.go)、[pkg/service/tokens.go](../pkg/service/tokens.go) |
| Manager 独立 listener | [pkg/http/cluster_server.go](../pkg/http/cluster_server.go) |
| 节点联邦 API | [pkg/http/api/node.go](../pkg/http/api/node.go) |
| 节点 Automation Phase A 联邦 | [pkg/http/api/node_automation.go](../pkg/http/api/node_automation.go) |
| 节点 Automation v1 scope | [pkg/http/api/v1_catalog.go](../pkg/http/api/v1_catalog.go) |
| 节点中间件、guest 权限、token 分流 | [pkg/http/server.go](../pkg/http/server.go) |
| 跨节点 WebSocket | [pkg/http/cluster_ws.go](../pkg/http/cluster_ws.go) |
| Legacy token 授权映射 | [pkg/http/legacy_token.go](../pkg/http/legacy_token.go)、[pkg/http/server.go](../pkg/http/server.go) |
| 按账号 Agent 凭据权限 | [pkg/http/api/catalog_auth.go](../pkg/http/api/catalog_auth.go) |
| 实例归属判断 | [pkg/http/api/instance.go](../pkg/http/api/instance.go) |
| 多节点设计 | [docs/multi-node-management.md](multi-node-management.md) |
| Automation 控制面设计 | [docs/automation-multi-node.md](automation-multi-node.md) |
