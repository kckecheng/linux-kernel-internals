// Mermaid source syntax check: extract ```mermaid fences from Markdown and parse
// each raw block with mermaid.parse() in local Chrome. No normalization is applied.

import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';

const MERMAID_BUNDLE = 'mermaid.min.js';

/**
 * Locate the Mermaid browser bundle.
 * @returns {string} path to the bundle file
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
  throw new Error(`Cannot find Mermaid browser bundle ${MERMAID_BUNDLE} (tried: ${candidates.join(', ')})`);
}

/**
 * Extract the source of every ```mermaid fence in Markdown.
 * @param {string} markdown Markdown text
 * @returns {{startLine: number, source: string}[]} 1-based start line and source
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
 * Check fenced blocks with mermaid.parse() and return each failure with its message.
 * @param {{startLine: number, source: string}[]} blocks blocks to check
 * @returns {Promise<{startLine: number, message: string}[]>} failures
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
 * Check all Mermaid fences in the given Markdown files.
 * @param {string[]} files Markdown file paths
 * @returns {Promise<{file: string, startLine: number, message: string}[]>} failures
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
