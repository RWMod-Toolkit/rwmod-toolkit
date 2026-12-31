import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import {
  copyFile,
  mkdir,
  mkdtemp,
  opendir,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { pathToFileURL } from "node:url";
import { spawnSync } from "node:child_process";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const metadata = JSON.parse(await readFile(join(root, "package.json"), "utf8"));
const artifacts = join(root, "artifacts");
const releasePath = join(artifacts, "release.json");
const checksumsPath = join(artifacts, "SHA256SUMS.txt");
const extensionLockPath = join(root, "release", "extensions.lock.json");
const extensionLock = JSON.parse(await readFile(extensionLockPath, "utf8"));
const temporaryRoot = await mkdtemp(join(tmpdir(), "rwmod-toolkit-release-"));
const patternLibraryRoot = join(root, "knowledge", "extensions", "rwmod-pattern-library");
const visualRoot = join(root, "extensions", "rwmod-visual");
const simulatorRoot = resolve(root, "..", "rwmod-simulator");
const codegraphRoot = resolve(root, "..", "codegraph-rwmod");
const portableRuntime = join(temporaryRoot, "runtime");
const skillsOutput = join(temporaryRoot, "skills");
const rustCliBinary = join(root, "bin", process.platform === "win32" ? "rwmod.exe" : "rwmod");
const allVariants = ["core", "pro", "ultimate"];
const variantInput = process.env.RWMOD_RELEASE_VARIANTS ?? "all";
const selectedVariants = variantInput === "all"
  ? allVariants
  : variantInput.split(",").map((value) => value.trim()).filter(Boolean);
if (selectedVariants.length === 0 || selectedVariants.some((kind) => !allVariants.includes(kind))) {
  throw new Error("RWMOD_RELEASE_VARIANTS 必须是 all 或 core,pro,ultimate 的非空子集");
}

function run(command, arguments_, options = {}) {
  const result = spawnSync(command, arguments_, {
    cwd: options.cwd ?? root,
    env: { ...process.env, ...options.env },
    encoding: options.encoding ?? "utf8",
    stdio: options.stdio ?? "pipe",
    maxBuffer: 64 * 1024 * 1024,
    windowsHide: true,
    shell: options.shell ?? false,
  });
  if (result.error !== undefined) throw result.error;
  if (result.status !== 0) {
    const stderr = Buffer.isBuffer(result.stderr) ? result.stderr.toString("utf8") : result.stderr;
    const stdout = Buffer.isBuffer(result.stdout) ? result.stdout.toString("utf8") : result.stdout;
    const termination = result.status === null
      ? `signal=${result.signal ?? "unknown"}`
      : `exitCode=${result.status}`;
    throw new Error(`${command} ${arguments_.join(" ")} 失败（${termination}）：${[stderr, stdout].filter(Boolean).join("\n") || "子进程没有输出"}`);
  }
  return result.stdout;
}

function runPnpm(arguments_) {
  const pnpm = process.env.npm_execpath;
  if (pnpm === undefined || !pnpm.toLocaleLowerCase("en").includes("pnpm")) {
    throw new Error("请使用 corepack pnpm release 运行发布脚本");
  }
  return run(process.execPath, [pnpm, ...arguments_], { stdio: "inherit" });
}

function createZip(artifact, parent, entry) {
  if (process.platform === "win32") run("tar", ["-a", "-cf", artifact, "-C", parent, entry]);
  else run("zip", ["-q", "-r", artifact, entry], { cwd: parent });
}

function extractArchive(artifact, destination) {
  if (artifact.toLocaleLowerCase("en").endsWith(".zip") && process.platform !== "win32") {
    run("unzip", ["-q", artifact, "-d", destination]);
  } else {
    run("tar", ["-xf", artifact, "-C", destination]);
  }
}

function trackedFiles(repository) {
  const output = run("git", ["-c", "core.quotepath=false", "ls-files", "-z"], {
    cwd: repository,
    encoding: "buffer",
  });
  return output.toString("utf8").split("\0").filter(Boolean);
}

function repositoryState(repository) {
  return {
    repository,
    commit: String(run("git", ["rev-parse", "HEAD"], { cwd: repository })).trim(),
    dirty: String(run("git", ["status", "--porcelain=v1"], { cwd: repository })).trim().length > 0,
  };
}

function releaseSources() {
  return [root, join(root, "knowledge"), patternLibraryRoot].map(repositoryState);
}

function assertCleanReleaseSources(sources) {
  const dirty = sources.filter((source) => source.dirty);
  if (dirty.length > 0 && process.env.RWMOD_ALLOW_DIRTY_RELEASE !== "1") {
    throw new Error(`正式发布拒绝未提交来源：${dirty.map((source) => source.repository).join("、")}；仅本地验收可显式设置 RWMOD_ALLOW_DIRTY_RELEASE=1`);
  }
}

function lockedExtension(name) {
  const extension = extensionLock.extensions?.find((item) => item.name === name);
  if (extension === undefined || !/^v\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/u.test(extension.tag ?? "")
      || !/^[a-f0-9]{40}$/u.test(extension.commit ?? "")) {
    throw new Error(`扩展发布锁缺少有效的 ${name}`);
  }
  return extension;
}

async function copy(source, destination) {
  await mkdir(dirname(destination), { recursive: true });
  await copyFile(source, destination);
}

async function filesUnder(directory) {
  if (!existsSync(directory)) return [];
  const files = [];
  const handle = await opendir(directory);
  for await (const entry of handle) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) files.push(...await filesUnder(path));
    else if (entry.isFile()) files.push(path);
  }
  return files;
}

