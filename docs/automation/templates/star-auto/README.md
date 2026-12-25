# `.star/auto/` 示例

复制到被测项目仓库的 `.star/auto/`，按项目改命令后提交：

```bash
mkdir -p <repo>/.star/auto
cp -R docs/automation/templates/star-auto/. <repo>/.star/auto/
chmod +x <repo>/.star/auto/*.sh
```

也可以把 `.star/auto/` 放进独立的自动化仓库（创建环境时用 `project.auto` / CLI `--auto-url` 引用）。
此时脚本文件可以放在仓库根目录，或保留 `.star/auto/` 目录；脚本的工作目录仍然是项目仓库。
两种模式使用同一套模板文件，不需要改写阶段脚本；平台负责把 `AUTO` 指向实际脚本目录。

## 定时重跑与路径变化

阶段脚本必须在本轮项目目录中工作。诊断重跑可能复用原目录，定时重跑则每轮切到新的
`/opt/psr/<runId 前 24 位>/work/project`；成功后该轮 `work/` 会被删除，失败时保留现场。
旧项目仅有 `start/auto/` 时，PolarStar 定时重跑也会按相同规则执行，新项目统一使用
`.star/auto/`。

- 用相对路径或 `pwd -P` 定位本轮项目，不要写死 `/home/ubuntu/repo`、`/opt/psr/...`
  或依赖上一轮留下的文件；脚本要在目录变化和复用原目录时都能执行。
- 容器、卷、网络、镜像标签、锁等可变资源不要使用跨构建共享的固定名。修改已有脚本时，
  先列出所有依赖该固定名的位置（创建、`inspect`/`start`/`exec`、Makefile、清理和测试），
  再选择由本轮物理路径或项目自己的 job ID 派生的隔离名，并传给全部相关命令。
- 同名资源属于另一个 checkout 时，不要删除、重建或复用它；在隔离名称下构建或明确失败。
  清理只处理本轮明确拥有的资源，禁止按前缀批量删除或全局 prune。如果本轮成功后会删除
  工作目录，先释放仍挂载该目录的自建容器，避免留下指向已删除路径的容器。
- 至少验证三种场景：同名容器挂载旧路径、连续两轮工作目录变化、两个 checkout 并发构建。

完整契约和反例见 [`../../SKILL.md`](../../SKILL.md)。

每个脚本都是**项目自己的普通脚本**：平台只负责工作目录、超时和输出收集，
不向脚本注入平台变量，也不要求脚本写平台文件。阶段由文件名决定
（`<NN>-<stage>.sh`，`stage ∈ prepare|build|case|post`），退出码表达该阶段结果：

- `prepare`/`build` 非 0 → 环境 failed；
- `case` 非 0 → 业务失败，环境保持 ready；
- `post` 非 0 → 只记告警。

详细报告（run.md、junit、tar 等）由项目自己写到它习惯的位置，回收时从客户机取。

默认 runner 在 `case` 阶段结束、`post` 收尾执行后，会调用已安装并认证的 Codex 复核
引导/测试日志，并把 AI 验证报告写到 `.star/ai-report.md`（结论为 `AGREE`、
`DISAGREE` 或 `UNCONFIRMED`；测试失败时先列出失败 case 清单，再逐个 case 说明直接
原因、根因判断和排查/修复建议）。Codex 以最高权限运行，但 prompt 禁止修改源码、测试和
产物；`LIGHTSTAR_ANALYZE=0` 可关闭，分析失败不影响用例结果。
