// PDF printing: write rendered HTML to a temp directory and print with local Chrome.
// Wait for Mermaid rendering to finish; abort explicitly on any render error.

import { copyFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { chromium } from 'playwright';

// Mermaid bundle filename copied next to the HTML and referenced relatively.
const MERMAID_BUNDLE = 'mermaid.min.js';
// Maximum wait for Mermaid rendering (ms), with headroom for books with many diagrams.
const MERMAID_TIMEOUT = 120000;

/**
 * Build fixed print options: A4, background graphics, uniform margins, outline and footer.
 * @returns {{format: string, printBackground: boolean, margin: {top: string, bottom: string, left: string, right: string}, outline: boolean, displayHeaderFooter: boolean}}
 */
export function buildPrintOptions() {
  return {
    format: 'A4',
    printBackground: true,
    margin: { top: '18mm', bottom: '18mm', left: '18mm', right: '18mm' },
    outline: true,
    displayHeaderFooter: true,
  };
}

/**
 * Locate the Mermaid bundle: prefer the caller-supplied directory, then bundled node_modules.
 * @param {string|undefined} assetsDir optional assets directory
 * @returns {string} path to the bundle file
 */
function resolveMermaidBundle(assetsDir) {
  const candidates = [];
  if (typeof assetsDir === 'string' && assetsDir.trim() !== '') {
    candidates.push(join(assetsDir, MERMAID_BUNDLE));
  }
  const baseDir = dirname(fileURLToPath(import.meta.url));
  candidates.push(join(baseDir, '..', 'node_modules', 'mermaid', 'dist', MERMAID_BUNDLE));
  candidates.push(join(process.cwd(), 'node_modules', 'mermaid', 'dist', MERMAID_BUNDLE));
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  throw new Error(`Cannot find Mermaid browser bundle ${MERMAID_BUNDLE} (tried: ${candidates.join(', ')})`);
}

/**
 * Inject the relative Mermaid bundle script at the start of <head> so it loads
 * synchronously before the runtime initialization script.
 * @param {string} html rendered HTML
 * @returns {string} HTML with the bundle script injected
 */
function injectMermaidBundle(html) {
  const head = /<head[^>]*>/i.exec(html);
  if (head === null) {
    throw new Error('HTML is missing a <head> tag; cannot inject the Mermaid bundle');
  }
  const end = head.index + head[0].length;
  return `${html.slice(0, end)}\n<script src="${MERMAID_BUNDLE}"></script>${html.slice(end)}`;
}

/**
 * Print HTML to PDF: wait for Mermaid rendering after load, then write the PDF
 * with bookmarks and page numbers.
 * @param {string} html complete rendered HTML
 * @param {import('./config.mjs').BuildConfig} config build configuration
 * @param {string} assetsDir directory holding the Mermaid bundle (optional; defaults to bundled node_modules)
 * @returns {Promise<void>}
 */
export async function printPdf(html, config, assetsDir) {
  const bundle = resolveMermaidBundle(assetsDir);
  const tempDir = mkdtempSync(join(tmpdir(), 'pdf-book-'));
  // Absolute paths have no ".." segments, avoiding Bun/Playwright recursive mkdir EEXIST on Windows.
  const outPath = resolve(config.outPath);

  let browser;
  try {
    const htmlPath = join(tempDir, 'index.html');
    copyFileSync(bundle, join(tempDir, MERMAID_BUNDLE));
    writeFileSync(htmlPath, injectMermaidBundle(html), 'utf8');
    // Check before creating so repeated builds work cleanly.
    const outDir = dirname(outPath);
    if (!existsSync(outDir)) mkdirSync(outDir, { recursive: true });

    browser = await chromium.launch({ channel: 'chrome', headless: !config.headed });
    const page = await browser.newPage();
    await page.goto(pathToFileURL(htmlPath).href, { waitUntil: 'load' });
    await page.waitForFunction(() => {
      const body = document.body;
      return !!body
        && (body.getAttribute('data-mermaid-done') === '1' || body.hasAttribute('data-mermaid-error'));
    }, null, { timeout: MERMAID_TIMEOUT });

    const error = await page.evaluate(() => {
      const body = document.body;
      // Detect failure by attribute presence; an empty value also signals a render error.
      if (!body || !body.hasAttribute('data-mermaid-error')) return null;
      return body.getAttribute('data-mermaid-error') || '';
    });
    if (error !== null) {
      throw new Error(`Mermaid rendering failed: ${error}`);
    }

    await page.pdf({
      ...buildPrintOptions(),
      path: outPath,
      // Chrome writes /Outlines via generateDocumentOutline only for tagged PDFs.
      tagged: true,
      // Clear Chrome's default header (title and date) so only the footerTemplate page numbers remain.
      headerTemplate: '<div></div>',
      footerTemplate:
        '<div style="width:100%;text-align:center;font-size:9px;color:#555;">'
        + 'Page <span class="pageNumber"></span> of <span class="totalPages"></span></div>',
    });
  } finally {
    if (browser) await browser.close();
    rmSync(tempDir, { recursive: true, force: true });
  }
}
