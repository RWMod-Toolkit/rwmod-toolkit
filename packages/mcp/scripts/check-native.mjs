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
const requests = [
  { op: "summary" }, { op: "diagnostics", summary: true }, { op: "assets", duplicates: true },
  { op: "references", limit: 2, kind: "assetUse" }, { op: "references", limit: 2, offset: 2, kind: "assetUse", full: true },
];
const opts = { input: JSON.stringify(requests), encoding: "utf8", windowsHide: true };
const args = ["project", "batch", "--requests", "-", "--project", project, "--json"];
const native = JSON.parse(execFileSync(exe, args, { ...opts, env: { ...env, RWMOD_NODE: "" } }));
const bridged = JSON.parse(execFileSync(process.execPath, [join(root,"rwmod.mjs"), ...args], { ...opts, env }));
assert.equal(native.ok, true);
assert.deepEqual(bridged, native);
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
    const denied=await client.callTool({name:"project_batch",arguments:{projectId:"not-allowed",requests}});
    assert.equal(denied.isError,true);
    console.log(JSON.stringify({host,toolCount:tools.length,projectHash:native.data.projectHash}));
  } finally { await client.close(); }
}
