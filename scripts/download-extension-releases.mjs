import { createHash } from "node:crypto";
import { closeSync, openSync } from "node:fs";
import { mkdir, readFile, rename, rm } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const lockPath = resolve(root, process.env.RWMOD_EXTENSION_LOCK ?? "release/extensions.lock.json");
const waitSeconds = Number.parseInt(process.env.RWMOD_EXTENSION_WAIT_SECONDS ?? "2400", 10);
const pollSeconds = Number.parseInt(process.env.RWMOD_EXTENSION_POLL_SECONDS ?? "15", 10);
const selectedNames = new Set((process.env.RWMOD_EXTENSION_NAMES ?? "")
  .split(",").map((name) => name.trim()).filter(Boolean));
if (!Number.isSafeInteger(waitSeconds) || waitSeconds < 0 || !Number.isSafeInteger(pollSeconds) || pollSeconds < 1) {
  throw new Error("扩展发布等待时间必须是有效整数");
}

function run(command, args, options = {}) {
  const result = spawnSync(command, args, {
    cwd: options.cwd ?? root,
    env: process.env,
    encoding: "utf8",
    windowsHide: true,
  });
  if (result.error !== undefined) throw result.error;
  if (result.status !== 0 && !options.allowFailure) {
    throw new Error(`${command} ${args.join(" ")} 失败：${result.stderr || result.stdout}`);
  }
  return result;
}

function sleep(seconds) {
  const deadline = Date.now() + seconds * 1000;
  while (Date.now() < deadline) {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Math.min(1000, deadline - Date.now()));
  }
}

function sha256(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

function checksumEntries(text, name) {
  const entries = new Map();
  for (const line of text.trim().split(/\r?\n/u)) {
    const match = /^([a-f0-9]{64})  ([^/\\]+)$/u.exec(line.trimEnd());
    if (match?.[1] === undefined || match[2] === undefined || entries.has(match[2])) {
      throw new Error(`${name} 的 SHA256SUMS.txt 无效`);
    }
    entries.set(match[2], match[1]);
  }
  return entries;
}

function validateLock(lock) {
  if (lock.schemaVersion !== "1.0.0" || !Array.isArray(lock.extensions) || lock.extensions.length === 0) {
    throw new Error("扩展发布锁格式无效");
  }
  const names = new Set();
  for (const extension of lock.extensions) {
    if (typeof extension.name !== "string" || names.has(extension.name)
        || !/^[^/]+\/[^/]+$/u.test(extension.repository ?? "")
        || !/^v\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/u.test(extension.tag ?? "")
        || !/^[a-f0-9]{40}$/u.test(extension.commit ?? "")
        || typeof extension.role !== "string" || extension.role.length === 0
        || typeof extension.destination !== "string" || extension.destination.length === 0) {
      throw new Error(`扩展发布锁包含无效项：${extension.name ?? "unknown"}`);
    }
    names.add(extension.name);
  }
}

function waitForRelease(extension, deadline) {
  while (true) {
    const result = run("gh", ["release", "view", extension.tag, "--repo", extension.repository,
      "--json", "tagName,isDraft,isPrerelease"], { allowFailure: true });
    if (result.status === 0) {
      const release = JSON.parse(result.stdout);
      if (release.tagName !== extension.tag || release.isDraft || release.isPrerelease) {
        throw new Error(`${extension.name} ${extension.tag} 不是正式发布`);
      }
      // 已有标签可以早于发布记录，targetCommitish 不代表标签当前解析出的提交。
      const ref = encodeURIComponent("refs/tags/" + extension.tag);
      const commit = run("gh", ["api", `repos/${extension.repository}/commits/${ref}`, "--jq", ".sha"]).stdout.trim();
      if (commit !== extension.commit) {
        throw new Error(`${extension.name} ${extension.tag} 指向 ${commit}，锁定提交为 ${extension.commit}`);
      }
      return;
    }
    if (Date.now() >= deadline) {
      throw new Error(`${extension.name} 尚未发布锁定版本 ${extension.tag}；不会回退到历史 latest`);
    }
    process.stdout.write(`等待 ${extension.repository} ${extension.tag} 正式发布...\n`);
    sleep(Math.min(pollSeconds, Math.max(1, Math.ceil((deadline - Date.now()) / 1000))));
  }
}

function waitForAssets(extension, deadline, requiredNames) {
  while (true) {
    const result = run("gh", ["api", `repos/${extension.repository}/releases/tags/${extension.tag}`], {
      allowFailure: true,
    });
    if (result.status === 0) {
      const assets = JSON.parse(result.stdout).assets;
      if (Array.isArray(assets)
          && requiredNames.every((name) => assets.some((asset) => asset.name === name && asset.state === "uploaded"))) {
        return assets;
      }
    }
    if (Date.now() >= deadline) {
      throw new Error(`${extension.name} ${extension.tag} 的发布附件尚未就绪：${requiredNames.join("、")}`);
    }
    process.stdout.write(`等待 ${extension.repository} ${extension.tag} 发布附件就绪...\n`);
    sleep(Math.min(pollSeconds, Math.max(1, Math.ceil((deadline - Date.now()) / 1000))));
  }
}

async function downloadAsset(extension, assets, name, destination) {
  const asset = assets.find((item) => item.name === name);
  if (asset === undefined || !Number.isSafeInteger(asset.id)) {
    throw new Error(`${extension.name} ${extension.tag} 缺少附件 ${name}`);
  }
  const target = join(destination, name);
  const temporary = `${target}.partial`;
  let lastError = "";
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    await rm(temporary, { force: true });
    const output = openSync(temporary, "w");
    const result = spawnSync("gh", ["api", `repos/${extension.repository}/releases/assets/${asset.id}`,
      "-H", "Accept: application/octet-stream"], {
      cwd: root,
      env: process.env,
      stdio: ["ignore", output, "pipe"],
      encoding: "utf8",
      windowsHide: true,
      maxBuffer: 16 * 1024 * 1024,
    });
    closeSync(output);
    if (result.error === undefined && result.status === 0) {
      await rename(temporary, target);
      return;
    }
    lastError = result.error?.message ?? result.stderr ?? `exit ${result.status}`;
    if (attempt < 3) sleep(attempt * 2);
  }
  await rm(temporary, { force: true });
  throw new Error(`下载 ${extension.name} 附件 ${name} 失败：${lastError}`);
}