async function linksUnder(directory) {
  if (!existsSync(directory)) return [];
  const links = [];
  const handle = await opendir(directory);
  for await (const entry of handle) {
    const path = join(directory, entry.name);
    if (entry.isSymbolicLink()) links.push(path);
    else if (entry.isDirectory()) links.push(...await linksUnder(path));
  }
  return links;
}

const samplePaths = new Set(JSON.parse(await readFile(join(root, "examples", "catalog.json"), "utf8")).lessons
  .map(item => item.samplePath)
  .filter(path => /^examples\/tutorial-[a-z0-9-]+\/samples\/[a-z0-9-]+\.(?:ini|template)$/u.test(path)));

function includeTracked(path) {
  const rootFiles = new Set([
    "LICENSE",
    "NOTICE",
    "README.md",
    "package.json",
    "pnpm-lock.yaml",
    "pnpm-workspace.yaml",
    "rwmod.mjs",
    "release/extensions.lock.json",
    "tsconfig.base.json",
    "tsconfig.json",
  ]);
  if (rootFiles.has(path) || samplePaths.has(path) || path === "examples/tutorial-templates-resources/samples/digits.png") return true;
  if (path.startsWith("examples/")) {
    return /^examples\/(?:catalog\.json|rwmod\.(?:config|mcp)\.json|[a-z0-9-]+\/(?:README\.md|rwmod\.config\.json|mod\/(?:units|components)\/[^/]+\.(?:ini|template)|mod\/mod-info\.txt|mod\/assets\/neutral\.png|(?:mod\/)?tests\/simulator\/[^/]+\.rwsim\.json))$/u.test(path);
  }
  if (path.startsWith("skills/")) return true;
  if (!path.startsWith("packages/") || path.includes("/evaluation/") || path.includes("/scripts/")) return false;
  return !path.endsWith(".test.ts");
}

function includeGenerated(path) {
  const name = basename(path);
  return !name.endsWith(".node") && name !== ".tsbuildinfo" && name !== ".rwmod-build-stamp" && !name.includes(".test.");
}

