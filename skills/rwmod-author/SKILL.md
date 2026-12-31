---
name: rwmod-author
description: 以可回滚的计划流创建和编辑 RWMod/Luke 语模组，包括单位创建、属性修改、实体重命名、跨文件引用更新、素材移动和版本迁移。用户要求 AI 直接改模组、vibe coding、批量调整或修复后落盘时使用本技能。
---

# RWMod 直接编辑

把用户意图转换成可审查、可验证、可回滚的变更。禁止直接写 `.ini`、素材或授权配置。

需要跨文件联动、条件同步或项目一致性检查时，参考[钩子协议和示例](references/hooks.md)。先看 `hooks list`，已登记规则会随普通计划运行，复核 `metadata.hooks` 的自动修改。已有规则的项目使用 Node 入口。普通读取不触发同步。

## 用户交互

用户用自然语言明确提出编辑请求，即授权 Agent 在当前任务内生成并应用对应计划。扫描、诊断、操作 JSON、计划文件、完整 `planHash`、授权参数、复扫和回滚都由 Agent 处理；不得要求用户创建 `operations.json`、运行 CLI、复制哈希或在计划生成后重复确认。

用户明确要求“只看计划”“预览”或表示尚未决定时，只展示变更路径、关键属性和风险摘要，不应用计划。编辑范围含糊、危险动作未在原请求中明确、事实冲突或外部变化使意图不再确定时，先要求补充信息。

## 编辑闭环

1. 用 `project_summary` 和 `get_diagnostics` 记录项目哈希、目标版本和既有问题。
2. 用 `inspect_symbol`、`find_references`、`resolve_effective` 确定定义和覆盖链。改模板前用 `project_impact` 反查生效单位。
3. 涉及外观、动画、特效或贴花时，用 `rwmod-visual` 查看合成和播放过程。需要核对尺寸时用 `describe_asset_visual` 固定整图像素、单帧像素、`total_frames`、`frame_width/frame_height`、`scaleImagesTo`、`imageScale`、`core.globalScale` 和 `runtimeRadiusPx/tileSizePx` 基线。不要凭视觉比例写 `scaleImagesTo`；若表达式不可求值，先保留未知状态或请求运行验证。
4. 对不熟悉、含歧义或版本敏感的待写属性调用 `search_knowledge`、`get_fact`。`confirmed` 可直接使用；默认官方综合库中版本匹配、无冲突且有语义说明或正例的 `candidate/reviewed` 也可用于 `createUnit` 和 `setProperty`，应用后重新诊断，审计时列出相关 `specId`。不要为常规创建逐条索要批准。
5. 生成最小 `ChangePlan`，保留 `baseProjectHash`、基线诊断、明确意图和完整 `planHash`。批量重命名、二进制覆盖、版本迁移和目录全局模板只有在用户原请求已明确提出时，才写入对应 `explicitActions`。计划包含 `templateImpact` 时必须先核对直接消费者、遮蔽数量和遮蔽模板；不符合目标范围就改用显式 `copyFrom`。除非用户要求只看计划，否则在同一任务内直接应用。
6. 应用前验证当前项目哈希。基线变化时废弃旧计划并重新扫描；若原请求的意图与范围仍明确，重新生成并应用，只有变化导致意图或影响范围不确定时才暂停询问。
7. 若 `permissions.write=false`，自动把 `enableWritePermission` 与本次实际编辑放进同一计划，并用该计划的精确 `planHash` 完成首次 `--authorize-write`；成功后项目持续可写。若已为 `true`，直接应用计划。只读查询、审计或“只看计划”不得开启权限或应用计划。
8. 核对预检 `metadata.preflight` 的实际变化文件、diff 和新增诊断后应用。应用后重新扫描；比较新增或加重的语法、类型、引用和素材错误。核心会自动回滚回归。按影响验证，涉及游戏行为时补充对应场景，纯视觉变更检查合成整图、分件和帧。默认只报告用户关心的结果、重要风险和验证缺口。审计或追溯时再展开事务、路径和诊断。

原始 Luke 目录保持只读；项目相关计划、试验和测试产物只放实际 `modRoot` 的受管点目录，不写外部临时目录。`.bak`、`.rwmod`、VCS、私有数据和电子表格都不是模组源码编辑目标。

