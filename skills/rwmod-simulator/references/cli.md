# 仿真 CLI

优先直接运行主题帮助，帮助内容与当前 CLI 同源：

```powershell
node .\rwmod.mjs sim --help
node .\rwmod.mjs sim init --help
node .\rwmod.mjs sim gui --help
node .\rwmod.mjs sim spawn --help
node .\rwmod.mjs sim unit --help
node .\rwmod.mjs sim units --help
node .\rwmod.mjs sim unit-actions --help
node .\rwmod.mjs sim select-unit --help
node .\rwmod.mjs sim center-camera --help
node .\rwmod.mjs sim position-action --help
node .\rwmod.mjs sim complete-action --help
node .\rwmod.mjs sim kill --help
node .\rwmod.mjs sim set-unit --help
node .\rwmod.mjs sim trigger-action --help
node .\rwmod.mjs sim resource --help
node .\rwmod.mjs sim memory --help
node .\rwmod.mjs sim team-tag --help
node .\rwmod.mjs sim unit-tag --help
node .\rwmod.mjs sim freeze-ai --help
node .\rwmod.mjs sim reload-units --help
node .\rwmod.mjs sim quick-reload --help
node .\rwmod.mjs sim sync --help
node .\rwmod.mjs sim run --help
node .\rwmod.mjs sim verify --help
```

`sim units` 的 `--id/--name/--type/--tag/--team` 可重复并混用：不同类别为 AND，同类多个值为 OR，但多个标签要求全部命中；名称、类型和标签不区分大小写。`sim unit-actions <unitId>` 返回引擎当前判定可见的行动、锁定/支付状态和可建造单位。`select-unit` 按对象 ID 清空现有选择并模拟单选，`center-camera` 把镜头居中到存活单位。`position-action <unitId> action <actionId> <x> <y>` 执行位置行动；把 `action` 换成 `build` 后，目标可用 `unitType` 或无歧义的 `actionId`。`trigger-action` 使用 `action_` 或 `hiddenAction_` 后面的节名。`resource` 和 `memory` 省略操作时读取，分别用 `add|subtract|set` 和 `set` 写入；两类标签支持 `add|remove|set`。

`sim start/gui/run` 均接受 `--ai-difficulty very-easy|easy|medium|hard|very-hard|impossible`、`--no-nukes true|false`、`--map <地图>` 和 `--seed <整数>`。项目 `simulator` 的 `aiDifficulty/noNukes/defaultMap/seed` 为默认值，场景的 `aiDifficulty/noNukes/map/seed` 覆盖配置，显式 CLI 参数最高优先级。原版地图使用 `maps/...tmx`，模组地图可使用项目内相对路径或 `MOD|<id>/<path>.tmx`。新会话仍默认冻结 AI，需要继续出兵时显式运行 `sim freeze-ai off`，解除后所选强度生效。

`sim reload-units` 完整重载全部自定义单位数据；`sim quick-reload` 只更新地图上的活动单位，速度更快但不完整。两者分别等效 Advanced 沙盒中的同名按钮，修改单位配置后可再用 `sim unit` 或 `sim unit-actions` 检查实时结果。

最短的项目闭环：

```powershell
node .\rwmod.mjs sim link F:\path\to\rwmod-simulator --json
node .\rwmod.mjs sim init --project F:\path\to\mod --json
node .\rwmod.mjs sim run tests/simulator/smoke.rwsim.json --project F:\path\to\mod --json
```

