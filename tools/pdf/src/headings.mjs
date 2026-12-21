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

/**
 * 由标题的 Markdown 原文推导 slug；渲染端从 token 的 inline.content 调用同一函数，
 * 保证扫描与渲染得到一致的 slug，从而可按 slug 精确匹配锚点。
 * @param {string} text 标题原文（含行内标记）
 * @returns {string} slug
 */
export function headingSlug(text) {
  return slugify(stripInlineMarkup(text));
}

// 章节锚点：两位补零的 ch<NN>。
function chapterAnchor(number) {
  return `ch${String(number).padStart(2, '0')}`;
}

// 围栏起始/闭合：行首最多三个空格，反引号或波浪线三个以上。
const FENCE_OPEN = /^ {0,3}(`{3,}|~{3,})/;
const FENCE_CLOSE = /^ {0,3}(`{3,}|~{3,})[ \t]*$/;
// ATX 标题与 setext 下划线；与 markdown-it 的识别保持一致。
const ATX_HEADING = /^ {0,3}(#{1,6})[ \t]+(.+)$/;
const SETEXT_UNDERLINE = /^ {0,3}(=+|-+)[ \t]*$/;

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
 * 跳过围栏代码块（``` / ~~~）内的井号行；识别 setext 标题（下划线的 = / - 形式），
 * 与 markdown-it 的标题识别保持一致，避免扫描与渲染错位。
 * @param {string} markdown 章节 Markdown 文本
 * @param {number} chapterNumber 章节编号
 * @returns {Heading[]} 标题列表（按出现顺序）
 */
export function scanHeadings(markdown, chapterNumber) {
  const headings = [];
  const seen = new Set();
  const lines = String(markdown).split(/\r?\n/);
  let fence = null;

  /**
   * 记录一个标题并检查同章 slug 重复。
   * @param {number} level 标题层级（1-4）
   * @param {string} raw 标题原文
   * @returns {void}
   */
  const add = (level, raw) => {
    if (level < 1 || level > 4) return;
    const text = stripInlineMarkup(raw);
    const slug = slugify(text);
    if (seen.has(slug)) {
      throw new Error(`重复标题: 第 ${chapterNumber} 章出现相同 slug「${slug}」（${text}）`);
    }
    seen.add(slug);
    const anchor = level === 1 ? chapterAnchor(chapterNumber) : `h-${chapterNumber}-${slug}`;
    headings.push({ level, text, slug, anchor });
  };

  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];

    if (fence !== null) {
      const close = FENCE_CLOSE.exec(line);
      if (close !== null && close[1][0] === fence.marker && close[1].length >= fence.length) {
        fence = null;
      }
      continue;
    }

    const open = FENCE_OPEN.exec(line);
    if (open !== null) {
      fence = { marker: open[1][0], length: open[1].length };
      continue;
    }

    const atx = ATX_HEADING.exec(line);
    if (atx !== null) {
      add(atx[1].length, atx[2]);
      continue;
    }

    // setext：标题文本在上一行，下划线在当前行；当前行作为下划线时本行不产生标题。
    const underline = SETEXT_UNDERLINE.exec(line);
    if (underline !== null && index > 0) {
      const previous = lines[index - 1];
      // 上一行必须是非空、非围栏、非 ATX 标题的普通文本行。
      if (previous.trim() !== '' && ATX_HEADING.exec(previous) === null
          && FENCE_OPEN.exec(previous) === null && SETEXT_UNDERLINE.exec(previous) === null) {
        add(underline[1][0] === '=' ? 1 : 2, previous);
      }
    }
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
