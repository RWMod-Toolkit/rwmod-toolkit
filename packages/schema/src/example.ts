import { z } from "zod";
import { RelativePathSchema } from "./common.js";
import { SimulatorModIdSchema } from "./project.js";

export const RWMOD_EXAMPLE_CATALOG_VERSION = "2.0" as const;
export const RwmodTutorialWarningCodeSchema = z.enum([
  "RWMOD_HIGH_FREQUENCY_LOGIC",
  "RWMOD_DYNAMIC_REPEAT_BOUND",
  "RWMOD_GLOBAL_RANGE_SCAN",
  "RWMOD_FRAGILE_UNIT_STATE_STRING",
]);

const id = z.string().regex(/^[a-z0-9][a-z0-9-]{0,127}$/u);
const tags = z.array(id).min(1).max(64);
const text = z.string().trim().min(1).max(512);

export const RwmodExampleCatalogSchema = z.object({
  schemaVersion: z.literal(RWMOD_EXAMPLE_CATALOG_VERSION),
  catalogId: z.literal("rwmod-agent-examples"),
  projects: z.array(z.object({
    id: SimulatorModIdSchema,
    path: RelativePathSchema,
    configPath: RelativePathSchema,
    kind: z.enum(["existing", "host"]),
    version: text,
    entryUnits: z.array(text).min(1),
    scenarios: z.array(RelativePathSchema).min(1),
  }).strict()).min(1),
  lessons: z.array(z.object({
    id,
    projectId: SimulatorModIdSchema,
    title: text,
    riskCodes: z.array(RwmodTutorialWarningCodeSchema),
    samplePath: RelativePathSchema,
    sampleType: z.enum(["unit", "fragment"]),
    resourceSlots: z.array(z.string().regex(/^[a-z0-9-]+\.(?:png|jpg|ogg|wav|webp|template)$/iu)).max(128),
    concepts: tags,
    intentTags: tags,
    mechanism: text,
    check: text,
    relatedExamples: tags,
    relatedRecipes: tags,
  }).strict()).min(1),
}).strict().superRefine(({ projects, lessons }, ctx) => {
  const kinds = new Map(projects.map(p => [p.id, p.kind]));
  if (kinds.size !== projects.length || new Set(lessons.map(l => l.id)).size !== lessons.length)
    ctx.addIssue({code:"custom",message:"项目或机制标识重复"});
  for (const [i, lesson] of lessons.entries()) {
    const base = "examples/" + lesson.projectId + "/samples/" + lesson.id;
    if (lesson.samplePath !== base + ".ini" && lesson.samplePath !== base + ".template")
      ctx.addIssue({code:"custom",path:["lessons",i,"samplePath"],message:"样例文件必须按机制标识命名"});
    if (kinds.get(lesson.projectId) !== "host" || lesson.relatedExamples.some(p => kinds.get(p) !== "existing"))
      ctx.addIssue({code:"custom",path:["lessons",i],message:"宿主或独立示例引用错误"});
  }
});

export type RwmodExampleCatalog = z.infer<typeof RwmodExampleCatalogSchema>;
