import { describe, expect, it } from "vitest";
import {
  FactRecordSchema,
  FactValueTypeSchema,
  ChangeOperationSchema,
  DiagnosticSchema,
  ProjectConfigSchema,
  SCHEMA_VERSION,
  SimulatorConfigSchema,
  SimulatorCommandPayloadSchema,
  SimulatorEventSchema,
  SimulatorMutationPayloadSchema,
  SimulatorMutationResultSchema,
  SimulatorEffectsResultSchema,
  SimulatorEventsPayloadSchema,
  SimulatorProjectilesResultSchema,
  SimulatorNativeChecksumSchema,
  SimulatorPathNodeTracePageSchema,
  SimulatorStateDeltaPayloadSchema,
  SimulatorScenarioSchema,
  SIMULATOR_RUN_RECORD_VERSION,
  SimulatorScenarioRunRecordSchema,
  SimulatorSpawnPayloadSchema,
  SIMULATOR_SCHEMA_HASH,
  SimulatorTraceEventPageSchema,
  SimulatorUnsafePayloadSchema,
  SimulatorUnsafeResultSchema,
  SimulatorUnitDetailsSchema,
  SimulatorUnitActionsResultSchema,
  SimulatorUnitRuntimeResultSchema,
  SimulatorUnitsPayloadSchema,
  SimulatorUnitsResultSchema,
  canonicalJson,
  evaluateConfirmationGate,
  makeStableId,
  type EvidenceRecord,
  type FactRecord,
  type ReviewDecision,
} from "./index.js";

const candidate: FactRecord = FactRecordSchema.parse({
  schemaVersion: SCHEMA_VERSION,
  specId: "rwmod:1.15:core.name",
  kind: "property",
  originalIdentifier: "name",
  aliases: { zh: ["名称"], en: ["name"] },
  appliesTo: [{ version: "1.15", channel: "stable" }],
  sectionPatterns: ["core"],
  valueType: "string",
  constraints: [],
  semantics: { phase: "load", conditions: [], description: "定义单位的原始名称" },
  relationships: [],
  status: "candidate",
  sourceIds: ["source:test"],
  evidenceIds: [],
  conflictIds: [],
});

function evidence(kind: EvidenceRecord["kind"]): EvidenceRecord {
  return {
    schemaVersion: SCHEMA_VERSION,
    evidenceId: `evidence:${kind}`,
    factId: candidate.specId,
    sourceId: "source:test",
    kind,
    claim: kind,
    supports: true,
    confidence: 1,
    excerptHash: "a".repeat(64),
    locator: {
      symbol: kind === "symbolLocation" ? "CustomUnitMetadata.name" : undefined,
      buildHash: kind === "semanticSource" ? undefined : "b".repeat(64),
    },
    gameVersions: [{ version: "1.15", channel: "stable" }],
  };
}

it("单个属性编辑不能引入其他行或节", () => {
  const op = { kind: "setProperty", path: "a.ini", section: "core", key: "name", value: "测试" };
  for (const extra of [{ key: "name\nprice" }, { key: "#name" }, { key: "name:old" },
    { section: "core]\n[attack" }, { value: '"""x"""\nname:fake\n"""y"""' }, { value: '"""' }]) {
    expect(ChangeOperationSchema.safeParse({ ...op, ...extra }).success).toBe(false);
  }
  expect(ChangeOperationSchema.safeParse({ ...op, value: '"""第一行\n第二行"""' }).success).toBe(true);
});

