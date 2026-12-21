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
