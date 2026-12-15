import { readFile } from "node:fs/promises";
import { TextDecoder } from "node:util";
import {
  EvidenceRecordSchema,
  SCHEMA_VERSION,
  makeStableId,
  sha256,
  type EvidenceRecord,
} from "@rwmod/schema";
import { classifyUnsafeContent, rejection } from "../security.js";
import { accounting, assertAccounting, createSourceRecord } from "../source.js";
import type {
  AdapterResult,
  IgnoredRecord,
  RejectionRecord,
  SourceAdapter,
  SourceDefinition,
} from "../types.js";

const decoder = new TextDecoder("utf-8", { fatal: true });

function object(value: unknown): Readonly<Record<string, unknown>> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Readonly<Record<string, unknown>>)
    : undefined;
}

function string(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function number(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

export class EvidenceJsonlAdapter implements SourceAdapter {
  readonly kinds = ["codegraphSymbol", "localReverse"] as const;

  async ingest(definition: SourceDefinition, contentHash: string): Promise<AdapterResult> {
    let text: string;
    try {
      text = decoder.decode(await readFile(definition.path));
    } catch {
      const source = await createSourceRecord(definition, contentHash);
      const item = rejection(definition.sourceId, "file", "invalidEncoding", "证据 JSONL 不是有效 UTF-8");
      const result: AdapterResult = {
        source,
        facts: [],
        evidence: [],
        rejections: [item],
        ignored: [],
        accounting: accounting(1, 0, 1, 0),
      };
      assertAccounting(result);
      return result;
    }

    const lines = text.split(/\r\n|\n|\r/u);
    const evidence: EvidenceRecord[] = [];
    const rejections: RejectionRecord[] = [];
    const ignored: IgnoredRecord[] = [];
    lines.forEach((line, index) => {
      const locator = `line:${index + 1}`;
      if (line.trim().length === 0) {
        ignored.push({ sourceId: definition.sourceId, locator, reason: "empty" });
        return;
      }
      const unsafeReason = classifyUnsafeContent(line);
      if (unsafeReason !== undefined) {
        rejections.push(rejection(definition.sourceId, locator, unsafeReason, line));
        return;
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(line);
      } catch {
        rejections.push(rejection(definition.sourceId, locator, "unsupportedShape", line));
        return;
      }
      const record = object(parsed);
      const specId = string(record?.["specId"]);
      const buildHash = string(record?.["buildHash"]);
      const claim = string(record?.[definition.kind === "codegraphSymbol" ? "claim" : "behavior"]);
      if (record === undefined || specId === undefined || buildHash === undefined || claim === undefined) {
        rejections.push(rejection(definition.sourceId, locator, "missingIdentifier", line));
        return;
      }
      try {
        const kind = definition.kind === "codegraphSymbol" ? "symbolLocation" : "runtimeBehavior";
        const path = string(record["path"]);
        const symbol = string(record["symbol"]);
        const startByte = number(record["startByte"]);
        const endByte = number(record["endByte"]);
        const item = EvidenceRecordSchema.parse({
          schemaVersion: SCHEMA_VERSION,
          evidenceId: makeStableId("evidence", { sourceId: definition.sourceId, locator, specId, kind }),
          factId: specId,
          sourceId: definition.sourceId,
          kind,
          claim,
          supports: record["supports"] !== false,
          confidence: Math.min(1, Math.max(0, number(record["confidence"]) ?? 0.8)),
          excerpt: line,
          excerptHash: sha256(line),
          locator: {
            ...(path === undefined ? {} : { path }),
            ...(symbol === undefined ? {} : { symbol }),
            buildHash,
            ...(startByte === undefined || endByte === undefined
              ? {}
              : { range: { startByte, endByte } }),
          },
          gameVersions: definition.gameVersions,
        });
        if (kind === "symbolLocation" && (item.locator.symbol === undefined || item.locator.range === undefined)) {
          rejections.push(rejection(definition.sourceId, locator, "unsupportedShape", line));
          return;
        }
        evidence.push(item);
      } catch {
        rejections.push(rejection(definition.sourceId, locator, "unsupportedShape", line));
      }
    });
    const source = await createSourceRecord(definition, contentHash, { jsonLines: lines.length });
    const result: AdapterResult = {
      source,
      facts: [],
      evidence,
      rejections,
      ignored,
      accounting: accounting(lines.length, evidence.length, rejections.length, ignored.length),
    };
    assertAccounting(result);
    return result;
  }
}
