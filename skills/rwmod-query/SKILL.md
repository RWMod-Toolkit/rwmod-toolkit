---
name: rwmod-query
description: 查询并解释 RWMod/Luke 语模组代码、属性代码表、继承后有效值、符号与跨文件引用。用户问“这段代码什么意思”“某属性怎么写”“哪里引用了这个单位/素材”或需要 AI 自主查知识库时，即使未明确说查询，也使用本技能。
---

# RWMod 查询与详解

目标是给出可定位、可复核、版本明确的解释，而不是凭常见命名猜语义。

## 查询流程

同一项目有多项独立读取时，优先合并到 `project_batch` 或 `rwmod project batch --requests requests.json --project <项目> --json`。也可以用 --requests - 从标准输入传入 JSON 数组。每批 1 到 32 项，按顺序返回。根据问题选用 `query`、`read`、`summary`、`effective`、`impact`、`references`、`diagnostics`、`assets`、`knowledge`、`recipes` 或 `recipe`。图查询与读取共用一次同步。只想知道一个属性来自哪里时，可直接用 `effective` 指定 `path`、`section` 和 `key`。引用可按 `kind` 过滤并用 `includeExternal` 纳入外部引用。需要完整引用或图节点元数据时给对应请求加 `full: true`。诊断汇总用 `{"op":"diagnostics","summary":true}`，素材查重用 `{"op":"assets","duplicates":true}`。依赖上一步结果的查询留到下一批。

1. 调用 `project_summary` 确认白名单 `projectId`、目标版本和 `codeGraph` 状态。
2. `codeGraph.preferredForRead=true` 时先用 `codegraph_query` 定位文件、节或实体，再用 `codegraph_read` 读取源码和关系轨迹；外部安装目录可由 `RWMOD_CODEGRAPH_HOME` 绑定。能力存在但不含 `rwmod` 节点时直接失败，不回退到通用语法。
3. 用 `inspect_symbol` 核对工具包稳定符号 ID。用户给了路径时仍只传根内相对路径。
4. 涉及继承时调用 `resolve_effective`；即使文件没有 `copyFrom`，也要检查最近目录的 `all-units.template`。子目录模板替换上级目录模板，最终值以返回的继承顺序为准。反查模板属性时用 `project_impact` 或批量 `impact`，传声明所在的 `path`、`section` 和 `key`。重名时用从 1 起算的 `line` 指定原文行。
5. 用 `find_references` 获取所问符号的最小入边/出边切片。Decal、Resource 和 Tag 先按对应符号定位，再分别核对 `entityRef`、`resourceUse` 和 `tagUse`。多项目依赖时再调用 `find_external_references` 或 `project external-refs`；只把唯一 `resolved` 结果当作可确认关系，`ambiguous`/`unresolved` 必须保留为不确定。
6. 需要看单位、动画或特效实际画面时，使用 `rwmod-visual` 查看合成图或故事板。用户问贴图大小、动画帧或显示比例时，可调用 `list_assets(includeVisual=true)`；再用 `describe_asset_visual` 指定单张贴图，读取物理像素、容器帧数、RWMod 精灵帧、`scaleImagesTo`/`imageScale`、`radius` 和地块换算。不要从文件名或截图猜尺寸。
7. 需要一次读取单位全部源码行动时调用 `project_unit_actions` 或 `rwmod project unit-actions`；它会展开 `copyFrom` 与目录 `all-units.template`，返回行动摘要、价格原文和生产目标，按 `action` 选择器取逐属性证据，但不求值 LogicBoolean。
8. 用原始键名优先调用 `search_knowledge`，再以 `specId` 调用 `get_fact`。
9. 条目有冲突时先调用 `compare_knowledge_sources`，按目标版本对照来源陈述；只有用户要求出处或结论将影响编辑时才进一步调用 `get_evidence`。

