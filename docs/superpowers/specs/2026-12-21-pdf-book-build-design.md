# Design: Build the Linux 6.18 Internals documents into a single PDF

Date: 2026-12-21
Status: Pending user approval

## Intent and rationale

The existing `linux-kernel-internals-6.18/` directory is a 31-chapter Markdown book with a stable structural validator and manifest, but no way to package it into a single durable PDF. The user needs a script that builds this book as a PDF with a usable in-PDF table of contents (TOC). The user further confirmed that the TOC must be functional inside the PDF, not merely a build-time index, and that clickable cross-references are preferred.

The deliverable is therefore the **build script**, not new book content. It must be repeatable: re-running after chapter edits produces an updated PDF with no manual steps.

## Audience and reading contract

The operator is the book author on the local Windows + Git Bash environment. Readers are systems programmers and kernel contributors familiar with C and Unix semantics, navigating via the PDF reader's TOC, bookmarks and cross-references. Body text stays in English, with the x86_64 scope and Linux 6.18 baseline unchanged.

## Goals

1. Provide a one-command build pipeline producing a single PDF from 31 Markdown chapters.
2. Open the PDF with a minimal generated title page and clickable TOC organized as "Part → Chapter → Section", able to jump to any chapter or subsection.
3. Generate the PDF reader's bookmark/outline panel from the heading hierarchy so navigation works even with the TOC page closed.
4. Rewrite the 834 existing `.md` cross-reference links across the 31 chapters as PDF internal links that jump to the target chapter or section.
5. Render the 79 Mermaid diagrams as actual graphics rather than code blocks or blanks.
6. Leave source Markdown files, `tools/validate.py` and `tools/chapters.json` unmodified.
7. Fail explicitly: missing manifest chapters, unresolvable links and Mermaid rendering errors must abort with a location report; never emit a silently incomplete PDF.
8. Reusable: supply book root, manifest path, output path and title-page info via CLI or config; never hard-code this book's filenames, chapter count or title; the tool must run on any book following the same manifest format and Markdown conventions.

## Non-goals

- No alphabetical glossary index at the end; the user explicitly asked for a TOC.
- No interactive HTML book, EPUB or other formats.
- Do not edit chapter prose, reorder chapters or split volumes.
- Do not install a TeX distribution or pandoc.
- No network access at build time; dependencies are fetched only during one-time setup.
- Do not commit the generated PDF to git.

## Constraints

- Available locally: Chrome and Edge, Playwright browser cache, Node 22, Bun, Python 3.13 and PyMuPDF (`fitz`).
- Not available locally: pandoc, any TeX engine, Python Markdown library, Python Playwright package, `mermaid-cli`, Graphviz.
- Book size: 31 chapters + README, ~332,000 words, 79 Mermaid code blocks, 866 links to `.md` files.
- `tools/chapters.json` is the single source of truth for chapter order and part membership; displayed chapter titles come from source H1s (e.g. `# Chapter 1: Architecture overview`) and section titles from `## N.M` / `### N.M.K`. The manifest `title` field is used for consistency validation (must match after stripping the `Chapter N:` prefix), not to override displayed text.
- `README.md` is excluded from the PDF body: it duplicates the TOC, contains maintainer-oriented build notes, and its reading guide and concept spine are covered in Chapter 1. The script generates a minimal title page and TOC instead, with the 31 manifest chapters as the body. Regex link rewriting covers the 834 `.md` links in those chapters; the 32 links in README are out of scope.
- Package management follows the user convention: install all npm packages through Bun.

## Options

### Option A — HTML intermediate + Chrome printing (selected)

One build script reads `chapters.json`, concatenates the 31 chapters in manifest order and converts them to HTML; generates heading anchors, rewrites `.md` links to PDF internal anchors; injects local mermaid.js to render diagrams in the browser; generates a TOC page; finally prints to PDF via Playwright driving Chrome. Chrome derives the bookmark outline from the heading hierarchy and the TOC page provides visible clickable navigation.

Trade-off: reuses existing local tools, gives direct control over links, anchors and pagination, and leaves source Markdown untouched. Cost: one-time installation of mermaid.js and a Markdown parser, plus CSS pagination tuning for 79 diagrams and ~330,000 words.

### Option B — Pandoc + LaTeX

Best typographic quality with mature TOC and bookmark machinery. Trade-off: requires a multi-GB TeX distribution, the Mermaid filter still depends on Node, and cross-file links need the same concatenation and rewriting work. Introducing four toolchains for one PDF is disproportionate.

### Option C — Pure Python + PyMuPDF

No new dependencies and direct control over bookmarks and links. Trade-off: PyMuPDF has no Markdown layout engine, so pagination, styling and Mermaid rendering must be hand-built — fragile and costly to maintain at this book's scale.

