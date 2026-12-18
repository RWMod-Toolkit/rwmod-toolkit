import { extname } from "node:path";
import { pathKey } from "./paths.js";
import { resolveEffective } from "./effective.js";
import type { IndexedAsset, ProjectIndex, ProjectReference, ProjectSymbol } from "./types.js";

/** 原版普通地图的默认地块边长。Space 模式不是这里的默认估算目标。 */
export const DEFAULT_TILE_SIZE_PX = 20;

export type AssetVisualFormat = "png" | "jpeg" | "gif" | "webp" | "bmp";

export interface AssetVisualMetadata {
  readonly format: AssetVisualFormat;
  readonly width: number;
  readonly height: number;
  /** 静态图为 1；APNG/GIF/WebP 动画容器为可检测到的帧数。 */
  readonly frameCount: number;
  readonly animated: boolean;
}

export interface VisualPropertyValue {
  readonly raw: string | null;
  readonly value: number | null;
}

export interface VisualStringValue {
  readonly raw: string | null;
}

export type AssetVisualUsage = "graphics" | "turret" | "effect" | "decal" | "projectile" | "other";

export interface AssetVisualDisplay {
  readonly scaleFactor: number | null;
  readonly scaleFactorX: number | null;
  readonly scaleFactorY: number | null;
  readonly widthPx: number | null;
  readonly heightPx: number | null;
  readonly widthTiles: number | null;
  readonly heightTiles: number | null;
}

export interface AssetVisualReference {
  readonly path: string;
  readonly section: string | null;
  readonly symbolKind: string;
  readonly symbolName: string;
  readonly propertyKey: string;
  readonly usage: AssetVisualUsage;
  readonly container: AssetVisualMetadata;
  readonly totalFrames: VisualPropertyValue;
  readonly frameWidth: VisualPropertyValue;
  readonly frameHeight: VisualPropertyValue;
  readonly scaleImagesTo: VisualPropertyValue;
  readonly imageScale: VisualPropertyValue;
  readonly scaleTurretImagesTo: VisualPropertyValue;
  readonly turretImageScale: VisualPropertyValue;
  readonly imageScaleX: VisualPropertyValue;
  readonly imageScaleY: VisualPropertyValue;
  readonly drawSize: VisualPropertyValue;
  readonly coreGlobalScale: VisualPropertyValue;
  readonly radius: VisualPropertyValue;
  readonly animation: {
    readonly frameStart: VisualPropertyValue;
    readonly frameEnd: VisualPropertyValue;
    readonly frameSpeed: VisualPropertyValue;
    readonly looping: VisualStringValue;
    readonly pingPong: VisualStringValue;
  };
  readonly effect: {
    readonly scaleFrom: VisualPropertyValue;
    readonly scaleTo: VisualPropertyValue;
    readonly life: VisualPropertyValue;
    readonly fadeInTime: VisualPropertyValue;
    readonly fadeOut: VisualStringValue;
    readonly attachedToUnit: VisualStringValue;
    readonly liveAfterAttachedDies: VisualStringValue;
    readonly drawUnderUnits: VisualStringValue;
    readonly createWhenOverLand: VisualStringValue;
    readonly createWhenOverLiquid: VisualStringValue;
  };
  readonly tileSizePx: number;
  readonly globalScale: number;
  readonly effectiveGlobalScale: number | null;
  readonly frame: {
    readonly count: number;
    readonly widthPx: number;
    readonly heightPx: number;
    readonly widthTiles: number;
    readonly heightTiles: number;
  };
  readonly display: AssetVisualDisplay;
  readonly displayEnd: AssetVisualDisplay | null;
  readonly runtimeRadiusPx: number | null;
  readonly radiusTiles: number | null;
  readonly notes: readonly string[];
}

export interface AssetVisualDescription {
  readonly path: string;
  readonly contentHash: string;
  readonly size: number;
  readonly visual: AssetVisualMetadata | null;
  readonly tileSizePx: number;
  readonly globalScale: number;
  readonly referenceCount: number;
  readonly truncated: boolean;
  readonly references: readonly AssetVisualReference[];
  readonly warnings: readonly string[];
}

