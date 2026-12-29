import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const result = spawnSync("cargo", [
  "build", "--locked", "--release", "-p", "rwmod-cli", "-p", "rwmod-native", "--message-format=json-render-diagnostics",
], { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "inherit"], windowsHide: true, maxBuffer: 16 * 1024 * 1024 });
if (result.error) throw result.error;
if (result.status !== 0) throw new Error("Rust 内核构建失败");
const artifacts = result.stdout.trim().split(/\r?\n/u).map(line => JSON.parse(line)).filter(row => row.reason === "compiler-artifact");
const exe = artifacts.find(row => row.target.name === "rwmod" && row.executable)?.executable;
const lib = artifacts.find(row => row.target.name === "rwmod_native")?.filenames.find(path => /\.(dll|so|dylib)$/u.test(path));
if (!exe || !lib) throw new Error("Rust 构建缺少命令行程序或原生绑定");

function install(source, target) {
  if (existsSync(target) && readFileSync(target).equals(readFileSync(source))) return;
  mkdirSync(dirname(target), { recursive: true });
  const temp = target + ".tmp-" + process.pid;
  try {
    copyFileSync(source, temp);
    renameSync(temp, target);
  } finally {
    rmSync(temp, { force: true });
  }
}

const binding = join(root, "packages/parser/dist/rwmod.node");
install(lib, binding);
const kernel = createRequire(import.meta.url)(binding);
if (typeof kernel.scan !== "function" || typeof kernel.NativeProject !== "function") throw new Error("原生绑定加载失败");
install(exe, join(root, "bin", process.platform === "win32" ? "rwmod.exe" : "rwmod"));
