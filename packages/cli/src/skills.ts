import { createHash, randomUUID } from "node:crypto";
import { lstat, mkdir, opendir, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import { basename, dirname, extname, join, relative, resolve, sep } from "node:path";
import { sha256 } from "@rwmod/schema";
import { zipSync, type Zippable } from "fflate";
import {
  CliUsageError,
  assertNoUnknownOptions,
  option,
  requiredOption,
  type ParsedArguments,
} from "./args.js";

const REQUIRED_SKILLS = [
  "rwmod",
  "rwmod-audit",
  "rwmod-author",
  "rwmod-codegraph",
  "rwmod-evidence",
  "rwmod-query",
  "rwmod-simulator",
  "rwmod-visual",
] as const;
const FIXED_TIME = new Date("1980-01-01T00:00:00.000Z");

interface SkillFile {
  readonly relativePath: string;
  readonly absolutePath: string;
  readonly content: Uint8Array;
}

export interface SkillCheck {
  readonly name: string;
  readonly path: string;
  readonly estimatedTokens: number;
  readonly evaluationCount: number;
  readonly files: readonly string[];
}

interface EvaluationDefinition {
  readonly id: number;
  readonly prompt: string;
  readonly expected_output: string;
  readonly files: readonly string[];
  readonly expectations: readonly string[];
}

const SPREADSHEET_EXTENSIONS = new Set([".xls", ".xlsx", ".xlsm", ".xlsb"]);

function estimatedTokens(text: string): number {
  const cjk = text.match(/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/gu)?.length ?? 0;
  const other = text.replace(/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\s]/gu, "");
  const words = text.match(/[A-Za-z0-9_./:-]+/gu)?.length ?? 0;
  return cjk + Math.ceil(other.length / 4) + Math.ceil(words / 3);
}

function frontmatter(text: string, path: string): Readonly<Record<string, string>> {
  const match = /^---\n([\s\S]*?)\n---(?:\n|$)/u.exec(text.replaceAll("\r\n", "\n"));
  if (match === null) throw new Error(`Skill 缺少 YAML frontmatter：${path}`);
  const fields: Record<string, string> = {};
  for (const line of (match[1] ?? "").split("\n")) {
    const field = /^([A-Za-z][A-Za-z0-9_-]*):\s*(.+)$/u.exec(line);
    if (field?.[1] !== undefined && field[2] !== undefined) fields[field[1]] = field[2].trim();
  }
  return fields;
}

async function collectFiles(root: string): Promise<readonly SkillFile[]> {
  const files: SkillFile[] = [];
  async function walk(directory: string): Promise<void> {
    const handle = await opendir(directory);
    const entries = [];
    for await (const entry of handle) entries.push(entry);
    entries.sort((left, right) => left.name.localeCompare(right.name, "en"));
    for (const entry of entries) {
      const path = join(directory, entry.name);
      if (entry.isSymbolicLink()) throw new Error(`Skill 不允许包含符号链接：${path}`);
      if (entry.isDirectory()) await walk(path);
      else if (entry.isFile()) {
        files.push({
          relativePath: relative(root, path).replaceAll("\\", "/"),
          absolutePath: path,
          content: await readFile(path),
        });
      }
    }
  }
  await walk(root);
  return files;
}

function assertInside(base: string, candidate: string): void {
  const relativePath = relative(resolve(base), resolve(candidate));
  if (relativePath === "" || relativePath === ".." || relativePath.startsWith(`..${sep}`)) {
    throw new Error(`安装目标必须是目标根下的具体 Skill 目录：${candidate}`);
  }
}

function isInside(base: string, candidate: string): boolean {
  const relativePath = relative(resolve(base), resolve(candidate));
  return relativePath === "" || (relativePath !== ".." && !relativePath.startsWith(`..${sep}`));
}

function nonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function stringArray(value: unknown): readonly string[] | undefined {
  return Array.isArray(value) && value.every(nonEmptyString) ? value : undefined;
}