export interface DescribeAssetVisualOptions {
  readonly tileSizePx?: number;
  /** 渲染器缩放因子；省略时用 1，不能代表摄像机缩放。 */
  readonly globalScale?: number;
  readonly maxReferences?: number;
}

function uint16LE(bytes: Uint8Array, offset: number): number | undefined {
  if (offset < 0 || offset + 2 > bytes.length) return undefined;
  return (bytes[offset] ?? 0) | ((bytes[offset + 1] ?? 0) << 8);
}

function uint24LE(bytes: Uint8Array, offset: number): number | undefined {
  if (offset < 0 || offset + 3 > bytes.length) return undefined;
  return (bytes[offset] ?? 0) | ((bytes[offset + 1] ?? 0) << 8) | ((bytes[offset + 2] ?? 0) << 16);
}

function uint32LE(bytes: Uint8Array, offset: number): number | undefined {
  if (offset < 0 || offset + 4 > bytes.length) return undefined;
  return (
    ((bytes[offset] ?? 0) |
      ((bytes[offset + 1] ?? 0) << 8) |
      ((bytes[offset + 2] ?? 0) << 16) |
      ((bytes[offset + 3] ?? 0) << 24)) >>> 0
  );
}

function uint32BE(bytes: Uint8Array, offset: number): number | undefined {
  if (offset < 0 || offset + 4 > bytes.length) return undefined;
  return (
    (((bytes[offset] ?? 0) << 24) |
      ((bytes[offset + 1] ?? 0) << 16) |
      ((bytes[offset + 2] ?? 0) << 8) |
      (bytes[offset + 3] ?? 0)) >>> 0
  );
}

function ascii(bytes: Uint8Array, offset: number, length: number): string | undefined {
  if (offset < 0 || offset + length > bytes.length) return undefined;
  return String.fromCharCode(...bytes.subarray(offset, offset + length));
}

function parsePng(bytes: Uint8Array): AssetVisualMetadata | undefined {
  if (bytes.length < 24 || ascii(bytes, 1, 3) !== "PNG") return undefined;
  const width = uint32BE(bytes, 16);
  const height = uint32BE(bytes, 20);
  if (width === undefined || height === undefined || width === 0 || height === 0) return undefined;
  let frameCount = 1;
  let offset = 8;
  while (offset + 12 <= bytes.length) {
    const length = uint32BE(bytes, offset);
    const type = ascii(bytes, offset + 4, 4);
    if (length === undefined || type === undefined) break;
    if (type === "acTL" && offset + 12 + length <= bytes.length) {
      const detected = uint32BE(bytes, offset + 8);
      if (detected !== undefined && detected > 0) frameCount = detected;
    }
    offset += 12 + length;
    if (type === "IEND") break;
  }
  return { format: "png", width, height, frameCount, animated: frameCount > 1 };
}

function parseJpeg(bytes: Uint8Array): AssetVisualMetadata | undefined {
  if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) return undefined;
  let offset = 2;
  while (offset + 3 < bytes.length) {
    if (bytes[offset] !== 0xff) {
      offset += 1;
      continue;
    }
    while (offset < bytes.length && bytes[offset] === 0xff) offset += 1;
    const marker = bytes[offset];
    if (marker === undefined) break;
    offset += 1;
    if (marker === 0xd8 || marker === 0xd9 || (marker >= 0xd0 && marker <= 0xd7)) continue;
    const length = uint16LE(bytes, offset);
    const segmentLength = length === undefined ? undefined : ((length >>> 8) | ((length & 0xff) << 8));
    if (segmentLength === undefined || segmentLength < 2 || offset + segmentLength > bytes.length) break;
    const isFrame =
      (marker >= 0xc0 && marker <= 0xc3) ||
      (marker >= 0xc5 && marker <= 0xc7) ||
      (marker >= 0xc9 && marker <= 0xcb) ||
      (marker >= 0xcd && marker <= 0xcf);
    if (isFrame && segmentLength >= 7) {
      const height = (((bytes[offset + 3] ?? 0) << 8) | (bytes[offset + 4] ?? 0)) >>> 0;
      const width = (((bytes[offset + 5] ?? 0) << 8) | (bytes[offset + 6] ?? 0)) >>> 0;
      if (width > 0 && height > 0) return { format: "jpeg", width, height, frameCount: 1, animated: false };
    }
    offset += segmentLength;
    if (marker === 0xda || marker === 0xd9) break;
  }
  return undefined;
}

