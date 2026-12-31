import { z } from "zod";
import { JsonValueSchema, RelativePathSchema, SchemaVersionSchema, Sha256Schema } from "./common.js";
import { DiagnosticSchema } from "./project.js";

const SingleLineTextSchema = z.string().min(1).regex(/^[^\0\r\n]+$/u);
const SectionNameSchema = z.string().trim().min(1).regex(/^[^\0\r\n[\]]+$/u).refine(name => !name.includes('"""'), "节名不能包含三引号");
const PropertyKeySchema = z.string().trim().min(1).regex(/^(?![#;"])[^\0\r\n[\]:=]+$/u).refine(key => !key.includes('"""'), "属性键不能包含三引号");
const ListItemSchema = z.string().trim().min(1).regex(/^[^\0\r\n]+$/u);
const ListSelectorSchema = z.object({
  path: RelativePathSchema,
  section: SectionNameSchema,
  key: z.enum(["alsoTriggerAction", "alsoQueueAction", "spawnUnits", "produceUnits"]),
  sectionOccurrence: z.number().int().positive().optional(),
  occurrence: z.number().int().positive().optional(),
  overrideInherited: z.boolean().optional(),
  value: ListItemSchema,
}).strict();
const TemplatePathSchema = RelativePathSchema.refine((value) => value.toLocaleLowerCase("en").endsWith(".template"), "模板路径必须以 .template 结尾");
const TemplateContentSchema = z
  .string()
  .min(1)
  .refine((value) => !value.includes("\0"), "模板内容不能包含空字符");
const PlanArtifactPathSchema = RelativePathSchema.refine((value) => {
  const parts = value.replaceAll("\\", "/").split("/");
  return parts.length >= 5 && parts[0] === ".rwmod" && parts[1] === "plans" &&
    (parts[2]?.length ?? 0) > 0 && parts[3] === "assets" &&
    parts.slice(4).every((part) => part.length > 0 && part !== ".");
}, "产物必须位于 .rwmod/plans/<planId>/assets/ 下");
const MimeTypeSchema = z
  .string()
  .min(1)
  .max(256)
  .regex(/^[^\0\r\n]+$/u, "MIME 类型不能包含控制换行或空字符");
const ArtifactBytesSchema = z.number().int().nonnegative().max(256 * 1024 * 1024);

export const ConfigCandidateSchema = z.object({
  path: RelativePathSchema,
  expectedHash: Sha256Schema.nullable(),
  content: z.string().refine((value) => !value.includes("\0"), "源码不能包含空字符").nullable(),
}).strict();

export const ChangeOperationSchema = z.discriminatedUnion("kind", [
  ConfigCandidateSchema.extend({ kind: z.literal("replaceConfigFile") }),
  z
    .object({
      kind: z.literal("createUnit"),
      path: RelativePathSchema,
      unitName: SingleLineTextSchema.refine(name => name.trim().length > 0 && !name.includes('"""'), "单位名无效"),
      templatePath: RelativePathSchema.optional(),
      properties: z.record(z.string()),
    })
    .strict(),
  z
    .object({
      kind: z.literal("writeTemplate"),
      path: TemplatePathSchema,
      content: TemplateContentSchema,
    })
    .strict(),
  z
    .object({
      kind: z.literal("deleteConfigFile"),
      path: RelativePathSchema,
      expectedHash: Sha256Schema,
    })
    .strict(),
  z
    .object({
      kind: z.literal("inlineDirectoryTemplate"),
      path: TemplatePathSchema,
      expectedHash: Sha256Schema,
    })
    .strict(),
  z
    .object({
      kind: z.literal("setProperty"),
      path: RelativePathSchema,
      section: SectionNameSchema,
      key: PropertyKeySchema,
      value: z.string().refine(value => {
        const quotes = value.match(/"""/gu)?.length ?? 0;
        return !value.includes("\0") && quotes % 2 === 0 && (!/[\r\n]/u.test(value) ||
          (quotes === 2 && value.startsWith('"""') && value.endsWith('"""')));
      }, "值不能含空字符，三引号必须成对，多行值必须使用原版三引号语法"),
      sectionOccurrence: z.number().int().positive().optional(),
      occurrence: z.number().int().positive().default(1),
    })
    .strict(),
  z
    .object({
      kind: z.literal("removeProperty"),
      path: RelativePathSchema,
      section: SectionNameSchema,
      key: PropertyKeySchema,
      sectionOccurrence: z.number().int().positive().optional(),
      occurrence: z.number().int().positive().default(1),
    })
    .strict(),
  z
    .object({
      kind: z.literal("removeEmptySection"),
      path: RelativePathSchema,
      section: SectionNameSchema,
    })
    .strict(),
  z.object({
    kind: z.literal("removeSection"),
    path: RelativePathSchema,
    section: SectionNameSchema,
    sectionOccurrence: z.number().int().positive().optional(),
    comments: z.enum(["keep", "remove"]),
  }).strict(),
  z
    .object({
      kind: z.literal("createSection"),
      path: RelativePathSchema,
      section: SectionNameSchema,
      before: SectionNameSchema.optional(),
      sectionOccurrence: z.number().int().positive().optional(),
      properties: z.array(z.object({
        key: PropertyKeySchema,
        value: z.string().regex(/^[^\0\r\n]*$/u).refine(value => !value.includes('"""'), "请用 setProperty 写三引号值"),
      }).strict()).min(1).optional(),
    })
    .strict(),
  ListSelectorSchema.extend({ kind: z.literal("appendListItem"), before: ListItemSchema.optional() }),
  ListSelectorSchema.extend({ kind: z.literal("removeListItem") }),
  z
    .object({
      kind: z.literal("renameSection"),
      path: RelativePathSchema,
      section: SectionNameSchema,
      newSection: SectionNameSchema,
      sectionOccurrence: z.number().int().positive().optional(),
    })
    .strict(),
  z
    .object({
      kind: z.literal("alignBuildingFootprint"),
      path: RelativePathSchema,
    })
    .strict(),
  z
    .object({
      kind: z.literal("removeInvalidLine"),
      path: RelativePathSchema,
      line: z.number().int().positive(),
      expectedText: SingleLineTextSchema,
    })
    .strict(),
  z
    .object({
      kind: z.literal("addPackingExclude"),
      pattern: SingleLineTextSchema,
    })
    .strict(),
  z
    .object({
      kind: z.literal("enableWritePermission"),
    })
    .strict(),
  z
    .object({
      kind: z.literal("extractSections"),
      path: RelativePathSchema,
      targetPath: RelativePathSchema,
      ownerPath: RelativePathSchema.optional(),
      sections: z.array(z.string().min(1)).min(1),
      headerComment: SingleLineTextSchema.optional(),
    })
    .strict(),
  z
    .object({
      kind: z.literal("insertComment"),
      path: RelativePathSchema,
      beforeText: SingleLineTextSchema,
      comment: SingleLineTextSchema,
      occurrence: z.number().int().positive().default(1),
    })
    .strict(),
  z
    .object({
      kind: z.literal("renameEntity"),
      entity: z.enum(["unit", "turret", "projectile", "action", "effect", "animation", "attachment", "memory"]),
      oldName: z.string().min(1),
      path: RelativePathSchema.optional(),
      symbolId: z.string().min(1).optional(),
      newName: z.string().min(1),
      updateReferences: z.boolean().default(true),
    })
    .strict(),
  z
    .object({
      kind: z.literal("updateReferences"),
      referenceType: z.string().min(1),
      oldTarget: z.string().min(1),
      newTarget: z.string().min(1),
      paths: z.array(RelativePathSchema).default([]),
    })
    .strict(),
  z
    .object({
      kind: z.literal("moveAsset"),
      from: RelativePathSchema,
      to: RelativePathSchema,
      updateReferences: z.boolean().default(true),
    })
    .strict(),
  z
    .object({
      kind: z.literal("replaceAsset"),
      target: RelativePathSchema,
      artifact: PlanArtifactPathSchema,
      expectedHash: Sha256Schema.nullable(),
      artifactHash: Sha256Schema,
      bytes: ArtifactBytesSchema,
      mime: MimeTypeSchema,
      overwrite: z.boolean(),
      recipe: z.record(JsonValueSchema).optional(),
    })
    .strict(),
  z
    .object({
      kind: z.literal("moveConfigFile"),
      from: RelativePathSchema,
      to: RelativePathSchema,
      expectedHash: Sha256Schema,
      updateReferences: z.boolean().default(true),
    })
    .strict(),
  z
    .object({
      kind: z.literal("migrateVersion"),
      fromVersion: z.string().min(1),
      toVersion: z.string().min(1),
      toChannel: z.enum(["stable", "legacy", "beta"]).optional(),
      rules: z.array(z.string().min(1)),
    })
    .strict(),
]);

export const ChangePlanSchema = z
  .object({
    schemaVersion: SchemaVersionSchema,
    planId: z.string().min(1).max(256),
    projectId: z.string().min(1).max(256),
    baseProjectHash: Sha256Schema,
    planHash: Sha256Schema,
    createdAt: z.string().datetime({ offset: true }),
    intent: z.string().min(1),
    operations: z.array(ChangeOperationSchema).min(1),
    baselineDiagnostics: z.array(DiagnosticSchema).default([]),
    metadata: z.record(JsonValueSchema).default({}),
  })
  .strict();

export type ChangeOperation = z.infer<typeof ChangeOperationSchema>;
export type ChangePlan = z.infer<typeof ChangePlanSchema>;
