# confirmed 门禁细则

| 要素 | 最低要求 |
| --- | --- |
| 语义 | `kind=semanticSource`、supports=true、版本匹配 |
| 符号 | `kind=symbolLocation`、locator.symbol 与 locator.buildHash 均存在 |
| 运行 | `kind=runtimeBehavior`、locator.buildHash 存在 |
| 冲突 | 不存在 status=open 的 bilateral hard 冲突 |
| 审核 | decision=approve 且 reviewedInputHash 等于当前事实/证据/冲突哈希 |

`reviewed` 表示人工看过但证据链未齐；它不是 confirmed 的同义词。版本分歧应使用 `acceptedVersionSplit`，不要抹平成单一结论。
