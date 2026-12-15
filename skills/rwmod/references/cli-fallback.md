# CLI 回退

源码检出执行显式 `node rwmod.mjs install`，如需同步技能使用 `--skills-dir <.agents/skills>`。MCP 不可用时使用 `rwmod ... --json`，保留结构化结果：

- 清单与诊断：先用紧凑的 `rwmod project summary --project <config> --json`，再按需调用 `rwmod project diagnose --project <config> --json`
- 完整索引：仅在确实需要一次读取全部文件、符号和引用时调用 `rwmod project scan --project <config> --json`
- 引用与素材：`rwmod project refs|assets --project <config> --json`
- 有效值：`rwmod project effective --project <config> --path <relative> --json`
- 默认规范查询：`rwmod search --query <key> --json`、`rwmod get --spec-id <specId> --json`
- 官方综合库重建与检查：`rwmod kb build --json`、`rwmod kb check --json`
- 本地覆盖构建：`rwmod kb build --sources knowledge/local/manifest.json --canonical knowledge/local/canonical --database knowledge/local/rwmod.db --no-routes --json`
- 编辑：`rwmod change plan ... --json`，核对 `metadata.preflight` 变化文件与新增诊断后，明确的编辑请求在同一任务内继续执行 `rwmod change apply ... --json`

省略路径时 CLI 使用官方综合库；隔离评测或本地覆盖可显式增加 `--database <sqlite>`。CLI 当前不提供来源列表与来源比对的等价命令；需要这两项时使用 MCP 的 `list_knowledge_sources` 和 `compare_knowledge_sources`，不要用文件名或来源数量自行裁决冲突。

不要用通用文本编辑器替代 `change apply`。

部署检查用 `skill install --source skills --agents-dir <项目技能目录> --dry-run --json` 查看所有受管文件差异。确认后运行 `node ./rwmod.mjs install --skills-dir <项目技能目录>`。安装只更新缺失或变化的受管文件，保留额外文件。