async function validateEvaluations(source: string, name: string, directory: string): Promise<number> {
  if (name === "rwmod") return 0;
  const evaluationPath = join(directory, "evals", "evals.json");
  let input: unknown;
  try {
    input = JSON.parse(await readFile(evaluationPath, "utf8"));
  } catch (error) {
    throw new Error(`${name} 缺少有效的 evals/evals.json`, { cause: error });
  }
  if (typeof input !== "object" || input === null || Array.isArray(input)) {
    throw new Error(`${evaluationPath} 必须是 JSON 对象`);
  }
  const object = input as Readonly<Record<string, unknown>>;
  if (object["skill_name"] !== name || !Array.isArray(object["evals"])) {
    throw new Error(`${evaluationPath} 的 skill_name 或 evals 无效`);
  }
  if (object["evals"].length !== 12) {
    throw new Error(`${name} 必须恰好包含 12 个评测任务`);
  }

  const fixtureRoot = resolve(source, "evaluation", "fixtures");
  const ids = new Set<number>();
  for (const rawEvaluation of object["evals"]) {
    if (typeof rawEvaluation !== "object" || rawEvaluation === null || Array.isArray(rawEvaluation)) {
      throw new Error(`${evaluationPath} 包含非对象评测项`);
    }
    const raw = rawEvaluation as Readonly<Record<string, unknown>>;
    const evaluation: EvaluationDefinition = {
      id: typeof raw["id"] === "number" ? raw["id"] : Number.NaN,
      prompt: nonEmptyString(raw["prompt"]) ? raw["prompt"] : "",
      expected_output: nonEmptyString(raw["expected_output"]) ? raw["expected_output"] : "",
      files: stringArray(raw["files"]) ?? [],
      expectations: stringArray(raw["expectations"]) ?? [],
    };
    if (!Number.isInteger(evaluation.id) || evaluation.id < 1 || evaluation.id > 12 || ids.has(evaluation.id)) {
      throw new Error(`${evaluationPath} 的评测 ID 必须是唯一的 1..12`);
    }
    ids.add(evaluation.id);
    if (evaluation.prompt.length === 0 || evaluation.expected_output.length === 0) {
      throw new Error(`${name} 评测 ${evaluation.id} 缺少 prompt 或 expected_output`);
    }
    if (evaluation.expectations.length === 0) {
      throw new Error(`${name} 评测 ${evaluation.id} 至少需要一项可验证 expectation`);
    }
    for (const fixture of evaluation.files) {
      const absolute = resolve(dirname(evaluationPath), fixture);
      if (!isInside(fixtureRoot, absolute)) {
        throw new Error(`${name} 评测 ${evaluation.id} 只能引用仓库内最小合成夹具：${fixture}`);
      }
      if (SPREADSHEET_EXTENSIONS.has(extname(absolute).toLocaleLowerCase("en"))) {
        throw new Error(`${name} 评测 ${evaluation.id} 不得携带真实表格；表格测试必须在临时目录动态生成`);
      }
      let info;
      try {
        info = await lstat(absolute);
      } catch (error) {
        throw new Error(`${name} 评测 ${evaluation.id} 引用了不存在的夹具：${fixture}`, { cause: error });
      }
      if (info.isSymbolicLink() || !info.isFile()) {
        throw new Error(`${name} 评测 ${evaluation.id} 的夹具必须是普通文件：${fixture}`);
      }
      if (info.size > 256 * 1024) {
        throw new Error(`${name} 评测 ${evaluation.id} 的夹具超过 256 KiB 最小语料上限：${fixture}`);
      }
    }
  }
  return object["evals"].length;
}

async function skillDirectories(source: string): Promise<readonly string[]> {
  const handle = await opendir(source);
  const directories: string[] = [];
  for await (const entry of handle) {
    if (!entry.isDirectory()) continue;
    const skillPath = join(source, entry.name, "SKILL.md");
    try {
      if ((await lstat(skillPath)).isFile()) directories.push(join(source, entry.name));
    } catch {
      // 非 Skill 子目录不参与构建。
    }
  }
  return directories.sort((left, right) => left.localeCompare(right, "en"));
}

async function fingerprintSkills(directories: readonly string[]): Promise<string> {
  const hash = createHash("sha256");
  for (const directory of directories) {
    for (const file of await collectFiles(directory)) {
      hash.update(`skills/${basename(directory)}/${file.relativePath}\0`);
      hash.update(file.content);
      hash.update("\0");
    }
  }
  return hash.digest("hex");
}