function skipGifSubBlocks(bytes: Uint8Array, start: number): number {
  let offset = start;
  while (offset < bytes.length) {
    const length = bytes[offset];
    offset += 1;
    if (length === undefined || length === 0) return offset;
    offset += length;
  }
  return bytes.length;
}

function parseGif(bytes: Uint8Array): AssetVisualMetadata | undefined {
  const signature = ascii(bytes, 0, 6);
  if (signature !== "GIF87a" && signature !== "GIF89a") return undefined;
  const width = uint16LE(bytes, 6);
  const height = uint16LE(bytes, 8);
  if (width === undefined || height === undefined || width === 0 || height === 0) return undefined;
  let offset = 13;
  const packed = bytes[10] ?? 0;
  if ((packed & 0x80) !== 0) offset += 3 * (1 << ((packed & 0x07) + 1));
  let frameCount = 0;
  while (offset < bytes.length) {
    const block = bytes[offset];
    offset += 1;
    if (block === 0x3b) break;
    if (block === 0x2c) {
      if (offset + 9 > bytes.length) break;
      const localPacked = bytes[offset + 8] ?? 0;
      offset += 9;
      if ((localPacked & 0x80) !== 0) offset += 3 * (1 << ((localPacked & 0x07) + 1));
      if (offset >= bytes.length) break;
      offset += 1;
      offset = skipGifSubBlocks(bytes, offset);
      frameCount += 1;
    } else if (block === 0x21) {
      if (offset >= bytes.length) break;
      offset += 1;
      offset = skipGifSubBlocks(bytes, offset);
    } else {
      break;
    }
  }
  const count = Math.max(1, frameCount);
  return { format: "gif", width, height, frameCount: count, animated: count > 1 };
}

function parseWebp(bytes: Uint8Array): AssetVisualMetadata | undefined {
  if (ascii(bytes, 0, 4) !== "RIFF" || ascii(bytes, 8, 4) !== "WEBP") return undefined;
  let offset = 12;
  let width: number | undefined;
  let height: number | undefined;
  let frameCount = 0;
  let animated = false;
  while (offset + 8 <= bytes.length) {
    const type = ascii(bytes, offset, 4);
    const length = uint32LE(bytes, offset + 4);
    if (type === undefined || length === undefined || offset + 8 + length > bytes.length) break;
    const data = offset + 8;
    if (type === "VP8X" && length >= 10) {
      const flags = bytes[data] ?? 0;
      const w = uint24LE(bytes, data + 4);
      const h = uint24LE(bytes, data + 7);
      if (w !== undefined && h !== undefined) {
        width = w + 1;
        height = h + 1;
      }
      animated = (flags & 0x02) !== 0;
    } else if (type === "VP8 " && length >= 10 && ascii(bytes, data + 3, 3) === "\x9d\x01*") {
      width = uint16LE(bytes, data + 6);
      height = uint16LE(bytes, data + 8);
      if (width !== undefined) width &= 0x3fff;
      if (height !== undefined) height &= 0x3fff;
    } else if (type === "VP8L" && length >= 5 && bytes[data] === 0x2f) {
      const bits = [bytes[data + 1] ?? 0, bytes[data + 2] ?? 0, bytes[data + 3] ?? 0, bytes[data + 4] ?? 0];
      width = 1 + ((bits[0] ?? 0) | (((bits[1] ?? 0) & 0x3f) << 8));
      height = 1 + (((bits[1] ?? 0) >> 6) | ((bits[2] ?? 0) << 2) | (((bits[3] ?? 0) & 0xf) << 10));
    } else if (type === "ANMF") {
      frameCount += 1;
      animated = true;
    }
    offset += 8 + length + (length & 1);
  }
  if (width === undefined || height === undefined || width <= 0 || height <= 0) return undefined;
  const count = Math.max(1, frameCount);
  return { format: "webp", width, height, frameCount: count, animated: animated || count > 1 };
}

