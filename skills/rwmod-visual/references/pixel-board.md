# 像素画板

适合小图标、面板符号、队伍色遮罩、精灵局部修补。按实际画面选尺寸。原点在左上角，X 向右，Y 向下，整数像素，宽高是像素数量。指令按顺序替换 RGBA，半透明也直接写值。以 `#RRGGBB` 或 `#RRGGBBAA` 表示颜色，`.` 表示透明。新图保留透明背景。

## 无 INI 装配和批量导出

先参考相关示例和素材，按需求决定分件。通常只要本体，或者本体和独立旋转部件。无需预先创建单位文件。以下是同一份 `assembly`，可以内联，也可放在 `.rwmod/pixel-boards/assembly.json`。

```json
{
  "parts": [
    {"role":"body","board":"甲壳","target":"art/body.png"},
    {"role":"turret","board":"旋转台","target":"art/top.png","x":0,"y":2,"anchor":{"x":7,"y":20},"angle":0}
  ],
  "angles":[0,45,90],
  "size":56
}
```

`board` 为现有画板名，`target` 为正式目标相对路径，省略时自动命名。预览的 `assembly.parts` 返回实际名称。分件按需设置以下参数。

- `body` 是本体，装配需要一个。默认横排全帧，自动填写 `total_frames`。单帧宽或高为奇数时，草稿启用 `image_floatingPointSize` 保留边缘。`frame` 可单独取某一帧。帧的播放条件和速度由 Agent 根据实际动作填写。
- `turret` 是独立旋转部件，`angle` 是默认方向，`angles` 是在此基础上叠加的预览偏转角。`attachedTo` 按旋转部件出现顺序从 1 编号，支持一层父子挂接。草稿默认 `canShoot:false`，不推断单位的游戏行为。
- `decal` 为装饰，`depth` 可选 `beforeBody`、`afterBody` 或 `onTop`。装饰和旋转部件有多帧时用分件的 `frame` 指定一帧。
- `asset` 或省略角色仅导图，适合图标、独立腿脚等。全部只导图时可省略本体，不生成 INI。每次 1 至 32 张，每个目标唯一。
- 挂点 `x,y` 以单位中心或父挂点为原点，右和上为正。`anchor` 是分件左上角起算的支点，右和下为正。省略时取单帧中心，单独导出 `layer` 时默认使用该层锚点。图层和帧从 0 开始。本体保持朝上，偏移取整数。挂点和角度不会烘焙进 PNG。
- `read`、`preview`、`draw` 的当前画板须属于装配。`assembly.ini` 可直接查看视觉配置。复核整图、遮挡和旋转效果，放大方式自主决定。`preview` 只试画，采用时将选中的绘制操作提交给 `draw`。导出时可给每个分件带上 `expectedRevision`，用 `assembly.revisions` 固定已复核的版本。

```powershell
rwmod project visual pixel-board --action read --name 甲壳 --assembly .rwmod/pixel-boards/assembly.json --sheet --panel assembly --output .rwmod/整机.png --json
rwmod project visual pixel-board --action export-parts --assembly .rwmod/pixel-boards/assembly.json --output .rwmod/分件操作.json --json
```

CLI 回执 `data.data` 或 MCP 工具数据中的 `parts` 包含分件尺寸、图集尺寸、帧数、版本、产物路径、字节数和 SHA-256。`ini` 是可改的视觉片段。`planInput` 含 `planId` 与 `replaceAsset` 操作，对应 CLI 的 `--output` 文件。批量 PNG 位于 `.rwmod/plans/<planId>/assets/`，不覆盖已有素材。只要分件时直接交付 PNG。若目标文件字节相同，`changed:false` 的分件照常导出，计划会跳过这项覆盖。没有其他改动时无需提交空计划。

明确要求新建单位时，把 `ini` 和必要的核心、移动等属性组装成完整源码，作为 `{kind:"replaceConfigFile",path:"units/new.ini",expectedHash:null,content:完整源码}` 追加到 `planInput.operations`。已有单位按需用 `setProperty` 修改相应键。保留 `planId`，用 `visual_create_plan` 或 `rwmod project visual plan --operations .rwmod/分件操作.json --json` 预检，同轮用 `change apply` 完成授权范围内的修改。原目标已存在时，核对原哈希，仅在覆盖已获明确授权时附带 `metadata.explicitActions:["binaryOverwrite"]`。项目首次写入遵循编辑技能授权流程。

## 一次试画查看分件、前后帧和装配

