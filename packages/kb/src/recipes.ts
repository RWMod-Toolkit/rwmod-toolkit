import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { isAbsolute, join, relative } from "node:path";
import { z } from "zod";
import { resolveOfficialKnowledgePaths } from "./default-knowledge.js";
import { classifyUnsafeContent } from "./security.js";

const text = z.string().min(1).max(1024).refine(value => !classifyUnsafeContent(value));
const recipe = z.object({
  id: text, title: text, summary: text, tags: z.array(text), complexity: text,
  scenario: text.refine(safeRelative),
});
type Recipe = z.infer<typeof recipe>;
let snapshot: { manifestStamp: string; catalog: string; catalogStamp: string; entries: { item: Recipe; match: string }[] } | undefined;

function safeRelative(path: string): boolean {
  return !path.includes(":") && !path.split(/[\\/]/u).some(part => !part || part === "." || part === "..");
}

function stamp(path: string) {
  const file = statSync(path, { bigint: true });
  return [path, file.dev, file.ino, file.size, file.mtimeNs, file.ctimeNs].join(":");
}

function readJson(root: string, path: string): unknown {
  const file = realpathSync(path);
  const rel = relative(realpathSync(root), file);
  if (isAbsolute(rel) || !safeRelative(rel)) throw new Error("配方文件越出配方目录");
  return JSON.parse(readFileSync(file, "utf8").replace(/^\uFEFF/u, ""));
}

/** 只查宿主配方目录，不解析模组中的文件或展开样例正文。 */
export function searchRecipes(query: string, limit: number) {
  if (!Number.isInteger(limit) || limit < 1 || limit > 50) throw new RangeError("limit 必须是 1 到 50 的整数");
  const { rootDirectory } = resolveOfficialKnowledgePaths({ startDirectory: import.meta.dirname });
  const root = join(rootDirectory, "extensions", "rwmod-pattern-library");
  const release = join(root, "release.json");
  const manifest = existsSync(release) ? release : join(root, "package.json");
  if (!existsSync(manifest)) return { available: false, total: 0, count: 0, items: [] as Recipe[] };
  const manifestStamp = stamp(manifest);
  if (snapshot?.manifestStamp !== manifestStamp || snapshot.catalogStamp !== stamp(snapshot.catalog)) {
    const info = z.object({
      name: z.literal("rwmod-pattern-library"), version: z.string().min(1),
      entrypoints: z.object({ catalog: z.string().refine(safeRelative) }).optional(),
    }).parse(readJson(root, manifest));
    if (manifest === release && !info.entrypoints) throw new Error("发布包缺少配方目录入口");
    const catalog = join(root, info.entrypoints?.catalog ?? "catalog.json");
    const catalogStamp = stamp(catalog);
    const { recipes } = z.object({ recipes: z.array(recipe) }).parse(readJson(root, catalog));
    snapshot = { manifestStamp, catalog, catalogStamp, entries: recipes.map(item => ({
      item, match: [item.id, item.title, item.summary, ...item.tags, item.complexity].join("\n").toLowerCase(),
    })) };
  }
  const terms = query.toLowerCase().trim().split(/\s+/u);
  const results = snapshot.entries.filter(({ match }) => terms.every(term => match.includes(term)));
  const items = results.slice(0, limit).map(({ item }) => structuredClone(item));
  return { available: true, total: results.length, count: items.length, items };
}