function parseBmp(bytes: Uint8Array): AssetVisualMetadata | undefined {
  if (ascii(bytes, 0, 2) !== "BM" || bytes.length < 26) return undefined;
  const width = uint32LE(bytes, 18);
  const rawHeight = uint32LE(bytes, 22);
  if (width === undefined || rawHeight === undefined || width === 0 || rawHeight === 0) return undefined;
  const height = rawHeight > 0x7fffffff ? 0x100000000 - rawHeight : rawHeight;
  if (height <= 0) return undefined;
  return { format: "bmp", width, height, frameCount: 1, animated: false };
}

/** 只解析容器头信息，不解码像素，适合在扫描阶段批量调用。 */
export function parseAssetVisualMetadata(bytes: Uint8Array): AssetVisualMetadata | undefined {
  return parsePng(bytes) ?? parseJpeg(bytes) ?? parseGif(bytes) ?? parseWebp(bytes) ?? parseBmp(bytes);
}

function numericValue(raw: string | undefined): VisualPropertyValue {
  if (raw === undefined) return { raw: null, value: null };
  const trimmed = raw.trim();
  if (!/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/u.test(trimmed)) {
    return { raw: trimmed, value: null };
  }
  const value = Number(trimmed);
  return Number.isFinite(value) ? { raw: trimmed, value } : { raw: trimmed, value: null };
}

function valueFromProperties(
  properties: ReadonlyMap<string, string>,
  ...keys: readonly string[]
): VisualPropertyValue {
  for (const key of keys) {
    const value = properties.get(key.toLocaleLowerCase("en"));
    if (value !== undefined) return numericValue(value);
  }
  return { raw: null, value: null };
}

function stringValue(properties: ReadonlyMap<string, string>, ...keys: readonly string[]): VisualStringValue {
  for (const key of keys) {
    const value = properties.get(key.toLocaleLowerCase("en"));
    if (value !== undefined) return { raw: value.trim() };
  }
  return { raw: null };
}

// 每份只读快照各自持有反查表，项目重扫后不复用旧引用或属性。
function buildVisualLookup(index: ProjectIndex) {
  const symbols = new Map<string, ProjectSymbol>();
  const assets = new Map<string, string>();
  for (const symbol of index.symbols) {
    if (!symbols.has(symbol.symbolId)) symbols.set(symbol.symbolId, symbol);
    if (symbol.kind === "asset") {
      const key = pathKey(symbol.path);
      if (!assets.has(key)) assets.set(key, symbol.symbolId);
    }
  }
  const uses = new Map<string, ProjectReference[]>();
  for (const reference of index.references) {
    if (reference.kind !== "assetUse") continue;
    for (const id of reference.resolvedSymbolIds) {
      const list = uses.get(id);
      if (list) list.push(reference);
      else uses.set(id, [reference]);
    }
  }
  const sections = new Map<string, ReadonlyMap<string, string>>();
  const contexts = new Map<string, readonly AssetUseContext[]>();
  return { symbols, assets, uses, sections, contexts };
}

const visualLookups = new WeakMap<ProjectIndex, ReturnType<typeof buildVisualLookup>>();
function visualLookup(index: ProjectIndex) {
  let lookup = visualLookups.get(index);
  if (!lookup) {
    lookup = buildVisualLookup(index);
    visualLookups.set(index, lookup);
  }
  return lookup;
}

const emptyProperties: ReadonlyMap<string, string> = new Map();
function effectiveProperties(index: ProjectIndex, path: string, section: string | undefined): ReadonlyMap<string, string> {
  if (section === undefined) return emptyProperties;
  const cache = visualLookup(index).sections;
  const key = pathKey(path) + "\0" + section.toLocaleLowerCase("en");
  const cached = cache.get(key);
  if (cached) return cached;
  try {
    const effective = resolveEffective(index, path, section);
    const properties = new Map(effective.properties.map((property) => [property.key.toLocaleLowerCase("en"), property.value]));
    cache.set(key, properties);
    return properties;
  } catch {
    return emptyProperties;
  }
}

