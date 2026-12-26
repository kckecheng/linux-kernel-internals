// 复用性端到端测试：以不同书稿根目录运行构建入口，并对真实 PDF 独立运行自检。

import { test, expect } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, rmSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfig, loadManifest } from '../src/config.mjs';
import { buildAnchorMap } from '../src/headings.mjs';
import { renderBook } from '../src/render.mjs';

// 测试文件位于 tools/pdf/tests/，向上两级即工具目录；所有路径据此解析，
// 不依赖执行 bun test 时所在的工作目录。
const toolsPdfDir = dirname(dirname(fileURLToPath(import.meta.url)));
const root = join(toolsPdfDir, 'tests', 'fixtures', 'mini-book');
const out = join(root, 'build', 'mini-e2e.pdf');
const title = 'Mini Book';

/**
 * 独立复算渲染结果，供 verify.py 使用，避免直接信任入口打印的计数。
 * @returns {{config: object, manifestPath: string, uniqueTargets: string[], headingCount: number}}
 */
function expected() {
  const config = loadConfig(['--root', root, '--title', title, '--out', out]);
  const chapters = loadManifest(config.manifestPath);
  const read = file => readFileSync(join(config.root, file), 'utf8');
  const anchorMap = buildAnchorMap(chapters, read);
  const result = renderBook(chapters, config, anchorMap, read);
  return {
    config,
    manifestPath: config.manifestPath,
    uniqueTargets: [...new Set([...result.html.matchAll(/href="#([^"]+)"/g)].map(m => m[1]))],
    headingCount: result.headingCount,
  };
}

test('build entry generates a PDF and passes self-check for a different book root', () => {
  rmSync(out, { force: true });

  const r = spawnSync(
    'bun',
    ['run', join(toolsPdfDir, 'build.mjs'), '--root', root, '--title', title, '--out', out],
    { cwd: toolsPdfDir, encoding: 'utf8' },
  );
  if (r.error) throw r.error;
  expect(r.status).toBe(0);
  expect(r.stdout).toContain('构建完成');
  expect(existsSync(out)).toBe(true);

  // 独立复核：入口虽已自检，这里仍对真实 PDF 再跑一次 verify.py，
  // 以唯一目标数（而非原始注释数）为不变式。
  const want = expected();
  const verify = spawnSync(
    'python',
    [
      join(toolsPdfDir, 'verify.py'),
      out,
      want.manifestPath,
      '--expected-links', String(want.uniqueTargets.length),
      '--headings', String(want.headingCount),
    ],
    { cwd: toolsPdfDir, encoding: 'utf8' },
  );
  if (verify.error) throw verify.error;
  expect(verify.status).toBe(0);
  expect(verify.stdout).toContain('自检通过');
}, 180000);

test('build entry passes self-check with relative --root from outside tools/pdf', () => {
  // 复现评审缺陷：verify.py 以 tools/pdf 为 cwd 运行，若入口把相对路径原样传入，
  // 清单与产物路径会被解析到错误位置，自检失败并误删有效 PDF。
  const worktreeRoot = dirname(dirname(toolsPdfDir));
  const absOut = join(root, 'build', 'mini-relative.pdf');
  // 相对路径由目录关系推导，工具目录整体复制到别处时测试仍成立。
  const relRoot = relative(worktreeRoot, root);
  const relOut = relative(worktreeRoot, absOut);
  rmSync(absOut, { force: true });

  const r = spawnSync(
    'bun',
    ['run', join(toolsPdfDir, 'build.mjs'), '--root', relRoot, '--title', 'Mini Relative', '--out', relOut],
    { cwd: worktreeRoot, encoding: 'utf8' },
  );
  if (r.error) throw r.error;
  expect(r.status).toBe(0);
  expect(r.stdout).toContain('自检通过');
  expect(r.stdout).toContain('构建完成');
  expect(existsSync(absOut)).toBe(true);
}, 180000);

test('build with only --root outputs <title>.pdf with title, subtitle and Covers line on the cover', () => {
  const defaultOut = join(root, 'build', 'Mini Book.pdf');
  rmSync(defaultOut, { force: true });

  const r = spawnSync(
    'bun',
    ['run', join(toolsPdfDir, 'build.mjs'), '--root', root],
    { cwd: toolsPdfDir, encoding: 'utf8' },
  );
  if (r.error) throw r.error;
  expect(r.status).toBe(0);
  expect(existsSync(defaultOut)).toBe(true);

  const text = spawnSync(
    'python',
    ['-c', 'import sys, pymupdf; print(pymupdf.open(sys.argv[1])[0].get_text())', defaultOut],
    { encoding: 'utf8' },
  );
  expect(text.status).toBe(0);
  expect(text.stdout).toContain('Mini Book');
  expect(text.stdout).toContain('A Fixture Guide');
  expect(text.stdout).toContain('Covers Fixture 6.0 (fixture)');
  expect(text.stdout).not.toContain('日期');
}, 180000);
