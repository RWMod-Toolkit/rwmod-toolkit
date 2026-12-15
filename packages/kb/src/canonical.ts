import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  ConflictRecordSchema,
  EvidenceRecordSchema,
  FactRecordSchema,
  ReviewDecisionSchema,
  SCHEMA_VERSION,
  SourceRecordSchema,
  canonicalJson,
  sha256,
  type JsonValue,
} from "@rwmod/schema";
import type { KnowledgeSnapshot } from "./pipeline.js";
import type { IgnoredRecord, RejectionRecord } from "./types.js";

const JSONL_FILES = [
  "sources.jsonl",
  "facts.jsonl",
  "evidence.jsonl",
  "conflicts.jsonl",
  "reviews.jsonl",
  "rejections.jsonl",
  "ignored.jsonl",
] as const;

function asJsonValue(value: unknown): JsonValue {
  return JSON.parse(JSON.stringify(value)) as JsonValue;
}

function jsonLines(records: readonly unknown[]): string {
  return records.map((record) => canonicalJson(asJsonValue(record))).join("\n") + (records.length > 0 ? "\n" : "");
}

async function atomicWrite(path: string, content: string | Uint8Array): Promise<void> {
  const temporary = `${path}.tmp`;
  await writeFile(temporary, content);
  await rm(path, { force: true });
  await rename(temporary, path);
}

function routeSlug(section: string): string {
  const ascii = section.normalize("NFKC").replace(/[^A-Za-z0-9_.-]+/gu, "-").replace(/^-+|-+$/gu, "");
  return ascii.length > 0 ? ascii.toLocaleLowerCase("en") : `section-${sha256(section).slice(0, 12)}`;
}

async function writeRoutes(snapshot: KnowledgeSnapshot, directory: string): Promise<readonly string[]> {
  const routesDirectory = join(directory, "routes");
  await rm(routesDirectory, { recursive: true, force: true });
  await mkdir(routesDirectory, { recursive: true });
  const grouped = new Map<string, typeof snapshot.facts>();
  for (const fact of snapshot.facts) {
    const section = fact.sectionPatterns[0] ?? "global";
    grouped.set(section, [...(grouped.get(section) ?? []), fact]);
  }
  const routeFiles: string[] = [];
  for (const section of [...grouped.keys()].sort((left, right) => left.localeCompare(right, "en"))) {
    const facts = [...(grouped.get(section) ?? [])].sort((left, right) => left.specId.localeCompare(right.specId, "en"));
    const filename = `${routeSlug(section)}.md`;
    const lines = [`# ${section}`, "", `规范版本：${SCHEMA_VERSION}`, ""];
    for (const fact of facts) {
      lines.push(`## ${fact.originalIdentifier}`, "");
      lines.push(`- specId：\`${fact.specId}\``);
      lines.push(`- 状态：\`${fact.status}\``);
      lines.push(`- 类型：\`${fact.valueType}\``);
      if (fact.aliases.zh.length > 0) lines.push(`- 中文别名：${fact.aliases.zh.join("、")}`);
      lines.push(`- 来源：${fact.sourceIds.map((id) => `\`${id}\``).join("、")}`);
      lines.push("", fact.semantics.description, "");
      if (fact.status !== "confirmed") {
        lines.push("> 此条目尚未满足 confirmed 门禁，不得自动驱动修改。", "");
      }
    }
    await atomicWrite(join(routesDirectory, filename), `${lines.join("\n")}\n`);
    routeFiles.push(`routes/${filename}`);
  }
  const indexLines = [
    "# RWMod 规范路由",
    "",
    `规范版本：${SCHEMA_VERSION}`,
    "",
    ...[...grouped.keys()]
      .sort((left, right) => left.localeCompare(right, "en"))
      .map((section) => `- [${section}](./${routeSlug(section)}.md)`),
    "",
  ];
  await atomicWrite(join(routesDirectory, "README.md"), indexLines.join("\n"));
  routeFiles.push("routes/README.md");
  return routeFiles.sort();
}

export interface WriteCanonicalOptions {
  readonly publication?: boolean;
  readonly generateRoutes?: boolean;
}

export async function writeCanonicalSnapshot(
  snapshot: KnowledgeSnapshot,
  directory: string,
  options: WriteCanonicalOptions = {},
): Promise<void> {
  if (options.publication === true) {
    const local = snapshot.sources.filter((source) => source.redistribution === "localOnly");
    if (local.length > 0) {
      throw new Error(`发布产物不能包含 localOnly 来源：${local.map((source) => source.sourceId).join(", ")}`);
    }
  }
  await mkdir(directory, { recursive: true });
  const records: Readonly<Record<(typeof JSONL_FILES)[number], readonly unknown[]>> = {
    "sources.jsonl": snapshot.sources,
    "facts.jsonl": snapshot.facts,
    "evidence.jsonl": snapshot.evidence,
    "conflicts.jsonl": snapshot.conflicts,
    "reviews.jsonl": snapshot.reviews,
    "rejections.jsonl": snapshot.rejections,
    "ignored.jsonl": snapshot.ignored,
  };
  const checksums: Record<string, JsonValue> = {};
  for (const filename of JSONL_FILES) {
    const content = jsonLines(records[filename]);
    await atomicWrite(join(directory, filename), content);
    checksums[filename] = sha256(content);
  }
  let routeFiles: readonly string[];
  if (options.generateRoutes === false) {
    await rm(join(directory, "routes"), { recursive: true, force: true });
    routeFiles = [];
  } else {
    routeFiles = await writeRoutes(snapshot, directory);
  }
  for (const routeFile of routeFiles) {
    checksums[routeFile] = sha256(await readFile(join(directory, routeFile)));
  }
  const manifest = {
    schemaVersion: SCHEMA_VERSION,
    counts: {
      sources: snapshot.sources.length,
      facts: snapshot.facts.length,
      evidence: snapshot.evidence.length,
      conflicts: snapshot.conflicts.length,
      reviews: snapshot.reviews.length,
      rejections: snapshot.rejections.length,
      ignored: snapshot.ignored.length,
    },
    checksums,
  } satisfies JsonValue;
  await atomicWrite(join(directory, "manifest.json"), `${canonicalJson(manifest)}\n`);
}

async function readJsonLines(path: string): Promise<readonly unknown[]> {
  const text = await readFile(path, "utf8");
  return text
    .split(/\r?\n/u)
    .filter((line) => line.length > 0)
    .map((line) => JSON.parse(line) as unknown);
}

export async function readCanonicalSnapshot(directory: string): Promise<KnowledgeSnapshot> {
  const [sources = [], facts = [], evidence = [], conflicts = [], reviews = [], rejections = [], ignored = []] = await Promise.all(
    JSONL_FILES.map((filename) => readJsonLines(join(directory, filename))),
  );
  return {
    sources: sources.map((record) => SourceRecordSchema.parse(record)),
    facts: facts.map((record) => FactRecordSchema.parse(record)),
    evidence: evidence.map((record) => EvidenceRecordSchema.parse(record)),
    conflicts: conflicts.map((record) => ConflictRecordSchema.parse(record)),
    reviews: reviews.map((record) => ReviewDecisionSchema.parse(record)),
    rejections: rejections as readonly RejectionRecord[],
    ignored: ignored as readonly IgnoredRecord[],
  };
}
