import { test, expect } from 'bun:test';
import { buildPrintOptions } from '../src/print.mjs';

test('buildPrintOptions uses A4, background graphics and margins', () => {
  const opts = buildPrintOptions();
  expect(opts.format).toBe('A4');
  expect(opts.printBackground).toBe(true);
  expect(opts.margin).toEqual({ top: '18mm', bottom: '18mm', left: '18mm', right: '18mm' });
});

test('buildPrintOptions enables the outline and page footer', () => {
  const opts = buildPrintOptions();
  expect(opts.outline).toBe(true);
  expect(opts.displayHeaderFooter).toBe(true);
});
