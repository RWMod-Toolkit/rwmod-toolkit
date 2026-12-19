---
name: rwmod-simulator
description: 使用 rwmod-simulator 原版 1.15 扩展验证 RWMod/Luke 语单位的加载、交互和确定性行为。在用户要求运行验证、复现交互、比较引擎或修改涉及游戏行为时使用。纯外观与文案修改按实际影响验证。
---

# RWMod 原版仿真验证

先用工具包完成静态诊断和受控编辑，再用原版引擎验证静态分析无法证明的行为。不要用仿真成功替代语法、引用和知识约束门禁。

## 发现与初始化

1. 运行 `rwmod sim status --project <项目> --json` 检查本机登记。
2. Pro 与 Ultimate 自动解析随包版本。需要单独固定外部组件时用 `rwmod sim link <目录>`，恢复随包解析用 `rwmod sim link managed`。MCP 用 `sim_status` 核对组件和会话构建。
3. 运行 `rwmod project init --project <项目>` 或直接用 `rwmod sim init --project <项目>`。该命令会建立运行目录，并自动把当前模组登记到 `simulator.mods` 和本机来源。
4. `sim start/gui/run --map` 接受原版地图、已登记模组内相对 TMX 或 `MOD|模组ID/路径`。用 `--no-nukes true|false`、`--ai-difficulty` 和 `--seed` 设置房间；场景设置优先于项目默认值，显式 CLI 参数优先于场景。通过会话登记与 `sim status --session` 核对实际生效值。
5. 额外依赖用 `sim source-link` 登记。不要手工改本机来源 JSON。

