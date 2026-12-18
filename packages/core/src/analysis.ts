import { existsSync } from "node:fs";
import { extname, posix } from "node:path";
import type { PropertyNode, SectionNode } from "@rwmod/parser";
import { makeStableId, type Diagnostic, type JsonValue, type ProjectConfig } from "@rwmod/schema";
import { collectStaticAdvice } from "./static-advice.js";
import { createDiagnostic } from "./diagnostics.js";
import { detectPropertyRiskDiagnostics } from "./tutorial-risks.js";
import { splitTopLevelAssignments } from "./value-list.js";
import { isLoadableEntry, resolveEffective } from "./effective.js";
import { visualMetadataJson } from "./asset-visual.js";
import { normalizeRelativePath, pathKey } from "./paths.js";
import type {
  EffectiveProperty,
  EffectiveResult,
  IndexedAsset,
  IndexedConfigFile,
  ProjectReference,
  ProjectReferenceKind,
  ProjectSymbol,
  ProjectSymbolKind,
} from "./types.js";

const ENTITY_PREFIXES: readonly [string, ProjectSymbolKind][] = [
  ["hiddenaction_", "action"],
  ["global_resource_", "resource"],
  ["projectile_", "projectile"],
  ["animation_", "animation"],
  ["resource_", "resource"],
  ["turret_", "turret"],
  ["action_", "action"],
  ["effect_", "effect"],
  ["decal_", "decal"],
  ["leg_", "leg"],
  ["arm_", "arm"],
  ["attachment_", "attachment"],
];

const BUILTIN_ASSET_VALUES = new Set(["AUTO", "NONE", "IGNORE"]);
const BUILTIN_PRICE_TYPES = new Set([
  "credits",
  "energy",
  "hp",
  "shield",
  "ammo",
  "hasFlag",
  "hasMissingFlag",
  "setFlag",
  "unsetFlag",
]);
const BOOLEAN_VALUES = new Set(["true", "false", "0", "1"]);
// 类型事实尚未入库时只检查已确认的精确键，避免按名称前缀误报。
const LOGIC_BOOLEAN_KEYS = new Set([
  "canattackflyingunits",
  "canattacklandunits",
  "canattackunderwaterunits",
  "isvisible",
]);
const STRICT_BOOLEAN_KEYS = new Set([
  "canattack",
  "canshoot",
  "drawunderallunits",
  "drawoverbody",
  "ignoremoveorders",
  "instantreuselast",
  "instantreuselast_alsochangeturretaim",
  "isbuilder",
  "lockrotation",
  "notpassivelytargetedbyotherunits",
  "redirectdamagetoparent",
  "redirectdamagetoparent_shieldonly",
  "resetrotationwhennotattacking",
  "setdrawlayeronbottom",
  "setdrawlayerontop",
  "slave",
  "switchpricewithstreamingcost",
  "teamcolorsusehue",
  "useasbuilder",
]);
const REQUIRED_ATTACK_TARGET_KEYS = [
  "canAttackFlyingUnits",
  "canAttackLandUnits",
  "canAttackUnderwaterUnits",
] as const;
const REQUIRED_UNIT_PROPERTIES = [
  ["core", "name"],
  ["core", "mass"],
  ["core", "maxHp"],
  ["core", "price"],
  ["core", "radius"],
  ["graphics", "image"],
  ["movement", "movementType"],
  ["attack", "canAttack"],
] as const;
const REQUIRED_NAMED_SECTION_PROPERTIES = [
  { prefix: "projectile_", keys: ["life"] },
  { prefix: "turret_", keys: ["x", "y"] },
  { prefix: "leg_", keys: ["x", "y"] },
  { prefix: "arm_", keys: ["x", "y"] },
  { prefix: "attachment_", keys: ["x", "y"] },
] as const;
interface EnumRule {
  readonly values: readonly string[];
  readonly caseSensitive?: boolean;
}
const ENUM_RULES = new Map<string, EnumRule>([
  ["movement\0movementtype", { values: ["NONE", "LAND", "BUILDING", "AIR", "WATER", "HOVER", "OVER_CLIFF", "OVER_CLIFF_WATER"] }],
  ["movement\0landonground", { values: ["true", "false", "onlyIdle"] }],
  ["graphics\0teamcoloringmode", { values: ["pureGreen", "hueAdd", "hueShift", "disabled"] }],
  [
    "graphics\0drawlayer",
    { values: ["experimentals", "underwater", "bottom", "ground", "ground2", "air", "top", "wreaks"], caseSensitive: true },
  ],
]);
const ANIMATION_ON_ACTIONS = new Set([
  "move",
  "attack",
  "idle",
  "underConstruction",
  "underConstructionWithLinkedBuiltTime",
  "queuedUnits",
  "repair",
  "reclaim",
  "created",
]);
const SECTION_COPY_FROM_KINDS = new Set<ProjectSymbolKind>(["turret", "leg", "arm"]);
interface NumericRangeRule {
  readonly min: number;
  readonly max?: number;
  readonly minExclusive?: boolean;
  readonly alsoAllow?: readonly number[];
}
const NUMERIC_RANGE_RULES = new Map<string, NumericRangeRule>([
  ["core\0strictlevel", { min: 0, max: 1 }],
  ["graphics\0total_frames", { min: 1 }],
  ["core\0techlevel", { min: 1, max: 3 }],
  ["core\0generation_delay", { min: 0 }],
  ["core\0maxtransportingunits", { min: 0 }],
  ["movement\0moveyaxisscaling", { min: 0, minExclusive: true }],
  ["ai\0ai_upgradepriority", { min: 0, max: 1, alsoAllow: [-1] }],
]);
const MEMORY_IDENTIFIER = /^[\p{L}_][\p{L}\p{N}_]*$/u;
const INTEGER_KEYS = new Set([
  "strictlevel",
  "total_frames",
  "maxhp",
  "mass",
  "techlevel",
  "generation_delay",
  "radius",
  "displayradius",
  "fogofwarsightrange",
  "maxtransportingunits",
]);
const NUMBER_KEYS = new Set([
  "x",
  "y",
  "buildspeed",
  "selfregenrate",
  "maxshield",
  "shieldregen",
  "energymax",
  "energyregen",
  "movespeed",
  "maxturnspeed",
  "acceleration",
  "deceleration",
  "turretsize",
  "turretturnspeed",
  "delay",
  "warmup",
  "life",
  "speed",
  "directdamage",
  "areadamage",
  "arearadius",
  "moveyaxisscaling",
  "ai_upgradepriority",
  "scaleturretimagesto",
  "resourcerate",
  "barrely",
  "size",
]);

function symbolId(kind: ProjectSymbolKind, path: string, name: string): string {
  return makeStableId("symbol", { kind, path, name });
}

function referenceId(
  kind: ProjectReferenceKind,
  path: string,
  sourceSymbolId: string,
  target: string,
  occurrence: number,
): string {
  return makeStableId("reference", { kind, path, sourceSymbolId, target, occurrence });
}

function sectionEntity(sectionName: string): { readonly kind: ProjectSymbolKind; readonly name: string } | undefined {
  const lower = sectionName.toLowerCase();
  for (const [prefix, kind] of ENTITY_PREFIXES) {
    if (lower.startsWith(prefix)) {
      return { kind, name: sectionName.slice(prefix.length) };
    }
  }
  return undefined;
}

function propertiesForSection(file: IndexedConfigFile, section: string): readonly PropertyNode[] {
  return file.document.nodes.filter(
    (node): node is PropertyNode => node.kind === "property" && node.section === section,
  );
}

function propertyMetadata(file: IndexedConfigFile, section: string): Readonly<Record<string, JsonValue>> {
  const metadata: Record<string, JsonValue> = {};
  for (const property of propertiesForSection(file, section)) {
    metadata[property.key] = property.value;
  }
  return metadata;
}

function parseMemoryDeclarations(value: string): readonly string[] {
  return value
    .split(",")
    .map((entry) => {
      const normalized = entry.trim();
      return /^([^:\s]+)\s+([^:\s]+)$/u.exec(normalized)?.[2]
        ?? /^([^:\s]+)\s*:\s*([^:\s]+)$/u.exec(normalized)?.[1]
        ?? "";
    })
    .filter((entry) => MEMORY_IDENTIFIER.test(entry));
}

function parseTags(value: string): readonly string[] {
  return value
    .split(",")
    .map((entry) => entry.trim())
    .filter((entry) => /^[\p{L}\p{N}_.-]+$/u.test(entry));
}

function tagTargets(key: string, value: string): readonly string[] {
  const targets = new Set<string>();
  if (/(?:tag|tags|tagged)$/iu.test(key) && !/percentage$/iu.test(key)) {
    for (const tag of parseTags(value)) targets.add(tag);
  }
  for (const match of value.matchAll(/\b(?:includes|withTags?|tag)\s*=\s*["']([^"']+)["']/giu)) {
    const raw = match[1];
    if (raw === undefined) continue;
    for (const tag of parseTags(raw)) targets.add(tag);
  }
  return [...targets];
}

function isProseKey(key: string): boolean {
  return /^(?:display(?:text|description|name)|text|description)(?:_|$)/iu.test(key);
}

