import { dirname, resolve } from "node:path";
import {
  cleanupProjectArtifacts,
  initializeProjectConfig,
  normalizeRelativePath,
  queryProject,
  resolveEffective,
  readEffective,
  scanProject,
  scanInheritance,
  describeAssetVisual,
  diffProjectIndexes,
  getRwmodCodeGraphStatus,
  queryRwmodCodeGraph,
  readRwmodCodeGraph,
  produceGraphBridgeEvidence,
  queryWorkspaceReferences,
  queryProjectActionTiming,
  queryActionEvidence,
  queryProjectUnitActions,
  summarizeProject,
  runWithVisualActivity,
  type ProjectArtifactKind,
  type ProjectReferenceKind,
} from "@rwmod/core";
import { DiagnosticSchema } from "@rwmod/schema";
import {
  CliUsageError,
  assertNoUnknownOptions,
  integerOption,
  numberOption,
  option,
  optionValues,
  type ParsedArguments,
} from "./args.js";
import { readJson } from "./io.js";
import { runVisualProjectCommand } from "./visual.js";

function projectLocation(arguments_: ParsedArguments): string {
  return resolve(option(arguments_, "project") ?? process.cwd());
}

function rootPath(input: string): string {
  if (input.replaceAll("\\", "/").split("/").includes("..")) {
    throw new CliUsageError("项目内路径不能包含 .. 片段");
  }
  return normalizeRelativePath(input);
}

async function workspaceConfigPaths(
  workspacePath: string,
  selectedIds: readonly string[],
): Promise<readonly string[]> {
  const absolute = resolve(workspacePath);
  const input = await readJson(absolute);
  if (typeof input !== "object" || input === null || Array.isArray(input)) {
    throw new CliUsageError("workspace 配置必须是对象");
  }
  const projects = (input as Readonly<Record<string, unknown>>)["projects"];
  if (!Array.isArray(projects)) throw new CliUsageError("workspace 配置缺少 projects 数组");
  const selected = new Set(selectedIds);
  return projects.flatMap((item) => {
    if (typeof item !== "object" || item === null || Array.isArray(item)) return [];
    const record = item as Readonly<Record<string, unknown>>;
    if (selected.size > 0 && (typeof record["projectId"] !== "string" || !selected.has(record["projectId"]))) return [];
    return typeof record["configPath"] === "string"
      ? [resolve(dirname(absolute), record["configPath"])]
      : [];
  });
}

