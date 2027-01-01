// verify.py 自检不变式：以唯一命名目标比对，而非原始链接注释数。

import { test, expect, beforeAll } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfig, loadManifest } from '../src/config.mjs';
import { buildAnchorMap } from '../src/headings.mjs';
import { renderBook } from '../src/render.mjs';

const toolsPdfDir = dirname(dirname(fileURLToPath(import.meta.url)));
const root = join(toolsPdfDir, 'tests', 'fixtures', 'mini-book');
const out = join(root, 'build', 'mini-verify.pdf');
const targetsFile = join(tmpdir(), 'pdf-book-expected-targets.json');

let uniqueCount = 0;
let rawCount = 0;
let manifestPath = '';

beforeAll(() => {
  const build = spawnSync(
    'bun',
    ['run', join(toolsPdfDir, 'build.mjs'), '--root', root, '--title', 'Mini Verify', '--out', out],
    { cwd: toolsPdfDir, encoding: 'utf8' },
  );
  if (build.error) throw build.error;
  expect(build.status).toBe(0);

  const config = loadConfig(['--root', root, '--title', 'Mini Verify', '--out', out]);
  const chapters = loadManifest(config.manifestPath);
  const read = file => readFileSync(join(config.root, file), 'utf8');
  const result = renderBook(chapters, config, buildAnchorMap(chapters, read), read);
  // 独立提取 HTML 中 href="#..." 的唯一目标名，避免依赖被测实现。
  const targets = [...new Set(
    [...result.html.matchAll(/href="#([^"]+)"/g)].map(match => match[1]),
  )];
  uniqueCount = targets.length;
  rawCount = result.internalLinkCount;
  manifestPath = config.manifestPath;
  writeFileSync(targetsFile, JSON.stringify(targets), 'utf8');
  expect(uniqueCount).toBeLessThan(rawCount);
}, 180000);

/**
 * @param {string[]} extra 附加参数
 * @returns {{status: number|null, stdout: string, stderr: string}}
 */
function runVerify(extra) {
  const r = spawnSync('python', [join(toolsPdfDir, 'verify.py'), out, manifestPath, ...extra], {
    cwd: toolsPdfDir,
    encoding: 'utf8',
  });
  if (r.error) throw r.error;
  return { status: r.status, stdout: r.stdout, stderr: r.stderr };
}

test('verify.py passes self-check with the unique target count', () => {
  const r = runVerify(['--expected-links', String(uniqueCount), '--headings', '4']);
  expect(r.status).toBe(0);
  expect(r.stdout).toContain('自检通过');
});

test('verify.py rejects the raw annotation count as an invariant', () => {
  const r = runVerify(['--expected-links', String(rawCount), '--headings', '4']);
  expect(r.status).toBe(1);
  expect(r.stderr).toContain('唯一目标数不符');
});

test('verify.py passes when the explicit target set matches', () => {
  const r = runVerify([
    '--expected-links', String(uniqueCount),
    '--expected-targets', targetsFile,
    '--headings', '4',
  ]);
  expect(r.status).toBe(0);
  expect(r.stdout).toContain('自检通过');
});

test('verify.py accepts an explicit target set without --expected-links', () => {
  const r = runVerify(['--expected-targets', targetsFile, '--headings', '4']);
  expect(r.status).toBe(0);
  expect(r.stdout).toContain('自检通过');
});

test('verify.py rejects an explicit target set whose size contradicts --expected-links', () => {
  const r = runVerify([
    '--expected-links', String(uniqueCount + 1),
    '--expected-targets', targetsFile,
    '--headings', '4',
  ]);
  expect(r.status).toBe(1);
  expect(r.stderr).toContain('期望目标数与 --expected-links 不符');
});

test('verify.py fails when the explicit target set differs from the PDF', () => {
  writeFileSync(targetsFile, JSON.stringify(['ch01', 'not-a-real-anchor']), 'utf8');
  const r = runVerify([
    '--expected-links', '2',
    '--expected-targets', targetsFile,
    '--headings', '4',
  ]);
  expect(r.status).toBe(1);
  expect(r.stderr).toContain('目标集合不符');
});