在同一项目中先创建各张画板。已有单位时，联动可使用 INI 的有效配置。`bindings` 的键是配置中实际使用的图像引用（保留子目录或 ROOT 前缀），值是画板名。至少绑定当前画板。未绑定的图像仍由单位渲染器从项目解析。用同一份 `assembly` 参数读取、试画或正式绘制，当前画板使用这次操作的结果，其他画板使用同一数据库快照中的最新版本。

```json
{
  "projectId":"hive-tank","name":"虫甲 · 车体","action":"preview",
  "frame":1,"layer":1,"view":"layer","compact":true,"onion":true,
  "assembly":{"unit":"hive.ini","bindings":{"body.png":"虫甲 · 车体","turret.png":"虫甲 · 旋转台"},"angles":[0,45,90],"size":48},
  "operations":[{"op":"pixel","x":6,"y":8,"color":"S"}]
}
```

- 这次 MCP 请求按顺序给出分件、当前帧整图、洋葱皮和联动装配。`assembly.revisions` 可核对参与画板版本，`complete`、`unused` 和 `missing` 帮助定位无效引用或缺层。`clipped` 列出非透明像素落在画幅之外的素材。调大 `size` 或核对挂点后复看，正常层间遮挡不会触发裁切。试画可用 `expectedRevision` 锁定当前基线，确认后把 action 改成 draw 并使用读到的版本。装配与洋葱皮只用于预览，导出不叠加。
- `angles` 按度数指定相对初始方向的炮台偏转，最多 8 个。可选 `size` 固定每格方形画幅。车体画板帧数需和 `total_frames` 对应。编辑车体时默认按当前帧，编辑其他部件时车体默认第 0 帧。可在 `assembly.frame` 固定车体帧。`sheet:true` 时未固定车体帧则按行显示车体各帧、按列显示角度，共不超过 32 格。
- 洋葱皮按当前图层视图或合成视图比较，前帧青、后帧橙、重叠紫。首尾不循环。仅用于单帧，不能和 sheet 同用。预览颜色不参与取色、色板诊断或正式素材。
- 整图复核可开 `compact:true`，省去块列表、局部字符图和重复色板。修补局部需要 `rows` 和 `palette` 时关掉 compact。查看指标可设 `includeImage:false`。
- 将 assembly 对象单独存成项目内 `.rwmod/pixel-boards/assembly.json`，后续直接传 `"assembly":".rwmod/pixel-boards/assembly.json"` 即可。工作台中「联动装配 → 读取项目配置」会读取同一文件。CLI 示例按需选 `--panel assembly` 或 `--panel onion`，普通输出仍为原始画面。

```powershell
rwmod project visual pixel-board --name "虫甲 · 车体" --action read --frame 1 --assembly .rwmod/pixel-boards/assembly.json --panel assembly --output .rwmod/unit-check.png --compact --json
```

## 色板与整图复核

默认按画面用途先选一组主色、阴影、亮面和需要的阵营色。用户已配色时先 `read` 查看 `swatches`。它是画板持久色板，`palette` 回执则是本次字符图的临时映射。不要把调色板内的颜色都当成必须使用的装饰。

`create` 或 `palette` 接受手工颜色映射和参考图。色板与像素共用历史，修改现有色板要带 `expectedRevision`。默认合并，同名键更新，`replacePalette:true` 从空表开始。改色板不重染已有像素。

```json
{
  "projectId":"demo","action":"create","name":"外壳","width":18,"height":28,
  "palette":{"edge":"#101316","plate":"#495460"},
  "referenceImages":[
    {"source":"project","path":"assets/body.png","region":{"x":0,"y":0,"width":18,"height":28}},
    {"source":"library","path":"tanks/tank_turret.png"}
  ]
}
```

一次可读 1 至 16 张项目或本地参考图。提取可见像素的精确 RGBA，忽略全透明背景，合并同色并按使用次数优先保留。最多 256 个色键，超出时检查 `omittedColors`，需要时缩小取色范围。色键区分大小写。预设和取色结果可在 GUI 色板中点击选用。

参考色多时可给 `sample`、`create`、`palette`、`preview` 或 `draw` 同时传 `referenceImages` 与 `clusters:16`，取值 2 至 64。每张参考图先平衡权重，队伍色候选独立聚类。每组代表色均为图内实际 RGBA。`sample` 按色系和明暗返回，`colors[].cluster` 给出所属色系、明暗角色、归并颜色数量与像素总数。`usage` 是代表色自身的来源。`palette` 是本页可用于画笔的键值表。

