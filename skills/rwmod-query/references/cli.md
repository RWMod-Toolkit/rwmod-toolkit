# 查询 CLI

```powershell
rwmod project summary --project <rwmod.config.json> --json
rwmod project effective --project <config> --path <unit.ini> --section core --json
rwmod project impact --project <config> --path units/base.template --section core --key maxHp --json
rwmod project unit-actions --project <config> --path <unit.ini> --json
rwmod project refs --project <config> --symbol-id <id> --direction both --json
rwmod project external-refs --project <config> --workspace <rwmod.mcp.json> --json
rwmod project assets --project <config> --visual --query <image> --json
rwmod project asset-visual <image> --project <config> --tile-size 20 --global-scale 1 --json
rwmod search --query <key> --json
rwmod get --spec-id <specId> --json
rwmod get --fact-id <specId> --json
```

用户要查个人笔记时用 `rwmod search --personal <关键词>` 或 `search_knowledge` 的 `personal: true`。用 `kb recipes <关键词>` 找配方，`kb recipe <id> --full` 核对内容，个人 ID 带 `local:`。查看移植冲突可用 `kb recipe <id> --project <项目> [--recipe-map <映射.json>]`。多项查询使用 `project batch --requests <请求.json>`，排查耗时时加 `--timings`。MCP 对应 `project_batch` 的 `recipe` 请求与批次级 `timings: true`。个人笔记只作参考，回到规范库用 specId 核实事实。

知识查询默认使用 `knowledge` 子仓库的官方综合规范；隔离评测或本地覆盖可显式增加 `--database <rwmod-kb.sqlite>`。CLI 输出与 MCP 一样保留候选状态。CLI 没有 `list_knowledge_sources` 与 `compare_knowledge_sources` 的等价命令；来源比对必须回到 MCP。不要用无状态文本搜索替代有效值、目录级 `all-units.template` 和引用解析。

`project summary` 是 Agent 的默认入口。`project scan` 会返回全部文件、素材、符号、引用和诊断，只在显式需要完整索引时使用。

`project impact` 查询已有声明，重复键用 `--line` 指定行号。`unitCount` 按可加载单位文件去重，`total` 按单位和节计数。区分 `active`、`overridden` 和 `ignored`，以 `sourcePath` 和 `sourceSection` 核对最终来源。查询只沿继承和覆盖链追踪，跳过的节及宏的间接引用不计入结果。

`project assets --visual` 只读取图像头；`project asset-visual` 才会展开有效继承消费者并计算单帧、缩放、`core.globalScale` 和运行时半径。普通地图默认 20 像素一地块；无法求值的 LogicBoolean 会保留 `raw` 且将 `value` 置为 `null`。

`project unit-actions` 是静态目录查询：展开 `copyFrom` 和最近目录的 `all-units.template`，返回 `action_`、`hiddenAction_`、`canBuild_` 的标题、描述、价格原文、生产目标、条件和逐属性来源证据。使用 `--action <逻辑名或节>` 获取属性来源；结果带 `static:true` 与 `logicBooleanEvaluated:false`，不能替代 `sim unit-actions` 的运行时可见性、锁定和支付结果。

`project unit-actions --timing` 可分页查询自动频率、单位级冷却、计时器及时间门禁。可重复传入 `--path`，页内通过 `sources` 共用来源。`project effective` 的 `value` 是展开后的有效值，`rawValue` 是来源位置的完整原始值，三引号和内部换行照原样保留。

## 静态对照

`project unit-actions --path unit.ini --compare-created` 对照 convertTo 前的赋值和目标 created 初始化，可加 `--action`。检查展开的宏、条件调用、被跳过的继承节和数组槽。`review` 只用于复核。动态下标、条件队列、保留已有 Memory 和异步消息仍需用直接创建与转换两条场景验证。

`project unit-actions --path unit.ini --resource cooldown` 并列相关节的锁定、可见性、帧、价格和结算表达式。可在场景里检查 0、0.25、0.5、1、1.25、9.25、99.25 等边界。区分领取时的快照与当前属性，给单位补标签前先查其他标签消费者。