默认读取 10 条，精确过滤后再翻页，单次最多 50 条。找不到时扩大别名或节模式，不要直接加载完整规范 JSONL。

## 事实判断

- `confirmed`：可作为确定结论，并可交给 author 驱动修改。
- `reviewed/candidate`：明确写成“候选”。默认官方综合库中版本匹配、无冲突且有语义说明或正例时，可作为非破坏性 `createUnit`/`setProperty` 的编辑依据，并在应用后诊断；其他来源或高风险操作仍需人工决定。
- `conflicted`：展示 `compare_knowledge_sources` 返回的冲突方向、来源和适用版本；不要按来源数量或文件新旧自动裁决。
- XLS 来源可补充属性、参数和中文别名，但它只证明语料中的陈述，不证明该文件是 RWMod 语法输入。

## 解释结构

按以下顺序组织代码详解；没有相关内容的项可简写，但不要换序：

1. 定位：项目相对路径、节、键、字节范围或符号 ID。
2. 继承后的有效值：来源文件、覆盖链和最终值。
3. 语法、类型、单位、默认值和约束。
4. 执行时序与条件。
5. 引用、读写和副作用。
6. 版本兼容性。
7. 最小正例、反例和对应诊断。
8. 证据状态与来源 ID。

不要虚构缺失的默认值、单位或运行时序。需要 CLI 时读取 [查询 CLI](references/cli.md)；需要详细字段模板时读取 [解释模板](references/explanation-template.md)。

## 贴图视觉查询契约

普通地图模式按 `20 px = 1 tile` 换算；Space 模式的 60 像素地块不作为默认值，若用户明确使用 Space，必须把 `tileSizePx` 改为 60。`radius` 的源码单位是像素，原版先计算 `runtimeRadiusPx = trunc(radius * core.globalScale)`，地块半径再除以 `tileSizePx`。

`describe_asset_visual` 的计算顺序与原版 1.15 图像解析器一致：

1. 读取 PNG/JPEG/GIF/WebP/BMP 头，报告整张图的物理 `width`、`height`；这不是单帧尺寸。
2. 取引用节或其有效继承值中的 `total_frames`。缺省按原版默认 1，不把容器动画帧数擅自当成 RWMod 图集帧数。
3. 单帧宽优先使用 `frame_width`，否则按原版整数截断计算 `整图宽 / total_frames`；单帧高优先使用 `frame_height`，否则为整图高。
4. 主体比例为 `factor = (scaleImagesTo * core.globalScale * queryGlobalScale / frameWidth) * imageScale`。未设置 `scaleImagesTo` 时，原版默认 `imageScale=1`，且 `core.globalScale` 不进入主体图像比例。炮塔使用 `turretFactor = (scaleTurretImagesTo * core.globalScale * queryGlobalScale / image_turret整图宽) * turretImageScale`；不回退主体缩放键。
5. 游戏显示尺寸为 `frameWidth/Height * factor`，再除以 `tileSizePx` 得地块尺寸。工具输入 `globalScale` 在公式中是附加的 `queryGlobalScale`，默认 1，只用于显示估算，不是配置键、摄像机缩放或碰撞半径倍率。
6. Effect 分别用 `scaleFrom/scaleTo` 返回 `display/displayEnd`；Decal 使用自己的 `imageScale/imageScaleX/imageScaleY`；Projectile 使用 `drawSize * core.globalScale * queryGlobalScale`。父模板中的图像会展开为继承后的有效消费者。

每个数值同时返回 `raw` 和可解析的 `value`。形如 `${...}`、LogicBoolean 或其它表达式的值保留原文并将 `value` 置为 `null`；Agent 必须把它写成“待运行确认”，不能用 1 或文件尺寸代替。

推荐调用顺序：`project_summary -> list_assets(includeVisual=true) -> describe_asset_visual -> resolve_effective -> find_references`。修改前记录结果，修改后重新查询并说明像素、单帧、显示地块和半径是否变化。