`sim run` 的相对场景路径以 `modRoot` 实际根目录解析，允许 `tests/simulator/` 和 `.rwmod/simulator/scenarios/` 下的子目录。使用 `--jobs 1..4` 批量执行，所有逐场结果位于 JSON `data.runs`，任一场失败时退出码为非零。`assertionCount` 是实际执行的断言数，`observationOnly: true` 表示场景执行结束且未执行断言。`map`、`seed`、`aiDifficulty` 和 `noNukes` 记录实际会话配置。`--plan` 关联当前项目哈希与实际应用后哈希一致的成功事务。`--candidate-plan .rwmod/plans/<计划>.json` 将通过预检的候选物化到隔离目录，记录计划、基线和候选哈希。`recordPath` 是摘要，`evidencePath` 是完整压缩证据，`sim run-read <run-*.json> --full --project <项目>` 获取完整时间线。MCP `sim_get_artifact` 按 runs 目录内相对路径分页读取 gzip 文件。

场景中的 `bindUnit` 用 `selector: {unitType, teamId, tags}` 唯一选择存活单位；普通行动 `queueAction` 支持 `actionSection: "action_名称"`，坐标行动 `executePositionAction` 使用同一节选择器或运行期目标 ID。断言操作数可用 `{ "kind":"eventIntervals", "eventType":"projectile.created", "sourceUnit":{"alias":"unit"}, "projectileName":"弹种" }` 返回相邻事件 Tick 间隔数组。

若旧场景位于 `.rwmod/refactor/`，用 `sim scenario-import .rwmod/refactor/<路径>.rwsim.json --project <项目>` 导入。命令保留相对目录和源文件，重复导入相同内容会复用目标。用 `sim run-list [--phase load|startup|run|stop|evidence|record]` 查看每个场景最新结果，`sim run --scenario-id <id>` 用当前场景文件再跑一次，结果带旧运行 `previousRun` 和新运行 `runId`。

场景的 `query` 可使用 `{ "kind":"unit", "unitId":{"alias":"archer"} }` 读取实际面板。也可直接比较操作数 `{ "kind":"unitField", "unitId":{"alias":"archer"}, "field":"attackRange" }`。数值 `compare` 的 `eq`、`ne` 支持非负绝对 `tolerance`。`state` 操作数用 `/aiFrozen` 核对 AI 冻结。

`eventCount`、`eventIntervals` 和 `events` 场景查询都支持 `sourceUnit`、`targetUnit`、`targetTeamId`、`fromTick` 和 `toTick`。对 `message.sent` 和 `message.received`，来源和目标统一为发送者和接收者。原始事件中的 `actor` 与 `target` 保持引擎记录的角色。用相同发送者与接收者核对两种消息事件，可同时核对接收队伍和时间窗。

`sim run --measure-engine-ticks` 将无头引擎的采样汇总写入 `engineTickMetrics`。已有无头会话可用 `sim tick-metrics start|read|stop` 或 MCP `sim_control` 的 `tick-metrics-start|tick-metrics-read|tick-metrics-stop`。该数据只计原版引擎更新，录像、外层事件提交和可靠状态仍按普通场景记录。`updateWallNanos` 是累计墙钟时间，`updateCpuNanos` 取决于 JVM 线程 CPU 计时能力和平台粒度。跨 epoch 样本需核对 `startEpoch`、`endEpoch`。

以下场景使用 `examples/tutorial-actions` 的 `agent_actions` 工厂。将 JSON 保存到项目 `modRoot` 下的 `.rwmod/simulator/scenarios/queue.rwsim.json`，再用 `sim run .rwmod/simulator/scenarios/queue.rwsim.json --project examples/tutorial-actions --json` 运行。

