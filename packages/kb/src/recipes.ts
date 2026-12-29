import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { isAbsolute, join, relative } from "node:path";
import { z } from "zod";
import { SimulatorScenarioSchema } from "@rwmod/schema";
import { hostKnowledgeRoot, libraryText as text, personalLibrary, recipePath } from "./personal.js";

const recipe = z.object({
  id: z.string().regex(/^[a-z][a-z0-9_-]*$/u), title: text, summary: text, tags: z.array(text), complexity: text,
  scenario: text.refine(safeRelative),
  files: z.array(text.refine(safeRelative)).default([]), entryUnits: z.array(text).default([]), requires: z.array(text).default([]),
});
type Recipe = z.infer<typeof recipe>;
let snapshot: { manifestStamp: string; catalog: string; catalogStamp: string; entries: Recipe[] } | undefined;

function safeRelative(path: string): boolean {
  return !/[:\\\0]/u.test(path) && !path.split("/").some(part => !part || part === "." || part === "..");
}

function stamp(path: string) {
  const file = statSync(path, { bigint: true });
  return [path, file.dev, file.ino, file.size, file.mtimeNs, file.ctimeNs].join(":");
}

function readText(root: string, path: string) {
  const file = realpathSync(path);
  const rel = relative(realpathSync(root), file).replaceAll("\\", "/");
  const info = statSync(file);
  if (isAbsolute(rel) || !safeRelative(rel) || !info.isFile() || info.size > 8 * 1024 * 1024)
    throw new Error("配方输入必须是配方目录内的普通文件且不超过 8 MiB");
  return new TextDecoder("utf8", { fatal: true }).decode(readFileSync(file));
}

function catalogEntries(root: string) {
  const release = join(root, "release.json");
  const manifest = existsSync(release) ? release : join(root, "package.json");
  if (!existsSync(manifest)) return undefined;
  const manifestStamp = stamp(manifest);
  if (snapshot?.manifestStamp !== manifestStamp || snapshot.catalogStamp !== stamp(snapshot.catalog)) {
    const info = z.object({
      name: z.literal("rwmod-pattern-library"), version: z.string().min(1),
      entrypoints: z.object({ catalog: z.string().refine(safeRelative) }).optional(),
    }).parse(JSON.parse(readText(root, manifest)));
    if (manifest === release && !info.entrypoints) throw new Error("发布包缺少配方目录入口");
    const catalog = join(root, info.entrypoints?.catalog ?? "catalog.json");
    const catalogStamp = stamp(catalog);
    const { recipes } = z.object({ recipes: z.array(recipe) }).parse(JSON.parse(readText(root, catalog)));
    if (new Set(recipes.map(r => r.id)).size !== recipes.length) throw new Error("内置配方 ID 重复");
    snapshot = { manifestStamp, catalog, catalogStamp, entries: recipes };
  }
  return snapshot.entries;
}

function patternRoot() {
  return join(hostKnowledgeRoot(), "extensions", "rwmod-pattern-library");
}

export function searchRecipes(query: string, limit: number, offset = 0) {
  if (!Number.isInteger(limit) || limit < 1 || limit > 50 || !Number.isSafeInteger(offset) || offset < 0)
    throw new RangeError("limit 必须为 1 到 50，offset 必须是非负整数");
  const official = catalogEntries(patternRoot());
  const personal = personalLibrary().recipes;
  const terms = query.toLowerCase().trim().split(/\s+/u);
  const results = [...(official ?? []), ...personal.map(r => ({ ...r, id: "local:" + r.id }))].filter(item => {
    const match = [item.id, item.title, item.summary, ...item.tags, item.complexity, ...item.entryUnits].join("\n").toLowerCase();
    return terms.every(term => match.includes(term));
  });
  const items = results.slice(offset, offset + limit).map(({ files, scenario, ...item }) => ({
    ...structuredClone(item), source: item.id.startsWith("local:") ? "personal" : "builtin",
    fileCount: files.length, scenario: typeof scenario === "string" ? scenario : scenario?.name ?? null,
  }));
  const hasMore = offset + items.length < results.length;
  return { available: !!official || !!personal.length, total: results.length, count: items.length,
    offset, items, hasMore, ...(hasMore && { nextOffset: offset + items.length }) };
}

/** 只读取选中的配方。保留 mod 下的原始布局，让相对路径和 ROOT 引用继续生效。 */
export function readRecipe(id: string) {
  if (id.startsWith("local:")) {
    const item = personalLibrary().recipes.find(row => row.id === id.slice(6));
    if (!item) throw new Error("个人库中没有配方：" + id);
    return { ...structuredClone(item), id, source: "personal" };
  }
  const root = patternRoot();
  const item = catalogEntries(root)?.find(row => row.id === id);
  if (!item) throw new Error("未找到内置配方，请检查配方库及 ID：" + id);
  const base = "recipes/" + id + "/";
  const files = item.files.filter(name => name.startsWith(base + "mod/")).map(name => ({
    path: recipePath.parse(name.slice(base.length + 4)), content: readText(root, join(root, name)),
  }));
  if (!files.length || !item.scenario.startsWith(base + "tests/simulator/") || !item.files.includes(item.scenario))
    throw new Error("配方缺少配置或配套场景：" + id);
  const scenario = SimulatorScenarioSchema.parse(JSON.parse(readText(root, join(root, item.scenario))));
  return { ...structuredClone(item), files, scenario, source: "builtin" };
}
