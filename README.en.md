# PolarStar

<a href="README.md" title="切换到简体中文"><img align="right" src="misc/images/lang-zh.svg" alt="简体中文"></a>

**Build Faster. Deliver with Confidence.**

PolarStar creates isolated development and test environments across KVM and libvirt hosts. Start with a VM image and a Git repository. Developers can sign in over SSH, while CI jobs and AI agents can check bootstrap results, collect logs and remove the environment through the API.

> For a **single host**, use **LightStar** directly. PolarStar manages multiple hosts, places instances, distributes images and connects VMs over private networks.

[Quick start](#quick-start) · [Dashboard guide](docs/dashboard.md) · [Documentation index](docs/README.md)

![PolarStar dashboard with sample data showing node health, Kubernetes instances on two hosts and storage usage](misc/images/polarstar-dashboard.en-US.png)

## What you can do

| Use case | Workflow |
| --- | --- |
| Development | Launch a VM from a template or image, inject SSH keys, clone the repository and run setup commands on first boot. |
| Integration testing | Put a client, server and database in one environment. Choose a host, image and private networks for each instance, even across hosts. |
| CI and AI agents | Create environments with scoped tokens, follow tasks, check bootstrap logs and download diagnostic bundles. |
| Infrastructure management | Manage VMs, snapshots, networks and storage in the Dashboard. Set a lifetime for each environment to reclaim expired resources automatically. |

## Quick start

Run these commands on a Linux host with KVM, libvirt and Docker Compose. The node container starts an embedded PolarStar manager by default.

```bash
git clone https://github.com/danieldin95/lightstar.git
cd lightstar
docker build -f docker/Dockerfile -t lightstar:2.1.0 .
LIGHTSTAR_SOCKET=/var/run/libvirt \
  docker compose -f docker/docker-compose.yml up -d --no-build lightstar
```

- **PolarStar for multiple hosts** · Open `http://<host>:10011/ui` and [register each node](docker/README.md#polarstar-the-cluster-manager-container), including the local host, with its own `node-service` token.
- **LightStar for a single host** · Open `http://<host>:10010/ui` to manage local resources directly.

Use HTTPS when certificates are configured. Change the administrator password immediately after signing in. See the [container guide](docker/README.md) for initial access, data directories and standalone manager deployment.

## Create your first project environment

1. In PolarStar **Catalog**, register a cloud-init image or choose an existing template.
2. Open **Environments → Create environment** and enter a name and Git URL. Leave the first instance name blank to use the environment name. Select a deploy key for private repositories.
3. Add instances and up to three private VXLAN networks as needed. Each network initially connects all instances. Adjust membership per network. After creation, open **Bootstrap log** beside each instance to verify checkout and setup.

New environments default to **365 days**. The list and detail pages warn you during the last seven days. Each renewal can extend the expiry up to 365 days from the renewal date. **Expired environments and their instances are deleted automatically.** Export any data you need to keep.

## Documentation and tools

- **Deployment and operations** · [Dashboard](docs/dashboard.md) · [Binary installation](dist/README.md) · [Cross-host networking](docs/vxlan-mesh.md)
- **Automation** · [starctl CLI](docs/cli.md) · [Python SDK](python/README.md) · [API and permissions](docs/api-permissions.md) · [CI examples](docs/automation.md) · [Agent skills](docs/automation/README.md)
- **Contributing** · [Architecture](docs/architecture.md) · [Testing](tests/README.md) · [GPL-3.0 license](LICENSE)
