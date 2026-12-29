---
name: rwmod-audit
description: 只读审计 RWMod/Luke 语模组的语法、类型、继承、引用、LogicBoolean、素材、路径安全和版本兼容性。用户要求检查模组、解释报错、找缺失或孤立素材、评估迁移风险，或编辑前后验收时使用本技能。
---

# RWMod 只读审计

先建立可重复的诊断基线，再按影响关系解释问题。审计不修改文件、不执行外部检查器，也不把候选规范当作错误规则。

## 审计顺序

1. `project_summary`：确认项目 ID、目标版本、哈希与统计。
2. 诊断较多时用 `get_diagnostics(summary=true)` 按严重度和诊断码汇总，比较条数与去重后的来源位置数 `sourceCount`。按码和严重度下钻明细，先取 error，再取 warning。`engineFatal` 区分确定原版拒载。核对入口本地加载状态和消费单位、有效属性来源。
3. 对引用问题调用 `inspect_symbol` 与 `find_references`，区分定义缺失、大小写不匹配、显式 external 和本地未解析。
4. 对继承或重复键调用 `resolve_effective`，说明覆盖链而非只引用文本位置。
5. 对属性类型和兼容性调用 `search_knowledge`、`get_fact`；只有 confirmed 规则可形成确定诊断结论。
6. `list_assets(includeVisual=true)` 与 `assetUse` 边交叉核对缺失、孤立、大小写和移动影响。用 `duplicates=true` 按内容查重，核对每个路径的有效引用数、地图配图和动态加载。重复或零引用都不能证明可删除。需要评估显示效果时再调用 `describe_asset_visual`，核对物理像素、图集帧和 20 像素地块换算。

多项独立检查可合并为一次 `project_batch`，例如 `[{"op":"summary"},{"op":"diagnostics","summary":true},{"op":"assets","duplicates":true}]`。两种汇总结果均按组分页。

扫描不会执行项目配置中的 probe。只有用户明确要求 `probe run` 时才允许外部检查器按 JSON Lines 协议启动。

## 必查边界

- 继承环、重复键、错误布尔/整数/数值类型、括号或引号不平衡的 LogicBoolean。
- 未知 Unit/实体/Memory/素材引用以及仅大小写不同的路径。
- 中文路径、CRLF/LF、BOM 和自定义源码扩展。
- 缺失与孤立素材、`.bak`、VCS、`.rwmod`、符号链接逃逸。
- `.xls/.xlsx/.xlsm/.xlsb` 不得出现在源码、符号或素材清单；它们只能在知识来源中出现。
- 1.15、旧版与 Beta 规则不能混用。
- `radius` 的源码单位是像素；原版运行值为 `trunc(radius * core.globalScale)`，普通地图再除以 20 得地块半径。不要把 `scaleImagesTo` 当作半径或把容器动画帧数当作 `total_frames`。

## 报告格式

先给结论和项目哈希，再按 error、warning、info 排序。每项包含诊断码、相对路径、范围、现象、有效值/影响边、规范状态和最小修复方向。明确区分：既有问题、此次新增问题、无法由当前证据判断的问题。

不要在审计中直接修复。用户要求落盘时转 `rwmod-author`，保留当前诊断基线。CLI 回退见 [审计 CLI](references/cli.md)，诊断分类见 [诊断解释](references/diagnostics.md)。