默认可点选单色。看过 `groups` 后可用 `colorGroups:["coolGray","warm"]` 只取冷灰和暖色，或在 GUI 中点「加入本组」。CLI 对应 `--clusters 16 --color-group coolGray --color-group warm`。色组为颜色特征推断，队伍色候选应对照原素材的实际换色效果。未设置聚类时仍可读取全部精确颜色。

想在建画板前先选色，用 `action:"sample"` 传入同样的 `referenceImages`，无需 `name`。按可见像素数降序分页，`offset` 从 0 开始，`limit` 默认 32，最多 64。跟随 `nextOffset` 可以查看未进入 256 色板的低频颜色。`colors[].usage` 的 `image` 对应 `images` 中从 0 起的序号，`share` 为该颜色在该图取色范围内的可见像素占比。`x/y` 为该颜色首次出现的原图坐标。MCP 同时返回当前页色卡。按用途挑选少量颜色并赋予便于字符图使用的单字色键。

```json
{"projectId":"demo","action":"sample","referenceImages":[{"path":"assets/body.png"},{"source":"library","path":"tanks/tank.png"}],"offset":0,"limit":16}
```

```json
{"projectId":"demo","action":"preview","name":"外壳","expectedRevision":0,
 "palette":{"rim":"#626F78"},"savePalette":true,
 "operations":[{"op":"line","x":2,"y":3,"x2":15,"y2":3,"color":"rim"}]}
```

`preview` 会回滚试画，不增加版本或撤销步骤。可以单独试色或连同画笔指令一起看，MCP 返回画面和色卡，局部或单层还附合成整图。满意后用同一版本和参数改为 `draw`，仅保存色板时用 `palette`。用 `draw` 调整时，`savePalette:true` 会把本批新增色键和像素一并保存。没有此标志时 `draw.palette` 只为当批指令提供别名。参考图取色结果随正式操作保留。

- `paletteMode:"warn"` 默认提示。设置色板后标记色板外像素，并独立检查只出现一两次、与常见色差异明显的颜色。
- `strict` 要求已设色板。新增画笔颜色不在色板时拒绝整批。允许透明擦除、试画及修复旧颜色，已有图像不会被强制换色。
- `free` 自由画，不提示用色。
- `paletteAudit.samples` 给出帧、层、首个坐标和像素数。按帧统计原层颜色，包含隐藏层，忽略透明背景和合成混色。`outside` 与 `accents` 可能重叠。普通读取检查当前帧，绘制和整套图集检查所有帧。提示用于复核，小高光也可能是有意设计。

CLI 用 `--action sample --offset 0 --limit 16` 分页选色。用 `--palette` 传映射或 JSON 文件，`--reference` 和 `--library-reference` 可重复。`--action preview --output .rwmod/trial.png` 生成试画预览。可加 `--save-palette`、`--replace-palette` 或 `--palette-mode strict`。PowerShell 读取含大小写色键的 JSON 时用 `ConvertFrom-Json -AsHashtable`。

## 一次画一个图标

把下面的 JSON 作为 MCP 工具 `visual_pixel_board` 的参数，替换项目 ID。示例在 16×16 画布上放置一颗带高光的水晶。名称在每个项目内唯一。

```json
{
  "projectId": "demo", "action": "create", "name": "晶体",
  "width": 16, "height": 16,
  "palette": {"K":"#112739","A":"#29D7C9","L":"#BCFFFF","D":"#167189"},
  "operations": [
    {"op":"polygon","points":[[7,1],[13,6],[10,13],[6,14],[2,7]],"color":"K"},
    {"op":"polygon","points":[[7,2],[12,6],[8,12],[3,7]],"color":"A"},
    {"op":"polygon","points":[[9,6],[12,6],[8,12]],"color":"D"},
    {"op":"line","x":4,"y":6,"x2":7,"y2":3,"color":"L"}
  ]
}
```

`list` 列出草稿。`create` 也可传 `path` 读取项目中的静态 PNG，省略宽高，原件保持不变。按参考图实际像素密度选择宽高。单边 1 至 16384，宽 × 高 × 层数 × 帧数最多 16777216，最多 64 层、256 帧。导入不自动缩放。`columns` 指定图集列数，`frameCount` 为实际帧数（默认等于列数），按从左到右、从上到下等分。`create` 中的配方是初始状态。想逐步撤回时先新建空画板，再分批 `draw`。

## 分层与逐帧动画

