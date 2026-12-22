# 发布和使用 PolarStar SDK 与 Skill

Python 服务和 CI 脚本安装 **polar-sdk**。用 Codex 执行项目自动化只需
**polarstar-env.zip**，里面已包含同一版 SDK。两者运行时只需要 Python 3.8+ 标准库。

> [公开 PyPI 上的 polar-sdk](https://pypi.org/project/polar-sdk/) 属于 Polar.sh。
> 请从本项目的 Release 或内部制品库取得 Wheel，避免按包名从公共源安装或升级。

## 维护者打包

在仓库根目录执行。构建机需要 Make、Python 3 和 pip，pip 需能获取
[`pyproject.toml`](../../python/pyproject.toml) 声明的构建依赖。

```bash
make package-automation
```

命令运行 SDK 和 Skill 测试，检查 Wheel 导入、版本及两份 SDK 源码是否一致。
本次预发布版本为 **2.1.1-beta**，对应的 [Python 标准版本号](https://packaging.python.org/en/latest/specifications/version-specifiers/#implicit-pre-release-number)
为 `2.1.1b0`。只分发以下三个文件。

| 文件 | 用途 |
| --- | --- |
| `build/polar_sdk-2.1.1b0-py3-none-any.whl` | Python 安装包 |
| `build/polarstar-env.zip` | Codex Skill、运行脚本、示例和 SDK |
| `build/polar-SHA256SUMS` | 上述两个文件的 SHA-256 校验值 |

打包读取当前工作区，不会上传。升级 SDK 时同步修改[发行包版本](../../python/pyproject.toml)
和 [`__version__`](../../python/polar/__init__.py)。服务端的 [VERSION](../../VERSION) 独立维护。
只需要 Skill 时也可以[单独打包](README.md#打包-polarstar-env-skill)。

## 分发给使用者

**内网分发**时，将这三个文件一起放进内部制品库的版本目录，例如 `polarstar/sdk/2.1.1-beta/`。
使用者下载到同一目录后即可校验。不要上传整个 `build/`。

**GitHub Release** 使用独立标签 `sdk-v2.1.1-beta`。正式版 `sdk-v2.1.0` 仍可下载。
本次标签推送后由 GitHub Actions 自动发布。以下命令供没有自动发布工作流时手动使用。
先将要发布的改动提交并推送到目标仓库，从该提交的干净工作区重新打包。
在仓库根目录用已登录且有发布权限的 [GitHub CLI](https://cli.github.com/manual/gh_release_create)
创建草稿，使用新的标签名。

```bash
version=$(PYTHONPATH=python python3 -c 'import polar; print(polar.__version__)')
tag="sdk-v2.1.1-beta"
gh release create "$tag" \
  "build/polar_sdk-${version}-py3-none-any.whl" \
  build/polarstar-env.zip build/polar-SHA256SUMS \
  --target "$(git rev-parse HEAD)" --draft --prerelease --latest=false \
  --title "PolarStar SDK & Skill ${tag#sdk-v}" \
  --notes "从附件安装 polar-sdk Wheel，或解压自带 SDK 的 polarstar-env.zip。"
```

核对草稿的目标提交与三个附件后，在同一个终端[发布预览版](https://cli.github.com/manual/gh_release_edit)。

```bash
gh release edit "$tag" --draft=false --prerelease --latest=false
```

## 使用者下载和校验

发布后可从 Release 页面下载三个附件，或在空目录执行下面的
[下载命令](https://cli.github.com/manual/gh_release_download)。内网用户和本地打包者跳过下载，
分别进入下载目录或 `build/`。

```bash
gh release download sdk-v2.1.1-beta --repo danieldin95/polarstar \
  --pattern 'polar_sdk-*.whl' --pattern polarstar-env.zip --pattern polar-SHA256SUMS
```

在附件所在目录校验，两个文件都应显示 `OK`。如不匹配，请重新获取同一次发布的文件。

```bash
shasum -a 256 -c polar-SHA256SUMS
# 只有 sha256sum 的 Linux 系统可用 sha256sum -c polar-SHA256SUMS
```

两种用法都需要管理面的 HTTPS 根地址和 PolarStar 签发的令牌。
将示例域名替换为实际地址，用凭据管理工具向运行 Python 或 Codex 的环境注入
`LIGHTSTAR_TOKEN`，推荐 [env-automation 权限组](../api-permissions.md)
（`catalog:r` 和 `env:rw`）。内网 CA 可通过 `SSL_CERT_FILE` 指定。

```bash
export POLARSTAR_URL=https://polar.example.com:10011
```

## Python 调用 SDK

在独立虚拟环境中[从本地 Wheel 安装](https://pip.pypa.io/en/stable/cli/pip_install/)，
然后只读查询令牌权限和可见的 Env 配置数量。

```bash
python3 -m venv .venv-polar
. .venv-polar/bin/activate
python3 -m pip install --no-index ./polar_sdk-2.1.1b0-py3-none-any.whl
python3 - <<'PY'
import os
from polar import Polar

client = Polar(os.environ["POLARSTAR_URL"], token=os.environ["LIGHTSTAR_TOKEN"], verify=True)
print(client.token_self()["scopes"])
print(client.cluster_envs()["total"])
PY
```

更多调用见 [SDK 文档](../../python/README.md)。管理面返回的 `ct-` 任务要通过
`/api/v1/cluster/tasks/{id}` 查询，`wait_task()` 仅用于单节点。

## Codex 使用 Skill

首次安装时将 ZIP 解压到 [Codex 用户技能目录](https://developers.openai.com/codex/skills/)。
升级时先将原有 `polarstar-env` 目录移到技能目录之外备份，避免混入旧文件。

```bash
mkdir -p "$HOME/.agents/skills"
python3 -m zipfile -e polarstar-env.zip "$HOME/.agents/skills"
SKILL_DIR="$HOME/.agents/skills/polarstar-env"
RUN="$SKILL_DIR/scripts/run_env.py"
python3 "$RUN" check
```

`check` 只读。确认 `canSubmit` 为 `true`，并核对可见模板。在被测项目根目录准备
`.star/env.json`。如果项目已有配置，直接核对即可。

```bash
mkdir -p .star
cp -n "$SKILL_DIR/assets/env.example.json" .star/env.json
```

把示例里的 Git 地址、分支和模板换成实际值。确保目标分支已推送测试入口，例如
`.star/auto/30-case.sh`。私有仓库和独立自动化仓库见[项目配置](polarstar-env/references/polarstar.md)。
在该项目的 Codex 会话中输入以下指令。

> 使用 $polarstar-env，按 .star/env.json 运行一次自动化，等到结束后报告环境名、任务 ID、每个成员的测试结果和到期时间。

也可以直接执行脚本。以下命令按需选择，已让 Codex 提交时不要再执行 `run`。

| 操作 | 命令 |
| --- | --- |
| 创建环境并等待测试结果，会占用资源 | `python3 "$RUN" run .star/env.json` |
| 中断后按环境名恢复等待 | `python3 "$RUN" follow ENV_NAME` |
| 读取指定成员的引导日志 | `python3 "$RUN" log ENV_NAME --member MEMBER` |

建机完成后还要核对每个成员的用例摘要。默认要求引导的 `post-create` 阶段成功且仅有一行
`automation_RESULT rc=0`。超时不会取消任务，脚本结束也不会主动删除环境。
退出码、克隆和清理见 [Skill 指南](polarstar-env/SKILL.md)。
