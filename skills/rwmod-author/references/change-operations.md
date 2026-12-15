# ChangePlan 操作契约

| 操作 | 关键输入 | 额外授权 |
| --- | --- | --- |
| `createUnit` | path、unitName、可选模板、core 属性 | 无 |
| `writeTemplate` | path（`.template`）、完整 content | 新建或修改 `all-units.template` 影响范围存在遮蔽时需 `globalTemplate`；普通单位套模板应写 `[core] copyFrom` |
| `setProperty` | path、section、key、value、occurrence、可选 sectionOccurrence | 无 |
| `removeProperty` | path、section、key、occurrence、可选 sectionOccurrence | 无 |
| `renameSection` | path、section、newSection、可选 sectionOccurrence | 默认重命名全部同名节，序号只改指定节 |
| `removeEmptySection` | path、section | 只允许删除确实为空的命名节 |
| `removeSection` | path、section、sectionOccurrence、comments | 整节删除。重复节用 1 起算的节序号，区分 `comments: keep` 和 `comments: remove` |
| `replaceConfigFile` | path、expectedHash、content | 按基线哈希应用保真的候选配置。`expectedHash: null` 表示新增，`content: null` 表示删除 |
| `alignBuildingFootprint` | path；从有效 `footprint` 自动写入 X/Y 实体偏移 | 无 |
| `removeInvalidLine` | path、line、expectedText | 仅允许匹配现有 `RWPARSE003` 的原文 |
| `addPackingExclude` | pattern | 无 |
| `enableWritePermission` | 无 | 仅与用户明确要求的实际编辑同计划使用 |
| `extractSections` | path、targetPath、ownerPath、sections | 不允许提取 `[core]`，目标必须不存在 |
| `insertComment` | path、beforeText、comment、occurrence | 无 |
| `renameEntity` | entity、oldName、newName、updateReferences、可选 path/symbolId | `bulkRename` |
| `updateReferences` | referenceType、oldTarget、newTarget、paths | 空 paths 时 `bulkRename` |
| `moveAsset` | from、to、updateReferences | 覆盖时 `binaryOverwrite` |
| `moveConfigFile` | from、to、expectedHash、updateReferences | 仅 `.ini/.template` 等源码白名单；目标不能存在，引用关闭时有有效继承则拒绝 |
| `migrateVersion` | fromVersion、toVersion、toChannel、rules | `versionMigration` |

多行值须使用原版三引号语法。计划必须来自当前项目扫描，不能手工伪造 `baseProjectHash` 或 `planHash`。同一计划只能在基线未变化时应用。
修改 `all-units.template` 的计划自动携带 `metadata.templateImpact`，列出直接消费者、被更近模板遮蔽的单位数和遮蔽模板。多个显式模板在 `[core] copyFrom` 中以逗号分隔。
