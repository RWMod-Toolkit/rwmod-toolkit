import { DatabaseSync } from "node:sqlite";
import { mkdir, readFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import {
  KnowledgeStore, mergeLibrary, personalPath, searchPersonal, searchRecipes, readRecipe,
  SourceDefinitionSchema,
  buildKnowledgeDatabase, rebuildOfficialKnowledgeDatabase,
  ensureOfficialKnowledgeDatabase,
  ingestSources,
  readOfficialKnowledgeSnapshot,
  readCanonicalSnapshot,
  resolveOfficialKnowledgePaths,
  writeCanonicalSnapshot,
  type SourceDefinition,
} from "@rwmod/kb";
import {
  FactRecordSchema,
  ReviewDecisionSchema,
  sha256,
  type ReviewDecision,
} from "@rwmod/schema";
import {
  CliUsageError,
  assertNoUnknownOptions,
  integerOption,
  option,
  type ParsedArguments,
} from "./args.js";
import { readJson, readRecipeMapping, writeCanonicalJson } from "./io.js";

interface SourceManifest {
  readonly sources: readonly SourceDefinition[];
  readonly reviews: readonly ReviewDecision[];
}

async function loadSourceManifest(path: string): Promise<SourceManifest> {
  const manifestPath = resolve(path);
  const input = await readJson(manifestPath);
  const object = typeof input === "object" && input !== null && !Array.isArray(input)
    ? input as Readonly<Record<string, unknown>>
    : undefined;
  const sourcesInput = Array.isArray(input) ? input : object?.["sources"];
  const reviewsInput = object?.["reviews"] ?? [];
  const reviewFilesInput = object?.["reviewFiles"] ?? [];
  const sources = SourceDefinitionSchema.array().parse(sourcesInput).map((source) => ({
    ...source,
    path: resolve(dirname(manifestPath), source.path),
  }));
  if (!Array.isArray(reviewFilesInput) || reviewFilesInput.some((item) => typeof item !== "string")) {
    throw new Error(`知识来源清单的 reviewFiles 必须是字符串数组：${manifestPath}`);
  }
  const fileReviews: unknown[] = [];
  for (const reviewFile of reviewFilesInput as readonly string[]) {
    const reviewPath = resolve(dirname(manifestPath), reviewFile);
    const text = await readFile(reviewPath, "utf8");
    for (const [index, line] of text.split(/\r?\n/u).entries()) {
      if (line.trim().length === 0) continue;
      try {
        fileReviews.push(JSON.parse(line) as unknown);
      } catch (error) {
        throw new Error(`审核 JSONL 无效：${reviewPath}:${index + 1}`, { cause: error });
      }
    }
  }
  const reviews = ReviewDecisionSchema.array().parse([
    ...(Array.isArray(reviewsInput) ? reviewsInput : [reviewsInput]),
    ...fileReviews,
  ]);
  return { sources, reviews };
}

export async function runKbCommand(
  subcommand: string | undefined,
  arguments_: ParsedArguments,
): Promise<unknown> {
  if (subcommand === "install") {
    assertNoUnknownOptions(arguments_, [], ["dry-run", "force"]);
    if (!arguments_.positionals.length) throw new CliUsageError("请提供个人知识或配方 JSON 清单");
    const path = personalPath();
    const dryRun = arguments_.flags.has("dry-run");
    if (!dryRun) await mkdir(dirname(path), { recursive: true });
    // 进程异常退出时系统直接释放锁，避免半写的 PID 文件阻塞下次安装。
    const lock = dryRun ? undefined : new DatabaseSync(path + ".lock.db");
    try {
      lock?.exec("PRAGMA busy_timeout=5000; BEGIN IMMEDIATE");
      const { data, report } = mergeLibrary(arguments_.positionals, arguments_.flags.has("force"));
      const changed = !!(report.added.length || report.updated.length);
      if (changed && !dryRun) await writeCanonicalJson(path, data);
      return { path, dryRun, written: changed && !dryRun, ...report };
    } finally { lock?.close(); }
  }
  if (subcommand === "recipes") {
    assertNoUnknownOptions(arguments_, ["limit", "offset"]);
    return searchRecipes(arguments_.positionals.join(" "),
      integerOption(arguments_, "limit", 10, { min: 1, max: 50 }),
      integerOption(arguments_, "offset", 0, { min: 0, max: 2_147_483_647 }));
  }
  if (subcommand === "recipe") {
    assertNoUnknownOptions(arguments_, ["recipe-map", "project"], ["full"]);
    if (arguments_.positionals.length !== 1) throw new CliUsageError("请提供一个配方 ID");
    const id = arguments_.positionals[0]!;
    const mapping = await readRecipeMapping(arguments_, id);
    const project = option(arguments_, "project");
    if (project !== undefined) {
      if (arguments_.flags.has("full")) throw new CliUsageError("--project 仅预览冲突，查看完整配方请单独使用 --full");
      const { previewRecipe, scanProject } = await import("@rwmod/core");
      return previewRecipe(await scanProject(project), id, mapping);
    }
    const recipe = mapping ? (await import("@rwmod/core")).mapRecipe(readRecipe(id), mapping) : readRecipe(id);
    return arguments_.flags.has("full") ? recipe : {
      ...recipe, files: recipe.files.map(({ path, content }) => ({ path, sha256: sha256(content) })),
      scenario: recipe.scenario?.name ?? null,
    };
  }
  if (subcommand === "build") {
    assertNoUnknownOptions(arguments_, ["sources", "canonical", "database"], ["publication", "no-routes"]);
    const sourceManifest = option(arguments_, "sources");
    const canonical = option(arguments_, "canonical");
    const database = option(arguments_, "database");
    const explicitPathCount = [sourceManifest, canonical, database]
      .filter((value) => value !== undefined).length;
    if (explicitPathCount !== 0 && explicitPathCount !== 3) {
      throw new CliUsageError(
        "kb build 必须同时提供 --sources、--canonical 和 --database，或全部省略以重建官方综合库",
      );
    }
    const usesOfficialDefaults = explicitPathCount === 0;
    if (usesOfficialDefaults) {
      if (arguments_.flags.has("publication") || arguments_.flags.has("no-routes")) {
        throw new CliUsageError(
          "官方综合库默认直接从超级代码表重建 SQLite；--publication 和 --no-routes 仅用于显式三路径摄取",
        );
      }
      const defaults = resolveOfficialKnowledgePaths();
      const snapshot = await rebuildOfficialKnowledgeDatabase(defaults);
      return {
        rwmodCodeTableDirectory: defaults.rwmodCodeTableDirectory,
        databasePath: defaults.databasePath,
        databaseHash: sha256(await readFile(defaults.databasePath)),
        counts: {
          sources: snapshot.sources.length,
          facts: snapshot.facts.length,
          evidence: snapshot.evidence.length,
          conflicts: snapshot.conflicts.length,
          reviews: snapshot.reviews.length,
          rejections: snapshot.rejections.length,
          ignored: snapshot.ignored.length,
        },
      };
    }
    const manifest = await loadSourceManifest(sourceManifest!);
    const canonicalDirectory = resolve(canonical!);
    const databasePath = resolve(database!);
    const snapshot = await ingestSources(manifest.sources, manifest.reviews);
    await writeCanonicalSnapshot(snapshot, canonicalDirectory, {
      publication: arguments_.flags.has("publication"),
      generateRoutes: !arguments_.flags.has("no-routes"),
    });
    await buildKnowledgeDatabase(snapshot, databasePath);
    return {
      canonicalDirectory,
      databasePath,
      databaseHash: sha256(await readFile(databasePath)),
      counts: {
        sources: snapshot.sources.length,
        facts: snapshot.facts.length,
        evidence: snapshot.evidence.length,
        conflicts: snapshot.conflicts.length,
        reviews: snapshot.reviews.length,
        rejections: snapshot.rejections.length,
        ignored: snapshot.ignored.length,
      },
    };
  }

  if (subcommand === "check") {
    assertNoUnknownOptions(arguments_, ["canonical", "database"]);
    const canonical = option(arguments_, "canonical");
    const database = option(arguments_, "database");
    const defaults = canonical === undefined ? resolveOfficialKnowledgePaths() : undefined;
    const canonicalDirectory = canonical === undefined ? undefined : resolve(canonical);
    const snapshot = canonicalDirectory === undefined
      ? await readOfficialKnowledgeSnapshot()
      : await readCanonicalSnapshot(canonicalDirectory);
    const databasePath = database === undefined && canonical === undefined
      ? await ensureOfficialKnowledgeDatabase()
      : database === undefined
        ? undefined
        : resolve(database);
    if (databasePath !== undefined) {
      using store = new KnowledgeStore(databasePath);
      store.verifySnapshot(snapshot);
    }
    return {
      valid: true,
      ...(canonicalDirectory === undefined
        ? { rwmodCodeTableDirectory: defaults!.rwmodCodeTableDirectory }
        : { canonicalDirectory }),
      ...(databasePath === undefined ? {} : { databasePath }),
      counts: {
        sources: snapshot.sources.length,
        facts: snapshot.facts.length,
        evidence: snapshot.evidence.length,
        conflicts: snapshot.conflicts.length,
        reviews: snapshot.reviews.length,
        rejections: snapshot.rejections.length,
        ignored: snapshot.ignored.length,
      },
    };
  }
  throw new CliUsageError("kb 子命令必须是 install、recipes、recipe、build 或 check");
}

export async function runSearchCommand(arguments_: ParsedArguments): Promise<unknown> {
  assertNoUnknownOptions(arguments_, ["database", "query", "status", "limit", "offset"], ["personal"]);
  const query = option(arguments_, "query") ?? arguments_.positionals.join(" ");
  if (!arguments_.flags.has("personal") && query.trim().length === 0) throw new CliUsageError("search 必须提供查询词或 --query");
  if (arguments_.flags.has("personal")) {
    if (arguments_.options.has("database") || arguments_.options.has("status"))
      throw new CliUsageError("个人笔记与规范数据库、审核状态分开查询");
    return searchPersonal(query, integerOption(arguments_, "limit", 10, { min: 1, max: 50 }),
      integerOption(arguments_, "offset", 0, { min: 0, max: 2_147_483_647 }));
  }
  const statusInput = option(arguments_, "status");
  const status = statusInput === undefined ? undefined : FactRecordSchema.shape.status.parse(statusInput);
  const database = option(arguments_, "database");
  const databasePath = database === undefined ? await ensureOfficialKnowledgeDatabase() : resolve(database);
  const store = new KnowledgeStore(databasePath);
  try {
    return store.search(query, {
      limit: integerOption(arguments_, "limit", 10, { min: 1, max: 50 }),
      offset: integerOption(arguments_, "offset", 0, { min: 0, max: 2_147_483_647 }),
      ...(status === undefined ? {} : { status }),
    });
  } finally {
    store.close();
  }
}

export async function runGetCommand(arguments_: ParsedArguments): Promise<unknown> {
  assertNoUnknownOptions(arguments_, ["database", "spec-id", "evidence-id", "fact-id", "limit", "offset"]);
  const database = option(arguments_, "database");
  const databasePath = database === undefined ? await ensureOfficialKnowledgeDatabase() : resolve(database);
  const store = new KnowledgeStore(databasePath);
  try {
    const evidenceId = option(arguments_, "evidence-id");
    const factId = option(arguments_, "fact-id");
    if (evidenceId !== undefined || factId !== undefined) {
      if (evidenceId !== undefined && factId !== undefined) {
        throw new CliUsageError("--evidence-id 与 --fact-id 只能提供一个");
      }
      return store.getEvidencePage(
        {
          ...(evidenceId === undefined ? {} : { evidenceId }),
          ...(factId === undefined ? {} : { factId }),
        },
        {
          limit: integerOption(arguments_, "limit", 10, { min: 1, max: 50 }),
          offset: integerOption(arguments_, "offset", 0, { min: 0, max: 2_147_483_647 }),
        },
      );
    }
    const specId = option(arguments_, "spec-id") ?? arguments_.positionals[0];
    if (specId === undefined) throw new CliUsageError("get 必须提供 specId、--spec-id、--fact-id 或 --evidence-id");
    const fact = store.getFact(specId);
    return { found: fact !== undefined, fact: fact ?? null };
  } finally {
    store.close();
  }
}
