import { test, expect } from 'bun:test';
import { loadConfig, loadManifest } from '../src/config.mjs';

test('loadConfig resolves root from arguments and derives default paths', () => {
  const cfg = loadConfig(['--root', 'tests/fixtures/mini-book', '--title', 'Mini Book']);
  expect(cfg.root).toBe('tests/fixtures/mini-book');
  expect(cfg.manifestPath).toBe('tests/fixtures/mini-book/tools/chapters.json');
  expect(cfg.outPath).toBe('tests/fixtures/mini-book/build/Mini Book.pdf');
  expect(cfg.headed).toBe(false);
});

test('loadConfig accepts --headed and --out overrides', () => {
  const cfg = loadConfig(['--root', '/tmp/x', '--headed', '--out', '/tmp/out.pdf']);
  expect(cfg.headed).toBe(true);
  expect(cfg.outPath).toBe('/tmp/out.pdf');
});

test('loadConfig rejects unknown arguments', () => {
  expect(() => loadConfig(['--bogus'])).toThrow(/Unknown option/);
});

test('loadManifest reads the manifest and preserves order', () => {
  const chapters = loadManifest('tests/fixtures/mini-book/tools/chapters.json');
  expect(chapters.map(c => c.number)).toEqual([1, 2]);
  expect(chapters[0].part).toBe('I — Fixture');
});

test('loadManifest resolves chapter files against root when root is passed', () => {
  // The manifest sits in <root> rather than <root>/tools; chapter files still resolve against --root.
  const manifest = 'tests/fixtures/mini-book/alt-manifest.json';
  const root = 'tests/fixtures/mini-book';
  const chapters = loadManifest(manifest, root);
  expect(chapters.map(c => c.file)).toEqual(['01-first-chapter.md', '02-second-chapter.md']);
  expect(chapters.map(c => c.number)).toEqual([1, 2]);
});

test('loadManifest derives the book root from the manifest path when root is omitted', () => {
  const chapters = loadManifest('tests/fixtures/mini-book/tools/chapters.json');
  expect(chapters.map(c => c.file)).toEqual(['01-first-chapter.md', '02-second-chapter.md']);
});

test('loadConfig reads title, subtitle and covers from <root>/tools/book.json', () => {
  const cfg = loadConfig(['--root', 'tests/fixtures/mini-book']);
  expect(cfg.title).toBe('Mini Book');
  expect(cfg.subtitle).toBe('A Fixture Guide');
  expect(cfg.covers).toBe('Fixture 6.0 (fixture)');
  expect(cfg.outPath).toBe('tests/fixtures/mini-book/build/Mini Book.pdf');
});

test('CLI arguments take precedence over book.json while unspecified fields fall back to it', () => {
  const cfg = loadConfig(['--root', 'tests/fixtures/mini-book', '--title', 'Other', '--covers', 'Other Covers']);
  expect(cfg.title).toBe('Other');
  expect(cfg.covers).toBe('Other Covers');
  expect(cfg.subtitle).toBe('A Fixture Guide');
  expect(cfg.outPath).toBe('tests/fixtures/mini-book/build/Other.pdf');
});

test('book root without book.json falls back to legacy defaults', () => {
  const cfg = loadConfig(['--root', 'no-such-book']);
  expect(cfg.title).toBe('no-such-book');
  expect(cfg.subtitle).toBe(null);
  expect(cfg.covers).toBe(null);
  expect(cfg.outPath).toBe('no-such-book/build/no-such-book.pdf');
});

test('book.json throws on missing or blank required fields and names the file', () => {
  expect(() => loadConfig(['--root', 'tests/fixtures/meta-missing'])).toThrow(/missing required field covers: .*book\.json/);
  expect(() => loadConfig(['--root', 'tests/fixtures/meta-blank'])).toThrow(/missing required field covers: .*book\.json/);
});

test('book.json throws on parse failure and names the file', () => {
  expect(() => loadConfig(['--root', 'tests/fixtures/meta-broken'])).toThrow(/Failed to parse book metadata: .*book\.json/);
});
