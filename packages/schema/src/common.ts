import { createHash } from "node:crypto";
import { z } from "zod";

export const SCHEMA_VERSION = "1.0.0" as const;

export const SchemaVersionSchema = z.literal(SCHEMA_VERSION);

export const Sha256Schema = z
  .string()
  .regex(/^[a-f0-9]{64}$/u, "必须是小写 SHA-256 十六进制字符串");

export const RelativePathSchema = z
  .string()
  .min(1)
  .max(4096)
  .refine((value) => !value.includes("\0"), "路径不能包含空字符")
  .refine((value) => !/^(?:[a-zA-Z]:[\\/]|[\\/]{1,2})/u.test(value), "必须使用相对路径")
  .refine(
    (value) => !value.replaceAll("\\", "/").split("/").includes(".."),
    "路径不能包含上级目录片段",
  );

export const ByteRangeSchema = z
  .object({
    startByte: z.number().int().nonnegative(),
    endByte: z.number().int().nonnegative(),
    startLine: z.number().int().positive().optional(),
    startColumn: z.number().int().nonnegative().optional(),
    endLine: z.number().int().positive().optional(),
    endColumn: z.number().int().nonnegative().optional(),
  })
  .strict()
  .refine((range) => range.endByte >= range.startByte, "结束字节不能早于开始字节");

export const JsonPrimitiveSchema = z.union([z.string(), z.number(), z.boolean(), z.null()]);

export type JsonValue =
  | string
  | number
  | boolean
  | null
  | JsonValue[]
  | { readonly [key: string]: JsonValue };

export const JsonValueSchema: z.ZodType<JsonValue> = z.lazy(() =>
  z.union([JsonPrimitiveSchema, z.array(JsonValueSchema), z.record(JsonValueSchema)]),
);

export function canonicalJson(value: JsonValue): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }

  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJson(item)).join(",")}]`;
  }

  const entries = Object.entries(value).sort(([left], [right]) => left.localeCompare(right, "en"));
  return `{${entries
    .map(([key, item]) => `${JSON.stringify(key)}:${canonicalJson(item)}`)
    .join(",")}}`;
}

export function sha256(value: string | Uint8Array): string {
  return createHash("sha256").update(value).digest("hex");
}

export function makeStableId(namespace: string, naturalKey: JsonValue): string {
  const digest = sha256(`${namespace}\0${canonicalJson(naturalKey)}`).slice(0, 24);
  return `${namespace}:${digest}`;
}
