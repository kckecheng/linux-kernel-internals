// 配置与清单加载：所有书稿相关的值均来自参数、清单或可选配置文件。

import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * 章节条目，后续任务的公共契约。
 * @typedef {Object} Chapter
 * @property {number} number 章节编号
 * @property {string} file 章节文件名（相对书稿根目录）
 * @property {string} title 章节标题
 * @property {string} part 所属部分名称
 */

/**
 * 构建配置。
 * @typedef {Object} BuildConfig
 * @property {string} root 书稿根目录
 * @property {string} manifestPath 清单路径
 * @property {string} outPath 输出 PDF 路径
 * @property {string} title 书名
 * @property {string|null} subtitle 副标题
 * @property {string|null} covers 封面基线行取值（如 Linux 6.18.x (x86_64)）
 * @property {number} tocDepth 目录层级（固定为 2）
 * @property {boolean} headed 是否使用有头浏览器调试
 */

const TOOL_CONFIG_PATH = join(dirname(fileURLToPath(import.meta.url)), '..', 'book.config.json');

// 需要取值的命令行参数及其在配置中的键名。
const VALUE_FLAGS = new Map([
  ['--root', 'root'],
  ['--manifest', 'manifest'],
  ['--out', 'out'],
  ['--title', 'title'],
  ['--subtitle', 'subtitle'],
  ['--covers', 'covers'],
]);

// 用正斜杠拼接用户可见路径，避免 Windows 下反斜杠影响默认路径的字符串形态。
function joinPosix(...parts) {
  return parts
    .filter(part => part !== '' && part !== null && part !== undefined)
    .map(part => String(part).replace(/\\/g, '/'))
    .join('/')
    .replace(/\/{2,}/g, '/');
}

// 取正斜杠路径的父目录。
function dirnamePosix(value) {
  const normalized = String(value).replace(/\\/g, '/');
  const index = normalized.lastIndexOf('/');
  return index === -1 ? '' : normalized.slice(0, index);
}

// 取正斜杠路径的最后一段作为默认书名。
function basenamePosix(value) {
  const parts = String(value).replace(/\\/g, '/').split('/').filter(Boolean);
  return parts.length > 0 ? parts[parts.length - 1] : String(value);
}

// 读取工具自带的可选配置文件；不存在时返回空对象。
function readToolConfig() {
  if (!existsSync(TOOL_CONFIG_PATH)) return {};
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(TOOL_CONFIG_PATH, 'utf8'));
  } catch (error) {
    throw new Error(`配置文件解析失败: ${TOOL_CONFIG_PATH}（${error.message}）`);
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`配置文件应为 JSON 对象: ${TOOL_CONFIG_PATH}`);
  }
  return parsed;
}

// 读取 <root>/tools/book.json（可选）；缺必填字段或解析失败时抛错并指明文件。
function readBookMeta(root) {
  const metaPath = joinPosix(root, 'tools', 'book.json');
  if (!existsSync(metaPath)) return {};
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(metaPath, 'utf8'));
  } catch (error) {
    throw new Error(`书籍元数据解析失败: ${metaPath}（${error.message}）`);
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`书籍元数据应为 JSON 对象: ${metaPath}`);
  }
  for (const key of ['title', 'covers']) {
    if (typeof parsed[key] !== 'string' || parsed[key].trim() === '') {
      throw new Error(`书籍元数据缺少必填字段 ${key}: ${metaPath}`);
    }
  }
  if (parsed.subtitle !== undefined && (typeof parsed.subtitle !== 'string' || parsed.subtitle.trim() === '')) {
    throw new Error(`书籍元数据字段 subtitle 必须为非空字符串: ${metaPath}`);
  }
  return parsed;
}

/**
 * 解析命令行参数并加载构建配置。
 * 优先级：命令行参数 > <root>/tools/book.json > book.config.json > 默认值。
 * @param {string[]} argv 命令行参数（不含程序名）
 * @returns {BuildConfig} 构建配置
 */
export function loadConfig(argv) {
  const fileConfig = readToolConfig();
  const cli = {};

  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (token === '--headed') {
      cli.headed = true;
      continue;
    }
    if (VALUE_FLAGS.has(token)) {
      const value = argv[index + 1];
      if (value === undefined || value.startsWith('--')) {
        throw new Error(`参数缺少取值: ${token}`);
      }
      cli[VALUE_FLAGS.get(token)] = value;
      index += 1;
      continue;
    }
    throw new Error(`未知参数: ${token}`);
  }

  const root = cli.root ?? fileConfig.root;
  if (typeof root !== 'string' || root.trim() === '') {
    throw new Error('缺少必填参数: --root（书稿根目录）');
  }

  const meta = readBookMeta(root);

  // 书稿根目录名（或 book.json 的 title）用作缺省书名。
  const title = cli.title ?? meta.title ?? fileConfig.title ?? basenamePosix(root);
  const subtitle = cli.subtitle ?? meta.subtitle ?? fileConfig.subtitle ?? null;
  const covers = cli.covers ?? meta.covers ?? fileConfig.covers ?? null;
  const manifestPath = cli.manifest ?? fileConfig.manifest ?? joinPosix(root, 'tools', 'chapters.json');
  const outPath = cli.out ?? fileConfig.out ?? joinPosix(root, 'build', `${title}.pdf`);
  const headed = cli.headed === true || fileConfig.headed === true;

  return { root, manifestPath, outPath, title, subtitle, covers, tocDepth: 2, headed };
}

/**
 * 读取并校验章节清单。
 * @param {string} path 清单文件路径
 * @param {string} [root] 书稿根目录；提供时章节文件相对它解析，否则从清单路径推导
 * @returns {Chapter[]} 章节列表（保持清单顺序）
 */
export function loadManifest(path, root) {
  let data;
  try {
    data = JSON.parse(readFileSync(path, 'utf8'));
  } catch (error) {
    throw new Error(`读取清单失败: ${path}（${error.message}）`);
  }
  if (!Array.isArray(data) || data.length === 0) {
    throw new Error(`清单必须为非空数组: ${path}`);
  }

  // 章节文件相对书稿根目录存放：优先用显式 --root，否则兼容旧行为从清单路径推导。
  const bookRoot = root === undefined || root === null || root === ''
    ? dirnamePosix(dirnamePosix(path))
    : root;
  const seen = new Set();
  let previous = -Infinity;

  return data.map((entry, index) => {
    const label = `${path}[${index}]`;
    if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) {
      throw new Error(`清单条目必须为对象: ${label}`);
    }
    const { number, file, title, part } = entry;
    if (!Number.isInteger(number)) {
      throw new Error(`清单条目编号必须为整数: ${label}`);
    }
    if (seen.has(number)) {
      throw new Error(`清单条目编号重复: ${number}（${label}）`);
    }
    if (number <= previous) {
      throw new Error(`清单条目编号必须递增: ${number}（${label}）`);
    }
    seen.add(number);
    previous = number;
    if (typeof file !== 'string' || file.trim() === '') {
      throw new Error(`清单条目 file 必须非空: ${label}`);
    }
    if (typeof title !== 'string' || title.trim() === '') {
      throw new Error(`清单条目 title 必须非空: ${label}`);
    }
    if (typeof part !== 'string') {
      throw new Error(`清单条目 part 必须为字符串: ${label}`);
    }
    const chapterPath = joinPosix(bookRoot, file);
    if (!existsSync(chapterPath)) {
      throw new Error(`章节文件不存在: ${chapterPath}（清单 ${path}）`);
    }
    return { number, file, title, part };
  });
}