```json
{
  "schemaVersion": "1.0",
  "name": "科研扣费与坦克生产",
  "map": "maps/skirmish/[p2]Small_Island (2p).tmx",
  "aiDifficulty": "medium",
  "seed": 406,
  "steps": [
    {"type":"spawn","unitType":"agent_actions","teamId":0,"x":100,"y":100},
    {"type":"wait","ticks":1},
    {"type":"bindUnit","alias":"factory","selector":{"unitType":"agent_actions","teamId":0,"tags":["agent_tutorial_host"]}},
    {"type":"mutation","mutation":{"kind":"resource","unitId":{"alias":"factory"},"resourceName":"credits","operation":"set","value":1000}},
    {"type":"mutation","bind":"research","mutation":{"kind":"queueAction","unitId":{"alias":"factory"},"actionSection":"action_verify"}},
    {"type":"assert","id":"research_cost","condition":{"kind":"compare","left":{"kind":"boundValue","name":"research","path":"/resourceChanges/0/delta"},"operator":"eq","right":{"kind":"literal","value":-100}}},
    {"type":"waitUntil","deadlineTick":120,"condition":{"kind":"unitLogic","unit":{"alias":"factory"},"expression":"memory.verified"}},
    {"type":"mutation","mutation":{"kind":"queueAction","unitId":{"alias":"factory"},"actionId":"u_c_tank"}},
    {"type":"wait","ticks":2},
    {"type":"mutation","mutation":{"kind":"completeAction","unitId":{"alias":"factory"}}},
    {"type":"wait","ticks":3},
    {"type":"query","query":{"kind":"events","eventTypes":["unit.queuedUnitFinished"]},"bind":"finished"},
    {"type":"assert","id":"production_event","condition":{"kind":"compare","left":{"kind":"boundValue","name":"finished","path":"/items/0/actor/id"},"operator":"eq","right":{"kind":"alias","name":"factory"}}}
  ]
}
```

`completeAction` 用于推进坦克生产到完成事件。验证实际耗时时，等待完成事件并为等待设置 Tick 上限。

会话控制使用 `sim control <pause|resume|step|stop> [count]`、`sim state`、`sim query <unitId> <LogicBoolean>`。三个命令都接受 `--project`、`--session` 和 `--timeout-ms`。`sim verify` 可附带 `--local-config` 核对当前依赖的内容哈希与实际会话登记。

用户要求清理时，运行 `sim run-clean --project <项目>` 返回清理、固定和保留字节数；用 `sim run-pin <run-*.json> --pinned true|false --project <项目>` 控制证据保留。先用 `sim list` 停止活动会话，再按需清理精确的失效会话登记或构建产物。不要删除 `.rwmod/history`、模组源码、素材或配置；废弃目录只有在确认不含这些内容后才可移除。

## 性能分析、断点、批量对战与回放

使用支持 `battle_probe` 的模拟器和完整工具包。以下示例从已初始化的项目根运行。多会话时为实时操作加 `--session <id>`。自定义来源映射在启动和批量对战时传 `--local-config <文件>`。

```powershell
rwmod sim start --start-paused --seed 41 --json
rwmod sim spawn tank --team 0 --x 420 --y 500 --json
rwmod sim profile --ticks 120 --limit 8 --json
rwmod sim break --event state.delta --ticks 10 --json
rwmod sim stop
```

- 采样与断点会推进已暂停的无头会话，完成后停在 Tick 边界。单次最多 36000 Tick。有未完成步进或事件积压时先处理。超时后检查 `sim status`，已推进的 Tick 不会回滚。
- `profile` 可用 `--unit-id` 限定目标。`unit`、`autoTrigger`、`action` 按总耗时排序，`frequentActions` 按调用次数排序。自动条件的 `matched` 为判真次数。计时单位是纳秒，包含子调用，不能相加。先预热再重复采样，检查 `truncated`。
- `break` 四选一。用 `--unit-id <id> --death` 观察死亡或移除，`--unit-id <id> --resource <资源名>` 检查每个 Tick 结束时相对初值的净变化。同 Tick 内改回初值不会命中。`--action <声明节名或行动ID>` 在执行条件通过后命中，`--event <事件类型>` 匹配记录，两者均可按单位过滤。检查 `reason` 和 `hit`，`limit` 表示本次未命中。

```powershell
$r = rwmod sim balance --left tank --right heavyTank --seed 41 --rounds 2 --ticks 900 --record --json | ConvertFrom-Json
$a = $r.data.trials[0].runId
$b = $r.data.trials[1].runId
rwmod sim replay $a --against $b --html --limit 1 --json
```