interface AssetUseContext {
  readonly path: string;
  readonly section: string | undefined;
  readonly symbolKind: string;
  readonly symbolName: string;
  readonly propertyKey: string;
}

function contextIdentity(section: string | undefined): Pick<AssetUseContext, "symbolKind" | "symbolName"> {
  if (section === undefined) return { symbolKind: "file", symbolName: "" };
  const match = /^(turret|projectile|effect|decal|animation|attachment|leg|arm)_(.+)$/iu.exec(section);
  return match?.[1] === undefined || match[2] === undefined
    ? { symbolKind: "section", symbolName: section }
    : { symbolKind: match[1].toLocaleLowerCase("en"), symbolName: match[2] };
}

function directContext(index: ProjectIndex, reference: ProjectReference): AssetUseContext | undefined {
  const symbol = visualLookup(index).symbols.get(reference.sourceSymbolId);
  if (symbol === undefined) return undefined;
  return { path: reference.consumerPath ?? symbol.path,
    section: reference.section ?? symbol.section,
    ...contextIdentity(reference.section ?? symbol.section), propertyKey: reference.propertyKey ?? "" };
}

function effectiveContexts(index: ProjectIndex, references: readonly ProjectReference[]): readonly AssetUseContext[] {
  const effective = references.filter((reference) => reference.effective !== false && reference.consumerPath !== undefined);
  const contexts = new Map<string, AssetUseContext>();
  for (const reference of effective.length > 0 ? effective : references) {
    const context = directContext(index, reference);
    if (context === undefined) continue;
    contexts.set(`${pathKey(context.path)}\0${context.section ?? ""}\0${context.propertyKey}`, context);
  }
  return [...contexts.values()].sort((left, right) => left.path.localeCompare(right.path, "en") ||
    (left.section ?? "").localeCompare(right.section ?? "", "en") || left.propertyKey.localeCompare(right.propertyKey, "en"));
}

function assetForPath(index: ProjectIndex, assetPath: string): IndexedAsset | undefined {
  const key = pathKey(assetPath);
  return index.assets.find((asset) => pathKey(asset.path) === key);
}

const EMPTY_VISUAL_PROPERTY: VisualPropertyValue = { raw: null, value: null };

function numberOrDefault(property: VisualPropertyValue, fallback: number): number | null {
  return property.raw === null ? fallback : property.value;
}

function usageFor(context: AssetUseContext): AssetVisualUsage {
  if (context.symbolKind === "turret" || context.propertyKey.toLocaleLowerCase("en").includes("turret")) return "turret";
  if (context.symbolKind === "effect") return "effect";
  if (context.symbolKind === "decal") return "decal";
  if (context.symbolKind === "projectile") return "projectile";
  if (context.section?.toLocaleLowerCase("en") === "graphics") return "graphics";
  return "other";
}

function roundDisplay(value: number): number {
  return Math.round(value * 10_000) / 10_000;
}

function roundNullable(value: number | null): number | null {
  return value === null ? null : roundDisplay(value);
}

function displayMetrics(
  frameWidth: number,
  frameHeight: number,
  scaleFactorX: number | null,
  scaleFactorY: number | null,
  tileSizePx: number,
): AssetVisualDisplay {
  const widthPx = scaleFactorX === null ? null : frameWidth * scaleFactorX;
  const heightPx = scaleFactorY === null ? null : frameHeight * scaleFactorY;
  return {
    scaleFactor: scaleFactorX !== null && scaleFactorX === scaleFactorY ? roundDisplay(scaleFactorX) : null,
    scaleFactorX: roundNullable(scaleFactorX),
    scaleFactorY: roundNullable(scaleFactorY),
    widthPx: roundNullable(widthPx),
    heightPx: roundNullable(heightPx),
    widthTiles: widthPx === null ? null : roundDisplay(widthPx / tileSizePx),
    heightTiles: heightPx === null ? null : roundDisplay(heightPx / tileSizePx),
  };
}

