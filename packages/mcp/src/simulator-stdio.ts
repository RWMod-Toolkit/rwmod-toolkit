import { serveStdio, type StdioServerHandle } from "@modelcontextprotocol/server/stdio";
import { createLocalSimulatorMcpRuntime, createSimulatorMcpServer, type SimulatorMcpRuntime } from "./simulator-server.js";

export interface SimulatorStdioHandle {
  readonly runtime: SimulatorMcpRuntime;
  close(): Promise<void>;
}

export function serveSimulatorStdio(
  project: string,
  localConfigPath?: string,
  options: { readonly allowUnsafeDev?: boolean } = {},
): SimulatorStdioHandle {
  const runtime = createLocalSimulatorMcpRuntime(project, localConfigPath);
  const transport: StdioServerHandle = serveStdio(() => createSimulatorMcpServer(runtime, options), {
    onerror: (error) => console.error(`RWMod 仿真 MCP 传输错误：${error.message}`),
  });
  let closed = false;
  return {
    runtime,
    async close(): Promise<void> {
      if (closed) return;
      closed = true;
      await transport.close();
    },
  };
}
