interface LineDiffHunk {
  readonly oldStartLine: number;
  readonly newStartLine: number;
  readonly removed: readonly string[];
  readonly added: readonly string[];
}

/** 查找保持顺序的相同行，供候选预检输出实际改动。 */
function matchingLines(before: readonly string[], after: readonly string[]): readonly (readonly [number, number])[] {
  const trace: Int32Array[] = [];
  // shortcut: 大面积替换合并为整段；需要精细审查这类文件时，再引入无界线性空间 diff。
  const maxDistance = Math.min(before.length + after.length, 1024);
  for (let distance = 0; distance <= maxDistance; distance++) {
    const previous = trace[distance - 1];
    const current = new Int32Array(2 * distance + 1);
    trace.push(current);
    for (let diagonal = -distance; diagonal <= distance; diagonal += 2) {
      let oldIndex = previous === undefined ? 0
        : diagonal === -distance || (diagonal !== distance && previous[diagonal + distance - 2]! < previous[diagonal + distance]!)
          ? previous[diagonal + distance]! : previous[diagonal + distance - 2]! + 1;
      let newIndex = oldIndex - diagonal;
      while (oldIndex < before.length && newIndex < after.length && before[oldIndex] === after[newIndex]) { oldIndex++; newIndex++; }
      current[diagonal + distance] = oldIndex;
      if (oldIndex < before.length || newIndex < after.length) continue;

      const matches: (readonly [number, number])[] = [];
      for (let step = distance; step > 0; step--) {
        const row = trace[step - 1]!;
        const delta = oldIndex - newIndex;
        const prior = delta === -step || (delta !== step && row[delta + step - 2]! < row[delta + step]!) ? delta + 1 : delta - 1;
        const oldStart = row[prior + step - 1]!;
        const newStart = oldStart - prior;
        while (oldIndex > oldStart && newIndex > newStart) matches.push([--oldIndex, --newIndex]);
        oldIndex = oldStart;
        newIndex = newStart;
      }
      while (oldIndex > 0 && newIndex > 0) matches.push([--oldIndex, --newIndex]);
      return matches.reverse();
    }
  }
  return [];
}

export function lineDiff(before: string, after: string): readonly LineDiffHunk[] {
  const lines = /[^\r\n]*(?:\r\n|\n|\r)|[^\r\n]+$/gu;
  const oldLines = before.match(lines) ?? [];
  const newLines = after.match(lines) ?? [];
  let start = 0;
  while (start < Math.min(oldLines.length, newLines.length) && oldLines[start] === newLines[start]) start++;
  let oldEnd = oldLines.length;
  let newEnd = newLines.length;
  while (oldEnd > start && newEnd > start && oldLines[oldEnd - 1] === newLines[newEnd - 1]) { oldEnd--; newEnd--; }
  if (oldEnd === start && newEnd === start) return [];

  const oldPart = oldLines.slice(start, oldEnd);
  const newPart = newLines.slice(start, newEnd);
  const hunks: LineDiffHunk[] = [];
  let oldIndex = 0;
  let newIndex = 0;
  const matches = oldPart.length === 0 || newPart.length === 0 ? [] : matchingLines(oldPart, newPart);
  for (const [oldNext, newNext] of [...matches, [oldPart.length, newPart.length] as const]) {
    if (oldIndex < oldNext || newIndex < newNext) {
      hunks.push({ oldStartLine: start + oldIndex + 1, newStartLine: start + newIndex + 1, removed: oldPart.slice(oldIndex, oldNext), added: newPart.slice(newIndex, newNext) });
    }
    oldIndex = oldNext + 1;
    newIndex = newNext + 1;
  }
  return hunks;
}