function describeReference(
  index: ProjectIndex,
  asset: IndexedAsset,
  context: AssetUseContext,
  tileSizePx: number,
  globalScale: number,
): AssetVisualReference | undefined {
  const container = asset.visual;
  if (container === undefined) return undefined;
  const section = context.section;
  const primary = effectiveProperties(index, context.path, section);
  const usage = usageFor(context);
  const graphics = usage === "turret" || usage === "graphics" ? effectiveProperties(index, context.path, "graphics") : emptyProperties;
  const core = effectiveProperties(index, context.path, "core");
  const propertyKey = context.propertyKey;
  const frameProperties = usage === "graphics" || usage === "effect" || usage === "decal"
    ? primary
    : new Map<string, string>();
  const totalFrames = valueFromProperties(frameProperties, "total_frames", "totalFrames");
  const explicitFrameWidth = valueFromProperties(frameProperties, "frame_width", "frameWidth");
  const explicitFrameHeight = valueFromProperties(frameProperties, "frame_height", "frameHeight");
  const graphicKey = propertyKey.toLowerCase();
  const usesFrames = usage === "effect" || usage === "decal" || (usage === "graphics" &&
    (graphicKey === "image" || (graphicKey === "image_shadow" && graphics.get("image_shadow_frames")?.toLowerCase() === "true")));
  const count = usesFrames && totalFrames.value !== null && Number.isInteger(totalFrames.value) && totalFrames.value > 0
    ? totalFrames.value
    : 1;
  const frameWidth = usesFrames && explicitFrameWidth.value !== null && explicitFrameWidth.value > 0
    ? Math.max(1, Math.trunc(explicitFrameWidth.value))
    : usesFrames
      ? Math.max(1, Math.trunc(container.width / count))
      : container.width;
  const frameHeight = usesFrames && explicitFrameHeight.value !== null && explicitFrameHeight.value > 0
    ? Math.max(1, Math.trunc(explicitFrameHeight.value))
    : container.height;
  const scaleImagesTo = usage === "graphics"
    ? valueFromProperties(primary, "scaleImagesTo", "scale_images_to")
    : EMPTY_VISUAL_PROPERTY;
  const imageScale = usage === "graphics" || usage === "decal"
    ? valueFromProperties(primary, "imageScale", "image_scale")
    : EMPTY_VISUAL_PROPERTY;
  const scaleTurretImagesTo = usage === "turret"
    ? valueFromProperties(graphics, "scaleTurretImagesTo", "scale_turret_images_to")
    : EMPTY_VISUAL_PROPERTY;
  const turretImageScale = usage === "turret"
    ? valueFromProperties(graphics, "turretImageScale", "turret_image_scale")
    : EMPTY_VISUAL_PROPERTY;
  const imageScaleX = usage === "decal" ? valueFromProperties(primary, "imageScaleX", "image_scale_x") : EMPTY_VISUAL_PROPERTY;
  const imageScaleY = usage === "decal" ? valueFromProperties(primary, "imageScaleY", "image_scale_y") : EMPTY_VISUAL_PROPERTY;
  const drawSize = usage === "projectile" ? valueFromProperties(primary, "drawSize", "draw_size") : EMPTY_VISUAL_PROPERTY;
  const coreGlobalScale = valueFromProperties(core, "globalScale", "global_scale");
  const coreScale = numberOrDefault(coreGlobalScale, 1);
  const effectiveGlobalScale = coreScale === null ? null : coreScale * globalScale;
  const radius = valueFromProperties(core, "radius");
  const animation = {
    frameStart: valueFromProperties(primary, "animateFrameStart", "animate_frame_start"),
    frameEnd: valueFromProperties(primary, "animateFrameEnd", "animate_frame_end"),
    frameSpeed: valueFromProperties(primary, "animateFrameSpeed", "animate_frame_speed"),
    looping: stringValue(primary, "animateFrameLooping", "animate_frame_looping"),
    pingPong: stringValue(primary, "animateFramePingPong", "animate_frame_ping_pong", "pingPong"),
  };
  const effect = {
    scaleFrom: usage === "effect" ? valueFromProperties(primary, "scaleFrom", "scale_from") : EMPTY_VISUAL_PROPERTY,
    scaleTo: usage === "effect" ? valueFromProperties(primary, "scaleTo", "scale_to") : EMPTY_VISUAL_PROPERTY,
    life: usage === "effect" ? valueFromProperties(primary, "life") : EMPTY_VISUAL_PROPERTY,
    fadeInTime: usage === "effect" ? valueFromProperties(primary, "fadeInTime", "fade_in_time") : EMPTY_VISUAL_PROPERTY,
    fadeOut: usage === "effect" ? stringValue(primary, "fadeOut", "fade_out") : { raw: null },
    attachedToUnit: usage === "effect" ? stringValue(primary, "attachedToUnit", "attached_to_unit") : { raw: null },
    liveAfterAttachedDies: usage === "effect" ? stringValue(primary, "liveAfterAttachedDies", "live_after_attached_dies") : { raw: null },
    drawUnderUnits: usage === "effect" ? stringValue(primary, "drawUnderUnits", "draw_under_units") : { raw: null },
    createWhenOverLand: usage === "effect" ? stringValue(primary, "createWhenOverLand", "create_when_over_land") : { raw: null },
    createWhenOverLiquid: usage === "effect" ? stringValue(primary, "createWhenOverLiquid", "create_when_over_liquid") : { raw: null },
  };

  let scaleFactorX: number | null = 1;
  let scaleFactorY: number | null = 1;
  let endScaleFactor: number | null = null;
  if (usage === "graphics" || usage === "turret") {
    const targetSize = usage === "turret" ? scaleTurretImagesTo : scaleImagesTo;
    const targetScale = usage === "turret" ? turretImageScale : imageScale;
    const targetScaleValue = numberOrDefault(targetScale, 1);
    if ((targetSize.raw !== null && targetSize.value === null) || targetScaleValue === null) {
      scaleFactorX = null;
      scaleFactorY = null;
    } else if (targetSize.value !== null && targetSize.value > 0) {
      const factor = effectiveGlobalScale === null
        ? null
        : (targetSize.value * effectiveGlobalScale / frameWidth) * targetScaleValue;
      scaleFactorX = factor;
      scaleFactorY = factor;
    } else {
      scaleFactorX = targetScaleValue;
      scaleFactorY = targetScaleValue;
    }
  } else if (usage === "effect") {
    scaleFactorX = numberOrDefault(effect.scaleFrom, 1);
    scaleFactorY = scaleFactorX;
    endScaleFactor = numberOrDefault(effect.scaleTo, 1);
  } else if (usage === "decal") {
    const base = numberOrDefault(imageScale, 1);
    const x = numberOrDefault(imageScaleX, 1);
    const y = numberOrDefault(imageScaleY, 1);
    scaleFactorX = base === null || x === null ? null : base * x;
    scaleFactorY = base === null || y === null ? null : base * y;
  } else if (usage === "projectile") {
    const size = numberOrDefault(drawSize, 1);
    const factor = size === null || effectiveGlobalScale === null ? null : size * effectiveGlobalScale;
    scaleFactorX = factor;
    scaleFactorY = factor;
  }
  const display = displayMetrics(frameWidth, frameHeight, scaleFactorX, scaleFactorY, tileSizePx);
  const displayEnd = usage === "effect"
    ? displayMetrics(frameWidth, frameHeight, endScaleFactor, endScaleFactor, tileSizePx)
    : null;
  const runtimeRadiusPx = radius.value === null || coreScale === null
    ? null
    : Math.trunc(radius.value * coreScale);
  const notes: string[] = [];
  if (usesFrames && totalFrames.raw === null) notes.push("引擎默认 total_frames=1；未从配置猜测图集帧数");
  if (usage === "turret") notes.push("炮塔图像按原版使用整张纹理作为单帧，并以整图宽度作为 scaleTurretImagesTo 的分母");
  if (animation.frameStart.raw !== null || animation.frameEnd.raw !== null || animation.frameSpeed.raw !== null) {
    notes.push("引用节包含逐帧动画参数；运行时帧推进仍取决于 Effect/Animation 的生命周期");
  }
  if (display.widthPx === null || display.heightPx === null) notes.push("缩放表达式不是可直接求值的数字，显示尺寸保持未知");
  if (coreGlobalScale.raw !== null && coreGlobalScale.value === null) notes.push("core.globalScale 不是可直接求值的数字，相关运行时尺寸保持未知");
  if (container.animated) notes.push("文件容器本身包含动画帧；RWMod 图集帧数仍以 total_frames/frame_width 为准");
  return {
    path: context.path,
    section: section ?? null,
    symbolKind: context.symbolKind,
    symbolName: context.symbolName,
    propertyKey,
    usage,
    container,
    totalFrames,
    frameWidth: { raw: explicitFrameWidth.raw, value: explicitFrameWidth.value ?? frameWidth },
    frameHeight: { raw: explicitFrameHeight.raw, value: explicitFrameHeight.value ?? frameHeight },
    scaleImagesTo,
    imageScale,
    scaleTurretImagesTo,
    turretImageScale,
    imageScaleX,
    imageScaleY,
    drawSize,
    coreGlobalScale,
    radius,
    animation,
    effect,
    tileSizePx,
    globalScale,
    effectiveGlobalScale,
    frame: {
      count,
      widthPx: frameWidth,
      heightPx: frameHeight,
      widthTiles: roundDisplay(frameWidth / tileSizePx),
      heightTiles: roundDisplay(frameHeight / tileSizePx),
    },
    display,
    displayEnd,
    runtimeRadiusPx,
    radiusTiles: runtimeRadiusPx === null ? null : roundDisplay(runtimeRadiusPx / tileSizePx),
    notes,
  };
}

