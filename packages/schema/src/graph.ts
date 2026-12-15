import { z } from "zod";
import { ByteRangeSchema, RelativePathSchema, SchemaVersionSchema, Sha256Schema } from "./common.js";
import { GameVersionSchema } from "./knowledge.js";

export const GraphBridgeSchema = z
  .object({
    schemaVersion: SchemaVersionSchema,
    bridgeId: z.string().min(1).max(256),
    specId: z.string().min(1).max(512),
    gameVersion: GameVersionSchema,
    originalKey: z.string().min(1).max(512),
    graphNodeId: z.string().min(1).max(1024),
    graphLanguage: z.literal("rwmod"),
    path: RelativePathSchema,
    range: ByteRangeSchema,
  })
  .strict();

/**
 * 带项目快照与解析器来源的 CodeGraph 证据。旧版 GraphBridge 仍可用于
 * 交换最小字段；变更计划和 MCP 消费只接受这个带快照的完整形式。
 */
export const GraphBridgeEvidenceSchema = GraphBridgeSchema.extend({
  projectId: z.string().min(1).max(256),
  projectHash: Sha256Schema,
  symbolId: z.string().min(1).max(512),
  baselineCommit: z.string().regex(/^[a-f0-9]{40}$/u),
  patchManifestHash: Sha256Schema,
  parserVersion: z.string().min(1).max(256),
}).strict();

export type GraphBridge = z.infer<typeof GraphBridgeSchema>;
export type GraphBridgeEvidence = z.infer<typeof GraphBridgeEvidenceSchema>;