写动画时，先确认“整图尺寸”和“单帧尺寸”是两个不同量：`total_frames` 只切分图集，不会自动把一张任意宽图缩成合理单位大小；`scaleImagesTo` 先把单帧宽度归一到目标像素，再由 `imageScale` 做乘法微调。涉及比例或用户询问尺寸时，再列出像素和地块数。

## 复杂需求与配方筛选

创作前必须参考工具包 `examples/catalog.json` 中相关的示例，先按 concepts 和 intentTags 选择机制，再按 projects 中的目标版本筛选。用 `samplePath` 打开相关配置写法，核对 `resourceSlots` 中的外部依赖，再用 `relatedExamples` 定位可运行的独立工程。host 工程只验证通用宿主状态，不能证明某条机制已实现。遇到复杂机制还要参考相关配方，从 `relatedRecipes` 和 `knowledge/extensions/rwmod-pattern-library` 定位。示例和配方不设数量上限，以覆盖需求为准。没有匹配条目时，核对项目内相似单位或版本匹配的原版依据，不虚构参考。

核对相关依赖、素材替换、风险和验证条件。一般创作参考机制和边界，不复制整段案例或独特素材。明确导入配方时用 `change plan --recipe <id>`，见操作契约。

筛选后检测到 CodeGraph 时优先用它核对候选引用关系，否则使用工具包内置索引；两种路径都必须用 `resolve_effective` 和 ChangePlan 的 `projectEvidence` 核对实际覆盖链，再用版本匹配的规范事实核对待写属性。任一不成立就缩小方案或停止写入。CodeGraph 是可选增强，缺少时不得阻断完整编辑流。将机制改写成项目自包含的结构。审计时再列出示例、配方、引用关系、规范依据和验证证据。

## 操作选择

- 新单位：`createUnit`，目标扩展必须在项目源码白名单内。
- 任意模板：`writeTemplate`，只允许项目根内 `.template` 路径；内容按 UTF-8/LF 规范化，覆盖仍受事务快照保护，解析出的属性继续经过知识门禁。给一个或一组明确单位应用模板时，用 `setProperty` 写 `[core] copyFrom:模板A,模板B`；不要在单位目录新建 `all-units.template`。只有用户明确要求目录内所有单位自动继承时，才创建或修改 `all-units.template`，并加入 `globalTemplate` 授权。
- 属性用 `setProperty` 或 `removeProperty`，多个修改可放进同一个计划。插入完整节用 `createSection` 的 `before` 和有序 `properties`。向行动链或单位生成列表增删单项用 `appendListItem`、`removeListItem`，[操作契约](references/change-operations.md)有示例。
- 空节：`removeEmptySection`，只清理诊断确认的空命名节；节内存在属性、注释或原始内容时会拒绝执行。`removeProperty` 保留节标题。整节清理使用 `removeSection` 并通过 `comments` 选择保留或删除注释。
- 自动触发：隐藏动作的 `autoTrigger`/`autoTriggerOnEvent` 由 `[core] autoTriggerCooldownTime` 节流；不要用 `addActionCooldownTime` 伪装自动触发间隔。同一单位的多个动作共享 `customTimer`，使用前必须检查其它读写者。
- 建筑框对齐：`alignBuildingFootprint`，从有效 `footprint` 自动计算并写入 X/Y 实体偏移；用于修复 `RWMOD_BUILDING_FOOTPRINT_OFFSET_MISMATCH`，不要靠截图手算缩放值。
- Unit/Turret/Projectile/Action/Effect/Animation/Attachment/Memory：`renameEntity`，先检查所有入边。
- 受控引用替换：`updateReferences`，全项目范围视为批量重命名。
- 素材整理：`moveAsset`，同步相对引用；覆盖二进制需明确授权。
- 版本迁移：`migrateVersion`，旧版/Beta 通道必须显式给出，规则不得凭空推断。

## 停止条件

仅查询或预览、计划基线变化导致意图不确定、路径越界、符号链接逃逸、事实冲突或版本不匹配、用户原请求未明确包含破坏性动作时停止应用，返回具体补救步骤。来自未知或受限来源的候选事实仍先转 `rwmod-evidence`。`enableWritePermission` 必须和本次实际编辑同计划提交，不能单独用于只读任务。

生成计划前按需读取 [操作契约](references/change-operations.md)；使用 CLI 时读取 [编辑 CLI](references/cli.md)。
