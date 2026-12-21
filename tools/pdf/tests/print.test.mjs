import { test, expect } from 'bun:test';
import { buildPrintOptions } from '../src/print.mjs';

test('buildPrintOptions 使用 A4、背景图形与页边距', () => {
  const opts = buildPrintOptions();
  expect(opts.format).toBe('A4');
  expect(opts.printBackground).toBe(true);
  expect(opts.margin).toEqual({ top: '18mm', bottom: '18mm', left: '18mm', right: '18mm' });
});

test('buildPrintOptions 启用标题书签大纲与页脚', () => {
  const opts = buildPrintOptions();
  expect(opts.outline).toBe(true);
  expect(opts.displayHeaderFooter).toBe(true);
});
