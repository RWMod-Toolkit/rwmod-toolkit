import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { createServer } from "node:net";
import { createInterface } from "node:readline";
import { once } from "node:events";
import { describe, expect, it } from "vitest";
import { BalanceSchema, BreakpointSchema, ReplaySchema, sha256, SIMULATOR_SCHEMA_HASH, type SimulatorSessionRegistration } from "@rwmod/schema";
import { createDefaultProjectConfig } from "./config.js";
import { balanceSimulator, breakSimulator, profileSimulator, replaySimulator } from "./simulator-battle.js";
import { linkSimulatorHome } from "./simulator-local.js";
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

describe("战斗观测与回放", () => {
  it("拒绝歧义断点、种子溢出和任意录制路径", () => {
    expect(() => BreakpointSchema.parse({ death: true })).toThrow();
    expect(() => BreakpointSchema.parse({ action: "fire", event: "state.delta" })).toThrow();
    expect(() => BalanceSchema.parse({ left: "a", right: "b", seed: 2147483647, rounds: 3 })).toThrow();
    expect(() => ReplaySchema.parse({ runId: "run-../file.json" })).toThrow();
  });

  it("断点在当前时刻启动，取消时仅停止自己的观测", async () => {
    const controller = new AbortController();
    const requests: { action: string; id: string }[] = [];
    const session = { async execute(op: string, input: { action: string; id: string }) {
      if (op === "status") return { paused: true, stepRemaining: 0, epoch: 2, tick: 17 };
      requests.push(input);
      controller.abort();
      return { ...input, epoch: 2, startTick: 17, tick: 17, done: false };
    } } as Parameters<typeof breakSimulator>[0];
    await expect(breakSimulator(session, { death: true, unitId: "4", ticks: 3 }, 2000, controller.signal))
      .rejects.toMatchObject({ name: "AbortError" });
    expect(requests).toEqual([
      expect.objectContaining({ action: "start", mode: "death", unitId: "4", count: 3, expectedEpoch: 2, expectedTick: 17 }),
      { action: "cancel", id: requests[0]!.id },
    ]);
    await expect(profileSimulator({ execute: async () => ({ paused: false }) } as Parameters<typeof profileSimulator>[0], {}))
      .rejects.toThrow("暂停");
  });

  const home = process.env["RWMOD_SIMULATOR_HOME"];
  it.skipIf(!home)("独立对战同种子换边，存活到上限记为超时", async () => {
    const root = await mkdtemp(join(tmpdir(), "rwmod-duel-"));
    try {
      const local = join(root, "local.json");
      await writeFile(join(root, "rwmod.config.json"), JSON.stringify(createDefaultProjectConfig("duel")));
      await linkSimulatorHome(home!, local);
      const result = await balanceSimulator(root, local, { left: "tank", right: "heavyTank", seed: 42, ticks: 3, record: true });
      expect(result).toMatchObject({ rounds: 2, draws: 0, timeouts: 2, left: { wins: 0 }, right: { wins: 0 },
        trials: [{ seed: 42, swapped: false }, { seed: 42, swapped: true }] });
      const [a, b] = result.trials;
      expect(await replaySimulator(root, { runId: a!.runId, against: b!.runId })).toMatchObject({
        inputDifferences: expect.arrayContaining(["swapped"]), firstDifference: { tick: 0 },
      });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }, 90000);

  it("跨页定位状态差异，按范围导出离线页，拒绝断链与篡改", async () => {
    const root = await mkdtemp(join(tmpdir(), "rwmod-replay-"));
    const dir = join(root, ".rwmod/simulator/battles");
    const hash = (n: number) => String(n).repeat(64);
    const delta = (tick: number, fromHash: string, toHash: string) => ({
      sequence: tick + 1, recordId: "event:0:" + (tick + 1), epoch: 0, tick, phase: "state", eventType: "state.delta",
      rootCauseId: null, parentCauseId: null, commandId: null, actor: null, target: null, source: { kind: "engine" },
      payload: { fromHash, toHash, changedCount: 0, changes: [], nativeChecksum: { total: "0", fields: [{ label: "a", value: "0" }] },
        hashes: Object.fromEntries("overall engine teams units projectiles ai paths tasks commands rng modRuntime".split(" ").map(k => [k, toHash])) },
    });
    async function save(end: number, previous = 1) {
      const metadata = { projectId: "test", startTick: 0, endTick: 1, initialStateHash: hash(1), stateHash: hash(end), map: "</script><img>" };
      const bytes = gzipSync(JSON.stringify({ metadata, items: [delta(0, hash(0), hash(1)), delta(1, hash(previous), hash(end))] }));
      const id = "battle-" + sha256(bytes) + ".json.gz";
      await writeFile(join(dir, id), bytes);
      return id;
    }
    try {
      await mkdir(dir, { recursive: true });
      await writeFile(join(root, "rwmod.config.json"), JSON.stringify(createDefaultProjectConfig("test")));
      const runId = await save(2), against = await save(3);
      const page = await replaySimulator(root, { runId, against, limit: 1, html: true });
      expect(page).toMatchObject({ total: 2, hasMore: true, firstDifference: { tick: 1, kind: "state" } });
      expect(await readFile(page.htmlPath!, "utf8")).not.toContain("</script><img>");
      expect(await replaySimulator(root, { runId, against, toTick: 0 })).toMatchObject({ firstDifference: null });
      await expect(replaySimulator(root, { runId: await save(4, 5) })).rejects.toThrow("状态链中断");
      await writeFile(join(dir, runId), "bad");
      await expect(replaySimulator(root, { runId })).rejects.toThrow("哈希不符");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