describe("公共 Schema", () => {
  it("保留诊断是否阻止原版引擎加载的显式标记", () => {
    expect(DiagnosticSchema.parse({
      schemaVersion: SCHEMA_VERSION,
      diagnosticId: "diagnostic:empty-section",
      projectId: "diagnostic-test",
      code: "RWMOD_EMPTY_SECTION",
      category: "syntax",
      severity: "warning",
      engineFatal: false,
      message: "空节不会阻止原版引擎加载",
      existing: false,
      details: {},
    })).toMatchObject({ severity: "warning", engineFatal: false });
  });

  it("为仿真配置提供稳定默认值并拒绝重复顺序", () => {
    expect(SimulatorConfigSchema.parse({})).toEqual({
      mods: [],
      defaultMap: "maps/skirmish/[p2]Small_Island (2p).tmx",
      seed: 1,
      aiDifficulty: "impossible",
      noNukes: false,
      logQuotaBytes: 2_147_483_648,
    });
    const result = SimulatorConfigSchema.safeParse({
      mods: [
        { id: "base", enabled: true },
        { id: "base", enabled: false },
      ],
    });
    expect(result.success).toBe(false);
  });

  it("验证仿真事件统一字段和跨语言 Schema 哈希", () => {
    expect(SIMULATOR_SCHEMA_HASH).toMatch(/^[a-f0-9]{64}$/u);
    expect(SimulatorNativeChecksumSchema.parse({
      total: "42",
      fields: [{ label: "Unit Pos", value: "7" }],
    })).toEqual({ total: "42", fields: [{ label: "Unit Pos", value: "7" }] });
    expect(SimulatorPathNodeTracePageSchema.parse({
      kind: "pathNodes",
      pathId: `${"a".repeat(64)}:0`,
      epoch: 0,
      tick: 1,
      cursor: 0,
      nextCursor: 1,
      hasMore: false,
      total: 1,
      items: [{ index: 0, tileX: 4, tileY: 5 }],
    })).toMatchObject({ total: 1, items: [{ index: 0, tileX: 4, tileY: 5 }] });
    expect(SimulatorTraceEventPageSchema.parse({
      kind: "events",
      cursor: 0,
      nextCursor: 1,
      hasMore: false,
      retainedBytes: 128,
      items: [{
        sequence: 1,
        recordId: "event:0:1",
        epoch: 0,
        tick: 1,
        phase: "trace",
        eventType: "trace.path_nodes",
        rootCauseId: null,
        parentCauseId: null,
        commandId: null,
        actor: null,
        target: null,
        source: { kind: "engine" },
        payload: {},
      }],
    }).items).toHaveLength(1);
    expect(
      SimulatorEventSchema.parse({
        sequence: 1,
        recordId: "event:0:1",
        epoch: 0,
        tick: 3,
        phase: "world",
        eventType: "unit.created",
        rootCauseId: null,
        parentCauseId: null,
        commandId: null,
        actor: { id: "1", recordId: "unit:1", type: "tank", teamId: 0 },
        target: null,
        source: { kind: "engine" },
        payload: { unitEventType: "created" },
      }).eventType,
    ).toBe("unit.created");
  });

  it("验证带客户端序号和目标 Tick 的原版命令", () => {
    expect(
      SimulatorCommandPayloadSchema.parse({
        clientId: "scenario",
        clientSequence: 2,
        targetTick: 10,
        command: { kind: "move", teamId: 0, unitIds: ["1"], x: 20, y: 30 },
      }),
    ).toEqual({
      clientId: "scenario",
      clientSequence: 2,
      targetTick: 10,
      command: {
        kind: "move",
        teamId: 0,
        unitIds: ["1"],
        queued: false,
        clearExistingOrders: false,
        x: 20,
        y: 30,
      },
    });
  });

  it("验证实时放置参数和单位数值", () => {
    expect(SimulatorSpawnPayloadSchema.parse({
      unitType: "钱袋",
      teamId: 0,
      x: 500,
      y: 300,
    })).toMatchObject({ unitType: "钱袋", direction: 0 });
    expect(SimulatorUnitDetailsSchema.parse({
      unitId: "42",
      recordId: "unit:42",
      unitType: "钱袋",
      unitName: "钱袋",
      teamId: 0,
      x: 500,
      y: 300,
      z: 0,
      direction: 0,
      health: 200,
      maxHealth: 200,
      armor: 0,
      shield: 0,
      maxShield: 0,
      energy: 0,
      maxEnergy: 0,
      buildProgress: 1,
      experience: 0,
      tags: ["loot"],
      radius: 15,
      custom: true,
      selected: false,
      alive: true,
      moveSpeed: 0.75,
      maxTurnSpeed: 2,
      attackRange: 50,
      damage: 50,
      directDamage: 50,
      areaDamage: 0,
      dead: false,
      destroyed: false,
      active: false,
    })).toMatchObject({ unitId: "42", health: 200, damage: 50 });
  });

  it("验证单位混合筛选和可见行动结果", () => {
    expect(SimulatorUnitsPayloadSchema.parse({
      names: ["建造者"],
      tags: ["builder", "human"],
      teamIds: [0, 1],
      alive: true,
      limit: 20,
    })).toMatchObject({ names: ["建造者"], alive: true, limit: 20 });
    expect(SimulatorUnitsResultSchema.parse({
      total: 0,
      limit: 20,
      truncated: false,
      unitDetails: [],
    })).toMatchObject({ total: 0, truncated: false });
    expect(SimulatorUnitActionsResultSchema.parse({
      unitId: "42",
      recordId: "unit:42",
      actions: [{
        actionId: "build_tank",
        recordId: "action:42:build_tank",
        name: "建造坦克",
        title: "建造坦克",
        description: "",
        actionType: "build",
        displayType: "action",
        visible: true,
        locked: false,
        affordable: true,
        queueCount: 0,
        price: { credits: 100, energy: 0, hp: 0, shield: 0, ammo: 0, custom: [] },
        unitType: "tank",
        unitName: "坦克",
      }],
      buildableUnits: [{
        actionId: "build_tank",
        recordId: "action:42:build_tank",
        unitType: "tank",
        unitName: "坦克",
        locked: false,
        affordable: true,
      }],
    })).toMatchObject({ unitId: "42", buildableUnits: [{ unitType: "tank" }] });
  });

  it("验证有头沙盒安全调试变更协议", () => {
    const payloads = [
      { kind: "completeAction", unitId: "42" },
      { kind: "selectUnit", unitId: "42" },
      { kind: "centerCameraOnUnit", unitId: "42" },
      { kind: "executePositionAction", unitId: "42", targetKind: "action", target: "deploy", x: 120, y: 80 },
      { kind: "executePositionAction", unitId: "42", targetKind: "build", target: "turret", x: 140, y: 100 },
      { kind: "killUnits", unitIds: ["42", "43"] },
      { kind: "setUnitProperty", unitId: "42", property: "health", value: 50 },
      { kind: "triggerAction", unitId: "42", actionName: "deploy" },
      { kind: "resource", unitId: "42", resourceName: "credits", operation: "read" },
      { kind: "resource", unitId: "42", resourceName: "credits", operation: "subtract", value: 10 },
      { kind: "memory", unitId: "42", memoryName: "level", operation: "read" },
      { kind: "memory", unitId: "42", memoryName: "level", operation: "set", value: 4 },
      { kind: "teamTag", teamId: 0, operation: "set", tag: "进攻" },
      { kind: "unitTag", unitId: "42", operation: "remove", tag: "受伤" },
      { kind: "freezeAi", frozen: true },
    ] as const;
    expect(payloads.map((payload) => SimulatorMutationPayloadSchema.parse(payload).kind)).toEqual([
      "completeAction",
      "selectUnit",
      "centerCameraOnUnit",
      "executePositionAction",
      "executePositionAction",
      "killUnits",
      "setUnitProperty",
      "triggerAction",
      "resource",
      "resource",
      "memory",
      "memory",
      "teamTag",
      "unitTag",
      "freezeAi",
    ]);
    expect(SimulatorMutationPayloadSchema.safeParse({
      kind: "resource",
      unitId: "42",
      resourceName: "credits",
      operation: "set",
    }).success).toBe(false);
    expect(SimulatorMutationPayloadSchema.safeParse({
      kind: "memory",
      unitId: "42",
      memoryName: "level",
      operation: "set",
    }).success).toBe(false);
    expect(SimulatorMutationPayloadSchema.safeParse({
      kind: "unitTag",
      unitId: "42",
      operation: "add",
      tag: "bad,tag",
    }).success).toBe(false);
    expect(SimulatorMutationResultSchema.parse({
      kind: "selectUnit",
      unitId: "42",
      selected: true,
      selectedUnitCount: 1,
    })).toMatchObject({ kind: "selectUnit", selected: true, selectedUnitCount: 1 });
    expect(SimulatorMutationResultSchema.parse({
      kind: "centerCameraOnUnit",
      unitId: "42",
      x: 120,
      y: 80,
      clamped: false,
    })).toMatchObject({ kind: "centerCameraOnUnit", x: 120, y: 80, clamped: false });
    expect(SimulatorMutationResultSchema.parse({
      kind: "executePositionAction",
      unitId: "42",
      targetKind: "build",
      target: "turret",
      actionId: "build_turret",
      x: 140,
      y: 100,
      executed: true,
    })).toMatchObject({ kind: "executePositionAction", targetKind: "build", actionId: "build_turret" });
    expect(SimulatorMutationResultSchema.parse({
      kind: "resource",
      unitId: "42",
      resourceName: "credits",
      operation: "set",
      value: 100,
    })).toMatchObject({ kind: "resource", value: 100 });
    expect(SimulatorMutationResultSchema.parse({
      kind: "memory",
      unitId: "42",
      memoryName: "level",
      operation: "read",
      valueType: "number",
      value: 4,
    })).toMatchObject({ kind: "memory", value: 4 });
  });

  it("验证向后兼容的场景 spawn、动态别名和安全 mutation", () => {
    const scenario = SimulatorScenarioSchema.parse({
      schemaVersion: "1.0",
      name: "动态别名",
      variables: { team: { type: "number", value: 0 }, spawnResult: { type: "json", value: null } },
      aliases: { existing: "7" },
      steps: [
        { type: "spawn", unitType: "案例单位", teamId: { variable: "team" }, x: 10, y: 20, alias: "spawned", bind: "spawnResult" },
        { type: "mutation", mutation: { kind: "unitTag", unitId: { alias: "spawned" }, operation: "add", tag: "已检查" } },
        { type: "command", command: { kind: "stop", teamId: 0, unitIds: [{ alias: "existing" }] } },
      ],
    });
    expect(scenario.steps[0]).toMatchObject({ type: "spawn", alias: "spawned", bind: "spawnResult", direction: 0 });
    expect(SimulatorScenarioSchema.safeParse({
      schemaVersion: "1.0",
      name: "禁止危险 mutation",
      steps: [{ type: "mutation", mutation: { kind: "selectUnit", unitId: "1" } }],
    }).success).toBe(false);
    expect(SimulatorScenarioSchema.safeParse({
      schemaVersion: "1.0",
      name: "允许坐标行动并要求目标",
      steps: [{ type: "mutation", mutation: { kind: "executePositionAction", unitId: "1", targetKind: "action", target: "x", x: 0, y: 0 } }],
    }).success).toBe(true);
    expect(SimulatorScenarioSchema.safeParse({
      schemaVersion: "1.0",
      name: "坐标行动缺少目标被拒绝",
      steps: [{ type: "mutation", mutation: { kind: "executePositionAction", unitId: "1", targetKind: "action", x: 0, y: 0 } }],
    }).success).toBe(false);
    expect(SimulatorScenarioSchema.safeParse({
      schemaVersion: "1.0",
      name: "拒绝错误 Memory 前缀",
      steps: [{
        type: "assert",
        condition: { kind: "unitLogic", unit: "1", expression: "self.memory.level>0" },
      }],
    }).success).toBe(false);
  });

  it("验证正常行动查询、提交和取消契约", () => {
    expect(SimulatorMutationPayloadSchema.parse({
      kind: "queueAction", unitId: "42", actionId: "tank",
    })).toMatchObject({ operation: "enqueue" });
    expect(SimulatorMutationResultSchema.parse({
      kind: "queueAction", unitId: "42", actionId: "tank", operation: "enqueue",
      accepted: true, queued: true, queueItemId: "queue:42:tank:0",
      queueCountBefore: 0, queueCountAfter: 1,
      resourceChanges: [{ resourceName: "credits", before: 200, after: 100, delta: -100 }],
      failureReason: null,
    })).toMatchObject({ accepted: true, queued: true });
    expect(SimulatorUnitActionsResultSchema.parse({
      unitId: "42",
      recordId: "unit:42",
      actions: [{
        actionId: "tank", recordId: "action:42:tank", name: "生产坦克", title: "生产坦克", description: "生产一辆坦克",
        actionType: "popupQueue", displayType: "queueUnit", visible: true, locked: false,
        affordable: true, queueCount: 0,
        price: { credits: 100, energy: 0, hp: 0, shield: 0, ammo: 0, custom: [] },
        unitType: "tank", unitName: "坦克",
      }],
      buildableUnits: [],
    }).actions[0]).toMatchObject({ title: "生产坦克", description: "生产一辆坦克" });
  });

  it("验证 Simulator 1.1 类型化 Memory、分页与索引边界", () => {
    expect(SimulatorMutationPayloadSchema.parse({
      kind: "memory", unitId: "42", memoryName: "targets", operation: "setElement", index: 10_000, value: null,
    })).toMatchObject({ operation: "setElement", index: 10_000 });
    expect(SimulatorMutationPayloadSchema.safeParse({
      kind: "memory", unitId: "42", memoryName: "targets", operation: "setElement", index: 10_001, value: null,
    }).success).toBe(false);
    expect(SimulatorMutationResultSchema.parse({
      kind: "memory", unitId: "42", memoryName: "targets", operation: "read",
      valueType: "unit[]", value: ["7", null], offset: 0, limit: 2, total: 3, hasMore: true,
    })).toMatchObject({ valueType: "unit[]", total: 3, hasMore: true });
  });

  it("验证运行态、观察 ID、事件过滤与场景查询绑定", () => {
    expect(SimulatorUnitRuntimeResultSchema.parse({
      epoch: 2, tick: 10, unitId: "42", recordId: "unit:42", parentUnitId: null,
      customTarget1UnitId: "7", customTarget2UnitId: null, attackTargetUnitId: null,
      lastDamagedByUnitId: null, attachmentSlots: [], transportUnitIds: [], waypoints: [],
      actionQueue: [], actionCooldowns: [], animation: { name: null, time: 0, speed: 0, active: false },
    })).toMatchObject({ epoch: 2, unitId: "42" });
    expect(SimulatorProjectilesResultSchema.parse({
      epoch: 2, tick: 10, cursor: 0, nextCursor: 1, hasMore: false, total: 1,
      items: [{ observationId: "2:projectile:9", recordId: "projectile:2:9", sourceUnitId: "42", targetUnitId: null,
        attachedUnitId: null, name: "shell", tags: [], x: 0, y: 0, z: 0, active: true }],
    }).items[0]?.observationId).toBe("2:projectile:9");
    expect(SimulatorEffectsResultSchema.safeParse({
      epoch: 2, tick: 10, cursor: 0, nextCursor: 1, hasMore: false, total: 1,
      items: [{ observationId: "1:effect:0", recordId: "effect:1:0", sourceUnitId: null, targetUnitId: null,
        attachedUnitId: null, name: null, tags: [], x: 0, y: 0, z: 0, active: true }],
    }).success).toBe(true);
    expect(SimulatorEventsPayloadSchema.parse({ eventTypes: ["message.received"], actorIds: ["42"], fromTick: 1, toTick: 2 }))
      .toMatchObject({ fromTick: 1, toTick: 2 });
    expect(SimulatorEventsPayloadSchema.safeParse({ fromTick: 3, toTick: 2 }).success).toBe(false);
    expect(SimulatorScenarioSchema.parse({
      schemaVersion: "1.0", name: "查询绑定", variables: { count: { type: "number", value: 0 } }, steps: [
        { type: "query", query: { kind: "projectiles", limit: 5 }, bind: "shots" },
        { type: "set", name: "count", value: { kind: "boundValue", name: "shots", path: "/total" } },
      ],
    }).steps[0]).toMatchObject({ type: "query", bind: "shots" });
  });

  it("验证 unsafe-dev 显式类型、递归数组与结果", () => {
    expect(SimulatorUnsafePayloadSchema.parse({
      operation: "invoke",
      className: "java.util.Arrays",
      member: "sort",
      parameterTypes: ["int[]"],
      arguments: [{
        kind: "array",
        componentType: "int",
        items: [{ kind: "int", value: 2 }, { kind: "int", value: 1 }],
      }],
    })).toMatchObject({ operation: "invoke", parameterTypes: ["int[]"] });
    expect(SimulatorUnsafePayloadSchema.safeParse({
      operation: "construct",
      className: "java.lang.String",
      parameterTypes: ["byte[]"],
      arguments: [],
    }).success).toBe(false);
    expect(SimulatorUnsafeResultSchema.parse({
      operation: "construct",
      tainted: true,
      value: { kind: "handle", handle: "o1" },
    })).toMatchObject({ tainted: true, value: { handle: "o1" } });
  });

  it("验证字段级状态增量的哈希链和计数", () => {
    const before = "a".repeat(64);
    const after = "b".repeat(64);
    expect(SimulatorStateDeltaPayloadSchema.parse({
      fromHash: before,
      toHash: after,
      hashes: {
        overall: after,
        engine: after,
        teams: before,
        units: before,
        projectiles: before,
        ai: before,
        paths: before,
        tasks: before,
        commands: before,
        rng: after,
        modRuntime: before,
      },
      changedCount: 1,
        changes: [{ path: "/tick", before: 0, after: 1 }],
        nativeChecksum: { total: "0", fields: [{ label: "Unit Pos", value: "0" }] },
    }).changedCount).toBe(1);
    expect(SimulatorStateDeltaPayloadSchema.safeParse({
      fromHash: before,
      toHash: after,
      hashes: {
        overall: after,
        engine: after,
        teams: before,
        units: before,
        projectiles: before,
        ai: before,
        paths: before,
        tasks: before,
        commands: before,
        rng: after,
        modRuntime: before,
      },
      changedCount: 0,
        changes: [{ path: "/tick", before: 0, after: 1 }],
        nativeChecksum: { total: "0", fields: [{ label: "Unit Pos", value: "0" }] },
    }).success).toBe(false);
  });

  it("接受综合知识库的复合值类型", () => {
    expect(FactValueTypeSchema.parse("unitEvent")).toBe("unitEvent");
    expect(FactValueTypeSchema.parse("spawnUnitList")).toBe("spawnUnitList");
    expect(FactValueTypeSchema.parse("spawnProjectileList")).toBe("spawnProjectileList");
  });

  it("稳定 JSON 与 ID 不受对象键顺序影响", () => {
    expect(canonicalJson({ b: 2, a: 1 })).toBe('{"a":1,"b":2}');
    expect(makeStableId("fact", { b: 2, a: 1 })).toBe(makeStableId("fact", { a: 1, b: 2 }));
  });

  it("confirmed 必须同时满足三类证据和人工批准", () => {
    const incomplete = evaluateConfirmationGate(candidate, [evidence("semanticSource")], [], []);
    expect(incomplete.allowed).toBe(false);
    expect(incomplete.reasons).toContain("缺少带构建哈希的当前符号定位证据");

    const decision: ReviewDecision = {
      schemaVersion: SCHEMA_VERSION,
      decisionId: "decision:test",
      factId: candidate.specId,
      decision: "approve",
      reviewer: "tester",
      decidedAt: "2026-01-01T00:00:00.000Z",
      rationale: "测试批准",
      reviewedInputHash: "c".repeat(64),
    };
    const complete = evaluateConfirmationGate(
      candidate,
      [evidence("semanticSource"), evidence("symbolLocation"), evidence("runtimeBehavior")],
      [],
      [decision],
    );
    expect(complete).toEqual({ allowed: true, reasons: [] });
  });

  it("电子表格扩展只能作为知识语料，不能配置为 RWMod 源码", () => {
    const result = ProjectConfigSchema.safeParse({
      schemaVersion: SCHEMA_VERSION,
      projectId: "spreadsheet-boundary",
      projectType: "mod",
      target: { primary: { version: "1.15", channel: "stable" }, compatibility: [] },
      modRoot: ".",
      configExtensions: [".ini", ".template"],
      customExtensions: [".xls"],
      assetExtensions: [".png"],
      permissions: { write: false },
      packing: {
        include: ["**/*"],
        exclude: [],
        fixedTimestamp: "1980-01-01T00:00:00.000Z",
        outputName: "test.zip",
      },
    });
    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error.issues.some((issue) => issue.message.includes("只能作为知识语料"))).toBe(true);
    }
  });

  it("验证通用模板写入只接受 .template 和文本内容", () => {
    expect(ChangeOperationSchema.parse({
      kind: "writeTemplate",
      path: "units/base.template",
      content: "[core]\nname:Base\n",
    })).toEqual({
      kind: "writeTemplate",
      path: "units/base.template",
      content: "[core]\nname:Base\n",
    });
    expect(ChangeOperationSchema.safeParse({
      kind: "writeTemplate",
      path: "units/base.ini",
      content: "[core]\nname:Base\n",
    }).success).toBe(false);
    expect(ChangeOperationSchema.safeParse({
      kind: "writeTemplate",
      path: "units/base.template",
      content: "bad\u0000content",
    }).success).toBe(false);
  });

  it("验证受管源码删除操作必须绑定原始哈希", () => {
    expect(ChangeOperationSchema.parse({
      kind: "deleteConfigFile",
      path: "units/obsolete.template",
      expectedHash: "a".repeat(64),
    })).toEqual({
      kind: "deleteConfigFile",
      path: "units/obsolete.template",
      expectedHash: "a".repeat(64),
    });
    expect(ChangeOperationSchema.safeParse({
      kind: "deleteConfigFile",
      path: "../obsolete.template",
      expectedHash: "a".repeat(64),
    }).success).toBe(false);
    expect(ChangeOperationSchema.safeParse({
      kind: "deleteConfigFile",
      path: "units/obsolete.template",
      expectedHash: "not-a-hash",
    }).success).toBe(false);
  });

  it("验证目录模板回融只接受模板路径和原始哈希", () => {
    expect(ChangeOperationSchema.parse({
      kind: "inlineDirectoryTemplate",
      path: "units/all-units.template",
      expectedHash: "b".repeat(64),
    })).toEqual({
      kind: "inlineDirectoryTemplate",
      path: "units/all-units.template",
      expectedHash: "b".repeat(64),
    });
    expect(ChangeOperationSchema.safeParse({
      kind: "inlineDirectoryTemplate",
      path: "units/all-units.ini",
      expectedHash: "b".repeat(64),
    }).success).toBe(false);
  });

  it("验证受管源码搬迁绑定源哈希", () => {
    expect(ChangeOperationSchema.parse({
      kind: "moveConfigFile",
      from: "units/base.template",
      to: "templates/base.template",
      expectedHash: "c".repeat(64),
    })).toMatchObject({ kind: "moveConfigFile", updateReferences: true });
    expect(ChangeOperationSchema.safeParse({
      kind: "moveConfigFile",
      from: "units/base.ini",
      to: "templates/base.ini",
      expectedHash: "c".repeat(64),
    }).success).toBe(true);
    expect(ChangeOperationSchema.safeParse({
      kind: "moveConfigFile",
      from: "../base.template",
      to: "templates/base.template",
      expectedHash: "c".repeat(64),
    }).success).toBe(false);
  });

  it("验证素材替换引用当前计划产物并携带哈希与大小", () => {
    const operation = {
      kind: "replaceAsset" as const,
      target: "assets/unit.png",
      artifact: ".rwmod/plans/plan-1/assets/unit.png",
      expectedHash: null,
      artifactHash: "d".repeat(64),
      bytes: 4,
      mime: "image/png",
      overwrite: false,
      recipe: { operation: "team-color", threshold: 50 },
    };
    expect(ChangeOperationSchema.parse(operation)).toEqual(operation);
    expect(ChangeOperationSchema.safeParse({ ...operation, artifact: "tmp/unit.png" }).success).toBe(false);
    expect(ChangeOperationSchema.safeParse({ ...operation, artifactHash: "bad" }).success).toBe(false);
    expect(ChangeOperationSchema.safeParse({ ...operation, bytes: -1 }).success).toBe(false);
  });

  it("验证建筑框自动对齐操作只接受项目内相对路径", () => {
    expect(ChangeOperationSchema.parse({
      kind: "alignBuildingFootprint",
      path: "units/base.ini",
    })).toEqual({ kind: "alignBuildingFootprint", path: "units/base.ini" });
    expect(ChangeOperationSchema.safeParse({
      kind: "alignBuildingFootprint",
      path: "../base.ini",
    }).success).toBe(false);
  });

  it("验证空节清理操作必须指定项目内文件和节名", () => {
    expect(ChangeOperationSchema.parse({
      kind: "removeEmptySection",
      path: "units/base.ini",
      section: "hiddenAction_old",
    })).toEqual({ kind: "removeEmptySection", path: "units/base.ini", section: "hiddenAction_old" });
  });

  it("验证小节创建与重命名操作", () => {
    expect(ChangeOperationSchema.parse({ kind: "createSection", path: "units/base.ini", section: "effect_empty" })).toEqual({
      kind: "createSection", path: "units/base.ini", section: "effect_empty",
    });
    expect(ChangeOperationSchema.parse({ kind: "renameSection", path: "units/base.ini", section: "effect_old", newSection: "effect_new" })).toEqual({
      kind: "renameSection", path: "units/base.ini", section: "effect_old", newSection: "effect_new",
    });
  });

  it("验证仿真运行记录携带来源、引擎 schema 和失败证据", () => {
    const hash = "a".repeat(64);
    const record = SimulatorScenarioRunRecordSchema.parse({
      schemaVersion: SIMULATOR_RUN_RECORD_VERSION,
      status: "failed",
      pinned: false,
      startedAt: "2026-08-17T00:00:00.000Z",
      finishedAt: "2026-08-17T00:00:01.000Z",
      project: { id: "record-test", hash },
      toolkit: { source: "workspace", buildHash: null },
      dependencies: [{ id: "record-test", sourceKind: "project", contentHash: hash, sourcePath: "F:/mods/record-test" }],
      plan: { planId: "change-plan:test", planHash: hash, baseProjectHash: hash },
      scenario: {
        path: "tests/simulator/smoke.rwsim.json",
        name: "记录测试",
        hash,
        content: { schemaVersion: "1.0", name: "记录测试", steps: [{ type: "wait", ticks: 1 }] },
      },
      map: "maps/test.tmx",
      seed: 1,
      engine: {
        protocolVersion: "1.1",
        schemaHash: hash,
        engineBuildHash: hash,
        gameVersion: "1.15",
      },
      startupLogPath: null,
      recordingDirectory: "F:/runs/recording",
      result: null,
      evidence: {
        scenarioName: "记录测试",
        scenarioHash: hash,
        startTick: 0,
        endTick: 1,
        stateHash: hash,
        unsafeDev: false,
        tainted: false,
        consistencyProofAvailable: true,
        stepsExecuted: 1,
        commandsScheduled: 0,
        eventCount: 0,
        checkpointCount: 0,
        initialCheckpoint: null,
        finalCheckpoint: null,
        variableCount: 0,
        aliasCount: 0,
        bindingCount: 0,
        assertions: [],
      },
      error: { code: "scenario_assertion_failed", message: "失败", stack: null, details: null },
    });
    expect(record.dependencies[0]?.contentHash).toBe(hash);
    expect(record.engine?.schemaHash).toBe(hash);
    expect(record.evidence?.assertions).toEqual([]);
    expect(SimulatorScenarioRunRecordSchema.safeParse({ ...record, toolkit: undefined }).success).toBe(false);
  });
});
