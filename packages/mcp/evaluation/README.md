# MCP 固定评估

`rwmod.xml` 包含 10 个独立、只读、答案稳定的多步问题。它们只依赖 `skills/evaluation/fixtures` 的最小合成数据，不读取工作区已有代码表。

先用 Node.js >=22 构建仓库和临时知识索引：

```powershell
pnpm build
node packages/cli/dist/bin.js kb build `
  --sources skills/evaluation/fixtures/knowledge/manifest.json `
  --canonical artifacts/evaluation/canonical `
  --database artifacts/evaluation/knowledge.db `
  --json
```

随后以 `packages/mcp/evaluation/rwmod.mcp.json` 启动 `rwmod mcp stdio`，再把 `rwmod.xml` 交给 MCP 评估器。`artifacts` 已忽略提交，SQLite 始终是生成产物。

仓库测试使用内存 MCP 传输逐题推导同一组答案，并额外验证十二个基础工具均只读、项目白名单、来源比对、分页上限、取消、损坏索引和路径穿越。只有连接建立时 `permissions.write=true` 的白名单项目会额外公开两个变更工具。
