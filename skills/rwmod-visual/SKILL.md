---
name: rwmod-visual
description: 处理 RWMod 的一切视觉需求，包括效果查看、动画查看、特效链、逐帧回放、单位合成、贴花和挂点、步态与转向、水面移动、队伍色、图集与透明度、GUI 截图、原版画面对照、像素画板、分件创作、贴图修复和视觉编辑。用户只想看效果、找显示异常或比较改前改后时也使用。
---

# RWMod Visual

用户问“看起来怎么样”“动起来是什么样”“为什么多了一块”“技能效果对不对”时，可直接使用视觉扩展。只查看时不需要创建画板、编辑草稿或变更计划。给出实际画面和观察结论，说明影响判断的动态条件或缺图。要判断画面就打开渲染图查看，不凭配置值、姿态数据或成功状态猜测。

## 效果查看与动画查看

从用户想看的内容选择入口。CLI 以下动作接在 `rwmod project visual` 后，`--project` 指向项目。单位和素材路径相对于模组根。需要落图时用新的相对路径，如 `--output .rwmod/预览/单位.png`。MCP 使用相应的 `visual_*` 工具。

| 想看什么 | 入口和判断方法 |
| --- | --- |
| 单位整体、分件挂点、朝向、遮挡、贴花或某个时刻 | `unit --path 单位.ini --animation 行走 --time 0.25` 或 `visual_unit`。静态图省略动画和时间。要分辨本体与叠加图层，对照默认图和 `--hide-decals`，也可重复 `--hide-decal 士气显示`。MCP 用 `hiddenDecals: true` 或名称数组。 |
| 动画从头到尾、循环接缝、变形、序列帧 | `motion-review --kind animation --path 单位.ini --animation 行走` 或 `visual_motion_review` 输出故事板。结合所给时间点用 `unit` 复看细节。旧式 `speed` 是每帧 Tick 数，`playbackRate` 单独控制播放倍率。graphics 内联动画可选 `idle`、`moving`、`attack`。 |
| 动画名称、时长、关键帧、某一时刻的姿态 | `animate --path 单位.ini` 或 `visual_animate` 解析 INI 或 .rwanim.json 文档和姿态。已有动画文档用 `render` 或 `visual_render` 查看分层渲染。想看带贴图的整机时用 `unit` 或故事板。 |
| 原版规则下的行走、转弯、加速、制动、水面移动 | `motion-review --kind walk --path 单位.ini --duration 3 --turn 90 --accelerate --stop-time 1.5`。可用 `unit --path 单位.ini --walk-time 0.5` 查看某一帧。没有显式动画也可预览运动，无腿单位同样适用。 |
| 特效外观、出现到消失的过程 | 先用 `effect-preview --path 单位.ini` 找到效果名。用 `motion-review --kind effect --path 单位.ini --root CUSTOM:斩 --quality high` 看图。链式播放用 `effect-preview --path 单位.ini --root CUSTOM:斩 --mode chain`。默认按自然时长查看，注意显式时长截断、延迟、尾迹和死亡效果。 |
| 特效为什么没出现、出现几次、贴图帧或锚点是否正确 | `effect-trace` 查父子触发、概率、递归截断与时间，`effect-scenario` 对照环境假设，`effect-atlas` 查裁帧和锚点。对比时复用相同 `--seed`。用模拟器的 effects/events 核对实际是否触发。 |
| 单张图、图集、队伍色、透明异常、显示比例 | `inspect --path 素材.png --include-image --alpha` 看原图，`segment` 和 `extract` 查帧，`team-color` 试队伍色。需要游戏尺寸时结合 `project asset-visual` 的帧宽高和缩放键，再看合成。 |

故事板会按格子适配画面，判断实际尺寸应对照同一镜头和比例。水岸用 `--water-from 20 --water-until 80`，距离沿世界负 Y 方向计算。全水面用 `--water`，世界坐标可由 `--origin-x`、`--origin-y` 对齐。动态可见条件未知时可能同时出现多套数字或状态条，未知缩放因子按 1 示意。按需用 `--logic-boolean-overrides` 做本次假设对照。展示时区分静态示意、规则采样和引擎实录。

## 视觉创作

创作时可按需阅读[贴图设计经验](references/generation.md)，自由组织和修改提示词。贴图交付使用真实透明背景。由 Agent 依据参考图、像素网格与游戏内比例判断像素密度和画布尺寸。按用户需求和已有单位结构选择画法。通常只画本体，或将本体和独立旋转的炮台分开。只有确实需要腿脚运动的单位才考虑拆腿。仅创作或写提示词无需打开项目。

