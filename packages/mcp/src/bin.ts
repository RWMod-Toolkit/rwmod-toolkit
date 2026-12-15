#!/usr/bin/env node
import { resolve } from "node:path";
import { serveRwmodStdio } from "./stdio.js";

function configPathFromArguments(arguments_: readonly string[]): string {
  let configPath = process.env["RWMOD_MCP_CONFIG"] ?? "rwmod.mcp.json";
  for (let index = 0; index < arguments_.length; index += 1) {
    const argument = arguments_[index];
    if (argument !== "--config") throw new Error(`未知参数：${argument ?? ""}`);
    const value = arguments_[index + 1];
    if (value === undefined) throw new Error("--config 缺少路径参数");
    configPath = value;
    index += 1;
  }
  return resolve(configPath);
}

async function main(): Promise<void> {
  const handle = await serveRwmodStdio(configPathFromArguments(process.argv.slice(2)));
  const shutdown = async (): Promise<void> => {
    await handle.close();
  };
  process.once("SIGINT", () => void shutdown());
  process.once("SIGTERM", () => void shutdown());
  process.stdin.once("end", () => void shutdown());
}

main().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : String(error);
  console.error(`RWMod MCP 启动失败：${message}`);
  process.exitCode = 1;
});
