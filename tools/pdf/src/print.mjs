// PDF 打印：把渲染后的 HTML 写入临时目录，用本机 Chrome 打印为 PDF。
// 等待 Mermaid 渲染完成后再落盘，任何渲染错误都显式中止。

import { copyFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { chromium } from 'playwright';

// 复制到 HTML 同目录的 mermaid 浏览器包文件名；HTML 中以相对路径引用。
const MERMAID_BUNDLE = 'mermaid.min.js';
// 等待 Mermaid 渲染的最长时间（毫秒），大书含数十张图时留出余量。
const MERMAID_TIMEOUT = 120000;

/**
 * 构造固定的打印选项：A4、背景图形、统一页边距、标题书签大纲与页脚。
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
 * 定位 mermaid 浏览器包：优先使用调用方提供的目录，再回退到包内 node_modules。
 * @param {string|undefined} assetsDir 资源目录（可选）
 * @returns {string} 浏览器包文件路径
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
  throw new Error(`找不到 mermaid 浏览器包 ${MERMAID_BUNDLE}（已尝试: ${candidates.join('、')}）`);
}

/**
 * 在 <head> 开头注入相对路径的 mermaid 浏览器包脚本，
 * 确保它在渲染模块的初始化脚本之前同步加载。
 * @param {string} html 渲染后的 HTML
 * @returns {string} 注入后的 HTML
 */
function injectMermaidBundle(html) {
  const head = /<head[^>]*>/i.exec(html);
  if (head === null) {
    throw new Error('HTML 缺少 <head> 标签，无法注入 mermaid 浏览器包');
  }
  const end = head.index + head[0].length;
  return `${html.slice(0, end)}\n<script src="${MERMAID_BUNDLE}"></script>${html.slice(end)}`;
}

/**
 * 把 HTML 打印为 PDF；页面加载后等待 Mermaid 渲染完成，再生成带书签与页码的 PDF。
 * @param {string} html 渲染后的完整 HTML
 * @param {import('./config.mjs').BuildConfig} config 构建配置
 * @param {string} assetsDir mermaid 浏览器包所在目录（可选，缺省时从包内 node_modules 解析）
 * @returns {Promise<void>}
 */
export async function printPdf(html, config, assetsDir) {
  const bundle = resolveMermaidBundle(assetsDir);
  const tempDir = mkdtempSync(join(tmpdir(), 'pdf-book-'));
  // 绝对路径无 .. 段，规避 Bun/Playwright 在 Windows 下 recursive mkdir 的 EEXIST 问题。
  const outPath = resolve(config.outPath);

  let browser;
  try {
    const htmlPath = join(tempDir, 'index.html');
    copyFileSync(bundle, join(tempDir, MERMAID_BUNDLE));
    writeFileSync(htmlPath, injectMermaidBundle(html), 'utf8');
    // 先判存在再创建，保证构建命令可重复执行。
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
      // 以属性是否存在判定失败；空字符串属性值同样代表渲染出错。
      if (!body || !body.hasAttribute('data-mermaid-error')) return null;
      return body.getAttribute('data-mermaid-error') || '';
    });
    if (error !== null) {
      throw new Error(`Mermaid 渲染失败: ${error}`);
    }

    await page.pdf({
      ...buildPrintOptions(),
      path: outPath,
      // Chrome 的 generateDocumentOutline 仅在生成带标签 PDF 时才真正写入 /Outlines。
      tagged: true,
      // Chrome 默认页眉含标题与日期，置空只保留由 footerTemplate 输出的页码。
      headerTemplate: '<div></div>',
      footerTemplate:
        '<div style="width:100%;text-align:center;font-size:9px;color:#555;">'
        + '第 <span class="pageNumber"></span> 页 / 共 <span class="totalPages"></span> 页</div>',
    });
  } finally {
    if (browser) await browser.close();
    rmSync(tempDir, { recursive: true, force: true });
  }
}
