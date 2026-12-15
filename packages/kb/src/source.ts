import { stat } from "node:fs/promises";
import {
  SCHEMA_VERSION,
  SourceRecordSchema,
  type JsonValue,
  type SourceRecord,
} from "@rwmod/schema";
import type { AdapterAccounting, AdapterResult, SourceDefinition } from "./types.js";

export async function createSourceRecord(
  definition: SourceDefinition,
  contentHash: string,
  metadata: Readonly<Record<string, JsonValue>> = {},
): Promise<SourceRecord> {
  const info = await stat(definition.path);
  return SourceRecordSchema.parse({
    schemaVersion: SCHEMA_VERSION,
    sourceId: definition.sourceId,
    kind: definition.kind,
    title: definition.title,
    location: definition.location ?? definition.path,
    contentHash,
    license: definition.license,
    redistribution: definition.redistribution,
    gameVersions: definition.gameVersions,
    trust: definition.trust,
    metadata: { ...metadata, size: info.isFile() ? info.size : 0 },
  });
}

export function assertAccounting(result: AdapterResult): void {
  const { observed, accepted, rejected, ignored } = result.accounting;
  if (
    accepted !== Math.max(result.facts.length, result.evidence.length) ||
    rejected !== result.rejections.length ||
    ignored !== result.ignored.length
  ) {
    throw new Error(`适配器 ${result.source.sourceId} 的记录数组与核算计数不一致`);
  }
  if (observed !== accepted + rejected + ignored) {
    throw new Error(
      `适配器 ${result.source.sourceId} 静默丢失条目：观察 ${observed}，接受 ${accepted}，拒绝 ${rejected}，忽略 ${ignored}`,
    );
  }
}

export function accounting(
  observed: number,
  accepted: number,
  rejected: number,
  ignored: number,
): AdapterAccounting {
  return { observed, accepted, rejected, ignored };
}
