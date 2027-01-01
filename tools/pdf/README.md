# PDF Book Build Tooling

Renders a set of Markdown chapters into a PDF with a title page, clickable table of contents, cross-chapter references, and Mermaid diagrams, then runs a PyMuPDF self-check on the written file. The scripts are decoupled from any specific book: supply a book root directory and a chapter manifest to build another book. The book-specific paths in the examples below are illustrative only.

## One-time dependencies

- **Bun**: runs the build and tests.
- **Python 3 + PyMuPDF**: runs the self-check script `verify.py` (`pip install pymupdf`).
- **Google Chrome (stable)**: the print module launches the local Chrome installation with `channel: 'chrome'`; it is not installed via npm.

Run once from the tooling directory:

```bash
cd tools/pdf
bun install
```

Dependency versions are pinned in `package.json`; refresh the lock file with `bun install` rather than editing version prefixes by hand.

## Command and options

```bash
cd tools/pdf
bun run build.mjs --root <book root> [options]
```

| Option | Required | Description |
| --- | --- | --- |
| `--root <dir>` | Yes | Book root directory; chapter files are stored relative to it |
| `--manifest <path>` | No | Chapter manifest; defaults to `<root>/tools/chapters.json` |
| `--out <path>` | No | Output PDF; defaults to `<root>/build/<title>.pdf` |
| `--title <str>` | No | Book title; defaults to `title` in `<root>/tools/book.json`, or the book root directory name if that file is absent |
| `--subtitle <str>` | No | Subtitle; defaults to `subtitle` in `<root>/tools/book.json`, or none |
| `--covers <str>` | No | Baseline line shown on the cover as `Covers <str>`; defaults to `covers` in `<root>/tools/book.json` |

Precedence for title, subtitle, and cover baseline: command-line options > `<root>/tools/book.json` > `book.config.json` > defaults. Output is written under `<root>/build/`, which is excluded by `.gitignore` and not version-controlled.

### Book metadata: `tools/book.json`

A book may place metadata in `<root>/tools/book.json` as the default source for its title, subtitle, and baseline line:

```json
{
  "title": "Book title",
  "subtitle": "A short subtitle",
  "covers": "Platform 1.2 (arch)"
}
```

`title` and `covers` are required non-empty strings; `subtitle` is optional. A missing required field or a parse error aborts the build and names the file. Without this file the legacy defaults apply (title taken from the book root directory name). The default output is `<root>/build/<title>.pdf`, with no version suffix in the filename.

### Example for this book

```bash
cd tools/pdf
python ../../linux-kernel-internals/tools/validate.py --all --mermaid --kernel-root ../../linux-7.4
bun run build.mjs --root ../../linux-kernel-internals
```

Passing only `--root` is sufficient: title, subtitle, and cover baseline all come from `<root>/tools/book.json`, and the output is `linux-kernel-internals/build/Linux Kernel Internals.pdf`.

The entry point can be invoked from any directory as long as `--root`, `--manifest`, and `--out` resolve correctly; all default paths are resolved relative to `--root`.

### Standalone Mermaid syntax check

`check-mermaid.mjs` extracts ```` ```mermaid ```` fenced blocks from Markdown and parses each raw source with `mermaid.parse()` in local Chrome (with no normalization):

```bash
bun tools/pdf/check-mermaid.mjs linux-kernel-internals/*.md
```

Exit code 0 means every fence parses under Mermaid 13; on failure it prints one `FAIL <file>:<line>: <error>` line per problem and exits 1. Both `validate.py --all --mermaid` and single-chapter `validate.py --mermaid <chapter>` invoke the same check internally.

## Chapter manifest format

`chapters.json` is a non-empty JSON array whose entries have the following fields:

```json
[
  { "number": 1, "file": "01-first-chapter.md", "title": "First chapter", "part": "I — Fixture" }
]
```

- `number`: integer, unique and strictly increasing; determines the chapter anchor `ch<NN>`.
- `file`: chapter file path relative to the book root.
- `title`: must match the source H1 text exactly after the `Chapter N:` prefix is removed (both colon and dash variants are accepted).
- `part`: part name used for grouping in the table of contents.

Section headings (`##`) enter the table of contents and receive `h-<N>-<slug>` anchors; `###` and `####` receive anchors only. Relative `.md` links inside the book (optionally carrying `#fragment`) are rewritten to PDF internal anchors; links inside fenced code blocks and inline code are left untouched.

### Mermaid source normalization (in memory only)

All book source files are now valid Mermaid 13 syntax directly (verified by `check-mermaid.mjs`). The render stage still applies the following in-memory normalization as a fallback for older drafts; **source Markdown is never rewritten**:

- `sequenceDiagram` message and note lines: replace semicolons `;` in the description text after the colon with commas `,` (Mermaid treats `;` as a statement separator and reports "Expected an arrow"). Only the text after the colon on message/note lines is changed; other semicolons (such as `classDef off stroke-dasharray: 5 5;` in flowcharts) are preserved.
- Dot edge labels `|"." or ".."|` are replaced with the text label `|dot or dotdot|` to avoid quoted-label parse errors.

This normalization lives in `normalizeMermaidSource()` in `src/render.mjs` and applies only when a ```` ```mermaid ```` fence is turned into a `<div class="mermaid">` element; source files and the manifest are unaffected.

### Self-check invariant

`verify.py` judges **the exact set of unique internal link targets**, not the raw link-annotation count: Chrome splits a single wrapping link into multiple annotations, so the raw annotation count does not match the number of `href="#..."` instances on the render side. The entry point writes the unique target list from the render result to a temporary JSON file and passes it explicitly via `--expected-targets` to `verify.py` for exact set comparison; without that set, the check falls back to comparing the number of unique targets. `--expected-links` means "number of unique targets"; the raw annotation count is printed for information only. Every link is still checked for target validity (orphan links).

## Reusing the tooling

1. Prepare a book directory with `tools/chapters.json` and chapter Markdown in the manifest format.
2. Run the build command above, passing `--root`, `--title`, `--out` as needed.
3. The entry point handles configuration parsing → manifest loading → anchor mapping → rendering → Chrome printing → `verify.py` self-check; on success it prints the output path.

`tools/pdf/tests/fixtures/mini-book/` is a minimal reuse example; the end-to-end test uses it to exercise the full pipeline (including `.md` cross-references and Mermaid diagrams).

## Troubleshooting self-check failures

On failure the output PDF is deleted. Diagnose in this order:

1. Read the stderr messages, and determine whether the failure is a link-count mismatch, a missing chapter, an insufficient outline, or an orphan link.
2. Check that each manifest `title` matches the chapter's H1, that chapter files exist, and that numbers are unique and strictly increasing.
3. Check that `.md` cross-reference targets exist; a rewrite failure reports `<source file>:<line>` and the original target.
4. For a Mermaid rendering failure, inspect the syntax of the corresponding ```` ```mermaid ```` fence; the print stage reports this explicitly.
5. Re-run the self-check manually and compare unique target counts:
   `python verify.py <pdf> <manifest> --expected-links <n> --headings <count>`;
   if it reports a target-set mismatch, pass the unique target list extracted on the render side with `--expected-targets <targets.json>` for exact comparison.
6. Confirm that Google Chrome and PyMuPDF are installed locally; use `--headed` to observe browser rendering if needed.

## Tests

```bash
cd tools/pdf
bun test
```

The end-to-end test builds the mini-book PDF for real and independently runs `verify.py` to double-check it.
