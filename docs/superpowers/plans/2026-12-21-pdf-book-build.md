# PDF book build implementation plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use subagent-driven-development (recommended) or executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Provide a reusable, repeatable build script that turns a manifest-based Markdown book into a single PDF with a clickable TOC, bookmark outline and cross-references.

**Architecture:** Build a Node/Bun toolchain under `tools/pdf/`: load manifest → scan headings and build anchor map → rewrite `.md` links to internal anchors → generate HTML with markdown-it and inject local mermaid.js → print to PDF via Playwright driving local Chrome → post-build self-check with PyMuPDF. All book-specific values come from the manifest, CLI arguments or an optional config file; no book filenames or chapter counts appear in the scripts.

**Tech Stack:** Bun, Node 22 ESM, `markdown-it`, `mermaid`, `playwright` (Node API, `channel: 'chrome'`), Python 3.13 + PyMuPDF, `bun:test` test runner.

**Spec:** `docs/superpowers/specs/2026-12-21-pdf-book-build-design.md`

## Global Constraints

- Source Markdown, `tools/validate.py` and `tools/chapters.json` are never modified.
- Manifest format: `[{ "number": number, "file": string, "title": string, "part": string }]`; order and part membership come from the manifest.
- Manifest `title` must match the source H1 after stripping the `Chapter N:` prefix; a mismatch fails the build.
- Body content comes from chapters listed in the manifest; `README.md` is excluded from the PDF.
- Link rewriting covers only `.md` links inside chapter files; this book has 834, but the number must not be hard-coded.
- Heading slug rule: lowercase; strip backticks, colons, periods, commas, parentheses and braces; keep alphanumerics, underscores and hyphens; convert whitespace to hyphens; collapse consecutive hyphens. This rule must map `### 16.2.11 Reverse mapping: how a folio finds its PTEs` to `16211-reverse-mapping-how-a-folio-finds-its-ptes`.
- Install all npm packages through Bun; `package.json` uses exact versions resolved by `bun add`, with no `^` or `~` prefixes.
- Chapter anchors are `ch<NN>` (two-digit zero-padded); heading anchors are `h-<chapter>-<slug>`.
- A4 pages; forced page break before each chapter; page numbers in the footer; system font stack; no syntax highlighting.
- TOC hierarchy is "Part → Chapter → `##` section"; `###` and `####` are excluded from the TOC but must still receive anchors and bookmarks.
- Output is written to `<root>/build/`, excluded by `.gitignore` and not version-controlled.
- Documentation, code comments and commit messages use English (later standardized from the original Simplified-Chinese convention for publication); code identifiers stay in English.
- The build script prints PDFs in headless mode by default (non-interactive task) and provides `--headed` for debugging.

## Review Focus

- Fragment links `file.md#slug` (3 in this book): must resolve to the exact heading anchor, with exact underscore and punctuation stripping; see Task 2 Step 1.
- `####` level-4 headings (8 in this book): must receive unique anchors and bookmarks even though they are excluded from the TOC; see Task 2 Step 1.
- Duplicate heading slugs within a chapter: must abort the build and report the conflict location, never overwrite silently; see Task 2 Step 1.
- Special characters in Mermaid blocks (colons, backticks, CJK): must render as SVG, never leak as body text; see Task 3 Step 1.
- Running with a different book root: paths, chapter count and title all come from arguments and the manifest, with no dependency on this book's paths; see Task 5 Step 1.

---

### Task 1: Scaffolding and config/manifest loading

**Files:**
- Create: `tools/pdf/package.json`
- Create: `tools/pdf/book.config.json`
- Create: `tools/pdf/src/config.mjs`
- Create: `tools/pdf/tests/config.test.mjs`
- Create: `tools/pdf/tests/fixtures/mini-book/tools/chapters.json`
- Create: `tools/pdf/tests/fixtures/mini-book/01-first-chapter.md`
- Create: `tools/pdf/tests/fixtures/mini-book/02-second-chapter.md`
- Modify: `.gitignore`

**Interfaces:**
- Consumes: None.
- Produces: `loadConfig(argv: string[]): BuildConfig` with `BuildConfig = { root: string; manifestPath: string; outPath: string; title: string; subtitle: string | null; tocDepth: 2; headed: boolean }`; `loadManifest(path: string): Chapter[]` with `Chapter = { number: number; file: string; title: string; part: string }`; the `Chapter` type is the shared contract for later tasks.

