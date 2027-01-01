// Heading scanning and anchor mapping: slug rules and anchor names stay consistent for any book.

/**
 * Heading entry.
 * @typedef {Object} Heading
 * @property {number} level heading level (1-4)
 * @property {string} text plain-text label with inline markup removed
 * @property {string} slug heading slug
 * @property {string} anchor PDF internal anchor
 */

// Punctuation explicitly stripped: backticks, colons, periods, commas, parentheses, braces.
const STRIP_CHARS = /[`.,:(){}]/g;
// Final slugs keep only alphanumerics, underscores, hyphens and whitespace.
const DISALLOWED = /[^a-z0-9_\-\s]/g;
const WHITESPACE = /\s+/g;
const HYPHEN_RUN = /-+/g;

/**
 * Convert heading text to a slug: lowercase, strip the punctuation above,
 * keep alphanumerics/underscores/hyphens, replace whitespace with hyphens,
 * and collapse consecutive hyphens.
 * @param {string} text heading text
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
 * Derive a slug from raw Markdown heading text; the renderer calls this on
 * token inline.content so scanning and rendering produce identical slugs.
 * @param {string} text raw heading text (with inline markup)
 * @returns {string} slug
 */
export function headingSlug(text) {
  return slugify(stripInlineMarkup(text));
}

// Chapter anchor: ch<NN>, zero-padded to two digits.
function chapterAnchor(number) {
  return `ch${String(number).padStart(2, '0')}`;
}

// Fence open/close: up to three leading spaces, then three or more backticks or tildes.
const FENCE_OPEN = /^ {0,3}(`{3,}|~{3,})/;
const FENCE_CLOSE = /^ {0,3}(`{3,}|~{3,})[ \t]*$/;
// ATX headings and setext underlines; matches markdown-it recognition.
const ATX_HEADING = /^ {0,3}(#{1,6})[ \t]+(.+)$/;
const SETEXT_UNDERLINE = /^ {0,3}(=+|-+)[ \t]*$/;

// Single-underscore emphasis: the opening underscore must follow start-of-line,
// whitespace, or an opening bracket/punctuation, and the closing underscore must
// precede end-of-line, whitespace, or closing bracket/punctuation. This keeps
// underscores inside identifiers such as vm_area_struct intact. $1 is the preserved boundary.
const EMPHASIS_UNDERSCORE = /(^|[\s(\[{<])_([^_]+)_(?=$|[\s)\]}>.,:;!?])/g;

// Strip inline backticks and Markdown emphasis/strikethrough, keeping the plain text.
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
 * Scan H1-H4 headings line by line and generate anchors; throw on duplicate slugs
 * within a chapter. Skip hash lines inside fenced code blocks (``` / ~~~) and
 * recognize setext headings (= / - underlines) in line with markdown-it.
 * @param {string} markdown chapter Markdown text
 * @param {number} chapterNumber chapter number
 * @returns {Heading[]} headings in order of appearance
 */
export function scanHeadings(markdown, chapterNumber) {
  const headings = [];
  const seen = new Set();
  const lines = String(markdown).split(/\r?\n/);
  let fence = null;

  /**
   * Record a heading and reject duplicate slugs within the chapter.
   * @param {number} level heading level (1-4)
   * @param {string} raw raw heading text
   * @returns {void}
   */
  const add = (level, raw) => {
    if (level < 1 || level > 4) return;
    const text = stripInlineMarkup(raw);
    const slug = slugify(text);
    if (seen.has(slug)) {
      throw new Error(`Duplicate heading: chapter ${chapterNumber} repeats slug "${slug}" (${text})`);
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

    // setext: the heading text is on the previous line; the underline itself is not a heading.
    const underline = SETEXT_UNDERLINE.exec(line);
    if (underline !== null && index > 0) {
      const previous = lines[index - 1];
      // The previous line must be plain text: non-empty, non-fence, non-ATX heading.
      if (previous.trim() !== '' && ATX_HEADING.exec(previous) === null
          && FENCE_OPEN.exec(previous) === null && SETEXT_UNDERLINE.exec(previous) === null) {
        add(underline[1][0] === '=' ? 1 : 2, previous);
      }
    }
  }

  return headings;
}

/**
 * Map "<file>" and "<file>#<slug>" keys to PDF anchors.
 * @param {Chapter[]} chapters chapters in manifest order
 * @param {(path: string) => string} read reads Markdown text by chapter filename
 * @returns {Map<string, string>} file (with optional fragment) to anchor map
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
