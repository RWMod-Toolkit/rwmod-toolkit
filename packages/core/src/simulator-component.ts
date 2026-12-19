import { unzipSync } from "fflate";
import { createHash } from "node:crypto";
import { readFile, stat } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  SIMULATOR_PROTOCOL_VERSION, SIMULATOR_SCHEMA_DESCRIPTOR, SIMULATOR_SCHEMA_HASH, sha256, type SimulatorLocalConfig,
} from "@rwmod/schema";

async function isFile(path: string) {
  try { return (await stat(path)).isFile(); }
  catch (error) {
    if (["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "")) return false;
    throw error;
  }
}

async function installationRoot() {
  // 仅从已加载核心模块回溯到入口，绝不从模组工作目录发现可执行文件。
  let root = dirname(fileURLToPath(import.meta.url));
  while (root !== dirname(root)) {
    if (await isFile(join(root, "rwmod.mjs")) && await isFile(join(root, "package.json"))) return root;
    root = dirname(root);
  }
  return undefined;
}

async function launcherAt(home?: string) {
  if (!home) return;
  for (const name of process.platform === "win32" ? ["rwmod-simulator.exe"] : ["rwmod-simulator", "bin/rwmod-simulator"]) {
    const candidate = join(home, name);
    if (await isFile(candidate)) return candidate;
  }
  return undefined;
}

const prefix = "extensions/rwmod-simulator/";
async function embeddedAt(root: string) {
  const manifestPath = join(root, "release.json");
  if (!await isFile(manifestPath)) return;
  const bytes = await readFile(manifestPath);
  const manifest = JSON.parse(bytes.toString());
  if (manifest.name !== "rwmod-toolkit" || !["ultimate", "pro"].includes(manifest.variant)) return;
  const home = join(root, prefix);
  return { root, home: resolve(home), files: manifest.files as { path: string; bytes: number; sha256: string }[], toolkitHash: sha256(bytes) };
}

async function verifyEmbedded(pkg: NonNullable<Awaited<ReturnType<typeof embeddedAt>>>) {
  const files = pkg.files.filter(file => file.path.startsWith(prefix));
  const paths = new Set(files.map(file => file.path.slice(prefix.length)));
  for (const path of ["release.json", "rwmod-simulator.exe", "app/rwmod-simulator.cfg"]) {
    if (!paths.has(path)) throw new Error("缺少组件清单项 " + path);
  }
  for (let i = 0; i < files.length; i += 8) {
    await Promise.all(files.slice(i, i + 8).map(async file => {
      const name = file.path.slice(prefix.length);
      if (name.includes("\\") || name.split("/").includes("..")) throw new Error("组件路径无效");
      const bytes = await readFile(join(pkg.home, name));
      if (bytes.length !== file.bytes || sha256(bytes) !== file.sha256) throw new Error("组件校验不一致 " + name);
    }));
  }
  const release = JSON.parse(await readFile(join(pkg.home, "release.json"), "utf8"));
  if (release.name !== "rwmod-simulator" || release.dirty !== false || !/^[0-9a-f]{40}$/u.test(release.commit)
    || release.protocol?.version !== SIMULATOR_PROTOCOL_VERSION || release.protocol.schemaHash !== SIMULATOR_SCHEMA_HASH
    || release.protocol.selfCheck !== true || release.nativeBuild?.loadSelfCheck !== true
    || !["headless", "gui", "typed-jsonl"].every(capability => release.capabilities?.includes(capability))) {
    throw new Error("随包组件协议或构建不匹配");
  }
  const lockPath = join(pkg.root, "release", "extensions.lock.json");
  if (await isFile(lockPath)) {
    const lock = JSON.parse(await readFile(lockPath, "utf8"));
    if (!lock.extensions.some((item: { name:string; commit:string; tag:string }) => item.name === release.name
      && item.commit === release.commit && item.tag === "v" + release.version)) throw new Error("随包模拟器与发布锁不一致");
  }
  return { version: release.version as string, commit: release.commit as string };
}

// 与 Java 的 engineBuildHash 一致，按 classpath 顺序计算，安装目录不参与摘要。
async function engineIdentity(home: string) {
  const cfg = join(home, "app", "rwmod-simulator.cfg");
  if (!await isFile(cfg)) return;
  const content = await readFile(cfg, "utf8");
  const digest = createHash("sha256");
  const entries = content.split(/\r?\n/u).filter(line => line.startsWith("app.classpath="));
  if (entries.length === 0) throw new Error("仿真器入口缺少类路径");
  let checked = false;
  for (const line of entries) {
    const name = /^app\.classpath=\$APPDIR[\\/]([^\\/]+\.jar)$/u.exec(line)?.[1];
    if (!name) throw new Error("无法核验仿真器类路径");
    const bytes = await readFile(join(home, "app", name));
    digest.update("\0").update(Buffer.from(sha256(bytes), "hex")).update("\0");
    if (/^desktop-.+\.jar$/u.test(name)) {
      const root = "com/corrodinggames/rts/simulator/";
      const main = root + "SimulatorMain$Config.class";
      const protocol = root + "SimulatorProtocol.class";
      const classes = unzipSync(bytes, { filter: file => file.originalSize < 1024 * 1024 && [main, protocol].includes(file.name) });
      const config = Buffer.from(classes[main] ?? []);
      for (const option of ["--no-nukes", "--ai-difficulty", "--project-hash", "--dependency-hash", "--gui", "--server"]) {
        if (!config.includes(option)) throw new Error("unknown_option: " + option);
      }
      if (!Buffer.from(classes[protocol] ?? []).includes(SIMULATOR_SCHEMA_DESCRIPTOR)) throw new Error("引擎协议或 schema 不匹配");
      checked = true;
    }
  }
  if (!checked) throw new Error("未找到仿真器入口包");
  return { engineBuildHash: digest.digest("hex"), version: /-Djpackage.app-version=([^\s]+)/u.exec(content)?.[1] };
}

export async function resolveSimulatorComponent(config: SimulatorLocalConfig, configPath: string,
  loadFallback: (() => Promise<SimulatorLocalConfig>) | undefined) {
  const root = await installationRoot();
  const pkg = root ? await embeddedAt(root) : undefined;
  const registered = config.simulatorHome;
  const existing = await launcherAt(registered);
  const owned = registered && config.simulatorSource === undefined
    && (await embeddedAt(resolve(registered, "../..")))?.home === resolve(registered);
  const fixed = config.simulatorSource === "external";
  const managed = config.simulatorSource === "managed" || (owned && !!pkg);
  const selectPackage = !fixed && (managed || !existing || !registered) && !!pkg;
  const fallback = !selectPackage && !fixed && (!existing || managed) ? await loadFallback?.() : undefined;
  const useDefault = fallback?.simulatorSource !== "managed" && fallback?.simulatorHome;
  const home = selectPackage ? pkg.home : useDefault || (managed ? undefined : registered);
  const launcher = await launcherAt(home);
  const info = {
    configPath: resolve(configPath), registeredHome: registered, selectedHome: home, launcher,
    source: selectPackage ? "managed" : useDefault ? "default" : fixed ? "external" : managed ? "managed" : "legacy",
    bundledHome: pkg ? pkg.home : undefined, previousMissing: !!registered && !existing,
    migrated: home !== registered && !!home, toolkitRoot: root, toolkitHash: pkg ? pkg.toolkitHash : undefined,
    protocolVersion: SIMULATOR_PROTOCOL_VERSION, schemaHash: SIMULATOR_SCHEMA_HASH,
  };
  if (!home || !launcher) throw Object.assign(new Error(home ? "仿真器目录中找不到启动器：" + home :
    "未找到配套模拟器，请使用 Pro、Ultimate 或执行 rwmod sim link 注册外部组件"), {
    code: "simulator_launcher_missing", details: info,
  });
  try {
    const release = selectPackage ? await verifyEmbedded(pkg) : undefined;
    const identity = await engineIdentity(home);
    if (release && !identity) throw new Error("无法核验内置组件的类路径");
    return { ...info, ...identity, ...release, selectedHome: home, launcher, verified: identity ? "classpath" : "files" };
  } catch (cause) {
    const message = cause instanceof Error ? cause.message : String(cause);
    throw Object.assign(new Error("模拟器组件校验失败：" + message.slice(0, 320), { cause }), {
      code: message.includes("unknown_option") ? "simulator_option_unsupported" : "simulator_incompatible", details: info,
    });
  }
}
