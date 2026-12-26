import { ChangeOperationSchema, type JsonValue } from "@rwmod/schema";
import { describeAssetVisual } from "./asset-visual.js";
import { prepareChangePlan } from "./change.js";
import { resolveEffective } from "./effective.js";
import { pathKey } from "./paths.js";
import { scanProject } from "./scan.js";
import type { ProjectIndex, ProjectReference } from "./types.js";

function groupImageReferences(index: ProjectIndex) {
  const byUnit = new Map<string, ProjectReference[]>();
  for (const ref of index.references) {
    if (ref.kind !== "assetUse" || ref.effective === false || ref.external || !ref.resolvedSymbolIds.length) continue;
    const key = pathKey(ref.consumerPath ?? ref.path);
    const list = byUnit.get(key);
    if (list) list.push(ref);
    else byUnit.set(key, [ref]);
  }
  const assets = new Map(index.symbols.filter(s => s.kind === "asset").map(s => [s.symbolId, s.path]));
  const paths = new Map<string, Record<string,string>>();
  return { byUnit, assets, paths };
}

const imageReferences = new WeakMap<ProjectIndex, ReturnType<typeof groupImageReferences>>();

/** 视觉扩展经启动时的主端模块地址访问同一 ProjectIndex，不引入发布依赖。 */
export function visualEffectiveConfig(index: ProjectIndex, path: string) {
  const effective = resolveEffective(index, path);
  let lookup = imageReferences.get(index);
  if (!lookup) {
    lookup = groupImageReferences(index);
    imageReferences.set(index, lookup);
  }
  const key = pathKey(path);
  const cached = lookup.paths.get(key);
  if (cached) return { ...effective, imagePaths: { ...cached } };
  const selected = lookup.byUnit.get(key) ?? [];
  const imagePaths: Record<string, string> = {};
  for (const property of effective.properties) {
    const reference = selected.find((candidate) => {
      return candidate.propertyKey?.toLowerCase() === property.key.toLowerCase() && pathKey(candidate.path) === pathKey(property.sourcePath) && (candidate.section ?? candidate.sourceSection ?? property.section).toLowerCase() === property.section.toLowerCase();
    });
    if (!reference) continue;
    const asset = lookup.assets.get(reference.resolvedSymbolIds[0]!);
    if (asset !== undefined) imagePaths[property.value] = asset;
  }
  lookup.paths.set(key, { ...imagePaths });
  return { ...effective, imagePaths };
}

export async function openVisualProject(project: string, referenceLibrary = false) {
  const index = await scanProject(project, referenceLibrary ? { searchParents: false, sourceRoot: project } : {});
  const spriteSheets = new Map<string, boolean>();
  return {
    projectRoot: index.root,
    projectId: index.config.projectId,
    projectHash: index.projectHash,
    unit: (path: string) => visualEffectiveConfig(index, path),
    references(kind: "image" | "unit", query: string, offset: number, limit: number) {
      const items = kind === "unit"
        ? index.symbols.filter(s => s.kind === "unit").map(({ name, path }) => ({ kind, path, name }))
        : index.assets.flatMap(a => a.visual ? [{ kind, path: a.path, name: a.path.split("/").at(-1)!, width: a.visual.width, height: a.visual.height }] : []);
      const match = query.toLowerCase();
      const results = items.filter(item => !referenceLibrary || !/(?:^|\/)\./u.test(item.path) && /\.(?:ini|template|png|jpe?g|webp|bmp|gif)$/iu.test(item.path))
        .filter(item => item.path.toLowerCase().includes(match) || item.name.toLowerCase().includes(match))
        .sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
      return { items: results.slice(offset, offset + limit), nextOffset: offset + limit < results.length ? offset + limit : null };
    },
    asset: (path: string) => describeAssetVisual(index, path, { maxReferences: 1000 }),
    isSpriteSheet(path: string) {
      const key = pathKey(path);
      const cached = spriteSheets.get(key);
      if (cached !== undefined) return cached;
      if (!index.assets.some(a => pathKey(a.path) === key)) return false;
      const asset = describeAssetVisual(index, path, { maxReferences: 1000 });
      const sheet = asset.truncated || asset.references.some(ref =>
        ref.frame.count > 1 || ref.frame.widthPx < ref.container.width || ref.frame.heightPx < ref.container.height);
      spriteSheets.set(key, sheet);
      return sheet;
    },
  };
}

export async function prepareVisualPlan(project: string, input: Record<string, unknown>) {
  const index = await scanProject(project);
  const metadata = typeof input["metadata"] === "object" && input["metadata"] !== null && !Array.isArray(input["metadata"]) ? input["metadata"] as Record<string, JsonValue> : undefined;
  if (Array.isArray(metadata?.["visualDrafts"])) {
    for (const draft of metadata["visualDrafts"]) {
      if (typeof draft !== "object" || draft === null || Array.isArray(draft) || typeof draft["path"] !== "string" || typeof draft["sourceHash"] !== "string") throw new Error("视觉草稿缺少来源文件或基线哈希");
      const path = draft["path"];
      const indexed = index.configFiles.find((file) => pathKey(file.path) === pathKey(path));
      if (!indexed || indexed.contentHash !== draft["sourceHash"]) throw new Error(`视觉草稿基线与磁盘不一致：${path}`);
    }
  }
  return prepareChangePlan(index, {
    intent: typeof input["intent"] === "string" ? input["intent"] : "视觉素材变更",
    operations: ChangeOperationSchema.array().min(1).parse(input["operations"]),
    ...(typeof input["planId"] === "string" ? { planId: input["planId"] } : {}),
    ...(metadata === undefined ? {} : { metadata }),
  });
}
