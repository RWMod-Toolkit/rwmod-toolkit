export function splitTopLevelAssignments(value: string, separators = ","): readonly string[] {
  const assignments: string[] = [];
  let start = 0;
  let parentheses = 0;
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
    } else if (character === "(" || character === "[") {
      parentheses += 1;
    } else if (character === ")" || character === "]") {
      parentheses = Math.max(0, parentheses - 1);
    } else if (character !== undefined && separators.includes(character) && parentheses === 0) {
      assignments.push(value.slice(start, index));
      start = index + 1;
    }
  }
  assignments.push(value.slice(start));
  return assignments;
}
