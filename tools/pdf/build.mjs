// 构建入口：串联配置、清单、锚点、渲染、打印与自检，输出可复用的 PDF 构建命令。

import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfig, loadManifest } from './src/config.mjs';
import { buildAnchorMap } from './src/headings.mjs';
import { extractLinkTargets, renderBook } from './src/render.mjs';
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
 * 内部链接以「唯一命名目标集合」为不变式：把渲染端 href="#..." 的目标列表
 * 写入临时 JSON 并显式传给 verify.py，同时传唯一目标数供无集合时回退比对。
 * @param {import('./src/config.mjs').BuildConfig} config 构建配置
 * @param {string[]} targets 渲染结果中的唯一链接目标名
 * @param {number} headingCount 期望的最小大纲条目数
 * @returns {void}
 */
function selfCheck(config, targets, headingCount) {
  // verify.py 以 toolsPdfDir 为 cwd 运行；相对路径会按该目录解析而指向错误位置。
  // 统一转成绝对路径，再交给自检与产物删除，确保任何调用 cwd 下都一致。
  const outPath = resolve(config.outPath);
  const manifestPath = resolve(config.manifestPath);
  const targetsFile = join(tmpdir(), `pdf-book-targets-${process.pid}.json`);
  let failure = null;
  try {
    writeFileSync(targetsFile, JSON.stringify(targets), 'utf8');
    const verify = spawnSync(
      'python',
      [
        join(toolsPdfDir, 'verify.py'),
        outPath,
        manifestPath,
        '--expected-links', String(targets.length),
        '--expected-targets', targetsFile,
        '--headings', String(headingCount),
      ],
      { cwd: toolsPdfDir, encoding: 'utf8' },
    );
    if (verify.stdout) process.stdout.write(verify.stdout);
    // 自检失败与 spawn 失败走同一清理分支，未验证的 PDF 不得留在磁盘上。
    if (verify.error) {
      failure = `无法运行自检: ${verify.error.message}`;
    } else if (verify.status !== 0) {
      if (verify.stderr) process.stderr.write(verify.stderr);
      failure = `自检未通过（退出码 ${verify.status}）`;
    }
  } catch (error) {
    failure = `自检异常: ${error.message}`;
  } finally {
    if (existsSync(targetsFile)) rmSync(targetsFile, { force: true });
  }
  if (failure !== null) {
    if (existsSync(outPath)) rmSync(outPath, { force: true });
    throw new Error(`${failure}，已删除产物: ${outPath}`);
  }
}

/**
 * 执行完整构建流程并返回输出路径。
 * @param {string[]} argv 命令行参数（不含程序名）
 * @returns {Promise<string>} 生成的 PDF 路径
 */
async function build(argv) {
  const config = loadConfig(argv);
  const chapters = loadManifest(config.manifestPath, config.root);
  const read = createReader(config);

  const anchorMap = buildAnchorMap(chapters, read);
  const result = renderBook(chapters, config, anchorMap, read);

  await printPdf(result.html, config);
  selfCheck(config, extractLinkTargets(result.html), result.headingCount);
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
