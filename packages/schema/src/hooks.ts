import { z } from "zod";
import { RelativePathSchema, Sha256Schema, JsonValueSchema } from "./common.js";

const name = z
  .string()
  .trim()
  .min(1)
  .max(256)
  .regex(/^[^\r\n\0]+$/u);
const id = name.refine((s) => !["__proto__", "constructor", "prototype", "$rule", "$target", "$scope", "$upstream"].includes(s) && !/[\\/]/u.test(s));
const positive = z.number().int().positive().safe();
const pattern = RelativePathSchema.refine((p) => !/[:\\]|(?:^|\/)\.|[ .](?:\/|$)|\/{2}|\/$/u.test(p), "使用规范的模组内相对路径");
const path = pattern.refine(
  (p) => !/[\p{Cc}*?"<>|]|(?:^|\/)(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³]) *(?:\.|\/|$)/iu.test(p),
  "文件路径不能包含通配符、控制字符或设备名",
);
const prop = { path, section: name, key: name, occurrence: positive.optional(), sectionOccurrence: positive.optional() };
const line = {
  path,
  line: positive,
  endLine: positive.optional(),
  expectedHash: Sha256Schema.optional(),
  anchor: name.optional(),
  anchorOffset: z.number().int().safe().optional(),
};
const block = { path, start: name, end: name };
const read = {
  as: id,
  optional: z.boolean().default(false),
  decode: z
    .object({ type: z.enum(["number", "list", "text"]), resource: name.optional() })
    .strict()
    .optional(),
};
export const HookReadSchema = z.discriminatedUnion("mode", [
  z.object({ ...read, mode: z.literal("raw"), ...prop }).strict(),
  z.object({ ...read, mode: z.literal("effective"), path, section: name, key: name }).strict(),
  z.object({ ...read, mode: z.literal("line"), ...line }).strict(),
  z.object({ ...read, mode: z.literal("block"), ...block }).strict(),
  z
    .object({
      as: id,
      mode: z.literal("collection"),
      path: pattern,
      section: name.optional(),
      key: name.optional(),
      targetKind: name.optional(),
      effective: z.boolean().default(false),
      includeTemplates: z.boolean().optional(),
      minMatches: z.number().int().nonnegative().safe().optional(),
      minConsumers: positive.optional(),
    })
    .strict(),
  z.object({ as: id, mode: z.literal("data"), path }).strict(),
]);
const slot = { as: id.default("value"), missing: z.enum(["error", "skip", "create"]).default("error") };
export const HookTargetSchema = z.union([
  z.object({ ...slot, ownership: z.literal("key").default("key"), ...prop,
    capture: z.object({ input: id, prefix: name, min: z.number().int().nonnegative().safe(), max: positive }).strict().optional(),
  }).strict(),
  z.object({ ...slot, ownership: z.literal("line"), ...line }).strict(),
  z.object({ ...slot, ownership: z.literal("block"), ...block }).strict(),
  z.object({ ...slot, ownership: z.literal("file"), path: path.refine((p) => p.toLowerCase().endsWith(".template")) }).strict(),
]);
export const HookEventSchema = z.enum(["plan", "sync", "watch", "sim-sync"]);
const format = { prefix: z.string().default(""), suffix: z.string().default("") };
const compute = z.discriminatedUnion("op", [
  z
    .object({
      op: z.literal("bucket"),
      input: id,
      upperInclusive: z.array(z.number().finite()),
      values: z.array(name),
      ...format,
    })
    .strict(),
  z.object({ op: z.literal("copy"), input: id, ...format }).strict(),
  z.object({ op: z.literal("map"), input: id, values: z.record(z.string()), ...format }).strict(),
  z
    .object({
      op: z.literal("list"),
      input: id,
      field: name.default("value"),
      separator: z.string().default(","),
      values: z.record(z.string()).optional(),
      unique: z.boolean().default(false),
      ...format,
    })
    .strict(),
  z
    .object({
      op: z.literal("assert"),
      input: id,
      test: z.enum(["exists", "range", "equals", "unique"]),
      other: id.optional(),
      expected: JsonValueSchema.optional(),
      min: z.number().finite().optional(),
      max: z.number().finite().optional(),
      field: name.optional(),
      severity: z.enum(["info", "warning", "error"]).default("error"),
      message: name.optional(),
    })
    .strict(),
  z
    .object({
      op: z.literal("tool"),
      entry: path,
      interpreter: name.optional(),
      args: z.array(name).max(32).default([]),
      dependencies: z.array(path).default([]),
      deterministic: z.object({ inputsComplete: z.literal(true), environment: name }).strict().optional(),
      timeoutMs: positive.max(60000).default(5000),
    })
    .strict(),
]);
const scenarios = z.array(z.object({
  path: RelativePathSchema.refine(p => /^(?:tests\/simulator|\.rwmod\/simulator\/scenarios)\/.+\.rwsim\.json$/iu.test(p)),
  assertions: z.array(name).max(256).default([]),
}).strict()).max(128).optional();
export const HookRuleSchema = z
  .object({
    apiVersion: z.literal(1),
    id,
    version: name.default("1"),
    kind: z.enum(["derive", "check"]),
    events: z.array(HookEventSchema).nonempty().default(["plan", "sync"]),
    dependsOn: z.array(id).default([]),
    scenarios,
    reads: z.array(HookReadSchema).max(4096),
    writes: z.array(HookTargetSchema).max(4096).default([]),
    compute,
    when: z
      .object({
        changedAny: z.array(name).optional(),
        input: id.optional(),
        equals: JsonValueSchema.optional(),
        otherwise: z.enum(["keep", "clear", "report"]).default("keep"),
      })
      .strict()
      .optional(),
  })
  .strict()
  .superRefine((r, ctx) => {
    const issue = (message: string) => ctx.addIssue({ code: "custom", message });
    const inputs = new Set(r.reads.map((s) => s.as)),
      outputs = new Set(r.writes.map((s) => s.as));
    if (inputs.size !== r.reads.length || outputs.size !== r.writes.length) issue("输入或输出槽重名");
    for (const s of r.reads) if (s.mode === "collection" && s.minConsumers && (!s.effective || s.targetKind))
      issue("minConsumers 仅用于有效属性集合");
    if ((r.kind === "derive") !== !!outputs.size || (r.kind === "check" && !["tool", "assert"].includes(r.compute.op)))
      issue("派生必须有目标，检查不能写入");
    if (r.compute.op !== "tool" && (r.compute.op === "assert" ? outputs.size !== 0 : outputs.size !== 1))
      issue("计算与输出数量不符");
    for (const t of r.writes) {
      if (t.ownership !== "key" || !t.capture) continue;
      const { input, min, max } = t.capture;
      const source = r.reads.find(s => s.as === input);
      if (r.compute.op !== "tool" || source?.mode !== "collection" || source.targetKind ||
          !t.section.includes("{n}") || !t.as.includes("{n}") || min > max || max - min >= 4096)
        issue("捕获写槽需要工具规则、属性集合、含 {n} 的节和槽名，以及最多 4096 个连续编号");
    }
    const c = r.compute;
    if (
      c.op === "bucket" &&
      (c.values.length !== c.upperInclusive.length + 1 || c.upperInclusive.some((v, i, a) => i > 0 && v <= a[i - 1]!))
    )
      issue("分档边界必须递增且比结果少一项");
    if (r.when?.changedAny && !r.when.changedAny.length) issue("changedAny 不能为空");
    if (
      c.op === "assert" &&
      c.test === "range" &&
      ((c.min === undefined && c.max === undefined) || (c.min ?? -Infinity) > (c.max ?? Infinity))
    )
      issue("数值区间无效");
    if (r.when && (r.when.input === undefined) !== (r.when.equals === undefined)) issue("条件需要 input 和 equals");
    if (c.op === "assert" && c.test === "equals" && c.other === undefined && c.expected === undefined)
      issue("比较缺少 other 或 expected");
    for (const key of [
      c.op === "tool" ? undefined : c.input,
      c.op === "assert" ? c.other : undefined,
      r.when?.input,
      ...(r.when?.changedAny ?? []).filter((k) => !["$rule", "$target"].includes(k)),
    ])
      if (key && !inputs.has(key)) issue("输入不存在：" + key);
  });
export const HookManifestSchema = z.union([
  HookRuleSchema,
  z
    .object({
      apiVersion: z.literal(1),
      id,
      version: name.default("1"),
      scenarios,
      rules: z.array(HookRuleSchema).min(1).max(1024),
    })
    .strict(),
]);
export const HookToolInputSchema = z
  .object({
    apiVersion: z.literal(1),
    ruleId: id,
    inputs: z.record(JsonValueSchema),
    sources: z.record(JsonValueSchema),
    targets: z.record(
      z
        .object({
          value: z.string().nullable(),
          range: z
            .object({ startByte: z.number().int().nonnegative(), endByte: z.number().int().nonnegative() })
            .strict()
            .optional(),
        })
        .strict(),
    ),
  })
  .strict();
export type HookToolInput = z.infer<typeof HookToolInputSchema>;
export const HookToolResultSchema = z
  .object({
    edits: z
      .array(z.object({ target: id, value: z.string().max(4194304) }).strict())
      .max(4096)
      .optional(),
    diagnostics: z
      .array(
        z
          .object({
            code: name,
            severity: z.enum(["info", "warning", "error"]),
            message: name,
            location: JsonValueSchema.optional(),
            related: z.array(JsonValueSchema).optional(),
            expected: JsonValueSchema.optional(),
            actual: JsonValueSchema.optional(),
          })
          .strict(),
      )
      .max(1000)
      .optional(),
  })
  .strict()
  .refine((v) => v.edits !== undefined || v.diagnostics !== undefined, "程序必须返回 edits 或 diagnostics 数组")
  .transform(({ edits = [], diagnostics = [] }) => ({ edits, diagnostics }));
export type HookRule = z.infer<typeof HookRuleSchema>;
export type HookEvent = z.infer<typeof HookEventSchema>;
export type HookRead = z.infer<typeof HookReadSchema>;
export type HookTarget = z.infer<typeof HookTargetSchema>;
export type HookToolResult = z.infer<typeof HookToolResultSchema>;