async function download(extension) {
  const deadline = Date.now() + waitSeconds * 1000;
  waitForRelease(extension, deadline);
  const destination = resolve(root, extension.destination);
  if (!destination.startsWith(dirname(root))) throw new Error(`${extension.name} 目标目录越界`);
  await rm(destination, { recursive: true, force: true });
  await mkdir(destination, { recursive: true });
  const assets = waitForAssets(extension, deadline, ["release.json", "SHA256SUMS.txt"]);
  await downloadAsset(extension, assets, "release.json", destination);
  await downloadAsset(extension, assets, "SHA256SUMS.txt", destination);
  const manifest = JSON.parse(await readFile(join(destination, "release.json"), "utf8"));
  if (manifest.name !== extension.name || `v${manifest.version}` !== extension.tag
      || manifest.commit !== extension.commit || manifest.dirty !== false || !Array.isArray(manifest.artifacts)) {
    throw new Error(`${extension.name} 的 release.json 与锁不一致`);
  }
  const artifact = manifest.artifacts.find((item) => item.role === extension.role);
  if (artifact === undefined || artifact.artifact !== basename(artifact.artifact ?? "")
      || !Number.isSafeInteger(artifact.bytes) || artifact.bytes < 1
      || !/^[a-f0-9]{64}$/u.test(artifact.sha256 ?? "")) {
    throw new Error(`${extension.name} 缺少有效的 ${extension.role} artifact`);
  }
  const requiredArtifacts = extension.name === "rwmod-visual" ? manifest.artifacts : [artifact];
  for (const item of requiredArtifacts) {
    if (item.artifact !== basename(item.artifact ?? "") || !Number.isSafeInteger(item.bytes)
        || item.bytes < 1 || !/^[a-f0-9]{64}$/u.test(item.sha256 ?? "")) {
      throw new Error(`${extension.name} 的 artifact 清单项无效`);
    }
  }
  const completeAssets = waitForAssets(extension, deadline,
    ["release.json", "SHA256SUMS.txt", ...requiredArtifacts.map((item) => item.artifact)]);
  const sums = checksumEntries(await readFile(join(destination, "SHA256SUMS.txt"), "utf8"), extension.name);
  for (const item of requiredArtifacts) {
    await downloadAsset(extension, completeAssets, item.artifact, destination);
    const bytes = await readFile(join(destination, item.artifact));
    if (bytes.length !== item.bytes || sha256(bytes) !== item.sha256
        || sums.get(item.artifact) !== item.sha256) {
      throw new Error(`${extension.name} 的 ${item.role ?? item.artifact} artifact 校验失败`);
    }
  }
  process.stdout.write(`已锁定 ${extension.name} ${extension.tag} (${extension.commit})\n`);
}

// CI 使用内建令牌，本地也可复用 gh 已登录的身份。
if (!process.env.GH_TOKEN && !process.env.GITHUB_TOKEN) run("gh", ["auth", "status", "--hostname", "github.com"]);
const lock = JSON.parse(await readFile(lockPath, "utf8"));
validateLock(lock);
const selected = selectedNames.size === 0
  ? lock.extensions
  : lock.extensions.filter((extension) => selectedNames.has(extension.name));
if (selected.length !== (selectedNames.size === 0 ? lock.extensions.length : selectedNames.size)) {
  throw new Error("RWMOD_EXTENSION_NAMES 包含锁文件中不存在的扩展");
}
for (const extension of selected) await download(extension);
