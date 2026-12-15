import type { Diagnostic, JsonValue } from "@rwmod/schema";
import { createDiagnostic } from "./diagnostics.js";
import { autoTriggerIntervalTicks } from "./effective.js";
import type { EffectiveProperty, EffectiveResult, IndexedAsset, ProjectReference, ProjectSymbol } from "./types.js";
import { splitTopLevelAssignments } from "./value-list.js";

const falseValue = /^(?:false|0|IGNORE|NONE)$/iu;
const nonValue = /^(?:IGNORE|NONE)$/iu;
const active = (property: EffectiveProperty | undefined): property is EffectiveProperty =>
  property !== undefined && property.value.length > 0 && !nonValue.test(property.value);
const numberValue = (property: EffectiveProperty | undefined, fallback?: number): number | undefined => {
  if (!active(property)) return fallback;
  if (!/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/u.test(property.value)) return undefined;
  const value = Number(property.value);
  return Number.isFinite(value) ? value : undefined;
};
const actionName = (section: string): string | undefined => /^(?:hiddenAction|action)_(.+)$/u.exec(section)?.[1]?.toLowerCase();
const location = (property: EffectiveProperty) => ({ section: property.section, key: property.key, path: property.sourcePath,
  sourceSection: property.sourceSection, sourceKey: property.sourceKey, range: { ...property.range } });
const sourceKey = (property: EffectiveProperty) => `${property.sourcePath}\0${property.range.startByte}`;

const staticResourceKeys = /^(?:price|streamingCost|reclaimPrice|addResources|addResourcesScaledByAIHandicaps|generation_resources|borrowResourcesWhileAlive|takeResources)$/u;
const flagKeys = new Set(["hasFlag", "hasMissingFlag", "setFlag", "unsetFlag"]);
const builtInResources = new Set(["credits", "energy", "hp", "shield", "ammo"]);
const resourceWriteKeys = /^(?:setResourcesWithLogic|addResourcesWithLogic|addResources|addResourcesScaledByAIHandicaps|generation_resources)$/u;

function resourceRows(value: string): readonly { name: string; value: string }[] {
  return splitTopLevelAssignments(value, ",|").flatMap((row) => {
    const match = /^\s*([\p{L}_][\p{L}\p{N}_.-]*)\s*[:=]\s*(.+)$/u.exec(row);
    if (match?.[1] !== undefined && match[2] !== undefined) return [{ name: match[1], value: match[2].trim() }];
    return /^\s*[+-]?\d+\s*$/u.test(row) ? [{ name: "credits", value: row.trim() }] : [];
  });
}

function tagsIn(value: string): readonly string[] {
  return value.split(",").map((tag) => tag.trim().toLowerCase()).filter((tag) => tag.length > 0 && tag !== "none" && !tag.includes("${"));
}

