import {
  canonicalJson,
  GraphBridgeEvidenceSchema,
  makeStableId,
  type GraphBridgeEvidence,
  type JsonValue,
} from "@rwmod/schema";
import { normalizeRelativePath, pathKey } from "./paths.js";
import {
  queryRwmodCodeGraph,
  type RwmodCodeGraphStatus,
} from "./codegraph.js";
import { scanProject } from "./scan.js";
import type { ProjectIndex, ProjectSymbol, ProjectSymbolKind } from "./types.js";

export interface GraphBridgeNodeOptions {
  readonly specId?: string;
  readonly specIds?: Readonly<Record<string, string>>;
  readonly originalKey?: string;
}

export interface GraphBridgeSkip {
  readonly graphNodeId: string | null;
  readonly reason:
    | "invalid_node"
    | "missing_spec_id"
    | "missing_range"
    | "path_outside_mod_root"
    | "symbol_not_found";
  readonly message: string;
}

export interface GraphBridgeProductionResult {
  readonly projectId: string;
  readonly projectHash: string;
  readonly status: RwmodCodeGraphStatus;
  readonly evidence: readonly GraphBridgeEvidence[];
  readonly skipped: readonly GraphBridgeSkip[];
}

export interface GraphBridgeRejection {
  readonly bridgeId: string | null;
  readonly reason:
    | "invalid_schema"
    | "project_mismatch"
    | "project_hash_mismatch"
    | "game_version_mismatch"
    | "path_not_indexed"
    | "symbol_mismatch"
    | "range_mismatch";
  readonly message: string;
}

export interface GraphBridgeConsumptionResult {
  readonly accepted: readonly GraphBridgeEvidence[];
  readonly rejected: readonly GraphBridgeRejection[];
}

function record(value: unknown): Readonly<Record<string, unknown>> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? value as Readonly<Record<string, unknown>>
    : undefined;
}

