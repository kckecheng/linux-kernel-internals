// 标题扫描与锚点映射：slug 规则和锚点命名对任何书稿保持一致。

/**
 * 标题条目。
 * @typedef {Object} Heading
 * @property {number} level 标题层级（1-4）
 * @property {string} text 去掉行内标记后的纯文本标签
 * @property {string} slug 标题 slug
 * @property {string} anchor PDF 内部锚点
 */

// 明确要求删除的标点：反引号、冒号、句点、逗号、圆括号、花括号。
const STRIP_CHARS = /[`.,:(){}]/g;
// 最终 slug 只允许字母数字、下划线、连字符与空白；其余字符一律丢弃。
const DISALLOWED = /[^a-z0-9_\-\s]/g;
const WHITESPACE = /\s+/g;
const HYPHEN_RUN = /-+/g;

/**
 * 按统一规则把标题文本转换为 slug：
 * 转小写；删除反引号、冒号、句点、逗号、圆括号、花括号；
 * 保留字母数字、下划线、连字符；空格转连字符；合并连续连字符。
 * @param {string} text 标题文本
 * @returns {string} slug
 */
export function slugify(text) {
  return String(text)
    .toLowerCase()
    .replace(STRIP_CHARS, '')
    .replace(DISALLOWED, '')
    .replace(WHITESPACE, '-')
    .replace(HYPHEN_RUN, '-');
}

// 章节锚点：两位补零的 ch<NN>。
function chapterAnchor(number) {
  return `ch${String(number).padStart(2, '0')}`;
}

// 单下划线强调：开下划线必须位于行首、空白或开括号/开标点之后，
// 闭下划线必须位于行尾、空白或闭括号/句读之前；因此 vm_area_struct 这类
// 标识符内部的下划线不会被误判为强调标记。$1 为需要原样保留的前置边界字符。
const EMPHASIS_UNDERSCORE = /(^|[\s(\[{<])_([^_]+)_(?=$|[\s)\]}>.,:;!?])/g;

// 去掉行内反引号与 Markdown 强调/删除线标记，保留其包裹的纯文本内容。
function stripInlineMarkup(raw) {
  return String(raw)
    .replace(/`([^`]*)`/g, '$1')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/__([^_]+)__/g, '$1')
    .replace(EMPHASIS_UNDERSCORE, '$1$2')
    .replace(/\*([^*]+)\*/g, '$1')
    .replace(/~~([^~]+)~~/g, '$1')
    .replace(/`+/g, '')
    .trim();
}

/**
 * 逐行扫描 H1-H4 标题并生成锚点；同章内 slug 重复即抛错。
 * @param {string} markdown 章节 Markdown 文本
 * @param {number} chapterNumber 章节编号
 * @returns {Heading[]} 标题列表（按出现顺序）
 */
export function scanHeadings(markdown, chapterNumber) {
  const headings = [];
  const seen = new Set();

  for (const line of String(markdown).split(/\r?\n/)) {
    const match = /^(#{1,4})\s+(.+)$/.exec(line);
    if (!match) continue;

    const level = match[1].length;
    const text = stripInlineMarkup(match[2]);
    const slug = slugify(text);

    if (seen.has(slug)) {
      throw new Error(`重复标题: 第 ${chapterNumber} 章出现相同 slug「${slug}」（${text}）`);
    }
    seen.add(slug);

    const anchor = level === 1 ? chapterAnchor(chapterNumber) : `h-${chapterNumber}-${slug}`;
    headings.push({ level, text, slug, anchor });
  }

  return headings;
}

/**
 * 建立「<文件名>」与「<文件名>#<slug>」到锚点的映射。
 * @param {Chapter[]} chapters 清单顺序的章节列表
 * @param {(path: string) => string} read 按章节文件名读取 Markdown 文本
 * @returns {Map<string, string>} 文件（含片段）到锚点的映射
 */
export function buildAnchorMap(chapters, read) {
  const map = new Map();

  for (const chapter of chapters) {
    map.set(chapter.file, chapterAnchor(chapter.number));
    for (const heading of scanHeadings(read(chapter.file), chapter.number)) {
      map.set(`${chapter.file}#${heading.slug}`, heading.anchor);
    }
  }

  return map;
}