- [ ] **Step 1: Create the package manifest and install dependencies**

Declare an ESM module and `build` script entry in `tools/pdf/package.json`. Run:

```bash
cd /d/UTLK/tools/pdf && bun add markdown-it mermaid playwright
```

Strip the `^` prefix from resolved versions in `package.json`, pin exact versions and commit `bun.lock`. Initialize `book.config.json` as `{}` so all fields use defaults.

- [ ] **Step 2: Write failing tests**

```js
// tests/config.test.mjs
import { test, expect } from 'bun:test';
import { loadConfig, loadManifest } from '../src/config.mjs';

test('loadConfig resolves root from arguments and derives default paths', () => {
  const cfg = loadConfig(['--root', 'tests/fixtures/mini-book', '--title', 'Mini Book']);
  expect(cfg.root).toBe('tests/fixtures/mini-book');
  expect(cfg.manifestPath).toBe('tests/fixtures/mini-book/tools/chapters.json');
  expect(cfg.outPath).toBe('tests/fixtures/mini-book/build/Mini Book.pdf');
  expect(cfg.headed).toBe(false);
});

test('loadConfig accepts --headed and --out overrides', () => {
  const cfg = loadConfig(['--root', '/tmp/x', '--headed', '--out', '/tmp/out.pdf']);
  expect(cfg.headed).toBe(true);
  expect(cfg.outPath).toBe('/tmp/out.pdf');
});

test('loadConfig rejects unknown arguments', () => {
  expect(() => loadConfig(['--bogus'])).toThrow(/Unknown option/);
});

test('loadManifest reads the manifest and preserves order', () => {
  const chapters = loadManifest('tests/fixtures/mini-book/tools/chapters.json');
  expect(chapters.map(c => c.number)).toEqual([1, 2]);
  expect(chapters[0].part).toBe('I — Fixture');
});
```

mini-book manifest: `[{ "number": 1, "file": "01-first-chapter.md", "title": "First chapter", "part": "I — Fixture" }, { "number": 2, "file": "02-second-chapter.md", "title": "Second chapter", "part": "I — Fixture" }]`. Each chapter has one H1 (`# Chapter 1: First chapter` / `# Chapter 2: Second chapter`) and one body paragraph.

- [ ] **Step 3: Run tests to confirm failure**

Run: `cd /d/UTLK/tools/pdf && bun test tests/config.test.mjs`
Expected: FAIL, module does not exist.

- [ ] **Step 4: Implement `src/config.mjs`**

Implement `loadConfig(argv: string[]): BuildConfig` and `loadManifest(path: string): Chapter[]`. Defaults: `manifestPath = <root>/tools/chapters.json`, `outPath = <root>/build/<title>.pdf`, title precedence `--title` > `book.config.json` title > manifest directory name. `book.config.json` is optional. `loadManifest` validates a non-empty array, unique increasing numbers, existing files and non-empty titles; any failure throws an English error naming the path.

- [ ] **Step 5: Run tests to confirm success**

Run: `cd /d/UTLK/tools/pdf && bun test tests/config.test.mjs`
Expected: PASS (4 tests).

- [ ] **Step 6: Update `.gitignore` and commit**

Append `tools/pdf/build/`, `tools/pdf/tests/fixtures/mini-book/build/` and `tools/pdf/node_modules/` to `.gitignore`. Commit:

```bash
git add .gitignore tools/pdf/
git commit -m "feat(pdf): scaffold the build tooling and manifest loading"
```

---

### Task 2: Heading scanning, anchor mapping and link rewriting

**Files:**
- Create: `tools/pdf/src/headings.mjs`
- Create: `tools/pdf/src/links.mjs`
- Create: `tools/pdf/tests/headings.test.mjs`
- Create: `tools/pdf/tests/links.test.mjs`

**Interfaces:**
- Consumes: `Chapter` type (Task 1).
- Produces: `slugify(text: string): string`; `scanHeadings(markdown: string, chapterNumber: number): Heading[]` with `Heading = { level: number; text: string; slug: string; anchor: string }`; `buildAnchorMap(chapters: Chapter[], read: (path: string) => string): Map<string, string>` keyed by `<file>` or `<file>#<slug>` with anchors as values; `rewriteLinks(markdown: string, file: string, anchorMap: Map<string, string>): string`, throwing an error naming the source file and line on an unresolvable target.