export async function skillFingerprint(sourceInput: string): Promise<string> {
  return fingerprintSkills(await skillDirectories(resolve(sourceInput)));
}

export async function checkSkills(sourceInput: string): Promise<readonly SkillCheck[]> {
  const source = resolve(sourceInput);
  const directories = await skillDirectories(source);
  const names = directories.map((directory) => basename(directory)).sort();
  if (JSON.stringify(names) !== JSON.stringify([...REQUIRED_SKILLS].sort())) {
    throw new Error(`Skill 源必须恰好包含：${REQUIRED_SKILLS.join("、")}；当前为：${names.join("、")}`);
  }
  const checks: SkillCheck[] = [];
  for (const directory of directories) {
    const name = basename(directory);
    const skillPath = join(directory, "SKILL.md");
    const text = await readFile(skillPath, "utf8");
    const metadata = frontmatter(text, skillPath);
    if (metadata["name"] !== name) throw new Error(`${skillPath} 的 name 必须等于目录名 ${name}`);
    if ((metadata["description"] ?? "").length < 20) throw new Error(`${skillPath} 的 description 过短`);
    const tokens = estimatedTokens(text);
    const budget = name === "rwmod" ? 1_500 : 2_500;
    if (tokens > budget) throw new Error(`${name} 指令估算 ${tokens} token，超过预算 ${budget}`);
    const files = await collectFiles(directory);
    const evaluationCount = await validateEvaluations(source, name, directory);
    for (const link of text.matchAll(/\[[^\]]*\]\(([^)]+)\)/gu)) {
      const target = link[1];
      if (target === undefined || /^(?:https?:|#)/u.test(target)) continue;
      const absolute = resolve(dirname(skillPath), target.split("#", 1)[0] ?? target);
      try {
        await lstat(absolute);
      } catch {
        throw new Error(`${skillPath} 引用了不存在的资源：${target}`);
      }
    }
    checks.push({
      name,
      path: directory,
      estimatedTokens: tokens,
      evaluationCount,
      files: files.map((file) => file.relativePath),
    });
  }
  return checks;
}

async function buildSkills(source: string, output: string): Promise<unknown> {
  const checks = await checkSkills(source);
  await mkdir(output, { recursive: true });
  const artifacts = [];
  for (const check of checks) {
    const files = await collectFiles(check.path);
    const archiveInput: Zippable = {};
    for (const file of files) {
      archiveInput[`${check.name}/${file.relativePath}`] = [file.content, { level: 9, mtime: FIXED_TIME }];
    }
    const archive = zipSync(archiveInput, { level: 9, mtime: FIXED_TIME });
    const outputPath = join(output, `${check.name}.skill`);
    await writeFile(outputPath, archive);
    artifacts.push({ name: check.name, outputPath, size: archive.length, contentHash: sha256(archive) });
  }
  return { source, output, artifacts };
}

async function installFile(path: string, content: Uint8Array | string) {
  const tmp = path + "." + randomUUID() + ".tmp";
  await mkdir(dirname(path), { recursive: true });
  try {
    await writeFile(tmp, content, { flag: "wx" });
    await rename(tmp, path);
  } finally { await rm(tmp, { force: true }); }
}

