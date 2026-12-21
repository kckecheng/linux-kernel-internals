import { test, expect } from 'bun:test';
import { rewriteLinks } from '../src/links.mjs';

const map = new Map([
  ['01-first-chapter.md', 'ch01'],
  ['01-first-chapter.md#11-target-a-thing', 'h-1-11-target-a-thing'],
  ['02-second-chapter.md', 'ch02'],
]);

test('rewriteLinks 改写文件链接与片段链接', () => {
  const md = 'See [Chapter 1](01-first-chapter.md) and [section](01-first-chapter.md#11-target-a-thing).\n';
  expect(rewriteLinks(md, '02-second-chapter.md', map))
    .toBe('See [Chapter 1](#ch01) and [section](#h-1-11-target-a-thing).\n');
});

test('rewriteLinks 对未知目标抛错并带行号', () => {
  const md = 'Intro\n[bad](99-missing.md)\n';
  expect(() => rewriteLinks(md, '02-second-chapter.md', map))
    .toThrow(/02-second-chapter.md:2/);
});

test('rewriteLinks 保留非 .md 链接', () => {
  const md = '[ext](https://example.com/x.md)\n';
  expect(rewriteLinks(md, '02-second-chapter.md', map)).toBe(md);
});