function resourceTargets(key: string, value: string): readonly { target: string; offset: number }[] {
  const targets: { target: string; offset: number }[] = [];
  const regex = /\bself\.resource(?:\s*\(\s*type\s*=\s*["']?([\p{L}_][\p{L}\p{N}_.-]*)["']?\s*(?:,|\))|\.([\p{L}_][\p{L}\p{N}_]*))/gidu;
  for (const match of value.matchAll(regex)) {
    const target = match[1] ?? match[2];
    const range = match.indices?.[1] ?? match.indices?.[2];
    if (target !== undefined && range !== undefined) targets.push({ target, offset: range[0] });
  }
  if (!/(?:price|cost|resources?)/iu.test(key)) return targets;
  let cursor = 0;
  for (const assignment of splitTopLevelAssignments(value, ",|")) {
    const match = /^\s*([\p{L}_][\p{L}\p{N}_.-]*)\s*[:=]/du.exec(assignment);
    if (match?.[1] !== undefined && match.indices?.[1] !== undefined) targets.push({ target: match[1], offset: cursor + match.indices[1][0] });
    cursor += assignment.length + 1;
  }
  return targets;
}

function fileSymbol(file: IndexedConfigFile): ProjectSymbol {
  return {
    symbolId: symbolId("file", file.path, file.path),
    kind: "file", name: file.path, path: file.path,
    metadata: { contentHash: file.contentHash, size: file.size },
  };
}

export function buildSymbols(
  configFiles: readonly IndexedConfigFile[],
  assets: readonly IndexedAsset[],
): readonly ProjectSymbol[] {
  const symbols: ProjectSymbol[] = [];
  const tags = new Map<string, ProjectSymbol>();

  for (const file of configFiles) {
    symbols.push(fileSymbol(file));

    const sectionOccurrences = new Map<string, number>();
    const entityOccurrences = new Map<string, number>();
    for (const node of file.document.nodes) {
      if (node.kind === "section") {
        const occurrence = (sectionOccurrences.get(node.name) ?? 0) + 1;
        sectionOccurrences.set(node.name, occurrence);
        const identity = occurrence === 1 ? node.name : `${node.name}#${occurrence}`;
        symbols.push({
          symbolId: symbolId("section", file.path, identity),
          kind: "section",
          name: node.name,
          path: file.path,
          section: node.name,
          range: node.nameRange,
          metadata: propertyMetadata(file, node.name),
        });
        const entity = sectionEntity(node.name);
        if (entity !== undefined) {
          const entityKey = `${entity.kind}\0${entity.name}`;
          const entityOccurrence = (entityOccurrences.get(entityKey) ?? 0) + 1;
          entityOccurrences.set(entityKey, entityOccurrence);
          symbols.push({
            symbolId: symbolId(entity.kind, file.path, entityOccurrence === 1 ? entity.name : identity),
            kind: entity.kind,
            name: entity.name,
            path: file.path,
            section: node.name,
            range: node.nameRange,
            metadata: propertyMetadata(file, node.name),
          });
        }
      }

      if (node.kind !== "property") {
        continue;
      }
      if (node.section?.toLowerCase() === "core" && node.key.toLowerCase() === "name") {
        symbols.push({
          symbolId: symbolId("unit", file.path, node.value),
          kind: "unit",
          name: node.value,
          path: file.path,
          section: node.section,
          range: node.valueRange,
          metadata: propertyMetadata(file, node.section),
        });
      }
      const memoryKeyMatch = /^@memory\s+(.+)$/iu.exec(node.key.trim());
      if (node.key.toLowerCase() === "defineunitmemory" || memoryKeyMatch !== null) {
        const memoryNames =
          memoryKeyMatch === null
            ? parseMemoryDeclarations(node.value)
            : memoryKeyMatch[1] !== undefined && MEMORY_IDENTIFIER.test(memoryKeyMatch[1])
              ? [memoryKeyMatch[1]]
              : [];
        for (const memoryName of memoryNames) {
          symbols.push({
            symbolId: symbolId("memory", file.path, memoryName),
            kind: "memory",
            name: memoryName,
            path: file.path,
            ...(node.section === undefined ? {} : { section: node.section }),
            range: memoryKeyMatch === null ? node.valueRange : node.keyRange,
            metadata: {
              declaration: memoryKeyMatch === null ? node.value : `${memoryName}:${node.value}`,
            },
          });
        }
      }
      if (/^(?:tags|temporarilyaddtags|globallyaddtags|addglobalteamtags)$/iu.test(node.key)) {
        for (const tagName of parseTags(node.value)) {
          const key = tagName.toLowerCase();
          if (!tags.has(key)) {
            tags.set(key, {
              symbolId: symbolId("tag", file.path, tagName),
              kind: "tag",
              name: tagName,
              path: file.path,
              ...(node.section === undefined ? {} : { section: node.section }),
              range: node.valueRange,
              metadata: {},
            });
          }
        }
      }
    }
  }

  for (const asset of assets) {
    symbols.push({
      symbolId: symbolId("asset", asset.path, asset.path),
      kind: "asset",
      name: asset.path,
      path: asset.path,
      metadata: {
        contentHash: asset.contentHash,
        size: asset.size,
        ...(asset.visual === undefined ? {} : { visual: visualMetadataJson(asset.visual) }),
      },
    });
  }
  symbols.push(...tags.values());
  return symbols.sort((left, right) => left.symbolId.localeCompare(right.symbolId, "en"));
}

function scopedSymbolKey(kind: ProjectSymbolKind, path: string, name: string): string {
  return `${kind}\0${path}\0${name}`;
}

function sourceSymbol(
  symbols: ReadonlyMap<string, ProjectSymbol>,
  file: IndexedConfigFile,
  property: PropertyNode,
): ProjectSymbol {
  if (property.section !== undefined) {
    const entity = sectionEntity(property.section);
    if (entity !== undefined) {
      const found = symbols.get(scopedSymbolKey(entity.kind, file.path, property.section)) ?? symbols.get(scopedSymbolKey(entity.kind, file.path, entity.name));
      if (found !== undefined) {
        return found;
      }
    }
    const section = symbols.get(scopedSymbolKey("section", file.path, property.section));
    if (section !== undefined) {
      return section;
    }
  }
  const fileSymbol = symbols.get(scopedSymbolKey("file", file.path, file.path));
  if (fileSymbol === undefined) {
    throw new Error(`内部错误：缺少文件符号 ${file.path}`);
  }
  return fileSymbol;
}

function cleanReferenceTarget(value: string): string {
  return value
    .trim()
    .replace(/^unitref\s+/iu, "")
    .replace(/^(?:CUSTOM|CORE|SHARED):/iu, "")
    .replace(/\*\s*\d+(?:\.\d+)?(?:\s*\([^)]*\))?$/u, "")
    .trim();
}

function externalNamespace(value: string): "CORE" | "SHARED" | undefined {
  const match = /^(CORE|SHARED):/iu.exec(value.trim());
  return match?.[1]?.toUpperCase() as "CORE" | "SHARED" | undefined;
}

function externalFields(value: string): {
  readonly external: boolean;
  readonly externalNamespace?: "CORE" | "SHARED";
} {
  const namespace = externalNamespace(value);
  return {
    external: namespace !== undefined,
    ...(namespace === undefined ? {} : { externalNamespace: namespace }),
  };
}

interface AssetTarget {
  readonly target: string;
  readonly external: boolean;
  readonly externalNamespace?: "CORE" | "SHARED";
  readonly fromRoot: boolean;
}

function parseAssetTargets(value: string, extensions: ReadonlySet<string>): readonly AssetTarget[] {
  const targets: AssetTarget[] = [];
  for (const rawSegment of value.split(",")) {
    let segment = rawSegment.trim();
    if (segment.length === 0 || BUILTIN_ASSET_VALUES.has(segment.toUpperCase())) {
      continue;
    }
    segment = segment.replace(/^SHADOW:/iu, "");
    const external = /^(?:CORE|SHARED):/iu.test(segment);
    const fromRoot = /^ROOT:/iu.test(segment);
    segment = segment.replace(/^(?:CORE|SHARED|ROOT):/iu, "");
    const extensionMatch = /^(.*?\.[A-Za-z0-9]+)(?::[-+]?\d+(?:\.\d+)?)?(?:\*.*)?$/u.exec(segment);
    if (extensionMatch === null) {
      continue;
    }
    const target = extensionMatch[1]?.trim() ?? "";
    if (!extensions.has(extname(target).toLowerCase())) {
      continue;
    }
    const namespace = externalNamespace(rawSegment.trim().replace(/^SHADOW:/iu, ""));
    targets.push({
      target,
      external,
      fromRoot,
      ...(namespace === undefined ? {} : { externalNamespace: namespace }),
    });
  }
  return targets;
}

function resolveLocalPath(sourcePath: string, target: string, fromRoot: boolean): string {
  const normalizedTarget = target.replaceAll("\\", "/");
  const rooted = fromRoot || normalizedTarget.startsWith("/");
  const relativeTarget = rooted ? normalizedTarget.replace(/^\/+/u, "") : normalizedTarget;
  const base = rooted ? "" : posix.dirname(sourcePath);
  return normalizeRelativePath(posix.join(base, relativeTarget));
}

function targetKindForSection(section: string | undefined): ProjectSymbolKind | undefined {
  return section === undefined ? undefined : sectionEntity(section)?.kind;
}

function pushReference(
  output: ProjectReference[],
  counts: Map<string, number>,
  input: Omit<ProjectReference, "referenceId" | "resolvedSymbolIds">,
): void {
  const countKey = `${input.kind}\0${input.path}\0${input.sourceSymbolId}\0${input.target}`;
  const occurrence = (counts.get(countKey) ?? 0) + 1;
  counts.set(countKey, occurrence);
  output.push({
    ...input,
    referenceId: referenceId(input.kind, input.path, input.sourceSymbolId, input.target, occurrence),
    resolvedSymbolIds: [],
  });
}

function extractPropertyReferences(
  output: ProjectReference[],
  counts: Map<string, number>,
  file: IndexedConfigFile,
  property: PropertyNode,
  source: ProjectSymbol,
  assetExtensions: ReadonlySet<string>,
  effective?: EffectiveProperty & { readonly consumerPath: string; readonly resourceLoadPath?: string; readonly resourceNamespace?: "CORE" | "SHARED" },
): void {
  const key = property.key.toLowerCase();
  const value = effective?.value ?? property.value;
  const section = effective?.section ?? property.section;
  const raw = property.rawValue.trim();
  const bodyOffset = raw.startsWith('"""') && raw.endsWith('"""') ? 3 + (raw.slice(3, -3).length - raw.slice(3, -3).trimStart().length) : 0;
  const precise = value === property.value && raw.slice(bodyOffset, bodyOffset + value.length) === value;
  const base = {
    sourceSymbolId: source.symbolId, path: file.path, propertyKey: property.key,
    range: property.valueRange, valueRange: property.valueRange,
    ...(section === undefined ? {} : { section }),
    ...(property.section === undefined ? {} : { sourceSection: property.section }),
    ...(effective === undefined ? {} : { consumerPath: effective.consumerPath }),
    ...(!precise ? { indirect: true } : {}),
  } as const;
  const tokenRange = (target: string, offset: number) => {
    if (!precise || offset < 0 || value.slice(offset, offset + target.length) !== target) return property.valueRange;
    const start = property.valueRange.startByte + Buffer.byteLength(raw.slice(0, bodyOffset) + value.slice(0, offset), "utf8");
    return { startByte: start, endByte: start + Buffer.byteLength(target, "utf8") };
  };
  if (/^(?:comment_|template_)/u.test(section ?? "") || property.key.startsWith("@") && key !== "@copyfromsection") return;
  if (isProseKey(key) && !value.includes("%{")) return;


  if (property.key === "copyFrom" && section === "core") {
    if (effective !== undefined) return;
    for (const target of value.split(",").map((entry) => entry.trim()).filter(Boolean)) {
      const fromRoot = /^ROOT:/iu.test(target);
      const cleaned = target.replace(/^ROOT:/iu, "");
      const external = externalNamespace(cleaned) !== undefined;
      const externalTarget = cleaned.replace(/^(?:CORE|SHARED):/iu, "");
      const namespace = externalNamespace(target);
      let resolvedTarget = cleaned;
      try {
        resolvedTarget = external ? externalTarget : resolveLocalPath(file.path, cleaned, fromRoot);
      } catch {
        resolvedTarget = externalTarget;
      }
      pushReference(output, counts, {
        ...base,
        kind: "fileInherits",
        target: resolvedTarget,
        targetKind: "file",
        external,
        ...(namespace === undefined ? {} : { externalNamespace: namespace }),
      });
    }
  } else if (key === "@copyfromsection" && section !== undefined) {
    for (const rawTarget of value.split(",").map((target) => target.trim()).filter(Boolean)) {
      const entity = sectionEntity(rawTarget);
      pushReference(output, counts, {
        ...base,
        kind: "sectionInherits",
        target: entity?.name ?? rawTarget,
        targetKind: entity?.kind ?? "section",
        external: false,
      });
    }
  } else if (key === "copyfrom" && section !== undefined) {
    const targetKind = targetKindForSection(section);
    if (targetKind !== undefined && SECTION_COPY_FROM_KINDS.has(targetKind)) {
      pushReference(output, counts, {
        ...base,
        kind: "sectionInherits",
        target: cleanReferenceTarget(value),
        targetKind,
        external: false,
      });
    }
  }

  const actionReference = ["alsotriggeraction", "alsoqueueaction", "takeresources_triggeractionforeach"].includes(key);
  if (actionReference) {
    let cursor = 0;
    for (const rawTarget of splitTopLevelAssignments(value)) {
      const name = rawTarget.trim().split("(", 1)[0]?.trim() ?? "";
      if (name.length > 0 && !/^NONE$/iu.test(name)) {
        pushReference(output, counts, { ...base, kind: "entityRef", target: name,
          targetKind: "action", external: false, range: tokenRange(name, cursor + rawTarget.indexOf(name)) });
      }
      cursor += rawTarget.length + 1;
    }
  }
  if (key === "fireturretxatground" && value.trim() && !/^NONE$/iu.test(value.trim())) {
    const name = value.trim();
    pushReference(output, counts, { ...base, kind: "entityRef", target: name, targetKind: "turret", external: false,
      range: tokenRange(name, value.indexOf(name)) });
  }

  if (key === "attachments_onlyonslots") {
    for (const rawTarget of value.split(",").map((entry) => entry.trim()).filter(Boolean)) {
      const target = cleanReferenceTarget(rawTarget);
      pushReference(output, counts, {
        ...base,
        kind: "entityRef",
        target,
        targetKind: "attachment",
        ...externalFields(rawTarget),
      });
    }
  }

  const projectileKey = key === "projectile" || key.endsWith("_projectile") || key === "fireturretxatground_withprojectile";
  if (projectileKey && value.length > 0) {
    pushReference(output, counts, {
      ...base,
      kind: "entityRef",
      target: cleanReferenceTarget(value),
      targetKind: "projectile",
      ...externalFields(value),
    });
  }

  if (["attachedto", "slaveto", "linkdelaywithturret"].includes(key) && value.length > 0) {
    pushReference(output, counts, {
      ...base,
      kind: "entityRef",
      target: cleanReferenceTarget(value),
      targetKind: "turret",
      ...externalFields(value),
    });
  }

  if (key.includes("effect")) {
    for (const target of value.split(",")) {
      if (/^(?:CUSTOM|CORE|SHARED):/iu.test(target.trim())) {
        pushReference(output, counts, {
          ...base,
          kind: "entityRef",
          target: cleanReferenceTarget(target),
          targetKind: "effect",
          ...externalFields(target),
        });
      }
    }
  }

  if (/(?:playanimation|whenbuilding_playanimation|animationref)$/iu.test(property.key)) {
    pushReference(output, counts, {
      ...base,
      kind: "entityRef",
      target: cleanReferenceTarget(value),
      targetKind: "animation",
      ...externalFields(value),
    });
  }

  if (/(?:decal|showguidedecal)$/iu.test(key) && value.length > 0) {
    pushReference(output, counts, {
      ...base,
      kind: "entityRef",
      target: cleanReferenceTarget(value),
      targetKind: "decal",
      ...externalFields(value),
    });
  }

  if (key === "unitsspawnedondeath" || /(?:convertto|spawnunits?|produceunits?|builtfrom_\d+_name|oncreatespawnunitof|attachments_addnewunits)$/iu.test(property.key) || (key === "name" && /^canBuild_/iu.test(section ?? ""))) {
    let cursor = 0;
    for (const rawTarget of splitTopLevelAssignments(value)) {
      const trimmedTarget = rawTarget.trimStart();
      const prefix = /^(?:unitref\s+)?(?:(?:CUSTOM|CORE|SHARED):)?/iu.exec(trimmedTarget)?.[0] ?? "";
      const body = trimmedTarget.slice(prefix.length);
      const target = body.split(/[*(]/u, 1)[0]?.trim() ?? "";
      const offset = cursor + rawTarget.length - trimmedTarget.length + prefix.length + body.indexOf(target);
      cursor += rawTarget.length + 1;
      if (target.length === 0 || /^NONE$/iu.test(target)) continue;
      const namespace = externalNamespace(rawTarget);
      pushReference(output, counts, {
        ...base,
        kind: "unitRef",
        target,
        targetKind: "unit",
        range: tokenRange(target, offset),
        external: namespace !== undefined,
        ...(namespace === undefined ? {} : { externalNamespace: namespace }),
      });
    }
  }

  const resourcePath = key === "overrideresourceloadpath";
  for (const assetTarget of resourcePath ? [] : parseAssetTargets(value, assetExtensions)) {
    let target = assetTarget.target;
    const namespace = assetTarget.externalNamespace ?? (!assetTarget.fromRoot ? effective?.resourceNamespace : undefined);
    if (!assetTarget.external) {
      try {
        target = resolveLocalPath(effective?.resourceLoadPath ?? effective?.consumerPath ?? file.path, target, assetTarget.fromRoot);
      } catch {
        // 非法路径由未解析引用转换成安全诊断。
      }
    }
    pushReference(output, counts, {
      ...base,
      kind: "assetUse",
      target,
      targetKind: "asset",
      external: assetTarget.external || namespace !== undefined,
      ...(namespace === undefined ? {} : { externalNamespace: namespace }),
    });
  }

  const memoryReads = new Set<string>();
  for (const match of value.matchAll(/\bmemory\.([\p{L}_][\p{L}\p{N}_]*)/gu)) {
    if (match[1] !== undefined) memoryReads.add(match[1]);
  }
  const dynamicMemoryReads = new Set<string>();
  for (const match of value.matchAll(/readUnitMemory\s*\(\s*["']([\p{L}_][\p{L}\p{N}_]*)["']/giu)) {
    if (match[1] !== undefined && !memoryReads.has(match[1])) dynamicMemoryReads.add(match[1]);
  }
  for (const target of memoryReads) {
    pushReference(output, counts, {
      ...base,
      kind: "memoryRead",
      target,
      targetKind: "memory",
      external: false,
    });
  }
  for (const target of dynamicMemoryReads) {
    pushReference(output, counts, {
      ...base,
      kind: "memoryRead",
      target,
      targetKind: "memory",
      external: true,
    });
  }
  if (key.startsWith("setunitmemory")) {
    for (const assignment of splitTopLevelAssignments(value)) {
      const target = /^\s*([\p{L}_][\p{L}\p{N}_]*)\s*=/u.exec(assignment)?.[1];
      if (target !== undefined) {
        pushReference(output, counts, {
          ...base,
          kind: "memoryWrite",
          target,
          targetKind: "memory",
          external: false,
        });
      }
    }
  }

  for (const target of tagTargets(key, value)) {
    pushReference(output, counts, {
      ...base,
      kind: "tagUse",
      target,
      targetKind: "tag",
      external: false,
    });
  }

  for (const { target, offset } of resourceTargets(key, value)) {
    pushReference(output, counts, {
      ...base,
      kind: "resourceUse",
      target,
      targetKind: "resource",
      external: BUILTIN_PRICE_TYPES.has(target),
      range: tokenRange(target, offset),
    });
  }
}

function nearestAllUnitsTemplate(
  file: IndexedConfigFile,
  configFiles: readonly IndexedConfigFile[],
): IndexedConfigFile | undefined {
  if (extname(file.path).toLowerCase() !== ".ini") return undefined;
  let directory = posix.dirname(file.path);
  for (;;) {
    const candidate = directory === "." ? "all-units.template" : posix.join(directory, "all-units.template");
    const found = configFiles.find((configFile) => pathKey(configFile.path) === pathKey(candidate));
    if (found !== undefined) return found;
    if (directory === ".") return undefined;
    directory = posix.dirname(directory);
  }
}

function addImplicitAllUnitsReference(
  output: ProjectReference[],
  counts: Map<string, number>,
  file: IndexedConfigFile,
  configFiles: readonly IndexedConfigFile[],
  symbols: ReadonlyMap<string, ProjectSymbol>,
): void {
  const template = nearestAllUnitsTemplate(file, configFiles);
  if (template === undefined) return;
  const source = symbols.get(scopedSymbolKey("file", file.path, file.path));
  if (source === undefined) throw new Error(`内部错误：缺少文件符号 ${file.path}`);
  pushReference(output, counts, {
    kind: "fileInherits",
    sourceSymbolId: source.symbolId,
    path: file.path,
    propertyKey: "@all-units.template",
    target: template.path,
    targetKind: "file",
    external: false,
  });
}

function resolveReferences(
  references: readonly ProjectReference[],
  symbols: readonly ProjectSymbol[],
  _configFiles: readonly IndexedConfigFile[],
  effectiveByEntry: ReadonlyMap<string, EffectiveResult> = new Map(),
): {
  readonly references: readonly ProjectReference[];
  readonly caseMismatches: readonly ProjectReference[];
  readonly resourceScopeFailures: readonly {
    readonly reference: ProjectReference;
    readonly entryPaths: readonly string[];
  }[];
} {
  const exact = new Map<string, ProjectSymbol[]>();
  const folded = new Map<string, ProjectSymbol[]>();
  for (const symbol of symbols) {
    const target = symbol.kind === "file" || symbol.kind === "asset" ? symbol.path : symbol.name;
    if (symbol.kind === "unit" && symbol.metadata["loadable"] === false) continue;
    const names = [target, ...(Array.isArray(symbol.metadata["altNames"]) ? symbol.metadata["altNames"].filter((name): name is string => typeof name === "string") : [])];
    for (const name of names) {
      const exactKey = `${symbol.kind}\0${name}`;
      const foldedKey = `${symbol.kind}\0${name.normalize("NFC").toLowerCase()}`;
      exact.set(exactKey, [...(exact.get(exactKey) ?? []), symbol]);
      folded.set(foldedKey, [...(folded.get(foldedKey) ?? []), symbol]);
    }
  }

  const caseMismatchIds = new Set<string>();
  const scopedKinds = new Set<ProjectSymbolKind>(["section", "turret", "projectile", "action", "effect", "leg", "arm", "attachment", "animation", "decal", "resource", "memory"]);
  const activeGlobalResources = new Set<string>();
  const sectionScopes = new Map<string, Set<string>>();
  const entityScopes = new Map<string, Set<string>>();
  const memoryScopes = new Map<string, Set<string>>();
  for (const [entry, effective] of effectiveByEntry) {
    sectionScopes.set(entry, new Set(effective.sections.map((section) => `${section.path}\0${section.name}`)));
    const nonempty = new Set<string>();
    const memory = new Set<string>();
    for (const property of effective.properties) {
      if (!property.key.startsWith("@")) nonempty.add(property.section);
      const names = property.key.toLowerCase() === "defineunitmemory" ? parseMemoryDeclarations(property.value) : property.key.startsWith("@memory ") ? [property.key.slice(8).trim()] : [];
      for (const name of names) memory.add(`${property.sourcePath}\0${name.toLowerCase()}`);
    }
    memoryScopes.set(entry, memory);
    const activeSections = new Set<string>();
    for (const section of effective.sections) {
      if (!nonempty.has(section.name)) continue;
      activeSections.add(`${section.path}\0${section.name}`);
      if (section.name.startsWith("global_resource_")) activeGlobalResources.add(`${section.path}\0${section.name}`);
    }
    entityScopes.set(entry, activeSections);
  }
  const resolved = references.map((reference) => {
    if ((reference.external && reference.kind !== "memoryRead") || reference.targetKind === undefined) return reference;
    const entry = pathKey(reference.consumerPath ?? reference.path);
    const effective = effectiveByEntry.get(entry);
    const allMatches = exact.get(`${reference.targetKind}\0${reference.target}`) ?? [];
    const foldedMatches = folded.get(`${reference.targetKind}\0${reference.target.normalize("NFC").toLowerCase()}`) ?? [];
    const matches = allMatches.length > 0 ? allMatches : foldedMatches;
    const scope = (symbol: ProjectSymbol): boolean => {
      if (!scopedKinds.has(symbol.kind) || reference.kind === "memoryRead" && reference.external) return true;
      if (symbol.metadata["implicit"] === true) return pathKey(symbol.path) === entry;
      if (reference.kind === "resourceUse" && symbol.section?.startsWith("global_resource_") && activeGlobalResources.has(`${symbol.path}\0${symbol.section}`)) return true;
      if (effective === undefined) return pathKey(symbol.path) === pathKey(reference.path);
      if (symbol.kind === "memory") return memoryScopes.get(entry)?.has(`${symbol.path}\0${symbol.name.toLowerCase()}`) ?? false;
      const scope = reference.kind === "sectionInherits" || symbol.kind === "section" ? sectionScopes : entityScopes;
      return scope.get(entry)?.has(`${symbol.path}\0${symbol.section}`) ?? false;
    };
    const exactScoped = matches.filter(scope);
    const scopedMatches = [...new Map((exactScoped.length > 0 ? exactScoped : foldedMatches.filter(scope)).map((symbol) => [symbol.symbolId, symbol])).values()];
    const updated = { ...reference, resolvedSymbolIds: scopedMatches.map((item) => item.symbolId).sort() };
    if (allMatches.length === 0 && scopedMatches.length > 0 && (reference.targetKind === "file" || reference.targetKind === "asset")) caseMismatchIds.add(reference.referenceId);
    return updated;
  });

  const resourceScopeFailures = resolved.filter((reference) => reference.kind === "resourceUse" && !reference.external && reference.resolvedSymbolIds.length === 0 && reference.effective !== false)
    .map((reference) => ({ reference, entryPaths: [reference.consumerPath ?? reference.path] }));
  const caseMismatches = resolved.filter((reference) => caseMismatchIds.has(reference.referenceId));
  return { references: resolved, caseMismatches, resourceScopeFailures };
}

function balancedLogicBoolean(value: string): boolean {
  let parentheses = 0;
  let quote: "'" | '"' | undefined;
  let escaped = false;
  for (const character of value) {
    if (escaped) {
      escaped = false;
      continue;
    }
    if (character === "\\") {
      escaped = true;
      continue;
    }
    if (quote !== undefined) {
      if (character === quote) quote = undefined;
      continue;
    }
    if (character === "'" || character === '"') {
      quote = character;
    } else if (character === "(") {
      parentheses += 1;
    } else if (character === ")") {
      parentheses -= 1;
      if (parentheses < 0) return false;
    }
  }
  return parentheses === 0 && quote === undefined && !escaped;
}

function validateProperties(
  config: ProjectConfig,
  _files: readonly IndexedConfigFile[],
  effectiveByEntry: ReadonlyMap<string, EffectiveResult>,
): readonly Diagnostic[] {
  const diagnostics: Diagnostic[] = [];
  for (const effective of effectiveByEntry.values()) {
    const cached = propertyChecks.get(effective);
    if (cached) {
      diagnostics.push(...cached);
      continue;
    }
    const start = diagnostics.length;
    for (const property of effective.properties) {
      if (property.value === "IGNORE" || property.value.includes("${") || /^(?:comment_|template_)/u.test(property.section)) continue;
      const node = { section: property.section, key: property.key, value: property.value, valueRange: property.range };
      const file = { path: property.sourcePath };
      const duplicateKey = `${node.section.toLowerCase()}\0${node.key.toLowerCase()}`;
      const details = { consumerPath: effective.path, section: node.section, key: node.key };
      const key = node.key.toLowerCase();
      const valueLower = node.value.toLowerCase();
      const logicBoolean = LOGIC_BOOLEAN_KEYS.has(key);
      const strictBoolean = STRICT_BOOLEAN_KEYS.has(key);
      if (
        (logicBoolean || strictBoolean) &&
        !BOOLEAN_VALUES.has(valueLower) &&
        !(logicBoolean && valueLower.startsWith("if "))
      ) {
        diagnostics.push(
          createDiagnostic({
            projectId: config.projectId,
            code: "RWMOD_TYPE_BOOLEAN",
            category: "type",
            severity: "error",
            engineFatal: true,
            message: `${node.key} 需要${logicBoolean ? "布尔值或 LogicBoolean" : "布尔值"}`,
            path: file.path,
            range: node.valueRange,
            details,
          }),
        );
      }
      if (INTEGER_KEYS.has(key) && !/^[+-]?\d+$/u.test(node.value)) {
        diagnostics.push(
          createDiagnostic({
            projectId: config.projectId,
            code: "RWMOD_TYPE_INTEGER",
            category: "type",
            severity: "error",
            engineFatal: true,
            message: `${node.key} 需要整数`,
            path: file.path,
            range: node.valueRange,
            details,
          }),
        );
      } else if (NUMBER_KEYS.has(key) && !/^[+-]?(?:\d+(?:\.\d+)?|\.\d+)(?:s)?$/iu.test(node.value)) {
        diagnostics.push(
          createDiagnostic({
            projectId: config.projectId,
            code: "RWMOD_TYPE_NUMBER",
            category: "type",
            severity: "error",
            engineFatal: true,
            message: `${node.key} 需要数字${key === "buildspeed" ? "或秒值" : ""}`,
            path: file.path,
            range: node.valueRange,
            details,
          }),
        );
      }
      const enumRule = ENUM_RULES.get(duplicateKey);
      if (
        enumRule !== undefined &&
        !enumRule.values.some((value) =>
          enumRule.caseSensitive ? value === node.value : value.toLowerCase() === valueLower,
        )
      ) {
        diagnostics.push(
          createDiagnostic({
            projectId: config.projectId,
            code: "RWMOD_VALUE_ENUM",
            category: "type",
            severity: "error",
            engineFatal: true,
            message: `${node.key} 的合法值为：${enumRule.values.join("、")}`,
            path: file.path,
            range: node.valueRange,
            details: { ...details, allowedValues: [...enumRule.values] },
          }),
        );
      }
      if (node.section?.toLowerCase().startsWith("animation_") && key === "onactions") {
        const invalidValues = node.value
          .split(",")
          .map((value) => value.trim())
          .filter((value) => !ANIMATION_ON_ACTIONS.has(value));
        if (invalidValues.length > 0) {
          diagnostics.push(
            createDiagnostic({
              projectId: config.projectId,
              code: "RWMOD_VALUE_ENUM",
              category: "type",
              severity: "error",
            engineFatal: true,
              message: `${node.key} 的合法值为：${[...ANIMATION_ON_ACTIONS].join("、")}`,
              path: file.path,
              range: node.valueRange,
              details: { ...details, allowedValues: [...ANIMATION_ON_ACTIONS], invalidValues },
            }),
          );
        }
      }
      const rangeRule = NUMERIC_RANGE_RULES.get(duplicateKey);
      if (rangeRule !== undefined && /^[+-]?(?:\d+(?:\.\d+)?|\.\d+)$/u.test(node.value)) {
        const value = Number(node.value);
        const allowed = rangeRule.alsoAllow?.includes(value) ?? false;
        const below = rangeRule.minExclusive ? value <= rangeRule.min : value < rangeRule.min;
        if (!allowed && (below || (rangeRule.max !== undefined && value > rangeRule.max))) {
          const range = `${rangeRule.minExclusive ? ">" : ">="}${rangeRule.min}${
            rangeRule.max === undefined ? "" : ` 且 <=${rangeRule.max}`
          }${rangeRule.alsoAllow === undefined ? "" : `，或 ${rangeRule.alsoAllow.join("、")}`}`;
          diagnostics.push(
            createDiagnostic({
              projectId: config.projectId,
              code: "RWMOD_VALUE_RANGE",
              category: "type",
              severity: "error",
            engineFatal: true,
              message: `${node.key} 必须满足 ${range}`,
              path: file.path,
              range: node.valueRange,
              details: { ...details,
                min: rangeRule.min,
                ...(rangeRule.max === undefined ? {} : { max: rangeRule.max }),
                ...(rangeRule.minExclusive === true ? { minExclusive: true } : {}),
                ...(rangeRule.alsoAllow === undefined ? {} : { alsoAllow: [...rangeRule.alsoAllow] }),
              },
            }),
          );
        }
      }
      if (duplicateKey === "core\0name" && (node.value === "self" || node.value.startsWith("self."))) {
        diagnostics.push(
          createDiagnostic({
            projectId: config.projectId,
            code: "RWMOD_RESERVED_UNIT_NAME",
            category: "syntax",
            severity: "error",
            engineFatal: true,
            message: "[core] name 不能是 self 或以 self. 开头",
            path: file.path,
            range: node.valueRange,
            details,
          }),
        );
      }
      if (!isProseKey(node.key) && (valueLower.startsWith("if ") || /\b(?:self|memory)\./iu.test(node.value)) && !balancedLogicBoolean(node.value)) {
        diagnostics.push(
          createDiagnostic({
            projectId: config.projectId,
            code: "RWMOD_LOGIC_BOOLEAN_UNBALANCED",
            category: "syntax",
            severity: "error",
            engineFatal: true,
            message: `${node.key} 的 LogicBoolean 括号或引号不匹配`,
            path: file.path,
            range: node.valueRange,
            details,
          }),
        );
      }
    }
    propertyChecks.set(effective, diagnostics.slice(start));
  }
  return diagnostics;
}

function validateEngineConflicts(config: ProjectConfig, files: readonly IndexedConfigFile[], effectiveByEntry: ReadonlyMap<string, EffectiveResult>): Diagnostic[] {
  const diagnostics: Diagnostic[] = [];
  const overrides = new Map<string, { consumerPath: string; property: EffectiveProperty }[]>();
  for (const file of files) {
    const effective = effectiveByEntry.get(pathKey(file.path));
    const strict = effective?.properties.find((property) => property.section === "core" && property.key === "strictLevel")?.value === "1";
    const seen = new Map<string, PropertyNode>();
    const finalProperties = new Map<string, PropertyNode>(file.document.nodes.flatMap((node) => node.kind === "property" ? [[`${node.section}\0${node.key}`, node] as const] : []));
    for (const node of file.document.nodes) {
      if (node.kind !== "property") continue;
      const identity = `${node.section}\0${node.key}`;
      const prior = seen.get(identity);
      if (prior !== undefined) {
        const fatal = effective !== undefined && (strict || /^(?:hiddenAction|canBuild)_/u.test(node.section ?? ""));
        diagnostics.push(createDiagnostic({ projectId: config.projectId, code: "RWMOD_DUPLICATE_KEY", category: "syntax", severity: fatal ? "error" : "warning", engineFatal: fatal,
          message: `属性 [${node.section ?? "全局"}] ${node.key} 重复，最后一次定义生效`, path: file.path, range: node.keyRange,
          details: { previousStartByte: prior.keyRange.startByte, consumerPath: file.path, section: node.section ?? "", key: node.key,
            previousValue: prior.value, effectiveValue: finalProperties.get(identity)?.value ?? node.value,
            suggestion: "核对末次定义，再清理被覆盖的同名键" } }));
      }
      seen.set(identity, node);
    }
    if (effective === undefined) continue;
    const actions = new Map<string, { section: EffectiveResult["sections"][number]; registered: boolean }>();
    const nonempty = new Set(effective.properties.filter((property) => !property.key.startsWith("@")).map((property) => property.section));
    const actionEffects = new Set(["isVisible", "addEnergy", "convertTo", "whenBuilding_temporarilyConvertTo", "fireTurretXAtGround", "alsoTriggerAction", "alsoQueueAction", "spawnEffects", "spawnEffectsOnQueue", "playSoundAtUnit", "playSoundGlobally", "playSoundToPlayer", "playSoundToPlayerOnQueue", "spawnUnits", "setUnitMemory", "addResourcesWithLogic"]);
    const orderedSections = [...effective.sections].sort((left, right) => Number(left.name.startsWith("hiddenAction_")) - Number(right.name.startsWith("hiddenAction_")));
    for (const section of orderedSections) {
      const match = /^(?:action_|hiddenAction_)(.+)$/u.exec(section.name);
      if (match?.[1] === undefined || !nonempty.has(section.name)) continue;
      const name = match[1].toLowerCase();
      const prior = actions.get(name);
      if (prior !== undefined) {
        diagnostics.push(createDiagnostic({ projectId: config.projectId, code: "RWMOD_DUPLICATE_ACTION_NAME", category: "syntax", severity: prior.registered ? "error" : "warning", engineFatal: prior.registered,
          message: `${prior.registered ? "原版拒绝重名行动" : "存在重名行动，需确认前一行动实际注册"}：${match[1]}`, path: section.path, range: section.range,
          details: { consumerPath: file.path, section: section.name, target: match[1], previousPath: prior.section.path, previousSection: prior.section.name, previousRange: { ...prior.section.range } } }));
      }
      const registered = section.name.startsWith("hiddenAction_") || effective.properties.some((property) => property.section === section.name &&
        property.value.length > 0 && !/^(?:IGNORE|NONE)$/iu.test(property.value) && (actionEffects.has(property.key) ||
          ["addResources", "addResourcesScaledByAIHandicaps"].includes(property.key) && /[:=]\s*[-+]?\d*[1-9]/u.test(property.value)));
      if (prior?.registered !== true) actions.set(name, { section, registered });
    }
    const replace = effective.properties.find((property) => property.section === "core" && property.key === "overrideAndReplace");
    if (replace === undefined || /^NONE$/iu.test(replace.value)) continue;
    for (const name of replace.value.split(",").map((item) => item.trim()).filter(Boolean)) {
      const values = overrides.get(name.toLowerCase()) ?? [];
      values.push({ consumerPath: file.path, property: replace });
      overrides.set(name.toLowerCase(), values);
    }
  }
  for (const [target, entries] of overrides) {
    if (entries.length < 2) continue;
    for (const { consumerPath, property } of entries) {
      diagnostics.push(createDiagnostic({ projectId: config.projectId, code: "RWMOD_OVERRIDE_REPLACE_COLLISION", category: "compatibility", severity: "warning", engineFatal: false,
        message: `多个加载单位替换同一目标：${target}`, path: property.sourcePath, range: property.range,
        details: { consumerPath, section: property.section, key: property.key, target, competingUnits: entries.map((entry) => entry.consumerPath) } }));
    }
  }
  return diagnostics;
}

function hasEffectiveValue(property: EffectiveProperty | undefined): property is EffectiveProperty {
  return property !== undefined && property.value.trim().length > 0 && property.value.toUpperCase() !== "IGNORE";
}

function effectiveBoolean(property: EffectiveProperty | undefined): boolean | undefined {
  if (!hasEffectiveValue(property)) return undefined;
  const value = property.value.toLowerCase();
  if (value === "true" || value === "1") return true;
  if (value === "false" || value === "0") return false;
  return undefined;
}

function effectiveNumber(property: EffectiveProperty | undefined): number | undefined {
  if (!hasEffectiveValue(property) || !/^[+-]?(?:\d+(?:\.\d+)?|\.\d+)$/u.test(property.value)) return undefined;
  return Number(property.value);
}

function validateUnitConstraints(
  config: ProjectConfig,
  files: readonly IndexedConfigFile[],
  effectiveByEntry: ReadonlyMap<string, EffectiveResult>,
): readonly Diagnostic[] {
  const diagnostics: Diagnostic[] = [];

  for (const file of files) {
    const effective = effectiveByEntry.get(pathKey(file.path));
    if (effective === undefined) continue;
    const cached = unitChecks.get(effective);
    if (cached) {
      diagnostics.push(...cached);
      continue;
    }
    const start = diagnostics.length;
    const properties = new Map(
      effective.properties.map((property) => [
        `${property.section.toLowerCase()}\0${property.key.toLowerCase()}`,
        property,
      ]),
    );
    const property = (section: string, key: string): EffectiveProperty | undefined =>
      properties.get(`${section.toLowerCase()}\0${key.toLowerCase()}`);

    const report = (
      code: string,
      message: string,
      anchor?: EffectiveProperty,
      details: Readonly<Record<string, JsonValue>> = {},
    ): void => {
      diagnostics.push(
        createDiagnostic({
          projectId: config.projectId,
          code,
          category: "syntax",
          severity: "error",
          message,
          path: anchor?.sourcePath ?? file.path,
          ...(anchor === undefined ? {} : { range: anchor.range }),
          engineFatal: true,
          details: { consumerPath: file.path, ...(anchor === undefined ? {} : { section: anchor.section, key: anchor.key }), ...details },
        }),
      );
    };

    const projectileSections = new Set(
      effective.properties
        .filter((value) => !value.key.startsWith("@"))
        .map((value) => value.section.toLowerCase())
        .filter((section) => section.startsWith("projectile_")),
    );
    for (const section of projectileSections) {
      const lightingEffect = property(section, "lightingEffect");
      const targetGround = property(section, "targetGround");
      if (effectiveBoolean(lightingEffect) === true && effectiveBoolean(targetGround) === true) {
        report(
          "RWMOD_PROPERTY_CONFLICT",
          `[${section}] lightingEffect:true 不能与 targetGround:true 同时使用`,
          lightingEffect,
          { properties: ["lightingEffect", "targetGround"] },
        );
      }
    }

    for (const [section, key] of REQUIRED_UNIT_PROPERTIES) {
      const value = property(section, key);
      const missing = !hasEffectiveValue(value) || (section === "graphics" && key === "image" && value.value === "NONE");
      if (missing) {
        report(
          "RWMOD_REQUIRED_UNIT_PROPERTY",
          `原版 1.15 要求单位定义 [${section}] ${key}`,
          undefined,
          { section, key },
        );
      }
    }

    for (const value of effective.properties) {
      const key = value.key.toLowerCase();
      if (key !== "updateunitmemory" && !key.startsWith("setunitmemory")) continue;
      for (const assignment of splitTopLevelAssignments(value.value)) {
        const operator = /^\s*[\p{L}_][\p{L}\p{N}_]*(?:\s*\[[^\]]+\])?\s*([+\-*/%]=)/u.exec(assignment)?.[1];
        if (operator === undefined) continue;
        report(
          "RWMOD_MEMORY_ASSIGNMENT_OPERATOR",
          `${value.key} 只支持 = 赋值；请在右侧表达式中完成运算`,
          value,
          { section: value.section, key: value.key, operator },
        );
      }
    }

    const declaredMemory = new Set<string>();
    const defineUnitMemory = property("core", "defineUnitMemory");
    if (hasEffectiveValue(defineUnitMemory)) {
      for (const name of parseMemoryDeclarations(defineUnitMemory.value)) {
        declaredMemory.add(name.toLowerCase());
      }
    }
    for (const value of effective.properties) {
      const declaration = /^@memory\s+([\p{L}_][\p{L}\p{N}_]*)$/iu.exec(value.key.trim())?.[1];
      if (declaration !== undefined) declaredMemory.add(declaration.toLowerCase());
    }
    const missingMemory = new Map<string, EffectiveProperty>();
    for (const value of effective.properties) {
      if (isProseKey(value.key) && !value.value.includes("%{")) continue;
      for (const match of value.value.matchAll(/\bmemory\.([\p{L}_][\p{L}\p{N}_]*)/gu)) {
        const name = match[1];
        if (name !== undefined && !declaredMemory.has(name.toLowerCase())) {
          missingMemory.set(name.toLowerCase(), value);
        }
      }
      const key = value.key.toLowerCase();
      if (key !== "updateunitmemory" && !key.startsWith("setunitmemory")) continue;
      for (const assignment of splitTopLevelAssignments(value.value)) {
        const name = /^\s*([\p{L}_][\p{L}\p{N}_]*)\s*=/u.exec(assignment)?.[1];
        if (name !== undefined && !declaredMemory.has(name.toLowerCase())) {
          missingMemory.set(name.toLowerCase(), value);
        }
      }
    }
    for (const [name, anchor] of missingMemory) {
      report(
        "RWMOD_EFFECTIVE_MEMORY_UNDECLARED",
        `最终继承结果未声明 Memory：${name}`,
        anchor,
        { memoryName: name },
      );
    }

    const creditsSection = effective.properties.find((value) =>
      /^(?:global_)?resource_credits$/iu.test(value.section),
    );
    if (creditsSection !== undefined) {
      diagnostics.push(
        createDiagnostic({
          projectId: config.projectId,
          code: "RWMOD_RESOURCE_BUILTIN_COLLISION",
          category: "compatibility",
          severity: "warning",
          message: "自定义 credits 与原版队伍资金重名；请改用独立资源名",
          path: file.path,
          ...(creditsSection.sourcePath === file.path ? { range: creditsSection.range } : {}),
          details: { resourceName: "credits", section: creditsSection.section },
        }),
      );
    }

    const footprint = property("core", "footprint");
    if (hasEffectiveValue(footprint)) {
      const bounds = footprint.value.split(",").map((value) => Number(value.trim()));
      if (bounds.length === 4 && bounds.every(Number.isInteger)) {
        for (const [axis, key, first, second] of [
          ["X", "buildingToFootprintOffsetX", 0, 2],
          ["Y", "buildingToFootprintOffsetY", 1, 3],
        ] as const) {
          const offset = property("core", key);
          const defaulted = !hasEffectiveValue(offset);
          const actual = defaulted ? 10 : effectiveNumber(offset);
          const expected = ((bounds[first] ?? 0) + (bounds[second] ?? 0) + 1) * 10;
          if (actual === undefined || actual === expected) continue;
          const anchor = offset?.sourcePath === file.path
            ? offset
            : footprint.sourcePath === file.path
              ? footprint
              : undefined;
          diagnostics.push(
            createDiagnostic({
              projectId: config.projectId,
              code: "RWMOD_BUILDING_FOOTPRINT_OFFSET_MISMATCH",
              category: "compatibility",
              severity: "warning",
              message: `[core] ${key}${defaulted ? " 默认值" : ""}:${actual} 与 footprint:${footprint.value} 的中心偏移不一致，预期 ${expected}；可用 alignBuildingFootprint 修复`,
              path: file.path,
              ...(anchor === undefined ? {} : { range: anchor.range }),
              details: {
                axis,
                actual,
                defaulted,
                expected,
                footprint: footprint.value,
                suggestedOperation: "alignBuildingFootprint",
                suggestedValue: expected,
              },
            }),
          );
        }
      }
    }

    const sections = new Set(effective.properties.filter((item) => !item.key.startsWith("@")).map((item) => item.section.toLowerCase()));
    for (const rule of REQUIRED_NAMED_SECTION_PROPERTIES) {
      for (const section of sections) {
        if (!section.startsWith(rule.prefix) || hasEffectiveValue(property(section, "@copyFromSection"))) continue;
        for (const key of rule.keys) {
          if (hasEffectiveValue(property(section, key))) continue;
          report(
            "RWMOD_REQUIRED_SECTION_PROPERTY",
            `原版 1.15 要求 [${section}] 定义 ${key}`,
            undefined,
            { section, key },
          );
        }
      }
    }

    for (const section of sections) {
      if (hasEffectiveValue(property(section, "@copyFromSection"))) continue;
      if (section.startsWith("projectile_")) {
        if (!hasEffectiveValue(property(section, "directDamage")) && !hasEffectiveValue(property(section, "areaDamage"))) {
          report(
            "RWMOD_REQUIRED_SECTION_PROPERTY",
            `原版 1.15 要求 [${section}] 定义 directDamage 或 areaDamage`,
            undefined,
            { section, anyOf: ["directDamage", "areaDamage"] },
          );
        }
        const beamImage = property(section, "beamImage");
        for (const key of ["beamImageStart", "beamImageEnd"] as const) {
          const endpoint = property(section, key);
          if (
            hasEffectiveValue(endpoint) &&
            endpoint.value.toUpperCase() !== "NONE" &&
            (!hasEffectiveValue(beamImage) || beamImage.value.toUpperCase() === "NONE")
          ) {
            report(
              "RWMOD_REQUIRED_DEPENDENCY",
              `[${section}] ${key} 要求同时定义 beamImage`,
              endpoint,
              { requiredKey: "beamImage" },
            );
          }
        }
        const alsoChangeAim = property(section, "instantReuseLast_alsoChangeTurretAim");
        if (effectiveBoolean(alsoChangeAim) === true && effectiveBoolean(property(section, "instantReuseLast")) !== true) {
          report(
            "RWMOD_REQUIRED_DEPENDENCY",
            `[${section}] instantReuseLast_alsoChangeTurretAim:true 要求 instantReuseLast:true`,
            alsoChangeAim,
            { requiredKey: "instantReuseLast" },
          );
        }
      } else if (section.startsWith("turret_")) {
        const shootDelay = property(section, "shootDelay");
        if (hasEffectiveValue(shootDelay)) {
          report(
            "RWMOD_PROPERTY_WRONG_SECTION",
            `[${section}] 不读取 shootDelay；炮塔射击间隔请使用 delay`,
            shootDelay,
            { property: "shootDelay", replacement: "delay" },
          );
        }
        const canShoot = property(section, "canShoot");
        if (hasEffectiveValue(canShoot) && hasEffectiveValue(property(section, "canAttack"))) {
          report(
            "RWMOD_PROPERTY_CONFLICT",
            `[${section}] canShoot 与 canAttack 不能同时定义`,
            canShoot,
            { properties: ["canShoot", "canAttack"] },
          );
        }
        const slave = property(section, "slave");
        if (effectiveBoolean(slave) === true && !hasEffectiveValue(property(section, "attachedTo"))) {
          report(
            "RWMOD_REQUIRED_DEPENDENCY",
            `[${section}] slave:true 要求定义 attachedTo`,
            slave,
            { requiredKey: "attachedTo" },
          );
        }
        const altProjectile = property(section, "altProjectile");
        if (hasEffectiveValue(altProjectile) && !hasEffectiveValue(property(section, "altProjectileCondition"))) {
          report(
            "RWMOD_REQUIRED_DEPENDENCY",
            `[${section}] altProjectile 要求定义 altProjectileCondition`,
            altProjectile,
            { requiredKey: "altProjectileCondition" },
          );
        }
        const barrelY = property(section, "barrelY");
        if (hasEffectiveValue(barrelY) && hasEffectiveValue(property(section, "size"))) {
          report(
            "RWMOD_PROPERTY_CONFLICT",
            `[${section}] barrelY 与 size 不能同时定义`,
            barrelY,
            { properties: ["barrelY", "size"] },
          );
        }
      } else if (section.startsWith("leg_") || section.startsWith("arm_")) {
        const drawUnder = property(section, "drawUnderAllUnits");
        if (effectiveBoolean(drawUnder) === true && effectiveBoolean(property(section, "drawOverBody")) === true) {
          report(
            "RWMOD_PROPERTY_CONFLICT",
            `[${section}] drawUnderAllUnits 与 drawOverBody 不能同时为 true`,
            drawUnder,
            { properties: ["drawUnderAllUnits", "drawOverBody"] },
          );
        }
      } else if (section.startsWith("attachment_")) {
        const shieldOnly = property(section, "redirectDamageToParent_shieldOnly");
        if (effectiveBoolean(shieldOnly) === true && effectiveBoolean(property(section, "redirectDamageToParent")) !== true) {
          report(
            "RWMOD_REQUIRED_DEPENDENCY",
            `[${section}] redirectDamageToParent_shieldOnly:true 要求 redirectDamageToParent:true`,
            shieldOnly,
            { requiredKey: "redirectDamageToParent" },
          );
        }
        const lockRotation = property(section, "lockRotation");
        if (effectiveBoolean(lockRotation) === true && effectiveBoolean(property(section, "resetRotationWhenNotAttacking")) === true) {
          report(
            "RWMOD_PROPERTY_CONFLICT",
            `[${section}] lockRotation 与 resetRotationWhenNotAttacking 不能同时为 true`,
            lockRotation,
            { properties: ["lockRotation", "resetRotationWhenNotAttacking"] },
          );
        }
        const drawOnTop = property(section, "setDrawLayerOnTop");
        if (effectiveBoolean(drawOnTop) === true && effectiveBoolean(property(section, "setDrawLayerOnBottom")) === true) {
          report(
            "RWMOD_PROPERTY_CONFLICT",
            `[${section}] setDrawLayerOnTop 与 setDrawLayerOnBottom 不能同时为 true`,
            drawOnTop,
            { properties: ["setDrawLayerOnTop", "setDrawLayerOnBottom"] },
          );
        }
      }
    }

    const canAttack = property("attack", "canAttack");
    if (effectiveBoolean(canAttack) === true) {
      for (const requiredKey of REQUIRED_ATTACK_TARGET_KEYS) {
        if (hasEffectiveValue(property("attack", requiredKey))) continue;
        report(
          "RWMOD_REQUIRED_ATTACK_TARGET",
          `当 [attack] canAttack:true 时必须定义 ${requiredKey}`,
          canAttack,
          { requiredKey },
        );
      }
    }

    const teamColoringMode = property("graphics", "teamColoringMode");
    if (hasEffectiveValue(teamColoringMode) && hasEffectiveValue(property("graphics", "teamColorsUseHue"))) {
      report(
        "RWMOD_PROPERTY_CONFLICT",
        "[graphics] teamColoringMode 与 teamColorsUseHue 不能同时定义",
        teamColoringMode,
        { properties: ["teamColoringMode", "teamColorsUseHue"] },
      );
    }
    const scaleTurretImagesTo = property("graphics", "scaleTurretImagesTo");
    const turretImage = property("graphics", "image_turret");
    if (
      (effectiveNumber(scaleTurretImagesTo) ?? -1) > 0 &&
      (!hasEffectiveValue(turretImage) || turretImage.value.toUpperCase() === "NONE")
    ) {
      report(
        "RWMOD_REQUIRED_DEPENDENCY",
        "[graphics] scaleTurretImagesTo>0 时必须定义 image_turret",
        scaleTurretImagesTo,
        { requiredKey: "image_turret" },
      );
    }
    const switchPrice = property("core", "switchPriceWithStreamingCost");
    if (effectiveBoolean(switchPrice) === true) {
      if (hasEffectiveValue(property("core", "streamingCost"))) {
        report(
          "RWMOD_PROPERTY_CONFLICT",
          "[core] switchPriceWithStreamingCost:true 时不能同时定义 streamingCost",
          switchPrice,
          { properties: ["switchPriceWithStreamingCost", "streamingCost"] },
        );
      }
      if ((effectiveNumber(property("core", "resourceRate")) ?? 0) !== 0) {
        report(
          "RWMOD_PROPERTY_CONFLICT",
          "[core] switchPriceWithStreamingCost:true 时 resourceRate 必须为 0 或省略",
          switchPrice,
          { properties: ["switchPriceWithStreamingCost", "resourceRate"] },
        );
      }
    }
    const ignoreMoveOrders = property("movement", "ignoreMoveOrders");
    if (effectiveBoolean(ignoreMoveOrders) === true && (effectiveNumber(property("movement", "moveSpeed")) ?? 1) > 0) {
      report(
        "RWMOD_PROPERTY_CONFLICT",
        "[movement] ignoreMoveOrders:true 要求 moveSpeed:0",
        ignoreMoveOrders,
        { properties: ["ignoreMoveOrders", "moveSpeed"] },
      );
    }
    const notPassivelyTargeted = property("ai", "notPassivelyTargetedByOtherUnits");
    if (effectiveBoolean(canAttack) === true && effectiveBoolean(notPassivelyTargeted) === true) {
      report(
        "RWMOD_PROPERTY_CONFLICT",
        "可攻击单位不能设置 [ai] notPassivelyTargetedByOtherUnits:true",
        notPassivelyTargeted,
        { properties: ["canAttack", "notPassivelyTargetedByOtherUnits"] },
      );
    }
    const meleeDistance = property("attack", "meleeEngangementDistance");
    if (hasEffectiveValue(meleeDistance) && effectiveBoolean(property("attack", "isMelee")) !== true) {
      report(
        "RWMOD_REQUIRED_DEPENDENCY",
        "[attack] meleeEngangementDistance 只能与 isMelee:true 一起使用",
        meleeDistance,
        { requiredKey: "isMelee" },
      );
    }
    unitChecks.set(effective, diagnostics.slice(start));
  }
  return diagnostics;
}

function unresolvedDiagnostics(
  config: ProjectConfig,
  references: readonly ProjectReference[],
  caseMismatches: readonly ProjectReference[],
): readonly Diagnostic[] {
  const diagnostics: Diagnostic[] = [];
  for (const reference of references) {
    if (reference.external || reference.effective === false || reference.resolvedSymbolIds.length > 0) continue;
    const shouldReport =
      reference.kind === "fileInherits" ||
      reference.kind === "sectionInherits" ||
      reference.kind === "entityRef" ||
      reference.kind === "assetUse" ||
      reference.kind === "memoryRead" ||
      reference.kind === "memoryWrite";
    if (!shouldReport) continue;
    diagnostics.push(
      createDiagnostic({
        projectId: config.projectId,
        code: reference.kind === "assetUse" ? "RWMOD_ASSET_MISSING" : "RWMOD_REFERENCE_UNKNOWN",
        category: reference.kind === "assetUse" ? "asset" : "reference",
        severity: "error",
        message: `无法解析${reference.kind === "assetUse" ? "素材" : "引用"}：${reference.target}`,
        path: reference.path,
        ...(reference.range === undefined ? {} : { range: reference.range }),
        engineFatal: reference.kind === "fileInherits" || reference.kind === "assetUse" && reference.consumerPath !== undefined,
        details: { referenceKind: reference.kind, target: reference.target, consumerPath: reference.consumerPath ?? reference.path, section: reference.section ?? "", key: reference.propertyKey ?? "" },
      }),
    );
  }
  for (const reference of caseMismatches) {
    diagnostics.push(
      createDiagnostic({
        projectId: config.projectId,
        code: "RWMOD_PATH_CASE_MISMATCH",
        category: "compatibility",
        severity: "warning",
        message: `引用大小写与磁盘条目不一致：${reference.target}`,
        path: reference.path,
        ...(reference.range === undefined ? {} : { range: reference.range }),
      }),
    );
  }
  return diagnostics;
}

function unresolvedResourceDiagnostics(
  config: ProjectConfig,
  failures: readonly {
    readonly reference: ProjectReference;
    readonly entryPaths: readonly string[];
  }[],
): readonly Diagnostic[] {
  return failures.map(({ reference, entryPaths }) =>
    createDiagnostic({
      projectId: config.projectId,
      code: "RWMOD_RESOURCE_UNKNOWN",
      category: "reference",
      severity: "error",
      message: `资源未在单位的有效继承链中定义：${reference.target}`,
      path: reference.path,
      ...(reference.range === undefined ? {} : { range: reference.range }),
      engineFatal: true,
      details: { referenceKind: reference.kind, target: reference.target, entryPaths: [...entryPaths], consumerPath: reference.consumerPath ?? reference.path, section: reference.section ?? "", key: reference.propertyKey ?? "" },
    }),
  );
}

function normalizedCycleSignature(nodes: readonly string[]): string {
  const cycle = nodes.slice(0, -1);
  if (cycle.length === 0) return "";
  const rotations = cycle.map((_, index) => [...cycle.slice(index), ...cycle.slice(0, index)].join("\0"));
  return rotations.sort((left, right) => left.localeCompare(right, "en"))[0] ?? "";
}

function detectInheritanceCycles(
  config: ProjectConfig,
  references: readonly ProjectReference[],
): readonly Diagnostic[] {
  const diagnostics: Diagnostic[] = [];
  const signatures = new Set<string>();

  function inspectGraph(
    graph: ReadonlyMap<string, readonly string[]>,
    paths: ReadonlyMap<string, string>,
    label: string,
  ): void {
    const finished = new Set<string>();
    const active: string[] = [];

    function visit(node: string): void {
      if (finished.has(node)) return;
      const cycleAt = active.indexOf(node);
      if (cycleAt >= 0) {
        const cycle = [...active.slice(cycleAt), node];
        const signature = `${label}\0${normalizedCycleSignature(cycle)}`;
        if (!signatures.has(signature)) {
          signatures.add(signature);
          const diagnosticPath = paths.get(node);
          diagnostics.push(
            createDiagnostic({
              projectId: config.projectId,
              code: "RWMOD_INHERITANCE_CYCLE",
              category: "reference",
              severity: "error",
              message: `检测到${label}继承环：${cycle.join(" -> ")}`,
              ...(diagnosticPath === undefined ? {} : { path: diagnosticPath }),
              details: { cycle, inheritanceKind: label },
            }),
          );
        }
        return;
      }
      active.push(node);
      for (const target of graph.get(node) ?? []) visit(target);
      active.pop();
      finished.add(node);
    }
    for (const node of [...graph.keys()].sort((left, right) => left.localeCompare(right, "en"))) visit(node);
  }

  const fileGraph = new Map<string, string[]>();
  const filePaths = new Map<string, string>();
  for (const reference of references.filter(
    (item) => item.kind === "fileInherits" && !item.external && item.resolvedSymbolIds.length > 0,
  )) {
    const source = pathKey(reference.path);
    const target = pathKey(reference.target);
    fileGraph.set(source, [...(fileGraph.get(source) ?? []), target]);
    filePaths.set(source, reference.path);
  }
  inspectGraph(fileGraph, filePaths, "文件");

  const sectionGraph = new Map<string, string[]>();
  const sectionPaths = new Map<string, string>();
  for (const reference of references.filter(
    (item) => item.kind === "sectionInherits" && !item.external && item.resolvedSymbolIds.length > 0 && item.effective !== false,
  )) {
    sectionGraph.set(reference.sourceSymbolId, [
      ...(sectionGraph.get(reference.sourceSymbolId) ?? []),
      ...reference.resolvedSymbolIds,
    ]);
    sectionPaths.set(reference.sourceSymbolId, reference.path);
  }
  inspectGraph(sectionGraph, sectionPaths, "节");
  return diagnostics;
}

export interface AnalysisResult {
  readonly symbols: readonly ProjectSymbol[];
  readonly references: readonly ProjectReference[];
  readonly diagnostics: readonly Diagnostic[];
}

// 复用消费者的局部结果，全局资源、别名、跨单位冲突和引用解析仍按本轮符号表计算。
const entriesByAnalysis = new WeakMap<AnalysisResult, {
  config: string;
  hashes: Map<string, string>;
  entries: Map<string, EffectiveResult>;
}>();
const extracted = new WeakMap<EffectiveResult, readonly ProjectReference[]>();
const propertyChecks = new WeakMap<EffectiveResult, readonly Diagnostic[]>();
const unitChecks = new WeakMap<EffectiveResult, readonly Diagnostic[]>();

function declarations(config: ProjectConfig, configFiles: readonly IndexedConfigFile[], symbols: readonly ProjectSymbol[], inheritanceOnly = false) {
  const symbolsByScope = new Map(symbols.flatMap((symbol) => [
    [scopedSymbolKey(symbol.kind, symbol.path, symbol.name), symbol] as const,
    ...(symbol.section === undefined || symbol.kind === "unit" || symbol.kind === "memory" || symbol.kind === "tag" ? [] : [[scopedSymbolKey(symbol.kind, symbol.path, symbol.section), symbol] as const]),
  ]));
  const rawReferences: ProjectReference[] = [];
  const sourceProperties = new Map<string, { file: IndexedConfigFile; node: PropertyNode; symbol: ProjectSymbol }>();
  const counts = new Map<string, number>();
  const extensions = new Set(config.assetExtensions.map((extension) => extension.toLowerCase()));
  for (const file of configFiles) {
    addImplicitAllUnitsReference(rawReferences, counts, file, configFiles, symbolsByScope);
    for (const node of file.document.nodes) {
      if (node.kind !== "property") continue;
      if (inheritanceOnly && (node.section !== "core" || node.key !== "copyFrom")) continue;
      const symbol = sourceSymbol(symbolsByScope, file, node);
      sourceProperties.set(`${file.path}\0${node.valueRange.startByte}`, { file, node, symbol });
      extractPropertyReferences(rawReferences, counts, file, node, symbol, extensions);
    }
  }
  const fileReferences = resolveReferences(rawReferences.filter((reference) => reference.kind === "fileInherits"), symbols, configFiles).references;
  return { rawReferences, fileReferences, sourceProperties, counts, extensions };
}

export function hasMapCompanion(asset: IndexedAsset): boolean {
  if (!/_map\.png$/iu.test(asset.path)) return false;
  const stem = asset.absolutePath.slice(0, -8);
  return existsSync(stem + ".tmx") || existsSync(stem + ".TMX");
}

export function fileInheritance(config: ProjectConfig, files: readonly IndexedConfigFile[]) {
  return declarations(config, files, files.map(fileSymbol), true).fileReferences;
}

export function analyzeProject(
  config: ProjectConfig,
  configFiles: readonly IndexedConfigFile[],
  assets: readonly IndexedAsset[],
  includeOrphanAssetDiagnostics: boolean,
  baseline?: AnalysisResult,
): AnalysisResult {
  const previous = baseline && entriesByAnalysis.get(baseline);
  const configKey = JSON.stringify(config);
  const hashes = new Map(configFiles.map(file => [file.path, file.contentHash]));
  // 新增、删除或改名可能改变目录模板或使未解析的父文件出现。
  const samePaths = previous?.config === configKey && hashes.size === previous.hashes.size &&
    configFiles.every(file => previous.hashes.has(file.path));
  const rawSymbols = buildSymbols(configFiles, assets);
  const symbols: ProjectSymbol[] = rawSymbols.map((symbol) => symbol.kind === "unit" ? { ...symbol, metadata: { ...symbol.metadata, loadable: false } } : symbol);
  const symbolIndexById = new Map<string, number>();
  const tagNamesLower = new Set<string>();
  for (let i = 0; i < symbols.length; i += 1) {
    const sym = symbols[i]!;
    symbolIndexById.set(sym.symbolId, i);
    if (sym.kind === "tag") tagNamesLower.add(sym.name.toLowerCase());
  }
  const { rawReferences, fileReferences, sourceProperties, counts, extensions } = declarations(config, configFiles, symbols);
  const effectiveIndex = { config, configFiles, references: fileReferences };
  const effectiveByEntry = new Map<string, EffectiveResult>();
  for (const file of configFiles) {
    if (!isLoadableEntry(file)) continue;
    const prior = samePaths ? previous.entries.get(pathKey(file.path)) : undefined;
    const effective = prior && prior.path === file.path && prior.inheritanceOrder.every(path => hashes.get(path) === previous!.hashes.get(path))
      ? prior : resolveEffective(effectiveIndex, file.path);
    effectiveByEntry.set(pathKey(file.path), effective);
    const core = new Map(effective.properties.filter((property) => property.section.toLowerCase() === "core").map((property) => [property.key.toLowerCase(), property]));
    const name = core.get("name");
    if (name !== undefined) {
      const id = symbolId("unit", file.path, name.value);
      const altNames = core.get("altnames")?.value.split(",").map((alias) => alias.trim()).filter((alias) => alias && !/^NONE$/iu.test(alias)) ?? [];
      const symbol: ProjectSymbol = { symbolId: id, kind: "unit", name: name.value, path: file.path, section: "core",
        ...(name.sourcePath === file.path ? { range: name.range } : {}), metadata: { loadable: true, altNames, sourcePath: name.sourcePath } };
      const prior = symbolIndexById.get(id);
      if (prior === undefined) {
        symbolIndexById.set(id, symbols.length);
        symbols.push(symbol);
      } else {
        symbols[prior] = { ...symbol, metadata: { ...symbols[prior]?.metadata, ...symbol.metadata } };
      }
    }
    for (const kind of ["turret", "projectile"] as const) {
      if (effective.properties.some((property) => property.section.startsWith(`${kind}_`) && !property.key.startsWith("@"))) continue;
      const implicitId = symbolId(kind, file.path, "@implicit:1");
      symbolIndexById.set(implicitId, symbols.length);
      symbols.push({ symbolId: implicitId, kind, name: "1", path: file.path, metadata: { implicit: true } });
    }
    for (const property of effective.properties) {
      if (!/^(?:tags|temporarilyaddtags|globallyaddtags|addglobalteamtags)$/iu.test(property.key)) continue;
      for (const name of parseTags(property.value)) {
        const lowerTag = name.toLowerCase();
        if (tagNamesLower.has(lowerTag)) continue;
        tagNamesLower.add(lowerTag);
        const tagId = symbolId("tag", property.sourcePath, name);
        symbolIndexById.set(tagId, symbols.length);
        symbols.push({ symbolId: tagId, kind: "tag", name, path: property.sourcePath, section: property.sourceSection, range: property.range, metadata: {} });
      }
    }
  }
  const consumersBySource = new Map<string, string[]>();
  for (const effective of effectiveByEntry.values()) {
    for (const source of effective.inheritanceOrder) {
      const consumers = consumersBySource.get(pathKey(source)) ?? [];
      consumers.push(effective.path);
      consumersBySource.set(pathKey(source), consumers);
    }
  }
  const references: ProjectReference[] = fileReferences.flatMap((reference) => {
    if (reference.resolvedSymbolIds.length > 0 || reference.external) return [reference];
    const consumers = consumersBySource.get(pathKey(reference.path)) ?? [];
    if (consumers.length === 0) return [{ ...reference, effective: false }];
    return consumers.map((consumerPath) => ({ ...reference, consumerPath, referenceId: makeStableId("reference", { original: reference.referenceId, consumerPath }) }));
  });
  for (const effective of effectiveByEntry.values()) {
    const cached = extracted.get(effective);
    if (cached) {
      // 多个消费者共享声明的出现次数，较早入口变更后必须重新编号。
      for (const ref of cached) pushReference(references, counts, ref);
      continue;
    }
    const start = references.length;
    const coreLoadPath = effective.properties.find((property) => property.section.toLowerCase() === "core" && property.key.toLowerCase() === "overrideresourceloadpath");
    let resourceLoadPath = effective.path;
    const resourceNamespace = coreLoadPath === undefined ? undefined : externalNamespace(coreLoadPath.value);
    if (coreLoadPath !== undefined) {
      try {
        resourceLoadPath = resolveLocalPath(effective.path, coreLoadPath.value.replace(/^(?:ROOT|CORE|SHARED):/iu, ""), /^(?:ROOT|CORE|SHARED):/iu.test(coreLoadPath.value));
      } catch { /* 保留入口路径 */ }
    }
    for (const property of effective.properties) {
      if (property.value === "IGNORE") continue;
      const source = sourceProperties.get(`${property.sourcePath}\0${property.range.startByte}`);
      if (source === undefined) continue;
      extractPropertyReferences(references, counts, source.file, source.node, source.symbol, extensions, { ...property, consumerPath: effective.path, resourceLoadPath, ...(resourceNamespace === undefined ? {} : {resourceNamespace}) });
    }
    extracted.set(effective, references.slice(start));
  }
  const effectiveSources = new Set(references.map((reference) => `${reference.path}\0${reference.valueRange?.startByte}\0${reference.kind}\0${reference.targetKind ?? ""}`));
  const rawOnly = rawReferences.filter((reference) => reference.kind !== "fileInherits" &&
    !effectiveSources.has(`${reference.path}\0${reference.valueRange?.startByte}\0${reference.kind}\0${reference.targetKind ?? ""}`));
  // 未生效的声明仍可从源文件导航，不参与消费者诊断。
  references.push(...rawOnly.map((reference) => ({ ...reference, effective: false })));
  const resolution = resolveReferences(references, symbols, configFiles, effectiveByEntry);
  const diagnostics = [
    ...validateProperties(config, configFiles, effectiveByEntry),
    ...validateEngineConflicts(config, configFiles, effectiveByEntry),
    ...[...effectiveByEntry.values()].flatMap((result) => [
      ...result.diagnostics,
      ...detectPropertyRiskDiagnostics(config.projectId, result.path, result.properties),
    ]),
    ...(config.target.primary.version === "1.15" && config.target.primary.channel === "stable"
      ? [...validateUnitConstraints(config, configFiles, effectiveByEntry),
        ...collectStaticAdvice(config.projectId, effectiveByEntry.values(), assets, symbols, resolution.references)]
      : []),
    ...unresolvedDiagnostics(config, resolution.references, resolution.caseMismatches),
    ...unresolvedResourceDiagnostics(config, resolution.resourceScopeFailures),
    ...detectInheritanceCycles(config, resolution.references),
  ];

  if (includeOrphanAssetDiagnostics) {
    const usedAssets = new Set(
      resolution.references
        .filter((reference) => reference.kind === "assetUse" && reference.effective !== false)
        .flatMap((reference) => reference.resolvedSymbolIds),
    );
    const assetByPath = new Map(assets.map((asset) => [asset.path, asset]));
    for (const asset of symbols.filter((symbol) => symbol.kind === "asset")) {
      if (!usedAssets.has(asset.symbolId)) {
        const indexedAsset = assetByPath.get(asset.path);
        if (indexedAsset && hasMapCompanion(indexedAsset)) continue;
        diagnostics.push(
          createDiagnostic({
            projectId: config.projectId,
            code: "RWMOD_ASSET_ORPHAN",
            category: "asset",
            severity: "info",
            message: `素材未被任何配置引用：${asset.path}`,
            path: asset.path,
          }),
        );
      }
    }
  }

  const result = {
    symbols,
    references: resolution.references,
    diagnostics: diagnostics.sort((left, right) => left.diagnosticId.localeCompare(right.diagnosticId, "en")),
  };
  entriesByAnalysis.set(result, { config: configKey, hashes, entries: effectiveByEntry });
  return result;
}
