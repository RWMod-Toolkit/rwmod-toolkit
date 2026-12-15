import { opendir, readFile, stat } from "node:fs/promises";
import { extname, join, relative } from "node:path";
import { TextDecoder } from "node:util";
import type { EvidenceRecord, FactRecord } from "@rwmod/schema";
import { rejection } from "../security.js";
import { accounting, assertAccounting, createSourceRecord } from "../source.js";
import type {
  AdapterResult,
  IgnoredRecord,
  RejectionRecord,
  SourceAdapter,
  SourceDefinition,
} from "../types.js";
import { deduplicateParsedTextEntries, parseTextEntries } from "./text-code-table.js";

const TEXT_EXTENSIONS = new Set([".md", ".txt", ".ini", ".template", ".json", ".properties"]);
const EXCLUDED_DIRECTORIES = new Set([".git", ".codegraph", "node_modules", "dist", "build"]);
const MAX_TEXT_FILE_BYTES = 16 * 1024 * 1024;
const decoder = new TextDecoder("utf-8", { fatal: true });

async function listTextFiles(path: string): Promise<readonly string[]> {
  const info = await stat(path);
  if (info.isFile()) return [path];
  const files: string[] = [];
  async function walk(directory: string): Promise<void> {
    const handle = await opendir(directory);
    const entries = [];
    for await (const entry of handle) entries.push(entry);
    entries.sort((left, right) => left.name.localeCompare(right.name, "en"));
    for (const entry of entries) {
      const absolute = join(directory, entry.name);
      if (entry.isDirectory() && !EXCLUDED_DIRECTORIES.has(entry.name.toLocaleLowerCase("en"))) {
        await walk(absolute);
      } else if (entry.isFile() && TEXT_EXTENSIONS.has(extname(entry.name).toLocaleLowerCase("en"))) {
        files.push(absolute);
      }
    }
  }
  await walk(path);
  return files.sort((left, right) => left.localeCompare(right, "en"));
}

export class TextCorpusAdapter implements SourceAdapter {
  readonly kinds = ["wiki", "tutorial", "thirdPartyReconstruction"] as const;

  async ingest(definition: SourceDefinition, contentHash: string): Promise<AdapterResult> {
    const files = await listTextFiles(definition.path);
    const facts: FactRecord[] = [];
    const evidence: EvidenceRecord[] = [];
    const rejections: RejectionRecord[] = [];
    const ignored: IgnoredRecord[] = [];
    const seenDeclarations = new Set<string>();
    let observed = 0;

    for (const path of files) {
      const info = await stat(path);
      const logicalPath = `sources/${relative(definition.path, path).replaceAll("\\", "/") || "source.txt"}`;
      if (info.size > MAX_TEXT_FILE_BYTES) {
        observed += 1;
        rejections.push(
          rejection(definition.sourceId, logicalPath, "oversized", `文件大小 ${info.size} 超过 ${MAX_TEXT_FILE_BYTES}`),
        );
        continue;
      }
      let text: string;
      try {
        text = decoder.decode(await readFile(path));
      } catch {
        observed += 1;
        rejections.push(rejection(definition.sourceId, logicalPath, "invalidEncoding", "文件不是有效 UTF-8"));
        continue;
      }
      const parsed = deduplicateParsedTextEntries(
        parseTextEntries(definition, text, logicalPath),
        seenDeclarations,
      );
      observed += parsed.observed;
      facts.push(...parsed.facts);
      evidence.push(...parsed.evidence);
      rejections.push(...parsed.rejections);
      ignored.push(...parsed.ignored);
    }

    if (files.length === 0) {
      observed += 1;
      rejections.push(rejection(definition.sourceId, "corpus", "unsupportedShape", "目录中没有受支持的文本文件"));
    }
    const source = await createSourceRecord(definition, contentHash, {
      fileCount: files.length,
      maxTextFileBytes: MAX_TEXT_FILE_BYTES,
    });
    const result: AdapterResult = {
      source,
      facts,
      evidence,
      rejections,
      ignored,
      accounting: accounting(observed, facts.length, rejections.length, ignored.length),
    };
    assertAccounting(result);
    return result;
  }
}
