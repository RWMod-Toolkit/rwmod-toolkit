import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";

const root = fileURLToPath(new URL("../../../", import.meta.url));
const project = resolve(process.argv[2] ?? join(root, "examples/tutorial-foundations"));
const config = join(project, "rwmod.config.json");
const { projectId } = JSON.parse(readFileSync(config, "utf8"));
const exe = join(root, "bin", process.platform === "win32" ? "rwmod.exe" : "rwmod");
const env = { ...process.env, RWMOD_NODE: process.execPath, NODE_NO_WARNINGS: "1" };
const impact = process.argv[2] && !process.argv[3] ? undefined : {
  path: process.argv[3] ?? "units/base.template", section: "core", key: process.argv[4] ?? "maxHp", limit: 2,
};
const requests = [
  ...(impact ? [{ op: "impact", ...impact }, { op: "impact", ...impact, offset: 2 }] : []),
  { op: "summary" }, { op: "diagnostics", summary: true }, { op: "assets", duplicates: true },
  { op: "references", limit: 2, kind: "assetUse" }, { op: "references", limit: 2, offset: 2, kind: "assetUse", full: true },
];
const opts = { input: JSON.stringify(requests), encoding: "utf8", windowsHide: true };
const args = ["project", "batch", "--requests", "-", "--project", project, "--json"];
const native = JSON.parse(execFileSync(exe, args, { ...opts, env: { ...env, RWMOD_NODE: "" } }));
const bridged = JSON.parse(execFileSync(process.execPath, [join(root,"rwmod.mjs"), ...args], { ...opts, env }));
assert.equal(native.ok, true);
assert.deepEqual(bridged, native);
const search = ["search", "maxHp", "--limit", "3", "--json"];
const lookup = (argv) => JSON.parse(execFileSync(exe, argv, { ...opts, env: { ...env, RWMOD_NODE: "" } }));
let direct;
if (impact) {
  const impactArgs = ["project", "impact", "--project", project, "--path", impact.path, "--section", impact.section, "--key", impact.key, "--limit", "2", "--json"];
  direct = lookup(impactArgs);
  assert.ok(direct.ok && direct.data.unitCount > 0);
  assert.deepEqual(JSON.parse(execFileSync(process.execPath, [join(root, "rwmod.mjs"), ...impactArgs], { ...opts, env })), direct);
  const { projectHash, ...impactPage } = direct.data;
  assert.equal(projectHash, native.data.projectHash);
  assert.deepEqual({ op: "impact", ...impactPage }, native.data.results[0]);
}
const expected = JSON.parse(execFileSync(process.execPath, [join(root, "rwmod.mjs"), ...search], { ...opts, env }));
assert.equal(expected.ok, true);
assert.deepEqual(lookup(search), expected);
const { specId, evidenceIds: [evidenceId] } = expected.data.items.find(row => row.originalIdentifier === "maxHp");
const evidence = lookup(["get", "--evidence-id", evidenceId, "--json"]);
assert.equal(evidence.data.items[0].evidenceId, evidenceId);
const knowledge = new Map();
for (const host of [false,true]) {
  const transport = new StdioClientTransport({ command:exe, args:["mcp","stdio","--config",config],
    env: {...env, RWMOD_NODE:host ? process.execPath : ""}, stderr: "inherit" });
  const client = new Client({name:"rwmod-kernel-check",version:"1.0.0"});
  try {
    await client.connect(transport);
    const {tools}=await client.listTools();
    assert.ok(tools.some(t=>t.name==="project_batch"));
    const reply=await client.callTool({name:"project_batch",arguments:{projectId,requests}});
    assert.equal(Boolean(reply.isError),false);
    assert.deepEqual(reply.structuredContent,native.data);
    if (impact) {
      const traced = await client.callTool({ name: "project_impact", arguments: { projectId, ...impact } });
      assert.deepEqual(traced.structuredContent, direct.data);
    }
    const filtered = await client.callTool({name:"list_assets",arguments:{projectId,pathPrefix:"absent-folder/",includeVisual:true}});
    assert.equal(filtered.structuredContent.total, 0);
    const denied=await client.callTool({name:"project_batch",arguments:{projectId:"not-allowed",requests}});
    assert.equal(denied.isError,true);
    for (const [name, args] of [
      ["search_knowledge", { query: "maxHp", limit: 3 }],
      ["get_fact", { specId }],
      ["get_evidence", { evidenceId }],
      ["list_knowledge_sources", { kind: "rwmodCodeTable", limit: 1 }],
      ["compare_knowledge_sources", { specId, limit: 1 }],
    ]) {
      assert.ok(tools.some(tool => tool.name === name));
      const response = await client.callTool({ name, arguments: args });
      assert.equal(Boolean(response.isError), false, name);
      if (host) assert.deepEqual(response.structuredContent, knowledge.get(name));
      else knowledge.set(name, response.structuredContent);
    }
    assert.deepEqual(knowledge.get("search_knowledge"), expected.data);
    assert.deepEqual(knowledge.get("get_evidence"), evidence.data);
    const invalid = await client.callTool({ name: "get_evidence", arguments: { evidenceId, factId: specId } });
    assert.equal(invalid.isError, true);
    console.log(JSON.stringify({host,toolCount:tools.length,projectHash:native.data.projectHash}));
  } finally { await client.close(); }
}
