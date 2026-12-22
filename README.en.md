# PolarStar

<a href="README.md" title="切换到简体中文"><img align="right" src="misc/images/lang-zh.svg" alt="简体中文"></a>

**Build Faster. Deliver with Confidence.**

PolarStar creates isolated development and test environments across KVM and libvirt hosts. Start with a VM image and a Git repository, or use the project examples to deploy Kubernetes, OVN and PostgreSQL test environments. Developers can connect over a VPN and sign in with SSH. CI jobs and AI agents can check bootstrap results, collect logs and remove the environment through the API.

> For a **single host**, use **LightStar** directly. PolarStar manages multiple hosts, places instances, distributes images and connects VMs over private networks.

[Quick start](#quick-start) · [Deploy a cluster](#deploy-a-cluster) · [Access Network](#access-network) · [Dashboard guide](docs/dashboard.md) · [Documentation index](docs/README.md)

![PolarStar dashboard with sample data showing node health, Kubernetes instances on two hosts and storage usage](misc/images/polarstar-dashboard.en-US.png)

## What you can do

| Use case | Workflow |
| --- | --- |
| Development | Launch a VM from a template or image, inject SSH keys, clone the repository and run setup commands on first boot. |
| Integration testing | Put a client, server and database in one environment. Choose a host, image and private networks for each instance, even across hosts. |
| Remote development | Connect over OpenVPN and SSH to authorized instances by private IP without exposing each VM’s SSH port to the internet. |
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

Embedded PolarStar creates a separate admin account. Unless you provisioned its own account file, set the password after the first start and save the command output.

```bash
docker exec lightstar starctl passwd-reset --conf /etc/lightstar/cluster/manager --generate
```

- **PolarStar for multiple hosts** · Open `http://<host>:10011/ui` and [register each node](docker/README.md#polarstar-the-cluster-manager-container), including the local host, with its own `admin` token.
- **LightStar for a single host** · Open `http://<host>:10010/ui` to manage local resources directly.

Use HTTPS when certificates are configured. Change the administrator password immediately after signing in. See the [container guide](docker/README.md) for initial access, data directories and standalone manager deployment.

## Create your first project environment

1. In PolarStar **Catalog**, register a cloud-init image or choose an existing template.
2. Open **Environments → Environment Parameters → Create Environment** and enter a name and Git URL. Leave the first instance name blank to use the environment name. Select a deploy key for private repositories.
3. Add instances and up to three private VXLAN networks as needed. Each network initially connects all instances. Adjust membership per network and save the parameters.
4. Open **Project Deployments → Add Deployment**, select the saved parameters and choose **Next**. Review the settings and click **Deploy**. Open the deployment and select **Bootstrap logs** beside an instance to see its console output.

New environments default to **365 days**. The list and detail pages warn you during the last seven days. Each renewal can extend the expiry up to 365 days from the renewal date. **Expired environments and their instances are deleted automatically.** Export any data you need to keep.

## Deploy a cluster

Use the [polar-env](https://github.com/danieldin95/polar-env) examples to create an isolated cluster for a networking test or a database failover drill. PolarStar places VMs and assigns private IPs. The repository scripts use instance labels to install and configure each node for its role.

| Environment | What gets deployed | What to test | Post-create command |
| --- | --- | --- | --- |
| Kubernetes (K8s) | One control plane node and 1–15 workers | Cross-host Pod traffic, DNS resolution and Service access | `k8s/auto` |
| Kubernetes + OVN | Open vSwitch on each VM and OVN in Kubernetes. Flannel still provides Pod networking. | OVN control plane readiness and chassis registration on each node | `ovn/auto` |
| PostgreSQL 16 | One primary and two replicas with Patroni and etcd running directly on three VMs | Streaming replication, primary failover and client reconnection | `postgresql/auto` |

In **Environments → Environment Parameters → Create Environment**, set **Project URL** to `git@github.com:danieldin95/polar-env.git`. Set the instance labels and private VXLAN subnet using the [project environment guide (Chinese)](docs/project-enviroment.md). Enter the command once under **Post-create commands**. After the VMs start, check each bootstrap log and verify cluster health.

Kubernetes has been tested across two hosts and OVN on two VMs on a single host. **The PostgreSQL deployment scripts have only passed offline tests.** Use them in an isolated test environment.

## Access Network

**Access Network** connects your workstation to a node’s `private` network over OpenVPN. The environment’s private VXLAN carries traffic between instances. To enable remote access, [deploy a standalone PolarStar manager](docker/README.md#polarstar-the-cluster-manager-container) and [configure OpenLAN (Chinese)](docs/openlan.md). The embedded manager in the quick start does not include this feature.

1. As an administrator, open **Networks → Access Network → polar**. Configure OpenVPN, select the nodes to publish, then preview and apply the route changes. Each node needs an active IPv4 NAT network named `private` on a non-overlapping subnet.
2. Download your personal `polar.ovpn` profile from the [OpenLAN page](docs/dashboard.md#openlan-page). In OpenLAN, bind a unique VPN IP to the account and allow SSH from that IP to the target instance.
3. Import the profile into your OpenVPN client and connect. Use your SSH key to sign in at the instance’s IP on the `private` network. Keep the profile private because it contains your credentials.

## Documentation and tools

- **Deployment and operations** · [Dashboard](docs/dashboard.md) · [Binary installation](dist/README.md) · [Cross-host networking](docs/vxlan-mesh.md)
- **Automation** · [starctl CLI](docs/cli.md) · [Python SDK](python/README.md) · [API and permissions](docs/api-permissions.md) · [CI examples](docs/automation.md) · [Agent skills](docs/automation/README.md)
- **Contributing** · [Architecture](docs/architecture.md) · [Testing](tests/README.md) · [GPL-3.0 license](LICENSE)
