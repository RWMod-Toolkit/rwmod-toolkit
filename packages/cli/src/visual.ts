import { randomUUID } from "node:crypto";
import { basename, dirname, isAbsolute, relative, resolve, sep } from "node:path";
import { link, mkdir, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import { VisualExtensionError, assertVisualAgentActive, controlVisualServer, prepareChangePlan, loadProjectConfig, normalizeRelativePath, queryVisualGuiSnapshots, resolveVisualExtensionRoot, resolveInsideRoot, resolveWritableInsideRoot, runVisualWorker, runWithVisualActivity, scanProject } from "@rwmod/core";
import { ChangeOperationSchema, sha256, type JsonValue } from "@rwmod/schema";
import { CliUsageError, assertNoUnknownOptions, integerOption, numberOption, option, optionValues, type ParsedArguments } from "./args.js";
import { readJson, resolveProjectArtifact, writeCanonicalJson } from "./io.js";

const ACTION_ALIASES: Readonly<Record<string, string>> = { effect: "effects", "effect-adjust": "effect-edit", pseudo3d: "pseudo-3d" };

const EFFECT_ACTIONS = new Set(["effects", "effect", "effect-preview", "effect-trace", "effect-scenario"]);
const EFFECT_MODES = new Set(["play", "replay", "loop", "chain"]);
const EFFECT_SCENARIOS = new Set(["land", "water", "fog", "offscreen", "attached-alive", "attached-dead"]);
const MOTION_REVIEW_KINDS = new Set(["animation", "walk", "effect"]);
const MOTION_REVIEW_QUALITIES = new Set(["low", "medium", "high", "extreme", "max"]);
const REFERENCE_ACTIONS = new Set(["references", "inspect", "unit", "motion-review"]);
const ART_ACTIONS = new Set(["alpha-clean", "pixel-repair", "frame-compare", "import-png"]);

function objectRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function findRasterWire(value: unknown, seen = new Set<object>()): Record<string, unknown> | undefined {
  if (typeof value !== "object" || value === null || seen.has(value)) return undefined;
  seen.add(value);
  const record = value as Record<string, unknown>;
  if (typeof record["data"] === "string" && (record["mime"] === "image/png" || (Number.isInteger(record["width"]) && Number.isInteger(record["height"])))) return record;
  for (const key of ["image", "sprite", "shadow", "frames", "effectImages", "artifacts"]) {
    const found = findRasterWire(record[key], seen);
    if (found !== undefined) return found;
  }
  for (const item of Object.values(record)) {
    const found = findRasterWire(item, seen);
    if (found !== undefined) return found;
  }
  if (Array.isArray(value)) for (const item of value) {
    const found = findRasterWire(item, seen);
    if (found !== undefined) return found;
  }
  return undefined;
}

function indexedOutput(output: string, index: number): string {
  const suffix = `-${index + 1}`;
  if (/\.[^./\\]+$/u.test(output)) return output.replace(/(\.[^./\\]+)$/u, `${suffix}$1`);
  return `${output}${suffix}`;
}

/** 编辑批次与 confirmation 对象都归一到共享协议，不解包整个结果 envelope。 */
export function normalizeEffectEditRequest(
  operations: unknown,
  expectedHash?: string,
  rejectUnknown = false,
): Record<string, unknown> {
  const result: Record<string, unknown> = {};
  if (operations !== undefined) {
    if (Array.isArray(operations)) {
      result["edits"] = operations;
    } else {
      const record = objectRecord(operations);
      if (record === undefined) throw new CliUsageError("effect-edit 的 --operations 必须是编辑对象、编辑数组或批次对象");
      const batchKeys = ["edit", "edits", "operations", "source", "expectedHash", "rejectUnknown", "action", "sessionId", "expectedRevision", "previewId", "requestId"] as const;
      if (batchKeys.some((key) => Object.hasOwn(record, key))) {
        if (record["edits"] !== undefined && record["operations"] !== undefined) throw new CliUsageError("effect-edit 批次不能同时提供 edits 和 operations");
        if (record["edit"] !== undefined) result["edit"] = record["edit"];
        const edits = record["edits"] ?? record["operations"];
        if (edits !== undefined) result["edits"] = edits;
        for (const key of ["source", "expectedHash", "rejectUnknown", "action", "sessionId", "expectedRevision", "previewId", "requestId"]) if (record[key] !== undefined) result[key] = record[key];
      } else {
        result["edit"] = record;
      }
    }
  }
  if (expectedHash !== undefined) result["expectedHash"] = expectedHash;
  if (rejectUnknown) result["rejectUnknown"] = true;
  return result;
}

/** 把直接操控参数翻译为现有有序 Effect 编辑，不复制编辑器逻辑。 */
export function effectAdjustmentEdits(arguments_: ParsedArguments): readonly Record<string, unknown>[] {
  const name = option(arguments_, "name") ?? option(arguments_, "root");
  if (name === undefined || name.trim().length === 0) throw new CliUsageError("effect-adjust 需要 --name <Effect>");
  const fields = [
    ["x", "xOffsetAbsolute"], ["y", "yOffsetAbsolute"], ["rotation", "dirOffset"],
    ["speed-x", "xSpeedAbsolute"], ["speed-y", "ySpeedAbsolute"],
  ] as const;
  const edits: Record<string, unknown>[] = fields.flatMap(([optionName, key]) => {
    const value = maybeNumber(arguments_, optionName);
    return value === undefined ? [] : [{ op: "set", name, key, value }];
  });
  const scale = maybeNumber(arguments_, "scale", { min: 0, max: 1e9 });
  if (scale !== undefined) edits.push({ op: "set", name, key: "scaleFrom", value: scale }, { op: "set", name, key: "scaleTo", value: scale });
  if (edits.length === 0) throw new CliUsageError("effect-adjust 至少需要 --x/--y/--rotation/--scale/--speed-x/--speed-y 之一");
  return edits;
}

export function effectAtlasEdits(arguments_: ParsedArguments): readonly Record<string, unknown>[] {
  const values = [
    ["frame-width", "frameWidth", true], ["frame-height", "frameHeight", true], ["total-frames", "totalFrames", true], ["anchor-y", "imageAnchorY", false],
  ] as const;
  const selected = values.filter(([optionName]) => option(arguments_, optionName) !== undefined);
  if (selected.length === 0) return [];
  const name = option(arguments_, "name") ?? option(arguments_, "root");
  if (name === undefined || name.trim().length === 0) throw new CliUsageError("effect-atlas 编辑需要 --name <Effect>");
  return selected.map(([optionName, key, integer]) => ({ op: "set", name, key, value: integer ? integerOption(arguments_, optionName, 1, { min: 1, max: 1e9 }) : numberOption(arguments_, optionName, 0.5, { min: 0, max: 1 }) }));
}

function projectLocation(arguments_: ParsedArguments): string {
  return resolve(option(arguments_, "project") ?? process.cwd());
}

function maybeNumber(
  arguments_: ParsedArguments,
  name: string,
  range: { readonly min: number; readonly max: number } = { min: -1e9, max: 1e9 },
): number | undefined {
  const raw = option(arguments_, name);
  return raw === undefined ? undefined : numberOption(arguments_, name, 0, range);
}

async function readOptionalJson(arguments_: ParsedArguments, name: string, basePath = process.cwd()): Promise<unknown> {
  const path = option(arguments_, name);
  if (path === undefined) return undefined;
  const trimmed = path.trimStart();
  if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
    try {
      return JSON.parse(path) as unknown;
    } catch (error) {
      throw new CliUsageError(`--${name} 的内联 JSON 无效：${error instanceof Error ? error.message : String(error)}`);
    }
  }
  return readJson(resolve(basePath, path));
}