export async function runProjectCommand(
  subcommand: string | undefined,
  arguments_: ParsedArguments,
): Promise<unknown> {
  if (subcommand === "init") {
    assertNoUnknownOptions(arguments_, ["project", "id"]);
    return initializeProjectConfig(projectLocation(arguments_), option(arguments_, "id"));
  }

  if (subcommand === "visual") {
    return runVisualProjectCommand(arguments_);
  }
  if (subcommand === "summary") {
    assertNoUnknownOptions(arguments_, ["project"]);
    const project = projectLocation(arguments_);
    const [index, codeGraph] = await Promise.all([scanProject(project), getRwmodCodeGraphStatus(project)]);
    return { ...summarizeProject(index), configPath: index.configPath, projectRoot: dirname(index.configPath), modRoot: index.root, codeGraph };
  }

  if (subcommand === "scan") {
    assertNoUnknownOptions(arguments_, ["project"]);
    const project = projectLocation(arguments_);
    const [index, codeGraph] = await Promise.all([scanProject(project), getRwmodCodeGraphStatus(project)]);
    return {
      summary: summarizeProject(index),
      codeGraph,
      configFiles: index.configFiles.map(({ path, contentHash, size, document }) => ({
        path,
        contentHash,
        size,
        parseIssueCount: document.issues.length,
      })),
      assets: index.assets.map(({ path, contentHash, size }) => ({ path, contentHash, size })),
      symbols: index.symbols,
      references: index.references,
      diagnostics: index.diagnostics,
    };
  }

  if (subcommand === "graph-status") {
    assertNoUnknownOptions(arguments_, ["project"]);
    if (arguments_.positionals.length > 0) throw new CliUsageError("project graph-status 不接受位置参数");
    return getRwmodCodeGraphStatus(projectLocation(arguments_));
  }

  if (subcommand === "batch") {
    assertNoUnknownOptions(arguments_, ["project", "requests"], ["timings"]);
    const file = option(arguments_, "requests");
    if (!file || arguments_.positionals.length) throw new CliUsageError("project batch 需要 --requests <JSON 数组文件>");
    const { BatchRequests, readProjectBatch } = await import("@rwmod/mcp");
    let input: unknown;
    if (file === "-") {
      if (process.stdin.isTTY) throw new CliUsageError("--requests - 需要从管道读取 JSON");
      const parts: Buffer[] = [];
      let bytes = 0;
      for await (const chunk of process.stdin) {
        const part = Buffer.from(chunk);
        bytes += part.length;
        if (bytes > 1024 * 1024) throw new CliUsageError("批量输入超过 1 MiB");
        parts.push(part);
      }
      try { input = JSON.parse(Buffer.concat(parts).toString("utf8").replace(/^\uFEFF/u, "")); }
      catch { throw new CliUsageError("标准输入需要有效的 JSON 数组"); }
    } else input = await readJson(resolve(file));
    const parsed = BatchRequests.safeParse(input);
    if (!parsed.success) throw new CliUsageError(parsed.error.message);
    return readProjectBatch(projectLocation(arguments_), parsed.data, undefined, undefined, arguments_.flags.has("timings"));
  }

  if (subcommand === "graph-query") {
    assertNoUnknownOptions(arguments_, ["project", "query", "kind", "limit"]);
    if (arguments_.positionals.length > 1) throw new CliUsageError("project graph-query 最多接受一个查询位置参数");
    const query = option(arguments_, "query") ?? arguments_.positionals[0];
    if (query === undefined) throw new CliUsageError("project graph-query 必须提供查询文本或 --query");
    const kind = option(arguments_, "kind");
    return queryRwmodCodeGraph(projectLocation(arguments_), query, {
      limit: integerOption(arguments_, "limit", 10, { min: 1, max: 50 }),
      ...(kind === undefined ? {} : { kind }),
    });
  }

  if (subcommand === "graph-bridge") {
    assertNoUnknownOptions(arguments_, ["project", "query", "kind", "limit", "spec-id", "original-key"]);
    if (arguments_.positionals.length > 1) throw new CliUsageError("project graph-bridge 最多接受一个查询位置参数");
    const query = option(arguments_, "query") ?? arguments_.positionals[0];
    if (query === undefined) throw new CliUsageError("project graph-bridge 必须提供查询文本或 --query");
    const kind = option(arguments_, "kind");
    const specId = option(arguments_, "spec-id");
    const originalKey = option(arguments_, "original-key");
    return produceGraphBridgeEvidence(projectLocation(arguments_), query, {
      limit: integerOption(arguments_, "limit", 10, { min: 1, max: 50 }),
      ...(kind === undefined ? {} : { kind }),
      ...(specId === undefined ? {} : { specId }),
      ...(originalKey === undefined ? {} : { originalKey }),
    });
  }

  if (subcommand === "graph-read") {
    assertNoUnknownOptions(arguments_, ["project", "name", "file", "offset", "limit"]);
    if (arguments_.positionals.length > 1) throw new CliUsageError("project graph-read 最多接受一个节点名称位置参数");
    const name = option(arguments_, "name") ?? arguments_.positionals[0];
    const file = option(arguments_, "file");
    if (name === undefined && file === undefined) throw new CliUsageError("project graph-read 必须提供节点名称或 --file");
    return readRwmodCodeGraph(projectLocation(arguments_), {
      ...(name === undefined ? {} : { name }),
      ...(file === undefined ? {} : { file: rootPath(file) }),
      offset: integerOption(arguments_, "offset", 1, { min: 1, max: 2_147_483_647 }),
      limit: integerOption(arguments_, "limit", 200, { min: 1, max: 2_000 }),
    });
  }

  if (subcommand === "diff") {
    assertNoUnknownOptions(arguments_, ["project", "before"]);
    const before = option(arguments_, "before");
    if (before === undefined) throw new CliUsageError("project diff 必须提供 --before 项目路径");
    const [beforeIndex, afterIndex] = await Promise.all([
      scanProject(resolve(before)),
      scanProject(projectLocation(arguments_)),
    ]);
    return diffProjectIndexes(beforeIndex, afterIndex);
  }

  if (subcommand === "clean-artifacts") {
    assertNoUnknownOptions(arguments_, ["project", "kind"], ["dry-run"]);
    if (arguments_.positionals.length > 0) throw new CliUsageError("project clean-artifacts 不接受位置参数");
    const values = optionValues(arguments_, "kind");
    const kinds = values.flatMap((value) => value.split(",").map((item) => item.trim()).filter(Boolean));
    return cleanupProjectArtifacts(projectLocation(arguments_), {
      dryRun: arguments_.flags.has("dry-run"),
      ...(values.length === 0 ? {} : { kinds: kinds as ProjectArtifactKind[] }),
    });
  }

  if (subcommand === "diagnose") {
    assertNoUnknownOptions(arguments_, ["project", "path", "severity", "category", "code", "engine-fatal", "limit", "offset"], ["summary"]);
    const path = option(arguments_, "path");
    const severity = option(arguments_, "severity");
    const category = option(arguments_, "category");
    const code = option(arguments_, "code");
    const engineFatal = option(arguments_, "engine-fatal");
    if (severity !== undefined && !DiagnosticSchema.shape.severity.options.includes(severity as never)) throw new CliUsageError(`--severity 必须为 ${DiagnosticSchema.shape.severity.options.join("、")}`);
    if (category !== undefined && !DiagnosticSchema.shape.category.options.includes(category as never)) throw new CliUsageError(`--category 必须为 ${DiagnosticSchema.shape.category.options.join("、")}`);
    if (engineFatal !== undefined && !["true", "false"].includes(engineFatal)) throw new CliUsageError("--engine-fatal 必须为 true 或 false");
    const index = await scanProject(projectLocation(arguments_));
    return queryProject(index, {
      kind: arguments_.flags.has("summary") ? "diagnosticSummary" : "diagnostics",
      ...(path === undefined ? {} : { path: rootPath(path) }),
      ...(severity === undefined ? {} : { severity: DiagnosticSchema.shape.severity.parse(severity) }),
      ...(category === undefined ? {} : { category: DiagnosticSchema.shape.category.parse(category) }),
      ...(code === undefined ? {} : { code }),
      ...(engineFatal === undefined ? {} : { engineFatal: engineFatal === "true" }),
      limit: integerOption(arguments_, "limit", 10, { min: 1, max: 50 }),
      offset: integerOption(arguments_, "offset", 0, { min: 0, max: 2_147_483_647 }),
    });
  }

  if (subcommand === "refs") {
    assertNoUnknownOptions(arguments_, ["project", "symbol-id", "direction", "path", "target", "kind", "limit", "offset"], ["include-external"]);
    const index = await scanProject(projectLocation(arguments_));
    const symbolId = option(arguments_, "symbol-id");
    const direction = option(arguments_, "direction") ?? "both";
    if (!["incoming", "outgoing", "both"].includes(direction)) {
      throw new CliUsageError("--direction 必须是 incoming、outgoing 或 both");
    }
    const path = option(arguments_, "path");
    const target = option(arguments_, "target");
    const kind = option(arguments_, "kind");
    const includeExternal = arguments_.flags.has("include-external");
    return queryProject(index, {
      kind: "references",
      ...(symbolId === undefined ? {} : { symbolId }),
      direction: direction as "incoming" | "outgoing" | "both",
      ...(path === undefined ? {} : { path: rootPath(path) }),
      ...(target === undefined ? {} : { target }),
      ...(kind === undefined ? {} : { referenceKind: kind as ProjectReferenceKind }),
      includeExternal,
      limit: integerOption(arguments_, "limit", 10, { min: 1, max: 50 }),
      offset: integerOption(arguments_, "offset", 0, { min: 0, max: 2_147_483_647 }),
    });
  }

  if (subcommand === "external-refs") {
    assertNoUnknownOptions(arguments_, ["project", "workspace", "workspace-project", "target", "kind", "status", "limit", "offset"]);
    const sourcePath = projectLocation(arguments_);
    const sourceIndex = await scanProject(sourcePath);
    const workspace = option(arguments_, "workspace");
    const selectedIds = optionValues(arguments_, "workspace-project");
    const paths = workspace === undefined
      ? []
      : await workspaceConfigPaths(workspace, selectedIds);
    const uniquePaths = [...new Set([sourcePath, ...paths].map((path) => resolve(path)))];
    const indexes = await Promise.all(uniquePaths.map((path) =>
      path.toLocaleLowerCase("en") === resolve(sourcePath).toLocaleLowerCase("en")
        ? Promise.resolve(sourceIndex)
        : scanProject(path)));
    const kind = option(arguments_, "kind");
    const status = option(arguments_, "status");
    const target = option(arguments_, "target");
    return queryWorkspaceReferences(indexes, {
      sourceProjectId: sourceIndex.config.projectId,
      ...(target === undefined ? {} : { target }),
      ...(kind === undefined ? {} : { referenceKind: kind as ProjectReferenceKind }),
      ...(status === undefined ? {} : { status: status as "resolved" | "ambiguous" | "unresolved" | "engine" }),
      limit: integerOption(arguments_, "limit", 50, { min: 1, max: 1_000 }),
      offset: integerOption(arguments_, "offset", 0, { min: 0, max: 2_147_483_647 }),
    });
  }

  if (subcommand === "assets") {
    assertNoUnknownOptions(arguments_, ["project", "prefix", "query", "limit", "offset"], ["visual", "duplicates"]);
    const index = await scanProject(projectLocation(arguments_));
    const pathPrefix = option(arguments_, "prefix");
    const query = option(arguments_, "query");
    const read = () => queryProject(index, {
      kind: arguments_.flags.has("duplicates") ? "duplicateAssets" : "assets",
      ...(pathPrefix === undefined ? {} : { pathPrefix: rootPath(pathPrefix) }),
      ...(query === undefined ? {} : { query }),
      includeVisual: arguments_.flags.has("visual"),
      limit: integerOption(arguments_, "limit", 10, { min: 1, max: 50 }),
      offset: integerOption(arguments_, "offset", 0, { min: 0, max: 2_147_483_647 }),
    });
    return arguments_.flags.has("visual")
      ? runWithVisualActivity(index.root, { operation: "assets", kind: "scan" }, read, { editIntent: false })
      : read();
  }

function compactAssetVisualDescription(description: ReturnType<typeof describeAssetVisual>) {
  const roundDisplay = (v: number) => Math.round(v * 10_000) / 10_000;
  const presentNum = (field: { readonly raw: string | null; readonly value: number | null }) =>
    field.raw !== null || field.value !== null
      ? { raw: field.raw, value: field.value === null ? null : roundDisplay(field.value) }
      : undefined;
  const presentStr = (field: { readonly raw: string | null }) =>
    field.raw !== null ? field : undefined;
  const nonEmptyRecord = (entries: Readonly<Record<string, unknown>>): Record<string, unknown> | undefined => {
    const out: Record<string, unknown> = {};
    for (const [key, val] of Object.entries(entries)) {
      if (val !== undefined) out[key] = val;
    }
    return Object.keys(out).length > 0 ? out : undefined;
  };
  const noteFreq = new Map<string, number>();
  for (const ref of description.references) {
    for (const note of new Set(ref.notes)) {
      noteFreq.set(note, (noteFreq.get(note) ?? 0) + 1);
    }
  }
  const sharedNoteSet = new Set(
    [...noteFreq.entries()].filter(([, count]) => count >= 2).map(([note]) => note),
  );
  const sharedNotes = [...sharedNoteSet];
  return {
    ...description,
    ...(sharedNotes.length > 0 ? { sharedNotes } : {}),
    references: description.references.map((ref) => {
      const animation = nonEmptyRecord({
        frameStart: presentNum(ref.animation.frameStart),
        frameEnd: presentNum(ref.animation.frameEnd),
        frameSpeed: presentNum(ref.animation.frameSpeed),
        looping: presentStr(ref.animation.looping),
        pingPong: presentStr(ref.animation.pingPong),
      });
      const effect = nonEmptyRecord({
        scaleFrom: presentNum(ref.effect.scaleFrom),
        scaleTo: presentNum(ref.effect.scaleTo),
        life: presentNum(ref.effect.life),
        fadeInTime: presentNum(ref.effect.fadeInTime),
        fadeOut: presentStr(ref.effect.fadeOut),
        attachedToUnit: presentStr(ref.effect.attachedToUnit),
        liveAfterAttachedDies: presentStr(ref.effect.liveAfterAttachedDies),
        drawUnderUnits: presentStr(ref.effect.drawUnderUnits),
        createWhenOverLand: presentStr(ref.effect.createWhenOverLand),
        createWhenOverLiquid: presentStr(ref.effect.createWhenOverLiquid),
      });
      const optionalProps = nonEmptyRecord({
        totalFrames: presentNum(ref.totalFrames),
        frameWidth: ref.frameWidth.raw !== null ? presentNum(ref.frameWidth) : undefined,
        frameHeight: ref.frameHeight.raw !== null ? presentNum(ref.frameHeight) : undefined,
        scaleImagesTo: presentNum(ref.scaleImagesTo),
        imageScale: presentNum(ref.imageScale),
        scaleTurretImagesTo: presentNum(ref.scaleTurretImagesTo),
        turretImageScale: presentNum(ref.turretImageScale),
        imageScaleX: presentNum(ref.imageScaleX),
        imageScaleY: presentNum(ref.imageScaleY),
        drawSize: presentNum(ref.drawSize),
        coreGlobalScale: presentNum(ref.coreGlobalScale),
        radius: presentNum(ref.radius),
        animation,
        effect,
      });
      const localNotes = ref.notes.filter((note) => !sharedNoteSet.has(note));
      return {
        path: ref.path,
        section: ref.section,
        symbolKind: ref.symbolKind,
        symbolName: ref.symbolName,
        propertyKey: ref.propertyKey,
        usage: ref.usage,
        ...(optionalProps ?? {}),
        ...(ref.effectiveGlobalScale !== null && ref.effectiveGlobalScale !== description.globalScale
          ? { effectiveGlobalScale: roundDisplay(ref.effectiveGlobalScale) }
          : {}),
        frame: ref.frame,
        display: ref.display,
        ...(ref.displayEnd === null ? {} : { displayEnd: ref.displayEnd }),
        ...(ref.runtimeRadiusPx === null ? {} : { runtimeRadiusPx: ref.runtimeRadiusPx }),
        ...(ref.radiusTiles === null ? {} : { radiusTiles: ref.radiusTiles }),
        ...(localNotes.length === 0 ? {} : { notes: localNotes }),
      };
    }),
  };
}

function compactEffectiveResult(result: ReturnType<typeof resolveEffective>, options: { readonly sectionsOnly: boolean; readonly full: boolean }) {
  if (options.sectionsOnly) {
    const counts = new Map<string, number>();
    for (const property of result.properties) {
      counts.set(property.section, (counts.get(property.section) ?? 0) + 1);
    }
    const orderIndex = new Map(result.inheritanceOrder.map((p, idx) => [p, idx]));
    return {
      path: result.path,
      loadable: result.loadable,
      inheritanceOrder: result.inheritanceOrder,
      sectionCount: result.sections.length,
      propertyCount: result.properties.length,
      sections: result.sections.map((section) => {
        const sourceIndex = orderIndex.get(section.path);
        return {
          name: section.name,
          ...(sourceIndex !== undefined ? { sourceIndex } : { path: section.path }),
          propertyCount: counts.get(section.name) ?? 0,
        };
      }),
      diagnostics: result.diagnostics,
    };
  }
  if (options.full) return result;
  return {
    ...result,
    properties: result.properties.map((property) => ({
      section: property.section,
      key: property.key,
      value: property.value,
      ...(property.rawValue !== property.value ? { rawValue: property.rawValue } : {}),
      sourcePath: property.sourcePath,
      ...(property.sourceSection !== property.section ? { sourceSection: property.sourceSection } : {}),
      ...(property.sourceKey !== property.key ? { sourceKey: property.sourceKey } : {}),
      range: property.range,
      ...(property.overridden.length > 0 ? { overridden: property.overridden } : {}),
    })),
  };
}

function compactTimingResult(result: ReturnType<typeof queryProjectActionTiming>) {
  const referencedValues = new Map<number, Set<string>>();
  const compactItems = result.timing.items.map((item) => {
    const compactDefaults: Record<string, unknown> = {};
    for (const [k, def] of Object.entries(item.defaults)) {
      const rec = def as unknown as Record<string, unknown>;
      const next: Record<string, unknown> = {};
      for (const [fk, fv] of Object.entries(rec)) {
        if ((fk === "source" || fk === "updateSource") && fv === null) continue;
        next[fk] = fv;
      }
      if (typeof rec["source"] === "number" && typeof rec["value"] === "string") {
        const s = referencedValues.get(rec["source"]) ?? new Set<string>();
        s.add(rec["value"]);
        referencedValues.set(rec["source"], s);
      }
      compactDefaults[k] = next;
    }
    const compactActions = item.actions.map((act) => {
      for (const field of Object.values(act.fields)) {
        const f = field as unknown as Record<string, unknown>;
        if (typeof f["source"] === "number" && typeof f["value"] === "string") {
          const s = referencedValues.get(f["source"]) ?? new Set<string>();
          s.add(f["value"]);
          referencedValues.set(f["source"], s);
        }
      }
      const chk = act.check;
      const isDefaultCheck = chk.origin === "engineDefault" && chk.scope === "unitDefault" && chk.conditionLiteral === null && chk.source === null;
      return {
        actionId: act.actionId,
        stableId: act.stableId,
        section: act.section,
        check: isDefaultCheck ? { intervalTicks: chk.intervalTicks, value: chk.value } : chk,
        fields: act.fields,
        ...(act.gates.length > 0 ? { gates: act.gates } : {}),
      };
    });
    return {
      path: item.path,
      name: item.name,
      symbolId: item.symbolId,
      defaults: compactDefaults,
      actions: compactActions,
    };
  });
  const compactSources = result.timing.sources.map((src, idx) => {
    const vals = referencedValues.get(idx);
    if (vals !== undefined && vals.size === 1 && vals.has(src.rawValue)) {
      const { rawValue: _dup, ...rest } = src;
      return rest;
    }
    return src;
  });
  return {
    ...result,
    timing: {
      ...result.timing,
      items: compactItems,
      sources: compactSources,
    },
  };
}

function compactUnitActionsResult(
  result: ReturnType<typeof queryProjectUnitActions>,
  filters: { readonly kind?: string; readonly search?: string; readonly limit?: number; readonly offset: number },
) {
  const searchLower = filters.search?.toLocaleLowerCase("en");
  const filteredActions = result.actions.filter((item) => {
    if (filters.kind !== undefined && item.kind !== filters.kind) return false;
    if (searchLower !== undefined) {
      const hay = `${item.actionId}\0${item.section}\0${item.title ?? ""}\0${item.description ?? ""}\0${item.productionTarget ?? ""}`.toLocaleLowerCase("en");
      if (!hay.includes(searchLower)) return false;
    }
    return true;
  });
  const totalActions = filteredActions.length;
  const pagedActions = filters.limit === undefined
    ? filteredActions.slice(filters.offset)
    : filteredActions.slice(filters.offset, filters.offset + filters.limit);
  const hasMore = filters.offset + pagedActions.length < totalActions;
  const compactActions = pagedActions.map((item) => {
    const out: Record<string, unknown> = {
      actionId: item.actionId,
      stableId: item.stableId,
      kind: item.kind,
      hidden: item.hidden,
      section: item.section,
      ...(item.title !== null ? { title: item.title } : {}),
      ...(item.description !== null ? { description: item.description } : {}),
      ...(item.price !== null ? { price: item.price } : {}),
      ...(item.productionTarget !== null ? { productionTarget: item.productionTarget } : {}),
      ...(item.productionTargets.length > 1 ? { productionTargets: item.productionTargets } : {}),
      ...(item.visibleCondition !== null ? { visibleCondition: item.visibleCondition, visibility: item.visibility } : {}),
      ...(item.lockedCondition !== null ? { lockedCondition: item.lockedCondition, lock: item.lock } : {}),
      sourcePath: item.sourcePath,
      ...(item.sourcePaths.length > 1 || item.sourcePaths[0] !== item.sourcePath ? { sourcePaths: item.sourcePaths } : {}),
      inherited: item.inherited,
      ...(item.evidence === undefined ? {} : { evidence: item.evidence }),
    };
    return out;
  });
  return {
    ...result,
    totalActions,
    actionCount: compactActions.length,
    ...(filters.offset > 0 || filters.limit !== undefined ? { offset: filters.offset, hasMore } : {}),
    actions: compactActions,
  };
}

  if (subcommand === "asset-visual") {
    assertNoUnknownOptions(arguments_, ["project", "path", "tile-size", "global-scale", "max-references"], ["full"]);
    const path = option(arguments_, "path") ?? arguments_.positionals[0];
    if (path === undefined) throw new CliUsageError("project asset-visual 必须提供素材路径或 --path");
    const index = await scanProject(projectLocation(arguments_));
    return runWithVisualActivity(index.root, { operation: "asset-visual", path }, () => {
      const result = describeAssetVisual(index, rootPath(path), {
        tileSizePx: numberOption(arguments_, "tile-size", 20, { min: 0.1, max: 1000 }),
        globalScale: numberOption(arguments_, "global-scale", 1, { min: 0.01, max: 100 }),
        maxReferences: integerOption(arguments_, "max-references", 20, { min: 1, max: 1000 }),
      });
      return arguments_.flags.has("full") ? result : compactAssetVisualDescription(result);
    }, { editIntent: false });
  }

  if (subcommand === "impact") {
    assertNoUnknownOptions(arguments_, ["project", "path", "section", "key", "line", "limit", "offset"]);
    if (arguments_.positionals.length) throw new CliUsageError("project impact 不接受位置参数");
    const { ImpactRequest, readImpact } = await import("@rwmod/mcp");
    const input = ImpactRequest.safeParse({
      path: option(arguments_, "path"), section: option(arguments_, "section"), key: option(arguments_, "key"),
      ...(option(arguments_, "line") !== undefined && { line: integerOption(arguments_, "line", 1, { min: 1, max: 2147483647 }) }),
      limit: integerOption(arguments_, "limit", 10, { min: 1, max: 50 }),
      offset: integerOption(arguments_, "offset", 0, { min: 0, max: 2147483647 }),
    });
    if (!input.success) throw new CliUsageError(input.error.message);
    return readImpact(await scanInheritance(projectLocation(arguments_)), input.data);
  }
  if (subcommand === "effective") {
    assertNoUnknownOptions(arguments_, ["project", "path", "section"], ["sections-only", "full"]);
    const path = option(arguments_, "path") ?? arguments_.positionals[0];
    if (path === undefined) throw new CliUsageError("project effective 必须提供路径或 --path");
    const effective = await readEffective(projectLocation(arguments_), rootPath(path), option(arguments_, "section"));
    return compactEffectiveResult(effective, {
      sectionsOnly: arguments_.flags.has("sections-only"),
      full: arguments_.flags.has("full"),
    });
  }

  if (subcommand === "unit-actions") {
    const timing = arguments_.flags.has("timing");
    const resource = option(arguments_, "resource");
    const compare = arguments_.flags.has("compare-created");
    if (Number(timing) + Number(compare) + Number(resource !== undefined) > 1) throw new CliUsageError("请选择一种行动查询模式");
    assertNoUnknownOptions(
      arguments_,
      ["project", "path", "name", "unit-name", "symbol-id", "action", "limit", "offset", ...(timing || compare || resource !== undefined ? ["resource"] : ["kind", "search"])],
      ["timing", "full", "compare-created"],
    );
    const paths = optionValues(arguments_, "path").map(rootPath);
    const unitName = option(arguments_, "unit-name") ?? option(arguments_, "name");
    const symbolId = option(arguments_, "symbol-id");
    const positional = arguments_.positionals[0];
    const action = option(arguments_, "action");
    const kind = option(arguments_, "kind");
    const search = option(arguments_, "search");
    if (kind !== undefined && !["action", "hiddenAction", "build"].includes(kind)) {
      throw new CliUsageError("--kind 必须是 action、hiddenAction 或 build");
    }
    if (arguments_.positionals.length > 1 || !timing && paths.length > 1 ||
        Number(paths.length > 0) + Number(unitName !== undefined) + Number(symbolId !== undefined) + Number(positional !== undefined) > 1) {
      throw new CliUsageError("project unit-actions 只能提供一种单位选择器；批量 --path 需要 --timing");
    }
    if (!timing && paths.length === 0 && unitName === undefined && symbolId === undefined && positional === undefined) {
      throw new CliUsageError("project unit-actions 必须提供单位路径、名称或 symbol ID");
    }
    const hasLimit = option(arguments_, "limit") !== undefined;
    const paging = timing ? {
      limit: integerOption(arguments_, "limit", 10, { min: 1, max: 50 }),
      offset: integerOption(arguments_, "offset", 0, { min: 0, max: 2_147_483_647 }),
    } : {};
    const index = await scanProject(projectLocation(arguments_));
    const positionalPath = positional === undefined ? undefined : rootPath(positional);
    const selector = paths[0] !== undefined ? { path: paths[0] }
      : unitName !== undefined ? { unitName }
      : symbolId !== undefined ? { symbolId }
      : positional !== undefined ? (index.configFiles.some((file) => file.path.toLocaleLowerCase("en") === positionalPath?.toLocaleLowerCase("en"))
        ? { path: positionalPath! } : { unitName: positional }) : {};
    const detail = action === undefined ? {} : { action };
    if (compare || resource !== undefined) {
      const { rows, ...info } = queryActionEvidence(index, { ...selector, ...detail }, resource);
      const offset = integerOption(arguments_, "offset", 0, { min: 0, max: 2147483647 });
      const limit = integerOption(arguments_, "limit", 10, { min: 1, max: 200 });
      return { ...info, projectHash: index.projectHash, total: rows.length, offset, limit, items: rows.slice(offset, offset + limit) };
    }
    if (!timing) {
      const result = queryProjectUnitActions(index, { ...selector, ...detail });
      return compactUnitActionsResult(result, {
        ...(kind === undefined ? {} : { kind }),
        ...(search === undefined ? {} : { search }),
        ...(hasLimit ? { limit: integerOption(arguments_, "limit", 20, { min: 1, max: 200 }) } : {}),
        offset: integerOption(arguments_, "offset", 0, { min: 0, max: 2_147_483_647 }),
      });
    }
    const timingResult = queryProjectActionTiming(index, { ...(paths.length > 1 ? { paths } : selector), ...detail, ...paging });
    return arguments_.flags.has("full") ? timingResult : compactTimingResult(timingResult);
  }

  throw new CliUsageError("project 子命令必须是 summary、batch、scan、graph-status、graph-query、graph-bridge、graph-read、diff、clean-artifacts、diagnose、refs、external-refs、assets、asset-visual、visual、effective、impact 或 unit-actions");
}
