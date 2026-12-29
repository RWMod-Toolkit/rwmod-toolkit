import type { ChangeOperation } from "@rwmod/schema";

export function isProseKey(key: string): boolean {
  return /^(?:display(?:text|description|name)|text|description)(?:_|$)/iu.test(key);
}

export function isUnitReference(lowerKey: string, section: string | undefined): boolean {
  return lowerKey === "unitsspawnedondeath" || /(?:convertto|spawnunits?|produceunits?|builtfrom_\d+_name|oncreatespawnunitof|attachments_addnewunits)$/u.test(lowerKey)
    || (lowerKey === "name" && /^canBuild_/iu.test(section ?? ""));
}

export function unitReferenceToken(raw: string) {
  const trimmed = raw.trimStart();
  const prefix = /^(?:unitref\s+)?(?:(?:CUSTOM|CORE|SHARED):)?/iu.exec(trimmed)?.[0] ?? "";
  const body = trimmed.slice(prefix.length);
  const target = body.split(/[*(]/u, 1)[0]?.trim() ?? "";
  return { target, prefix, offset: raw.length - trimmed.length + prefix.length + body.indexOf(target) };
}

export function splitTopLevelAssignments(value: string, separators = ",", strict = false): readonly string[] {
  const assignments: string[] = [];
  let start = 0;
  const expected: string[] = [];
  let quote: "'" | '"' | undefined;
  let escaped = false;
  for (let index = 0; index < value.length; index += 1) {
    const character = value[index];
    if (escaped) {
      escaped = false;
    } else if (character === "\\") {
      escaped = true;
    } else if (quote !== undefined) {
      if (character === quote) quote = undefined;
    } else if (character === "'" || character === '"') {
      quote = character;
    } else if (character === "(" || character === "[" || character === "{") {
      expected.push(character === "(" ? ")" : character === "[" ? "]" : "}");
    } else if (character === ")" || character === "]" || character === "}") {
      if (expected.pop() !== character && strict) throw new Error("括号不匹配，值内第 " + (index + 1) + " 列");
    } else if (character !== undefined && separators.includes(character) && !expected.length) {
      assignments.push(value.slice(start, index));
      start = index + 1;
    }
  }
  if (strict && (expected.length || escaped || quote)) throw new Error("列表中存在未闭合的括号、转义或引号");
  assignments.push(value.slice(start));
  return assignments;
}

export type ListEdit = Extract<ChangeOperation, { kind: "appendListItem" | "removeListItem" }>;

export function editListValue(source: string, operation: ListEdit, expand?: (value: string) => string): string {
  if (source.includes('"""') || /[\r\n]/u.test(source)) throw new Error("无法安全拆分三引号或多行列表");
  const items = !source || /^NONE$/iu.test(source) ? [] : [...splitTopLevelAssignments(source, ",", true)];
  const actions = operation.key === "alsoTriggerAction" || operation.key === "alsoQueueAction";
  const invalid = (item: string) => !item.trim() || /^(?:NONE|IGNORE)$/iu.test(item.trim()) || item.includes('"""') ||
    (actions && item.includes(","));
  if (items.some(invalid)) throw new Error("列表含空项、保留值或行动名内含逗号，无法安全拆分");
  // 原版按忽略大小写的行动名查找，宏和单位参数仍须按原文核对。
  const identity = (item: string) => actions && !item.includes("{") ? item.toLowerCase() : item;
  const expanded = expand && source.includes("${") ? splitTopLevelAssignments(expand(source), ",", true) : items;
  if (expanded !== items && (expanded.length !== items.length || expanded.some(invalid))) {
    throw new Error("宏展开改变了列表项边界或引入无效项");
  }
  const locate = (token: string, anchor = false) => {
    if (invalid(token) || splitTopLevelAssignments(token, ",", true).length !== 1) {
      throw new Error("需要单个有效列表项：" + token);
    }
    const hits = items.flatMap((item, i) => identity(item.trim()) === identity(token) ? [i] : []);
    if (hits.length > 1 || (anchor && !hits.length)) {
      throw new Error((anchor ? "锚点 " : "列表项 ") + token + (hits.length ? " 重复" : " 缺失") +
        "，候选 " + (items.map((item, i) => (i + 1) + "→" + item.trim()).join("、") || "无"));
    }
    const hit = hits[0];
    if (expand && (expanded !== items || token.includes("${"))) {
      const actual = hit !== undefined ? expanded[hit]!.trim() : token.includes("${") ? expand(token).trim() : token;
      if (invalid(actual) || splitTopLevelAssignments(actual, ",", true).length !== 1) {
        throw new Error("宏展开改变了列表项边界：" + token);
      }
      if (expanded.some((item, i) => i !== hit && identity(item.trim()) === identity(actual))) {
        throw new Error("宏展开后与" + (anchor ? "锚点 " : "列表项 ") + token + " 冲突，请核对原文");
      }
    }
    return hit;
  };
  const current = locate(operation.value);
  if (operation.kind === "removeListItem") {
    if (current === undefined) return source;
    items.splice(current, 1);
    return items.join(",").trim() || "NONE";
  }
  const at = operation.before ? locate(operation.before, true)! : items.length;
  if (current !== undefined) {
    if (current >= at) throw new Error("已有列表项位置冲突，第 " + (current + 1) + " 项必须在第 " + (at + 1) + " 项之前");
    return source;
  }
  const space = (items[at] ?? items.at(-1) ?? "").match(/^\s*/u)![0];
  items.splice(at, 0, space + operation.value);
  return items.join(",");
}