- 每局独立启动，默认中心 `--x 500 --y 500`、间距 `--distance 160`。选择可通行、少干扰的地图区域。按原始左右单位统计，第二局交换队伍和站位，每两局后种子加一。支持 1 至 50 局，奇数时最后一局没有配对。胜率分母为总局数，同归于尽与到时均存活分别计入 `draws` 与 `timeouts`。
- `damage` 只归属本体直接对对手造成的生命与护盾实际损失。召唤物和环境伤害可能计入目标总承伤 `incoming`。按每种正造价资源分别计算 `damagePerUnit`。队伍资金净变化还会受地图经济影响。
- `--record` 保存到项目的 `.rwmod/simulator/battles/`，每局最多 50000 条事件、64 MiB 原始数据。`replay` 也接受有完整事件分段的 `run-*.json`。按 `--epoch`、`--from-tick` 和 `--to-tick` 选择区间，两端均包含。分页只限制明细，`firstDifference` 和离线页覆盖整个选区。先看 `inputDifferences`，换边本身就会产生差异。回放只比较已录制的行为和状态，无法证明未记录的内部变量一致。
- `--html` 返回 `htmlPath`，离线打开可播放、拖动时间轴或跳到首个差异。页面含地图名、单位与事件信息，分享前核对内容。
- 单项目仿真 MCP 由 `rwmod mcp simulator --project <项目>` 启动。使用 `sim_profile`、`sim_break`、`sim_balance`、`sim_replay`。实时请求携带 `sessionId`，参数使用驼峰命名，例如 `{"sessionId":"…","unitId":"9","death":true,"ticks":900}`，离线导出传 `{"runId":"…","against":"…","html":true}`。

## 平衡复核

先用 `sim scenario-check <场景路径>... --project <项目> --json` 核对合法目录、JSON 和字段。该命令不启动引擎，不写运行记录。房间参数按 CLI、场景、项目默认值的顺序取值。基线取证和正式回归分目录管理。

- `sim run <场景路径>... --compact --progress --json` 将进度写到 stderr，stdout 仅有一份 JSON。失败按 `failureGroups` 查看首个原版错误，同一组的日志和完整错误按 runId 回查。`counts.passed` 包含零断言的观察场景，`assertedPassed` 只计有断言且整场成功的场景。分开核对 `assertionsPassed`、`evidenceWritten` 与 `stop`。断连后仍核对进程退出状态，停止失败不会撤销场景已产生的效果。
- `sim run-list --project-hash <完整哈希>` 先按有效项目筛选，再按路径取最新，最后筛 `--phase`。加 `--history` 查全部匹配记录。`scenarioState` 只比较当前页的场景文件，`hashConflict` 标记旧记录的哈希矛盾，`issueCount` 提示损坏或占用。重跑使用当前文件，需明确重传计划和房间覆盖参数。`inputChanges` 列出与前次输入的差异，旧候选不会自动继承。
- `sim run-read <记录名> --binding panels` 读取绑定。`--alias main --field healthBits --from-tick 31 --to-tick 31` 查询指定 Tick 的变化。`--team 0 --field customResources/g_energy` 查询队伍资源。`before/after` 保留原值，`beforeValue/afterValue` 是已知字段的解码值。`lastChange` 取筛选区间内最后一条，独立于分页。`fieldObserved` 表示录制中出现过该字段，`removedAt` 为对象移除时间。没有变化记录时不能推断数值为零。筛选仍需在本地解压整份证据，`--limit` 仅裁剪返回结果。请求完整证据时检查 `content` 和 `missingReason`。
- `sim run-clean --dry-run --details` 中的 `batches` 按状态统计批次索引。默认保留批次。显式设置 `--batch-max-age-days <正整数>` 才会选中过期且所有明细已失效的批次。实际清理同时执行已有的运行记录策略。
- `sim run-clean --dry-run` 只预览过期、配额和孤立录制的拟回收量。`usage` 按类别计量，`overQuotaBytes` 为预计缺口，`issues` 中未识别的文件不计入回收。先检查 `sim list`、固定要保留的证据，再执行清理。自定义录制目录和计划不在清理范围。