### Variant — Sphinx

Sphinx is not installed, its native input is reStructuredText (requiring MyST for the existing Markdown), PDF output still goes through LaTeX, and Mermaid extensions still depend on Node. Its TOC and cross-reference machinery is mature, but for "just one PDF" it adds a layer on top of Option B rather than reducing tooling.

**Conclusion:** Choose Option A. It is the only path that covers TOC, bookmarks, cross-references and Mermaid with the tools already available.

## Decided implementation

### Build script and tech stack

Create `tools/pdf/` with `package.json` (exact versions of `playwright`, `mermaid` and `markdown-it` installed via Bun), the `build.mjs` entry point and a locally vendored Mermaid browser bundle. Use a single Node/Bun stack because Mermaid is a JS library, Playwright's Node API can drive the installed Chrome, `markdown-it` covers the book's syntax, and the existing Python validator stays untouched. If the implementer finds a Python route equally reliable, they may propose a replacement with justification.

### Reusability interface

- Provide a CLI entry accepting at least: book root (required), manifest path (default `<root>/tools/chapters.json`), output path (default `<root>/build/<title>.pdf`), title and subtitle (derived from manifest or config by default).
- Chapter order, titles, part membership and filenames all come from the manifest; no hard-coded strings such as `01-architecture-overview.md` or `31` in scripts.
- Centralize configurable title-page text, footer wording and similar values in one optional config file (e.g. `tools/pdf/book.config.json`), falling back to sensible defaults.
- Heading slug algorithm, anchor naming and link rewriting rules are uniform for any book, independent of this book's content.
- Document the invocation for this book in `tools/pdf/README.md` or the book README as a reuse example; sample commands point to this book, while the scripts stay path-independent.

### Anchors and link rewriting

- Assign a stable anchor per chapter (e.g. `ch01`) and a globally unique slug per heading by explicit rules, building a "(file + heading) → anchor" map.
- Traverse all `.md` links in the book (including `#fragment` forms) and rewrite them to `#anchor` via the map.
- Record any unresolvable link target or fragment as an error and abort the build, reporting the source file and line number.
- The validator's existing manifest link checks may inform parsing rules, but the validator itself must not be modified.
- TOC and bookmark labels come from source heading text; manifest `title` is used only for consistency validation (see "Constraints"), aborting with a report on mismatch rather than silently choosing one.

### TOC and bookmarks

- Generate a visible TOC at the front of the PDF with hierarchy "Part → Chapter → first-level section (`## N.M`)", each entry a clickable link. Whether to expand to `### N.M.K` is left to the implementer based on final page count, but the TOC must not become too long to navigate.
- Chrome generates the PDF bookmark outline from `h1`/`h2`/`h3` headings as a second navigation path alongside the TOC page.
- TOC page numbers: prefer resolving physical page numbers from internal link targets with PyMuPDF after PDF generation and backfilling them; if backfilling is unstable, omit page numbers while keeping clickable links and bookmarks — never display wrong page numbers. Implementer discretion.

### Mermaid rendering

- Vendor a pinned Mermaid ESM bundle and inject it into HTML at build time, avoiding CDN use.
- Wait until all Mermaid blocks have rendered (e.g. checking `data-processed`) before printing; abort on timeout or render error.
- Constrain diagram SVG max-width and scale proportionally to prevent page overflow.

### Layout and output

- A4 pages, moderate margins, page numbers in the footer; forced page break before each chapter for clear boundaries.
- Use a system font stack with no external fonts; monospace for code blocks; no syntax highlighting.
- Output `tools/pdf/build/linux-kernel-internals-6.18.pdf` as a generated artifact excluded from git; add the corresponding `.gitignore` entry.

### Verification

- Require `tools/validate.py --all` to pass before building.
- Post-build self-check: the PDF opens, page count is positive, bookmarks cover all 31 chapters and all generated heading levels (verified against the actual PDF outline, never hard-coded), and the internal link count matches the total source Markdown link count (multiple links may map to the same anchor, but every link instance must resolve).
- Spot-check at least once: TOC jumps, in-book cross-reference jumps and Mermaid diagram rendering.
- Reusability verification: run the script from a different path against a minimal temporary book (own manifest, a few chapters, at least one `.md` link and one Mermaid block) and confirm a correct PDF without changing the script; keep this fixture out of version control.

## Details deferred to the implementer

- Concrete CSS values, font stack, margins and pagination rules.
- Exact Mermaid version, heading slug algorithm and TOC expansion depth.
- Whether to backfill TOC page numbers and how.
- Error report format and exit-code conventions.
