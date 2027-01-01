// Cross-reference rewriting: replace .md links with PDF internal anchors.

// Match Markdown inline links [text](target), preserving text verbatim.
const LINK_PATTERN = /\[([^\]]*)\]\(([^)]*)\)/g;
// Targets starting with a URI scheme or / are external or root-relative and left untouched.
const EXTERNAL_TARGET = /^(?:[a-z][a-z0-9+.-]*:|\/)/i;
// Inline code spans: matched backtick runs of equal length, including embedded backticks.
const INLINE_CODE = /(`+)([\s\S]*?)\1/g;
// Fence open: up to three leading spaces, then three or more backticks or tildes.
const FENCE_OPEN = /^ {0,3}(`{3,}|~{3,})/;
// Fence close: same marker, at least as long as the opener, followed only by whitespace.
const FENCE_CLOSE = /^ {0,3}(`{3,}|~{3,})[ \t\r]*$/;

/**
 * Rewrite links in a prose segment (inline code spans already excluded).
 * @param {string} segment prose segment
 * @param {string} file source file identifier, used only in errors
 * @param {number} lineNumber 1-based line number
 * @param {Map<string, string>} anchorMap file (with optional fragment) to anchor map
 * @returns {string} rewritten segment
 */
function rewriteSegment(segment, file, lineNumber, anchorMap) {
  return segment.replace(LINK_PATTERN, (full, text, target) => {
    if (EXTERNAL_TARGET.test(target)) return full;

    const hashIndex = target.indexOf('#');
    const pathPart = hashIndex === -1 ? target : target.slice(0, hashIndex);
    if (!pathPart.toLowerCase().endsWith('.md')) return full;

    const anchor = anchorMap.get(target);
    if (anchor === undefined) {
      throw new Error(`Unable to resolve link target: ${file}:${lineNumber} (${target})`);
    }
    return `[${text}](#${anchor})`;
  });
}

// Rewrite one line: keep inline code spans verbatim, process only prose segments.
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
 * Rewrite relative .md links (optionally with #fragment) to #<anchor>.
 * Fenced code blocks and inline code spans are preserved; unresolvable targets
 * throw an error naming the source file and line number.
 * @param {string} markdown chapter Markdown text
 * @param {string} file source file identifier, used only in errors
 * @param {Map<string, string>} anchorMap file (with optional fragment) to anchor map
 * @returns {string} rewritten Markdown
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