在 `read/draw/export` 顶层用 `layer` 和 `frame` 选择目标，两者均从 0 起，默认 0。图层按从下到上排列。指令上指定的索引会成为这一批后续指令的当前选择。每批回执返回最新选择。新层和新帧插在当前项后，并自动选中。帧、图层和画布的变换与绘画共用撤销历史。

| op | 字段与行为 |
|---|---|
| addLayer / setLayer | name、visible、opacity（0–1），新增时可传 duplicate=true 跨所有帧复制当前层 |
| moveLayer / deleteLayer | to 为新的层号。删除作用于全部帧 |
| addFrame / setFrame | durationMs 为 1–60000 毫秒。新增默认空白，duplicate=true 复制各层，之后逐帧独立编辑 |
| moveFrame / deleteFrame | to 为新的帧号，删除后至少留一帧 |
| anchor | x、y 是全帧共享的图层旋转中心。画布左上角为 (0,0)，第一个像素中心为 (0.5,0.5)。只移动锚点，不动像素 |
| move / rotate | dx、dy 为整数平移，degrees 顺时针角度。围绕锚点最近邻旋转，默认仅当前帧、当前层，allFrames=true 处理整层各帧 |
| resize | width、height 改整幅画布，所有帧和层同时生效，dx、dy 为旧内容和锚点的偏移量，不重采样 |

移动、旋转和缩小画布默认阻止裁掉可见像素。确实需要裁切时显式传 `clip:true`。非直角旋转可能损失单像素细节，多角度建议从同一原稿出发。

```json
{"projectId":"demo","name":"晶体","action":"draw","expectedRevision":0,"operations":[
  {"op":"addLayer","name":"闪光"},
  {"op":"pixel","x":6,"y":5,"color":"#FFFFFF"},
  {"op":"addFrame","duplicate":true,"durationMs":150},
  {"op":"move","dx":1,"dy":-1}
]}
```

`view:"layer"` 单独读取或导出当前图层原始像素，忽略可见性和透明度设置。默认输出合成图。`sheet:true` 读取、试画或导出所有帧，默认横排，可用 `columns` 换行。帧时长由 `frames[].durationMs` 返回，静态 PNG 图集不携带时长。按需拆分本体与旋转部件，参考真实游戏渲染位置确定中心。画板锚点不自动改写 INI 挂点。

检查整图时也看 `layerCoverage`。每层 `painted` 是原层非透明像素数，`visible` 是在合成图中仍有贡献的像素数，`occluded` 是被不透明上层完全遮住的像素数，`hidden` 是该层关闭可见性或透明度使之消失的像素数。`occludedRatio` 只以未隐藏的像素为分母。半透明上层允许下层透出。单帧读数覆盖当前帧全画布，`sheet:true` 合计全部帧。这些统计不会触发遮挡警报或阻止绘制。打底层可能完全被盖住，局部动画也可只在特定帧出现。只在结果与设计意图不符时，用 `view:"layer"` 对照原层和整图。

## 读取局部并补画

```json
{"projectId":"demo","action":"read","name":"晶体","region":{"x":3,"y":3,"width":8,"height":8},"blockSize":4,"zoom":16}
```

省略 `region` 读取全图。MCP 读局部或单层时会另附 `overview` 合成整图。看过局部再对照全图，检查高亮色块、轮廓和部件比例。检查动态部件时可切换帧或加载视觉单位预览。图像按 `zoom` 最近邻预览，最多 32 倍，放大后单边最多 1024，超过该范围的原稿仍可原尺寸读取。`width/height` 始终是原画布尺寸。`blocks` 以选区左上角为分块起点，返回非空块的全局坐标及可见像素数。`alpha.bounds` 相对选区。`colors` 为常用的 16 种可见颜色。超过 65536 种时会标记 `colorsTruncated`。`includeImage:false` 只需要结构化数据时使用。

不超过 4096 像素且可见颜色不超过 62 种时，`rows` 与 `palette` 可直接交给 `stamp`。字符映射按本次读取分配。修改后传回同一份调色板和选区的全局起点。空格跳过，点号擦除。想只画亮点可以这样写。

```json
{"projectId":"demo","action":"draw","name":"晶体","expectedRevision":0,"operations":[{"op":"stamp","x":10,"y":1,"rows":[" H ","HAH"," H "],"palette":{"H":"#E6FFFF","A":"#34B7CA"}}]}
```

`draw`、`undo`、`redo` 必须带当前 `expectedRevision`，读取回执中的 `revision`。每批最多 1024 条指令，失败整批回滚。内容未变时不增加版本。保留最近 32 步，撤销后开始新绘制会清除重做分支。冲突时先 `read` 核对变化，避免盲目重试。默认使用透明点号擦除，背景不应烘焙进成品。

