# PolarStar

<a href="README.md" title="切换到简体中文"><img align="right" src="misc/images/lang-zh.svg" alt="简体中文"></a>

**Make every test reliable. Make every deployment easy.**

PolarStar creates isolated development and test environments on KVM and libvirt hosts. Save a Git repository, VM specifications and private networks as a set of environment parameters. Reuse them to deploy branches side by side, or schedule tests on an existing VM and keep the logs for each run.

[Quick start](#quick-start) · [Create an environment](#create-your-first-project-environment) · [Schedule tests](#schedule-tests) · [Deploy a cluster](#deploy-a-cluster) · [Access Network](#access-network) · [Documentation index](docs/README.md)

![Sample PolarStar dashboard showing six VMs on two hosts, project deployment status and datastore usage](misc/images/polarstar-dashboard.en-US.png)

## Quick start

**LightStar** manages VMs, snapshots, networks and storage on each host. **PolarStar** places VMs across hosts, distributes images and deploys projects. On a Linux host with KVM, libvirt and Docker Compose, start a LightStar node and its embedded PolarStar manager together.

```bash
git clone https://github.com/danieldin95/lightstar.git
cd lightstar
LIGHTSTAR_SOCKET=/var/run/libvirt \
  docker compose -f docker/docker-compose.yml up -d --build lightstar
```

The node and manager have separate `admin` accounts with no shared default password. Upgrades preserve passwords. Reset any account still using the old default. On a fresh installation, wait for the container to start, then set both passwords. Each command prints the new password once. Store them separately. Skip the command for any account you have already configured. A password reset invalidates that account’s sessions.

```bash
# LightStar node
docker exec lightstar starctl passwd-reset --conf /etc/lightstar --generate
# Embedded PolarStar manager
docker exec lightstar starctl passwd-reset --conf /etc/lightstar/cluster/manager --generate
```

| Interface | Sign-in URL | Where to start |
| --- | --- | --- |
| LightStar | `http://<host>:10010/ui` | Manage resources directly on a single host. |
| PolarStar | `http://<host>:10011/ui` | Register nodes under **Cluster**, then deploy a project under **Environments**. |

Use HTTPS when certificates are configured. See the [container guide](docker/README.md) for data directories, certificates and standalone manager deployment.

<details>
<summary>Preview the PolarStar sign-in page</summary>

![PolarStar sign-in page in the dark theme with password and access token options](misc/images/polarstar-login.png)

</details>

### Register a deployment node

The embedded manager lists `localhost` on the dashboard. Project deployments use only registered nodes. **To deploy on the manager’s own host, register it using its network address as well.**

Run the following command on each target host. Enter the **LightStar node’s** admin password when prompted. The example token lasts 30 days. Replace it in the manager before it expires.

```bash
docker exec -it lightstar bash -c '
  read -rsp "LightStar admin password: " LIGHTSTAR_PASSWORD && echo &&
  export LIGHTSTAR_PASSWORD &&
  starctl --url http://127.0.0.1:10010 token create polarstar-node --scope admin --expires 720h
'
```

In PolarStar, open **Cluster** and add the node. Enter a name such as `node-a`, a node URL the manager can reach, such as `http://10.0.0.11:10010`, and the `token` printed above. Wait for the node to reach **Ready** before deploying.

## Create your first project environment

**Environment Parameters** store reusable settings. Each **Project Deployment** creates VMs from a copy of those settings. For example, deploy your main branch and a pull request side by side using the same VM specifications.

1. **Prepare an instance template.** In **Catalog**, choose an existing template or register a cloud-init image and create a template from it. Check that each target node has the template, its backing image and any required deploy keys.
2. **Save the parameters.** Open **Environments → Environment Parameters → Create Environment**. Enter a name and Git URL. For Git over SSH, select a deploy key. Add your VM login public key separately in the guest settings. When creating or copying parameters, select an **Instance Template** for each VM. Deployment preserves the template’s network interfaces. You can add up to three private VXLAN networks. You can also use **Import** to open local JSON files or load `env.json` or `env.<project>.json` from the repository root.
3. **Deploy the instances.** Open **Project Deployments → Add Deployment**, select the parameters and click **Next**. Enter a deployment name and review the branch and instance settings. Keep automatic placement or choose a node for each VM. Click **Deploy** to create the VMs.
4. **Check the deployment.** Open the deployment and check the host, IP address and state of each VM under **Deployed instances**. Select **Bootstrap logs** to inspect console output, Git checkout and setup.

**Existing image-only parameters** can still use an image from the image library. The default interface needs an active `private` network with a bridge on the target node.

![Example deployment with api-test and build-runner on different nodes sharing test-net, with bootstrap logs for each instance](misc/images/polarstar-deployment.en-US.png)

**Team access.** Make parameters **Public** so teammates with deployment permission can create private deployments. Choose **Private → Shared to** to give one teammate read-only access. Parameters and deployments have separate [visibility settings (Chinese)](docs/visibility.md).

Sharing parameters also shares the templates, images (including backing images) and SSH login public keys they reference, provided the parameter owner owns those resources. **Project and automation repository deploy keys require separate authorization** on each target node. See the [dashboard guide](docs/dashboard.md).

**Expiration.** The deployment wizard fills in **3 days** if the parameters omit a lifetime. Check the expiry time in the deployment details. You can renew up to 365 days from the renewal date. **At expiry, PolarStar shuts down the VMs and keeps the deployment, VMs, disks and networks.** Start the VMs manually after renewal.

## Schedule tests

For example, use every instance in the deployment to test the `main` branch every day at 02:00.

1. Put your [test scripts](docs/automation/templates/star-auto/README.md) in the project’s `.star/auto/` directory or a separate automation repository. Leave **Post-create commands** empty at deployment time to use the default runner.
2. Check that every VM is ready and running and supports QEMU Guest Agent `guest-exec`. Open **Environments → Schedule**, click **Create schedule** and select one or more deployments in the dialog.
3. Choose **Daily**, `02:00` and `Asia/Shanghai`. Review the next three runs and click **Save and enable**.

The list shows the latest results. Click a deployment name to edit its schedule or the run count to see its history. Select multiple schedules to delete them together. This keeps the run history and logs.

![Daily test schedule and three sample runs showing commits, test results and controls to preview or download logs](misc/images/polarstar-schedule.en-US.png)

Each run checks out fresh code. Filter **Run history** by instance or commit. While the run is in progress, select **Preview** to follow checkout and setup in `bootstrap.log` or test output in `star-auto.log`. The preview refreshes every 5 seconds. After archiving, select **Download** to get a ZIP of that instance’s logs and any AI report for the run. A schedule cannot start a stopped VM or renew a deployment. See [scheduling, retention and API details (Chinese)](docs/bootstrap-schedule.md).

## Deploy a cluster

Use the [polar-env](https://github.com/danieldin95/polar-env) examples to create an isolated cluster for a networking test or a database failover drill. PolarStar places VMs and assigns private IPs. The repository scripts use instance labels to install and configure each node for its role.

| Environment | What gets deployed | What to test | Post-create command |
| --- | --- | --- | --- |
| Kubernetes (K8s) | One control plane node and 1–15 workers | Cross-host Pod traffic, DNS resolution and Service access | `k8s/auto` |
| Kubernetes + OVN | Open vSwitch on each VM and OVN in Kubernetes. Flannel still provides Pod networking. | OVN control plane readiness and chassis registration on each node | `ovn/auto` |
| PostgreSQL 16 | One primary and two replicas with Patroni and etcd running directly on three VMs | Streaming replication, primary failover and client reconnection | `postgresql/auto` |

In **Environments → Environment Parameters → Create Environment**, set **Project URL** to `git@github.com:danieldin95/polar-env.git`. Set the instance labels and private VXLAN subnet using the [project environment guide (Chinese)](docs/project-enviroment.md). Select a deploy key and enter the command from the table under **Post-create commands**. A custom command replaces the default runner required for scheduled tests. After the VMs start, check each bootstrap log and verify cluster health.

Kubernetes has been tested across two hosts and OVN on two VMs on a single host. **The PostgreSQL deployment scripts have only passed offline tests.** Use them in an isolated test environment.

## Access Network

**Access Network** connects your workstation to a node’s `private` network over OpenVPN. The environment’s private VXLAN carries traffic between instances. To enable remote access, [deploy a standalone PolarStar manager](docker/README.md#polarstar-the-cluster-manager-container) and [configure OpenLAN (Chinese)](docs/openlan.md). The embedded manager in the quick start does not include this feature.

1. As an administrator, open **Networks → Access Network → polar**. Configure OpenVPN, select the nodes to publish, then preview and apply the route changes. Each node needs an active IPv4 NAT network named `private` on a non-overlapping subnet.
2. Download your personal `polar.ovpn` profile from the [OpenLAN page](docs/dashboard.md#openlan-page). In OpenLAN, bind a unique VPN IP to the account and allow SSH from that IP to the target instance.
3. Import the profile into your OpenVPN client and connect. Use your SSH key to sign in at the instance’s IP on the `private` network. Keep the profile private because it contains your credentials.

## Documentation and tools

CI jobs and AI agents can use an `env-automation` token issued by the manager to create environments, track tasks, collect logs and clean up resources.

- **Deployment and operations** · [Dashboard](docs/dashboard.md) · [Binary installation](dist/README.md) · [Cross-host networking](docs/vxlan-mesh.md)
- **Automation** · [starctl CLI](docs/cli.md) · [Python SDK](python/README.md) · [API and permissions](docs/api-permissions.md) · [CI examples](docs/automation.md) · [Agent skills](docs/automation/README.md)
- **Contributing** · [Architecture](docs/architecture.md) · [Testing](tests/README.md) · [GPL-3.0 license](LICENSE)
