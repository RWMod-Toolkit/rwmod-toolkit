#!/usr/bin/env node
import { resolve } from "node:path";
import { serveSimulatorStdio } from "./simulator-stdio.js";

function options(arguments_: readonly string[]): {
  readonly project: string;
  readonly localConfig?: string;
  readonly allowUnsafeDev: boolean;
} {
  let project = process.cwd();
  let localConfig: string | undefined;
  let allowUnsafeDev = false;
  for (let index = 0; index < arguments_.length; index += 1) {
    const argument = arguments_[index];
    if (argument === "--project") {
      const value = arguments_[++index];
      if (value === undefined) throw new Error("--project 缺少路径参数");
      project = resolve(value);
    } else if (argument === "--local-config") {
      const value = arguments_[++index];
      if (value === undefined) throw new Error("--local-config 缺少路径参数");
      localConfig = resolve(value);
    } else if (argument === "--allow-unsafe-dev") {
      allowUnsafeDev = true;
    } else {
      throw new Error(`未知参数：${argument ?? ""}`);
    }
  }
  return localConfig === undefined
    ? { project, allowUnsafeDev }
    : { project, localConfig, allowUnsafeDev };
}

async function main(): Promise<void> {
  const { project, localConfig, allowUnsafeDev } = options(process.argv.slice(2));
  const handle = serveSimulatorStdio(project, localConfig, { allowUnsafeDev });
  const shutdown = async (): Promise<void> => handle.close();
  process.once("SIGINT", () => void shutdown());
  process.once("SIGTERM", () => void shutdown());
  process.stdin.once("end", () => void shutdown());
}

main().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : String(error);
  console.error(`RWMod 仿真 MCP 启动失败：${message}`);
  process.exitCode = 1;
});
