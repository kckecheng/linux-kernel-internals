// 交叉引用改写：把章节内的 .md 链接替换为指向 PDF 内部锚点的链接。

// 匹配 Markdown 行内链接 [text](target)，text 按原样保留。
const LINK_PATTERN = /\[([^\]]*)\]\(([^)]*)\)/g;
// 以协议（scheme:）或 / 开头的目标视为外部或根路径链接，不参与改写。
const EXTERNAL_TARGET = /^(?:[a-z][a-z0-9+.-]*:|\/)/i;

/**
 * 改写 markdown 中指向 .md（可带 #片段）的相对链接为 #<锚点>。
 * 无法在 anchorMap 中解析的目标抛出含源文件与行号的错误。
 * @param {string} markdown 章节 Markdown 文本
 * @param {string} file 源文件标识，仅用于错误定位
 * @param {Map<string, string>} anchorMap 文件（含片段）到锚点的映射
 * @returns {string} 改写后的 Markdown
 */
export function rewriteLinks(markdown, file, anchorMap) {
  const source = String(markdown);

  return source.replace(LINK_PATTERN, (full, text, target, offset) => {
    if (EXTERNAL_TARGET.test(target)) return full;

    const hashIndex = target.indexOf('#');
    const pathPart = hashIndex === -1 ? target : target.slice(0, hashIndex);
    if (!pathPart.toLowerCase().endsWith('.md')) return full;

    const anchor = anchorMap.get(target);
    if (anchor === undefined) {
      const line = source.slice(0, offset).split('\n').length;
      throw new Error(`无法解析链接目标: ${file}:${line}（${target}）`);
    }

    return `[${text}](#${anchor})`;
  });
}