- [ ] **Step 1: Write failing tests**

```js
// tests/headings.test.mjs
import { test, expect } from 'bun:test';
import { slugify, scanHeadings, buildAnchorMap } from '../src/headings.mjs';

test('slugify follows the stripping rules', () => {
  expect(slugify('16.2.11 Reverse mapping: how a folio finds its PTEs'))
    .toBe('16211-reverse-mapping-how-a-folio-finds-its-ptes');
  expect(slugify('15.2.2 `struct vm_area_struct`: the description of one interval'))
    .toBe('1522-struct-vm_area_struct-the-description-of-one-interval');
});

test('scanHeadings captures four heading levels and generates unique anchors', () => {
  const md = '# Chapter 6: System calls\n## 6.1 One\n### 6.1.1 Two\n#### 6.1.1.1 Three\n';
  const hs = scanHeadings(md, 6);
  expect(hs.map(h => h.level)).toEqual([1, 2, 3, 4]);
  expect(hs[3].anchor).toBe('h-6-6111-three');
});

test('scanHeadings throws on duplicate slugs', () => {
  const md = '## 6.1 Same\n## 6.1 Same\n';
  expect(() => scanHeadings(md, 6)).toThrow(/Duplicate heading/);
});

test('buildAnchorMap resolves keys with fragments', () => {
  const chapters = [{ number: 1, file: '01-first-chapter.md', title: 'First chapter', part: 'I' }];
  const read = () => '# Chapter 1: First chapter\n## 1.1 Target: a `thing`\n';
  const map = buildAnchorMap(chapters, read);
  expect(map.get('01-first-chapter.md')).toBe('ch01');
  expect(map.get('01-first-chapter.md#11-target-a-thing')).toBe('h-1-11-target-a-thing');
});
```

```js
// tests/links.test.mjs
import { test, expect } from 'bun:test';
import { rewriteLinks } from '../src/links.mjs';

const map = new Map([
  ['01-first-chapter.md', 'ch01'],
  ['01-first-chapter.md#11-target-a-thing', 'h-1-11-target-a-thing'],
  ['02-second-chapter.md', 'ch02'],
]);

test('rewriteLinks rewrites file links and fragment links', () => {
  const md = 'See [Chapter 1](01-first-chapter.md) and [section](01-first-chapter.md#11-target-a-thing).\n';
  expect(rewriteLinks(md, '02-second-chapter.md', map))
    .toBe('See [Chapter 1](#ch01) and [section](#h-1-11-target-a-thing).\n');
});

test('rewriteLinks throws on an unknown target with a line number', () => {
  const md = 'Intro\n[bad](99-missing.md)\n';
  expect(() => rewriteLinks(md, '02-second-chapter.md', map))
    .toThrow(/02-second-chapter.md:2/);
});

test('rewriteLinks preserves non-.md links', () => {
  const md = '[ext](https://example.com/x.md)\n';
  expect(rewriteLinks(md, '02-second-chapter.md', map)).toBe(md);
});
```

- [ ] **Step 2: Run tests to confirm failure**

Run: `cd /d/UTLK/tools/pdf && bun test tests/headings.test.mjs tests/links.test.mjs`
Expected: FAIL, module does not exist.

- [ ] **Step 3: Implement `src/headings.mjs`**

Implement `slugify` as a pure function following the Global Constraints exactly. `scanHeadings` matches `^(#{1,4})\s+(.+)$` line by line, computes the slug from plain text (after stripping inline backticks and Markdown emphasis), assigns `ch<NN>` to the chapter H1 and `h-<chapter>-<slug>` to others, and throws on duplicate slugs within a chapter. `buildAnchorMap` reads each chapter, inserts `<file> → ch<NN>` first, then `<file>#<slug> → anchor` for each heading.

- [ ] **Step 4: Implement `src/links.mjs`**

Implement `rewriteLinks`: match `[text](target)` by regex, process only targets that do not start with a URI scheme or `/` and end with `.md` (optionally with `#fragment`), preserve link text verbatim, look up the target in `anchorMap`, and throw an English error containing `file:line` on a miss. On a hit, replace `target` with `#<anchor>`.

