import { readFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import {
  ensureOfficialKnowledgeDatabase,
  type OfficialKnowledgePathOptions,
} from "@rwmod/kb";
import { ProjectConfigSchema } from "@rwmod/schema";
import * as z from "zod/v4";

const ProjectIdSchema = z
  .string()
  .regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/u, "projectId 格式无效");

export const McpConfigSchema = z
  .object({
    schemaVersion: z.literal("1.0.0"),
    knowledgeDatabase: z.string().trim().min(1).max(4096).optional(),
    watcher: z
      .object({
        enabled: z.boolean().default(true),
        debounceMs: z.number().int().min(25).max(10_000).default(150),
      })
      .strict()
      .default({ enabled: true, debounceMs: 150 }),
    projects: z
      .array(
        z
          .object({
            projectId: ProjectIdSchema,
            configPath: z.string().trim().min(1).max(4096),
          })
          .strict(),
      )
      .min(1),
  })
  .strict()
  .superRefine((config, context) => {
    const seen = new Set<string>();
    config.projects.forEach((project, index) => {
      if (seen.has(project.projectId)) {
        context.addIssue({
          code: "custom",
          path: ["projects", index, "projectId"],
          message: `MCP 项目白名单中存在重复 projectId：${project.projectId}`,
        });
      }
      seen.add(project.projectId);
    });
  });

export type McpConfig = z.infer<typeof McpConfigSchema>;

export interface ResolvedMcpProject {
  readonly projectId: string;
  readonly configPath: string;
}

export interface ResolvedMcpConfig {
  readonly schemaVersion: "1.0.0";
  readonly configPath: string;
  readonly knowledgeDatabase: string;
  readonly projects: readonly ResolvedMcpProject[];
  readonly watcher?: {
    readonly enabled: boolean;
    readonly debounceMs: number;
  };
}

export async function loadMcpConfig(
  path: string,
  knowledgeOptions: OfficialKnowledgePathOptions = {},
): Promise<ResolvedMcpConfig> {
  const configPath = resolve(path);
  let input: unknown;
  try {
    input = JSON.parse(await readFile(configPath, "utf8"));
  } catch (error) {
    if (error instanceof SyntaxError) {
      throw new Error(`MCP 配置不是有效 JSON：${configPath}`, { cause: error });
    }
    throw error;
  }
  const directory = dirname(configPath);
  const project = ProjectConfigSchema.safeParse(input);
  if (project.success) {
    return {
      schemaVersion: "1.0.0",
      configPath,
      knowledgeDatabase: await ensureOfficialKnowledgeDatabase({
        ...knowledgeOptions,
        startDirectory: knowledgeOptions.startDirectory ?? directory,
      }),
      projects: [{ projectId: project.data.projectId, configPath }],
      watcher: { enabled: true, debounceMs: 150 },
    };
  }
  const config = McpConfigSchema.parse(input);
  return {
    schemaVersion: config.schemaVersion,
    configPath,
    knowledgeDatabase: config.knowledgeDatabase === undefined
      ? await ensureOfficialKnowledgeDatabase({
          ...knowledgeOptions,
          startDirectory: knowledgeOptions.startDirectory ?? directory,
        })
      : resolve(directory, config.knowledgeDatabase),
    watcher: config.watcher,
    projects: config.projects.map((project) => ({
      projectId: project.projectId,
      configPath: resolve(directory, project.configPath),
    })),
  };
}