export function describeAssetVisual(
  index: ProjectIndex,
  assetPath: string,
  options: DescribeAssetVisualOptions = {},
): AssetVisualDescription {
  const tileSizePx = options.tileSizePx ?? DEFAULT_TILE_SIZE_PX;
  const globalScale = options.globalScale ?? 1;
  const maxReferences = options.maxReferences ?? 20;
  if (!Number.isFinite(tileSizePx) || tileSizePx <= 0) throw new Error("tileSizePx 必须是正数");
  if (!Number.isFinite(globalScale) || globalScale <= 0) throw new Error("globalScale 必须是正数");
  if (!Number.isInteger(maxReferences) || maxReferences < 1 || maxReferences > 1000) {
    throw new Error("maxReferences 必须是 1 到 1000 的整数");
  }
  const asset = assetForPath(index, assetPath);
  if (asset === undefined) throw new Error(`项目中不存在素材：${assetPath}`);
  let contexts: readonly AssetUseContext[] = [];
  if (asset.visual) {
    const lookup = visualLookup(index);
    const id = lookup.assets.get(pathKey(asset.path));
    if (id !== undefined) {
      contexts = lookup.contexts.get(id) ?? effectiveContexts(index, lookup.uses.get(id) ?? []);
      lookup.contexts.set(id, contexts);
    }
  }
  // 总数来自去重后的有效引用，只计算当前页的尺寸、动画和缩放。
  const references = contexts.slice(0, maxReferences)
    .map((context) => describeReference(index, asset, context, tileSizePx, globalScale))
    .filter((item): item is AssetVisualReference => item !== undefined);
  const warnings: string[] = [];
  if (asset.visual === undefined) warnings.push("该素材不是已支持的栅格图像，无法从头信息得到像素尺寸");
  if (references.length === 0) warnings.push("没有解析到指向该素材的本地 assetUse 引用");
  return {
    path: asset.path,
    contentHash: asset.contentHash,
    size: asset.size,
    visual: asset.visual ?? null,
    tileSizePx,
    globalScale,
    referenceCount: contexts.length,
    truncated: contexts.length > maxReferences,
    references,
    warnings,
  };
}

/** 将视觉元数据安全地放入 ProjectSymbol.metadata 的 JsonValue。 */
export function visualMetadataJson(metadata: AssetVisualMetadata): Readonly<Record<string, import("@rwmod/schema").JsonValue>> {
  return {
    format: metadata.format,
    width: metadata.width,
    height: metadata.height,
    frameCount: metadata.frameCount,
    animated: metadata.animated,
  };
}

/** 供 CLI/MCP 过滤时使用的简单扩展名提示。 */
export function isRasterAssetPath(path: string): boolean {
  return [".png", ".jpg", ".jpeg", ".gif", ".webp", ".bmp"].includes(extname(path).toLocaleLowerCase("en"));
}
