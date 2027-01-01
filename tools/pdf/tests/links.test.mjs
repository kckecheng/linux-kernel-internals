import { test, expect } from 'bun:test';
import { rewriteLinks } from '../src/links.mjs';

const map = new Map([
  ['01-first-chapter.md', 'ch01'],
  ['01-first-chapter.md#11-target-a-thing', 'h-1-11-target-a-thing'],
  ['02-second-chapter.md', 'ch02'],
]);

test('rewriteLinks rewrites file links and fragment links', () => {
  const md = 'See [Chapter 1](01-first-chapter.md) and [section](01-first-chapter.md#11-target-a-thing).\n';
  expect(rewriteLinks(md, '02-second-chapter.md', map))
    .toBe('See [Chapter 1](#ch01) and [section](#h-1-11-target-a-thing).\n');
});

test('rewriteLinks throws on an unknown target with a line number', () => {
  const md = 'Intro\n[bad](99-missing.md)\n';
  expect(() => rewriteLinks(md, '02-second-chapter.md', map))
    .toThrow(/02-second-chapter.md:2/);
});

test('rewriteLinks preserves non-.md links', () => {
  const md = '[ext](https://example.com/x.md)\n';
  expect(rewriteLinks(md, '02-second-chapter.md', map)).toBe(md);
});

test('rewriteLinks preserves link text inside fenced code blocks', () => {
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

test('rewriteLinks preserves link text inside inline code spans', () => {
  const md = 'Real [ok](02-second-chapter.md), sample `[x](99-missing.md)` and ``[y](99-missing.md)`` unchanged.\n';
  expect(rewriteLinks(md, '01-first-chapter.md', map)).toBe(
    'Real [ok](#ch02), sample `[x](99-missing.md)` and ``[y](99-missing.md)`` unchanged.\n',
  );
});
