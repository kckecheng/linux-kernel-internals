import { test, expect } from 'bun:test';
import { loadConfig, loadManifest } from '../src/config.mjs';

test('loadConfig 从参数解析根目录并推导默认路径', () => {
  const cfg = loadConfig(['--root', 'tests/fixtures/mini-book', '--title', 'Mini Book']);
  expect(cfg.root).toBe('tests/fixtures/mini-book');
  expect(cfg.manifestPath).toBe('tests/fixtures/mini-book/tools/chapters.json');
  expect(cfg.outPath).toBe('tests/fixtures/mini-book/build/Mini Book.pdf');
  expect(cfg.headed).toBe(false);
});

test('loadConfig 接受 --headed 与 --out 覆盖', () => {
  const cfg = loadConfig(['--root', '/tmp/x', '--headed', '--out', '/tmp/out.pdf']);
  expect(cfg.headed).toBe(true);
  expect(cfg.outPath).toBe('/tmp/out.pdf');
});

test('loadConfig 拒绝未知参数', () => {
  expect(() => loadConfig(['--bogus'])).toThrow(/未知参数/);
});

test('loadManifest 读取清单并保持顺序', () => {
  const chapters = loadManifest('tests/fixtures/mini-book/tools/chapters.json');
  expect(chapters.map(c => c.number)).toEqual([1, 2]);
  expect(chapters[0].part).toBe('I — Fixture');
});

test('loadManifest 传入 root 时按 root 解析章节文件（清单可位于任意目录）', () => {
  // 清单在 <root> 根目录而非 <root>/tools 下；章节文件仍须相对 --root 解析。
  const manifest = 'tests/fixtures/mini-book/alt-manifest.json';
  const root = 'tests/fixtures/mini-book';
  const chapters = loadManifest(manifest, root);
  expect(chapters.map(c => c.file)).toEqual(['01-first-chapter.md', '02-second-chapter.md']);
  expect(chapters.map(c => c.number)).toEqual([1, 2]);
});

test('loadManifest 不传 root 时仍从清单路径推导书稿根目录', () => {
  const chapters = loadManifest('tests/fixtures/mini-book/tools/chapters.json');
  expect(chapters.map(c => c.file)).toEqual(['01-first-chapter.md', '02-second-chapter.md']);
});
