// 独立的 Mermaid 语法检查入口：
//   bun tools/pdf/check-mermaid.mjs <chapter.md> [more.md ...]
// 退出码 0 表示全部围栏可被 Mermaid 13 解析；否则逐条打印错误并以 1 退出。

import { statSync } from 'node:fs';
import { resolve } from 'node:path';
import { checkMermaidFiles } from './src/mermaid-parse.mjs';

const args = process.argv.slice(2);
if (args.length === 0) {
  console.error('用法: bun tools/pdf/check-mermaid.mjs <chapter.md> [more.md ...]');
  process.exit(2);
}

const files = args.map(file => resolve(file)).filter(file => {
  try {
    return statSync(file).isFile();
  } catch {
    return false;
  }
});
if (files.length !== args.length) {
  console.error('存在无法读取的输入文件');
  process.exit(2);
}

const failures = await checkMermaidFiles(files);
if (failures.length > 0) {
  for (const failure of failures) {
    console.error(`FAIL ${failure.file}:${failure.startLine}: ${failure.message}`);
  }
  process.exit(1);
}
console.log(`PASS mermaid blocks checked in ${files.length} file(s)`);
