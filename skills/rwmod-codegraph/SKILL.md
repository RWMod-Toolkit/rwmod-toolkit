---
name: rwmod-codegraph
description: 使用独立的 codegraph-rwmod 补丁版 CodeGraph 为 RWMod/Luke 语项目创建、重建、同步并核验工程图索引。只要用户提到 RWMod 与 CodeGraph、ini/template 未入图、图索引初始化或更新、索引范围错误，或 CodeGraph MCP 断连后需要 CLI 回退，就使用本技能。
---

# RWMod CodeGraph 索引

只有“补丁来源正确、扫描边界正确、图内容已核验”同时成立，才把索引判为成功。CodeGraph 与工具包保持分仓；工具包只提供可选进程桥接，不增加 npm 或硬运行时依赖。

## 先观察

确认三个绝对路径：RWMod 项目根、根内 `rwmod.config.json`、`codegraph-rwmod` 仓库根。优先使用用户给定的仓库，其次检查同级 `codegraph-rwmod`；找不到时报告缺失路径，不要悄悄退回全局 CodeGraph。

工具包入口先运行 `rwmod project graph-status --project <项目>`。MCP 使用 `codegraph_status`，重建后传 `refresh: true`。内置扩展和同工作区仓库会自动发现，任意外部安装/源码目录用 `RWMOD_CODEGRAPH_HOME` 绑定。核对 `languageId=rwmod`、补丁基线提交、补丁清单哈希、解析器版本和索引状态。看到 `reindexRecommended: true` 时先完整重建。使用 `project graph-query`/`project graph-read` 或 `codegraph_query`/`codegraph_read` 前会通过同一补丁版 CLI 增量同步。要让图结果进入受控编辑证据，使用 `project graph-bridge` 或 MCP `codegraph_bridge`；生成结果必须带 `specId`，并在 ChangePlan `metadata.graphBridge` 中消费。应用前会重新核对项目哈希、源码范围、符号和游戏版本，不能用旧图证据绕过 ProjectIndex。

读取 `codegraph-rwmod/baseline.json` 和 `patch-manifest.json`，确认 `languageId` 是 `rwmod`、补丁文件存在。检查项目配置中的 `modRoot`、`configExtensions`、`customExtensions`、`assetExtensions`，并用实际文件核对这些值：

- `modRoot` 必须位于项目根内；项目根是生成 `.codegraph-rwmod` 的目录，不一定等于模组源码目录。
- `.ini` 与 `.template` 已内置，只把确实承载 RWMod 文本的额外扩展加入配置。
- 素材扩展从实际引用和文件中归纳，不盲抄示例；`.xls/.xlsx/.xlsm/.xlsb` 永远不是源码或素材。
- 配置已存在时保留其他字段。缺少配置时，只有任务允许创建项目配置才新增标准 `rwmod.config.json`；不要改用 `codegraph.json` 冒充 RWMod 配置。
- CodeGraph 不读取 `packing.exclude`。项目存在 `.rwmod` 历史时，确保原生 `codegraph.json` 的 `exclude` 包含 `.rwmod/`，并把 `codegraph.json` 加入 RWMod 打包排除；该文件只控制索引边界，不能代替 `rwmod.config.json` 或重复声明 RWMod 扩展。

## 准备补丁版 CLI

使用 Node.js 22.12 或更新的 22.x 运行补丁版。Ultimate 内置入口为 `extensions/codegraph-rwmod/runtime/dist/bin/codegraph.js`，独立 install-ready 包入口为 `runtime/dist/bin/codegraph.js`。用 `graph-status` 核对实际入口的补丁来源。

当 `upstream` 或构建产物缺失、补丁仓库刚更新时，在 `codegraph-rwmod` 根依次运行：

```text
pnpm install --frozen-lockfile
pnpm install:codegraph
npm ci --prefix upstream
npm run build --prefix upstream
```

