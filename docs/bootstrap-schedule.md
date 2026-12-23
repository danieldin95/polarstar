# 定时重跑 Bootstrap 与测试日志归档

PolarStar 可以在已部署的测试虚机上反复执行默认自动化流程。部署详情中的一份计划
适用于该部署的所有实例。计划触发和计划窗口的「立即运行」都会检出新代码，记录提交号、测试
结论、本轮日志和 AI 复核报告。**自动归档不创建快照，也不采集截图和虚机配置。**

## 配置计划

1. 打开部署详情，点击「续期」旁的「定时重跑」。核对部署名称和实例数量。
2. 选择周期、时间和时区。核对页面预览的三次运行时间、项目分支、自动化分支和
   环境到期时间。默认时区为 `Asia/Shanghai`。
3. 点击「保存并启用」。保存、暂停、恢复和删除均针对整个部署。也可以先点「立即运行」在所有实例上试跑一次。
4. 在「运行历史」中按实例、节点、日期、提交号或结果筛选。运行中点「预览」即可切换 `bootstrap.log` 和 `star-auto.log`，每 5 秒刷新一次，最多显示最后 256 KiB。归档后自动切换到已封存文件，可下载当前文件，也可预览 AI 报告的前 256 KiB。
5. 点运行记录旁的「下载」，一次获取该实例本轮已归档文件的 ZIP 包。删除前，确认框会列出部署名称、实例数量和删除风险。删除后需重新配置才能恢复定时运行。删除或暂停计划不会终止正在执行的测试，也不会删除历史。

保存或立即运行时会先检查全部成员是否就绪。计划一次写入，触发后每台实例独立执行、判断重叠和归档。既有单实例计划不会自动扩大范围。若原有计划不一致，页面会提示，保存后才会统一替换。

| 周期 | 示例 | 实际执行 |
| --- | --- | --- |
| 每小时 | 第 10 分钟 | 09:10、10:10、11:10 |
| 每天 | 02:00 | 每天 02:00 |
| 每周 | 周一 02:00 | 每周一 02:00 |
| 每月 | 31 日 02:00 | 当月没有 31 日时取月末，次月恢复按 31 日计算 |

按指定时区的日历计算，内部时间采用 UTC。夏令时切换导致的不存在时间跳过，
重复的本地时间只调度一次。管理面每 15 秒检查到期计划。如果 09:10 的运行到
10:25 才结束，10:10 会留下跳过记录，11:10 正常触发。管理面停机错过一分钟
以上的计划会记录遗漏，恢复后不连续补跑。重启时恢复在途运行的日志收集，
不会再次下发同一轮。

## 项目要求

- 管理面和目标 LightStar 节点都需要支持此功能。仅适用于 PolarStar 托管的部署
  成员，要求虚机运行中且 QEMU Guest Agent 支持 guest-exec。客户机需要 Bash、
  Git、flock、timeout、base64、find 等常用 Linux 工具。
- 使用默认自动化 runner，保持 `project.postCreate` 为空。脚本随项目放在
  `.star/auto/`，定时重跑也兼容仅有 `start/auto/` 的项目。独立自动化仓库通过
  `project.auto` 指定，支持 `dir`，未指定时先找 `.star/auto/` 再找仓库根目录。
  参见[脚本模板](automation/templates/star-auto/README.md)。
- 每轮在客户机的 `/var/lib/lightstar-runs/<runId>/work/` 重新检出项目和
  独立脚本仓库，分别放在 `project/` 和 `automation/` 中。脚本在本轮项目目录中
  执行，应使用相对路径，并能在同一虚机
  上重复执行。收尾后清理临时检出，不清理原工作目录或用户数据。原诊断页面
  的普通重试仍可以复用已有检出，适合修复后重试。
- 运行中打开「运行历史 → 预览」可查看本轮的虚拟机工作目录。具备实例 SSH
  权限且能获取连接地址时，点击「复制 SSH 命令」，在本地终端执行即可登录并进入
  本轮的 `work/` 目录。任务结束后临时目录会被清理，已复制的命令也将无法进入该目录。
- 默认跟随远端默认分支。配置了分支则每轮拉取该分支，固定 tag 或 Gerrit patch
  set 仍按指定版本执行。即使提交没有变化也会测试。任一仓库更新失败则终止本轮，
  不会使用旧代码。默认 runner 的 post 收尾和 AI 分析仍按原项目流程执行。
- 计划绑定部署创建时间、所有者、节点和虚机 UUID。成员失效、环境到期或执行账号
  失去权限会阻止执行。发布为公开或共享环境不授予计划和日志权限。计划不会自动
  开机或续期。使用 API 令牌创建的计划会在下发前重新校验该令牌。

## 理解结果

