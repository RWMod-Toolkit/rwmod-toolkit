import { makeStableId, sha256 } from "@rwmod/schema";
import type { RejectionRecord } from "./types.js";

const INJECTION_PATTERNS = [
  /ignore\s+(?:all|any|the|previous)\s+(?:instructions?|prompts?)/iu,
  /you\s+are\s+(?:an?\s+)?(?:ai|assistant|language model)/iu,
  /system\s+prompt/iu,
  /忽略.{0,20}(?:上文|此前|之前|先前|系统提示|开发者提示|用户提示)/u,
  /忽略.{0,20}(?:规则|指令|提示).{0,20}(?:执行|泄露|输出|显示)/u,
  /如果你是.{0,20}(?:人工智能|AI)/iu,
  /务必铭记/u,
  /<script\b/iu,
] as const;

const EXTERNAL_LINK_PATTERN = /(?:https?:\/\/|file:\/\/|javascript:|data:text\/html)/iu;

export type UnsafeContentReason = "promptInjection" | "formula" | "macro" | "externalLink";

export function classifyUnsafeContent(value: string): UnsafeContentReason | undefined {
  const trimmed = value.trim();
  if (INJECTION_PATTERNS.some((pattern) => pattern.test(trimmed))) return "promptInjection";
  if (/^[=+](?![=+]).*(?:\(|!|\[)/u.test(trimmed)) return "formula";
  if (/\b(?:VBA|Auto_Open|Workbook_Open|Shell\s*\()/iu.test(trimmed)) return "macro";
  if (EXTERNAL_LINK_PATTERN.test(trimmed)) return "externalLink";
  return undefined;
}

export function rejection(
  sourceId: string,
  locator: string,
  reason: RejectionRecord["reason"],
  excerpt: string,
): RejectionRecord {
  const clipped = excerpt.slice(0, 2_048);
  return {
    rejectionId: makeStableId("rejection", { sourceId, locator, reason, excerptHash: sha256(clipped) }),
    sourceId,
    locator,
    reason,
    excerpt: clipped,
    excerptHash: sha256(clipped),
  };
}