## 运行和判读场景

- `sim opening <会话ID或运行记录名> [另一个会话ID或运行记录名]` 导出引擎登记时的模式、逻辑 Tick、游戏时钟、队伍、单位及随机状态摘要。两个输入时检查地图、种子、房间、构建、项目、依赖和初态，返回首个差异与缺失字段。GUI 与无头模式的起点可能不同。对照场景效果还要看 `sim run-compare` 的输入隔离和断言，不可仅凭种子相同断定可比。
- `sim run` 的 `evidenceSummary` 逐场列出记录和压缩证据路径、构建与依赖、地图、断言、首尾状态及检查点数量。按实际执行过的步骤区分无干预观察 observation、定向操作 directed、调试触发 debugTrigger。第一条失败断言附最多 8 条近期相关变化，长值仅给片段。它们是定位线索，不能证明因果。原始值用 `sim run-read --full` 核对。
- `sim trigger-action <单位ID> <节名后缀> --mode conditional` 交给引擎检查顶层 requireConditional。默认 direct 跳过该条件，后续连锁保留原版行为。场景和 `sim_trigger_action` 都支持 mode。查看 triggered、hasCondition、bypassed 区分结果。两种调试方式都不校验价格、可见性、锁定和队列。

- Pro 与 Ultimate 优先使用经校验的随包模拟器。明确固定的外部目录继续生效。旧登记指向失效路径时，先用 `sim status` 或 `sim_status` 核对来源，再查看会话的实际 engineBuildHash。用 `sim link managed` 切回随包解析。切换工具包不会替换正在运行的进程。
- `sim sync` 可调用已授权的同步钩子并提交事务。独立无头会话可以完整同步。GUI 只支持单位热重载，目录或模组变化需要重启。批次共享输入不能单独刷新。若返回 `simulator_refresh_unconfirmed`，保留现场并重启，避免把未确认的输入当作新结果。
- `sim control step 130` 返回的 acceptedTick 是接收时间，targetTick 包括尚未执行的预算。按同一会话、同一 epoch 的状态等待目标时刻；超时后先查状态，不重复发起步进。场景可分别用 `--startup-timeout-ms`、`--timeout-ms`、`--wait-timeout-ms` 设置启动、单请求和等待时限。地图覆盖值与场景指定地图解析为不同目标时会拒绝运行。
- 在 queueAction 或 executePositionAction 所在的 mutation 步骤加入 `"expectRejection":"action_locked"`，只匹配此步骤的拒绝。成功执行或其他错误都会失败。继续用独立断言验证未扣费、未入队等业务条件。普通失败可读取 error.details.remoteCode 和 stepPath，精简输出将原因码放在 error.code。
- 使用 `bindUnit` 的 `"selector":{"hostAlias":"factory","slot":"turret"}` 定位当前挂载实例，重挂后需重新绑定。按行动节名筛选 unitActions。用 `sim run-read <记录> --alias turret --field variables/电量/valueBits` 查看 Memory 的原始位串和解码值。未观察到变化不代表值为零。
- `sim run-list --compare-current` 比较本页记录与当前项目哈希。可用 group 和 supersedes 标注场景分组与被取代的场景 ID。观察、预期拒绝、成功和失败分别展示。证据标为 present 仅说明存在非空文件，读取时还会解压校验。

## 在后台查看和操作 GUI

- GUI 可执行 `sim control fastForward 5`（1、2、3、4、5、10 倍）和 `sim control restoreSpeed`。MCP 使用 `sim_control` 的 action 与 speed。首次切换会保存原速度和暂停状态，结束前调用 restoreSpeed。用 requestedSpeed、gameSpeed 和 gameTimeMillis 核对，按逻辑 Tick 观察进度。

