import { createRequire } from "node:module";
import type { RwmodDocument } from "./types.js";

export interface NativeProject {
  info(): string;
  commit(id: string, changes: { path: string; source?: Uint8Array }[]): void;
  records(field: string): string;
  document(index: number): { source: Uint8Array; metadata: string };
  symbols(): string;
  inheritance(): string;
  analyze(orphans: boolean): string;
  resolve(path: string): string;
  complete(hash: string, diagnostics: string, symbols?: string, references?: string): void;
  query(kind: string, input: string): string;
  batch(requests: string): string;
  timing(input: string, paths: readonly string[] | undefined, limit: number, offset: number): string;
  diff(after: NativeProject): string;
  visual(path: string, tile: number, scale: number, limit: number): string;
  unitActions(query: string): string;
}

export interface NativeKnowledge {
  version(): number;
  query(input: string): string;
  facts(identifiers: readonly string[]): string;
  close(): void;
}

export const kernel: {
  NativeKnowledge: new (path: string, check: boolean) => NativeKnowledge;
  scan(config: string, path: string, root: string, mode: string, orphans: boolean,
    overlay: {path: string; source?: Uint8Array}[], previous?: NativeProject, signal?: AbortSignal): Promise<NativeProject>;
  parseDocument(source: Uint8Array): string;
  packProject(path: string, output?: string): string;
  simulatorInput(path: string, directory: boolean): boolean;
  applyEdits(source: Uint8Array, edits: {startByte: number; endByte: number; content: Uint8Array}[]): Uint8Array;
  createUnitSource(template: Uint8Array, name: string, properties: string): Uint8Array;
  configEdits(source: Uint8Array, op: string, selector: string, value?: string): string;
  assetMetadata(source: Uint8Array): string | null;
  NativeProject: new (config: string, files: { path: string; contentHash: string; source: Uint8Array }[], assets: string) => NativeProject;
} = createRequire(import.meta.url)("../dist/rwmod.node");

export function parseRwmod(source: Uint8Array): RwmodDocument {
  const document = JSON.parse(kernel.parseDocument(source)) as Omit<RwmodDocument, "source">;
  return { source, ...document };
}
