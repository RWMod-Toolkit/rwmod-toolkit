# 诊断解释

| 类别 | 解释重点 |
| --- | --- |
| syntax | 原始范围、错误恢复结果、是否影响后续节 |
| type | 原始值、预期类型、单位、confirmed 规范 |
| reference | 来源属性、目标种类、解析候选和入/出边 |
| asset | 引用相对基准、大小写、缺失或孤立 |
| security | 根围栏、符号链接、受保护路径 |
| compatibility | 目标版本、通道、路径大小写差异 |
| probe | 检查器构建哈希、项目哈希和协议结果 |

- `RWMOD_EMPTY_SECTION`：命名实体节没有属性、注释或其它正文；使用 `removeEmptySection` 删除残留节标题，或补全实现。
- `RWMOD_AUTOTRIGGER_ACTION_COOLDOWN`：自动触发的隐藏动作试图用 `addActionCooldownTime` 给自身节流；改查 `[core] autoTriggerCooldownTime`。若本意是冷却其它玩家动作，需显式设置 `addActionCooldownApplyToActions`。

- `RWMOD_HIGH_FREQUENCY_LOGIC` 定位实际生效的零间隔配置。`RWMOD_HIGH_FREQUENCY_AUTO_TRIGGER` 汇总高频检查的属性来源、检查频率和继承它的单位。
- `RWMOD_EFFECT_FRAME_OUT_OF_BOUNDS` 根据自定义图集图片及其有效帧尺寸检查零起算的帧索引。
- `RWMOD_DUPLICATE_RESOURCE_ENTRY` 区分静态价格覆盖和动态资源表达式的顺序设置或累加。`RWMOD_DUPLICATE_KEY` 可定位配置中重复的原始键。
- `RWMOD_ATTACHMENT_POSITION_DUPLICATE` 报告位置相同的有效附件，结合摆放意图核对。标签、计时器、队列完成和全局资源多写者诊断提供可定位的排查线索。`RWMOD_RESOURCE_USE_UNSEEN` 以当前项目已解析的有效引用为范围，清理前应核对外部模组和运行时用法。

不要仅凭消息文本合并问题；稳定身份使用 `diagnosticId`，跨扫描比较可使用诊断码、路径和语义消息。

`RWMOD_MACRO_DYNAMIC_EXPONENT` 提示动态资源表达式中的极小算术宏可能被原版格式化为负指数。先对照拆开宏运算或直接写普通小数的原版加载结果。普通数字、说明文本和零不据此判为拒载。
