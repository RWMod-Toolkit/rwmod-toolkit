---
name: rwmod
description: 路由铁锈战争 RWMod（Luke 语）模组的理解、查询、编辑、诊断、证据核验与迁移工作流。只要用户提到 RWMod、铁锈单位 ini、Luke 语、模组属性、引用、素材或想让 AI 自主修改模组，就使用本技能选择正确的子 Skill 和渐进读取层级。
---

# RWMod 主路由

按目标读取相关模组和知识库内容。

## 固定边界

- 机器语言 ID 是 `rwmod`；“Luke 语”只是显示别名。默认版本是铁锈战争 1.15 正式版，旧版或 Beta 需显式标注。
- `.ini`、`.template` 和项目白名单自定义扩展才是源码。`.xls/.xlsx/.xlsm/.xlsb` 只属于知识语料，可补充属性与 builtin，但不能解析、索引或编辑为 RWMod 源码。
- CodeGraph 是可选独立产品；`project_summary` 自动发现。`codeGraph.preferredForRead=true` 时先用 `codegraph_query`/`codegraph_read`，再以静态索引核对继承、诊断和 ChangePlan；能力无效时报错，禁止冒用通用 CodeGraph。
- `confirmed` 事实可直接驱动修改。默认官方综合库中版本匹配、无冲突的 `candidate/reviewed` 事实也可驱动 `createUnit` 和 `setProperty`，应用后重新诊断，审计时列出 `specId`；冲突、版本不匹配和破坏性操作仍需人工决定。
- `knowledge` 子模块提供默认启用的官方公开综合规范；CLI 与 MCP 自动发现其 canonical 并重建本地查询缓存。未知许可原文只能通过被忽略的 `knowledge/local/manifest.json` 显式接入，不能混入公开规范。
- 项目与知识 MCP 默认提供只读工具；单项目可直接用 `rwmod mcp stdio --config <rwmod.config.json>` 启动，多项目才需要 `rwmod.mcp.json`。白名单项目公开 `change_plan` 和 `change_apply`，首次应用提供精确 `authorizedPlanHash`。MCP watcher 只刷新内存 ProjectIndex，不写模组；多项目外部引用使用 `find_external_references`，只有唯一匹配才可确认。仿真 MCP 只操作隔离会话，默认不暴露 unsafe 工具。模组源码写入只能通过经过哈希校验的 ChangePlan；不要绕过计划直接编辑文件。

## 选择子 Skill

- 用户问属性、语义、有效值、代码作用或引用关系：使用 `rwmod-query`。
- 创建、修改、重命名、移动素材、条件同步钩子或版本迁移用 `rwmod-author`。
- 用户要求排错、审查、检查缺失素材或兼容性：使用 `rwmod-audit`。
- 涉及视觉的请求都可使用 `rwmod-visual`，包括只看效果、动画查看与回放、特效链、单位合成、贴花、移动、显示异常、截图对照，以及贴图设计、像素画板、组织生图参考、精灵帧和队伍色。
- 用户要求为 RWMod 创建、重建、同步或排查 CodeGraph 工程图索引：使用 `rwmod-codegraph`。
- 用户问来源、证据、可信度、冲突，或要导入代码表：使用 `rwmod-evidence`。
- 用户要求运行验证，或改动影响游戏行为时，使用 `rwmod-simulator` 选择相关场景。纯外观修改复核整图、帧和挂点，文案修改核对实际显示内容。

明确编辑请求即授权范围内应用。只看方案、预览或审计时不应用。破坏性操作须明确授权。

## 渐进读取

按需逐级增加信息，得到答案后立即停止：

1. 清单：`project_summary`，确认项目、版本、规模、诊断和 `codeGraph` 状态；未配置目录可只读扫描，编辑前 `project init`。
2. 图优先：就绪时用 `codegraph_query` 定位实体，再用 `codegraph_read` 读取源码与关系；未安装则跳过。
3. 静态补证：用 `inspect_symbol`、`find_references` 核对稳定 ID、有效引用和影响面；资源、标签分别检查 `resourceUse`、`tagUse`。
4. 规范条目：`search_knowledge` 后 `get_fact`，检查状态、类型、约束和版本。
5. 来源与冲突：用 `list_knowledge_sources` 核对许可边界；条目冲突时先用 `compare_knowledge_sources` 对照各来源，再按需调用 `get_evidence`。

默认分页 10 条，单次不超过 50 条。优先稳定 `projectId`、`symbolId`、`specId`，项目路径始终使用根内相对路径。

## 安全清理

用户明确要求清理缓存、构建产物或废弃目录时，先用 `rwmod project clean-artifacts --dry-run` 解析并列出模组受管产物的精确绝对路径，再按需用 `--kind plans|simulator|testPackages` 清理；活动仿真或索引会话先停止。可以清理可重建的 `dist`、`build`、Gradle 构建缓存、失效会话登记，以及已确认不含源码、素材、项目配置或补丁的临时目录。`.rwmod/history` 是回滚数据而不是缓存；不要删除源码、素材、`rwmod.config.json`、补丁或真实模组。目标明确时直接执行，无需重复确认；目标含糊或越出用户指定范围时先询问。删除后报告范围、是否受 Git 跟踪及可恢复性。

## 交付判断

默认报告结果、风险和验证缺口，审计时展开依据。回答前确认版本、继承值、引用副作用、来源许可、写入权限、计划哈希和回滚快照。CLI 回退命令见 [CLI 回退](references/cli-fallback.md)。