源码入口为 `<codegraph-rwmod>/upstream/dist/bin/codegraph.js`。后续命令统一写成 `node "<入口>" ...` 并为路径加引号。若 `pnpm install:codegraph` 报告基线、补丁清单或上游工作区不匹配，停止并报告，不要重置用户改动。

## 创建或更新

先运行 `node "<入口>" status --json "<项目根>"`，再按状态选择唯一需要的动作：

- 用 `graph-status` 的 `indexPath` 核对实际目录。专用库用 `.codegraph-rwmod/`，WSL 访问 Windows 盘时用 `.codegraph-rwmod-wsl/`。仅有旧 `.codegraph/` 时保留原库，避免把专用入口与通用 MCP 混用。
- 尚未初始化或只有旧目录（`index_incompatible` 且 `initialized=false`）时执行 `node "<入口>" init "<项目根>"`。`empty_index` 表示零文件，核对配置与排除项。`writer_locked` 时查看 `writer` 与 `guidance`，等待写者结束后重试。
- 配置、补丁版本或扫描边界变化，或 `index.reindexRecommended=true`：`node "<入口>" index "<项目根>"`。切换到 CodeGraph 1.6.7 补丁后，对旧索引用同一个入口执行完整重建。中断后重试这条命令。
- 只有普通源码或素材增删改且完整索引仍兼容：`node "<入口>" sync "<项目根>"`。

看到 `[i] Run "codegraph sync" to update the index` 时，用同一个补丁版入口执行 `sync`。MCP 连接断裂时也回退到这个本地 CLI；不要切换到来源不明的全局命令。锁冲突先确认没有活跃索引进程，再用该入口的 `unlock`，不要手工删除数据库。

## 核验结果

索引命令成功不等于内容正确。至少执行：

```text
node "<入口>" status --json "<项目根>"
node "<入口>" files --path "<项目根>" --format flat --json
node "<入口>" query "<一个实际 Unit 名>" --path "<项目根>" --json
```

逐项核对：

1. `initialized=true`，`index.state=complete`，没有待同步变更或重建建议。
2. `languages` 包含 `rwmod`；零文件、零 RWMod 节点或只出现通用语言都算失败。
3. 配置选中的源码和素材均位于文件清单且语言为 `rwmod`；`modRoot` 外文件、`.rwmod`、备份和所有表格扩展不在清单中。
4. 查询返回实际 `unit` 节点，且 `filePath`、`language` 和原始属性元数据与源码一致。按任务需要再抽查 Turret、Projectile、Memory、Tag、素材与引用边。
5. 查询建造关系时，抽查 `canBuild_#_name` 和 `[canBuild_x] name` 是否形成指向 Unit 的引用边，并确认 `canBuild_x` 节已作为 Action 节点入图。

涉及动画/效果时，额外抽查 `animation_*`、`effect_*`、`projectile_*` 和 `asset` 节点，并用 `rwmod-toolkit` 的 `describe_asset_visual` 对同一 `assetUse` 引用核对整图像素、单帧和 `total_frames`。CodeGraph 证明的是语法关系，不证明 20 像素地块换算或运行时帧时序；两类证据必须分开报告。

不匹配时先修正入口、项目根或配置，再运行完整 `index`；不要直接修改数据库。交付时报告补丁基线提交、项目根、`modRoot`、文件/节点/边数量、语言列表、抽查符号和明确排除项。只有实际遇到三引号多行值时，才披露其错误恢复边界。

用户明确要求清理 CodeGraph 缓存时，先停止索引进程并列出精确目标；仅处理 `indexPath` 指向的专用库，保留通用 `.codegraph`，但普通排错不要用删除数据库代替 `sync/index`。可清理仓库 `dist`、`upstream/dist` 等构建产物；不得删除补丁、`baseline.json`、`patch-manifest.json`、RWMod 源码或素材。废弃目录按主 `rwmod` Skill 的安全清理边界处理。
