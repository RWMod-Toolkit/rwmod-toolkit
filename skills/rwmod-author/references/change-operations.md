# ChangePlan 操作契约

用户要求导入指定配方时，先用 `kb recipe <id>` 查看入口、文件与依赖。用 `change plan --recipe <id> --project <项目>` 或 MCP `change_plan` 的 `recipe` 生成只新增的计划，复用通常的应用和恢复流程。个人配方使用 `local:` 前缀。用 `kb recipe <id> --project <项目>` 查看全部冲突。需要改名时，用同一份 `--recipe-map <文件.json>` 执行预览、计划和场景导入。`units` 映射单位名，`paths` 映射模组相对路径，MCP 用 `recipeMap` 传入对象。核对标签和移动后的素材引用。带场景的配方可执行 `sim scenario-import --recipe <id>`，再用 `sim run <回执路径> --candidate-plan <计划>` 验证。用户交付的个人库 JSON 用 `kb install <清单> --dry-run` 核对差异后安装，个人条目不会变成规范事实。

| 操作 | 关键输入 | 额外授权 |
| --- | --- | --- |
| `createUnit` | path、unitName、可选 templatePath、properties | templatePath 从项目源码根选择底稿，复制原文并修改最后生效的键。properties 默认写入 core，也可用 graphics.image 等节名加键名。跨目录复制后需核对相对路径。需要继承时显式写 copyFrom |
| `writeTemplate` | path（`.template`）、完整 content | 新建、删除 `all-units.template` 或修改被下级模板遮蔽的目录模板需 `globalTemplate`。普通单位套模板应写 `[core] copyFrom` |
| `setProperty` | path、section、key、value、occurrence、可选 sectionOccurrence | 无 |
| `removeProperty` | path、section、key、occurrence、可选 sectionOccurrence | 无 |
| `createSection` | path、section，可选 before、sectionOccurrence、有序 properties | before 为节名。重复锚点用 sectionOccurrence 指定第几节 |
| `appendListItem` | path、section、key、value，可选 before、sectionOccurrence、occurrence、overrideInherited | before 为同一列表中的完整项 |
| `removeListItem` | path、section、key、value，可选 sectionOccurrence、occurrence、overrideInherited | 删除最后一项写 NONE，保留键和覆盖关系 |
| `renameSection` | path、section、newSection、可选 sectionOccurrence | 默认重命名全部同名节，序号从 1 开始。禁止与已有节合并 |
| `removeEmptySection` | path、section | 只允许删除确实为空的命名节 |
| `removeSection` | path、section、sectionOccurrence、comments | 整节删除。重复节用 1 起算的节序号，区分 `comments: keep` 和 `comments: remove` |
| `replaceConfigFile` | path、expectedHash、content | 按基线哈希应用保真的候选配置。`expectedHash: null` 表示新增，`content: null` 表示删除 |
| `alignBuildingFootprint` | path；从有效 `footprint` 自动写入 X/Y 实体偏移 | 无 |
| `removeInvalidLine` | path、line、expectedText | 仅允许匹配现有 `RWPARSE003` 的原文 |
| `addPackingExclude` | pattern | 无 |
| `enableWritePermission` | 无 | 仅与用户明确要求的实际编辑同计划使用 |
| `extractSections` | path、targetPath、ownerPath、sections | 不允许提取 `[core]`，目标必须不存在 |
| `insertComment` | path、beforeText、comment、occurrence | 锚点和注释均为非空单行文本，序号从 1 开始 |
| `renameEntity` | entity、oldName、newName、updateReferences、可选 path/symbolId | `bulkRename` |
| `updateReferences` | referenceType、oldTarget、newTarget、paths | 空 paths 时 `bulkRename` |
| `moveAsset` | from、to、updateReferences | 覆盖时 `binaryOverwrite` |
| `moveConfigFile` | from、to、expectedHash、updateReferences | 仅 `.ini/.template` 等源码白名单；目标不能存在，引用关闭时有有效继承则拒绝 |
| `migrateVersion` | fromVersion、toVersion、toChannel、rules | `versionMigration` |

多行值须使用原版三引号语法。计划必须来自当前项目扫描，不能手工伪造 `baseProjectHash` 或 `planHash`。同一计划只能在基线未变化时应用。
修改 `all-units.template` 的计划自动携带 `metadata.templateImpact`，列出直接消费者、被更近模板遮蔽的单位数和遮蔽模板。多个显式模板在 `[core] copyFrom` 中以逗号分隔。

## 插入节和登记行动

下面的操作在已有的 `hiddenAction_finish` 前插入一个新节，再将它加入 `hiddenAction_submit` 的行动链。多个属性按数组顺序写入。新节使用单行值，多行内容追加 `setProperty`。只需追加空节时可省略 `properties` 和 `before`。

```json
[
  {
    "kind": "createSection", "path": "unit.ini",
    "section": "hiddenAction_signal", "before": "hiddenAction_finish",
    "properties": [{"key":"addEnergy","value":"1"}]
  },
  {
    "kind": "appendListItem", "path": "unit.ini", "section": "hiddenAction_submit",
    "key": "alsoTriggerAction", "value": "signal", "before": "finish"
  }
]
```

列表支持 `alsoTriggerAction`、`alsoQueueAction`、`spawnUnits` 和 `produceUnits`。行动项写行动名，生成单位项包含完整数量及参数。匹配时忽略首尾空白和普通行动名的大小写，宏与单位参数按原文核对。重复节和键分别指定从 1 开始的 `sectionOccurrence`、`occurrence`。重复列表项、缺失锚点、已有项位置冲突或无法可靠拆分时，先核对候选与原文。

改动已有模板属性前，用 `project_impact` 按声明所在文件、节、键反查生效与被覆盖的单位。生成计划后用 `change inspect --plan <计划> --view effective --values-only` 核对实际值差异。

默认只改目标文件已有的列表。修改模板时指定模板路径，单个单位覆盖继承列表时指定单位路径并设置 `overrideInherited:true`。原本没有列表时用 `setProperty`。用 `change inspect --view effective-summary` 查影响数量和代表单位，`--view effective` 分页核对完整消费路径。带属性的同内容节和已就位的列表项重复提交可得到空差异，`changedFileCount` 为 0 时无需应用。
