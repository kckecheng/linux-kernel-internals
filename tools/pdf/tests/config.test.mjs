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

test('loadConfig 从 <root>/tools/book.json 读取书名、副标题与基线', () => {
  const cfg = loadConfig(['--root', 'tests/fixtures/mini-book']);
  expect(cfg.title).toBe('Mini Book');
  expect(cfg.subtitle).toBe('A Fixture Guide');
  expect(cfg.covers).toBe('Fixture 6.0 (fixture)');
  expect(cfg.outPath).toBe('tests/fixtures/mini-book/build/Mini Book.pdf');
});

test('命令行参数优先于 book.json，未覆盖字段仍取 book.json', () => {
  const cfg = loadConfig(['--root', 'tests/fixtures/mini-book', '--title', 'Other', '--covers', 'Other Covers']);
  expect(cfg.title).toBe('Other');
  expect(cfg.covers).toBe('Other Covers');
  expect(cfg.subtitle).toBe('A Fixture Guide');
  expect(cfg.outPath).toBe('tests/fixtures/mini-book/build/Other.pdf');
});

test('没有 book.json 的书稿根目录退回旧默认值', () => {
  const cfg = loadConfig(['--root', 'no-such-book']);
  expect(cfg.title).toBe('no-such-book');
  expect(cfg.subtitle).toBe(null);
  expect(cfg.covers).toBe(null);
  expect(cfg.outPath).toBe('no-such-book/build/no-such-book.pdf');
});

test('book.json 缺少必填字段或为空值时抛错并指明文件', () => {
  expect(() => loadConfig(['--root', 'tests/fixtures/meta-missing'])).toThrow(/缺少必填字段 covers: .*book\.json/);
  expect(() => loadConfig(['--root', 'tests/fixtures/meta-blank'])).toThrow(/缺少必填字段 covers: .*book\.json/);
});

test('book.json 解析失败时抛错并指明文件', () => {
  expect(() => loadConfig(['--root', 'tests/fixtures/meta-broken'])).toThrow(/书籍元数据解析失败: .*book\.json/);
});
