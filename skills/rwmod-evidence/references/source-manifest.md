# 来源清单

最小结构：

```json
{
  "sources": [
    {
      "sourceId": "stable-id",
      "kind": "codeTableText",
      "title": "来源标题",
      "path": "./sources/example.txt",
      "license": "MIT",
      "redistribution": "allowed",
      "gameVersions": [{ "version": "1.15", "channel": "stable" }],
      "trust": "semantic"
    }
  ],
  "reviews": []
}
```

在父仓库直接运行 `rwmod kb build --json` 会从官方 canonical 重建默认 SQLite 缓存，不改写 canonical 或生成 Markdown 路由。`rwmod kb check --json` 检查这套默认产物。自定义来源必须同时提供 `--sources <manifest> --canonical <dir> --database <sqlite>`，需要纯数据输出时增加 `--no-routes`；发布时增加 `--publication`，任何 `localOnly` 来源都会阻止发布。

父仓库挂载知识子模块后，许可允许的公开来源属于默认综合库。未知许可或不可再分发的本地代码表使用 `knowledge/local/manifest.json`，生成物写入 `knowledge/local/canonical` 与 `knowledge/local/rwmod.db`。可用 `knowledge/scripts/create-local-manifest.mjs` 从已登记且哈希匹配的本地来源生成清单；脚本不会发现未登记文件。

构建后先运行 `rwmod kb check`，再用 MCP 的 `list_knowledge_sources` 核对 `localOnly`，并用 `compare_knowledge_sources` 按 `specId` 检查冲突。不要把 `knowledge/local` 的任何内容提交或发布。