预览使用有效配置与素材引用。支持 PNG/JPEG/WebP/BMP 输入和 PNG 输出，大图通过产物路径传递。效果原文 `updatedSource` 供复核，正式素材与 INI 经过 `change plan` 或 `project visual plan` 生成计划，再用 `change apply` 写入。覆盖素材声明 `binaryOverwrite` 并核对原始哈希。

## Agent 像素画板

小图标、边线、局部调色与图块修补可以直接使用 `visual_pixel_board` 或 `project visual pixel-board`，无需调用生图模型。按需阅读[像素画板指令与示例](references/pixel-board.md)。新图优先预设主色、暗部和高光，或用 `referenceImages` 从一张或多张参考图提色。可用 `preview` 试画，结合 `paletteAudit` 的坐标复看意外色块。修改前读取当前版本、合成整图和需要调整的局部。完成后必须复看整图，分件还要检查装配后的整体效果。按需要自行决定是否放大、放大方式和倍率，注意孤立色块和边缘。用 `assembly` 联动试画、`onion:true` 对照相邻帧。参考色聚类、局部差异、并排试画、模板与紧凑回执见画板示例。遮挡只是统计，底色和变化层可以被遮挡。画板自动保存，导出原尺寸透明 PNG 候选后仍按原有计划审核。

## 从分件到单位

创作时先参考用户给出的素材、项目内已有单位或原版参考图，结合相关示例判断尺寸、层次和风格。涉及复杂机制时参考配方。参考数量按需求决定。

- 还没有 INI 时，`assembly.parts` 描述本体、旋转部件和装饰。`read` 或 `preview` 返回装配图与 `assembly.ini`。选定方案后再画入草稿。已有 INI 时可继续使用 `unit + bindings`。
- `export-parts` 在同一次读取中导出多张透明 PNG，返回分件尺寸、帧数、哈希、`ini` 和 `planInput`。只需画图时到这里即可。要创建单位时，复核视觉配置，补齐用户需要的属性，将 INI 操作加入同一个计划。详见[分件清单与导出示例](references/pixel-board.md)。
- 用户明确要求修改项目时，按请求范围完成计划和应用。仅设计、试画或导图时保留候选，不改正式单位。

## 贴图与原版对照

- `references --source library --kind unit --query <名称>` 查本地只读参考库。`--kind image` 查图，`--source project` 查当前模组。未配置 `RWMOD_ART_REFERENCES` 时提示一次即可，创作可以继续。需要图像时用 `inspect --include-image` 或 `unit` 读取相同来源。
- `alpha-clean` 仅清除全透明像素的隐藏颜色。`pixel-repair` 通过本机 `RWMOD_PIXELFIXER` 修复单帧，保留原稿，比较轮廓、半透明和队伍色。由 Agent 判断网格和画幅，不强制缩小。候选路径和哈希见 `artifacts`。
- `frame-compare --path <原版帧.png> --preview <预览帧.png>` 对照同视角、同一时刻的两张图。用真实引擎画面判断复杂寻路、桥梁、载运、倒车、水花等表现。不要把规则预览当作原版实录。

## 交互查看与编辑

- 需要连续播放、拖动时间轴或逐层查看时可打开 `project visual serve` 返回的地址。多模态模型可用 `project visual screenshot --mode inbox` 查看用户发回的截图，或用 `--mode capture` 观察当前 GUI。每张截图独立追加。
- 编辑动画用 `animation-edit`，编辑特效用 `effect-edit`、`effect-adjust` 或 `effect-atlas`。按需预览、确认草稿，使用当前 revision 撤销或重做。草稿确认只更新编辑会话。
- 用 `project visual plan` 或 GUI 汇总已确认的局部操作和素材。查看预检差异、诊断和附件哈希，修订变化时重新核对。明确的编辑请求无需重复确认，按请求范围应用。纯视觉修改复看整图和装配，涉及游戏行为或用户要求运行验证时再用模拟器。日常只报告用户关心的结果、重要风险和未验证项，审计时再展开记录。

遇到缺失扩展、协议哈希不匹配、过期源文件、歧义引用或资源上限时停止写入，返回稳定错误码和可操作诊断。

查现成素材时，`project visual references --kind image --frames 3 --thumbnail --limit 5` 可组合 --width、--height、--unit、--transparency 与 --dominant-color。用 --details 核对使用单位、内容哈希和许可。授权信息缺失时不要推断可公开分发。单张缩略图可用 --limit 1 --output .rwmod/preview.png 导出。
