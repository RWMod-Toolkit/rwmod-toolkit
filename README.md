# RWMod Toolkit

为《铁锈战争》1.15 模组作者和 AI Agent 提供的本地工具。可以查 INI 属性、追踪模板继承、预览单位、分批修改配置，并在基于 RWX 还原的仿真环境中验证行为。命令行（CLI）适合手工查询和自动化，MCP 让 Agent 直接使用项目工具，Skill 提供按任务选用工具的说明。

## 六个模块分别能做什么

| 想解决的问题 | 模块 | 入口与结果 |
| --- | --- | --- |
| 改动会影响谁，出错后怎么恢复？ | **rwmod-toolkit 本体** | 扫描源码和素材，查有效属性、引用与诊断。用 ChangePlan 预演、应用、恢复修改，按条件同步派生字段，打包为 `.rwmod` |
| 某个属性能写在哪里，值该怎么填？ | [基础知识库 rwmod-knowledge-base](https://github.com/RWMod-Toolkit/rwmod-knowledge-base) | 按属性名和稳定标识 `specId` 查询版本、适用分区、值类型与来源，供编辑预检使用 |
| 怎么把多段配置组合成可运行的机制？ | [进阶知识库 rwmod-pattern-library](https://github.com/RWMod-Toolkit/rwmod-pattern-library) | 通过 `catalog.json` 查找可复用配方，对照单位、模板及配套场景学习组合方式 |
| 跨文件继承和引用如何串起来？ | [工程图 codegraph-rwmod](https://github.com/RWMod-Toolkit/codegraph-rwmod) | 为 RWMod 建立可复用的项目索引，查询符号和关系，通过 GraphBridge 将证据关联到变更计划 |
| 单位、动画和特效看起来怎样？ | [视觉扩展 rwmod-visual](https://github.com/RWMod-Toolkit/rwmod-visual) | 查看单位合成、动画和特效，检查图集、队伍色与挂点。新版还可逐帧画像素部件、试装并导出透明 PNG |
| 行动为什么被拒绝，资源在何时改变？ | [模拟器 rwmod-simulator](https://github.com/RWMod-Toolkit/rwmod-simulator) | 在 1.15 仿真环境中启动沙盒或无窗口场景，追踪条件与行动链，查询队列、资源和事件，保存断言与运行证据 |

**本文描述当前源码。** 模块各自发布，源码与可下载的成品可能处于不同版本。使用发行包时先查同一版本的 `release.json`，再用 `project visual capabilities`、`project graph-status`、`sim status` 确认实际可用的扩展。新版画板等功能需要对应版本的视觉扩展。

## 下载哪一包

**推荐 Windows x64 用户下载 [Ultimate 完整版](https://github.com/RWMod-Toolkit/rwmod-toolkit/releases/latest)**，一次获得编辑、知识与配方查询、工程图、画板、动画预览和原版仿真功能。v0.8.0 提供 Core、Pro、Ultimate 三档。Pro 和 Ultimate 内置模拟器 v0.7.0，Ultimate 另含视觉扩展 v0.5.0 和 CodeGraph-RWMod v0.9.0。下表说明各档的内容。请在[工具包发布页](https://github.com/RWMod-Toolkit/rwmod-toolkit/releases)查看目标版本实际提供的附件。文件名中的 `<版本>` 对应本体版本。下载后可用 `Get-FileHash -Algorithm SHA256 -LiteralPath <文件>` 对照同一发布中的 `SHA256SUMS.txt`。

| 文件后缀 | 适合 | 包含内容 |
| --- | --- | --- |
| `-core.zip` | 轻量扫描、诊断、引用查询和打包 | 核心 CLI、MCP、技能和预编译产物。使用知识查询或需要知识预检的编辑时，另配基础知识库 |
| `-pro.zip` | 复现运行问题、验证模组行为 | Core 加基础知识库、Windows x64 模拟器 |
| `-ultimate.zip` | 同时需要编辑、画面预览、工程图和仿真 | Pro 加进阶配方、视觉扩展和 CodeGraph-RWMod |
| `-windows-x64-rust.zip` | 运行独立原生 CLI/MCP | 单独使用时可离线扫描、诊断、查询引用、打包和运行静态批量查询。知识库维护、个人库、配方、条件同步和扩展操作使用完整包 |

三档 ZIP 都以 `bin/rwmod.exe` 为默认入口。项目静态分析统一由 `rwmod-core` 执行。完整工具集需要本机 Node.js 22 或更高版本来加载扩展和 MCP SDK，扩展通过 N-API 使用同一个 Rust 内核。各档都内置八个 Agent 技能，可直接运行 `install` 安装。原 Agent 包用户如需同时使用基础知识和进阶配方，请选择 Ultimate。

## 机制索引与示例

[机制索引](examples/catalog.json) 整理了 50 个机制条目，每条有独立的配置样例、检查方法和相关配方。通过 `samplePath` 打开 INI 或模板。`resourceSlots` 列出配套模板或外部素材，`riskCodes` 标出高频逻辑、全局范围扫描等注意事项。可按关键词或标签查找，使用项目 ID 定位到配置目录。

- 10 个独立工程提供可读的配置和场景。目录中的场景路径相对工具包根目录。调用 `sim run` 时从项目的 `modRoot` 起算，如 `tests/simulator/positive.rwsim.json`。
- 7 个宿主工程用于练习加载、操作和断言。`samples/` 是供阅读的配置片段，位于游戏加载范围之外，部分样例需要上下文或外部资源才能运行。宿主通过检查只说明对应场景成立，不代表关联的每种机制都已运行验证。
- 完整的组合实现可按配方 ID 查看进阶知识库。属性解释以目标版本的基础知识库为准。

### 组合练习

在独立练习目录中保留样例文件名。使用 `copyFrom` 的文件与其引用的模板放在同一目录。`SHARED:` 指向游戏提供的共享图像，工具包不分发这些素材。

| 练习 | 一起使用的样例 | 观察要点 |
| --- | --- | --- |
| 苗圃车 | `actions-04`、`actions-10`、`foundations-01` | 从车辆展开为苗圃，建造测点后撤收 |
| 码头与拖车 | `attachments-transport-01` 至 `04`、`templates-resources-05` 和 `06` | 分配左右装卸位，观察拖车展开后挂点更换 |
| 渡船与旅客 | `attachments-transport-05` 和 `06` 分别给水陆两用宿主与陆地单位继承 | 登记渡船后换位，检查返回对象及剩余运力 |
| 计件器 | 宿主继承 `templates-resources-03.template`，同时放入 `02` 模板和[随附的十帧数字图集](examples/tutorial-templates-resources/samples/digits.png)（每帧 7 × 13） | 比较 09 与 10 的两个取帧表达式 |
| 航标镜片 | `visual-effects-01` 和 `02` | 只生成派生航标，分别选装左灯或右灯 |

## 从 v0.7.5 升级

- 推荐解压 Ultimate 到新目录，保留原项目、钩子登记和历史。若安装过技能，在新目录重新运行 `node .\rwmod.mjs install --skills-dir "<你的技能目录>"`，并将 MCP 客户端的启动路径改到新版入口。
- 曾用 `sim link` 指定外部程序的用户，先运行 `sim status` 核对实际路径。需要使用随包模拟器时，停止旧会话后执行 `sim link managed` 并重新开局。使用外部视觉或工程图扩展时也请核对环境变量。
- 首次切换到专用工程图索引时，按 `project graph-status` 返回的 `rebuildCommand` 初始化。原通用索引可保留。
- 升级前已运行的场景如果有意测试行动被拒绝，请在场景中声明 `expectRejection`。未声明的拒绝现在会让该场景失败。

完整更新与兼容性说明见 [v0.8.0 发布页](https://github.com/RWMod-Toolkit/rwmod-toolkit/releases/tag/v0.8.0)。

## 把自己的经验和配方加入工具包

请用包含 `kb install` 的新版源码或测试包。v0.8.0 正式包尚未包含这个入口。个人库默认放在 `knowledge/local/library.json`。若希望换工具包目录后仍能使用同一份库，先给 CLI 和 MCP 配置相同的 `RWMOD_LIBRARY_HOME` 目录。个人笔记不参与规范审核，导入也不会修改内置代码表。

### 先试用随附示例

从工具包根目录运行。两个文件可以单独安装，也可以一次导入。发布包中 Pro 和 Ultimate 带知识模板，Ultimate 另带配方模板。

```powershell
$notes = ".\knowledge\templates\notes.json"
$recipes = ".\knowledge\extensions\rwmod-pattern-library\templates\starter.json"
node .\rwmod.mjs kb install $notes $recipes --dry-run --json
node .\rwmod.mjs kb install $notes $recipes --json
node .\rwmod.mjs search 扫描 --personal --json
node .\rwmod.mjs kb recipes 信标 --json
node .\rwmod.mjs kb recipe local:survey-beacon --full --json
```

- 从[知识笔记模板](knowledge/templates/notes.json)开始记录适用范围、写法、规范 ID 和关联配方。普通 `search` 继续只查规范，`search --personal` 可分页列出笔记。
- [配方模板](knowledge/extensions/rwmod-pattern-library/templates/starter.json)含勘测信标和护盾面板。信标用空白贴图演示模板继承与独立计数，面板只写入一个可复用模板。内置配方按原 ID 查询，个人配方加 `local:`。
- 改写时请把清单复制到自己的工作目录，修改条目 ID 和内容。重复安装相同内容不会写盘。同一 ID 内容不同会停止整批导入，核实后可以用 `--force` 更新个人条目。它不会覆盖模组中的已有文件。

### 再把配方放进模组

```powershell
$project = ".\examples\tutorial-foundations"
$recipe = "local:survey-beacon"
node .\rwmod.mjs change plan --project $project --recipe $recipe --preview-only --json
$plan = (node .\rwmod.mjs change plan --project $project --recipe $recipe --changed-paths --json | ConvertFrom-Json).data
$plan.changedPaths
```

目标路径从 `modRoot` 起算。工具只补齐配方缺少的 INI 和模板，保留相对路径及 `ROOT:` 引用。文件同名但内容不同、单位冲突或预检失败时，请先处理冲突。纯模板不会自动给现有单位添加 `copyFrom`。配方依赖的素材须另行准备。

带场景的配方可以在应用前试跑。场景单独写到 `.rwmod/simulator/scenarios/recipes/`，不会自动运行，也不会被模组源码事务回滚。

```powershell
$scene = (node .\rwmod.mjs sim scenario-import --recipe $recipe --project $project --json | ConvertFrom-Json).data.scenarios[0].path
node .\rwmod.mjs sim run $scene --candidate-plan $plan.outputPath --project $project --brief --json
```

确认目标模组和文件清单后执行下行。若项目为只读配置，`--authorize-write` 仅授权这份计划，不改变长期权限。对允许写入的项目可使用 `history restore <transactionId>` 恢复。

```powershell
node .\rwmod.mjs change apply --project $project --plan $plan.outputPath --authorize-write $plan.planHash --json
```

### 导入前解决同名冲突

用 `kb recipe <id> --project <项目>` 可一次查看拟新增文件、已有相同文件和冲突。若项目中已有同名单位，可以同时改名和调整目录。例如在工作目录保存下面的 `map.json`。

```json
{
  "units": { "survey_beacon": "outpost_beacon" },
  "paths": {
    "units/survey_beacon.ini": "outpost/beacon.ini",
    "components/survey_hull.template": "outpost/hull.template"
  }
}
```

```powershell
node .\rwmod.mjs kb recipe $recipe --project $project --json
node .\rwmod.mjs kb recipe $recipe --project $project --recipe-map map.json --json
node .\rwmod.mjs change plan --recipe $recipe --project $project --recipe-map map.json --changed-paths --json
node .\rwmod.mjs sim scenario-import --recipe $recipe --project $project --recipe-map map.json --json
```

三步使用同一份映射。路径相对于模组根目录，工具会调整 `copyFrom`、支持的静态单位类型引用和配套场景中的单位选择器。标签、显示文本、实例引用和素材路径保持原样。含动态表达式的引用和移动后的素材依赖需要人工核对。仍有冲突时整份计划拒绝覆盖。场景按映射后的内容区分，原场景保留。

MCP 的 `project_batch` 可传 `{"op":"recipe","id":"local:survey-beacon","recipeMap":{"units":{"survey_beacon":"outpost_beacon"}}}` 预览。生成计划时在 `change_plan` 中传入相同的 `recipeMap` 对象。

MCP 的 `search_knowledge` 和批量请求 `knowledge` 支持 `personal: true`。批量请求 `recipes` 可用 `offset` 和 `limit` 翻页。授权项目用 `change_plan` 的 `recipe` 生成计划，和 `operations`、`candidates` 三选一。安装个人库仍从本地 CLI 指定文件。

## 先试一次只读检查

建议使用 [Node.js 22.13 或更高的 22.x 版本](https://nodejs.org/api/sqlite.html)，以便直接使用内置 SQLite。解压后进入含 `rwmod.mjs` 的目录，以下 PowerShell 命令读取随包示例。检查自己的项目时请同时替换模组路径与单位文件名。

```powershell
$project = ".\examples\tutorial-foundations"
node .\rwmod.mjs project summary --project $project --json
node .\rwmod.mjs project diagnose --project $project --summary --json
node .\rwmod.mjs project diagnose --project $project --json
node .\rwmod.mjs project assets --project $project --duplicates --visual --json
node .\rwmod.mjs project impact --project $project --path "units/base.template" --section core --key maxHp --json
node .\rwmod.mjs project unit-actions --project $project --path "units/agent_tutorial_host.ini" --json
```

`--project` 指向配置文件或项目目录。示例配置的 `modRoot` 是 `mod`，所以 `--path` 从 `units/` 开始。未配置的模组目录可先用 `project summary` 查看。需要建立配置时再运行 `project init --project <目录>`。

修改模板前，用 `project effective` 找到属性的来源文件和节，再用 `project impact` 反查这个声明。上例查询 `[core] maxHp`，可以看到 `units/agent_tutorial_host.ini` 正在用模板里的值。重复声明按提示补 `--line <行号>`，从 1 开始。MCP 的 `project_impact` 接收 `projectId`、`path`、`section`、`key` 和可选的 `line`、`offset`、`limit`。

`unitCount` 按单位文件去重。`activeCount`、`overriddenCount` 和 `ignoredCount` 分别统计生效、被覆盖和标为 `IGNORE` 的位置，合计为 `total`。同一个单位的多个节可能分别计数。即使值相同，来自其他声明的覆盖也能区分。结果只覆盖现有继承链，跳过的节、宏的间接依赖和运行时效果不在其中。拟新增或修改属性时，用完整入口的 `change inspect --plan <计划> --view effective --values-only` 核对实际值差异。

诊断较多时，`project diagnose --summary` 先应用过滤条件，再按严重度和诊断码分组，同一严重度下条数多的组排在前面。`count` 是组内诊断条数，`sourceCount` 按来源路径和字节范围去重，`engineFatalCount` 是确定拒载的条数。查看具体位置时，去掉 `--summary`，加上 `--code <诊断码> --severity <严重度>`。MCP 的 `get_diagnostics` 对应参数为 `summary: true`，Rust 原生 MCP 使用 `project_diagnose`。

`project assets --duplicates` 按内容哈希查重。组内任一文件同时匹配 `--prefix` 和 `--query` 时，会列出整组相对路径及各自的有效本地素材引用数 `referenceCount`。每组的 `duplicateBytes` 按单份大小乘以多出的份数计算，按此值降序排列。地图配图、动态路径等可能没有静态引用，整理前需逐项核对。MCP 的 `list_assets` 对应参数为 `duplicates: true`。两种分组查询都按组分页，`total` 是匹配的组数。

接入 Agent 时按需选择技能安装或 MCP。下例在工具包目录中安装到指定技能目录，再启动单项目 MCP 标准输入输出服务。实际使用时把 MCP 命令交给客户端，并将入口和配置路径换成绝对路径。

```powershell
node .\rwmod.mjs install --skills-dir ".\.agents\skills"
node .\rwmod.mjs mcp stdio --config "$project\rwmod.config.json"
```

## 查看单位、动画和特效

装好兼容的视觉扩展后，先查看当前动作清单。外部安装可用 `RWMOD_VISUAL_HOME` 指定视觉扩展根目录。

```powershell
node .\rwmod.mjs project visual capabilities --json
node .\rwmod.mjs project visual unit --project $project --path "units/agent_tutorial_host.ini" --output ".rwmod/preview/unit.png" --json
```

- 用 `unit` 看单帧合成，用 `animate` 查动画文档和姿态。选择 `motion-review --kind animation`、`walk` 或 `effect` 查看整段动画、移动或特效故事板。`effect-preview` 查看时间轴，`effect-trace` 追踪效果链。
- 支持 `pixel-board` 的扩展可以先画本体，再画需要独立运动的部件。用 `assembly.parts` 在编写 INI 前查看装配，用 `export-parts` 导出原尺寸 PNG、视觉配置片段和计划输入。正式修改经 `change apply` 写入。
- 静态预览中依赖生命、资源和战场状态的动态表达式可能显示为未知。实际触发条件与时间可用仿真记录核实，复杂运动可用同视角的引擎画面比对。

详见[视觉操作指南](skills/rwmod-visual/SKILL.md)和[像素画板示例](skills/rwmod-visual/references/pixel-board.md)。

## 知识查询与工程图

基础知识库提供 `rustedwarfare-rwmod` 规范表。CLI 与 MCP 可自动发现 `knowledge/`，首次查询可能生成 SQLite 缓存。外部知识库可通过 `RWMOD_KNOWLEDGE_ROOT` 指向包含 `rustedwarfare-rwmod/` 的目录。查询和引用规范时应核对适用版本与证据来源。原始资料通过适配、审核和人工确认后才能作为已确认规范使用。

`rwmod-author` 创作前参考相关示例，复杂机制还需核对配方。参考数量按任务决定。Ultimate 包在 `knowledge/extensions/rwmod-pattern-library/` 提供配方索引及自包含示例。

工具包会自动检查内置扩展和同工作区 `codegraph-rwmod`。外部解压或源码目录可设置 `RWMOD_CODEGRAPH_HOME`。使用 `rwmod project graph-status --project <项目> --json` 查看机器语言 ID、补丁基线、补丁清单哈希、解析器版本与索引状态。就绪后使用 `graph-query` 和 `graph-read`。请使用含 RWMod 补丁的入口。需要把图节点作为变更依据时，使用 `rwmod project graph-bridge <query> --spec-id <specId> --json` 或 MCP 的 `codegraph_bridge`，将结果放入 ChangePlan 的 `metadata.graphBridge`。工具会绑定项目哈希、ProjectIndex 符号范围和补丁来源，快照过期或路径不一致时拒绝计划。

### 一次读取多个结果

同一项目有多项只读任务时，可调用 MCP 的 `project_batch`，或把请求数组保存为 `requests.json` 后运行 `rwmod project batch --project <项目> --requests requests.json --json`。MCP 参数为 `projectId` 和 `requests`，返回顺序与输入相同。下面的文件名和单位名需替换为项目中的实际名称。

```json
[
  { "op": "query", "query": "scout", "kind": "unit", "limit": 1 },
  { "op": "read", "file": "units/scout.ini", "offset": 1, "limit": 12 },
  { "op": "effective", "path": "units/scout.ini", "section": "core", "key": "maxHp" },
  { "op": "impact", "path": "units/base.template", "section": "core", "key": "maxHp" },
  { "op": "references", "target": "scout", "limit": 5 },
  { "op": "diagnostics", "summary": true },
  { "op": "assets", "duplicates": true, "includeVisual": true },
  { "op": "knowledge", "query": "maxHp" },
  { "op": "recipes", "query": "action" }
]
```

排查耗时时，CLI 加 `--timings`，MCP 传 `timings: true`。返回快照、图操作、末次校验、结果整理及总耗时（毫秒），以及本次读取的配置和素材字节数、复用数量。计时不含进程启动和结果序列化。只要同批使用项目快照和工程图，图查询结束后仍会按内容核对项目。

每批支持 1 到 32 项。只有 `query` 和 `read` 需要工程图，两者共享一次同步。新版扩展通过单个进程完成整批图操作。文件行号从 1 开始，列表分页从 0 开始。`query` 默认只列节点位置和标识，`references` 按源文件分组，两者可加 `"full": true` 查看完整条目。未安装配方库时，`recipes` 返回 `available: false`。

`summary`、`effective`、`impact`、`references`、`diagnostics` 和 `assets` 共用一份项目快照。`diagnostics` 和 `assets` 支持对应 MCP 单项查询的过滤、分组及分页参数。`references` 可指定 `kind` 和 `includeExternal`，同一快照内连续翻页复用最近一次筛选和排序结果。持续编辑时推荐使用 MCP 的项目监听。普通扫描重新核对文件内容哈希，复用未变化的文档、继承结果和局部检查，跨单位引用仍统一解析。单独使用 `project effective` 或 `project impact` 时只展开继承，检查整体兼容性请使用 `project diagnose`。

使用 CodeGraph-RWMod v0.9.0 时，模组索引存放在 `.codegraph-rwmod/`，与通用 `.codegraph/` 分开。旧项目首次切换时运行 `rwmod project graph-status --project <项目> --json`，按返回的 `rebuildCommand` 创建专用索引。遇到 `writer_locked` 请等待写入进程完成，保留原索引和锁文件。

批量命令也可用 `--requests -` 直接接收标准输入中的 UTF-8 JSON 数组，最多 1 MiB。只查有效值的 CLI 批次会跳过全局诊断并保留项目哈希。

## 用模拟器验证行为

模拟器基于 [yomi2539/RWX](https://github.com/yomi2539/RWX) 的还原工作。Windows x64 桌面便携包已构建，带有运行所需的 JRE 与原生库，接入时无需下载引擎源码。模拟器仓库提供引擎和接入层源码。运行资源与依赖详见[模拟器构建说明](https://github.com/RWMod-Toolkit/rwmod-simulator#从源码构建)。Pro 和 Ultimate 默认解析随包模拟器。用 `sim link <目录>` 固定外部程序，用 `sim link managed` 切回随包解析。升级后通过 `sim status` 核对实际选择和旧会话，热重载不能更换运行中的引擎。下例在工作目录内保存本机映射，请勿将它提交到模组仓库。

```powershell
$mod = ".\my-mod"
$local = ".\.rwmod\sim-local.json"
node .\rwmod.mjs sim init --project $mod --id my-mod --local-config $local --json
node .\rwmod.mjs sim status --project $mod --local-config $local --json
node .\rwmod.mjs sim gui --project $mod --local-config $local --mod my-mod --json
```

`sim init` 会写项目配置和本机映射，已有项目请沿用实际项目 ID。其他模组或归档用 `sim source-link` 显式登记。使用自定义映射时，在需要解析来源的命令中继续传 `--local-config $local`。

- **查看单位。** 用 `sim units` 找单位，`sim unit-actions` 查可见行动与可建造单位，`sim unit-runtime` 查看目标、附件、运输和队列。`sim events` 可按 Tick、执行者和目标筛选无窗口会话的事件。
- **追踪条件和行动。** 在支持逻辑追踪的版本中，先用 `sim start --start-paused` 启动无窗口会话，再执行 `sim trace start`，用 `sim control step` 推进时间。`sim trace read` 查看条件结果、跳过原因和触发记录，`sim trace stop` 停止采集。场景内启用追踪后可用 `sim trace run <runId>` 回看。MCP 使用 `sim_trace`，将 `trace.kind` 设置为 `logic`。优先核对引擎记录的因果 ID，时间相近的状态变化只作线索。未接入的判断不会自动出现在追踪里。
- **对比两次画面。** 暂停 GUI 后用 `sim capture --offsets 0,1,5,15` 采集。使用相同地图、种子、镜头和触发条件复现另一轮，再用 `sim capture-list` 查两次采集的 `captureId`。安装支持序列比对的视觉扩展后，以下命令可离线运行。输出路径相对模组根目录，目标须为新文件。

```powershell
rwmod sim capture-list --project $mod --json
rwmod sim capture-compare $beforeId $afterId --project $mod --region '360,180,480,270' --output .rwmod/visual-reviews/first.png --json
```

比较前逐帧校验 PNG 哈希。`firstDifference` 是相对触发时刻的首个可比差异偏移，0 表示触发帧本身。`--region` 使用左上角起算的 x、y、宽、高，省略时比较整幅。缺帧或镜头、分辨率不同的偏移计入 `skipped`。没有可比差异时不生成 PNG，需结合 `compared`、`skipped` 和警告判断。画面变化可能来自界面或选中状态，不能据此推断逻辑回归。MCP 的 `visual_frame_compare` 可传两份项目内清单路径，单帧比较仍传两张 PNG。

- **对比两次运行。** `sim run --candidate-plan` 加载预检候选，`sim run --plan` 关联已成功应用的事务。同一引擎可用 `sim run-compare <记录A.json> <记录B.json> --binding <名称>` 核对来源、初态、断言及查询值。不同引擎构建的受控对照使用 `sim verify`。零断言的观察场景仅记录行为。
- **刷新编辑结果。** 受管会话从隔离副本加载，项目内旧的 `.rwmod` 发布包不会被隐式加载。改动模板或文件结构后用 `sim sync`，仅重载单位数据用 `sim reload-units`，只更新地图上的活动单位用 `sim quick-reload`。需要同一初态的回归证据时请重新冷启动。

详见[仿真命令与证据读取](skills/rwmod-simulator/references/cli.md)和[模拟器使用说明](https://github.com/RWMod-Toolkit/rwmod-simulator#readme)。

离线查询可使用 `rwmod project unit-actions --project <config> --path <unit.ini> --json`。它展开 `copyFrom` 与目录级 `all-units.template`，读取 `action_`、`hiddenAction_` 和 `canBuild_` 的标题、描述、价格原文、生产目标、可见/锁定条件及属性来源证据。结果明确标记 `static:true`，不对 LogicBoolean、资源或科技锁定作运行时猜测。

用 `rwmod sim run-clean --project <项目> --dry-run --details` 查看 `batches` 下的批次索引占用和逐项保留原因。批次默认只统计。加 `--batch-max-age-days 30` 可预览修改时间超过 30 天且明细全部失效的批次。去掉 `--dry-run` 会同时执行原有运行记录配额清理。仍有关联记录、固定记录、写入中或无法核实的批次会保留。

查看近期结果可用 `rwmod sim run-list --history --offset 0 --limit 10 --project <项目>`。本地汇总 `.rwmod/simulator/runs/history-cache.json` 可从原始记录和单条索引重建。置顶和清理仍会核对单条记录。运行结果中的 `timingMs` 以毫秒计，批次列出项目指纹和输入准备耗时，单场列出启动、运行、停止和记录等阶段。启动细项包含在启动总耗时内，并行任务的等待时间可能重叠。

### 核对版本和场景结果

`sim status` 和 MCP 的 `sim_status` 显示组件选择依据。已有会话使用自己的引擎构建。完整同步会先核对全部目标，随后可能提交已授权的钩子事务。GUI 更新单位可用 `reload-units` 或 `quick-reload`，完整切换请重启。若收到 `simulator_refresh_unconfirmed`，请重启该会话。

测试行动是否按设计被锁定，可给对应的 mutation 步骤加 `"expectRejection":"action_locked"`，再断言资源和队列没有变化。历史记录用 `sim run-list --compare-current` 核对版本。详见[场景与证据说明](skills/rwmod-simulator/references/cli.md#运行和判读场景)。

搭配模拟器 v0.7.0，GUI 可用 `sim control fastForward 5` 和 `sim control restoreSpeed` 切换并恢复倍速。用 `sim opening` 比较两次开局，批次查看 `evidenceSummary`。调试子动作可用 `sim trigger-action <单位ID> <行动名> --mode conditional` 核对顶层条件，该操作仍绕过付费与入队。正式玩法验证应通过玩家操作入口。

### 对战调试与离线回放

完整工具包配合支持 `battle_probe` 的模拟器，可以从暂停的无头会话执行 `sim profile --ticks 120`，按单位、自动条件和自定义行动查耗时。用 `sim break --unit-id 9 --death --ticks 900` 停在目标死亡的 Tick，也能按资源变化、行动或事件类型暂停。

在已初始化的项目根运行 `rwmod sim balance --left tank --right heavyTank --rounds 2 --ticks 900 --record --json`。同一种子交换站位，输出胜率、伤害、承伤和每种造价资源的伤害效率。使用返回的两个录制名运行 `rwmod sim replay <A> --against <B> --html --json`，打开 `htmlPath` 查看双局时间轴。换边会改变开局，验证修改前后行为时应保持地图、种子与站位一致。

用 `rwmod mcp simulator --project <项目>` 启动独立的单项目仿真服务，调用 `sim_profile`、`sim_break`、`sim_balance`、`sim_replay`。详见[使用示例与统计口径](skills/rwmod-simulator/references/cli.md#性能分析断点批量对战与回放)。

### 后台操作模拟器

使用带窗口控制接口的模拟器启动 GUI 后，`sim screenshot` 直接抓取游戏渲染帧，输出路径在项目的 `.rwmod/simulator/screenshots/`。MCP 的 `sim_screenshot` 直接返回 PNG。拿到画面后，按左上角原点的像素坐标调用 `sim click <x> <y>` 或 `sim scroll <x> <y> <steps>`，也可使用 `sim_click`、`sim_scroll`。点击和滚动经游戏内部事件处理，不要求把窗口切到前台。

枚举单位和动作时，`sim units` 及 `sim unit-actions <unitId>` 支持 `--offset` 与 `--limit`，从 0 开始。暂停后分页可避免游戏状态变化导致列表移动。无头模式也能使用这些语义查询。

## 交付边界

`packages` 与 `skills` 构成完整的 AI 模组编辑产品线。它拥有自己的无损解析器、知识库、项目索引和受控写入引擎，不安装 CodeGraph 也能独立工作。

`.xls` 表格可通过隔离的 SheetJS 适配器补充知识语料，项目扫描会跳过这类文件。外部 CodeGraph 交付线如需知识补充，只消费发布后的规范 JSON 与稳定 `specId`。

未知许可代码表原文仍只放在被忽略的 `knowledge/local`，作为显式本地覆盖使用，工具不会扫描相邻目录。基础测试继续使用 `skills/evaluation/fixtures` 的手写最小语料，与工作区综合库隔离。

## 源码目录

| 路径 | 职责 |
| --- | --- |
| `packages/schema` | 版本化公共数据契约 |
| `packages/parser` | Rust 无损 CST 与字节编辑的 Node.js 绑定 |
| `packages/core` | Rust 快照的类型化接口、变更编排与扩展会话 |
| `packages/kb` | 来源适配、门禁、审核、规范生成与 SQLite FTS |
| `packages/cli` | `rwmod` 命令行入口 |
| `packages/mcp` | 本地权限感知 stdio MCP |
| `crates` | Rust CLI/MCP、项目扫描、解析、继承、引用、诊断、打包和 N-API 绑定 |
| `skills` | 共八个 Skill，包括主路由、查询、创作、审计、证据、工程图、视觉和仿真 |
| `knowledge` | `rustedwarfare-rwmod` 超级整合代码表，以及未默认初始化的 library 扩展指针 |

## 组合代码示例

[`examples/component-composition`](examples/component-composition/README.md) 展示如何用原版 `copyFrom` 把底盘、武器和行动能力组合成单位，并用父模板顺序控制同名属性的覆盖结果。

## 模组打包

`rwmod pack --project <path>` 会在实际模组根目录生成三份字节相同的确定性归档。`.release/zip/<title>.zip` 与 `.release/rwmod/<title>.rwmod` 是正式产物，`title` 取自根 `mod-info.txt` 的 `[mod] title`。`.release/test/<packing.outputName>` 是每次重新打包都会覆盖的测试 ZIP。`--output <zip>` 相对于 `.release/test`，不得写到模组根之外。正式产物路径不变。

打包会排除嵌套 `.rwmod` 归档、任意层级的点目录、`rwmod.config.json`、`codegraph.json`、`build.json`、Markdown、备份、知识表格、私有知识和仿真场景文件。`packing.include`、`packing.exclude` 与固定时间戳仍然生效。

项目产物位于实际 `modRoot`。变更计划写入 `.rwmod/plans`，事务快照写入 `.rwmod/history`，仿真会话、日志、录制和场景记录写入 `.rwmod/simulator`，发布包写入 `.release`。这些目录均不会进入模组归档。即使 `rwmod.config.json` 位于 `modRoot` 外层，也不会在配置目录旁创建项目产物。

`rwmod project clean-artifacts --project <path> --dry-run` 可预览受管产物，去掉 `--dry-run` 后只清理计划、仿真记录/会话和测试包。`--kind plans|simulator|testPackages` 可重复或逗号分隔。命令始终保留 `.rwmod/history`、正式 `.release/zip|rwmod`、源码和素材，存在活动仿真会话时不会清理任何仿真产物。

## 从源码开发

下面的命令从仓库根目录执行。按需初始化知识、视觉和配方子模块，再用 `install` 准备开发环境。增减模块后可再次运行同一条命令。

```powershell
git submodule update --init knowledge
git submodule update --init extensions/rwmod-visual
git -C knowledge submodule update --init extensions/rwmod-pattern-library
node .\rwmod.mjs install
node .\rwmod.mjs --help
```

源码检出的 `install` 通过 Corepack 或本机 pnpm 按锁文件准备依赖，在构建输入变化时更新 CLI。项目使用 pnpm 11.9.0。部署包自带 `runtime/`，使用者可直接从上面的示例开始。

源码构建需要 Rust 稳定工具链和 Node.js 22 以上版本。运行 `node rwmod.mjs install` 时，Cargo 按锁文件编译 CLI 及 N-API 绑定。Rust CLI 安装到 `bin/`，绑定安装到 `packages/parser/dist/rwmod.node`。Windows 可用下列命令安装 PowerShell 和 CMD 入口。重复安装会补齐缺失入口，替换前核对脚本归属。在 PowerShell 7 中用 `rwmod` 直接传入带竖线的模组地图名，例如 `--map 'MOD|my-mod/maps/test.tmx'`。

```powershell
node .\rwmod.mjs install --bin-dir <已加入PATH的命令目录>
.\bin\rwmod.exe project diagnose --project .\examples\tutorial-foundations --summary --json
.\bin\rwmod.exe project assets --project .\examples\tutorial-foundations --duplicates --json
.\bin\rwmod.exe mcp stdio --config .\examples\tutorial-foundations\rwmod.config.json
```

`project batch` 和 `project_batch` 的静态请求由 Rust 共用一份快照处理。支持 `summary`、`effective`、`impact`、`references`、`assets` 和 `diagnostics`。默认入口直接执行 `project diagnose`、`refs`、`assets`、`effective`、`impact`、`diff` 和 `pack`。独立 MCP 和完整 MCP 共用 Rust 的 `search_knowledge`、`get_fact`、`get_evidence`、`list_knowledge_sources`、`compare_knowledge_sources`。独立模式需要已构建的知识库，完整模式可从规范资料生成或校验数据库。

完整包的 Node.js 宿主还负责编排工程图、个人知识库、配方、条件同步、变更审批、历史恢复、视觉与仿真接口。文件提交由 Rust 在检查项目锁、备份清单和文件哈希后逐项执行。使用 `node rwmod.mjs` 也会加载同一个原生绑定。只复制独立可执行程序时，可用 `--help` 和 MCP `tools/list` 查看独立模式支持的操作。安装后重启已经运行的 MCP 会话以加载新版本。

## 维护者构建发行包

1. 在干净的工作区核对本体、知识库和模式库的提交。先生成知识库与模式库发布产物。模拟器、视觉扩展与 CodeGraph-RWMod 的正式标签、提交及产物角色由 [extensions.lock.json](release/extensions.lock.json) 固定。
2. 单独构建 Core 时可设置 `RWMOD_RELEASE_VARIANTS=core`，无需下载独立扩展。构建完整套件时，使用 `node scripts/download-extension-releases.mjs` 获取锁定的正式包，核对 Git 标签实际指向、发布状态和清单。标签或资产未就绪时构建会失败。扩展源码的最新提交不会自动替换聚合包里的旧版本。
3. 运行 `corepack pnpm run release`。本地流程执行类型检查、测试、构建、技能校验和解包烟雾测试。CI 可复用同一次提交已经通过的验证。仅本地验收可用 `RWMOD_ALLOW_DIRTY_RELEASE=1`，禁止上传带 `dirty: true` 的正式包。
4. 核对 `artifacts/` 下的归档、`release.json` 和 `SHA256SUMS.txt`。三档 ZIP 可用 `RWMOD_RELEASE_VARIANTS` 选择，默认 `all`。Windows x64 发布必须构建并核验 Rust CLI、原生绑定与独立 CLI 包。用 `corepack pnpm verify:core` 在临时目录做 Core 发布包安装和双入口烟雾测试，不覆盖已有发行产物。

Windows x64 可在构建 Ultimate 时设置 `RWMOD_VERIFY_RECIPE=1`。也可将可信的 Ultimate ZIP 和同一构建的 `release.json` 放到同一目录，在对应版本的源码根目录执行 `node scripts/release.mjs --verify-recipe <Ultimate.zip>`。脚本校验归档与包内文件摘要，在临时项目安装个人模板，调用包内模拟器验证两个断言，再应用计划并回滚到原项目哈希。

正式聚合会核验扩展版本、提交、能力、产物角色、字节数及 SHA-256。三项扩展的公开正式包尚未全部就绪时，CI 仅执行可独立完成的检查。每个部署 ZIP 都包含 `PACKAGE-README.md` 和包内文件清单。第三方库、知识数据和游戏资产的授权范围请分别查阅各模块的 `LICENSE`、`NOTICE` 与相关许可文件。

## 条件同步钩子

例如多个单位的展示文字随价格分档变化，可以在 `.rwmod/hooks/` 编写规则，使用 `rwmod hooks install` 登记本机授权。启用 `plan` 后，普通编辑和视觉草稿都会根据用户修改后的有效值计算联动差异，合并到同一份 ChangePlan。用 `hooks sync --preview-only` 只看差异，`hooks check` 只检查声明式规则。

用 `hooks graph` 或 MCP `hooks_graph` 查看规则依赖、实际消费位置和继承路径。候选配置在应用前重新检查依赖环。集合可通过 `includeTemplates` 读取不可加载模板的有效值，通过 `minMatches` 拒绝空输入。工具规则支持在指定编号范围内展开写槽，预演中会列出具体目标。

请为 CLI 和 MCP 指定同一个模组外登记目录 `RWMOD_HOOKS_HOME`。外部脚本需要显式信任，运行时拥有当前用户权限。启用规则的项目使用 Node.js 入口，Rust 原生端会拒绝跳过钩子的计划。详见[安装、授权和规则示例](skills/rwmod-author/references/hooks.md)。

## 直接编辑

准备好工具包和项目配置 `rwmod.config.json` 后，用户只需用自然语言告诉 Agent 要修改什么。明确的编辑请求即授权 Agent 在同一任务内生成并应用对应计划，不需要在计划生成后再次回复“确认”。

Agent 通过扫描、预检、计划保存、事务写入和复扫完成编辑。项目设置为 `permissions.write=false` 时，Agent 首次开启持久写入应在同一计划中包含 `enableWritePermission` 和实际编辑，并用该计划的精确哈希授权。白名单项目的 MCP 同样公开 `change_plan` 和 `change_apply`，首次应用在 `authorizedPlanHash` 提供实际计划哈希。只读请求或明确的“只看计划”不会开启写权限或应用计划。

### 底层 CLI

下列命令供 Agent 执行、开发和排错使用。源码检出先执行一次 `node .\rwmod.mjs install`。写入前请准备与目标项目匹配的 `operations.json`，首次持久授权按上一节加入 `enableWritePermission`。

```powershell
$project = ".\my-mod"

node .\rwmod.mjs --help
node .\rwmod.mjs change apply --help
node .\rwmod.mjs sim --help
node .\rwmod.mjs project init --project $project --id my-mod --json
node .\rwmod.mjs project summary --project $project --json
node .\rwmod.mjs project diagnose --project $project --json
node .\rwmod.mjs search --query "maxHp" --json
$plan = ".rwmod/plans/manual.plan.json"
$summary = node .\rwmod.mjs change plan --project $project --operations ".\operations.json" --intent "调整单位属性" --output $plan --json
if ($LASTEXITCODE -ne 0) { throw "计划生成失败" }
node .\rwmod.mjs change inspect --project $project --plan $plan --json
if ($LASTEXITCODE -ne 0) { throw "计划检查失败" }
$grant = @()
if (!(Get-Content -LiteralPath "$project\rwmod.config.json" -Raw | ConvertFrom-Json).permissions.write) {
  $grant = @("--authorize-write", ($summary | ConvertFrom-Json).data.planHash)
}
node .\rwmod.mjs change apply --project $project --plan $plan @grant --json
node .\rwmod.mjs history list --project $project --json
```

`project summary` 可只读扫描未配置目录，子目录自动定位已有配置。`change plan` 返回计划路径、哈希、变化文件数量和诊断摘要。`change inspect --path <文件>` 分页读取差异段，`--view effective-summary` 区分有效值变化、原文变化、来源迁移和覆盖链变化，`--details` 读取完整预检。MCP 可在 `change_apply` 用 `planPath` 引用 `.rwmod/plans/` 下的计划。`change apply` 失败返回非零与事务结果，使用 `history recover` 核验并恢复中断事务。操作文件相对调用目录，计划文件与模组源码路径相对 `modRoot`。

仿真 MCP 默认提供 `sim_units`、`sim_unit_actions` 以及与安全调试命令对应的工具。`sim_start.aiDifficulty` 默认是 `impossible`。默认禁用 `sim_unsafe_invoke` 和 `sim_start.unsafeDev`。只有本机操作者显式以 `rwmod-sim-mcp --allow-unsafe-dev --project <path>` 启动服务时才开放该能力。它等同本机 JVM 任意代码执行。

手工调用底层 CLI 时，`operations.json` 的结构见 [ChangePlan 操作契约](skills/rwmod-author/references/change-operations.md)。单项目 MCP 直接以 `node .\rwmod.mjs mcp stdio --config ".\my-mod\rwmod.config.json"` 启动。只有需要同时白名单多个项目时，才从[示例配置](examples/rwmod.mcp.json)建立 `rwmod.mcp.json`。

MCP 默认启动白名单项目的只读文件 watcher，去抖后刷新进程内 `ProjectIndex`。多项目 `rwmod.mcp.json` 可设置 `watcher.enabled=false`，也可通过 `watch_project` 工具按项目启停和查看事件、刷新次数及错误。watcher 不写模组，也不直接修改 CodeGraph 数据库。

多项目依赖可用 `rwmod project external-refs --workspace <rwmod.mcp.json>` 或 MCP 的 `find_external_references` 只读解析。工具保留 `CORE`/`SHARED` 命名空间，只有跨项目唯一匹配才标记 `resolved`。多候选为 `ambiguous`，缺失为 `unresolved`，不会自动修改外部项目。

### 建筑实体与建筑框错位

`project diagnose` 报告 `RWMOD_BUILDING_FOOTPRINT_OFFSET_MISMATCH` 时，先检查诊断详情中的 `actual`、`defaulted`、`expected` 和 `footprint`。引擎在未声明 `buildingToFootprintOffsetX/Y` 时默认使用 `10`，因此省略属性不等于偏移为零。可在 ChangePlan 中使用以下操作。

```json
[
  {
    "kind": "alignBuildingFootprint",
    "path": "units/building.ini"
  }
]
```

操作从单位的有效 `footprint:left,top,right,bottom` 自动计算 `X=(left+right+1)*10`、`Y=(top+bottom+1)*10`，只写入需要改变的偏移。应用后重新运行 `project diagnose`。安装仿真扩展时，再同步模组并在相同缩放下确认建筑实体中心与绿色建筑框中心一致。

检出子模块后，`search`、`get` 和省略 `knowledgeDatabase` 的 MCP 配置默认使用 `rustedwarfare-rwmod`。`kb check` 会核验超级整合代码表与默认查询缓存。显式路径和环境变量可用于隔离评测或本地覆盖。

只读查询不会修改模组或规范表，首次查询可能创建被忽略的 `knowledge/rwmod.db`。`kb build`、打包、计划输出、历史恢复和 Skill 安装是显式写入操作。数据格式和校验方式见[知识库说明](https://github.com/RWMod-Toolkit/rwmod-knowledge-base#readme)。

## 许可与致谢

工具包采用 [AGPL-3.0-only](LICENSE)。本次重新设计的 40 份教学示例由 shark 编写。感谢《铁锈ini快速入门》的制作者一次性坦克、贡献者 hxyy 与 n9坦克，以及其他原教程和案例作者。分工与署名范围见[许可声明与致谢](NOTICE)。
