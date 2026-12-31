#!/usr/bin/env node

import { spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, readFileSync, readdirSync, statSync, writeFileSync, mkdirSync, renameSync, rmSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = dirname(fileURLToPath(import.meta.url));
const cliDirectory = join(root, "packages", "cli");
const portableCliEntry = join(root, "runtime", "dist", "bin.js");
const cliEntry = existsSync(portableCliEntry) ? portableCliEntry : join(cliDirectory, "dist", "bin.js");
const buildStamp = join(cliDirectory, "dist", ".rwmod-build-stamp");
const portable = cliEntry === portableCliEntry;

function run(command, arguments_, options = {}) {
  return spawnSync(command, arguments_, {
    cwd: root,
    encoding: "utf8",
    windowsHide: true,
    ...options,
  });
}

function findPnpm() {
  const npmExecPath = process.env["npm_execpath"];
  const candidates = [
    ...(npmExecPath?.toLowerCase().includes("pnpm") === true
      ? [{ command: process.execPath, prefix: [npmExecPath], shell: false }]
      : []),
    { command: "corepack", prefix: ["pnpm"], shell: process.platform === "win32" },
    { command: "pnpm", prefix: [], shell: process.platform === "win32" },
  ];
  for (const candidate of candidates) {
    const probe = run(candidate.command, [...candidate.prefix, "--version"], { shell: candidate.shell });
    if (probe.status === 0) return candidate;
  }
  throw new Error("找不到 pnpm；请安装 Node.js >=22 并启用 Corepack");
}

function runPnpm(arguments_) {
  const pnpm = findPnpm();
  const result = run(pnpm.command, [...pnpm.prefix, ...arguments_], {
    shell: pnpm.shell,
    stdio: "inherit",
  });
  if (result.error !== undefined) throw result.error;
  if (result.status !== 0) throw new Error(`pnpm ${arguments_.join(" ")} 执行失败`);
}

function cliReady() {
  return run(process.execPath, [cliEntry, "--help"], { cwd: cliDirectory }).status === 0;
}

function filesUnder(path) {
  if (!existsSync(path)) return [];
  if (statSync(path).isFile()) return [path];
  return readdirSync(path, { withFileTypes: true })
    .filter((entry) => (entry.isDirectory() && !entry.name.startsWith(".")) || (entry.isFile() && /\.(?:ts|tsx|json)$/u.test(entry.name) && !entry.name.endsWith(".test.ts")))
    .flatMap((entry) => filesUnder(join(path, entry.name)));
}

function fingerprint(paths) {
  const hash = createHash("sha256");
  for (const path of paths.flatMap(filesUnder).sort((left, right) => left.localeCompare(right, "en"))) {
    hash.update(relative(root, path).replaceAll("\\", "/"));
    hash.update("\0");
    hash.update(readFileSync(path));
    hash.update("\0");
  }
  return hash.digest("hex");
}

function packageRoots() {
  const packages = readdirSync(join(root, "packages"), { withFileTypes: true })
    .filter((entry) => entry.isDirectory()).map((entry) => join(root, "packages", entry.name));
  const visual = join(root, "extensions", "rwmod-visual");
  return existsSync(join(visual, "package.json")) ? [...packages, visual] : packages;
}

function installCommand(directory) {
  if (process.platform !== "win32") throw new Error("--bin-dir 仅用于 Windows 命令入口");
  const binary = join(root, "bin", "rwmod.exe");
  if (!existsSync(binary)) throw new Error("安装目录缺少 Rust CLI");
  const target = resolve(directory, "rwmod.cmd");
  const script = ['@echo off', 'setlocal', 'set "RWMOD_NODE=' + process.execPath + '"', '"' + binary + '" %*', ''].join("\r\n");
  const prior = existsSync(target) ? readFileSync(target, "utf8") : undefined;
  const old = '"'+process.execPath+'" "'+join(root, ".local", "dev-entry.mjs")+'" %*';
  if (prior !== undefined && prior.replaceAll("\r","").trim() !== "@echo off\n" + old &&
      !(prior.startsWith('@echo off\r\nsetlocal\r\nset "RWMOD_NODE=') && prior.endsWith('"' + binary + '" %*\r\n'))) {
    throw new Error("目标已存在其它命令：" + target);
  }
  // PowerShell 直接向原生程序传参，避免 cmd 将 MOD|地图 中的竖线解释为管道。
  const psTarget = resolve(directory, "rwmod.ps1");
  const literal = path => "'" + path.replaceAll("'", "''") + "'";
  const ps = [
    "# rwmod-toolkit",
    "$previousNode = $env:RWMOD_NODE",
    "try {",
    "  $env:RWMOD_NODE = " + literal(process.execPath),
    "  $binary = " + literal(binary),
    "  for ($i = 0; $i -lt $args.Count; $i++) {",
    "    if ($args[$i] -is [array]) { $args[$i] = $args[$i] -join ',' }",
    "  }",
    "  if ($MyInvocation.ExpectingInput) { $input | & $binary @args } else { & $binary @args }",
    "  exit $LASTEXITCODE",
    "} finally { $env:RWMOD_NODE = $previousNode }",
    "",
  ].join("\n");
  const previous = existsSync(psTarget) ? readFileSync(psTarget, "utf8") : undefined;
  if (previous !== undefined && (!previous.startsWith("# rwmod-toolkit\n$previousNode = $env:RWMOD_NODE\ntry {\n  $env:RWMOD_NODE = ") ||
      !previous.includes("\n  $binary = " + literal(binary) + "\n"))) {
    throw new Error("目标已存在其它命令：" + psTarget);
  }
  mkdirSync(dirname(target), { recursive: true });
  for (const [path, content, current] of [[target, script, prior], [psTarget, ps, previous]]) {
    if (content === current) continue;
    const temp = path + ".tmp-" + randomUUID();
    try {
      writeFileSync(temp, content, { flag: "wx" });
      renameSync(temp, path);
    } finally { rmSync(temp, { force: true }); }
  }
}

function install(args) {
  const options = new Map();
  for (let i = 0; i < args.length; i += 2) {
    if (!["--skills-dir", "--bin-dir"].includes(args[i]) || !args[i+1] || args[i+1].startsWith("--") || options.has(args[i])) {
      throw new Error("用法：rwmod install [--skills-dir <.agents/skills>] [--bin-dir <命令目录>]");
    }
    options.set(args[i], args[i+1]);
  }
  const skillsOption = options.get("--skills-dir");
  if (!portable) {
    const native = run(process.execPath, ["scripts/build-native.mjs"], { stdio: "inherit" });
    if (native.error) throw native.error;
    if (native.status !== 0) throw new Error("无法安装 Rust 内核");
    const packages = packageRoots();
    const dependencyFingerprint = fingerprint([join(root, "package.json"), join(root, "pnpm-lock.yaml"), join(root, "pnpm-workspace.yaml"), ...packages.map((path) => join(path, "package.json"))]);
    const dependencyStamp = join(root, "node_modules", ".rwmod-install-stamp");
    const dependencyReady = [root, ...packages].every((path) => {
      const manifest = JSON.parse(readFileSync(join(path, "package.json"), "utf8"));
      return Object.keys({ ...manifest.dependencies, ...manifest.devDependencies }).every((name) => existsSync(join(path, "node_modules", name)));
    });
    if (!dependencyReady || !existsSync(dependencyStamp) || readFileSync(dependencyStamp, "utf8").trim() !== dependencyFingerprint) {
      runPnpm(["install", "--frozen-lockfile"]);
      writeFileSync(dependencyStamp, `${dependencyFingerprint}\n`, "utf8");
    }
    const buildFingerprint = fingerprint([join(root, "package.json"), join(root, "pnpm-lock.yaml"), join(root, "pnpm-workspace.yaml"), join(root, "tsconfig.base.json"), join(root, "tsconfig.json"), ...packages.flatMap((path) => [join(path, "package.json"), join(path, "tsconfig.json"), join(path, "src")])]);
    if (!existsSync(buildStamp) || readFileSync(buildStamp, "utf8").trim() !== buildFingerprint || !cliReady() ||
        packages.some((path) => !existsSync(join(path, "dist", "index.js")))) {
      runPnpm(["--filter", "@rwmod/cli...", "build"]);
      if (packages.some((path) => path.endsWith("rwmod-visual"))) runPnpm(["--filter", "@rwmod/visual", "build"]);
      if (!cliReady()) throw new Error("CLI 构建后无法启动");
      writeFileSync(buildStamp, `${buildFingerprint}\n`, "utf8");
    }
  } else if (!cliReady()) throw new Error("便携 CLI runtime 损坏或不完整，请重新解压发布包");
  if (skillsOption !== undefined) {
    const result = run(process.execPath, [cliEntry, "skill", "install", "--source", join(root, "skills"), "--agents-dir", skillsOption, "--force", "--json"], { cwd: process.cwd(), stdio: "inherit" });
    if (result.status !== 0) throw new Error("Agent Skill 安装失败");
  }
  if (options.has("--bin-dir")) installCommand(options.get("--bin-dir"));
}

const args = process.argv.slice(2);
if (args[0] === "install") {
  install(args.slice(1));
  process.exit(0);
}
if (!existsSync(cliEntry) || !existsSync(join(portable ? join(root, "runtime") : cliDirectory, "node_modules"))) throw new Error(portable ? "便携 CLI runtime 缺失，请重新解压发布包" : "缺少 CLI 构建产物，请运行 node rwmod.mjs install");

process.env["RWMOD_TOOLKIT_SOURCE"] = portable ? "portable" : "workspace";
const { runCli } = await import(pathToFileURL(join(dirname(cliEntry), "index.js")).href);
process.exitCode = await runCli(args);
