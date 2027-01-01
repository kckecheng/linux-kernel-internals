// Standalone Mermaid syntax checker:
//   bun tools/pdf/check-mermaid.mjs <chapter.md> [more.md ...]
// Exit code 0 means every fence parses under Mermaid 13; otherwise print each error and exit 1.

import { statSync } from 'node:fs';
import { resolve } from 'node:path';
import { checkMermaidFiles } from './src/mermaid-parse.mjs';

const args = process.argv.slice(2);
if (args.length === 0) {
  console.error('Usage: bun tools/pdf/check-mermaid.mjs <chapter.md> [more.md ...]');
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
  console.error('One or more input files could not be read');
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
