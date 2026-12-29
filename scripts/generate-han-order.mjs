// ICU4X 精简的根排序表采用码点顺序。升级前由内核维护者比对旧项目哈希和引用分页。
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";

assert.equal(process.versions.icu, "77.1", "请使用提供历史排序规则的 ICU 77.1");
const han = [];
for (let cp = 0x3400; cp <= 0x323af; cp++) {
  const ch = String.fromCodePoint(cp);
  if (/\p{Unified_Ideograph}/u.test(ch) && ch.normalize("NFKC") === ch && !(cp >= 0xf900 && cp <= 0xfaff)) han.push(ch);
}
assert.equal(han.length, 97668);
han.sort(new Intl.Collator("en").compare);
const ranges = [];
for (let i = 0; i < han.length; i++) {
  const first = i;
  while (i + 1 < han.length && han[i + 1].codePointAt(0) === han[i].codePointAt(0) + 1) i++;
  ranges.push(i - first < 2 ? han.slice(first, i + 1).join("") : han[first] + "-" + han[i]);
}
writeFileSync(new URL("../crates/rwmod-schema/src/han-order.txt", import.meta.url),
  ranges.map((run, i) => (i && i % 40 === 0 ? "\n" : "") + run).join("") + "\n");
