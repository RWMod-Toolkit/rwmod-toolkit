import { z } from "zod";
import { SimulatorActionPriceSchema } from "./simulator.js";
import { Sha256Schema } from "./common.js";

const tick = z.number().int().min(0).max(2147483647);
const count = z.number().int().min(1).max(36000);
const limit = z.number().int().min(1).max(100);
const unit = z.string().regex(/^\d{1,20}$/u);
const name = z.string().trim().min(1).max(512);
const requestId = z.string().uuid();
const mode = z.enum(["profile", "death", "action", "resource", "event", "duel"]);
export const BattleProbeSchema = z.discriminatedUnion("action", [
  z.object({ action: z.literal("start"), id: requestId, mode, count, expectedEpoch: tick, expectedTick: tick,
    limit: limit.optional(), unitId: unit.optional(), selector: name.optional(), leftId: unit.optional(), rightId: unit.optional() }).strict(),
  z.object({ action: z.literal("read"), id: requestId }).strict(),
  z.object({ action: z.literal("cancel"), id: requestId }).strict(),
]);

const number = z.number().finite();
const natural = number.int().nonnegative();
const timing = z.object({ unitId: unit, type: z.string(), section: z.string().optional(), calls: natural, matched: natural,
  nanos: natural, maxNanos: natural }).strict();
const fighter = z.object({ unitId: unit, alive: z.boolean(), health: number, shield: number, damage: number.nonnegative(),
  incoming: number.nonnegative(), price: SimulatorActionPriceSchema, teamCreditDelta: number }).strict();
export const BattleResultSchema = z.object({
  id: requestId, mode, epoch: tick, startTick: tick, tick, done: z.boolean(), stateHash: Sha256Schema.optional(),
  reason: z.enum(["hit","limit","cancelled","unitLost","invalidResource","elimination"]).optional(),
  hit: z.record(z.unknown()).optional(), updateNanos: natural.optional(), truncated: z.boolean().optional(),
  unit: z.array(timing).max(100).optional(), action: z.array(timing).max(100).optional(),
  frequentActions: z.array(timing).max(100).optional(), executedOrders: natural.optional(),
  autoTrigger: z.array(timing).max(100).optional(), left: fighter.optional(), right: fighter.optional(),
}).strict();

export const ProfileSchema = z.object({ ticks: count.default(120), limit: limit.default(10), unitId: unit.optional() }).strict();
export const BreakpointSchema = z.object({
  ticks: count.default(600), unitId: unit.optional(), death: z.literal(true).optional(),
  action: name.optional(), resource: name.optional(), event: name.max(256).optional(),
}).strict().superRefine((q, ctx) => {
  if ([q.death, q.action, q.resource, q.event].filter(v => v !== undefined).length !== 1) {
    ctx.addIssue({ code: "custom", message: "必须指定一种断点：death、action、resource 或 event" });
  }
  if ((q.death || q.resource) && !q.unitId) ctx.addIssue({ code: "custom", message: "死亡或资源断点需要 unitId" });
});
export const BalanceSchema = z.object({
  left: name, right: name, rounds: z.number().int().min(1).max(50).default(2), ticks: count.default(600),
  seed: z.number().int().min(-2147483648).max(2147483647).default(1), map: z.string().trim().min(1).max(4096).optional(),
  x: number.min(0).default(500), y: number.min(0).default(500), distance: number.positive().default(160),
  record: z.boolean().default(false),
}).strict().refine(q => q.x >= q.distance / 2 && q.seed + Math.floor((q.rounds - 1) / 2) <= 2147483647,
  "出生位置越界或种子超过整数范围");

const runId = z.string().max(255).regex(/^(?:run-[a-zA-Z0-9_.-]+\.json|battle-[a-f0-9]{64}\.json\.gz)$/u);
export const ReplaySchema = z.object({ runId, against: runId.optional(), html: z.boolean().default(false), fromTick: tick.default(0), toTick: tick.optional(),
  epoch: tick.optional(), offset: tick.default(0), limit: limit.default(10) }).strict()
  .refine(q => q.toTick === undefined || q.toTick >= q.fromTick, "结束 Tick 必须大于或等于开始 Tick");