GUI 优先用单位与动作 ID，列表按 offset、limit 翻页。用 `sim_screenshot`、`sim_click`、`sim_scroll`，按截图像素定位，复核后再操作。不用系统鼠标。见[后台控制](references/cli.md#在后台查看和操作-gui)。

## 验证闭环

- 静态阶段：`project diagnose` 必须没有新增 error；知识库禁止写入的属性不能进入计划。涉及外观、动画或 Effect 时，用 `rwmod-visual` 看画面。需要核对尺寸时可用 `project asset-visual` 记录整图像素、单帧、20 像素地块和缩放键；仿真只验证时序/状态，不替代视觉尺寸计算。
- 编辑阶段：只用 `change plan/apply`。明确的编辑请求即授权同轮应用；`permissions.write=false` 时，计划须同时包含 `enableWritePermission` 和实际编辑，Agent 使用该计划的精确 `planHash` 完成首次授权。
- 快速交互：用 `sim gui` 启动窗口，`sim spawn` 放置单位，`sim unit` 读取实时数值；用 `sim units` 混合筛选对象，用 `sim unit-actions` 核对当前可见行动和可建造单位；用 `center-camera` 定位单位，用 `position-action` 按原版可见性、资源、距离、地形和碰撞规则执行坐标行动或建造；其余安全调试使用 `select-unit`、`complete-action`、`kill`、`set-unit`、`trigger-action`、`resource`、`memory`、`team-tag`、`unit-tag` 和 `freeze-ai`。模组集合或文件结构变化时，独立无头会话用 `sim sync`，它可执行并提交已授权的 sim-sync 派生。GUI 需重启，批次需重跑。只改单位数据时按需用 `sim reload-units` 完整重载，或用 `sim quick-reload` 仅更新地图上的活动单位。
- 查触发过程时，在支持追踪的 headless 会话里用 `sim trace start` 开始观测，按需限定 `--unit-id`、`--action-id` 或 Tick。步进后用 `sim trace stop`、`sim trace read` 查看，再用 `--root-cause-id` 追同一链。场景可以加 `{"type":"logicTrace","action":"start"}`，之后用 `sim trace run <run-*.json>`。MCP 对应 `sim_trace`，传 `trace.kind=logic` 和 `action=start|stop|status|read|run`，回放传 `trace.runId`，实时传外层 `sessionId`。
- 排查行动不可见或入队被拒时，先开始追踪，再用 `sim unit-actions <单位ID>` 或复现 `sim queue-action`。`logic.check` 区分菜单查询、入队和取消。`logic.condition` 给出原版实际判断，锁条件为真表示被锁。若 `logic.queue.result` 返回资源不足，先核对同链是否在 `isActive`、重复入队或冷却处提前返回。只有到达 `price` 判断才能据此确认支付能力。
- 以 `logic.condition` 的实际求值和跳过原因为准。缺少 result 可能是未求值。用 parentCauseId、rootCauseId 和 effectiveSource 核对嵌套行动与配置来源，sameTick 只表示同期变化。出现 truncated 时缩小范围重跑。桌面便携包已含观测功能时无需额外获取引擎源码。
- 可重复行为：把步骤写入 `tests/simulator/*.rwsim.json`，用 `sim run` 执行。场景使用 `bindUnit` 的类型、队伍、标签绑定唯一单位，在 `queueAction` 或 `executePositionAction` 中使用 `actionSection` 选择配置行动；用 `eventIntervals` 对 `projectile.created` 等可靠事件断言时间间隔。CLI 返回摘要与 `evidencePath`，用 `sim run-read <记录文件名> --full` 读取完整压缩证据；批次即使有失败也保留各场景结果。
- 引擎比较：`sim run --plan <文件>` 关联当前项目哈希匹配的成功应用事务。`sim verify` 比较两个初始状态、项目与依赖哈希、实际房间和地图均一致且实际引擎构建哈希不同的会话。

## 输入与证据

工具包按项目的 packing 规则生成隔离输入。普通来源目录使用默认文件过滤，显式登记的归档独立加载。嵌套发布包不会自动加载。批次共用快照，长驻会话在 sync、reload-units 或 quick-reload 时刷新。更换来源或增删文件用 sync。热更新过的会话需重新冷启动才能提供同版回归证据。

对象 ID 每局可能变化。先用 `bindUnit` 唯一绑定角色。在资源数值位置可写 `"value":{"numericUnitId":"slot"}`，比较条件中可写 `{"kind":"numericUnitId","name":"slot"}`。普通 alias 保持字符串。查询绑定只观测数值。需要验收时显式加入断言，例如

```json
{"type":"assert","condition":{"kind":"compare","left":{"kind":"boundValue","name":"part0","path":"/value"},"operator":"eq","right":{"kind":"literal","value":0}},"message":"接收者没有额外零件"}
```

同一构建的候选和正式结果可用 `sim run-compare <run-A.json> <run-B.json> --binding part0 --binding part1` 对照。先检查实际房间、来源和初态，再读断言和绑定。历史记录缺少隔离证据时可以排查差异，不能用作同输入证明。

## 运行断言门禁

- 对自动选敌、条件炮塔、自动动作和触发链，先排除所有能产生同一表象的旁路。通过条件必须同时证明输入在运行期可达、实际执行者与对象正确、目标状态变化正确，并用关闭关键前提的反向场景证明表象随之消失；计数器、Memory、资源变化或一次开火记录本身都不能证明因果链。
- `spawn` 后的单位到下一 Tick 才完成激活；邻域消息、自动动作和 waypoint 场景先等待至少 1 Tick，再触发行为。
- `triggerAction` 是调试触发，不扣 `price`、不入队；动作选择与资源结算必须分别验证，不能把调试触发当正常点击。
- 运输返航需同时核对消息、`clearAllWaypoints`、目标 Tag、目标队伍和最终父子/附件状态；消息送达不能代替挂载成功。
- 投射物拦截炮塔必须用 `canShoot:false` 隔离普通攻击。测试时隔离其他拦截器和敌方普通目标，并证明来袭弹的 Tag、落点距离、拦截距离及当前高度在生命周期内都真实满足门槛；从 `evidencePath` 及 gzip JSONL 录制核对当前构建实际暴露的射手和投射物信息。记录未暴露射手 ID 或类型名时必须标为不可观察，不能用 Memory、库存变化或一次开火代替；除非资源或时序明确限制，不得假设一个威胁只开一枪。

## 证据要求

日常只报告相关场景结论、风险和未验证项。审计或用户要求追溯时再列出项目哈希、场景哈希、运行记录路径、Tick 范围、关键事件和 `consistencyProofAvailable`。若行为依赖 GUI 手工操作，记录单位 ID 和发生 Tick，避免只说“看起来正常”。

默认禁止 `unsafe-dev`。它等同本机 JVM 任意代码执行，首次使用会永久 taint 会话并关闭一致性证明；仿真 MCP 还必须由本机操作者用 `--allow-unsafe-dev` 单独启动才会暴露该工具。

清理仿真缓存或废弃会话前先运行 `sim list` 并停止活动会话。运行记录用 `sim run-clean` 清理，`sim run-pin <记录文件名> --pinned true` 固定需要保留的证据；可删除已确认失效的会话登记和模拟器 `build` 产物；不要把整个 `.rwmod` 当缓存删除，尤其保留 `.rwmod/history`。精确目标和可恢复性按主 `rwmod` Skill 的“安全清理”处理。

命令参数见 [仿真 CLI](references/cli.md)。
