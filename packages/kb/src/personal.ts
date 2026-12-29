import { existsSync, lstatSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { SimulatorScenarioSchema, canonicalJson, type JsonValue } from "@rwmod/schema";
import { z } from "zod";
import { classifyUnsafeContent } from "./security.js";

export const libraryText = z.string().trim().min(1).max(1024).refine(s => !classifyUnsafeContent(s), "不安全的说明文本");
const id = z.string().regex(/^[a-z][a-z0-9_-]{0,79}$/u).refine(value => !/^(?:con|prn|aux|nul|com\d|lpt\d)$/u.test(value), "条目 ID 不能使用设备名");
const fields = { id, title: libraryText, summary: libraryText, tags: z.array(libraryText).max(64).default([]) };
const note = z.object({
  ...fields, specIds: z.array(libraryText).max(64).default([]), recipeIds: z.array(libraryText).max(64).default([]),
  example: z.string().max(16_384).refine(s => !classifyUnsafeContent(s)).optional(),
}).strict();

export const recipePath = z.string().max(240).refine(path =>
  /\.(?:ini|template)$/iu.test(path) && path.split("/").every(part =>
    /^[\p{L}\p{N}_-][\p{L}\p{N}_. -]*$/u.test(part) && !/[. ]$/u.test(part) &&
    !/^(?:con|prn|aux|nul|com\d|lpt\d)(?:\.|$)/iu.test(part) && !/^all-units\.template$/iu.test(part)),
"配方只允许普通的相对 INI 或模板路径，不支持全局模板");

const content = z.union([z.string(), z.array(z.string()).transform(lines => lines.join("\n") + "\n")])
  .refine(s => s.length <= 512 * 1024 && !s.includes("\0") && /^\s*\[[^\r\n\]]+\]/mu.test(s.replace(/^\uFEFF/u, "")) &&
    !classifyUnsafeContent(s), "配方内容须为带分区的安全配置文本");
export const recipeScenario = SimulatorScenarioSchema.omit({ stepSources: true, fragments: true });
const personalRecipe = z.object({
  ...fields, complexity: libraryText.default("simple"), entryUnits: z.array(libraryText).default([]),
  requires: z.array(libraryText).default([]),
  files: z.array(z.object({ path: recipePath, content }).strict()).min(1).max(128),
  scenario: recipeScenario.optional(),
}).strict().refine(r => new Set(r.files.map(f => f.path.normalize("NFC").toLowerCase())).size === r.files.length,
  "配方内文件路径重复");

const librarySchema = z.object({
  schemaVersion: z.literal("1.0.0"),
  knowledge: z.array(note).max(4096).default([]),
  recipes: z.array(personalRecipe).max(1024).default([]),
}).strict().refine(data => [data.knowledge, data.recipes].every(rows =>
  new Set(rows.map(row => row.id)).size === rows.length), "同一种条目中存在重复 ID");
type Library = z.infer<typeof librarySchema>;
const maxBytes = 8 * 1024 * 1024;

// 个人库只跟随显式目录或工具包自身，不能随当前打开的模组切换。
export function hostKnowledgeRoot() {
  const configured = process.env["RWMOD_KNOWLEDGE_ROOT"];
  if (configured) return resolve(configured);
  for (let folder = import.meta.dirname; folder !== dirname(folder); folder = dirname(folder)) {
    if (existsSync(join(folder, "rwmod.mjs"))) return join(folder, "knowledge");
  }
  throw new Error("未找到工具包根目录，请设置 RWMOD_KNOWLEDGE_ROOT");
}

export function personalPath() {
  const folder = process.env["RWMOD_LIBRARY_HOME"] || join(hostKnowledgeRoot(), "local");
  if (existsSync(folder) && lstatSync(folder).isSymbolicLink()) throw new Error("个人库目录不能是符号链接");
  return resolve(folder, "library.json");
}

let cache: { stamp: string; value: Library } | undefined;

function readLibrary(path: string, installed: boolean): Library {
  const info = lstatSync(path, { bigint: true, throwIfNoEntry: false });
  if (!info && installed) return { schemaVersion: "1.0.0", knowledge: [], recipes: [] };
  if (!info?.isFile() || info.size > maxBytes) throw new Error("个人库输入必须是 8 MiB 以内的普通 JSON 文件：" + path);
  const stamp = [path, info.dev, info.ino, info.size, info.mtimeNs, info.ctimeNs].join(":");
  if (installed && cache?.stamp === stamp) return cache.value;
  const value = librarySchema.parse(JSON.parse(new TextDecoder("utf8", { fatal: true }).decode(readFileSync(path))));
  if (installed) cache = { stamp, value };
  return value;
}

export function personalLibrary() {
  return readLibrary(personalPath(), true);
}

function encoded(input: unknown) {
  return canonicalJson(JSON.parse(JSON.stringify(input)) as JsonValue);
}

export function mergeLibrary(paths: readonly string[], force: boolean) {
  const library = structuredClone(personalLibrary());
  const incoming = paths.map(path => readLibrary(path, false));
  const added: string[] = [], updated: string[] = [], unchanged: string[] = [];
  for (const kind of ["knowledge", "recipes"] as const) {
    const rows: (Library["knowledge"][number] | Library["recipes"][number])[] = library[kind];
    const byId = new Map(rows.map((item, i) => [item.id, i]));
    const seen = new Set<string>();
    for (const input of incoming) for (const item of input[kind]) {
      const key = kind + "/local:" + item.id;
      if (seen.has(item.id)) throw new Error("输入清单重复声明：" + key);
      seen.add(item.id);
      const index = byId.get(item.id);
      if (index === undefined) {
        rows.push(item);
        added.push(key);
      } else if (encoded(rows[index]) === encoded(item)) {
        unchanged.push(key);
      } else {
        if (!force) throw new Error("个人库存在不同内容的同名条目，核对后可用 --force 更新：" + key);
        rows[index] = item;
        updated.push(key);
      }
    }
  }
  if (!added.length && !updated.length && !unchanged.length) throw new Error("清单没有可导入的条目");
  const data = librarySchema.parse(library);
  if (Buffer.byteLength(encoded(data)) + 1 > maxBytes) throw new Error("合并后个人库超过 8 MiB");
  return { data, report: { added, updated, unchanged } };
}

export function searchPersonal(query: string, limit = 10, offset = 0) {
  const terms = query.toLowerCase().trim().split(/\s+/u);
  const found = personalLibrary().knowledge.filter(item => {
    const text = ["local:" + item.id, item.title, item.summary, ...item.tags, ...item.specIds,
      ...item.recipeIds, item.example].join("\n").toLowerCase();
    return terms.every(word => text.includes(word));
  });
  const items = found.slice(offset, offset + limit).map(item => ({
    ...structuredClone(item), id: "local:" + item.id, source: "personal",
  }));
  const hasMore = offset + items.length < found.length;
  return { total: found.length, count: items.length, offset, items, hasMore, ...(hasMore && { nextOffset: offset + items.length }) };
}
