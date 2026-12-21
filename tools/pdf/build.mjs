// 构建入口：串联配置、清单、锚点、渲染、打印与自检，输出可复用的 PDF 构建命令。

import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfig, loadManifest } from './src/config.mjs';
import { buildAnchorMap } from './src/headings.mjs';
import { renderBook } from './src/render.mjs';
import { printPdf } from './src/print.mjs';

// 自检脚本与本入口同目录，按文件位置解析，避免受调用方工作目录影响。
const toolsPdfDir = dirname(fileURLToPath(import.meta.url));

/**
 * 按章节文件名从书稿根目录读取 Markdown 原文。
 * @param {import('./src/config.mjs').BuildConfig} config 构建配置
 * @returns {(file: string) => string} 读取函数
 */
function createReader(config) {
  return file => readFileSync(join(config.root, file), 'utf8');
}

/**
 * 调用 verify.py 对已生成的 PDF 做真实自检，失败则删除产物并抛出异常。
 * @param {import('./src/config.mjs').BuildConfig} config 构建配置
 * @param {number} expectedLinks 期望的内部链接数
 * @param {number} headingCount 期望的最小大纲条目数
 * @returns {void}
 */
function selfCheck(config, expectedLinks, headingCount) {
  const verify = spawnSync(
    'python',
    [
      join(toolsPdfDir, 'verify.py'),
      config.outPath,
      config.manifestPath,
      '--expected-links', String(expectedLinks),
      '--headings', String(headingCount),
    ],
    { cwd: toolsPdfDir, encoding: 'utf8' },
  );
  if (verify.error) throw verify.error;
  if (verify.stdout) process.stdout.write(verify.stdout);
  if (verify.status !== 0) {
    if (verify.stderr) process.stderr.write(verify.stderr);
    if (existsSync(config.outPath)) rmSync(config.outPath, { force: true });
    throw new Error(`自检未通过，已删除产物: ${config.outPath}`);
  }
}

/**
 * 执行完整构建流程并返回输出路径。
 * @param {string[]} argv 命令行参数（不含程序名）
 * @returns {Promise<string>} 生成的 PDF 路径
 */
async function build(argv) {
  const config = loadConfig(argv);
  const chapters = loadManifest(config.manifestPath);
  const read = createReader(config);

  const anchorMap = buildAnchorMap(chapters, read);
  const result = renderBook(chapters, config, anchorMap, read);

  await printPdf(result.html, config);
  selfCheck(config, result.internalLinkCount, result.headingCount);
  return config.outPath;
}

build(process.argv.slice(2))
  .then(outPath => {
    console.log(`构建完成: ${outPath}`);
  })
  .catch(error => {
    console.error(`构建失败：${error.message}`);
    process.exitCode = 1;
  });
