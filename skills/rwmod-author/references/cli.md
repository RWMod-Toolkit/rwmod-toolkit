# 编辑 CLI

本页是 Agent 内部执行和开发排错参考。普通用户只需提出自然语言修改请求；该请求即授权 Agent 在同一任务内生成并应用对应计划。不得要求用户创建操作文件、运行下列命令、复制 `planHash` 或在计划生成后重复确认。

```powershell
rwmod change plan --project <config> --operations <operations.json> --intent <说明> --output .rwmod/plans/<plan.json> --json
rwmod change inspect --project <config> --plan .rwmod/plans/<plan.json> --path <文件> --json
rwmod change apply --project <config> --plan <plan.json> --json
rwmod change apply --project <config> --plan <plan.json> --authorize-write <planHash> --json
rwmod history recover --project <config> --transaction-id <id> --json
rwmod history list --project <config> --json
rwmod history restore --project <config> --transaction-id <id> --json
```

`history list` 默认分页返回事务摘要；只有排查快照条目时增加 `--details`。`change apply` 与 `history restore` 默认返回诊断计数和新增回归，既有诊断详情继续通过 `project diagnose` 分页读取。

`change plan` 在候选快照上预演，默认返回计划路径、哈希、变化文件数量和诊断摘要。`change inspect` 分页读取差异段（`--view diff`）、新增诊断（`--view diagnostics`）、阻断回归（`--view regressions`）或有效覆盖（`--view effective`）。用 `--path` 和 `--section` 收窄，`--details` 读取完整预检。预检失败时用 `--report` 读取保存的 `change plan --json` 输出，报告路径按调用目录解析。暂存失败以从 1 开始的操作序号、类型、路径与选择器定位问题。`--preview-only` 仅返回预检计划。操作文件相对调用目录，计划文件和源码路径相对模组根。除非用户明确要求只看计划或范围尚未确定，Agent 应在同一任务内继续执行 `change apply`。应用会校验权限、计划哈希、项目哈希和诊断基线，并在写前创建 `.rwmod/history` 快照；基线变化时废弃旧计划，重新扫描后按仍然明确的原请求生成新计划。

第二种 apply 用于 `permissions.write=false`；明确的编辑请求必须让计划同时包含 `enableWritePermission` 和实际编辑，Agent 首次用该计划的精确 `planHash` 写入，成功后权限持续为 `true`。MCP 的 `change_apply` 使用 `authorizedPlanHash` 同样完成首次授权。重复节可用 `sectionOccurrence` 指定第几节，重复键用 `occurrence`，实体重命名可用 `path` 或 `symbolId` 精确限定。失败时读取 `error.details`，中断使用 `history recover` 校验前后文件哈希。单独开启权限的计划仍会被核心拒绝。

`change plans` 只读列出受管计划、基线、关联事务阶段和运行 ID。无事务的计划可能仍是草稿。`change plan` 与 `change inspect` 可加 `--changed-paths` 返回修改路径及按来源去重的基线、新增诊断计数。`change inspect --view effective` 可重复给出 `--path`，一次构造前后快照。