async function assertOutsideReferenceLibrary(outputPath: string): Promise<void> {
  let library: unknown = process.env["RWMOD_ART_REFERENCES"];
  if (library === undefined) {
    const extension = await resolveVisualExtensionRoot();
    if (!extension) return;
    const settings = await readJson(resolve(extension, ".local/art.json")).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
      return undefined;
    });
    library = objectRecord(settings)?.["RWMOD_ART_REFERENCES"];
  }
  if (!library) return;
  if (typeof library !== "string" || !isAbsolute(library)) throw new CliUsageError("RWMOD_ART_REFERENCES 需要本地绝对路径");
  const configured = library;
  const within = relative(await realpath(configured).catch(() => configured), outputPath);
  if (within !== ".." && !within.startsWith(`..${sep}`) && !isAbsolute(within)) throw new CliUsageError("参考素材目录只读，请导出到目标项目的其他位置");
}

function checkedVisualResult(value: unknown): Record<string, unknown> {
  const result = objectRecord(value);
  if (result?.["ok"] === true) return result;
  const diagnostics = result?.["diagnostics"];
  const error = objectRecord(result?.["error"]) ?? (Array.isArray(diagnostics) ? objectRecord(diagnostics[0]) : undefined);
  throw new VisualExtensionError(String(error?.["code"] ?? "RWMOD_VISUAL_PROTOCOL"), String(error?.["message"] ?? "视觉操作未返回成功回执"), error?.["details"]);
}

async function visualOutputPath(projectRoot: string, output: string) {
  let relativePath: string;
  try { relativePath = normalizeRelativePath(output); }
  catch {
    throw new VisualExtensionError("RWMOD_VISUAL_OUTPUT_PATH", "视觉导出路径必须相对于模组根目录，如 --output .rwmod/预览/骑士.png");
  }
  if (!/\.(?:json|png)$/iu.test(relativePath) || relativePath.toLowerCase() === "rwmod.config.json" || /[:]|[ .](?:\/|$)/u.test(relativePath)) {
    throw new CliUsageError("视觉导出需要单独的 .png 或 .json 文件");
  }
  const path = await resolveWritableInsideRoot(projectRoot, relativePath);
  await assertOutsideReferenceLibrary(path);
  return path;
}