- 已有会话先用 `sim list` 确认。读取列表优先调用 `sim_units`、`sim_unit_actions` 或 CLI 的 `sim units`、`sim unit-actions <unitId>`，用 `offset` 和 `limit` 翻页。需要稳定翻页时先暂停，并按原状态恢复。能用单位 ID 和动作 ID 完成的操作直接走语义接口。
- 对于需要观察界面的操作，使用 `sim_screenshot`、`sim_click`、`sim_scroll`。CLI 对应 `sim screenshot`、`sim click <x> <y>`、`sim scroll <x> <y> <steps>`。它们只操作当前模拟器，通常无需激活窗口或移动系统鼠标。截图以游戏画面左上角为原点，按实际像素定位。正数向上，负数向下，滚轮落在地图上会缩放镜头。
- 同一窗口按顺序操作，点击前看最新帧，之后用新帧或单位状态确认。遇到超时先核对是否已生效。遇到 `gui_busy` 等待上一条完成。旧版或无头会话没有窗口接口，提示能力缺失，避免切换到桌面鼠标模拟。

### 暂停启动与定点观察

需要对照窗口时，先执行 `sim gui --start-paused`。看返回的 sessionId、status.epoch、tick 和 gameTimeMillis，后续指定同一 --session。以下示例中的类型和节名按模组替换。

```text
rwmod sim control step 130 --rendered --session <id>
rwmod sim inspect --type factory --team 0 --resource credits --memory ready --session <id>
rwmod sim queue-action --type factory --team 0 --action-section action_train --session <id>
rwmod sim until condition.json --deadline-tick 500 --wait-timeout-ms 30000 --session <id>
rwmod sim screenshot --session <id>
```

--wait 等逻辑到达，--rendered 还等待 GUI 渲染。若等待超时，按错误里的 targetTick 和 epoch 用 `sim control wait <targetTick> --session <id> --epoch <epoch> --rendered` 续等，不能重复追加步数。会话重建后重新定位。inspect 在空闲暂停态读取并核对前后状态，挂件可按 --host ID --slot 槽位重查。原版扣费和锁定由 queue-action 回执的 accepted、failureReason 和 resourceChanges 判断。等待和采样都不更改原速度。

condition.json 采用场景条件，例如 `{"kind":"unitLogic","unit":"42","expression":"memory.ready"}`，使用当前会话查得的 ID。仅比较实时数据，不沿用场景变量、历史事件或别名。暂停下逐 Tick 求值，截止 Tick 包含在内。单请求超时用 --timeout-ms，等待预算单列。MCP 使用 sim_start 的 gui 和 startPaused、sim_control 的 wait 或 rendered、sim_inspect、sim_queue_action 的 actionSection、sim_until 的 condition 和 deadlineTick。

### 场景片段

把公共开局保存为同目录的 open.rwfrag.json，例如 `{"steps":[{"type":"wait","ticks":{"$param":"ticks"}}]}`。在场景 steps 中写 `{"type":"include","path":"open.rwfrag.json","params":{"ticks":130}}`。参数只替换完整值，子片段可继续传参。sim scenario-check 在启动前校验，返回步数和片段数。片段内容与参数参与场景标识，失败时按 source.path 和零基 source.step 回查。用 waitUntil 等就绪条件，固定帧本身需要验证时保留 wait。

### 小结与拒绝

`sim run … --summary --json` 返回 counts、首个失败、逐场 runId 与证据可用性。timingMs.batchWall 是批次墙钟，cumulative 是各场耗时之和；ready 包含在 startup 内。断言总数包含 expectRejection，不要重复相加。行动未被接受且未声明预期拒绝时场景失败；用 `sim run-read <run-文件名.json> --full` 复查完整证据。

### 选择受影响回归

