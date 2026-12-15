import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client, InMemoryTransport, type CallToolResult } from "@modelcontextprotocol/client";
import type { McpServer } from "@modelcontextprotocol/server";
import { controlVisualServer, createDefaultProjectConfig } from "@rwmod/core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { RwmodMcpContext } from "./context.js";
import { createRwmodMcpServer } from "./server.js";

const source = "[core]\nname:visual-session\n[graphics]\nimage:frame.png\n[animation_idle]\nbody_0s:{x:0}\nbody_0.2s:{x:2}\n[effect_spark]\n# 保留注释\nlife:12\nlife:24\ncustomHint:keep\nimage:frame.png\n";
const projectId = "visual-session";

function record(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error("期望对象");
  return value as Record<string, unknown>;
}

function data(result: CallToolResult): Record<string, unknown> {
  expect(result.isError, JSON.stringify(result.content)).not.toBe(true);
  expect(result.structuredContent).toMatchObject({ ok: true, diagnostics: expect.any(Array), warnings: expect.any(Array), artifacts: expect.any(Array) });
  return record(record(result.structuredContent)["data"]);
}

describe("共享视觉契约的 MCP 会话", () => {
  let root = "";
  let context: RwmodMcpContext;
  const connections: { client: Client; server: McpServer }[] = [];
  const connect = async () => {
    const server = await createRwmodMcpServer(context);
    const client = new Client({ name: "visual-session-test", version: "1.0.0" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    connections.push({ client, server });
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    return client;
  };
  const edit = (client: Client, input: Record<string, unknown>) => client.callTool({ name: "visual_effect_edit", arguments: { projectId, ...input } });

  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), "rwmod-mcp-visual-session-"));
    const configPath = join(root, "rwmod.config.json");
    await writeFile(configPath, JSON.stringify({ ...createDefaultProjectConfig(projectId), modRoot: "." }), "utf8");
    await writeFile(join(root, "unit.ini"), source, "utf8");
    await writeFile(join(root, "frame.png"), Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=", "base64"));
    context = new RwmodMcpContext({ schemaVersion: "1.0.0", configPath, knowledgeDatabase: join(root, "unused.db"), projects: [{ projectId, configPath }] });
    await connect();
    await connect();
  }, 30_000);

  afterAll(async () => {
    try {
      for (const connection of connections) { await connection.client.close(); await connection.server.close(); }
    } finally {
      if (root.length > 0) await controlVisualServer("stop", root);
      context?.close();
      if (root.length > 0) await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });

  it("listTools 的动作、字段与 capability 契约一致，所有现有视觉操作保持可发现", async () => {
    const client = connections[0]!.client;
    const capabilities = data(await client.callTool({ name: "visual_capabilities", arguments: { projectId } }));
    expect(capabilities["contractHash"]).toMatch(/^[a-f0-9]{64}$/u);
    const contracts = record(capabilities["operationContracts"]);
    const listed = await client.listTools();
    for (const operation of Object.keys(contracts)) {
      const name = operation === "plan" ? "visual_create_plan" : operation === "serve" ? "visual_server" : `visual_${operation.replaceAll("-", "_")}`;
      const tool = listed.tools.find((item) => item.name === name);
      expect(tool, operation).toBeDefined();
      expect(tool!.inputSchema["x-visual-contract-hash"]).toBe(capabilities["contractHash"]);
    }
    const shared = record(record(contracts["effect-edit"])["sessionInputSchema"]);
    const exposed = listed.tools.find((item) => item.name === "visual_effect_edit")!.inputSchema;
    expect(exposed["$defs"]).toEqual(shared["$defs"]);
    expect(record(exposed.properties)["action"]).toEqual(record(shared["properties"])["action"]);
    for (const key of ["edit", "edits", "expectedRevision", "previewId", "expectedHash", "rejectUnknown"]) {
      expect(record(exposed.properties)[key]).toEqual(record(shared["properties"])[key]);
      expect(record(record(record(exposed.properties)["options"])["properties"])[key]).toEqual(record(shared["properties"])[key]);
    }
    expect(listed.tools.find((item) => item.name === "visual_effect_edit")!.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: false });
  });

  it("两个 MCP 客户端共享确认结果，预览隔离、冲突和历史均通过权威服务", async () => {
    const first = connections[0]!.client;
    const second = connections[1]!.client;
    const initial = data(await edit(first, { path: "unit.ini" }));
    const session = record(initial["session"]);
    expect(session).toMatchObject({ revision: 0, dirty: false, canUndo: false, canRedo: false });
    const preview = data(await edit(first, { path: "unit.ini", expectedRevision: 0, edits: [{ op: "set", name: "spark", key: "life", occurrence: 2, value: 60 }] }));
    const alternative = data(await edit(second, { path: "unit.ini", options: { expectedRevision: 0, edits: [{ op: "set", name: "spark", key: "life", occurrence: 2, value: 90 }] } }));
    expect(preview).toMatchObject({ phase: "preview", session: { id: session["id"], revision: 0 }, previewId: expect.any(String), confirmation: { action: "commit", expectedRevision: 0 } });
    expect(preview["updatedSource"]).toBe(source.replace("life:24", "life:60"));
    expect(alternative["previewId"]).not.toBe(preview["previewId"]);
    expect(data(await edit(second, { path: "unit.ini", edits: [] }))).toMatchObject({ phase: "read", updatedSource: source, session: { revision: 0 } });

    const confirmation = record(preview["confirmation"]);
    const committed = data(await edit(first, confirmation));
    expect(committed).toMatchObject({ phase: "commit", updatedSource: preview["updatedSource"], session: { id: session["id"], revision: 1, dirty: true, canUndo: true } });
    expect(data(await edit(second, { path: "unit.ini" }))).toMatchObject({ updatedSource: preview["updatedSource"], session: { revision: 1 } });
    expect(data(await edit(second, confirmation))).toMatchObject({ session: { revision: 1 }, receipt: { replayed: true, appliedRevision: 1 } });
    const conflict = await edit(second, record(alternative["confirmation"]));
    expect(conflict.isError).toBe(true);
    expect(conflict.structuredContent).toMatchObject({ ok: false, diagnostics: [expect.objectContaining({ code: "RWMOD_VISUAL_EFFECT_REVISION_CONFLICT" })] });

    const undo = { action: "undo", sessionId: session["id"], expectedRevision: 1, requestId: "mcp-shared-undo" };
    expect(data(await edit(second, undo))).toMatchObject({ updatedSource: source, session: { revision: 2, dirty: false, canRedo: true } });
    expect(data(await edit(first, undo))).toMatchObject({ session: { revision: 2 }, receipt: { replayed: true } });
    expect(data(await edit(first, { action: "redo", sessionId: session["id"], expectedRevision: 2 }))).toMatchObject({ updatedSource: preview["updatedSource"], session: { revision: 3, dirty: true } });
    expect(data(await edit(second, { action: "reload", sessionId: session["id"], expectedRevision: 3 }))).toMatchObject({ updatedSource: source, session: { revision: 4, dirty: false, canUndo: false } });
    const close = { action: "close", sessionId: session["id"], expectedRevision: 4 };
    expect(data(await edit(first, close))).toMatchObject({ closed: true });
    expect(data(await edit(second, close))).toMatchObject({ closed: true, receipt: { replayed: true } });
    expect(await readFile(join(root, "unit.ini"), "utf8")).toBe(source);
  });

  it("原始 source 无文件输入仍可无状态编辑；确认夹带源码被共享契约拒绝", async () => {
    const client = connections[0]!.client;
    const stateless = data(await edit(client, { source, edits: [{ op: "rename", name: "spark", newName: "renamed" }] }));
    expect(stateless["updatedSource"]).toBe(source.replace("effect_spark", "effect_renamed"));
    expect(stateless).not.toHaveProperty("session");
    const current = data(await edit(client, { path: "unit.ini" }));
    const invalid = await edit(client, { action: "commit", sessionId: record(current["session"])["id"], expectedRevision: 0, previewId: "unused", source });
    expect(invalid.isError).toBe(true);
    expect(invalid.structuredContent).toMatchObject({ ok: false, diagnostics: [expect.objectContaining({ code: "RWMOD_VISUAL_INPUT_INVALID" })] });
    const forbidden = await edit(client, { options: { path: "../outside.ini" } });
    expect(forbidden.isError).toBe(true);
    expect(data(await edit(client, { path: "unit.ini" }))).toMatchObject({ updatedSource: source, session: { revision: 0 } });
    expect(await readFile(join(root, "unit.ini"), "utf8")).toBe(source);
  });

  it("通用 options、顶层图像和路径批量输入均通过共享校验并执行", async () => {
    const client = connections[0]!.client;
    const image = { width: 1, height: 1, data: [0, 255, 0, 255] };
    const calls = [
      ["visual_assets", {}],
      ["visual_inspect", { path: "frame.png" }],
      ["visual_unit", { path: "unit.ini", animation: "idle", time: 0.1, includeEffects: true, effectDuration: "auto" }],
      ["visual_animate", { path: "unit.ini" }],
      ["visual_segment", { image, options: { alphaThreshold: 1, atlas: true } }],
      ["visual_extract", { image, options: { rects: [{ x: 0, y: 0, width: 1, height: 1 }] } }],
      ["visual_team_color", { image, options: { mode: "sample", targetColor: { r: 255, g: 0, b: 0 } } }],
      ["visual_transform", { image, steps: [{ op: "resize", width: 2, height: 2 }] }],
      ["visual_render", { document: { animations: [], objects: [] }, options: { width: 8, height: 8 } }],
      ["visual_effects", { options: { effects: [{ name: "spark", life: 0.1 }], root: "spark" } }],
      ["visual_encode_png", { image }],
      ["visual_decode_file", { path: "frame.png" }],
      ["visual_create_plan", { operations: [{ kind: "setProperty", path: "unit.ini", section: "core", key: "maxHp", value: "100" }] }],
      ["visual_pseudo_3d", { model: { fileName: "tiny.obj", data: "v 0 0 0\nv 1 0 0\nv 0 1 0\nf 1 2 3\n" }, resolution: 2 }],
      ["visual_server", { action: "status" }],
      ["visual_screenshot", { action: "inbox" }],
    ] as const;
    for (const [name, input] of calls) {
      const result = await client.callTool({ name, arguments: { projectId, ...input } });
      expect(result.isError, `${name}: ${JSON.stringify(result.content)}`).not.toBe(true);
      expect(result.structuredContent).toMatchObject({ ok: true });
    }
    const batch = await client.callTool({ name: "visual_inspect", arguments: { projectId, input: ["frame.png", "frame.png"] } });
    expect(record(batch.structuredContent)["data"]).toHaveLength(2);
    const invalid = await client.callTool({ name: "visual_effect_preview", arguments: { projectId, path: "unit.ini", options: { timeStep: 2 } } });
    expect(invalid.isError).toBe(true);
  });

  it("扩展缺失不会阻止非视觉工具启动和项目查询", async () => {
    const before = process.env["RWMOD_VISUAL_HOME"];
    let client: Client;
    try {
      process.env["RWMOD_VISUAL_HOME"] = join(root, "missing-extension");
      client = await connect();
    } finally {
      if (before === undefined) delete process.env["RWMOD_VISUAL_HOME"];
      else process.env["RWMOD_VISUAL_HOME"] = before;
    }
    const summary = await client.callTool({ name: "project_summary", arguments: { projectId } });
    expect(summary.isError).not.toBe(true);
    const missing = await client.callTool({ name: "visual_capabilities", arguments: { projectId } });
    expect(missing.isError).toBe(true);
    expect(missing.structuredContent).toMatchObject({ ok: false, diagnostics: [expect.objectContaining({ code: "RWMOD_VISUAL_EXTENSION_MISSING" })] });
  });
});
