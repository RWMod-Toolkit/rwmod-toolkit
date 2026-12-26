# 条件同步钩子

适合维护重复配置、模板映射和项目自己的规则。规则包放在模组根内的 `.rwmod/hooks/<包>/`，只在开发期使用。成品和仿真输入只带实际配置与游戏资源。规则清单随项目分享，本机登记单独保存。

## 从一条费用规则开始

例如 `units/unit.ini` 继承了 `[core] price:energy=58`，`shared.template` 已有 `[template_show] @define tier:中`。将下面的内容保存为 `.rwmod/hooks/cost/manifest.json`。

```json
{
  "apiVersion": 1,
  "id": "cost.tier",
  "version": "1",
  "kind": "derive",
  "events": ["plan", "sync"],
  "reads": [{
    "as": "price", "mode": "effective", "path": "units/unit.ini",
    "section": "core", "key": "price",
    "decode": {"type": "number", "resource": "energy"}
  }],
  "when": {"changedAny": ["price", "$rule", "$target"]},
  "compute": {"op": "bucket", "input": "price", "upperInclusive": [30, 60], "values": ["低", "中", "高"]},
  "writes": [{"ownership": "key", "path": "shared.template", "section": "template_show", "key": "@define tier"}]
}
```

先核实目标内容。安装把现有目标摘要作为首次接管的基线，不修改游戏源码。安装、升级和重启后使用相同的 `RWMOD_HOOKS_HOME`。默认位置为用户主目录下的 `.rwmod-toolkit/hooks`。在 Windows 上如果主目录位于 C 盘，请为 CLI、MCP 和编辑器设置同一个非系统盘绝对目录。目录必须位于项目之外，不提交登记和签名密钥。

```powershell
$env:RWMOD_HOOKS_HOME = 'F:\RWModLocal\hooks'
rwmod hooks install --manifest .rwmod/hooks/cost/manifest.json --auto plan,sync --project . --json
rwmod hooks list --project . --json
rwmod hooks explain --id cost.tier --project . --json
rwmod hooks check --project . --json
rwmod hooks sync --preview-only --project . --json
rwmod hooks sync --apply --project . --json
```

- `plan` 为安装默认模式。普通编辑、MCP 计划和视觉草稿先暂存用户修改，再按层计算派生内容。最终一次预检、一次 `change apply`、一份历史。无需第二次确认。`metadata.hooks` 提供输入摘要、命中原因、诊断和自动差异。数值从 58 到 59 只改原价，到 65 才改分档。
- `sync` 命令对账已登记的同步规则。未授权自动应用时返回 `planned`，计划保存在 `.rwmod/plans`。可指定 `--output` 或 `--full-plan`。显式 `--apply` 或所有参与派生写入的包都登记 `sync` 时按现有权限应用。`--preview-only` 总是优先，不保存计划或写入。无差异返回 `noChange`，不生成空历史。实际写入返回 `applied` 和事务 ID。同步产生派生修改时仍须通过自动计划的检查，缺少执行授权会阻止写入。
- `check` 只读检查声明式规则，发现漂移时非零退出并报告 `RWMOD_HOOK_DRIFT`。`blocked` 表示规则或权限阻止了计划，`failed` 表示执行失败。通过 `error.details` 定位规则和目标。`check` 不运行外部程序，仍检查独立声明。`report.skipped` 列出工具及其依赖下游，`verifiedCount` 只数实际执行的规则。`report.complete=false` 时检查不完整，即使退出码为零也不能作为全部通过的依据。需要在可信环境中用 `sync --preview-only` 复核。
- 可选 `--auto plan,sync,watch,sim-sync`。`watch` 还需启动前台 `rwmod hooks watch --project .`。事件写入 stderr，Ctrl+C 停止。按项目合并保存事件，仅跟踪配置、资源和登记的规则输入。出现 `restartRequired` 表示登记变化，重启监听后复核新的监听范围。恢复历史后先复核，再显式同步。`sim-sync` 在 CLI 和 MCP 热同步前核对并应用，失败会阻止同步。工具包的普通查询、索引、打包和内存 watcher 不自动写源。
- `hooks disable --id <包>` 保留登记，重新 `install` 启用。`hooks uninstall --id <包>` 移除登记，保留清单、源码、生成结果和历史。规则来源、授权范围或可执行依赖更新后用同一个 `install` 重新登记。数据文件内容变化只需重新预演。首次安装默认启用 plan，重装省略 `--auto` 会保留包的原有模式，`updates` 给出新旧模式。可在一个 install 内重复传入 `--manifest`，所有包均通过校验后才更新登记。先运行 `hooks list` 检查来源目录、摘要是否匹配和依赖缺失情况，脚本和解释器有变化时先复核再信任。
- MCP 可用 `hooks_list`、`hooks_explain`、`hooks_graph`、`hooks_check`。可申请变更的项目另有 `hooks_sync`，支持 `previewOnly` 和 `apply`。启用写权限仍需项目原有的首次授权流程。Rust 原生端遇到启用的规则或带规则证据的计划会报 `RWMOD_HOOK_UNSUPPORTED`，请使用 Node CLI/MCP。