export function collectStaticAdvice(
  projectId: string,
  entries: Iterable<EffectiveResult>,
  assets: readonly IndexedAsset[],
  symbols: readonly ProjectSymbol[],
  references: readonly ProjectReference[],
): readonly Diagnostic[] {
  const diagnostics: Diagnostic[] = [];
  type Site = { consumerPath: string; property: EffectiveProperty };
  const report = (code: string, message: string, site: Site, details: Readonly<Record<string, JsonValue>>,
    severity: Diagnostic["severity"] = "info"): void => {
    const { consumerPath, property } = site;
    diagnostics.push(createDiagnostic({
      projectId, code, message, category: "compatibility", severity, engineFatal: false, path: property.sourcePath, range: property.range,
      details: { consumerPath, section: property.section, key: property.key, sourceSection: property.sourceSection, sourceKey: property.sourceKey, ...details },
    }));
  };
  const scopes = [...entries];
  const symbolsById = new Map(symbols.map((symbol) => [symbol.symbolId, symbol]));
  const resourceDefinitions = new Map(symbols.filter((symbol) => symbol.kind === "resource").map((symbol) => [`${symbol.path}\0${symbol.section}`, symbol]));
  const images = new Map(assets.map((asset) => [asset.path, asset.visual]));
  const referencesByEntry = new Map<string, ProjectReference[]>();
  const usedResources = new Set<string>();
  for (const reference of references) {
    if (reference.effective === false || reference.consumerPath === undefined) continue;
    if (reference.targetKind === "resource") for (const id of reference.resolvedSymbolIds) usedResources.add(id);
    if (reference.targetKind !== "resource" && reference.targetKind !== "action" && reference.kind !== "assetUse") continue;
    const local = referencesByEntry.get(reference.consumerPath) ?? [];
    local.push(reference);
    referencesByEntry.set(reference.consumerPath, local);
  }

  const unitTags = new Map<string, Set<string>>();
  const teamTags = new Set<string>();
  for (const unit of scopes) {
    const local = new Set<string>();
    for (const property of unit.properties) {
      if (property.section === "core" && property.key === "tags" || actionName(property.section) !== undefined && property.key === "temporarilyAddTags") {
        for (const tag of tagsIn(property.value)) local.add(tag);
      }
      if (actionName(property.section) !== undefined && property.key === "addGlobalTeamTags") {
        for (const tag of tagsIn(property.value)) teamTags.add(tag);
      }
    }
    unitTags.set(unit.path, local);
  }

  const dense = new Map<string, { site: Site; consumers: Set<string>; cadence: Set<number>; unitConditionCount: number }>();
  const resourceWriters = new Map<string, Map<string, Site>>();
  const missingTagSites = new Map<string, { site: Site; team: boolean; tag: string; consumers: Set<string>; inherited: boolean }>();
  const templateTagHasProducer = new Set<string>();
  const reportedUnused = new Set<string>();
  for (const unit of scopes) {
    const consumerPath = unit.path;
    const site = (property: EffectiveProperty): Site => ({ consumerPath, property });
    const properties = new Map(unit.properties.map((property) => [`${property.section}\0${property.key}`, property]));
    const get = (section: string, key: string) => properties.get(`${section}\0${key}`);
    const localRefs = referencesByEntry.get(consumerPath) ?? [];
    const attachmentPositions = new Map<string, EffectiveProperty>();
    const resourceAssignments = new Map<EffectiveProperty, ReadonlySet<string>>();
    const actionConditions: { property: EffectiveProperty; cadence: number }[] = [];
    const queueSources = unit.properties.some((candidate) => active(candidate) && (candidate.section.startsWith("canBuild_") && candidate.key === "name" ||
      candidate.section === "core" && /^canBuild_\d+_name$/u.test(candidate.key) || candidate.key === "guiBuildUnit"));
    const liveActions = new Map(unit.sections.flatMap(({ name: section }) => {
      const name = actionName(section);
      return name === undefined ? [] : [[name, section] as const];
    }));
    for (const property of unit.properties) {
      if (!active(property) || property.key.startsWith("@") || /^(?:comment_|template_)/u.test(property.section)) continue;
      const { key, value, section } = property;
      if (key === "autoTrigger" && actionName(section) !== undefined && !falseValue.test(value)) {
        const actionRate = get(section, "autoTriggerCheckRate");
        const unitRate = get("core", "autoTriggerCheckRate");
        const cadence = autoTriggerIntervalTicks(active(actionRate) ? actionRate.value : active(unitRate) ? unitRate.value : "everyFrame");
        if (cadence !== null && cadence <= 4) actionConditions.push({ property, cadence });
      }
      if (/^(?:text|description|displayText|displayDescription)(?:_|$)/iu.test(key) && !value.includes("%{")) continue;
      if (/\bself\.(?:tags|(?:has)?globalTeamTags)\b/iu.test(value)) {
        const checks = /\bself\.(tags|(?:has)?globalTeamTags)\s*\([^)]*?\bincludes\s*=\s*(['"])([^'"]+)\2/giu;
        for (const match of value.matchAll(checks)) {
          const team = match[1]?.toLowerCase() !== "tags";
          const producers = team ? teamTags : unitTags.get(consumerPath);
          const inherited = property.sourcePath !== consumerPath;
          for (const tag of tagsIn(match[3] ?? "")) {
            const id = `${sourceKey(property)}\0${section}\0${team}\0${tag}`;
            if (producers?.has(tag)) {
              if (!team && inherited) templateTagHasProducer.add(id);
              continue;
            }
            const group = missingTagSites.get(id) ?? { site: site(property), team, tag, consumers: new Set<string>(), inherited };
            group.consumers.add(consumerPath);
            if (inherited) group.inherited = true;
            missingTagSites.set(id, group);
          }
        }
      }
      if (staticResourceKeys.test(key) || key === "setResourcesWithLogic" || key === "addResourcesWithLogic") {
        const mode = key === "setResourcesWithLogic" ? "sequentialSet" : key === "addResourcesWithLogic" ? "sequentialAdd" : "lastWins";
        const repeated = new Map<string, string[]>();
        for (const row of resourceRows(value)) {
          if (flagKeys.has(row.name)) continue;
          const name = builtInResources.has(row.name) ? row.name : row.name.toLowerCase();
          const values = repeated.get(name) ?? [];
          values.push(row.value);
          repeated.set(name, values);
        }
        if (resourceWriteKeys.test(key)) resourceAssignments.set(property, new Set(repeated.keys()));
        for (const [resource, values] of repeated) {
          if (values.length < 2) continue;
          const rule = mode === "lastWins" ? "末项覆盖前项" : mode === "sequentialSet" ? "逐项求值并覆盖，后项可读到前项结果" : "逐项求值并累加";
          report("RWMOD_DUPLICATE_RESOURCE_ENTRY", `列表中的资源「${resource}」重复，原版${rule}。`, site(property), {
            resource, values, rule: mode, ...(mode === "lastWins" ? { effectiveValue: values.at(-1)! } : {}),
          });
        }
      }
      if (key === "x" && section.startsWith("attachment_")) {
        const x = numberValue(property);
        const yProperty = get(section, "y");
        const heightProperty = get(section, "height");
        const y = numberValue(yProperty);
        const height = numberValue(heightProperty, 0);
        if (x !== undefined && y !== undefined && height !== undefined) {
          const position = `${Math.fround(x)},${Math.fround(y)},${Math.fround(height)}`;
          const prior = attachmentPositions.get(position);
          if (prior === undefined) attachmentPositions.set(position, property);
          else report("RWMOD_ATTACHMENT_POSITION_DUPLICATE", `附件节 ${prior.section} 与 ${section} 使用相同位置。`, site(property), {
            position: [Math.fround(x), Math.fround(y), Math.fround(height)], other: location(prior),
            coordinates: [property, yProperty, heightProperty].filter((item): item is EffectiveProperty => item !== undefined).map(location),
          });
        }
      }
      if (key === "autoTriggerOnEvent" && /(?:^|,)\s*queuedUnitFinished\b/iu.test(value) && !queueSources) {
        report("RWMOD_QUEUE_COMPLETION_SOURCE_UNSEEN", "本单位监听 queuedUnitFinished，但有效配置未找到声明的造兵来源。", site(property), {
          scanScope: "本消费单位的有效 canBuild、guiBuildUnit；外部 builtFrom、继承自其他模组和运行态队列需另查",
        });
      }
    }
    for (const { property, cadence } of actionConditions) {
      const id = sourceKey(property);
      const group = dense.get(id) ?? { site: site(property), consumers: new Set<string>(), cadence: new Set<number>(), unitConditionCount: 0 };
      group.consumers.add(consumerPath);
      group.cadence.add(cadence);
      group.unitConditionCount = Math.max(group.unitConditionCount, actionConditions.length);
      dense.set(id, group);
    }

    const initializers = new Set<string>();
    const resetActions = new Set<string>();
    for (const [name, section] of liveActions) {
      const created = get(section, "autoTriggerOnEvent")?.value;
      const requires = get(section, "requireConditional");
      if (requires !== undefined && !/^(?:true|1|IGNORE)$/iu.test(requires.value)) continue;
      if (/(?:^|,)\s*created\s*(?:,|$)/iu.test(created ?? "")) initializers.add(name);
      if (/^(?:true|1)$/iu.test(get(section, "resetCustomTimer")?.value ?? "")) resetActions.add(name);
    }
    const initializationEdges = new Map<string, string[]>();
    for (const reference of localRefs) {
      if (reference.section === undefined || reference.propertyKey !== "alsoTriggerAction" || reference.resolvedSymbolIds.length !== 1) continue;
      const from = actionName(reference.section);
      const triggerCondition = get(reference.section, "alsoTriggerOrQueueActionConditional");
      if (from === undefined || active(triggerCondition) && !/^(?:true|1)$/iu.test(triggerCondition.value) ||
          active(get(reference.section, "alsoTriggerOrQueueActionWithTarget"))) continue;
      const targets = initializationEdges.get(from) ?? [];
      targets.push(reference.target.toLowerCase());
      initializationEdges.set(from, targets);
    }
    const reachable = [...initializers];
    for (const name of reachable) for (const target of initializationEdges.get(name) ?? []) {
      if (initializers.has(target)) continue;
      const targetSection = liveActions.get(target);
      if (targetSection === undefined) continue;
      const targetCondition = get(targetSection, "requireConditional");
      if (targetCondition !== undefined && !/^(?:true|1|IGNORE)$/iu.test(targetCondition.value)) continue;
      initializers.add(target);
      reachable.push(target);
    }
    if (![...resetActions].some((name) => initializers.has(name))) {
      for (const property of unit.properties) {
        if (/\bself\.customTimer\s*\(/iu.test(property.value)) {
          report("RWMOD_CUSTOM_TIMER_INIT_UNSEEN", "当前有效行动未发现创建后无条件重置自定义计时器的路径。", site(property), {
            scanScope: "本消费单位的 created、resetCustomTimer:true 与无条件 alsoTriggerAction",
            otherResetActions: [...resetActions],
          });
        }
      }
    }

    for (const reference of localRefs) {
      if (reference.section === undefined || reference.propertyKey === undefined) continue;
      const property = get(reference.section, reference.propertyKey);
      if (property === undefined) continue;
      if (reference.kind === "assetUse" && reference.section.startsWith("effect_") && reference.propertyKey === "image" && reference.resolvedSymbolIds.length === 1) {
        const asset = symbolsById.get(reference.resolvedSymbolIds[0]!)?.path;
        const dimensions = asset === undefined ? undefined : images.get(asset);
        if (dimensions === undefined || asset === undefined) continue;
        const total = numberValue(get(reference.section, "total_frames"), 1);
        if (total === undefined || !Number.isInteger(total) || total < 1) continue;
        const width = numberValue(get(reference.section, "frame_width"), Math.floor(dimensions.width / total));
        const height = numberValue(get(reference.section, "frame_height"), dimensions.height);
        if (width === undefined || height === undefined || !Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0) continue;
        if (total === 1 && width >= dimensions.width) continue; // 原版整图模式忽略帧索引。
        const capacity = Math.floor(dimensions.width / width) * Math.floor(dimensions.height / height);
        const frame = (key: string) => get(reference.section!, key);
        for (const [key, baseKey, randomKey] of [
          ["animateFrameEnd", "animateFrameEnd", ""],
          ["animateFrameStart", "animateFrameStart", ""],
          ["animateFrameStartRandomAdd", "animateFrameStart", "animateFrameStartRandomAdd"],
          ["frameIndex", "frameIndex", ""],
          ["frameIndexRandom", "frameIndex", "frameIndexRandom"],
        ] as const) {
          const anchor = frame(key);
          if (!active(anchor)) continue;
          const base = numberValue(frame(baseKey), 0);
          const random = randomKey === "" ? 0 : numberValue(frame(randomKey), 0);
          if (base === undefined || random === undefined || !Number.isInteger(base) || !Number.isInteger(random) || random < 0) continue;
          const index = base + random;
          if (randomKey === "" ? index >= 0 && index < capacity : random === 0 || index < capacity || base >= capacity) continue;
          const bounds = capacity > 0 ? `索引范围 0…${capacity - 1}` : "无可用完整帧";
          report("RWMOD_EFFECT_FRAME_OUT_OF_BOUNDS", `Effect 帧索引 ${index} 超出自定义图集（${bounds}）。`, site(anchor), {
            image: asset, imageSource: location(property), imageSize: [dimensions.width, dimensions.height], frameSize: [width, height],
            capacity, index, totalFrames: total, scanScope: "原版自定义图集静态寻址",
          }, "warning");
        }
      }
      if (reference.targetKind === "action" && reference.propertyKey === "alsoQueueAction" && reference.resolvedSymbolIds.length === 1) {
        const target = symbolsById.get(reference.resolvedSymbolIds[0]!)?.section;
        const condition = target === undefined ? undefined : get(target, "requireConditional");
        if (condition !== undefined && /^(?:false|0)$/iu.test(condition.value)) {
          report("RWMOD_QUEUE_COMPLETION_BLOCKED", `排队行动「${reference.target}」的执行条件固定为 false，建议核对队列完成时的副作用。`, site(property), {
            target: reference.target, completionCondition: location(condition), scanScope: "有效 alsoQueueAction 与目标 requireConditional",
          });
        }
      }
      if (reference.targetKind === "resource" && resourceAssignments.get(property)?.has(reference.target.toLowerCase())) {
        for (const id of reference.resolvedSymbolIds) {
          const global = symbolsById.get(id)?.section?.startsWith("global_resource_");
          if (!global) continue;
          const target = reference.target.toLowerCase();
          const writers = resourceWriters.get(target) ?? new Map<string, Site>();
          writers.set(`${consumerPath}\0${property.section}\0${property.key}`, site(property));
          resourceWriters.set(target, writers);
        }
      }
    }
    for (const section of unit.sections) {
      const resource = /^(?:global_)?resource_(.+)$/u.exec(section.name)?.[1];
      if (resource === undefined) continue;
      const definition = resourceDefinitions.get(`${section.path}\0${section.name}`);
      if (definition === undefined || usedResources.has(definition.symbolId) || reportedUnused.has(definition.symbolId)) continue;
      const anchor = unit.properties.find((property) => property.section === section.name && !property.key.startsWith("@"));
      if (anchor === undefined) continue;
      reportedUnused.add(definition.symbolId);
      report("RWMOD_RESOURCE_USE_UNSEEN", `有效配置中未发现资源「${resource}」的引用，可复核后清理。`, site(anchor), {
        resource, scanScope: "本项目已索引的资源列表、静态绑定与 self.resource；动态和外部引用需另查",
      });
    }
  }

  const MAX_CONSUMER_SAMPLE = 10;
  const MAX_WRITER_SITES = 10;
  const MAX_SITE_CONSUMERS = 3;

  for (const [id, { site, team, tag, consumers, inherited }] of missingTagSites) {
    if (!team && inherited && templateTagHasProducer.has(id)) continue;
    const sortedConsumers = [...consumers].sort();
    const truncated = sortedConsumers.length > MAX_CONSUMER_SAMPLE;
    report("RWMOD_TAG_PRODUCER_UNSEEN", `有效配置中未找到为${team ? "队伍" : "本单位"}提供标签「${tag}」的声明。`, site, {
      tag, tagScope: team ? "team" : "unit",
      consumerCount: sortedConsumers.length,
      consumerPaths: truncated ? sortedConsumers.slice(0, MAX_CONSUMER_SAMPLE) : sortedConsumers,
      ...(truncated ? { consumersTruncated: true } : {}),
      scanScope: team ? "本项目的有效 addGlobalTeamTags" : "各消费单位的有效核心 tags 与 temporarilyAddTags",
      exclusions: "地图、依赖模组、转换来的单位和运行时传入标签需另查",
    });
  }
  for (const { site, consumers, cadence, unitConditionCount } of dense.values()) {
    const sortedConsumers = [...consumers].sort();
    const truncated = sortedConsumers.length > MAX_CONSUMER_SAMPLE;
    report("RWMOD_HIGH_FREQUENCY_AUTO_TRIGGER", `自动条件最多每 ${Math.min(...cadence)} Tick 检查一次，源位置参与 ${sortedConsumers.length} 个单位。`, site, {
      condition: site.property.value, intervalTicks: [...cadence].sort((left, right) => left - right),
      consumerCount: sortedConsumers.length,
      consumerPaths: truncated ? sortedConsumers.slice(0, MAX_CONSUMER_SAMPLE) : sortedConsumers,
      ...(truncated ? { consumersTruncated: true } : {}),
      maxDenseConditionsPerUnit: unitConditionCount,
      scanScope: "有效 autoTrigger 条件的声明检查周期；触发后冷却和真实运行负载需另测",
    });
  }
  for (const [resource, bySite] of resourceWriters) {
    if (bySite.size < 2) continue;
    const writers = [...bySite.values()];
    const grouped = new Map<string, { site: Site; consumers: Set<string> }>();
    for (const entry of writers) {
      const key = `${entry.property.sourcePath}\0${entry.property.sourceSection}\0${entry.property.sourceKey}\0${entry.property.range.startByte}`;
      const bucket = grouped.get(key) ?? { site: entry, consumers: new Set<string>() };
      bucket.consumers.add(entry.consumerPath);
      grouped.set(key, bucket);
    }
    const uniqueSites = [...grouped.values()].sort((left, right) =>
      left.site.property.sourcePath.localeCompare(right.site.property.sourcePath, "en")
      || left.site.property.range.startByte - right.site.property.range.startByte,
    );
    const overwriteCount = uniqueSites.filter(({ site }) => site.property.key === "setResourcesWithLogic").length;
    const writersTruncated = uniqueSites.length > MAX_WRITER_SITES;
    const compactWriters = uniqueSites.slice(0, MAX_WRITER_SITES).map(({ site, consumers }) => {
      const sorted = [...consumers].sort();
      return {
        ...location(site.property),
        consumerCount: sorted.length,
        ...(sorted.length === 1
          ? { consumerPath: sorted[0]! }
          : {
              sampleConsumers: sorted.slice(0, MAX_SITE_CONSUMERS),
              ...(sorted.length > MAX_SITE_CONSUMERS ? { consumersTruncated: true } : {}),
            }),
      };
    });
    report("RWMOD_GLOBAL_RESOURCE_MULTIPLE_WRITERS", `全局资源「${resource}」存在 ${uniqueSites.length} 个源写入位置（覆盖 ${writers.length} 次有效写入，其中 ${overwriteCount} 处覆盖写入）。`, uniqueSites[0]!.site, {
      resource,
      writerSiteCount: uniqueSites.length,
      effectiveWriteCount: writers.length,
      overwriteCount,
      writers: compactWriters,
      ...(writersTruncated ? { writersTruncated: true } : {}),
      scanScope: "有效 setResourcesWithLogic、addResources、addResourcesWithLogic 与 generation_resources 的全局资源目标",
    });
  }
  return diagnostics;
}