- [ ] **Step 5: Run tests to confirm success**

Run: `cd /d/UTLK/tools/pdf && bun test tests/headings.test.mjs tests/links.test.mjs`
Expected: PASS (7 tests).

- [ ] **Step 6: Commit**

```bash
git add tools/pdf/src/headings.mjs tools/pdf/src/links.mjs tools/pdf/tests/
git commit -m "feat(pdf): implement heading anchors and cross-reference rewriting"
```

---

### Task 3: HTML rendering, TOC generation and Mermaid injection

**Files:**
- Create: `tools/pdf/src/render.mjs`
- Create: `tools/pdf/tests/render.test.mjs`
- Create: `tools/pdf/src/mermaid-runtime.mjs`

**Interfaces:**
- Consumes: `BuildConfig`, `Chapter`, `Heading` (Tasks 1–2); `rewriteLinks` (Task 2).
- Produces: `renderBook(chapters: Chapter[], config: BuildConfig, anchorMap: Map<string, string>, read: (path: string) => string): RenderResult` with `RenderResult = { html: string; headingCount: number; internalLinkCount: number }`; `MERMAID_RUNTIME: string`, the injectable Mermaid initialization script.

- [ ] **Step 1: Write failing tests**

```js
// tests/render.test.mjs
import { test, expect } from 'bun:test';
import { renderBook } from '../src/render.mjs';

const chapters = [{ number: 1, file: '01-first-chapter.md', title: 'First chapter', part: 'I — Fixture' }];
const config = { root: '', manifestPath: '', outPath: '', title: 'Mini Book', subtitle: null, tocDepth: 2, headed: false };
const anchorMap = new Map([
  ['01-first-chapter.md', 'ch01'],
  ['01-first-chapter.md#11-a-section', 'h-1-11-a-section'],
]);

test('renderBook generates the title page and TOC and writes ids on headings', () => {
  const read = () => '# Chapter 1: First chapter\n## 1.1 A `section`: with colon\nText [link](01-first-chapter.md).\n';
  const { html } = renderBook(chapters, config, anchorMap, read);
  expect(html).toContain('<h1 id="ch01">Chapter 1: First chapter</h1>');
  expect(html).toContain('id="h-1-11-a-section"');
  expect(html).toContain('href="#ch01"');
  expect(html).toContain('href="#h-1-11-a-section"');
});

test('renderBook injects the mermaid runtime and omits raw mermaid fences', () => {
  const read = () => '# Chapter 1: First chapter\n```mermaid\ngraph TD\n  A[Colon: `code`] --> B\n```\n';
  const { html } = renderBook(chapters, config, anchorMap, read);
  expect(html).toContain('class="mermaid"');
  expect(html).not.toContain('```mermaid');
  expect(html).toContain('mermaid.initialize');
});

test('renderBook creates TOC entries only for ## headings', () => {
  const read = () => '# Chapter 1: First chapter\n## 1.1 Section\n### 1.1.1 Subsection\n#### 1.1.1.1 Deep\n';
  const { html } = renderBook(chapters, config, anchorMap, read);
  const toc = html.slice(html.indexOf('id="book-toc"'), html.indexOf('id="book-body"'));
  expect(toc).toContain('1.1 Section');
  expect(toc).not.toContain('1.1.1 Subsection');
});
```

- [ ] **Step 2: Run tests to confirm failure**

Run: `cd /d/UTLK/tools/pdf && bun test tests/render.test.mjs`
Expected: FAIL, module does not exist.

- [ ] **Step 3: Implement `src/render.mjs`**

Implement `renderBook`: read chapters in manifest order, call `rewriteLinks`, then convert to HTML with `markdown-it`; inject `id` on `h1`–`h4` using the same slug rules as `buildAnchorMap`; wrap `mermaid` fences in `<div class="mermaid">`. Generate a title page (title, subtitle, date placeholder) and a `id="book-toc"` block grouped by `part`, with chapter entries from the validated `title` field and section entries from `##` headings. TOC entries are `<a href="#anchor">`. Place the body in `id="book-body"`. Inject `MERMAID_RUNTIME` and pagination CSS (`page-break-before: always` before `h1`, except the first chapter and title page; `.mermaid svg { max-width: 100%; height: auto; }`). Return `RenderResult`: `headingCount` is the total number of `h1`–`h4` headings, and `internalLinkCount` is the total number of internal link instances in the PDF (rewritten body links plus TOC links, both emitted as `<a href="#...">`).

