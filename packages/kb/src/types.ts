import type {
  EvidenceRecord,
  FactRecord,
  GameVersionSchema,
  SourceKindSchema,
  SourceLicenseSchema,
  SourceRecord,
} from "@rwmod/schema";
import type { z } from "zod";

export interface SourceDefinition {
  readonly sourceId: string;
  readonly kind: z.infer<typeof SourceKindSchema>;
  readonly title: string;
  readonly path: string;
  readonly location?: string | undefined;
  readonly license: z.infer<typeof SourceLicenseSchema>;
  readonly redistribution: SourceRecord["redistribution"];
  readonly gameVersions: readonly z.infer<typeof GameVersionSchema>[];
  readonly trust: SourceRecord["trust"];
}

export interface RejectionRecord {
  readonly rejectionId: string;
  readonly sourceId: string;
  readonly locator: string;
  readonly reason:
    | "promptInjection"
    | "formula"
    | "macro"
    | "externalLink"
    | "missingIdentifier"
    | "unsupportedShape"
    | "invalidEncoding"
    | "oversized"
    | "adapterError";
  readonly excerpt: string;
  readonly excerptHash: string;
}

export interface IgnoredRecord {
  readonly sourceId: string;
  readonly locator: string;
  readonly reason: "empty" | "comment" | "heading" | "narrative" | "metadata" | "duplicate";
}

export interface AdapterAccounting {
  readonly observed: number;
  readonly accepted: number;
  readonly rejected: number;
  readonly ignored: number;
}

export interface AdapterResult {
  readonly source: SourceRecord;
  readonly facts: readonly FactRecord[];
  readonly evidence: readonly EvidenceRecord[];
  readonly rejections: readonly RejectionRecord[];
  readonly ignored: readonly IgnoredRecord[];
  readonly accounting: AdapterAccounting;
}

export interface SourceAdapter {
  readonly kinds: readonly SourceDefinition["kind"][];
  ingest(definition: SourceDefinition, contentHash: string): Promise<AdapterResult>;
}