## 指令

| op | 字段 |
|---|---|
| pixel | x、y、color |
| line | x、y、x2、y2、color，包含端点 |
| polyline、polygon | points 为 [x,y] 数组，color。polygon 默认填充，fill=false 只描边 |
| rect、ellipse | x、y、width、height、color，fill=false 只描边 |
| fill | x、y、color，四连通同色填充 |
| replace | from、color，全画布精确替换 |
| copy | source 为 x、y、width、height 矩形，x、y 为粘贴起点，可加 flip=x、y 或 both。复制包含透明像素 |
| insertTemplate | template 为项目内模板名，在所选层上方插入独立图层，可用 dx、dy 平移。越界裁切需显式 clip=true |
| stamp | x、y、等宽非空字符行 rows，palette 可在指令上或本批次提供 |

所有写入必须在画布内。跨多批使用的颜色表应随每批发送。导出用 `export`，可传当前 `expectedRevision` 固定结果，返回 `.rwmod/visual-reviews/` 下的原尺寸 PNG 与 SHA-256。通过贴图工作台可继续处理或加入替换计划。

## 局部差异与方案选择

`preview`、`draw` 加 `diff:true` 对照本批修改前后。`read` 加同一参数回看当前版本与上一步。可设 `region:{x,y,width,height}` 限定统计范围，单方案省略时差异图自动裁到变化外一圈。`diffImage` 从左到右为原稿、结果、变化标记，绿为新增，红为移除，黄为改色。`bounds` 使用原图坐标。合成视图里变化为零也可能是被遮挡，或改动在其他帧。按需切到对应 `frame`、`layer` 和 `view:"layer"` 检查，不必删除底层。

`preview` 可一次提供 2 至 6 个名称不同的方案，省略顶层 `operations` 和 `onion`。每项从相同的原稿开始，不写历史。保持画布尺寸和帧数一致。例如以下请求把同一处高光向两边试移一格。

```json
{"action":"preview","name":"高光","expectedRevision":2,"region":{"x":1,"y":1,"width":10,"height":8},"diff":true,"variants":[
  {"label":"左移","operations":[{"op":"move","dx":-1,"dy":0}]},
  {"label":"右移","operations":[{"op":"move","dx":1,"dy":0}]}
]}
```

`image` 首列原稿，其后各方案。`diffImage` 每行一个方案。附 `assembly` 时，装配图首行原稿，后续每行一个方案，按列看角度。`variants`、`assemblies` 中的 `panel` 给出对应区域。采纳时将选中项的 `operations` 和用到的 `palette` 配合原来的层、帧与 `expectedRevision` 交给 `draw`。版本冲突请重新试画。

## 分件模板

`{"action":"template","name":"甲壳","template":"背甲","layer":1,"expectedRevision":2}` 保存这一层的所有帧。省略 `layer` 保存整板。`list` 可查模板、锚点、图层与帧时长。`{"action":"create","name":"斥候甲","template":"背甲"}` 独立复制，保留模板尺寸与色板。向已有画板插入用 `insertTemplate`，单帧模板会重复到每帧，多帧模板需帧数相同。模板限本项目，重名不会覆盖。

## CLI

用 `--variants <JSON或项目相对路径>` 传方案数组，`--diff` 查看统计，`--panel diff --output .rwmod/diff.png` 保存差异图。保存模板用 `--action template --name 甲壳 --template 背甲`，复制用 `--action create --name 斥候甲 --template 背甲`。

在目标项目目录中运行，或增加 `--project <目录>`。`--operations` 接受指令数组，也支持含 `palette` 和 `operations` 的 JSON 文件。路径相对项目根。`--layer 1 --frame 0 --view layer` 单独取第二层首帧，`--sheet --columns 3` 输出三列图集。`create --path hull.png --columns 3 --total-frames 3` 导入三帧底图。

```powershell
rwmod project visual pixel-board --action create --name crystal --width 16 --height 16 --json
rwmod project visual pixel-board --action draw --name crystal --expected-revision 0 --operations '[{"op":"line","x":2,"y":2,"x2":8,"y2":8,"color":"#30DFC5"}]' --json
rwmod project visual pixel-board --action read --name crystal --x 2 --y 2 --width 8 --height 8 --tile-size 4 --scale 12 --output .rwmod/preview.png --json
rwmod project visual pixel-board --action export --name crystal --expected-revision 1 --json
```