- [ ] **Step 4: Implement `src/mermaid-runtime.mjs`**

Export the `MERMAID_RUNTIME` string: call `mermaid.initialize({ startOnLoad: false, theme: 'default' })`, invoke `mermaid.run()` on `window.addEventListener('load')`, set `data-mermaid-done="1"` on `<body>` on success, and set `data-mermaid-error` with the message on failure. No CDN URLs; the Mermaid browser bundle is copied next to the output at build time and loaded via a relative path.

- [ ] **Step 5: Run tests to confirm success**

Run: `cd /d/UTLK/tools/pdf && bun test tests/render.test.mjs`
Expected: PASS (3 tests).

- [ ] **Step 6: Commit**

```bash
git add tools/pdf/src/render.mjs tools/pdf/src/mermaid-runtime.mjs tools/pdf/tests/render.test.mjs
git commit -m "feat(pdf): implement HTML rendering and clickable TOC"
```

---

### Task 4: PDF printing and post-build self-check

**Files:**
- Create: `tools/pdf/src/print.mjs`
- Create: `tools/pdf/verify.py`
- Create: `tools/pdf/tests/print.test.mjs`

**Interfaces:**
- Consumes: `BuildConfig` (Task 1); `renderBook` output (Task 3).
- Produces: `printPdf(html: string, config: BuildConfig, assetsDir: string): Promise<void>`; `verify.py` CLI is `python verify.py <pdf> <manifest> --expected-links <n>`, exit code 0 means pass.

- [ ] **Step 1: Write failing tests**

```js
// tests/print.test.mjs
import { test, expect } from 'bun:test';
import { buildPrintOptions } from '../src/print.mjs';

test('buildPrintOptions uses A4, background graphics and margins', () => {
  const opts = buildPrintOptions();
  expect(opts.format).toBe('A4');
  expect(opts.printBackground).toBe(true);
  expect(opts.margin).toEqual({ top: '18mm', bottom: '18mm', left: '18mm', right: '18mm' });
});

test('buildPrintOptions enables the outline and page footer', () => {
  const opts = buildPrintOptions();
  expect(opts.outline).toBe(true);
  expect(opts.displayHeaderFooter).toBe(true);
});
```

`verify.py` is exercised against a real PDF in the Task 5 end-to-end flow; no separate unit test here.

- [ ] **Step 2: Run tests to confirm failure**

Run: `cd /d/UTLK/tools/pdf && bun test tests/print.test.mjs`
Expected: FAIL, module does not exist.

- [ ] **Step 3: Implement `src/print.mjs`**

Export `buildPrintOptions()` returning the fixed values above. `printPdf` writes HTML to a temp directory, copies the browser bundle from `node_modules/mermaid/dist/` alongside it, opens the `file://` page with `chromium.launch({ channel: 'chrome', headless: !config.headed })`, waits for `body[data-mermaid-done="1"]` or `body[data-mermaid-error]` (throwing on the latter), then calls `page.pdf({ ...buildPrintOptions(), path: config.outPath })`. Ensure the output directory exists and close the browser on exit.

- [ ] **Step 4: Implement `verify.py`**

CLI: `python verify.py <pdf> <manifest> --expected-links <n> [--expected-targets <json>] [--headings <count>]`. Open the PDF with PyMuPDF: page count must be positive; `doc.get_toc()` must contain each manifest chapter's H1 text (matched after stripping the `Chapter N:` prefix), exiting 1 and listing missing titles otherwise; if `--headings` is given, the outline must have at least that many entries; internal links use the **unique target set** as the invariant — Chrome splits a wrapping link into multiple annotations, so the raw annotation count differs from the render-side `href="#..."` count, and `--expected-links` means unique targets, with `--expected-targets` enabling exact set comparison (raw count printed for information only); mismatches exit 1 with actual values; every internal link must resolve to an outline entry or anchor, with orphan links exiting 1. Derive all counts from the manifest, never hard-code them. All messages and errors use English. Consequently Task 5 passes the rendered heading count as `--headings` and writes the unique target list to a temporary JSON passed via `--expected-targets` (see "Self-check invariant" in `tools/pdf/README.md`).

