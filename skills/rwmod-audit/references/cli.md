# 审计 CLI

```powershell
rwmod project summary --project <config> --json
rwmod project diagnose --project <config> --summary --json
rwmod project diagnose --project <config> --severity error --limit 10 --json
rwmod project diagnose --project <config> --engine-fatal true --json
rwmod project refs --project <config> --symbol-id <id> --direction both --include-external --json
rwmod project assets --project <config> --json
rwmod project assets --project <config> --visual --json
rwmod project assets --project <config> --duplicates --visual --json
rwmod project asset-visual <image> --project <config> --json
rwmod project effective --project <config> --path <relative> --json
```

`project scan` 会返回完整索引；普通审计先用摘要和分页诊断，避免大型模组输出淹没上下文。

只有用户明确要求运行外部检查器时使用：

```powershell
rwmod probe run --project <config> --toolkit-build-hash <sha256> --json
```