function sha256(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

async function rejectMachinePaths(directory) {
  const candidates = new Set([
    root,
    dirname(root),
    homedir(),
    process.env.USERPROFILE,
  ].filter((value) => typeof value === "string" && value.length > 3));
  const needles = [...candidates].flatMap((value) => [
    value,
    value.replaceAll("\\", "/"),
    value.replaceAll("\\", "\\\\"),
  ]);
  for (const path of await filesUnder(directory)) {
    const bytes = await readFile(path);
    const latin = bytes.toString("latin1").toLocaleLowerCase("en");
    for (const needle of needles) {
      if (latin.includes(needle.toLocaleLowerCase("en")) || bytes.includes(Buffer.from(needle, "utf16le"))) {
        throw new Error(`发布包包含本机路径：${relative(directory, path)}`);
      }
    }
  }
}

function variantDescription(kind) {
  const descriptions = {
    core: "只包含 rwmod-toolkit 核心 CLI、MCP、Skill 和预编译产物；不携带知识库、模式库或模拟器扩展。",
    pro: "包含 core、基础 rustedwarfare-rwmod 知识库和已构建的 rwmod-simulator 便携目录；模式库和 CodeGraph 保持可选。",
    ultimate: "包含 pro、进阶模式库、视觉扩展和可直接运行的 CodeGraph RWMod。实际扩展版本请查看包内 release.json。",
  };
  const simulator = kind === "core" ? "" : "\n\n内置模拟器随包解析。用 sim status 查看来源，用 sim link managed 恢复随包解析。";
  const codegraph = kind !== "ultimate" ? "" : `\n\nultimate 已包含无需 npm install 的补丁版 CodeGraph；运行入口和来源信息以 \`extensions/codegraph-rwmod/release.json\` 为准。Agent 应优先使用该扩展，扩展不可用时工具包仍可完整运行。`;
  const rustCli = `\n\n默认入口为 Rust CLI/MCP \`.\\bin\\rwmod.exe\`（无需 Node.js 即可运行静态分析、有效配置、引用与 MCP stdio，个人库、配方与条件同步自动使用随包扩展宿主，视觉渲染由 \`node .\\rwmod.mjs\` 与 \`rwmod-visual\` 提供）。`;
  return `# rwmod-toolkit ${metadata.version} ${kind}\n\n${descriptions[kind]}\n\n要求：Windows x64 与 Node.js >=22。部署 ZIP 已携带 CLI/MCP 的生产依赖，首次启动不需要 Corepack、pnpm 或联网。\n\n解压后在 \`rwmod-toolkit/\` 目录运行：\n\n\`\`\`powershell\n.\\bin\\rwmod.exe --help\n.\\bin\\rwmod.exe install --skills-dir <.agents/skills>\n\`\`\`\n\n使用显式 install 安装 Agent Skill 到标准 .agents/skills 目录。单项目 MCP 直接运行 \`.\\bin\\rwmod.exe mcp stdio --config <项目\\rwmod.config.json>\`；只有多项目白名单才需要另建 \`rwmod.mcp.json\`。${rustCli}${simulator}${codegraph}\n\n成品不包含 .git、.rwmod、.codegraph、日志、数据库、本地知识覆盖、来源模组或本机绝对路径。`;
}

async function copyDirectory(source, destination) {
  for (const path of await filesUnder(source)) {
    await copy(path, join(destination, relative(source, path)));
  }
}

async function createPortableRuntime() {
  await rm(portableRuntime, { recursive: true, force: true });
  runPnpm([
    "--config.inject-workspace-packages=true",
    "--config.node-linker=hoisted",
    "--filter", "@rwmod/cli",
    "deploy", "--prod", portableRuntime,
  ]);
  await copy(join(root, "packages", "cli", "package.json"), join(portableRuntime, "package.json"));
  for (const name of ["schema", "parser", "core", "kb", "mcp"]) {
    const source = join(root, "packages", name);
    const destination = join(portableRuntime, "node_modules", "@rwmod", name);
    await rm(destination, { recursive: true, force: true });
    await copy(join(source, "package.json"), join(destination, "package.json"));
    await copyDirectory(join(source, "dist"), join(destination, "dist"));
  }
  await rm(join(portableRuntime, "pnpm-lock.yaml"), { force: true });
  await rm(join(portableRuntime, "node_modules", ".modules.yaml"), { force: true });
  await rm(join(portableRuntime, "node_modules", ".pnpm"), { recursive: true, force: true });
  // 发布入口始终由 rwmod.mjs 和 dist/bin.js 提供；pnpm 的 .bin 只是在开发环境生成的命令垫片。
  await rm(join(portableRuntime, "node_modules", ".bin"), { recursive: true, force: true });
  const links = await linksUnder(portableRuntime);
  if (links.length > 0) throw new Error(`便携 runtime 仍包含符号链接：${links.join("、")}`);
  run(process.execPath, [join(portableRuntime, "dist", "bin.js"), "--help"], { cwd: portableRuntime });
}

async function copyKnowledgeData(destination) {
  const knowledgeRoot = join(root, "knowledge");
  const knowledgeMetadata = JSON.parse(await readFile(join(knowledgeRoot, "package.json"), "utf8"));
  const release = await extensionRelease(
    knowledgeRoot,
    join(knowledgeRoot, "release"),
    "rwmod-knowledge-base",
    knowledgeMetadata.version,
    "knowledge-lite",
    ["rwmod-knowledge", "stable-spec-id", "offline-data"],
  );
  await extractExtension(destination, release);
}

async function copyPatternRuntime(destination) {
  const patternMetadata = JSON.parse(await readFile(join(patternLibraryRoot, "package.json"), "utf8"));
  const release = await extensionRelease(
    patternLibraryRoot,
    join(patternLibraryRoot, "release"),
    "rwmod-pattern-library",
    patternMetadata.version,
    "install-ready",
    ["rwmod-recipes", "catalog", "offline-data"],
  );
  await extractExtension(join(destination, "knowledge", "extensions"), release);
}

function isRuntimeExtensionPath(path) {
  return !/(?:^|[\\/])(?:\.git|\.local|\.codegraph|\.rwmod|node_modules|release)(?:[\\/]|$)/u.test(path)
    && !/(?:\.log|\.jsonl|\.operations\.json|\.plan\.json|\.db(?:-[^.]*)?)$/u.test(path);
}

async function copyAdditionalExtensions(destination) {
  const sources = [join(root, "extensions"), join(root, "knowledge", "extensions")];
  for (const source of sources) {
    if (!existsSync(source)) continue;
    const entries = await opendir(source);
    for await (const entry of entries) {
      if (!entry.isDirectory() || ["rwmod-pattern-library", "rwmod-simulator", "codegraph-rwmod", "rwmod-visual"].includes(entry.name)) continue;
      const sourceRoot = join(source, entry.name);
      for (const path of (await filesUnder(sourceRoot)).filter(isRuntimeExtensionPath)) {
        await copy(path, join(destination, "extensions", entry.name, relative(sourceRoot, path)));
      }
    }
  }
}

function checksumEntries(text, name) {
  const result = new Map();
  for (const line of text.trim().split("\n")) {
    const match = /^([a-f0-9]{64})  ([^/\\]+)$/u.exec(line.trimEnd());
    if (match?.[1] === undefined || match[2] === undefined || result.has(match[2])) {
      throw new Error(`${name} 的 SHA256SUMS.txt 无效`);
    }
    result.set(match[2], match[1]);
  }
  return result;
}

async function extensionRelease(extensionRoot, releaseDirectory, expectedName, expectedVersion, role, capabilities, validateAllArtifacts = false) {
  const manifestPath = join(releaseDirectory, "release.json");
  const checksumsPath = join(releaseDirectory, "SHA256SUMS.txt");
  if (!existsSync(manifestPath) || !existsSync(checksumsPath)) {
    throw new Error(`${expectedName} 缺少 release.json 或 SHA256SUMS.txt，请先运行扩展 release`);
  }
  const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
  const state = extensionRoot === undefined ? undefined : repositoryState(extensionRoot);
  const validSource = state === undefined
    ? /^[a-f0-9]{40}$/u.test(manifest.commit ?? "") && manifest.dirty === false
      && manifest.version === expectedVersion
    : manifest.version === expectedVersion && manifest.commit === state.commit
      && manifest.dirty === state.dirty;
  if (manifest.schemaVersion !== "1.0.0" || manifest.name !== expectedName
      || !validSource || typeof manifest.archiveRoot !== "string"
      || manifest.archiveRoot.includes("/") || manifest.archiveRoot.includes("\\")
      || !Array.isArray(manifest.capabilities)
      || capabilities.some((capability) => !manifest.capabilities.includes(capability))
      || !Array.isArray(manifest.artifacts)) {
    throw new Error(`${expectedName} 的扩展发布清单与当前仓库不一致`);
  }
  const artifact = manifest.artifacts.find((item) => item.role === role);
  if (artifact === undefined || artifact.artifact !== basename(artifact.artifact ?? "")
      || !Number.isSafeInteger(artifact.bytes) || artifact.bytes < 1
      || !/^[a-f0-9]{64}$/u.test(artifact.sha256 ?? "")) {
    throw new Error(`${expectedName} 缺少有效的 ${role} artifact`);
  }
  const artifactPath = join(releaseDirectory, artifact.artifact);
  const bytes = await readFile(artifactPath);
  const sums = checksumEntries(await readFile(checksumsPath, "utf8"), expectedName);
  if (bytes.length !== artifact.bytes || sha256(bytes) !== artifact.sha256
      || sums.get(artifact.artifact) !== artifact.sha256) {
    throw new Error(`${expectedName} 的 ${role} artifact 校验失败`);
  }
  if (validateAllArtifacts) {
    for (const item of manifest.artifacts) {
      if (typeof item?.artifact !== "string" || item.artifact !== basename(item.artifact)
          || !Number.isSafeInteger(item.bytes) || item.bytes < 1 || !/^[a-f0-9]{64}$/u.test(item.sha256 ?? "")) {
        throw new Error(`${expectedName} 的 artifact 清单项无效`);
      }
      const itemBytes = await readFile(join(releaseDirectory, item.artifact));
      if (itemBytes.length !== item.bytes || sha256(itemBytes) !== item.sha256
          || sums.get(item.artifact) !== item.sha256) {
        throw new Error(`${expectedName} 的 artifact 校验失败：${item.artifact}`);
      }
    }
  }
  return { manifest, manifestPath, checksumsPath, artifactPath };
}

async function embedExtension(destination, release) {
  return extractExtension(join(destination, "extensions"), release);
}

async function extractExtension(parent, release) {
  await mkdir(parent, { recursive: true });
  extractArchive(release.artifactPath, parent);
  const target = join(parent, release.manifest.archiveRoot);
  if (!existsSync(target)) throw new Error(`${release.manifest.name} artifact 缺少声明的 archiveRoot`);
  await copy(release.manifestPath, join(target, "release.json"));
  await copy(release.checksumsPath, join(target, "SHA256SUMS.txt"));
  return target;
}

async function embeddedEntrypoint(extensionRoot, name) {
  const manifest = JSON.parse(await readFile(join(extensionRoot, "release.json"), "utf8"));
  const entrypoint = manifest.entrypoints?.[name];
  if (typeof entrypoint !== "string" || entrypoint.startsWith("/")
      || /^[a-zA-Z]:/u.test(entrypoint) || entrypoint.split(/[\\/]/u).includes("..")) {
    throw new Error(`${manifest.name ?? "扩展"} 清单缺少安全的 ${name} 入口`);
  }
  return join(extensionRoot, entrypoint);
}

async function copySimulator(destination) {
  const locked = lockedExtension("rwmod-simulator");
  const release = await extensionRelease(
    undefined,
    join(simulatorRoot, "release"),
    "rwmod-simulator",
    locked.tag.slice(1),
    "windows-x64-desktop",
    ["headless", "gui", "typed-jsonl", "protocol-self-check"],
  );
  const schema = await import(pathToFileURL(join(root, "packages", "schema", "dist", "index.js")).href);
  if (release.manifest.commit !== locked.commit
      || release.manifest.nativeBuildSkipped !== false
      || release.manifest.nativeBuild?.verifiedInArtifact !== true
      || release.manifest.nativeBuild.loadSelfCheck !== true
      || (release.manifest.nativeBuild.rebuiltThisRun !== true && process.env.RWMOD_ALLOW_DIRTY_RELEASE !== "1")
      || release.manifest.protocol?.selfCheck !== true
      || release.manifest.protocol.version !== schema.SIMULATOR_PROTOCOL_VERSION
      || release.manifest.protocol.schemaHash !== schema.SIMULATOR_SCHEMA_HASH) {
    throw new Error("rwmod-simulator 发布清单未通过 native 或 TypeScript 协议门禁");
  }
  await embedExtension(destination, release);
}

async function copyCodegraph(destination) {
  const locked = lockedExtension("codegraph-rwmod");
  const release = await extensionRelease(
    undefined,
    join(codegraphRoot, "dist"),
    "codegraph-rwmod",
    locked.tag.slice(1),
    "install-ready",
    ["rwmod-language", "offline-runtime", "provenance", "npm-install"],
  );
  if (release.manifest.commit !== locked.commit) throw new Error("codegraph-rwmod 发布清单与扩展锁不一致");
  await embedExtension(destination, release);
}

async function copyVisual(destination) {
  const locked = lockedExtension("rwmod-visual");
  const release = await extensionRelease(
    undefined,
    join(visualRoot, "release"),
    "rwmod-visual",
    locked.tag.slice(1),
    "windows-x64",
    ["visual-worker", "visual-server", "animation", "png", "sharp-native"],
    true,
  );
  if (release.manifest.commit !== locked.commit
      || release.manifest.nativeBuild?.platform !== "windows-x64"
      || release.manifest.nativeBuild?.verifiedInArtifact !== true
      || release.manifest.nativeBuild?.loadSelfCheck !== true
      || release.manifest.protocol?.selfCheck !== true
      || release.manifest.protocol.version !== "visual/1.0"
      || release.manifest.protocol.schemaHash !== "rwmod-visual-schema-1.0.0") {
    throw new Error("rwmod-visual 发布清单未通过 native 或 visual 协议门禁");
  }
  await embedExtension(destination, release);
}

async function writePackageManifest(stageRoot, kind) {
  const files = [];
  for (const path of (await filesUnder(stageRoot)).sort((left, right) => left.localeCompare(right, "en"))) {
    const packagePath = relative(stageRoot, path).replaceAll("\\", "/");
    if (["release.json", "SHA256SUMS.txt"].includes(packagePath)) continue;
    if (/(?:^|\/)(?:\.git|\.codegraph(?:-rwmod(?:-wsl)?)?|\.rwmod|\.local)(?:\/|$)|\.(?:db|bak)$/iu.test(packagePath)) {
      throw new Error(`发布包包含本地文件：${packagePath}`);
    }
    const bytes = await readFile(path);
    files.push({ path: packagePath, bytes: bytes.length, sha256: sha256(bytes) });
  }
  const manifestBytes = Buffer.from(`${JSON.stringify({
    schemaVersion: "1.0.0",
    name: metadata.name,
    version: metadata.version,
    variant: kind,
    files,
  }, null, 2)}\n`, "utf8");
  await writeFile(join(stageRoot, "release.json"), manifestBytes);
  await writeFile(join(stageRoot, "SHA256SUMS.txt"), [
    ...files.map((file) => `${file.sha256}  ${file.path}`),
    `${sha256(manifestBytes)}  release.json`,
    "",
  ].join("\n"), "utf8");
}

async function stageVariant(kind) {
  const stageRoot = join(temporaryRoot, `variant-${kind}`, "rwmod-toolkit");
  await mkdir(stageRoot, { recursive: true });
  for (const path of trackedFiles(root).filter(includeTracked)) {
    await copy(join(root, path), join(stageRoot, path));
  }
  for (const packageName of ["schema", "parser", "core", "kb", "mcp", "cli"]) {
    const distRoot = join(root, "packages", packageName, "dist");
    for (const path of (await filesUnder(distRoot)).filter(includeGenerated)) {
      await copy(path, join(stageRoot, relative(root, path)));
    }
  }
  await copyDirectory(portableRuntime, join(stageRoot, "runtime"));
  await copy(rustCliBinary, join(stageRoot, "bin", basename(rustCliBinary)));
  if (kind !== "core") await copyKnowledgeData(stageRoot);
  if (kind === "pro" || kind === "ultimate") await copySimulator(stageRoot);
  if (kind === "ultimate") {
    await copyPatternRuntime(stageRoot);
    await copyAdditionalExtensions(stageRoot);
    await copyVisual(stageRoot);
    await copyCodegraph(stageRoot);
  }
  await writeFile(join(stageRoot, "PACKAGE-README.md"), `${variantDescription(kind)}\n`, "utf8");
  await writePackageManifest(stageRoot, kind);
  await rejectMachinePaths(stageRoot);
  const artifact = join(process.argv[2] === "--verify-core" ? temporaryRoot : artifacts, `rwmod-toolkit-${metadata.version}-${kind}.zip`);
  await rm(artifact, { force: true });
  createZip(artifact, join(temporaryRoot, `variant-${kind}`), "rwmod-toolkit");
  return artifact;
}

async function verifyPackageManifest(extracted, kind) {
  const manifestBytes = await readFile(join(extracted, "release.json"));
  const manifest = JSON.parse(manifestBytes.toString("utf8"));
  if (manifest.name !== metadata.name || manifest.version !== metadata.version || manifest.variant !== kind || !Array.isArray(manifest.files)) {
    throw new Error(`${kind} 的包内 release.json 无效`);
  }
  const expected = new Map();
  for (const file of manifest.files) {
    if (typeof file.path !== "string" || typeof file.bytes !== "number" || !/^[a-f0-9]{64}$/u.test(file.sha256 ?? "")
        || file.path.startsWith("/") || file.path.split("/").includes("..") || expected.has(file.path)) {
      throw new Error(`${kind} 的包内 release.json 包含无效文件项`);
    }
    const bytes = await readFile(join(extracted, file.path));
    if (bytes.length !== file.bytes || sha256(bytes) !== file.sha256) {
      throw new Error(`${kind} 的包内文件校验失败：${file.path}`);
    }
    expected.set(file.path, file.sha256);
  }
  const packagedFiles = (await filesUnder(extracted))
    .map((path) => relative(extracted, path).replaceAll("\\", "/"))
    .filter((path) => !["release.json", "SHA256SUMS.txt"].includes(path));
  if (packagedFiles.length !== expected.size || packagedFiles.some((path) => !expected.has(path))) {
    throw new Error(`${kind} 的包内 release.json 未完整列出文件`);
  }
  expected.set("release.json", sha256(manifestBytes));
  const actual = new Map();
  for (const line of (await readFile(join(extracted, "SHA256SUMS.txt"), "utf8")).trim().split("\n")) {
    const match = /^([a-f0-9]{64})  (.+)$/u.exec(line.trimEnd());
    if (match?.[1] === undefined || match[2] === undefined || actual.has(match[2])) {
      throw new Error(`${kind} 的包内 SHA256SUMS.txt 无效`);
    }
    actual.set(match[2], match[1]);
  }
  if (actual.size !== expected.size || [...expected].some(([path, hash]) => actual.get(path) !== hash)) {
    throw new Error(`${kind} 的包内 SHA256SUMS.txt 与 release.json 不一致`);
  }
}

/** 对已校验的 Ultimate 解压目录跑一个真实场景，项目、登记、个人库都在临时目录。 */
async function verifyRecipe(extracted, checkRoot) {
  if (process.platform !== "win32" || process.arch !== "x64") throw new Error("配方仿真验收需要 Windows x64");
  const project = join(checkRoot, "recipe-project");
  const mod = join(project, "mod");
  const local = ["--local-config", join(checkRoot, "sim.json")];
  const env = {
    RWMOD_LIBRARY_HOME: join(checkRoot, "personal"),
    RWMOD_HOOKS_HOME: join(checkRoot, "hooks"),
    RWMOD_KNOWLEDGE_ROOT: join(extracted, "knowledge"),
    RWMOD_KNOWLEDGE_DATABASE: join(checkRoot, "knowledge.db"),
    CODEX_HOME: join(checkRoot, "codex-home"),
  };
  const entry = join(extracted, "rwmod.mjs");
  if (!existsSync(join(extracted, "runtime", "dist", "bin.js"))) throw new Error("缺少便携 Node.js 入口");
  const cli = (...args) => {
    const result = JSON.parse(run(process.execPath, [entry, ...args, "--json"], { cwd: extracted, env }));
    if (!result.ok) throw new Error("配方验收失败：" + result.command);
    return result.data;
  };
  const config = JSON.parse(await readFile(join(extracted, "examples", "tutorial-foundations", "rwmod.config.json"), "utf8"));
  await mkdir(mod, { recursive: true });
  config.permissions.write = true;
  await writeFile(join(project, "rwmod.config.json"), JSON.stringify(config), { flag: "wx" });
  const recipe = ["--recipe", "local:survey-beacon", "--project", project];
  cli("kb", "install", "knowledge/templates/notes.json", "knowledge/extensions/rwmod-pattern-library/templates/starter.json");
  const plan = cli("change", "plan", ...recipe, "--changed-paths");
  const scene = cli("sim", "scenario-import", ...recipe).scenarios[0].path;
  cli("sim", "link", "managed", ...local);
  cli("sim", "source-link", project, ...local);
  const { component } = cli("sim", "status", "--project", project, ...local).local;
  if (component.source !== "managed" || resolve(component.selectedHome) !== join(extracted, "extensions", "rwmod-simulator"))
    throw new Error("配方验收未使用包内模拟器");
  const result = cli("sim", "run", scene, "--project", project, "--candidate-plan", plan.outputPath,
    "--startup-timeout-ms", "90000", "--timeout-ms", "30000", ...local);
  const row = result.runs[0];
  const present = () => plan.changedPaths.filter(path => existsSync(join(mod, path))).length;
  if (plan.changedPaths.length !== 2 || present() || result.projectHash !== plan.candidateProjectHash ||
      result.plan.planHash !== plan.planHash || !row.ok || !row.stop.exited || !row.evidenceWritten ||
      row.assertionCount !== 2 || !row.assertionsPassed || row.engineBuildHash !== component.engineBuildHash)
    throw new Error("配方候选、引擎或断言证据不一致");
  const applied = cli("change", "apply", "--project", project, "--plan", plan.outputPath);
  if (!applied.applied) throw new Error("配方未应用");
  try {
    if (applied.projectHash !== result.projectHash || present() !== 2) throw new Error("实际项目与配方候选不一致");
  } finally {
    const restored = cli("history", "restore", applied.transactionId, "--project", project);
    if (restored.projectHash !== plan.baseProjectHash || present()) throw new Error("配方回滚未恢复基线");
  }
  return { variant: "ultimate", recipe: recipe[1], assertions: row.assertionCount, restored: true };
}

async function verifyRecipeArchive(archive) {
  const file = resolve(archive);
  const release = JSON.parse(await readFile(join(dirname(file), "release.json"), "utf8"));
  const item = release.variants.find(row => row.kind === "ultimate" && row.artifact === basename(file));
  const bytes = await readFile(file);
  if (!item || release.name !== metadata.name || release.version !== metadata.version || release.dirty !== false ||
      item.bytes !== bytes.length || sha256(bytes) !== item.sha256) throw new Error("Ultimate 归档与发布清单不匹配");
  extractArchive(file, temporaryRoot);
  const extracted = join(temporaryRoot, "rwmod-toolkit");
  await verifyPackageManifest(extracted, "ultimate");
  const report = await verifyRecipe(extracted, temporaryRoot);
  process.stdout.write(JSON.stringify({ ...report, commit: release.commit, sha256: item.sha256 }) + "\n");
}

async function verifyVariant(artifact, kind) {
  const checkRoot = await mkdtemp(join(tmpdir(), `rwmod-toolkit-${kind}-check-`));
  try {
    extractArchive(artifact, checkRoot);
    const extracted = join(checkRoot, "rwmod-toolkit");
    const emptyPath = join(checkRoot, "empty-path");
    const codexHome = join(checkRoot, "codex-home");
    await mkdir(emptyPath);
    await verifyPackageManifest(extracted, kind);
    if (!existsSync(join(extracted, "runtime", "node_modules"))) throw new Error(`${kind} 缺少便携生产依赖`);
    run(process.execPath, [join(extracted, "rwmod.mjs"), "--help"], {
      cwd: extracted,
      env: { PATH: emptyPath, CODEX_HOME: codexHome },
    });
    {
      const extractedRust = join(extracted, "bin", basename(rustCliBinary));
      if (!existsSync(extractedRust)) throw new Error(`${kind} 缺少内置 Rust CLI：${basename(rustCliBinary)}`);
      const options = { cwd: extracted, env: { PATH: emptyPath, RWMOD_NODE: "" } };
      run(extractedRust, ["--help"], options);
      for (const query of [
        ["diagnose", "--summary"],
        ["impact", "--path", "units/base.template", "--section", "core", "--key", "maxHp"],
      ]) {
        const args = ["project", ...query, "--project", "examples/tutorial-foundations", "--json"];
        const native = JSON.parse(run(extractedRust, args, options));
        const bridge = JSON.parse(run(process.execPath, [join(extracted, "rwmod.mjs"), ...args], options));
        if (!native.ok || !bridge.ok || JSON.stringify(native.data) !== JSON.stringify(bridge.data)) {
          throw new Error(kind + " 的原生查询与扩展宿主查询不一致，命令为 " + query[0]);
        }
        if (query[0] === "impact" && native.data.activeCount !== 1) throw new Error(kind + " 未识别示例的模板继承");
      }
      const installed = JSON.parse(run(extractedRust, ["project", "summary", "--project", "examples/tutorial-foundations", "--json"],
        { cwd: extracted, env: { PATH: emptyPath, RWMOD_NODE: process.execPath } }));
      if (!installed.ok || !installed.data.codeGraph) throw new Error(kind + " 没有接通扩展宿主");
    }
    if (existsSync(codexHome)) throw new Error(`${kind} 的只读帮助意外写入 CODEX_HOME`);
    if (process.platform === "win32") {
      const bin = join(checkRoot, "commands");
      const install = () => run(process.execPath, [join(extracted, "rwmod.mjs"), "install", "--bin-dir", bin], { cwd: extracted });
      install();
      install();
      const ps = join(bin, "rwmod.ps1");
      if (!existsSync(ps) || !existsSync(join(bin, "rwmod.cmd"))) throw new Error(kind + " 缺少 Windows 入口");
      const args = ["-NoProfile", "-NonInteractive", "-File", ps, "project", "refs", "--project", "examples/tutorial-foundations", "--target", "MOD|demo/地图.tmx", "--json"];
      const lookup = JSON.parse(run("pwsh", args, { cwd: extracted }));
      if (!lookup.ok) throw new Error(kind + " 的 PowerShell 入口无法传递带竖线的参数");
    }
    const agentsSkills = join(checkRoot, ".agents", "skills");
    run(process.execPath, [join(extracted, "rwmod.mjs"), "install", "--skills-dir", agentsSkills], { cwd: extracted, env: { PATH: emptyPath } });
    const installedSkills = (await filesUnder(agentsSkills)).filter((path) => basename(path) === "SKILL.md");
    if (installedSkills.length !== 8 || !existsSync(join(agentsSkills, ".rwmod-toolkit-stamp"))) throw new Error(`${kind} 无法显式安装八个 Agent Skill`);
    if (kind !== "core") {
      const templates = ["knowledge/templates/notes.json"];
      if (kind === "ultimate") templates.push("knowledge/extensions/rwmod-pattern-library/templates/starter.json");
      run(process.execPath, [join(extracted, "rwmod.mjs"), "kb", "install", ...templates, "--dry-run", "--json"],
        { cwd: extracted, env: { PATH: emptyPath, RWMOD_LIBRARY_HOME: join(checkRoot, "personal") } });
      run(process.execPath, [join(extracted, "rwmod.mjs"), "search", "--query", "maxHp", "--json"], { cwd: extracted, env: { PATH: emptyPath } });
      if (!existsSync(await embeddedEntrypoint(join(extracted, "knowledge"), "manifest"))) throw new Error(`${kind} 缺少基础知识库`);
      if (!existsSync(join(extracted, "extensions", "rwmod-simulator", "rwmod-simulator.exe"))) throw new Error(`${kind} 缺少模拟器预构建包`);
      for (const name of ["rocketConnector64.dll", "RocketCore.dll"]) {
        if (!existsSync(join(extracted, "extensions", "rwmod-simulator", "app", "natives", name))) {
          throw new Error(`${kind} 的模拟器缺少 GUI 原生依赖：${name}`);
        }
      }
    }
    if (kind === "ultimate") {
      if (process.env.RWMOD_VERIFY_RECIPE === "1") await verifyRecipe(extracted, checkRoot);
      const visualRoot = join(extracted, "extensions", "rwmod-visual");
      if (!existsSync(await embeddedEntrypoint(visualRoot, "worker"))) throw new Error("ultimate 缺少 rwmod-visual worker");
      const patternRoot = join(extracted, "knowledge", "extensions", "rwmod-pattern-library");
      const catalog = JSON.parse(await readFile(await embeddedEntrypoint(patternRoot, "catalog"), "utf8"));
      if (!Array.isArray(catalog.recipes) || catalog.recipes.length === 0) {
        throw new Error("发布包的复杂配方 catalog 为空");
      }
      for (const recipe of catalog.recipes) {
        for (const path of [...recipe.files, recipe.scenario]) {
          if (!existsSync(join(patternRoot, path))) throw new Error(`发布包缺少复杂配方文件：${path}`);
        }
      }
      const authorSkill = await readFile(join(extracted, "skills", "rwmod-author", "SKILL.md"), "utf8");
      if (!authorSkill.includes("knowledge/extensions/rwmod-pattern-library") || !authorSkill.includes("examples/catalog.json")) {
        throw new Error("rwmod-author 缺少示例或配方参考入口");
      }
      const codegraph = join(extracted, "extensions", "codegraph-rwmod");
      const entry = await embeddedEntrypoint(codegraph, "cli");
      run(process.execPath, [entry, "version"], { cwd: extracted, env: { PATH: emptyPath } });
      const project = join(extracted, "examples", "tutorial-foundations");
      run(process.execPath, [entry, "init", project], { cwd: extracted, env: { PATH: emptyPath } });
      const files = JSON.parse(String(run(process.execPath, [entry, "files", "--path", project, "--format", "flat", "--json"], { cwd: extracted, env: { PATH: emptyPath } })));
      const query = JSON.parse(String(run(process.execPath, [entry, "query", "agent_foundations", "--path", project, "--json"], { cwd: extracted, env: { PATH: emptyPath } })));
      if (!files.some((file) => file.language === "rwmod") || !query.some((item) => item.node?.kind === "unit" && item.node?.language === "rwmod")) {
        throw new Error("ultimate 的 CodeGraph 未通过 RWMod 行为核验");
      }
    }
  } finally {
    await rm(checkRoot, { recursive: true, force: true, maxRetries: 3 });
  }
}

try {
  if (process.argv[2] === "--verify-core") {
    runPnpm(["build"]);
    await createPortableRuntime();
    await verifyVariant(await stageVariant("core"), "core");
    process.stdout.write('{"ok":true,"variant":"core"}\n');
  } else if (process.argv[2] === "--verify-recipe") {
    if (process.argv.length !== 4) throw new Error("请提供 Ultimate ZIP 文件路径");
    await verifyRecipeArchive(process.argv[3]);
  } else {
    await buildRelease();
  }
} finally {
  await rm(temporaryRoot, { recursive: true, force: true, maxRetries: 3 });
}

async function buildRelease() {
  if (process.platform !== "win32" || process.arch !== "x64") throw new Error("Windows x64 发行包必须在 Windows x64 主机构建");
  const sources = releaseSources();
  assertCleanReleaseSources(sources);
  if (process.env.GITHUB_ACTIONS !== "true" || process.env.RWMOD_VERIFIED_SHA !== sources[0].commit) {
    runPnpm(["typecheck"]);
    runPnpm(["test"]);
    runPnpm(["check:examples"]);
  }
  runPnpm(["build"]);
  if (!existsSync(rustCliBinary) || !existsSync(join(root, "packages/parser/dist/rwmod.node"))) {
    throw new Error("发布必须同时提供 Rust 可执行程序和原生绑定");
  }
  await createPortableRuntime();
  await mkdir(artifacts, { recursive: true });
  await mkdir(skillsOutput, { recursive: true });
  run(process.execPath, [
    join(root, "packages", "cli", "dist", "bin.js"),
    "skill", "build",
    "--source", join(root, "skills"),
    "--output", skillsOutput,
    "--json",
  ]);

  const sourceByPath = new Map(sources.map((source) => [source.repository, source]));
  const commit = sourceByPath.get(root).commit;
  const dirty = sources.some((source) => source.dirty);
  const knowledgeCommit = sourceByPath.get(join(root, "knowledge")).commit;
  const patternLibraryCommit = sourceByPath.get(patternLibraryRoot).commit;
  const manifest = {
    schemaVersion: "1.0.0",
    name: metadata.name,
    version: metadata.version,
    commit,
    dirty,
    knowledgeCommit,
    patternLibraryCommit,
    extensions: extensionLock.extensions.filter(({ name }) =>
      selectedVariants.includes("ultimate") || (name === "rwmod-simulator" && selectedVariants.includes("pro"))
    ).map(({ name, repository, tag, commit, role }) => ({
      name,
      repository,
      tag,
      commit,
      role,
    })),
    ...(sourceByPath.has(simulatorRoot) ? { simulatorCommit: sourceByPath.get(simulatorRoot).commit } : {}),
    ...(sourceByPath.has(codegraphRoot) ? { codegraphCommit: sourceByPath.get(codegraphRoot).commit } : {}),
    skills: [],
  };
  const variants = [];
  for (const kind of selectedVariants) {
    const artifact = await stageVariant(kind);
    await verifyVariant(artifact, kind);
    const bytes = await readFile(artifact);
    variants.push({ kind, artifact: basename(artifact), bytes: bytes.length, sha256: sha256(bytes) });
  }
  const preferred = variants.find((item) => item.kind === "ultimate") ?? variants[0];
  Object.assign(manifest, { artifact: preferred.artifact, bytes: preferred.bytes, sha256: preferred.sha256, variants });
  let rustCliEntry;
  {
    const rustStageParent = join(temporaryRoot, "rust-cli");
    const rustStage = join(rustStageParent, "rwmod-toolkit-rust");
    await mkdir(rustStage, { recursive: true });
    await copy(rustCliBinary, join(rustStage, basename(rustCliBinary)));
    for (const file of ["LICENSE", "NOTICE"]) await copy(join(root, file), join(rustStage, file));
    await writeFile(join(rustStage, "PACKAGE-README.md"), `# rwmod-toolkit ${metadata.version} Windows x64 原生 Rust CLI/MCP\n\n单二进制独立可执行程序（无需 Node.js），支持 RWMod 静态扫描、有效配置、引用检索、变更计划与 MCP stdio 服务。个人库、配方与条件同步请使用工具包的 Node.js 入口。\n\n\`\`\`powershell\n.\\rwmod.exe --help\n.\\rwmod.exe project summary --project <模组目录> --json\n\`\`\`\n`, "utf8");
    await rejectMachinePaths(rustStage);
    const rustArtifactName = `rwmod-toolkit-${metadata.version}-windows-x64-rust.zip`;
    const rustArtifactPath = join(artifacts, rustArtifactName);
    await rm(rustArtifactPath, { force: true });
    createZip(rustArtifactPath, rustStageParent, "rwmod-toolkit-rust");
    const rustCheckRoot = await mkdtemp(join(tmpdir(), "rwmod-toolkit-rust-check-"));
    try {
      extractArchive(rustArtifactPath, rustCheckRoot);
      run(join(rustCheckRoot, "rwmod-toolkit-rust", basename(rustCliBinary)), ["--help"], { cwd: rustCheckRoot });
    } finally {
      await rm(rustCheckRoot, { recursive: true, force: true, maxRetries: 3 });
    }
    const rustBytes = await readFile(rustArtifactPath);
    rustCliEntry = {
      platform: "windows-x64",
      artifact: rustArtifactName,
      bytes: rustBytes.length,
      sha256: sha256(rustBytes),
      verifiedInArtifact: true,
    };
    manifest.rustCli = rustCliEntry;
  }
  await writeFile(releasePath, `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
  await writeFile(checksumsPath, [
    ...variants.map((item) => `${item.sha256}  ${item.artifact}`),
    `${rustCliEntry.sha256}  ${rustCliEntry.artifact}`,
    "",
  ].join("\n"), "ascii");
  process.stdout.write(`${JSON.stringify(manifest, null, 2)}\n`);
}
