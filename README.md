# PolarStar

<a href="README.en.md" title="Switch to English"><img align="right" src="misc/images/lang-en.svg" alt="English"></a>

**让开发测试更简单，让每次交付更可靠**

PolarStar 是基于 KVM 和 libvirt 的多节点开发测试环境平台。选好镜像和 Git 仓库，就能在一台或多台宿主机上创建独立环境。开发者可以直接通过 SSH 登录，CI 和 AI Agent 可以通过 API 检查启动结果、收集日志并回收环境。

> **单机环境**可直接使用 **LightStar**。PolarStar 统一管理多个节点，支持跨主机调度、镜像分发和私有网络。

[快速上手](#快速上手) · [Dashboard 指南](docs/dashboard.zh-CN.md) · [文档索引](docs/README.md)

![PolarStar 仪表盘示例，展示两个节点的健康状态、跨节点运行的 Kubernetes 实例和存储用量](misc/images/polarstar-dashboard.zh-CN.png)

## 从代码到可用环境

| 场景 | PolarStar 可以做什么 |
| --- | --- |
| 个人开发 | 从模板或镜像创建虚拟机，注入 SSH 公钥，首次启动时克隆仓库并执行初始化命令。 |
| 多机联调 | 把服务端、客户端和数据库放进同一个环境，分别选择节点、镜像和私有网络，跨宿主机通信。 |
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

- **PolarStar 多节点管理** · 打开 `http://<宿主机>:10011/ui`，使用各节点签发的 `node-service` 令牌[注册节点](docker/README.zh-CN.md#polarstar集群管理面容器)，包括本机。
- **LightStar 单机环境** · 打开 `http://<宿主机>:10010/ui`，直接管理本机资源。

已配置证书时使用 HTTPS。首次登录后请立即修改管理员密码。初始登录、数据目录和独立部署步骤见[容器部署指南](docker/README.zh-CN.md)。

## 创建第一个项目环境

1. 在 PolarStar 的 **资源目录** 注册支持 cloud-init 的镜像，或使用已有模板。
2. 打开 **环境 → 创建环境**，填写环境名和 Git 仓库地址。首个实例名留空时沿用环境名。私有仓库可选择部署密钥。
3. 按需添加实例和最多 3 个私有 VXLAN 网络。网络默认连接全部实例，可分别勾选。提交后，在实例旁打开 **引导日志**，确认代码检出和初始化结果。

新环境默认保留 **365 天**。到期前 7 天，列表和详情页会提醒续约。每次续约可从当天起保留最多 365 天。**过期后会自动删除环境及其实例**，需长期保留的数据请提前导出。

## 文档与工具

- **使用与部署** · [Dashboard](docs/dashboard.zh-CN.md) · [二进制安装](dist/README.zh-CN.md) · [跨节点网络](docs/vxlan-mesh.md)
- **接入自动化** · [starctl CLI](docs/cli.md) · [Python SDK](python/README.md) · [API 与权限](docs/api-permissions.md) · [CI 示例](docs/automation.md) · [Agent 技能](docs/automation/README.md)
- **开发与贡献** · [架构](docs/architecture.md) · [测试](tests/README.zh-CN.md) · [GPL-3.0 许可](LICENSE)
