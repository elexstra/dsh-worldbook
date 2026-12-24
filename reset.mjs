/**
 * 清空世界书里的**世界知识**，保留**机制条目**。
 *
 * 换一套设定时不需要改 `bookPath`、也不需要换 uid —— 直接清空，让它按对话重新积累。
 * 机制条目（讲述契约这类）靠 `resetKeep: true` 标记自己，清空时留下；
 * 其余一律删掉，uid 由下一次归纳从 0 重新分配。
 *
 * 用法：
 *   node reset.mjs            # 清空 ./books/main.json
 *   node reset.mjs <某本.json>  # 清空指定文件
 *
 * 写盘走原子替换（先写 .tmp 再 rename），与插件自己的 writeBook 同一套做法。
 */
import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const path = process.argv[2] ?? join(HERE, 'books', 'main.json');

const doc = JSON.parse(readFileSync(path, 'utf8'));
const entries = doc.entries ?? {};
const kept = {};
let dropped = 0;
for (const [key, entry] of Object.entries(entries)) {
  if (entry?.resetKeep === true) kept[key] = entry;
  else dropped += 1;
}
doc.entries = kept;
doc.updatedAt = new Date().toISOString();

const temp = `${path}.tmp`;
writeFileSync(temp, `${JSON.stringify(doc, null, 2)}\n`);
renameSync(temp, path);

console.log(`reset ${path}: kept ${Object.keys(kept).length}, dropped ${dropped}`);
