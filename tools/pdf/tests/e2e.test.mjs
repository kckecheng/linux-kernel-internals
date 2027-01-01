// Reusability end-to-end tests: run the build entry for a different book root and independently self-check the PDF.

import { test, expect } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, rmSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfig, loadManifest } from '../src/config.mjs';
import { buildAnchorMap } from '../src/headings.mjs';
import { renderBook } from '../src/render.mjs';

// This file lives in tools/pdf/tests/; go up two levels to the tooling directory.
// All paths resolve from there, independent of the cwd used to run bun test.
const toolsPdfDir = dirname(dirname(fileURLToPath(import.meta.url)));
const root = join(toolsPdfDir, 'tests', 'fixtures', 'mini-book');
const out = join(root, 'build', 'mini-e2e.pdf');
const title = 'Mini Book';

/**
 * Independently recompute render results for verify.py instead of trusting printed counts.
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
  expect(r.stdout).toContain('Build complete');
  expect(existsSync(out)).toBe(true);

  // Independent double-check: run verify.py on the real PDF using the unique
  // target count (not the raw annotation count) as the invariant.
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
  expect(verify.stdout).toContain('Self-check passed');
}, 180000);

test('build entry passes self-check with relative --root from outside tools/pdf', () => {
  // Regression test: verify.py runs with tools/pdf as cwd; passing relative paths
  // unchanged would resolve manifest/output in the wrong place and delete a valid PDF.
  const worktreeRoot = dirname(dirname(toolsPdfDir));
  const absOut = join(root, 'build', 'mini-relative.pdf');
  // Derive relative paths from directory relationships so the test survives relocation.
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
  expect(r.stdout).toContain('Self-check passed');
  expect(r.stdout).toContain('Build complete');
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
  expect(text.stdout).not.toContain('Date:');
}, 180000);