`sim recommend --plan .rwmod/plans/<计划文件> --limit 20 --offset 0` 在应用前读取直接修改、继承消费者、资源与标签引用和场景选择器，返回推荐原因、覆盖缺口和上次运行。--all 扩展到全部有效场景，均不启动引擎。可在场景根使用 coverage 的 paths、units、resources、tags 字符串数组声明覆盖。动态目标可能扩大候选。失效输入单列，历史清理先用 sim run-clean --dry-run 核对预计回收空间与绝对路径。

### 追踪与帧证据

- `sim run-read <run-文件名.json> --view timeline --alias scout --from-tick 20 --to-tick 60` 查看跨单位事件。--action-id 匹配行动或节并保留有明确父事件的后代。--changes-only 单独看状态变化。仅同 Tick 的事件只能当线索。--view metrics 汇总可观测事件和字段，按干预类型分别统计；缺失的来源、截断和未求值条件不能按零处理。
- `sim capture --session <id> --unit-id 42 --projectile shell --offsets 0,5,15,30` 在已暂停 GUI 中等待该来源的活动弹体。对于 --effect，--unit-id 按附着对象过滤，未附着特效请省略它。也可用 --effect、--condition <条件文件> 或 --action-section <节名>。最后一种向指定单位正常入队一次，偏移从入队时刻算起，失败时先检查队列，不能重复提交。输出实际 PNG、SVG 拼图与 manifest.json，保留每帧镜头、缩放和 Tick。负偏移不支持。若窗口与触发目标变化，保留已有帧并检查 complete。分辨率或镜头不同的画面不直接比较。
- `sim capture-list --limit 10` 查最近采集的 ID、触发时刻及完成状态。用 `sim capture-compare <ID A> <ID B> --region '360,180,480,270' --output .rwmod/visual-reviews/first.png` 离线对照，依赖支持清单的视觉扩展。也可传采集返回的 manifest.json 路径。省略区域比较整帧，省略输出只读统计。先看警告和跳过数，再按 firstDifference 对应的偏移回看两张原图。没有差异帧时不生成 PNG。
- 同刻 inspect 由引擎一次读取，字段 unavailable 说明当前无法观测。历史 actionCooldowns.remainingTicks 字段按引擎毫秒处理。等待超时后使用原 sessionId 和 epoch 续等。拒绝码 action_already_queued、action_inactive、action_cooldown 分别对应重复、未激活、冷却；仅有实际价格检查失败时才按 insufficient_resources 判断余额。

## 批次、证据链与声音

- 只需要结论时用 `sim run <场景...> --brief --json`，返回断言、预期拒绝、观察、墙钟时间和 batchId。失败先看 firstFailure，再用 `sim batch-read <batchId> --offset 0 --limit 10` 取各 runId。批次索引留在项目中，明细的 recordPresent、evidencePresent 指示原记录和录制是否仍存在。
- 如果反复开局花费大，可实测 `sim run <场景...> --jobs 2 --prewarm`。最多额外启动一个 JVM 预加载，建图前等待名额，每局独立退出。比较 timingMs 中的 engine 各阶段和批次墙钟。内存紧张时保持默认。
- 追踪窗口内用 `sim run-read <runId> --view timeline --compact` 取事件，再用 `sim run-read <runId> --view chain --event-id <编号> --direction both --depth 8 --compact`。紧凑结果按字典还原，遇到缺失的父事件或截断先扩大证据窗口。相同 Tick 不代表因果。
- batch-read、run-read、inspect 和 audio read 支持 `--select` 点分字段，例如 `--select counts.assertions,runs.0.runId`。MCP 对应 sim_batch_read、sim_chain、sim_audio。客户端能读 structuredContent 时才开启 structuredOnly。
- 无头场景启用 logicTrace 后查 logic.sound。GUI 用 `sim audio start --session <id>` 开始，随后以相同会话执行 audio read、stop、export。WAV 按提交到后端的音效重建，没有音乐或设备处理。MCP 需要试听时才传 includeAudio。提交成功仅证明后端接收。
