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

test('rewriteLinks 保留围栏代码块内的链接文本', () => {
  const md = [
    '[ok](02-second-chapter.md)',
    '',
    '```md',
    '[x](99-missing.md)',
    '```',
    '',
    '[ok2](02-second-chapter.md)',
  ].join('\n');
  expect(rewriteLinks(md, '01-first-chapter.md', map)).toBe([
    '[ok](#ch02)',
    '',
    '```md',
    '[x](99-missing.md)',
    '```',
    '',
    '[ok2](#ch02)',
  ].join('\n'));
});

test('rewriteLinks 保留行内代码跨度内的链接文本', () => {
  const md = '真实 [ok](02-second-chapter.md)，示例 `[x](99-missing.md)` 与 ``[y](99-missing.md)`` 不改。\n';
  expect(rewriteLinks(md, '01-first-chapter.md', map)).toBe(
    '真实 [ok](#ch02)，示例 `[x](99-missing.md)` 与 ``[y](99-missing.md)`` 不改。\n',
  );
});