## 输入、条件和输出

### 编写和排查

- `hooks graph --project . --json` 或 MCP `hooks_graph` 只读查看已启用规则间的依赖边，不运行外部程序。每对规则给出一条成因，`consumer`、`section`、`key`、`inheritance` 指向消费位置。显式依赖记为 declared，动态节名和无法限定的写入区间会保守建边。候选配置生成后会再次检查依赖环。
- CLI 的 graph 和 explain 可组合 `--id`、`--target`、`--unit`、`--section`、`--key`，例如 `rwmod hooks explain --unit scout --section core --key price --limit 3 --json`。单位可填内部名或文件路径，写槽可填槽名或目标路径。`consumers` 给出当前继承顺序、有效来源和被覆盖值，`chain` 是到所选写入方的最短依赖链。查看 `layer`、`changed`、`cache`、`skipReason` 和 `baseline` 定位变化层。无事务的成功对账对应 transactionId 为 null，最近写入或恢复另见 last。图中只预测当前快照的缓存结果，上游实际派生后会重新核对。complete 为 false 时请先处理 issue。
- `hooks explain --id <规则或包> --target <写槽或路径> --limit 10` 显示当前输入、来源、受管片段和上次缓存后的变化。集合按读槽限制 1 至 100 行，默认 10 行。数据文件仅显示摘要变化，预期生成值以同步预演为准。
- `hooks explain --id <规则或包> --section-prefix action_item` 在对应文件逐键检查编号节的漏槽、多余槽、重复项和非数字后缀。结果仅供审阅，特殊用途编号可以有意不派生。写入范围始终由具体清单决定。
- 读取 `report.rules` 的 `inputChanged`、`executed`、`skipReason`、`outputChanged` 区分缓存跳过、核对无变化和真实改动。规则计时含投影与计算，`rescanMs` 为派生后的重扫时间，初次加载项目另计。`inputBytes` 统计 sources 各读槽的 UTF-8 字节。文件摘要在 `report.summary.files`，变更值见计划操作。
- `data` 保留嵌套 JSON 键序，空白不影响规则投影。工具可看到的行号与字节范围也会使缓存失效。位置只用于定位，生成逻辑应使用业务值，避免把派生自身导致的位置变化当成新输入。

单个规则即可作为清单。多条规则使用 `{"apiVersion":1,"id":"cost","version":"1","rules":[...]}`。各规则带独立的 `apiVersion`、`id`、`kind`、`reads` 和 `compute`。`events` 默认是 `plan` 和 `sync`，启用 watch 或 sim-sync 的包可复用 sync 规则。用 `dependsOn` 声明额外的前置规则 ID。默认根据读写位置和继承推断依赖，同层按 ID 排序，检查规则读取最终候选。循环、写入范围重叠、手改受管内容和同位置不同值均阻止提交。

