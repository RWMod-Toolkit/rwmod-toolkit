import { createServer } from "node:net";
import { createInterface } from "node:readline";
import { once } from "node:events";
import { describe, expect, it } from "vitest";
import { SIMULATOR_SCHEMA_HASH, type SimulatorSessionRegistration } from "@rwmod/schema";
import { openSimulatorSession } from "./simulator-operation.js";

function registration(port: number): SimulatorSessionRegistration {
  return {
    schemaVersion: "1.0.0",
    sessionId: "1".repeat(32),
    token: "2".repeat(64),
    pid: process.pid,
    host: "127.0.0.1",
    port,
    protocolVersion: "1.1",
    schemaHash: SIMULATOR_SCHEMA_HASH,
    engineBuildHash: "3".repeat(64),
    gameVersion: "1.15",
    projectId: "operation-test",
    map: "maps/test.tmx",
    seed: 1,
    startedAt: "2026-07-30T00:00:00.000Z",
  };
}

describe("Simulator Session 操作 Module", () => {
  it("发送前按中央映射校验输入", async () => {
    const session = openSimulatorSession(registration(1));
    await expect(session.execute("spawn", {
      unitType: "test",
      teamId: 0,
      x: Number.NaN,
      y: 0,
      direction: 0,
    })).rejects.toThrow();
  });

  it("接收后按中央映射校验响应", async () => {
    const server = createServer((socket) => {
      let requestCount = 0;
      const lines = createInterface({ input: socket, crlfDelay: Number.POSITIVE_INFINITY });
      lines.on("line", (line) => {
        const request = JSON.parse(line) as { readonly id: string };
        requestCount += 1;
        const result = requestCount === 1 ? { accepted: true } : { tick: 3 };
        socket.write(`${JSON.stringify({ id: request.id, ok: true, result })}\n`);
      });
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    if (address === null || typeof address === "string") throw new Error("测试服务器未绑定 TCP 端口");
    try {
      await expect(openSimulatorSession(registration(address.port)).execute("status", {}))
        .rejects.toThrow();
    } finally {
      server.close();
      await once(server, "close");
    }
  });

  it("在连接前响应 AbortSignal", async () => {
    const controller = new AbortController();
    controller.abort();
    await expect(openSimulatorSession(registration(1)).execute("status", {}, { signal: controller.signal }))
      .rejects.toMatchObject({ name: "AbortError" });
  });
});
