import type { ByteSpan, RwmodDocument } from "@rwmod/parser";
import type { Diagnostic, JsonValue, ProjectConfig } from "@rwmod/schema";

export type ProjectSymbolKind =
  | "file"
  | "section"
  | "unit"
  | "turret"
  | "projectile"
  | "action"
  | "effect"
  | "leg"
  | "arm"
  | "attachment"
  | "animation"
  | "decal"
  | "resource"
  | "memory"
  | "tag"
  | "asset";

export type ProjectReferenceKind =
  | "contains"
  | "fileInherits"
  | "sectionInherits"
  | "unitRef"
  | "entityRef"
  | "memoryRead"
  | "memoryWrite"
  | "tagUse"
  | "resourceUse"
  | "assetUse";

export interface IndexedConfigFile {
  readonly path: string;
  readonly absolutePath: string;
  readonly contentHash: string;
  readonly size: number;
  readonly document: RwmodDocument;
}

export interface IndexedAsset {
  readonly path: string;
  readonly absolutePath: string;
  readonly contentHash: string;
  readonly size: number;
  readonly visual?: import("./asset-visual.js").AssetVisualMetadata;
}

export interface ProjectSymbol {
  readonly symbolId: string;
  readonly kind: ProjectSymbolKind;
  readonly name: string;
  readonly path: string;
  readonly section?: string;
  readonly range?: ByteSpan;
  readonly metadata: Readonly<Record<string, JsonValue>>;
}

export interface ProjectReference {
  readonly referenceId: string;
  readonly kind: ProjectReferenceKind;
  readonly sourceSymbolId: string;
  readonly path: string;
  readonly propertyKey?: string;
  readonly consumerPath?: string;
  readonly section?: string;
  readonly sourceSection?: string;
  /** 有效引用的目标 token 在原文中的范围；宏间接引用仅保留整个值范围。 */
  readonly valueRange?: ByteSpan;
  readonly indirect?: boolean;
  readonly effective?: boolean;
  readonly target: string;
  readonly targetKind?: ProjectSymbolKind;
  readonly range?: ByteSpan;
  readonly external: boolean;
  /** CORE/SHARED 等原版命名空间；动态引用没有该字段。 */
  readonly externalNamespace?: "CORE" | "SHARED";
  readonly resolvedSymbolIds: readonly string[];
}

export interface ProjectIndex {
  readonly config: ProjectConfig;
  readonly configPath: string;
  readonly root: string;
  readonly projectHash: string;
  readonly configFiles: readonly IndexedConfigFile[];
  readonly assets: readonly IndexedAsset[];
  readonly symbols: readonly ProjectSymbol[];
  readonly references: readonly ProjectReference[];
  readonly diagnostics: readonly Diagnostic[];
}

export interface EffectiveProperty {
  readonly section: string;
  readonly key: string;
  readonly value: string;
  readonly sourcePath: string;
  readonly sourceSection: string;
  readonly sourceKey: string;
  /** range 对应的 UTF-8 源文本，包括多行值的三引号。 */
  readonly rawValue: string;
  readonly range: ByteSpan;
  readonly overridden: readonly {
    readonly sourcePath: string;
    readonly range: ByteSpan;
    readonly value: string;
  }[];
}

export interface EffectiveResult {
  readonly path: string;
  readonly inheritanceOrder: readonly string[];
  readonly loadable: boolean;
  readonly sections: readonly { readonly name: string; readonly path: string; readonly range: ByteSpan }[];
  readonly properties: readonly EffectiveProperty[];
  readonly diagnostics: readonly Diagnostic[];
}

export interface ScanOptions {
  readonly signal?: AbortSignal;
  readonly includeOrphanAssetDiagnostics?: boolean;
}
