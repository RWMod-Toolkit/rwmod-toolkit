import { z } from "zod";
import {
  ByteRangeSchema,
  JsonValueSchema,
  RelativePathSchema,
  SchemaVersionSchema,
  Sha256Schema,
} from "./common.js";
import { GameVersionSchema } from "./knowledge.js";

export const DiagnosticSchema = z
  .object({
    schemaVersion: SchemaVersionSchema,
    diagnosticId: z.string().min(1).max(256),
    projectId: z.string().min(1).max(256),
    code: z.string().min(1).max(128),
    category: z.enum(["syntax", "type", "reference", "asset", "security", "compatibility", "probe"]),
    severity: z.enum(["info", "warning", "error"]),
    engineFatal: z.boolean().optional(),
    message: z.string().min(1),
    path: RelativePathSchema.optional(),
    range: ByteRangeSchema.optional(),
    specId: z.string().min(1).optional(),
    existing: z.boolean().default(false),
    details: z.record(JsonValueSchema).default({}),
  })
  .strict();

export const SimulatorModIdSchema = z
  .string()
  .regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,255}$/u, "模组 ID 格式无效");

export const SimulatorAiDifficultySchema = z.enum([
  "very-easy", "easy", "medium", "hard", "very-hard", "impossible",
]);

export const SimulatorConfigSchema = z
  .object({
    mods: z
      .array(
        z
          .object({
            id: SimulatorModIdSchema,
            enabled: z.boolean().default(true),
          })
          .strict(),
      )
      .default([]),
    defaultMap: RelativePathSchema.default("maps/skirmish/[p2]Small_Island (2p).tmx"),
    seed: z.number().int().min(-2_147_483_648).max(2_147_483_647).default(1),
    noNukes: z.boolean().default(false),
    aiDifficulty: SimulatorAiDifficultySchema.default("impossible"),
    logQuotaBytes: z.number().int().min(1_048_576).max(2_147_483_648).default(2_147_483_648),
  })
  .strict()
  .superRefine((config, context) => {
    const ids = config.mods.map((mod) => mod.id);
    if (new Set(ids).size !== ids.length) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["mods"],
        message: "mods 不能包含重复模组 ID",
      });
    }
  });

export const ProjectConfigSchema = z
  .object({
    schemaVersion: SchemaVersionSchema,
    projectId: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/u),
    projectType: z.enum(["mod", "mapBundle", "unitLibrary"]),
    target: z
      .object({
        primary: GameVersionSchema,
        compatibility: z.array(GameVersionSchema).default([]),
      })
      .strict(),
    modRoot: RelativePathSchema,
    configExtensions: z
      .array(z.string().regex(/^\.[a-zA-Z0-9._-]+$/u))
      .min(2)
      .refine(
        (items) => items.includes(".ini") && items.includes(".template"),
        "configExtensions 必须包含 .ini 与 .template",
      ),
    customExtensions: z.array(z.string().regex(/^\.[a-zA-Z0-9._-]+$/u)).default([]),
    assetExtensions: z.array(z.string().regex(/^\.[a-zA-Z0-9._-]+$/u)).min(1),
    permissions: z
      .object({
        write: z.boolean(),
      })
      .strict(),
    simulator: SimulatorConfigSchema.default({}),
    packing: z
      .object({
        include: z.array(z.string().min(1)).default(["**/*"]),
        exclude: z.array(z.string().min(1)).default([]),
        fixedTimestamp: z.string().datetime({ offset: true }),
        outputName: z
          .string()
          .min(5)
          .max(255)
          .regex(/^[^<>:"/\\|?*\u0000-\u001F]+\.zip$/iu, "outputName 必须是不含路径分隔符的 .zip 文件名"),
      })
      .strict(),
    probe: z
      .object({
        command: z.string().min(1).max(4096),
        args: z.array(z.string().max(4096)).default([]),
        timeoutMs: z.number().int().min(100).max(600_000).default(30_000),
        maxOutputBytes: z.number().int().min(1024).max(16_777_216).default(1_048_576),
        allowedEnvironment: z.array(z.string().regex(/^[A-Z_][A-Z0-9_]*$/u)).default([]),
      })
      .strict()
      .optional(),
  })
  .strict()
  .superRefine((config, context) => {
    const spreadsheetExtensions = new Set([".xls", ".xlsx", ".xlsm", ".xlsb"]);
    for (const field of ["configExtensions", "customExtensions"] as const) {
      config[field].forEach((extension, index) => {
        if (!spreadsheetExtensions.has(extension.toLocaleLowerCase("en"))) return;
        context.addIssue({
          code: z.ZodIssueCode.custom,
          path: [field, index],
          message: `${extension} 只能作为知识语料，不能配置为 RWMod 项目源码扩展`,
        });
      });
    }
  });

export const RuntimeProbeMessageSchema = z.discriminatedUnion("type", [
  z
    .object({
      type: z.literal("handshake"),
      protocolVersion: z.literal("1.1"),
      requestId: z.string().min(1),
      toolkitBuildHash: Sha256Schema,
    })
    .strict(),
  z
    .object({
      type: z.literal("capabilities"),
      protocolVersion: z.literal("1.1"),
      requestId: z.string().min(1),
      checkerBuildHash: Sha256Schema,
      capabilities: z.array(z.string().min(1)),
    })
    .strict(),
  z
    .object({
      type: z.literal("start"),
      requestId: z.string().min(1),
      projectId: z.string().min(1),
      root: RelativePathSchema,
      projectHash: Sha256Schema,
    })
    .strict(),
  z
    .object({
      type: z.literal("progress"),
      requestId: z.string().min(1),
      completed: z.number().int().nonnegative(),
      total: z.number().int().positive().optional(),
      message: z.string().max(1024).optional(),
    })
    .strict(),
  z
    .object({
      type: z.literal("result"),
      requestId: z.string().min(1),
      checkerBuildHash: Sha256Schema,
      projectHash: Sha256Schema,
      diagnostics: z.array(DiagnosticSchema),
    })
    .strict(),
  z
    .object({
      type: z.literal("cancel"),
      requestId: z.string().min(1),
      reason: z.string().min(1).max(1024),
    })
    .strict(),
]);

export type Diagnostic = z.infer<typeof DiagnosticSchema>;
export type SimulatorConfig = z.infer<typeof SimulatorConfigSchema>;
export type ProjectConfig = z.infer<typeof ProjectConfigSchema>;
export type RuntimeProbeMessage = z.infer<typeof RuntimeProbeMessageSchema>;