| 读取模式 | 选择方式 |
| --- | --- |
| `raw` | `path,section,key` 选字面值。`sources` 另有原文、分隔符、行号和字节范围。重复节或键用从 1 开始的 `sectionOccurrence,occurrence` |
| `effective` | 按消费单位的 `path,section,key` 读取宏展开和继承后的值，并提供来源、覆盖链。写入必须另选实际文件 |
| `line` | `path,line,endLine?` 为含两端的行区间。可加 `expectedHash` 或精确匹配的唯一 `anchor`。用 `anchorOffset:1` 从锚点下一行开始，避免改掉锚点或截断多行属性 |
| `block` | `path,start,end` 指定两行唯一的完整注释。只读写中间正文 |
| `collection` | 对配置路径、节和键使用受限 glob，如 `path:"units/**/*.ini",section:"core",key:"name"`。可用 `effective:true` 或 `targetKind:"unit"` 收集继承值或引用 |
| `data` | `path` 为清单目录内单独登记的 JSON，相对路径用正斜杠。内容摘要也参与计划有效性判断 |

有效集合默认只读取可加载的 INI。读取模板或 `dont_load:true` 的有效值时加 `"includeTemplates":true`。用 `"minMatches":1` 在外部程序运行前拒绝空集合。有效属性集合还可用 `"minConsumers":5` 要求至少五份可加载配置命中，多条属性来自同一文件只计算一次。`hooks explain` 和预演的 `report.rules[].collections` 会显示路径命中数、可加载数、命中消费者数、跳过的模板数、返回条数及空集合原因。

工具规则可按编号展开固定写槽。先声明只匹配每节一个属性的 collection 读槽，再引用它的名字。

```json
{
  "as":"label{n}", "path":"units/menu.ini", "ownership":"key",
  "section":"action_item{n}", "key":"description", "missing":"create",
  "capture":{"input":"items","prefix":"action_item","min":1,"max":64}
}
```

例如 items 读到 action_item3 的 text 时会生成 label3。编号使用无前导零的十进制整数。路径和键名固定，槽名与节名各含 `{n}`。授权区间和展开数量均最多 4096。重复、越界或非法编号会中止。检查预演的 expandedTargets 后再应用。新匹配项只能创建缺失键，已有内容需复核并重新登记。

字段通过 `as` 命名。普通选择器可用 `optional:true`，派生规则遇到缺失项跳过。`decode.type` 取 `number`、`text` 或 `list`。指定 `resource` 时必须能唯一提取。`when.changedAny` 允许普通计划在全部输入、规则和目标都未变时跳过内置派生。外部程序另外要求确定性声明。清单里未列入该数组的输入发生变化也会复核。业务条件用 `when.input` 和 `when.equals`，不匹配默认保留，`otherwise:report` 发提示，`otherwise:clear` 只允许清理受管块。

`writes` 只选受管文本，`ownership` 为 `key`、`line`、`block` 或整份 `file` 模板。缺失默认报错，可选 `missing:"skip"` 或为新键、独立模板指定 `"create"`。整行写入保持行数，块保留标记。手改冲突时核对旧值与规则结果，不能通过重装直接吞掉人工修改。

### 计算示例

- 复制并拼接展示行可用 `{"op":"copy","input":"price","prefix":"费用 ","suffix":" 点"}`。
- `map` 使用 `values` 对象映射，未声明的值报错。`list` 可取 `field`、按 `values` 映射、`unique` 去重、排序并按 `separator` 拼接。
- 检查重复标签用 `kind:"check"`，读取 `decode:{"type":"list"}` 后用 `{"op":"assert","input":"tags","test":"unique","severity":"warning"}`。还支持 `exists`、带 `min/max` 的 `range` 和指定 `expected` 或 `other` 的 `equals`。检查不声明写目标。`error` 阻止提交，`info` 和 `warning` 随计划报告。

## 可信外部工具

只有显式 `hooks install --trust-tool` 才登记外部程序。程序拥有当前用户的系统权限，JSON 接口与临时目录不构成沙箱。仅运行已审查的本机程序。不要在共享清单中存放凭据。工具入口和列出的依赖会复制到本次临时目录，输入来自标准输入，日志写标准错误，标准输出只能有一个 UTF-8 JSON 对象。总输出上限 4 MiB，默认超时 5 秒，最长 60 秒。