async function installSkills(arguments_: ParsedArguments): Promise<unknown> {
  const source = resolve(requiredOption(arguments_, "source"));
  const checks = await checkSkills(source);
  const fingerprint = await fingerprintSkills(checks.map((check) => check.path));
  const target = option(arguments_, "target") ?? "agents";
  if (!["agents", "codex", "claude", "both"].includes(target)) {
    throw new CliUsageError("--target 必须是 agents、codex、claude 或 both");
  }
  const userRoot = process.env["USERPROFILE"] ?? process.env["HOME"];
  const codexHome = process.env["CODEX_HOME"];
  const codexDefault = codexHome === undefined
    ? userRoot === undefined ? undefined : join(userRoot, ".codex", "skills")
    : join(codexHome, "skills");
  const claudeDefault = userRoot === undefined ? undefined : join(userRoot, ".claude", "skills");
  if ((target === "codex" || target === "both") && option(arguments_, "codex-dir") === undefined && codexDefault === undefined) {
    throw new Error("无法确定 Codex Skill 目录，请设置 CODEX_HOME 或提供 --codex-dir");
  }
  if ((target === "claude" || target === "both") && option(arguments_, "claude-dir") === undefined && claudeDefault === undefined) {
    throw new Error("无法确定 Claude Skill 目录，请提供 --claude-dir");
  }
  const agentsDefault = userRoot === undefined ? undefined : join(userRoot, ".agents", "skills");
  if (target === "agents" && option(arguments_, "agents-dir") === undefined && agentsDefault === undefined) throw new Error("请提供 --agents-dir");
  const roots = [
    ...(target === "agents" ? [{ target: "agents", root: resolve(option(arguments_, "agents-dir") ?? agentsDefault ?? "") }] : []),
    ...(target === "codex" || target === "both"
      ? [{ target: "codex", root: resolve(option(arguments_, "codex-dir") ?? codexDefault ?? "") }]
      : []),
    ...(target === "claude" || target === "both"
      ? [{ target: "claude", root: resolve(option(arguments_, "claude-dir") ?? claudeDefault ?? "") }]
      : []),
  ];
  const installed = [];
  for (const installation of roots) {
    const preview = arguments_.flags.has("dry-run");
    if (!preview) await mkdir(installation.root, { recursive: true });
    for (const check of checks) {
      const destination = resolve(installation.root, check.name);
      assertInside(installation.root, destination);
      const files = await collectFiles(check.path);
      const changed: string[] = [];
      const existing = await lstat(destination).catch((e: NodeJS.ErrnoException) => { if (e.code !== "ENOENT") throw e; });
      // 本机开发时可让技能目录直接指向正在编辑的源目录。绝不经由其它链接写入。
      if (existing?.isSymbolicLink() && await realpath(destination) === await realpath(check.path)) continue;
      if (existing && !existing.isDirectory()) throw new Error("技能目标不能是文件或链接：" + destination);
      for (const file of files) {
        const outputPath = join(destination, file.relativePath);
        assertInside(destination, outputPath);
        let parent = dirname(outputPath);
        while (parent !== destination) {
          const info = await lstat(parent).catch((e: NodeJS.ErrnoException) => { if (e.code !== "ENOENT") throw e; });
          if (info && !info.isDirectory()) throw new Error("技能子目录不能是文件或链接：" + parent);
          parent = dirname(parent);
        }
        const info = await lstat(outputPath).catch((e: NodeJS.ErrnoException) => { if (e.code !== "ENOENT") throw e; });
        if (info && !info.isFile()) throw new Error("技能目标必须为普通文件：" + outputPath);
        if (info && (await readFile(outputPath)).equals(file.content)) continue;
        changed.push(file.relativePath);
        if (preview) continue;
        if (existing && !arguments_.flags.has("force")) throw new Error(`Skill 已存在，显式使用 --force 才能替换：${destination}`);
        await installFile(outputPath, file.content);
      }
      if (changed.length) installed.push({ target: installation.target, name: check.name, path: destination, changed });
    }
    const stamp = join(installation.root, ".rwmod-toolkit-stamp");
    if (!preview && installation.target !== "claude" && (await readFile(stamp, "utf8").catch(() => null))?.trim() !== fingerprint) {
      await installFile(stamp, fingerprint + "\n");
    }
  }
  return arguments_.flags.has("dry-run") ? { dryRun: true, fingerprint, differences: installed } : { installed };
}

export async function runSkillCommand(
  subcommand: string | undefined,
  arguments_: ParsedArguments,
): Promise<unknown> {
  if (subcommand === "check") {
    assertNoUnknownOptions(arguments_, ["source"]);
    return { valid: true, skills: await checkSkills(requiredOption(arguments_, "source")) };
  }
  if (subcommand === "build") {
    assertNoUnknownOptions(arguments_, ["source", "output"]);
    return buildSkills(resolve(requiredOption(arguments_, "source")), resolve(requiredOption(arguments_, "output")));
  }
  if (subcommand === "install") {
    assertNoUnknownOptions(arguments_, ["source", "target", "agents-dir", "codex-dir", "claude-dir"], ["force", "dry-run"]);
    return installSkills(arguments_);
  }
  throw new CliUsageError("skill 子命令必须是 build、install 或 check");
}
