import { serveStdio, type StdioServerHandle } from "@modelcontextprotocol/server/stdio";
import { loadMcpConfig } from "./config.js";
import { RwmodMcpContext } from "./context.js";
import { createRwmodMcpServer } from "./server.js";

export interface RwmodStdioHandle {
  readonly context: RwmodMcpContext;
  close(): Promise<void>;
}

export async function serveRwmodStdio(configPath: string): Promise<RwmodStdioHandle> {
  const context = new RwmodMcpContext(await loadMcpConfig(configPath));
  let handle: StdioServerHandle;
  try {
    await context.warmCodeGraphCapabilities();
    await context.startConfiguredWatchers();
    handle = serveStdio(() => createRwmodMcpServer(context, { changeProjectIds: context.projectIds }), {
      onerror: (error) => console.error(`RWMod MCP 传输错误：${error.message}`),
    });
  } catch (error) {
    context.close();
    throw error;
  }
  let closed = false;
  return {
    context,
    async close(): Promise<void> {
      if (closed) return;
      closed = true;
      try {
        await handle.close();
      } finally {
        context.close();
      }
    },
  };
}