function text(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function nodeMetadata(node: Readonly<Record<string, unknown>>): Readonly<Record<string, unknown>> {
  return record(node["metadata"]) ?? {};
}

function graphPrefix(status: RwmodCodeGraphStatus): string {
  return normalizeRelativePath(
    status.projectRoot === status.modRoot
      ? "."
      : status.modRoot.slice(status.projectRoot.length + 1).replaceAll("\\", "/"),
  );
}

function graphPathToModPath(status: RwmodCodeGraphStatus, input: string): string | undefined {
  const normalized = input.replaceAll("\\", "/").replace(/^\.\//u, "");
  const prefix = graphPrefix(status);
  if (prefix !== ".") {
    const lower = normalized.toLocaleLowerCase("en");
    const prefixLower = prefix.toLocaleLowerCase("en");
    if (lower !== prefixLower && !lower.startsWith(`${prefixLower}/`)) return undefined;
    return normalizeRelativePath(normalized.slice(prefix.length).replace(/^\//u, ""));
  }
  try {
    return normalizeRelativePath(normalized);
  } catch {
    return undefined;
  }
}

function rangeFrom(value: unknown): GraphBridgeEvidence["range"] | undefined {
  const object = record(value);
  if (object === undefined
    || typeof object["startByte"] !== "number"
    || typeof object["endByte"] !== "number"
    || !Number.isInteger(object["startByte"])
    || !Number.isInteger(object["endByte"])
    || object["startByte"] < 0
    || object["endByte"] < object["startByte"]) {
    return undefined;
  }
  const optional = (key: string, positive = false): number | undefined => {
    const item = object[key];
    if (typeof item !== "number" || !Number.isInteger(item) || item < (positive ? 1 : 0)) return undefined;
    return item;
  };
  return {
    startByte: object["startByte"],
    endByte: object["endByte"],
    ...(optional("startLine", true) === undefined ? {} : { startLine: optional("startLine", true) }),
    ...(optional("startColumn") === undefined ? {} : { startColumn: optional("startColumn") }),
    ...(optional("endLine", true) === undefined ? {} : { endLine: optional("endLine", true) }),
    ...(optional("endColumn") === undefined ? {} : { endColumn: optional("endColumn") }),
  };
}

function rangeOverlaps(
  left: GraphBridgeEvidence["range"],
  right: NonNullable<ProjectSymbol["range"]>,
): boolean {
  return left.startByte <= right.endByte && right.startByte <= left.endByte;
}

function symbolKind(value: unknown): ProjectSymbolKind | undefined {
  return typeof value === "string" ? value as ProjectSymbolKind : undefined;
}

function findSymbol(index: ProjectIndex, path: string, node: Readonly<Record<string, unknown>>): ProjectSymbol | undefined {
  const name = text(node["name"]) ?? text(node["qualifiedName"]);
  const kind = symbolKind(node["kind"]);
  const candidates = index.symbols.filter((symbol) =>
    pathKey(symbol.path) === pathKey(path)
    && (kind === undefined || symbol.kind === kind)
    && (name === undefined || symbol.name.normalize("NFC") === name.normalize("NFC")));
  if (candidates.length > 0) return candidates[0];
  const nodeRange = rangeFrom(node["range"]) ?? rangeFrom(nodeMetadata(node)["range"]);
  if (nodeRange === undefined) return undefined;
  return index.symbols.find((symbol) =>
    pathKey(symbol.path) === pathKey(path)
    && (kind === undefined || symbol.kind === kind)
    && symbol.range !== undefined
    && rangeOverlaps(nodeRange, symbol.range));
}

function nodeId(node: Readonly<Record<string, unknown>>): string | undefined {
  return text(node["id"]);
}

/** 将一个已核验的 RWMod 图节点绑定到 ProjectIndex 快照和知识 specId。 */
export function createGraphBridgeEvidence(
  index: ProjectIndex,
  status: RwmodCodeGraphStatus,
  nodeInput: unknown,
  options: GraphBridgeNodeOptions = {},
): GraphBridgeEvidence {
  const node = record(nodeInput);
  const id = node === undefined ? undefined : nodeId(node);
  if (node === undefined || id === undefined) throw new Error("CodeGraph 节点缺少有效 id");
  const filePath = text(node["filePath"]);
  if (filePath === undefined) throw new Error(`CodeGraph 节点缺少 filePath：${id}`);
  const path = graphPathToModPath(status, filePath);
  if (path === undefined) throw new Error(`CodeGraph 节点不在当前 modRoot：${filePath}`);
  const symbol = findSymbol(index, path, node);
  if (symbol === undefined) throw new Error(`CodeGraph 节点无法匹配 ProjectIndex 符号：${id}`);
  const metadata = nodeMetadata(node);
  const specId = options.specIds?.[id] ?? text(metadata["specId"]) ?? options.specId;
  if (specId === undefined) throw new Error(`CodeGraph 节点没有对应知识 specId：${id}`);
  const range = rangeFrom(node["range"]) ?? rangeFrom(metadata["range"]) ?? symbol.range;
  if (range === undefined) throw new Error(`CodeGraph 节点没有可绑定的源码范围：${id}`);
  const originalKey = options.originalKey ?? text(metadata["originalKey"]) ?? text(node["name"]) ?? symbol.name;
  const capability = status.capability;
  if (capability === undefined) throw new Error("CodeGraph 状态缺少能力证明，不能生成 GraphBridge");
  const bridgeId = makeStableId("graph-bridge", {
    projectId: index.config.projectId,
    projectHash: index.projectHash,
    specId,
    graphNodeId: id,
    path,
    range: JSON.parse(JSON.stringify(range)) as JsonValue,
  });
  return GraphBridgeEvidenceSchema.parse({
    schemaVersion: "1.0.0",
    bridgeId,
    specId,
    gameVersion: index.config.target.primary,
    originalKey,
    graphNodeId: id,
    graphLanguage: "rwmod",
    path,
    range,
    projectId: index.config.projectId,
    projectHash: index.projectHash,
    symbolId: symbol.symbolId,
    baselineCommit: capability.baselineCommit,
    patchManifestHash: capability.patchManifestHash,
    parserVersion: capability.parserVersion,
  });
}

function resultNodes(result: unknown): readonly Readonly<Record<string, unknown>>[] {
  if (!Array.isArray(result)) return [];
  return result.flatMap((item) => {
    const object = record(item);
    const node = object === undefined ? undefined : record(object["node"]);
    return node === undefined ? [] : [node];
  });
}

/** 查询补丁版 CodeGraph 并生产可绑定到 ChangePlan 的证据。 */
export async function produceGraphBridgeEvidence(
  pathOrDirectory: string,
  query: string,
  options: GraphBridgeNodeOptions & { readonly limit?: number; readonly kind?: string } = {},
): Promise<GraphBridgeProductionResult> {
  const index = await scanProject(pathOrDirectory);
  const queried = await queryRwmodCodeGraph(pathOrDirectory, query, {
    ...(options.limit === undefined ? {} : { limit: options.limit }),
    ...(options.kind === undefined ? {} : { kind: options.kind }),
  });
  const evidence: GraphBridgeEvidence[] = [];
  const skipped: GraphBridgeSkip[] = [];
  for (const node of resultNodes(queried.result)) {
    const id = nodeId(node) ?? null;
    try {
      evidence.push(createGraphBridgeEvidence(index, queried.status, node, options));
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const reason: GraphBridgeSkip["reason"] = message.includes("specId")
        ? "missing_spec_id"
        : message.includes("范围")
          ? "missing_range"
          : message.includes("modRoot")
            ? "path_outside_mod_root"
            : message.includes("ProjectIndex")
              ? "symbol_not_found"
              : "invalid_node";
      skipped.push({ graphNodeId: id, reason, message });
    }
  }
  return {
    projectId: index.config.projectId,
    projectHash: index.projectHash,
    status: queried.status,
    evidence,
    skipped,
  };
}

function sameGameVersion(left: GraphBridgeEvidence["gameVersion"], right: ProjectIndex["config"]["target"]["primary"]): boolean {
  return canonicalJson(left) === canonicalJson(right);
}

/** 校验外部传入的 GraphBridge，拒绝过期快照或越出当前项目的节点。 */
export function consumeGraphBridgeEvidence(
  index: ProjectIndex,
  input: readonly unknown[],
): GraphBridgeConsumptionResult {
  const accepted: GraphBridgeEvidence[] = [];
  const rejected: GraphBridgeRejection[] = [];
  for (const value of input) {
    const parsed = GraphBridgeEvidenceSchema.safeParse(value);
    if (!parsed.success) {
      rejected.push({ bridgeId: null, reason: "invalid_schema", message: "GraphBridge 证据不符合完整契约" });
      continue;
    }
    const bridge = parsed.data;
    if (bridge.projectId !== index.config.projectId) {
      rejected.push({ bridgeId: bridge.bridgeId, reason: "project_mismatch", message: "GraphBridge projectId 与当前项目不一致" });
      continue;
    }
    if (bridge.projectHash !== index.projectHash) {
      rejected.push({ bridgeId: bridge.bridgeId, reason: "project_hash_mismatch", message: "GraphBridge 项目快照哈希已过期" });
      continue;
    }
    if (!sameGameVersion(bridge.gameVersion, index.config.target.primary)) {
      rejected.push({ bridgeId: bridge.bridgeId, reason: "game_version_mismatch", message: "GraphBridge 游戏版本与当前项目不一致" });
      continue;
    }
    const symbol = index.symbols.find((item) => item.symbolId === bridge.symbolId);
    if (symbol === undefined || pathKey(symbol.path) !== pathKey(bridge.path)) {
      rejected.push({ bridgeId: bridge.bridgeId, reason: "symbol_mismatch", message: "GraphBridge 符号不属于当前项目路径" });
      continue;
    }
    const fileExists = index.configFiles.some((file) => pathKey(file.path) === pathKey(bridge.path))
      || index.assets.some((asset) => pathKey(asset.path) === pathKey(bridge.path));
    if (!fileExists) {
      rejected.push({ bridgeId: bridge.bridgeId, reason: "path_not_indexed", message: "GraphBridge 路径未被当前 ProjectIndex 收录" });
      continue;
    }
    if (symbol.range !== undefined && !rangeOverlaps(bridge.range, symbol.range)) {
      rejected.push({ bridgeId: bridge.bridgeId, reason: "range_mismatch", message: "GraphBridge 源码范围与 ProjectIndex 符号不重叠" });
      continue;
    }
    accepted.push(bridge);
  }
  return { accepted, rejected };
}

export function assertGraphBridgeEvidence(index: ProjectIndex, input: readonly unknown[]): readonly GraphBridgeEvidence[] {
  const result = consumeGraphBridgeEvidence(index, input);
  if (result.rejected.length > 0) {
    throw new Error(result.rejected.map((item) => item.message).join("；"));
  }
  return result.accepted;
}
