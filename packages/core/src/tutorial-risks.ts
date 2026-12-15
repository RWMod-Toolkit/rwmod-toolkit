import { parseRwmod } from "@rwmod/parser";
import type { Diagnostic } from "@rwmod/schema";
import { createDiagnostic } from "./diagnostics.js";
import type { EffectiveProperty } from "./types.js";

export const TUTORIAL_RISK_DIAGNOSTIC_CODES = [
  "RWMOD_HIGH_FREQUENCY_LOGIC",
  "RWMOD_DYNAMIC_REPEAT_BOUND",
  "RWMOD_GLOBAL_RANGE_SCAN",
  "RWMOD_FRAGILE_UNIT_STATE_STRING",
] as const;

type RiskProperty = Pick<EffectiveProperty, "section" | "key" | "value" | "sourcePath" | "range">;

export function detectPropertyRiskDiagnostics(
  projectId: string,
  consumerPath: string,
  properties: readonly RiskProperty[],
): readonly Diagnostic[] {
  const diagnostics: Diagnostic[] = [];
  const add = (code: typeof TUTORIAL_RISK_DIAGNOSTIC_CODES[number], property: RiskProperty, message: string): void => {
    diagnostics.push(createDiagnostic({
      projectId, path: property.sourcePath, range: property.range, code, category: "type", severity: "warning", message,
      details: { consumerPath, section: property.section, key: property.key, rawValue: property.value, confidence: "high", autoFix: false },
    }));
  };
  const allowDense = properties.some((property) => property.section === "core" &&
    property.key === "autoTriggerCooldownTime_allowDangerousHighCPU" && /^(?:true|1)$/iu.test(property.value));
  for (const property of properties) {
    const { section, key, value } = property;
    if (section === "core" && (key === "updateUnitMemoryRate" || key === "autoTriggerCooldownTime" && allowDense) &&
        /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?s?$/u.test(value) && Number(value.replace(/s$/u, "")) === 0) {
      const behavior = key === "autoTriggerCooldownTime" ? "自动行动触发后的冷却" : "自动 Memory 更新间隔";
      add("RWMOD_HIGH_FREQUENCY_LOGIC", property, `${behavior}为零，建议核对每 Tick 的执行成本。`);
    }
    if (/^(?:alsoTriggerActionRepeat|repeat)$/iu.test(key) && /(?:\.size|\.length|length\s*\()/iu.test(value) &&
        !/(?:min|max|select|clamp)\s*\(/iu.test(value)) {
      add("RWMOD_DYNAMIC_REPEAT_BOUND", property, "重复次数直接来自动态集合，建议给出显式上界并检查清理路径。");
    }
    if (/(?:withinRange|searchDistance|includeUnitsWithinRange)$/iu.test(key) && /^Infinity$/iu.test(value)) {
      add("RWMOD_GLOBAL_RANGE_SCAN", property, "Infinity 范围会退化为全局单位扫描，成本随世界对象数增长。");
    }
    if (/substring\s*\([^\r\n]*str\s*\([^\r\n]*\)[^\r\n]*\)[^\r\n]*\[dead\]/iu.test(value)) {
      add("RWMOD_FRAGILE_UNIT_STATE_STRING", property, "通过单位显示字符串判断状态依赖非稳定格式，建议使用结构化单位状态。");
    }
  }
  return diagnostics;
}

export function detectTutorialRiskDiagnostics(projectId: string, path: string, source: string): readonly Diagnostic[] {
  const properties = new Map<string, RiskProperty>();
  for (const node of parseRwmod(new TextEncoder().encode(source)).nodes) {
    if (node.kind !== "property") continue;
    const section = node.section ?? "";
    properties.set(`${section}\0${node.key}`, { section, key: node.key, value: node.value, sourcePath: path, range: node.valueRange });
  }
  return detectPropertyRiskDiagnostics(projectId, path, [...properties.values()]);
}