async function writeVisualOutput(projectRoot: string, output: string | undefined, result: unknown, planInputOnly = false): Promise<unknown> {
  const envelope = checkedVisualResult(result);
  if (output === undefined) return result;
  await assertVisualAgentActive(projectRoot);
  const pngOutput = /\.png$/iu.test(output);
  const data = objectRecord(envelope["data"]);
  if (pngOutput && (data?.["status"] === "unchanged" ||
      (Array.isArray(envelope["diagnostics"]) && envelope["diagnostics"].some(item => objectRecord(item)?.["code"] === "RWMOD_VISUAL_REFERENCE_UNCONFIGURED")))) return result;
  const imageRecord = pngOutput ? findRasterWire(data) : undefined;
  let base64 = typeof imageRecord?.["data"] === "string" ? imageRecord["data"] : undefined;
  let candidateBytes: Buffer | undefined;
  if (pngOutput && data?.["status"] === "candidate") {
    const candidate = Array.isArray(envelope["artifacts"]) ? objectRecord(envelope["artifacts"][0]) : undefined;
    if (typeof candidate?.["path"] !== "string" || candidate["mime"] !== "image/png") throw new VisualExtensionError("RWMOD_VISUAL_CANDIDATE_INVALID", "视觉扩展未返回 PNG 候选产物");
    candidateBytes = await readFile(await resolveInsideRoot(projectRoot, candidate["path"]));
    if (candidateBytes.byteLength !== candidate["bytes"] || sha256(candidateBytes) !== candidate["sha256"]) throw new VisualExtensionError("RWMOD_VISUAL_CANDIDATE_INVALID", "候选图已经变化，请重新处理");
  } else if (base64 !== undefined && imageRecord?.["mime"] !== "image/png") {
    const encoded = await runVisualWorker("encode-png", { image: imageRecord }, { projectRoot });
    const encodedData = checkedVisualResult(encoded)["data"];
    const encodedRecord = objectRecord(encodedData);
    base64 = typeof encodedRecord?.["data"] === "string" ? encodedRecord["data"] : undefined;
  }
  if (pngOutput && candidateBytes === undefined && base64 === undefined) throw new CliUsageError("当前结果没有可导出的图像，请使用 .json 输出结果");
  const outputPath = await visualOutputPath(projectRoot, output);
  await mkdir(dirname(outputPath), { recursive: true });
  const exportContent = candidateBytes ?? (pngOutput && base64 !== undefined ? Buffer.from(base64, "base64") : Buffer.from(`${JSON.stringify(planInputOnly ? data?.["planInput"] : result, null, 2)}\n`));
  // 同目录硬链接只发布完整内容，目标已存在时由文件系统拒绝覆盖。
  const temporary = `${outputPath}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, exportContent, { flag: "wx", flush: true });
    await link(temporary, outputPath);
  } finally {
    await rm(temporary, { force: true });
  }
  const artifact = { path: outputPath, mime: pngOutput ? "image/png" : "application/json", bytes: exportContent.byteLength, sha256: sha256(exportContent) };
  return { ...envelope, artifacts: [...(Array.isArray(envelope["artifacts"]) ? envelope["artifacts"] : []), artifact] };
}

function compactImageResult(result: unknown): unknown {
  if (Array.isArray(result)) return result.map(compactImageResult);
  const envelope = objectRecord(result); const data = objectRecord(envelope?.["data"]); const image = objectRecord(data?.["image"]);
  if (envelope === undefined || data === undefined || image === undefined || typeof image["data"] !== "string") return result;
  const { data: _inline, ...imageMetadata } = image;
  return { ...envelope, data: { ...data, image: imageMetadata } };
}

async function startVisualServer(projectRoot: string): Promise<unknown> {
  const result = await controlVisualServer("start", projectRoot);
  const started = result.started ?? result.servers[0];
  if (started === undefined) throw new CliUsageError("visual server 未返回启动信息");
  return { ok: true, data: { ...started, url: `${started.url}/?project=${encodeURIComponent(projectRoot)}&serviceId=${encodeURIComponent(started.serviceId)}`, projectId: started.projectId ?? projectRoot }, diagnostics: [], warnings: [], artifacts: [] };
}

/** 将 CLI 的 kebab-case 选项转换为 visual worker 使用的字段。 */
export function compactVisualOptions(arguments_: ParsedArguments): Record<string, unknown> {
  const values: Record<string, unknown> = {};
  const action = arguments_.positionals[0] ?? "";
  const single = [
    "path",
    "source-project",
    "workspace",
    "target",
    "output",
    "file",
    "animation",
    "mime",
    "mode",
    "compatibility",
    "format",
    "root",
    "texture-path",
    "official-assets-root",
    "axis",
    "name",
    "scenario",
    "kind",
    "quality",
  ];
  for (const name of single) {
    const value = option(arguments_, name);
    if (value !== undefined) values[name] = value;
  }
  const seed = option(arguments_, "seed");
  if (seed !== undefined) {
    const numericSeed = Number(seed);
    values["seed"] = seed.trim().length > 0 && Number.isFinite(numericSeed) ? numericSeed : seed;
  }
  const hideAll = arguments_.flags.has("hide-decals");
  const ids = optionValues(arguments_, "hide-decal").map(id => id.trim());
  if (hideAll || ids.length) {
    if (!["unit", "motion-review", "render"].includes(action) || values["kind"] === "effect") throw new CliUsageError("隐藏贴花仅用于单位、动画或移动预览");
    if (hideAll && ids.length) throw new CliUsageError("--hide-decals 与 --hide-decal 不能同时使用");
    if (ids.some(id => !id)) throw new CliUsageError("--hide-decal 需要贴花名称");
    values["hiddenDecals"] = hideAll || ids;
  }
  const repeated = ["input", "inputs", "source", "sources"];
  for (const name of repeated) {
    const value = optionValues(arguments_, name);
    if (value.length > 0) values[name] = value;
  }
  if (REFERENCE_ACTIONS.has(action)) {
    const source = option(arguments_, "source");
    if (source !== undefined) {
      if (optionValues(arguments_, "source").length !== 1 || (source !== "project" && source !== "library")) throw new CliUsageError("--source 只能指定一次 project 或 library");
      values["source"] = source;
    }
  }
  if (action === "references") {
    if (values["kind"] !== undefined && values["kind"] !== "unit" && values["kind"] !== "image") throw new CliUsageError("references 的 --kind 必须是 unit 或 image");
    if (/\.png$/iu.test(option(arguments_, "output") ?? "") && option(arguments_, "limit") !== undefined && option(arguments_, "limit") !== "1")
      throw new CliUsageError("单图导出请设置 --limit 1，批量缩略图请改用 JSON");
    if (arguments_.flags.has("details")) values["details"] = true;
    if (arguments_.flags.has("thumbnail") || /\.png$/iu.test(option(arguments_, "output") ?? "")) values["thumbnail"] = true;
    if (option(arguments_, "frames") !== undefined) values["frames"] = integerOption(arguments_, "frames", 1, { min: 1, max: 16384 });
    for (const name of ["transparency", "dominant-color", "unit"]) {
      const value = option(arguments_, name);
      if (value !== undefined) values[name === "dominant-color" ? "dominantColor" : name] = value;
    }
    const query = option(arguments_, "query");
    if (query !== undefined) values["query"] = query;
    values["offset"] = integerOption(arguments_, "offset", 0, { min: 0, max: Number.MAX_SAFE_INTEGER });
    values["limit"] = integerOption(arguments_, "limit", /\.png$/iu.test(option(arguments_, "output") ?? "") ? 1 : 10, { min: 1, max: 50 });
  }
  if (action === "inspect") {
    if (arguments_.flags.has("alpha")) values["alpha"] = true;
    if (arguments_.flags.has("include-image") || /\.png$/iu.test(option(arguments_, "output") ?? "")) values["includeImage"] = true;
  }
  if (action === "frame-compare") {
    const preview = option(arguments_, "preview");
    if (!preview || optionValues(arguments_, "preview").length !== 1) throw new CliUsageError("frame-compare 需要单张 --preview <预览图.png>");
    values["preview"] = normalizeRelativePath(preview);
    const region = option(arguments_, "region");
    if (region !== undefined) {
      if (optionValues(arguments_, "region").length !== 1 || !/^\d+,\d+,[1-9]\d*,[1-9]\d*$/u.test(region))
        throw new CliUsageError("--region 需要 x,y,宽,高，坐标从 0 开始，宽高为正整数");
      const [x, y, width, height] = region.split(",").map(Number);
      values["region"] = { x, y, width, height };
    }
    if (preview.endsWith("manifest.json")) values["includeImage"] = /\.png$/iu.test(option(arguments_, "output") ?? "");
  }
  const numeric: readonly [string, { readonly min: number; readonly max: number }][] = [
    ["alpha-tolerance", { min: -1e9, max: 1e9 }],
    ["merge-distance", { min: -1e9, max: 1e9 }],
    ["threshold", { min: -1e9, max: 1e9 }],
    ["columns", { min: -1e9, max: 1e9 }],
    ["padding", { min: -1e9, max: 1e9 }],
    ["tile-size", { min: -1e9, max: 1e9 }],
    ["global-scale", { min: -1e9, max: 1e9 }],
    ["timeout-ms", { min: 1, max: 600_000 }],
    ["max-pixels", { min: -1e9, max: 1e9 }],
    ["max-keyframes", { min: -1e9, max: 1e9 }],
    ["detection-scale", { min: -1e9, max: 1e9 }],
    ["sobel-threshold", { min: -1e9, max: 1e9 }],
    ["min-region-area", { min: -1e9, max: 1e9 }],
    ["time", { min: 0, max: 1e9 }],
    ["play-time", { min: 0, max: 1e9 }],
    ["walk-time", { min: 0, max: 1_800 }],
    ["source-time", { min: 0, max: 1e9 }],
    ["duration", { min: 0, max: 1e9 }],
    ["time-step", { min: 0, max: 1 }],
    ["cycles", { min: 1, max: 100_000 }],
    ["max-depth", { min: 0, max: 1e9 }],
    ["max-particles", { min: 1, max: 1e9 }],
    ["width", { min: 1, max: 16_384 }],
    ["height", { min: 1, max: 16_384 }],
    ["resolution", { min: 1, max: 1000 }],
    ["rotation", { min: -1e9, max: 1e9 }],
    ["x", { min: -1e9, max: 1e9 }],
    ["y", { min: -1e9, max: 1e9 }],
    ["speed-x", { min: -1e9, max: 1e9 }],
    ["speed-y", { min: -1e9, max: 1e9 }],
    ["scale", { min: 0, max: 1e9 }],
    ["frame", { min: 0, max: 1e9 }],
    ["frame-width", { min: 1, max: 1e9 }],
    ["frame-height", { min: 1, max: 1e9 }],
    ["total-frames", { min: 1, max: 1e9 }],
    ["anchor-y", { min: 0, max: 1 }],
  ];
  for (const [name, range] of numeric) {
    if (name === "duration" && option(arguments_, name)?.toLocaleLowerCase("en") === "auto") {
      values[name] = "auto";
      continue;
    }
    const value = maybeNumber(arguments_, name, range);
    if (value !== undefined) values[name] = value;
  }
  // cycles 必须是整数，避免把播放链长度隐式取整。
  if (option(arguments_, "cycles") !== undefined) {
    values["cycles"] = integerOption(arguments_, "cycles", 1, { min: 1, max: 100_000 });
  }
  const aliases: Readonly<Record<string, string>> = {
    "alpha-tolerance": "alphaThreshold", "merge-distance": "mergeDistance", threshold: "threshold", columns: "columns",
    padding: "padding", "detection-scale": "detectionScale", "sobel-threshold": "sobelThreshold", "min-region-area": "minRegionArea",
    "time-step": "timeStep", "play-time": "playTime", "walk-time": "walkTime", "source-time": "sourceTime", "max-depth": "maxDepth", "max-particles": "maxParticles", "speed-x": "speedX", "speed-y": "speedY", "frame-width": "frameWidth", "frame-height": "frameHeight", "total-frames": "totalFrames", "anchor-y": "imageAnchorY",
    "texture-path": "texturePath", "official-assets-root": "officialAssetsRoot", "flip-horizontal": "flipHorizontal", "flip-vertical": "flipVertical",
  };
  for (const [source, target] of Object.entries(aliases)) if (values[source] !== undefined) { values[target] = values[source]; delete values[source]; }
  if (action === "pixel-repair") {
    const { mode, width, height } = values;
    if (width !== undefined || height !== undefined) {
      if (mode !== undefined || !Number.isInteger(width) || !Number.isInteger(height)) throw new CliUsageError("pixel-repair 指定目标时须同时传入整数 --width 与 --height，且不能传 --mode");
      values["grid"] = { kind: "target", width, height };
    } else {
      if (mode !== undefined && mode !== "full" && mode !== "fast") throw new CliUsageError("pixel-repair 的 --mode 必须是 full 或 fast");
      values["grid"] = { kind: "detect", mode: mode ?? "full" };
    }
    if (values["totalFrames"] !== undefined && !Number.isInteger(values["totalFrames"])) throw new CliUsageError("--total-frames 必须为正整数");
    delete values["width"];
    delete values["height"];
    delete values["mode"];
  }
  const motion: Record<string, number | boolean> = {};
  for (const [flag, key] of [["origin-x", "originX"], ["origin-y", "originY"], ["turn", "turn"], ["stop-time", "stopTime"], ["water-from", "waterFrom"], ["water-until", "waterUntil"]] as const) {
    const value = maybeNumber(arguments_, flag, flag === "stop-time" ? { min: 0, max: 1_800 } : undefined);
    if (value !== undefined) motion[key] = value;
  }
  for (const flag of ["accelerate", "water"]) if (arguments_.flags.has(flag)) motion[flag] = true;
  if (Object.keys(motion).length > 0) {
    if (!["unit", "motion-review"].includes(arguments_.positionals[0] ?? "")) throw new CliUsageError("移动参数仅适用于 unit 或 motion-review");
    if (motion["waterFrom"] !== undefined && motion["waterUntil"] !== undefined && motion["waterFrom"] >= motion["waterUntil"]) {
      throw new CliUsageError("--water-until 必须大于 --water-from");
    }
    values["motion"] = motion;
  }
  if (arguments_.flags.has("simulate")) values["simulate"] = true;
  if (arguments_.flags.has("open")) values["open"] = true;
  if (arguments_.flags.has("flip-horizontal")) values["flipHorizontal"] = true;
  if (arguments_.flags.has("flip-vertical")) values["flipVertical"] = true;
  if (arguments_.flags.has("reverse")) values["reverse"] = true;
  return values;
}

function documentInput(value: unknown): unknown {
  const record = objectRecord(value);
  return record !== undefined && record["document"] !== undefined ? record["document"] : value;
}

function effectsInput(value: unknown): unknown {
  const record = objectRecord(value);
  return record !== undefined && Array.isArray(record["effects"]) ? record["effects"] : value;
}

export async function runVisualProjectCommand(arguments_: ParsedArguments): Promise<unknown> {
  const action = arguments_.positionals[0] ?? (arguments_.flags.has("schema") || arguments_.flags.has("fields") ? "capabilities" : undefined);
  assertNoUnknownOptions(
    arguments_,
    [
      ...(action === "pixel-board" ? ["layer","view","palette","palette-mode","reference","library-reference","offset","limit","clusters","assembly","panel","color-group","template","variants"] : []),
      ...(action === "references" ? ["query", "offset", "limit", "frames", "transparency", "dominant-color", "unit"] : []),
      ...(action === "frame-compare" ? ["preview", "region"] : []),
      "project", "workspace", "source-project", "path", "target", "output", "file", "source-file", "animation", "mime",
       "mode", "compatibility", "seed", "format", "root", "scenario", "kind", "quality", "document", "effects", "input", "inputs", "source", "sources", "operations", "expected-hash", "logic-boolean-overrides", "hide-decal", "action", "session-id", "expected-revision", "preview-id", "request-id",
       "alpha-tolerance", "merge-distance", "threshold", "columns", "padding", "tile-size", "global-scale",
       "timeout-ms", "max-pixels", "max-keyframes", "detection-scale", "sobel-threshold", "min-region-area", "time", "play-time", "walk-time", "origin-x", "origin-y", "turn", "stop-time", "water-from", "water-until", "source-time", "duration", "time-step", "cycles", "max-depth", "max-particles", "width", "height", "texture-path", "official-assets-root", "axis", "rotation", "resolution", "name", "x", "y", "speed-x", "speed-y", "scale", "frame", "frame-width", "frame-height", "total-frames", "anchor-y",
    ],
    ["hide-decals", ...(action === "references" ? ["thumbnail", "details"] : []), ...(action === "pixel-board" ? ["sheet","save-palette","replace-palette","compact","onion","diff"] : []), "simulate", "accelerate", "water", "open", "flip-horizontal", "flip-vertical", "reverse", "reject-unknown", "schema", "fields", "full", "include-frames", "include-specs", "include-sources", "include-document", "include-catalog", "include-references", ...(action === "inspect" ? ["alpha", "include-image"] : action === "unit" ? ["include-image"] : [])],
  );
  if (arguments_.positionals.length > 2) {
    throw new CliUsageError("project visual 最多接受一个动作和一个位置路径");
  }
  const positionalPath = arguments_.positionals[1];
  const optionPath = option(arguments_, "path") ?? option(arguments_, "file");
  const actionInputPath = optionPath ?? positionalPath;
  const inputPaths = [...optionValues(arguments_, "input"), ...optionValues(arguments_, "inputs")];
  const singlePaths = [...optionValues(arguments_, "path"), ...optionValues(arguments_, "file"), ...(positionalPath === undefined ? [] : [positionalPath])];
  if (singlePaths.length > 1 || (singlePaths.length && inputPaths.length)) throw new CliUsageError("位置路径、--path、--file 和批量 --input 不能混用");
  if ([...singlePaths, ...inputPaths].some(path => !path.trim())) throw new CliUsageError("素材路径不能为空");
  if (optionValues(arguments_, "output").length > 1) throw new CliUsageError("--output 只能指定一次，批量导出自动增加编号");
  if (action === "references" && (singlePaths.length || inputPaths.length)) throw new CliUsageError("references 用 --query 筛选名称或路径");
  if (action && (ART_ACTIONS.has(action) || REFERENCE_ACTIONS.has(action))) {
    if (option(arguments_, "sources") !== undefined || option(arguments_, "source-file") !== undefined) throw new CliUsageError(`${action} 不接受 --sources 或 --source-file`);
    if (ART_ACTIONS.has(action) && option(arguments_, "source") !== undefined) throw new CliUsageError(`${action} 不接受 --source，请使用当前项目中的素材或导入本地 PNG`);
    if (action === "pixel-repair" && ["width", "height", "mode", "total-frames"].some(key => optionValues(arguments_, key).length > 1)) throw new CliUsageError("修复尺寸、模式和帧数不能重复指定");
  }
  const libraryOnly = action !== undefined && REFERENCE_ACTIONS.has(action) && option(arguments_, "source") === "library" && option(arguments_, "project") === undefined;
  if (libraryOnly && option(arguments_, "output") !== undefined) throw new CliUsageError("纯参考库查询只返回内存结果，导出时请用 --project 指定写入项目");
  const capabilities = checkedVisualResult(await runVisualWorker("capabilities", {}));
  const capabilityData = objectRecord(capabilities?.["data"]);
  const contracts = objectRecord(capabilityData?.["operationContracts"]);
  if (capabilities === undefined || capabilityData === undefined || contracts === undefined || typeof capabilityData["contractHash"] !== "string") throw new CliUsageError("当前 visual 扩展未提供操作契约，请重建或更新扩展");
  const actions = new Set([...Object.entries(contracts).filter(([name, contract]) => objectRecord(contract)?.["worker"] === true || name === "serve" || name === "screenshot").map(([name]) => name), ...Object.keys(ACTION_ALIASES).filter((alias) => Object.hasOwn(contracts, ACTION_ALIASES[alias]!))]);
  if (action === undefined || !actions.has(action)) throw new CliUsageError(`project visual 动作必须是 ${[...actions].join("、")}`);
  const workerAction = ACTION_ALIASES[action] ?? action;
  if (action === "frame-compare" && (option(arguments_, "region") !== undefined || option(arguments_, "preview")?.endsWith("manifest.json"))) {
    const schema = objectRecord(objectRecord(contracts[action])?.["inputSchema"]);
    if (!objectRecord(schema?.["properties"])?.["region"]) throw new CliUsageError("请更新 rwmod-visual 扩展以支持区域或采集序列对照");
  }
  if (action === "capabilities" || arguments_.flags.has("schema") || arguments_.flags.has("fields")) {
    const result = arguments_.flags.has("schema") || arguments_.flags.has("fields") ? { ...capabilities, data: {
      contractHash: capabilityData["contractHash"],
      ...(arguments_.flags.has("schema") ? { operationContracts: action === "capabilities" ? contracts : { [workerAction]: contracts[workerAction] } } : {}),
      ...(arguments_.flags.has("fields") ? { effectFields: capabilityData["effectFields"] } : {}),
    } } : capabilities;
    const output = option(arguments_, "output");
    if (output === undefined) return result;
    const project = projectLocation(arguments_);
    const info = await stat(project);
    return writeVisualOutput(info.isFile() ? dirname(project) : project, output, result);
  }
  const mode = option(arguments_, "mode");
  if (EFFECT_ACTIONS.has(action) && mode !== undefined && !EFFECT_MODES.has(mode)) {
    throw new CliUsageError(`--mode 必须是 ${[...EFFECT_MODES].join("、")}`);
  }
  const scenario = option(arguments_, "scenario");
  if (scenario !== undefined && !EFFECT_SCENARIOS.has(scenario)) throw new CliUsageError(`--scenario 必须是 ${[...EFFECT_SCENARIOS].join("、")}`);
  if (action !== "unit" && option(arguments_, "walk-time") !== undefined) throw new CliUsageError("--walk-time 仅适用于 unit");
  if (action === "motion-review") {
    const kind = option(arguments_, "kind"); const quality = option(arguments_, "quality");
    if (kind !== undefined && !MOTION_REVIEW_KINDS.has(kind)) throw new CliUsageError("motion-review 的 --kind 必须是 animation、walk 或 effect");
    if (quality !== undefined && !MOTION_REVIEW_QUALITIES.has(quality)) throw new CliUsageError("motion-review 的 --quality 必须是 low、medium、high、extreme 或 max");
  }
  const project = projectLocation(arguments_);
  const projectRoot = libraryOnly ? project : (await loadProjectConfig(project, { allowMissing: true })).root;
  if (action === "pixel-board") {
    const keys = ["project", "name", "action", "path", "file", "width", "height", "x", "y", "scale", "tile-size", "operations", "expected-revision", "output", "frame","layer","columns","view","total-frames","palette","palette-mode","offset","limit","clusters","assembly","panel","template","variants"];
    assertNoUnknownOptions(arguments_, [...keys,"reference","library-reference","color-group"], ["sheet","save-palette","replace-palette","compact","onion","diff"]);
    if (keys.some(k => optionValues(arguments_, k).length > 1)) throw new CliUsageError("画板参数不能重复指定");
    const command = option(arguments_, "action") ?? "read";
    const output = option(arguments_, "output");
    const inspect = command === "read" || command === "preview" || command === "sample";
    const panel = option(arguments_, "panel");
    if (panel && (!["assembly","onion","diff"].includes(panel) || !inspect || !output || !/\.png$/iu.test(output))) {
      throw new CliUsageError("--panel assembly|onion|diff 需搭配 read 或 preview 及 --output <新文件.png>");
    }
    if (command === "export-parts" && output !== undefined) {
      if (!/\.json$/iu.test(output)) throw new CliUsageError("分件批量导出只接受 JSON 操作文件路径");
      // 先检查操作文件，避免已知冲突仍生成一整套无主附件。发布时仍由硬链接防止并发覆盖。
      const target = await visualOutputPath(projectRoot, output);
      const exists = await stat(target).catch((e: NodeJS.ErrnoException) => { if (e.code !== "ENOENT") throw e; });
      if (exists) throw new CliUsageError("操作文件已存在，请指定新文件：" + output);
    }
    if (output && command !== "export" && command !== "export-parts" && !inspect) throw new CliUsageError("请通过 read、sample、preview 或 export 使用 --output");
    if (output && !/\.(?:json|png)$/iu.test(output)) throw new CliUsageError("画板输出需要 PNG 或 JSON 路径");
    const input: Record<string, unknown> = {
      project: projectRoot, action: command, name: option(arguments_, "name"), path: actionInputPath,
      offset: maybeNumber(arguments_, "offset"), limit: maybeNumber(arguments_, "limit"),
      clusters: maybeNumber(arguments_, "clusters"), compact: arguments_.flags.has("compact"), imageFormat:"png",
      onion: arguments_.flags.has("onion") || panel === "onion",
      diff: arguments_.flags.has("diff") || panel === "diff", template: option(arguments_, "template"),
      variants: await readOptionalJson(arguments_, "variants", projectRoot),
      assembly: await readOptionalJson(arguments_, "assembly", projectRoot),
      layer: maybeNumber(arguments_, "layer"), frame: maybeNumber(arguments_, "frame"), view: option(arguments_, "view"),
      sheet: arguments_.flags.has("sheet"), columns: maybeNumber(arguments_, "columns"), frameCount: maybeNumber(arguments_, "total-frames"),
      includeImage: inspect && /\.png$/iu.test(output ?? ""),
    };
    if ((inspect || command === "draw" && input["diff"]) && ["x","y","width","height"].some(k => option(arguments_, k) !== undefined)) {
      input["region"] = { x: maybeNumber(arguments_, "x") ?? 0, y: maybeNumber(arguments_, "y") ?? 0,
        width: maybeNumber(arguments_, "width"), height: maybeNumber(arguments_, "height") };
    } else {
      if (option(arguments_, "x") !== undefined || option(arguments_, "y") !== undefined) throw new CliUsageError("仅 read 和 preview 接受局部坐标");
      input["width"] = maybeNumber(arguments_, "width");
      input["height"] = maybeNumber(arguments_, "height");
    }
    input["expectedRevision"] = maybeNumber(arguments_, "expected-revision");
    input["zoom"] = maybeNumber(arguments_, "scale");
    input["blockSize"] = maybeNumber(arguments_, "tile-size");
    const recipe = await readOptionalJson(arguments_, "operations", projectRoot);
    if (recipe !== undefined) {
      input["operations"] = Array.isArray(recipe) ? recipe : objectRecord(recipe)?.["operations"];
      input["palette"] = objectRecord(recipe)?.["palette"];
      if (!Array.isArray(input["operations"])) throw new CliUsageError("画板 --operations 需要指令数组或含 operations 数组的调色板配方");
    }
    const preset = await readOptionalJson(arguments_, "palette", projectRoot);
    if (preset !== undefined) {
      if (input["palette"] !== undefined) throw new CliUsageError("请勿在配方和 --palette 中重复指定色板");
      input["palette"] = preset;
    }
    const refs = [
      ...optionValues(arguments_,"reference").map(path=>({source:"project",path})),
      ...optionValues(arguments_,"library-reference").map(path=>({source:"library",path})),
    ];
    if (refs.length) input["referenceImages"] = refs;
    const groups = optionValues(arguments_,"color-group");
    if (groups.length) input["colorGroups"] = groups;
    input["paletteMode"] = option(arguments_,"palette-mode");
    input["savePalette"] = arguments_.flags.has("save-palette");
    input["replacePalette"] = arguments_.flags.has("replace-palette");
    const result = checkedVisualResult(await runVisualWorker(action, input, { projectRoot }));
    const data = objectRecord(result["data"]);
    if (data) {
      if (panel) {
        const image = data[panel+"Image"];
        if (!image) throw new CliUsageError("缺少预览图，请检查 --assembly、--diff 或 --onion");
        data["image"] = image;
      }
      for (const key of ["overview","paletteImage","onionImage","assemblyImage","diffImage"]) delete data[key];
    }
    return compactImageResult(await writeVisualOutput(projectRoot, output, result, command === "export-parts"));
  }
  if (action === "import-png") {
    const file = option(arguments_, "file");
    if (!file || inputPaths.length || !/\.png$/iu.test(file)) throw new CliUsageError("import-png 需要 --file <本地图片.png>");
    if (option(arguments_, "output") !== undefined) throw new CliUsageError("import-png 自动生成原稿产物，请从 artifacts 读取路径");
    const path = resolve(file);
    const info = await stat(path);
    const max = Number(objectRecord(capabilityData["limits"])?.["requestBodyBytes"]);
    if (!info.isFile() || 4 * Math.ceil(info.size / 3) >= max) throw new CliUsageError("本地 PNG 必须为普通文件，编码后不能超过视觉服务请求上限");
    await assertOutsideReferenceLibrary(await resolveWritableInsideRoot(projectRoot, ".rwmod/visual-reviews"));
    const png = (await readFile(path)).toString("base64");
    return checkedVisualResult(await runVisualWorker(action, { project: projectRoot, fileName: basename(path), png }, { projectRoot }));
  }
  const operations = await readOptionalJson(arguments_, "operations", projectRoot);
  const document = await readOptionalJson(arguments_, "document", projectRoot);
  const effects = await readOptionalJson(arguments_, "effects", projectRoot);
  const logicBooleanOverrides = await readOptionalJson(arguments_, "logic-boolean-overrides", projectRoot);
  if (["alpha-clean", "pixel-repair", "frame-compare"].includes(action) && !actionInputPath && inputPaths.length === 0) {
    throw new CliUsageError(`${action} 需要 --path <图片.png>`);
  }
  const pathJson = (action === "render" || EFFECT_ACTIONS.has(action)) && actionInputPath !== undefined && /\.json$/iu.test(actionInputPath)
    ? await readJson(resolve(projectRoot, actionInputPath))
    : undefined;
  if (action === "serve") return startVisualServer(projectRoot);
  if (action === "screenshot") {
    const screenshotMode = mode ?? "capture";
    if (screenshotMode !== "capture" && screenshotMode !== "inbox") throw new CliUsageError("visual screenshot 的 --mode 必须是 capture 或 inbox");
    const snapshots = await queryVisualGuiSnapshots(projectRoot, screenshotMode);
    const latest = snapshots.at(-1);
    const result = {
      ok: true,
      data: {
        mode: screenshotMode,
        snapshots,
        ...(latest === undefined ? {} : { latest, image: { data: latest.data, mime: latest.mime, width: latest.width, height: latest.height } }),
      },
      diagnostics: [],
      warnings: [],
      artifacts: [],
    };
    return writeVisualOutput(projectRoot, option(arguments_, "output"), result);
  }
  if (action === "plan") {
    if (operations === undefined) throw new CliUsageError("project visual plan 必须提供 --operations <json>");
    return runWithVisualActivity(projectRoot, { operation: "plan" }, async () => {
      const operationInput = Array.isArray(operations)
        ? { operations, intent: "视觉素材变更" }
        : typeof operations === "object" && operations !== null
          ? operations as Record<string, unknown>
          : undefined;
      if (operationInput === undefined || !Array.isArray(operationInput["operations"])) {
        throw new CliUsageError("--operations 必须是操作数组或包含 operations 数组的对象");
      }
      const index = await scanProject(project);
      const parsedOperations = ChangeOperationSchema.array().parse(operationInput["operations"]);
      const metadata = typeof operationInput["metadata"] === "object" && operationInput["metadata"] !== null && !Array.isArray(operationInput["metadata"])
        ? operationInput["metadata"] as Readonly<Record<string, JsonValue>>
        : undefined;
      const planId = typeof operationInput["planId"] === "string" ? operationInput["planId"] : undefined;
      const changeInput = {
        intent: typeof operationInput["intent"] === "string" ? operationInput["intent"] : "视觉素材变更",
        operations: parsedOperations,
        ...(planId === undefined ? {} : { planId }),
        ...(metadata === undefined ? {} : { metadata }),
      };
      const plan = await prepareChangePlan(index, changeInput);
      const output = option(arguments_, "output");
      const outputPath = await resolveProjectArtifact(projectRoot, output ?? `.rwmod/plans/${plan.planHash}.plan.json`, ".rwmod/plans", /\.json$/iu);
      await assertOutsideReferenceLibrary(outputPath);
      await assertVisualAgentActive(index.root);
      await writeCanonicalJson(outputPath, plan);
      return { ok: true, data: { plan, output: outputPath }, diagnostics: [], warnings: [], artifacts: [] };
    });
  }
  const compact = compactVisualOptions(arguments_);
  if (compact["source"] === "project" && action !== "references") delete compact["source"];
  if (inputPaths.length) { delete compact["input"]; delete compact["inputs"]; }
  if (action === "alpha-clean" || action === "pixel-repair") {
    compact["includeImage"] = false;
    await assertOutsideReferenceLibrary(await resolveWritableInsideRoot(projectRoot, ".rwmod/visual-reviews"));
  }
  const officialAssetsRoot = option(arguments_, "official-assets-root");
  if (officialAssetsRoot !== undefined) compact["officialAssetsRoot"] = resolve(officialAssetsRoot);
  const transformSteps = action === "transform" && operations !== undefined
    ? Array.isArray(operations)
      ? operations
      : typeof operations === "object" && operations !== null && Array.isArray((operations as Record<string, unknown>)["steps"])
        ? (operations as Record<string, unknown>)["steps"] as unknown[]
        : undefined
    : undefined;
  if (action === "transform" && operations !== undefined && transformSteps === undefined) throw new CliUsageError("transform 的 --operations 必须是 steps 数组或包含 steps 数组的对象");
  const operationDocument = action === "render" || action === "animate" || action === "unit" || action === "motion-review" || action === "animation-edit"
    ? documentInput(document ?? (action === "render" ? pathJson ?? operations : action === "animation-edit" && !Array.isArray(operations) && objectRecord(operations)?.["edits"] === undefined ? operations : undefined))
    : undefined;
  const operationEffects = EFFECT_ACTIONS.has(action)
    ? effectsInput(effects ?? pathJson ?? operations)
    : undefined;
  const atlasEdits = action === "effect-atlas" ? effectAtlasEdits(arguments_) : [];
  const effectEditRequest = workerAction === "effect-edit" || action === "effect-atlas"
    ? normalizeEffectEditRequest(action === "effect-adjust" ? { edits: effectAdjustmentEdits(arguments_) } : action === "effect-atlas" ? atlasEdits.length === 0 ? undefined : { edits: atlasEdits } : operations, option(arguments_, "expected-hash"), arguments_.flags.has("reject-unknown"))
    : undefined;
  const sourceFile = option(arguments_, "source-file");
  let effectSource: string | undefined;
  if ((action === "effect-edit" || action === "effect-adjust" || action === "effect-atlas") && sourceFile !== undefined) {
    const sourcePath = resolve(projectRoot, sourceFile);
    const sourceRelative = relative(projectRoot, sourcePath);
    if (sourceRelative === ".." || sourceRelative.startsWith("../") || sourceRelative.startsWith("..\\") || isAbsolute(sourceRelative)) throw new CliUsageError("--source-file 必须位于项目根内");
    effectSource = await readFile(sourcePath, "utf8");
  }
  if (effectEditRequest !== undefined) {
    const source = option(arguments_, "source");
    if (source !== undefined && sourceFile !== undefined) throw new CliUsageError("Effect 编辑不能同时提供 --source 与 --source-file");
    if (optionValues(arguments_, "source").length > 1) throw new CliUsageError("Effect 编辑只能提供一份 --source 原文");
    if (effectSource !== undefined || source !== undefined) effectEditRequest["source"] = effectSource ?? source;
  }
  const sessionOptions = ["action", "session-id", "expected-revision", "preview-id", "request-id"];
  if (workerAction !== "effect-edit" && workerAction !== "animation-edit" && sessionOptions.some((key) => option(arguments_, key) !== undefined)) throw new CliUsageError("--action 与会话标识仅适用于 effect-edit/effect-adjust/animation-edit");
  if (workerAction === "effect-edit" && effectEditRequest !== undefined) {
    for (const [flag, field] of [["action", "action"], ["session-id", "sessionId"], ["preview-id", "previewId"], ["request-id", "requestId"]] as const) {
      const value = option(arguments_, flag);
      if (value !== undefined) effectEditRequest[field] = value;
    }
    if (option(arguments_, "expected-revision") !== undefined) effectEditRequest["expectedRevision"] = integerOption(arguments_, "expected-revision", 0, { min: 0, max: Number.MAX_SAFE_INTEGER });
    if (effectEditRequest["action"] === undefined && (actionInputPath !== undefined || inputPaths.length > 0 || effectEditRequest["sessionId"] !== undefined)) {
      const hasContent = effectEditRequest["source"] !== undefined || effectEditRequest["edit"] !== undefined || (Array.isArray(effectEditRequest["edits"]) ? effectEditRequest["edits"].length > 0 : effectEditRequest["edits"] !== undefined);
      effectEditRequest["action"] = hasContent ? "preview" : "read";
    }
    const sessionSchema = objectRecord(objectRecord(contracts["effect-edit"])?.["sessionInputSchema"]);
    const sessionActions = objectRecord(objectRecord(sessionSchema?.["properties"])?.["action"])?.["enum"];
    if (effectEditRequest["action"] !== undefined && (!Array.isArray(sessionActions) || !sessionActions.includes(effectEditRequest["action"]))) throw new CliUsageError(`--action 必须是 ${Array.isArray(sessionActions) ? sessionActions.join("、") : "共享 Effect 会话动作"}`);
    if (effectEditRequest["action"] === "commit" && ["source", "edit", "edits"].some((key) => effectEditRequest[key] !== undefined)) throw new CliUsageError("commit 只能确认 previewId，不能同时携带 source/edit/edits；请先 preview");
  }
  const animationEditOperations = action === "animation-edit" ? Array.isArray(operations) ? operations : objectRecord(operations)?.["edits"] : undefined;
  const animationEditRequest: Record<string, unknown> | undefined = workerAction === "animation-edit" ? { ...(operationDocument === undefined ? {} : { document: operationDocument }), ...(animationEditOperations === undefined ? {} : { edits: animationEditOperations }) } : undefined;
  if (animationEditRequest !== undefined) {
    for (const [flag, field] of [["action", "action"], ["session-id", "sessionId"], ["preview-id", "previewId"], ["request-id", "requestId"]] as const) {
      const value = option(arguments_, flag);
      if (value !== undefined) animationEditRequest[field] = value;
    }
    if (option(arguments_, "expected-revision") !== undefined) animationEditRequest["expectedRevision"] = integerOption(arguments_, "expected-revision", 0, { min: 0, max: Number.MAX_SAFE_INTEGER });
    if (animationEditRequest["action"] === undefined && actionInputPath !== undefined) animationEditRequest["action"] = operationDocument === undefined ? "read" : "preview";
    const sessionSchema = objectRecord(objectRecord(contracts["animation-edit"])?.["sessionInputSchema"]);
    const sessionActions = objectRecord(objectRecord(sessionSchema?.["properties"])?.["action"])?.["enum"];
    if (animationEditRequest["action"] !== undefined && (!Array.isArray(sessionActions) || !sessionActions.includes(animationEditRequest["action"]))) throw new CliUsageError(`--action 必须是 ${Array.isArray(sessionActions) ? sessionActions.join("、") : "共享动画会话动作"}`);
    if (animationEditRequest["action"] === "commit" && animationEditRequest["document"] !== undefined) throw new CliUsageError("commit 只能确认 previewId，不能同时携带 document");
  }
  const payload = {
    ...(libraryOnly ? {} : { project: projectRoot }),
    action: workerAction,
    ...(positionalPath === undefined && optionPath === undefined ? {} : { path: positionalPath ?? optionPath }),
    ...compact,
    options: compact,
    ...(transformSteps === undefined
      ? operations === undefined || EFFECT_ACTIONS.has(action) || action === "render" || action === "effect-edit" || action === "effect-adjust" || action === "effect-atlas" || action === "animation-edit" ? {} : { operations }
      : { steps: transformSteps }),
    ...(operationDocument === undefined ? {} : { document: operationDocument }),
    ...(operationEffects === undefined ? {} : { effects: operationEffects }),
    ...(effectEditRequest === undefined ? {} : effectEditRequest),
    ...(animationEditRequest === undefined ? {} : animationEditRequest),
    ...(effectSource === undefined ? {} : { source: effectSource }),
    ...(logicBooleanOverrides === undefined ? {} : { logicBooleanOverrides }),
    ...(option(arguments_, "source-project") === undefined ? {} : { sourceProject: resolve(option(arguments_, "source-project") as string) }),
    ...(option(arguments_, "workspace") === undefined ? {} : { workspace: resolve(option(arguments_, "workspace") as string) }),
  };
  const timeoutMs = integerOption(arguments_, "timeout-ms", 120_000, { min: 1, max: 600_000 });
  const workerOptions = libraryOnly ? { timeoutMs } : { projectRoot, timeoutMs };
  const output = action === "motion-review" && !libraryOnly ? option(arguments_, "output") ?? `.rwmod/visual-reviews/motion-review-${option(arguments_, "quality") ?? "medium"}-${randomUUID()}.png` : option(arguments_, "output");
  const full = arguments_.flags.has("full");
  const processOne = async (path: string | undefined, destination: string | undefined): Promise<unknown> => {
    const raw = checkedVisualResult(await runVisualWorker(workerAction, path === undefined ? payload : { ...payload, path }, workerOptions));
    if (action === "frame-compare" && /\.png$/iu.test(destination ?? "")) {
      const data = objectRecord(raw["data"]);
      if (data?.["alignment"] === "triggerTick" && data["firstDifference"] === null) {
        return { ...raw, warnings: [...(Array.isArray(raw["warnings"]) ? raw["warnings"] : []), "没有可输出的差异帧，未生成 PNG"] };
      }
    }
    const compact = (value: unknown) => {
      if (ART_ACTIONS.has(action) || (action === "motion-review" && !libraryOnly) || (action === "inspect" && destination !== undefined)) return compactImageResult(value);
      if (action === "unit") return compactUnitVisualResult(value, {
        includeSources: full || arguments_.flags.has("include-sources"),
        includeDocument: full || arguments_.flags.has("include-document"),
        includeImage: full || (arguments_.flags.has("include-image") && destination === undefined),
      });
      if (["effect-preview", "effect-trace", "effect-scenario", "effects", "effect"].includes(action)) return compactEffectPreviewResult(value, {
        includeFrames: full || arguments_.flags.has("include-frames"),
        includeSpecs: full || arguments_.flags.has("include-specs"),
        includeCatalog: full || arguments_.flags.has("include-catalog"),
        includeReferences: full || arguments_.flags.has("include-references"),
        selectedRoot: option(arguments_, "root"),
      });
      return value;
    };
    if (destination && /\.json$/iu.test(destination) && ART_ACTIONS.has(action)) {
      return writeVisualOutput(projectRoot, destination, compact(raw));
    }
    return compact(await writeVisualOutput(projectRoot, destination, raw));
  };
  if (inputPaths.length <= 1) return processOne(inputPaths[0], output);
  // 每张处理完再取下一张，避免大量原始 RGBA 与多个像素修复进程同时驻留。
  const results: unknown[] = [];
  let failed = 0;
  for (const [index, path] of inputPaths.entries()) {
    try {
      results.push(await processOne(path, output === undefined ? undefined : indexedOutput(output, index)));
    } catch (error) {
      failed++;
      const code = error instanceof Error && "code" in error ? error.code : "RWMOD_VISUAL_OPERATION_FAILED";
      const message = error instanceof Error ? error.message : String(error);
      results.push({ ok: false, data: null, diagnostics: [{ severity: "error", code, message, path }], warnings: [], artifacts: [] });
    }
  }
  if (failed) throw new VisualExtensionError("RWMOD_VISUAL_BATCH_FAILED", `${failed} / ${results.length} 个视觉输入失败`, { results });
  return ART_ACTIONS.has(action) || (action === "motion-review" && !libraryOnly) || (action === "inspect" && output !== undefined)
    ? results : { ok: true, data: results, diagnostics: [], warnings: [], artifacts: [] };
}

function compactUnitVisualResult(
  result: unknown,
  options: { readonly includeSources: boolean; readonly includeDocument: boolean; readonly includeImage: boolean },
): unknown {
  if (options.includeSources && options.includeDocument && options.includeImage) return result;
  const envelope = objectRecord(result);
  const data = objectRecord(envelope?.["data"]);
  if (envelope === undefined || data === undefined) return result;
  const nextData: Record<string, unknown> = { ...data };
  if (!options.includeSources && Array.isArray(nextData["effectiveSources"])) {
    nextData["effectiveSourceCount"] = nextData["effectiveSources"].length;
    delete nextData["effectiveSources"];
  }
  if (!options.includeDocument && objectRecord(nextData["document"]) !== undefined) {
    const doc = objectRecord(nextData["document"])!;
    nextData["documentSummary"] = {
      animationCount: Array.isArray(doc["animations"]) ? doc["animations"].length : 0,
      layerCount: Array.isArray(nextData["layers"]) ? nextData["layers"].length : 0,
    };
    delete nextData["document"];
  }
  if (!options.includeImage) {
    const img = objectRecord(nextData["image"]);
    if (img !== undefined && typeof img["data"] === "string") {
      const { data: _inline, ...meta } = img;
      nextData["image"] = meta;
    }
  }
  if ("diagnostics" in nextData && Array.isArray(envelope["diagnostics"])) {
    delete nextData["diagnostics"];
  }
  return { ...envelope, data: nextData };
}

function compactEffectPreviewResult(
  result: unknown,
  options: {
    readonly includeFrames: boolean;
    readonly includeSpecs: boolean;
    readonly includeCatalog: boolean;
    readonly includeReferences: boolean;
    readonly selectedRoot: string | undefined;
  },
): unknown {
  const envelope = objectRecord(result);
  const data = objectRecord(envelope?.["data"]);
  if (envelope === undefined || data === undefined) return result;
  const nextData: Record<string, unknown> = { ...data };
  // 顶层 envelope.diagnostics 已包含完整诊断，避免 data.diagnostics 2× 重复。
  if ("diagnostics" in nextData && Array.isArray(envelope["diagnostics"])) {
    delete nextData["diagnostics"];
  }
  if (!options.includeSpecs && "fieldSpecs" in nextData) {
    delete nextData["fieldSpecs"];
  }
  if (!options.includeFrames && Array.isArray(nextData["frames"])) {
    nextData["frameCount"] = nextData["frames"].length;
    delete nextData["frames"];
  }
  if (!options.includeCatalog && Array.isArray(nextData["effectCatalog"])) {
    const catalog = nextData["effectCatalog"] as readonly Record<string, unknown>[];
    nextData["effectCatalogCount"] = catalog.length;
    const rootLower = (options.selectedRoot ?? (typeof nextData["selectedEffect"] === "string" ? nextData["selectedEffect"] : undefined))?.toLocaleLowerCase("en");
    const filtered = rootLower === undefined
      ? catalog.slice(0, 10)
      : catalog.filter((item) =>
          typeof item["name"] === "string" && item["name"].toLocaleLowerCase("en") === rootLower
          || typeof item["root"] === "string" && item["root"].toLocaleLowerCase("en") === rootLower,
        );
    nextData["effectCatalog"] = filtered.map((item) => ({
      name: item["name"],
      root: item["root"],
      available: item["available"],
      source: item["source"],
      ...(item["life"] !== null && item["life"] !== undefined ? { life: item["life"] } : {}),
      ...(Array.isArray(item["chain"]) && item["chain"].length > 0 ? { chain: item["chain"] } : {}),
    }));
  }
  if (!options.includeReferences && Array.isArray(nextData["references"])) {
    nextData["referenceCount"] = nextData["references"].length;
    delete nextData["references"];
  }
  return { ...envelope, data: nextData };
}
