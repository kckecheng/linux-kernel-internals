// 交叉引用改写：把章节内的 .md 链接替换为指向 PDF 内部锚点的链接。

// 匹配 Markdown 行内链接 [text](target)，text 按原样保留。
const LINK_PATTERN = /\[([^\]]*)\]\(([^)]*)\)/g;
// 以协议（scheme:）或 / 开头的目标视为外部或根路径链接，不参与改写。
const EXTERNAL_TARGET = /^(?:[a-z][a-z0-9+.-]*:|\/)/i;
// 行内代码跨度：以等长的反引号串成对界定，内含反引号时也能正确配对。
const INLINE_CODE = /(`+)([\s\S]*?)\1/g;
// 围栏起始：行首最多三个空格后接三个以上反引号或波浪号。
const FENCE_OPEN = /^ {0,3}(`{3,}|~{3,})/;
// 围栏闭合：同种字符、长度不短于开栏，且该行余下部分只有空白。
const FENCE_CLOSE = /^ {0,3}(`{3,}|~{3,})[ \t\r]*$/;

/**
 * 改写一段普通文本（已排除行内代码跨度）中的链接。
 * @param {string} segment 普通文本片段
 * @param {string} file 源文件标识，仅用于错误定位
 * @param {number} lineNumber 从 1 开始的行号
 * @param {Map<string, string>} anchorMap 文件（含片段）到锚点的映射
 * @returns {string} 改写后的片段
 */
function rewriteSegment(segment, file, lineNumber, anchorMap) {
  return segment.replace(LINK_PATTERN, (full, text, target) => {
    if (EXTERNAL_TARGET.test(target)) return full;

    const hashIndex = target.indexOf('#');
    const pathPart = hashIndex === -1 ? target : target.slice(0, hashIndex);
    if (!pathPart.toLowerCase().endsWith('.md')) return full;

    const anchor = anchorMap.get(target);
    if (anchor === undefined) {
      throw new Error(`无法解析链接目标: ${file}:${lineNumber}（${target}）`);
    }
    return `[${text}](#${anchor})`;
  });
}

// 改写单行：行内代码跨度原样保留，只处理其余 prose 片段。
function rewriteLine(line, file, lineNumber, anchorMap) {
  let result = '';
  let cursor = 0;

  for (const match of line.matchAll(INLINE_CODE)) {
    result += rewriteSegment(line.slice(cursor, match.index), file, lineNumber, anchorMap);
    result += match[0];
    cursor = match.index + match[0].length;
  }
  result += rewriteSegment(line.slice(cursor), file, lineNumber, anchorMap);
  return result;
}

/**
 * 改写 markdown 中指向 .md（可带 #片段）的相对链接为 #<锚点>。
 * 围栏代码块与行内代码跨度内的文本原样保留；无法解析的目标抛出含源文件与行号的错误。
 * @param {string} markdown 章节 Markdown 文本
 * @param {string} file 源文件标识，仅用于错误定位
 * @param {Map<string, string>} anchorMap 文件（含片段）到锚点的映射
 * @returns {string} 改写后的 Markdown
 */
export function rewriteLinks(markdown, file, anchorMap) {
  const lines = String(markdown).split('\n');
  let fence = null;

  return lines.map((line, index) => {
    const lineNumber = index + 1;

    if (fence !== null) {
      const close = FENCE_CLOSE.exec(line);
      if (close !== null && close[1][0] === fence.marker && close[1].length >= fence.length) {
        fence = null;
      }
      return line;
    }

    const open = FENCE_OPEN.exec(line);
    if (open !== null) {
      fence = { marker: open[1][0], length: open[1].length };
      return line;
    }

    return rewriteLine(line, file, lineNumber, anchorMap);
  }).join('\n');
}
