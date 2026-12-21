// Mermaid 源码语法检查：从 Markdown 提取 ```mermaid 围栏，用本机 Chrome 里的
// mermaid.parse() 逐块解析。不做任何规范化，保证检查的就是源文件本身。

import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';

const MERMAID_BUNDLE = 'mermaid.min.js';

/**
 * 定位 mermaid 浏览器包。
 * @returns {string} 浏览器包文件路径
 */
export function resolveMermaidBundle() {
  const baseDir = dirname(fileURLToPath(import.meta.url));
  const candidates = [
    join(baseDir, '..', 'node_modules', 'mermaid', 'dist', MERMAID_BUNDLE),
    join(process.cwd(), 'node_modules', 'mermaid', 'dist', MERMAID_BUNDLE),
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  throw new Error(`找不到 mermaid 浏览器包 ${MERMAID_BUNDLE}（已尝试: ${candidates.join('、')}）`);
}

/**
 * 提取 Markdown 中所有 ```mermaid 围栏的源码。
 * @param {string} markdown Markdown 文本
 * @returns {{startLine: number, source: string}[]} 围栏起始行号（1 起）与源码
 */
export function extractMermaidBlocks(markdown) {
  const lines = String(markdown).split(/\r?\n/);
  const blocks = [];
  let fenceLine = -1;
  let isMermaid = false;
  let body = [];
  for (let i = 0; i < lines.length; i += 1) {
    const trimmed = lines[i].trim();
    if (fenceLine === -1) {
      if (trimmed.startsWith('```')) {
        fenceLine = i;
        isMermaid = trimmed.startsWith('```mermaid');
        body = [];
      }
      continue;
    }
    if (trimmed.startsWith('```')) {
      if (isMermaid) {
        blocks.push({ startLine: fenceLine + 1, source: body.join('\n') });
      }
      fenceLine = -1;
      isMermaid = false;
      body = [];
      continue;
    }
    body.push(lines[i]);
  }
  return blocks;
}

/**
 * 用 mermaid.parse() 检查一批围栏源码，返回每个失败的块与错误信息。
 * @param {{startLine: number, source: string}[]} blocks 待检查的围栏块
 * @returns {Promise<{startLine: number, message: string}[]>} 失败列表
 */
export async function parseMermaidBlocks(blocks) {
  if (blocks.length === 0) return [];
  const bundle = resolveMermaidBundle();
  const browser = await chromium.launch({ channel: 'chrome', headless: true });
  const failures = [];
  try {
    const page = await browser.newPage();
    await page.setContent('<!DOCTYPE html><html><head></head><body></body></html>');
    await page.addScriptTag({ path: bundle });
    await page.evaluate(() => {
      mermaid.initialize({ startOnLoad: false, suppressErrorRendering: true });
    });
    for (const block of blocks) {
      const message = await page.evaluate(async source => {
        try {
          await mermaid.parse(source);
          return null;
        } catch (error) {
          return error && error.message ? error.message : String(error);
        }
      }, block.source);
      if (message !== null) {
        failures.push({ startLine: block.startLine, message: String(message).split('\n')[0] });
      }
    }
  } finally {
    await browser.close();
  }
  return failures;
}

/**
 * 检查若干 Markdown 文件中的全部 Mermaid 围栏。
 * @param {string[]} files Markdown 文件路径
 * @returns {Promise<{file: string, startLine: number, message: string}[]>} 失败列表
 */
export async function checkMermaidFiles(files) {
  const failures = [];
  for (const file of files) {
    const { readFileSync } = await import('node:fs');
    const blocks = extractMermaidBlocks(readFileSync(file, 'utf8'));
    for (const failure of await parseMermaidBlocks(blocks)) {
      failures.push({ file, ...failure });
    }
  }
  return failures;
}
