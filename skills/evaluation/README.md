# Skill 评测夹具

这里仅保存手写的最小合成输入，用来验证 RWMod 查询、编辑、审计、证据、CodeGraph 索引和仿真工作流。夹具不来自现有代码表、模组或逆向资料，也不用于生成正式知识结论。

- `fixtures/basic-mod`：最小可解析模组，覆盖继承、Unit/实体引用、Memory 与素材。
- `fixtures/chapter-1`：根据教程第 1 章重新手写的最小概念夹具，覆盖目录模板、Decal、Resource 与中文 Tag；不复制教程原文。
- `fixtures/audit`：故意损坏的最小模组，覆盖诊断、安全边界和路径大小写。
- `fixtures/knowledge`：三类证据的最小文本/JSONL 来源；来源清单只读取这里明确列出的文件。

当前目录禁止提交 `.xls/.xlsx/.xlsm/.xlsb`。需要测试 SheetJS 隔离时，由测试在临时目录动态生成小型 OOXML，测试结束后删除。

`benchmark-plan.json` 固定六个 Skill、每类 12 题、每个有/无 Skill 各运行三次。它只是评测计划，不代表真实 Agent A/B 已经执行。运行后按 Skill 评测器的 schema 在被忽略的 `skills/*-workspace` 中生成 `benchmark.json`，不得把真实语料复制进仓库或提交伪造结果。
