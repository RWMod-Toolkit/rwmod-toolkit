# 组件组合示例

这个模组把普通 `.template` 当作可组合部件使用，不引入新的运行时组件框架。`copyFrom` 从左到右合并，右侧模板覆盖左侧模板中的同名属性，单位文件最后覆盖所有模板。

- `chassis.template` 提供完整单位骨架，并把 `maxHp` 设为 `100`。
- `weapon.template` 增加炮塔和弹体，并把 `maxHp` 设为 `180`。
- `weapon.template` 还把动作、动画和弹丸命中效果连成最小可诊断链。
- `overdrive.template` 增加 Tag、布尔 Memory 和一个可见行动；组件 Memory 使用独立 `@memory` 键，避免 `defineUnitMemory` 在多模板中互相覆盖。
- `assault.ini` 依次组合底盘、武器、超载，最终 `maxHp` 为 `180`。
- `scout.ini` 依次组合武器、底盘，最终 `maxHp` 为 `100`，用于展示覆盖顺序。
- `mod/tests/simulator/component-weapon.rwsim.json` 显式生成两个单位并触发组件武器动作。

在工具包仓库根目录运行：

```powershell
node .\rwmod.mjs project diagnose --project .\examples\component-composition --json
node .\rwmod.mjs project effective --project .\examples\component-composition --path units/assault.ini --section core --json
node .\rwmod.mjs project effective --project .\examples\component-composition --path units/scout.ini --section core --json
node .\rwmod.mjs sim run tests/simulator/component-weapon.rwsim.json --project .\examples\component-composition --json
```
