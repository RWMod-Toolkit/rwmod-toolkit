import { extname } from "node:path";
import { kernel } from "@rwmod/parser";
import { nativeProject } from "./analysis.js";
import type { ProjectIndex } from "./types.js";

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

export function parseAssetVisualMetadata(bytes: Uint8Array): AssetVisualMetadata | undefined {
  const metadata = kernel.assetMetadata(bytes);
  return metadata ? JSON.parse(metadata) : undefined;
}

export function describeAssetVisual(index: ProjectIndex, assetPath: string,
  options: DescribeAssetVisualOptions = {}): AssetVisualDescription {
  const limit = options.maxReferences ?? 20;
  if (!Number.isInteger(limit) || limit < 1 || limit > 1000) throw new Error("maxReferences 必须是 1 到 1000 的整数");
  return JSON.parse(nativeProject(index).visual(assetPath, options.tileSizePx ?? DEFAULT_TILE_SIZE_PX,
    options.globalScale ?? 1, limit));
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