将 `compute` 设为 `{"op":"tool","entry":"derive.mjs","interpreter":"node","dependencies":[],"args":[],"timeoutMs":5000}`。也可指定本机解释器绝对路径或省略解释器直接执行已登记入口。写目标用 `as` 命名，单一输出默认 `value`。

外部程序默认每次对账。仅当所有输入都来自声明的文件和协议，且结果不依赖时间、随机数、临时目录、未声明环境或外部状态，才在 compute 内加 `"deterministic":{"inputsComplete":true,"environment":"node-v1"}`。environment 由作者标记运行环境版本，不向子进程注入变量。工具、依赖、解释器或环境变化应复审并重新 install。工具包无法验证任意程序的确定性。

执行一次无差异的 `hooks sync --full` 可建立成功基线。全量模式强制重算，仍遵守原授权、条件和自动应用设置。仅比较时使用 `--full --preview-only`。预演、失败、未应用计划均不更新成功记录。只有目标已经一致的结果可重放，刚改过目标的工具下次会重新对账。重放沿用诊断和同值写槽，仍核对所有权和多写冲突。停用、重装变更和历史恢复会清空缓存。

`report.rules[].cache` 给出 hit、forced、first、changed、noResult、notDeclared 或 builtin。changed 数组列出变化读槽，另有 `$rule`（协议、规则、环境与配置）、`$target`（槽范围、位置与值）、`$scope`（文件成员、顺序与继承）、`$upstream`（上游实际输出）。loadMs 是登记、规则文件和运行时核验耗时，含 fileReadMs 和 fileHashMs。graphMs 是构图耗时。hashMs 包含在 projectionMs 内，prepareMs 包含在 computeMs 内。

```js
async function derive(compute) {
  let body = "";
  for await (const chunk of process.stdin.setEncoding("utf8")) body += chunk;
  const request = JSON.parse(body);
  const { values, diagnostics = [] } = compute(request);
  const edits = Object.entries(values)
    .filter(([target, value]) => request.targets[target].value !== value)
    .map(([target, value]) => ({ target, value }));
  process.stdout.write(JSON.stringify({ edits, diagnostics }));
}
await derive(({ inputs }) => ({
  values: { value: inputs.price <= 30 ? "低" : inputs.price <= 60 ? "中" : "高" },
}));
```

协议类型由 `@rwmod/schema` 的 `HookManifestSchema`、`HookToolInputSchema`、`HookToolResultSchema` 提供。输入包含 `apiVersion,ruleId,inputs,sources,targets`，可通过 `sources` 查看投影来源。诊断包含 `code,severity,message`，可附 `location,related,expected,actual`。核心标注项目规则来源与规则 ID。输出至少包含 `edits` 或 `diagnostics` 数组，无变化时可返回 `{"edits":[]}`。输出不能指定任意路径、ChangeOperation 或授权。应用时复核签名和输入摘要，不重新执行程序。

## 候选计划联动验证

可在规则包或单条规则中声明 `"scenarios":[{"path":"tests/simulator/cancel.rwsim.json","assertions":["refund","charged_once"]}]`。断言 ID 应对应场景中实际执行的 assert 步骤。取消退款、单次扣费等条件由场景自行断言。场景也可放在 `.rwmod/simulator/scenarios/`。

对仍处于原基线、已预检的计划执行 `rwmod hooks verify --project . --plan .rwmod/plans/candidate.json --jobs 2 --json`。先按直接和派生变更调用 sim recommend，再用 sim run 的 candidate-plan 隔离运行。参与规则声明同一路径时只跑一次，合并所有必需断言。没有声明时选取推荐列表前 3 场，`--limit` 可设 1 至 100。recommended 是推荐总数，results 只覆盖实际运行场景。可传 `--local-config` 和模拟器超时选项。

通过为 passed，运行或断言失败为 failed，缺记录或证据为 missingEvidence，未匹配场景、纯观察或缺必需断言为 uncovered。后三种返回非零。用 runId 复查证据。该命令不应用计划、不发布钩子缓存，确认通过后再按原授权流程使用 change apply。