- [ ] **Step 5: Run tests to confirm success**

Run: `cd /d/UTLK/tools/pdf && bun test tests/print.test.mjs`
Expected: PASS (2 tests).

- [ ] **Step 6: Commit**

```bash
git add tools/pdf/src/print.mjs tools/pdf/verify.py tools/pdf/tests/print.test.mjs
git commit -m "feat(pdf): implement Chrome printing and PyMuPDF self-check"
```

---

### Task 5: Orchestration entry, reusability verification and book delivery

**Files:**
- Create: `tools/pdf/build.mjs`
- Create: `tools/pdf/README.md`
- Modify: `.gitignore` (complete it here if Task 1 has not done so)

**Interfaces:**
- Consumes: `loadConfig`, `loadManifest` (Task 1); `buildAnchorMap`, `rewriteLinks` (Task 2); `renderBook` (Task 3); `printPdf` (Task 4).
- Produces: executable entry point `bun run tools/pdf/build.mjs --root <dir> [--manifest <path>] [--out <path>] [--title <str>] [--headed]`; output `<root>/build/<title>.pdf`.

- [ ] **Step 1: Write the reusability end-to-end test**

```js
// tests/e2e.test.mjs
import { test, expect } from 'bun:test';
import { spawnSync } from 'node:child_process';

test('build entry generates a PDF for a different book root', () => {
  const root = 'tests/fixtures/mini-book';
  const out = `${root}/build/mini-e2e.pdf`;
  const r = spawnSync('bun', ['run', 'build.mjs', '--root', root, '--title', 'Mini Book', '--out', out],
    { cwd: 'tools/pdf', encoding: 'utf8' });
  expect(r.status).toBe(0);
  expect(r.stdout).toContain('Build complete');
});
```

Add one `.md` cross-reference and one Mermaid block to the two mini-book chapters to cover the full pipeline.

- [ ] **Step 2: Run tests to confirm failure**

Run: `cd /d/UTLK/tools/pdf && bun test tests/e2e.test.mjs`
Expected: FAIL, entry point does not exist.

- [ ] **Step 3: Implement `tools/pdf/build.mjs`**

Flow: parse config → load manifest → `buildAnchorMap` → call `rewriteLinks` per chapter and pass to `renderBook` to obtain `RenderResult` → pass `result.html` to `printPdf` → call `python verify.py <out> <manifest> --expected-links <result.internalLinkCount> --headings <result.headingCount>` via `spawnSync` → on self-check failure delete the output and exit non-zero → on success print `Build complete: <path>`. All messages use English.

- [ ] **Step 4: Run the end-to-end test to confirm success**

Run: `cd /d/UTLK/tools/pdf && bun test tests/e2e.test.mjs`
Expected: PASS (1 test), and `tests/fixtures/mini-book/build/mini-e2e.pdf` exists.

- [ ] **Step 5: Write `tools/pdf/README.md`**

Document in English: one-time dependency installation, option list, example command for this book, manifest format, reuse instructions and troubleshooting order for self-check failures. Example commands point to this book, while making clear that the scripts are decoupled from paths.

- [ ] **Step 6: Run all tests and commit**

Run: `cd /d/UTLK/tools/pdf && bun test`
Expected: all PASS.

```bash
git add tools/pdf/build.mjs tools/pdf/README.md tools/pdf/tests/e2e.test.mjs tools/pdf/tests/fixtures/
git commit -m "feat(pdf): add build entry point and reusability verification"
```

- [ ] **Step 7: Run a real build of this book and spot-check manually**

Run in order:

```bash
cd /d/UTLK && python linux-kernel-internals-6.18/tools/validate.py --all
cd /d/UTLK/tools/pdf && bun run build.mjs --root ../../linux-kernel-internals-6.18 --title "Understanding the Linux Kernel 6.18 Internals"
```

Confirm: the output PDF exists; self-check passes; manually spot-check TOC navigation, in-book cross-reference jumps and at least three rendered Mermaid diagrams. Keep the artifact on disk for user review but do not commit it.

---