| 运行状态 | 含义 |
| --- | --- |
| 运行中 | 已登记，下发或等待客户机执行及日志收集 |
| 测试通过 | 本轮 case 退出码为 0，bootstrap 已收尾成功 |
| 测试失败 | case 非零，即使外层 bootstrap 返回 0 也算测试失败 |
| 执行失败 | 例如仓库不可用、prepare/build 失败或缺少用例脚本 |
| 跳过 | 上轮未结束或管理面错过了计划时间 |
| 未确认或超时 | 结果缺失、持续失联、执行超过 12 小时或收集超过 13 小时 |

运行开始前先登记 `runId`。客户机独立写入阶段、实际 SHA、case 退出码和外层
退出码。收尾结束后才封存本轮日志，避免串入首启或其他轮次的结果。日志归档
与测试结论分开显示。未能启动 runner 时，可能只有包含失败原因的引导日志。

| 文件 | 内容 |
| --- | --- |
| `bootstrap.log` | 调度摘要、检出过程、各阶段输出、提交号和结束状态 |
| `star-auto.log` | runner 记录的本轮脚本输出及测试结果 |
| `ai-report.md` | 本轮生成的 Markdown 复核报告，可在线查看原文或下载 |

报告在临时检出清理前由运行脚本保存，等待本轮结束后再读取，避免归档写到一半的
内容。AI 复核失败时生成的 `UNCONFIRMED` 报告同样保留，不会改变用例结果。关闭
复核、用例未执行或没有生成有效报告时，不提供空报告，也不会沿用旧报告。
归档不包含模型调用的原始调试日志。

管理面按偏移分批收集日志与报告。单个文件收集上限 64 MiB，超过时标记为
部分归档，继续等待测试结论。连续 5 分钟无法读取时保留已收到的部分。归档过滤
常见凭据、私钥及超长行，生成 SHA-256 校验值。项目脚本自身仍应避免输出秘密。
运行中的预览沿用归档脱敏规则，只展示已收集的完整行。单文件和 ZIP 下载均在归档后开放。客户机在下一轮启动时清理满三天的临时运行目录。

管理面的独立存储目录为 `<PolarStar 配置目录>/bootstrap-runs/`。嵌入式管理面
使用自己的 `cluster/manager` 配置目录。每小时清理一次，日志和报告保留 30 天，
每个所有者最多 2 GiB，超额时优先保留最近的运行。历史摘要保留 90 天。
删除虚机后，原所有者或管理员仍可以通过已记录的运行 ID 读取保留期内的日志。

## 管理面 API

所有接口要求登录。允许管理员及有权限的部署所有者操作。普通所有者使用令牌时
需有 `env:rw`。以下示例对部署 `lab` 的全部实例生效。

```bash
base="$POLARSTAR_URL/api/v1/cluster/environments/lab/bootstrap"
auth="Authorization: Bearer $TOKEN"
curl -fsS -H "$auth" -H 'Content-Type: application/json' -X PUT \
  "$base/schedule?scope=deployment" \
  -d '{"period":"weekly","weekday":1,"hour":2,"minute":0,"zone":"Asia/Shanghai","enabled":true}'
curl -fsS -H "$auth" -X POST "$base/runs?scope=deployment"
curl -fsS -H "$auth" "$base/schedule?scope=deployment"
curl -fsS -H "$auth" "$POLARSTAR_URL/api/v1/cluster/bootstrap/runs/$RUN_ID/logs/bootstrap.log"
```

| 请求 | 用途 |
| --- | --- |
| `GET schedule` | 返回计划、按时间倒序合并的成员运行历史和到期时间。传入 URL 编码的 `preview` 日历 JSON 可预览三次时间 |
| `PUT schedule` | 覆盖计划，`enabled=false` 暂停，恢复时重新计算下次时间 |
| `DELETE schedule` | 删除计划，保留历史 |
| `POST runs` | 立即运行，部署范围返回 `runs` 列表，每个实例有独立 ID 和状态 |
| `GET /api/v1/cluster/bootstrap/runs/{id}/logs/{file}` | 返回已归档的日志或 Markdown 报告，传 `download=1` 下载 |
| `GET /api/v1/cluster/bootstrap/runs/{id}/logs/{file}?preview=1` | 仅适用于 `bootstrap.log` 和 `star-auto.log`。返回 JSON，`state` 为运行状态，运行时 `text` 为脱敏后的日志尾部，结束后 `files` 列出可用归档 |
| `GET /api/v1/cluster/bootstrap/runs/{id}/logs/archive.zip` | 下载该次运行的所有已归档文件 |

`scope=deployment` 与 `member` 互斥。保留 `?member=worker` 单实例接口。部署查询返回 `memberCount`，计划不一致时返回 `mixed=true` 和 `plan=null`。

周期字段 `period` 可选 `hourly`、`daily`、`weekly`、`monthly`。
`minute` 范围 0–59，`hour` 为 0–23，`weekday` 为 0–6（周日为 0），
`day` 为 1–31。单成员部署可以省略 `member`。节点端使用独立的按次执行接口，
旧版节点无法执行时不会降级到复用旧代码的重跑接口。
