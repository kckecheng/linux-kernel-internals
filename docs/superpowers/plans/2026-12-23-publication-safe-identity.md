# Publication-Safe Identity Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use subagent-driven-development (recommended) or executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Remove every author-machine path and repo-internal reference from reader-facing book text and tooling, and give the book a version-free identity (`Linux Kernel Internals` / `linux-kernel-internals`) whose 6.18 baseline lives only in one metadata file.

**Architecture:** One `tools/book.json` drives title, subtitle and baseline (`covers`) for both toolchains: `validate.py` derives the chapter stamp and README title check from it, `tools/pdf` reads it as build defaults and prints the baseline on the cover. Kernel-tree path and symbol checks take the tree location from `--kernel-root` / `KERNEL_ROOT` and, when omitted, report `source=skipped` instead of failing. A permanent leak rule in the validator rejects drive paths, local-tree phrasing, the old directory names, "workspace", and (chapters only) repo tooling filenames.

**Tech Stack:** Python 3.13 (`pathlib`, `re`, `argparse`), Bun + Node ESM (`bun test`), PyMuPDF (`pymupdf`), Playwright/Chrome.

**Spec:** `docs/superpowers/specs/2026-12-23-publication-safe-identity-design.md`

## Global Constraints

- Book directory is `linux-kernel-internals` (currently `linux-kernel-internals-6.18`); no `6.18` in any directory or filename.
- Metadata `linux-kernel-internals/tools/book.json`: `title` = `Linux Kernel Internals`, `subtitle` = `A Source-Grounded Guide`, `covers` = `Linux 6.18.x (x86_64)`. `title` and `covers` required non-empty strings; `subtitle` optional non-empty string; no `edition` field.
- Chapter stamp is derived as `"Validated against: " + covers` and must stay byte-identical to `Validated against: Linux 6.18.x (x86_64)` in all 31 chapters and the README.
- Default PDF output path is `<root>/build/<title>.pdf` → `build/Linux Kernel Internals.pdf`; `--out` still overrides.
- Leak regexes (exact): drive path `(?<![A-Za-z0-9])[A-Za-z]:[\\/]`; local directory name `(?<![A-Za-z0-9-])linux-6\.18\b|linux-kernel-internals-6\.18` (IGNORECASE); local-tree phrasing `\blocal\b(?:\s+\S+){0,4}\s+tree\b` (IGNORECASE); `\bworkspace\b` (IGNORECASE); chapters only: `chapters\.json|concepts\.json|book\.json|validate\.py|check-mermaid\.mjs`. README may mention `tools/validate.py`; chapters may not mention tooling files.
- Validator kernel tree: `--kernel-root DIR` (env fallback `KERNEL_ROOT`, CLI wins), no baked default; a supplied path that is not a directory fails; omitted → path and symbol checks skipped and PASS lines carry `source=skipped` (else `source=checked`).
- Historical records are never rewritten: `docs/superpowers/**`, `.workbuddy/memory/**`, `.superpowers/**` keep old names and paths.
- No new dependencies. JS tests run with `bun test` from `tools/pdf`; Python via `python`.
- English for tool docs/comments in `tools/pdf/README.md` and `tools/pdf/src/*.mjs`, matching `validate.py` (later standardized from the original Chinese convention for publication).

## Review Focus

- An `https://` URL in reader text must not be flagged as a drive-letter leak → positive fixture `tools/fixtures/url-valid.md` and full-book run in Task 6.
- A book or fixture without `tools/book.json` must keep old defaults (title = root basename, null subtitle/covers) → config test in Task 7 and cover render test in Task 8.
- Blank/whitespace or missing metadata values must fail loudly instead of rendering an empty `Covers` line → config tests in Task 7; validator negative check in Task 2.
- A Windows backslash drive path (`E:\work\linux`) must be caught like `D:/...` → `leak-invalid.md` carries both forms in Task 6.
- README identity drift (wrong H1, or `covers` missing) must fail the validator, not pass silently → negative checks in Task 2.

---

### Task 1: Rename the book directory

**Files:**
- Move: `linux-kernel-internals-6.18/` → `linux-kernel-internals/`
- Modify: `.gitignore`, `tools/pdf/README.md`, `linux-kernel-internals/README.md`

**Interfaces:**
- Produces: book directory `linux-kernel-internals/`; all later tasks use paths under it.

- [ ] **Step 1: Move the directory**

Run: `git mv linux-kernel-internals-6.18 linux-kernel-internals`

- [ ] **Step 2: Update live path references**

- `.gitignore`: change `linux-kernel-internals-6.18/build/` to `linux-kernel-internals/build/`.
- `tools/pdf/README.md`: replace every `linux-kernel-internals-6.18` with `linux-kernel-internals` (three example lines: validate command, `--root`, standalone `check-mermaid.mjs` glob).
- `linux-kernel-internals/README.md`: replace every `linux-kernel-internals-6.18` with `linux-kernel-internals` (three command lines in the Validation section; rewritten again in Task 5).

- [ ] **Step 3: Remove the stale generated PDF**

Run: `rm "linux-kernel-internals/build/Understanding the Linux Kernel 6.18 Internals.pdf"` (generated file, gitignored; rebuilt in Task 10).

- [ ] **Step 4: Verify**

Run: `cd linux-kernel-internals && python tools/validate.py --all`
Expected: exit 0, last line `PASS --all chapters=31 words=331711`.

Run: `cd ../tools/pdf && bun test`
Expected: `45 pass`, `0 fail`.

Run (from `D:/UTLK`): `grep -rn "linux-kernel-internals-6.18" . --exclude-dir=node_modules --exclude-dir=.git --exclude-dir=.workbuddy --exclude-dir=.superpowers --exclude-dir=.worktrees --exclude-dir=docs`
Expected: no output.

- [ ] **Step 5: Commit**

```bash
git add -A
git commit -m "refactor: rename book directory to linux-kernel-internals"
```

---

### Task 2: Book metadata and identity checks in the validator

**Files:**
- Create: `linux-kernel-internals/tools/book.json`
- Modify: `linux-kernel-internals/tools/validate.py` (constants ~line 23–28; `validate_chapter` ~372–494; `check_readme` ~497–511; `main` ~620–656)
- Modify: `linux-kernel-internals/README.md` (lines 1–5)

**Interfaces:**
- Produces: `load_book_meta() -> dict` (cached; keys `title`, optional `subtitle`, `covers`; raises `ValueError` whose message names `book.json`); `stamp_line() -> str` returning `"Validated against: " + covers`.
- Consumed later by Task 3–6 (`stamp_line()` used in chapter and README checks).

- [ ] **Step 1: Create `linux-kernel-internals/tools/book.json`**

```json
{
  "title": "Linux Kernel Internals",
  "subtitle": "A Source-Grounded Guide",
  "covers": "Linux 6.18.x (x86_64)"
}
```

- [ ] **Step 2: Load and validate metadata in `validate.py`**

Add after `CONCEPTS_PATH = SCRIPT_DIR / "concepts.json"`: `BOOK_META_PATH = SCRIPT_DIR / "book.json"`. Add `_BOOK_META_CACHE = None` beside the other caches, and replace the `STAMP = "..."` constant with:

```python
def load_book_meta():
    """Load and cache tools/book.json; raise ValueError naming the file on bad input."""
    global _BOOK_META_CACHE
    if _BOOK_META_CACHE is None:
        try:
            with BOOK_META_PATH.open("r", encoding="utf-8") as handle:
                meta = json.load(handle)
        except (OSError, ValueError) as exc:
            raise ValueError("cannot read %s: %s" % (BOOK_META_PATH.name, exc))
        if not isinstance(meta, dict):
            raise ValueError("%s must be a JSON object" % BOOK_META_PATH.name)
        for key in ("title", "covers"):
            value = meta.get(key)
            if not isinstance(value, str) or not value.strip():
                raise ValueError("%s: missing non-empty '%s'" % (BOOK_META_PATH.name, key))
        subtitle = meta.get("subtitle")
        if subtitle is not None and (not isinstance(subtitle, str) or not subtitle.strip()):
            raise ValueError("%s: 'subtitle' must be a non-empty string when present" % BOOK_META_PATH.name)
        _BOOK_META_CACHE = meta
    return _BOOK_META_CACHE


def stamp_line():
    """Return the exact validated-against line chapters and README must carry."""
    return "Validated against: %s" % load_book_meta()["covers"]
```

- [ ] **Step 3: Use the derived stamp and title check**

- In `validate_chapter`: replace `if STAMP not in stamps:` with `stamp = stamp_line()` and `if stamp not in stamps:`; the reason string uses `stamp`.
- In `check_readme`: same replacement for the stamp check; then add before `return reasons`:

```python
    lines = text.splitlines()
    expected_h1 = "# %s" % load_book_meta()["title"]
    if (lines[0].rstrip() if lines else "") != expected_h1:
        reasons.append("title: first line must be '%s'" % expected_h1)
```

- In `main`, immediately after `args = parser.parse_args(argv)`:

```python
    try:
        load_book_meta()
    except ValueError as exc:
        print_fail("book.json", [str(exc)])
        return 1
```

- [ ] **Step 4: Rewrite the README head**

Replace the first five lines of `linux-kernel-internals/README.md` (old H1, deck line, stamp, blank lines) with:

```markdown
# Linux Kernel Internals

*A Source-Grounded Guide*

Covers Linux 6.18.x (x86_64)

Validated against: Linux 6.18.x (x86_64)
```

Keep the rest of the README (from `## Scope` onward) unchanged in this task.

- [ ] **Step 5: Verify**

- `cd linux-kernel-internals && python tools/validate.py --all` → exit 0, `PASS --all chapters=31 words=331711` (stamp unchanged, title matches, all 31 chapters still pass).
- Negative title: temporarily change README line 1 to `# Wrong title`, rerun → `FAIL README.md` containing `title: first line must be '# Linux Kernel Internals'`; restore the line.
- Negative metadata: temporarily delete the `"covers"` line from `tools/book.json` (keep valid JSON), rerun → `FAIL book.json` containing `missing non-empty 'covers'`; restore the line.

- [ ] **Step 6: Commit**

```bash
git add linux-kernel-internals/tools/book.json linux-kernel-internals/tools/validate.py linux-kernel-internals/README.md
git commit -m "feat(book): drive title and stamp from tools/book.json"
```

---

### Task 3: Kernel-tree option and skip semantics in the validator

**Files:**
- Modify: `linux-kernel-internals/tools/validate.py` (constant ~19–21, 28; `validate_chapter` ~407–438; `format_pass` ~514–522; `run_all` ~565–617; `main` ~620–656)

**Interfaces:**
- Produces: module global `KERNEL_ROOT` = `Path | None`; `--kernel-root DIR` CLI option, env fallback `KERNEL_ROOT`; `format_pass` and the `--all` summary end with `source=checked|skipped`.
- Consumed by Tasks 4–6 and 10 verification commands.

- [ ] **Step 1: Replace the hard-coded constant**

Replace lines 19–21 (`# Fixed by the plan...` and `KERNEL_ROOT = Path("D:/UTLK/linux-6.18")`) with:

```python
# Set by main() from --kernel-root or the KERNEL_ROOT environment variable.
# None means the source checks (path existence, symbol index) are skipped.
KERNEL_ROOT = None
```

- [ ] **Step 2: Skip source checks when no tree is given**

In `validate_chapter`, right after the loop that fills `path_tokens` and `symbol_tokens` (before `for token in path_tokens:`), insert:

```python
    if KERNEL_ROOT is None:
        path_tokens = []
        symbol_tokens = []
```

Leave both loops unchanged (they now no-op, so `paths`/`symbols` counts stay 0 when skipped).

- [ ] **Step 3: Report source mode in PASS lines**

```python
def format_pass(name, counts):
    source = "checked" if KERNEL_ROOT is not None else "skipped"
    return "PASS %s words=%d mermaid=%d links=%d paths=%d symbols=%d source=%s" % (
        name, counts["words"], counts["mermaid"], counts["links"],
        counts["paths"], counts["symbols"], source)
```

In `run_all`, replace the final print with:

```python
    source = "checked" if KERNEL_ROOT is not None else "skipped"
    print("PASS --all chapters=%d words=%d source=%s" % (len(manifest), total_words, source))
```

- [ ] **Step 4: Add the CLI option**

In `main`: first line after `def main(argv=None):` add `global KERNEL_ROOT`; register after `--mermaid`:

```python
    parser.add_argument("--kernel-root", metavar="DIR",
                        help="Linux 6.18.x source tree for path and symbol checks "
                             "(env KERNEL_ROOT); omitted skips those checks")
```

After `args = parser.parse_args(argv)` and before `manifest = load_manifest()` (keeping the metadata try/except from Task 2 first), add:

```python
    raw_kernel_root = args.kernel_root or os.environ.get("KERNEL_ROOT")
    if raw_kernel_root:
        candidate = Path(raw_kernel_root)
        if not candidate.is_dir():
            print_fail("--kernel-root", ["not a directory: %s" % raw_kernel_root])
            return 1
        KERNEL_ROOT = candidate
```

- [ ] **Step 5: Verify**

- `cd linux-kernel-internals && python tools/validate.py --all` → last line `PASS --all chapters=31 words=331711 source=skipped`, exit 0.
- `python tools/validate.py --all --kernel-root ../linux-6.18` → all 31 chapters PASS with `paths>`0, `symbols>`0 and `source=checked`; last line `... source=checked`, exit 0.
- `KERNEL_ROOT=../linux-6.18 python tools/validate.py --all` → `source=checked`, exit 0.
- `python tools/validate.py --all --kernel-root ../no-such-tree` → `FAIL --kernel-root`, `not a directory`, exit 1.
- `python tools/validate.py --fixture tools/fixtures/concept-spine-valid.md` → `PASS ...`, exit 0.

- [ ] **Step 6: Commit**

```bash
git add linux-kernel-internals/tools/validate.py
git commit -m "refactor(validator): take kernel tree from --kernel-root or KERNEL_ROOT"
```

---

### Task 4: Sweep chapter prose

**Files:**
- Modify: `linux-kernel-internals/01-architecture-overview.md`, `02-x86-64-hardware-foundations.md`, `14-slab-and-object-allocators.md`, `15-process-address-space.md`, `16-reclaim-and-swap.md`, `18-virtual-filesystem.md`, `19-page-cache-and-writeback.md`, `20-block-layer.md`, `21-filesystems.md`, `22-file-io-and-io-uring.md`, `23-device-model-and-drivers.md`, `24-char-and-block-drivers.md`, `25-iommu-and-dma.md`, `26-namespaces-and-cgroups.md`, `27-security-and-hardening.md`, `28-tracing-and-observability.md`, `29-virtualization.md`, `30-modules-and-livepatch.md`, `31-kernel-development-and-rust.md`
- Modify: nothing else; README is Task 5.

**Interfaces:**
- Consumes: nothing from code; acceptance is the regex sweep below plus Task 3's validator command.

- [ ] **Step 1: Apply the exact replacements**

`01-architecture-overview.md` (9 replacements):

| Search | Replace |
|---|---|
| `what the tree at ` + backtick + `D:/UTLK/linux-6.18` + backtick + ` contains, which version produced it` | `what the Linux 6.18.x source tree contains, which version produced it` |
| `The kernel is Linux 6.18.x, and the source of truth is the local tree at ` + backtick + `D:/UTLK/linux-6.18` + backtick + `. The top-level` | ``The kernel is Linux 6.18.x, and the source of truth is the upstream Linux 6.18.x source tree — obtainable from kernel.org as the `v6.18` tag or the corresponding release tarball. The top-level`` |
| `The local tree's top-level ` + backtick + `Makefile` + backtick + ` opens with the lines` | `The 6.18 tree's top-level ` + backtick + `Makefile` + backtick + ` opens with the lines` |
| `**the source tree at ` + backtick + `D:/UTLK/linux-6.18` + backtick + ` defines what the kernel can do;` | `**the Linux 6.18 source tree defines what the kernel can do;` |
| `checked against the local tree at ` + backtick + `D:/UTLK/linux-6.18` + backtick + `. A chapter-stamp line` | `checked against the upstream Linux 6.18.x source tree. A chapter-stamp line` |
| `an exact search in the local tree before writing prose` | `an exact search in the 6.18 source tree before writing prose` |
| `and the source tree at ` + backtick + `D:/UTLK/linux-6.18` + backtick + ` is the authority for every name in them` | `and the upstream Linux 6.18.x source tree is the authority for every name in them` |
| `The registry in ` + backtick + `tools/concepts.json` + backtick + ` is the canonical source of this mapping; the table below is its book-facing presentation, with the owner and consumer values reproduced verbatim from that registry.` | `The table below is the canonical statement of the mapping in this book; the chapters that own and consume each invariant carry the matching concept markers and links.` |

`02-x86-64-hardware-foundations.md`:
- `anchored in the 6.18 source tree at ` + backtick + `D:/UTLK/linux-6.18` + backtick + `; the reference configuration` → `anchored in the upstream Linux 6.18.x source tree; the reference configuration`

`14-slab-and-object-allocators.md`:
- `was checked against the verified tree at ` + backtick + `D:/UTLK/linux-6.18` + backtick + `. The absence` → `was checked against the Linux 6.18 source tree. The absence`

`15-process-address-space.md`:
- `Every relative link in this document names a file listed in ` + backtick + `tools/chapters.json` + backtick + `. There are no external image assets;` → `Every relative link in this document names a chapter file of this book. There are no external image assets;`

`16-reclaim-and-swap.md`:
- `checked against the Linux 6.18 tree at ` + backtick + `D:/UTLK/linux-6.18` + backtick + `. Line numbers` → `checked against the Linux 6.18 source tree. Line numbers`

`18-virtual-filesystem.md`:
- `The source of truth is the local Linux 6.18 tree. The reference configuration` → `The source of truth is the Linux 6.18 source tree. The reference configuration`
- `This chapter uses only relative links to chapter files listed in ` + backtick + `tools/chapters.json` + backtick + `, so the cross-references` → `This chapter uses only relative links to chapter files of this book, so the cross-references`

`19`–`30` (all occurrences in each file):
- `the local Linux 6.18 tree` → `the Linux 6.18 source tree` (ch19, 20, 21, 22, 23, 24, 25, 26, 27, 28, 29, 30)
- ch19 only: `were checked against the local 6.18 tree.` → `were checked against the 6.18 source tree.`
- ch20, 21, 22, 23 only: `The official documentation in the local tree that matches this chapter is` → `The official documentation in the 6.18 source tree that matches this chapter is`

`31-kernel-development-and-rust.md`:
- `travels from a local tree into an official release` → `travels from a developer's tree into an official release`

Do not touch legitimate uses of the word "local" ("local variable", "local interface", "local result").

- [ ] **Step 2: Verify chapters are clean**

Run from `linux-kernel-internals`:

```bash
python - <<'EOF'
import re, glob
pats = [r"\blocal\b(?:\s+\S+){0,4}\s+tree\b", r"(?<![A-Za-z0-9])[A-Za-z]:[\\/]",
        r"(?<![A-Za-z0-9-])linux-6\.18\b", r"\bworkspace\b",
        r"chapters\.json|concepts\.json|book\.json|validate\.py|check-mermaid\.mjs"]
bad = [(f, p) for f in sorted(glob.glob("*.md")) if f != "README.md"
       for p in pats if re.search(p, open(f, encoding="utf-8").read(), re.I)]
print(bad or "chapters clean")
EOF
```

Expected: `chapters clean`.

- [ ] **Step 3: Verify validation still passes**

Run: `python tools/validate.py --all --kernel-root ../linux-6.18`
Expected: exit 0, `PASS --all chapters=31 words=<N> source=checked` (each chapter still within 10,000–15,000 words; `<N>` is close to 331,711 and is the value used in Task 5).

- [ ] **Step 4: Commit**

```bash
git add linux-kernel-internals/*.md
git commit -m "docs(book): replace author-machine references with the 6.18 source tree"
```

---

### Task 5: Rewrite the README for readers

**Files:**
- Modify: `linux-kernel-internals/README.md` (Scope paragraph; Validation section through "Final inventory")

**Interfaces:**
- Consumes: `words=<N>` from Task 4's validator summary (goes into the Final inventory line).
- Produces: README that passes the Task 6 leak rule and Task 2 title/stamp checks.

- [ ] **Step 1: Fix the Scope sentence**

Replace `checked against the verified 6.18.x source tree.` with `checked against the upstream Linux 6.18.x source tree.`

- [ ] **Step 2: Replace the Validation section**

Replace everything from `## Validation` through the end of the "Final inventory" paragraph with (substitute `<N>` from Task 4):

````markdown
## Validation

Run the whole-book validator from the book directory:

```
python tools/validate.py --all
```

Without a kernel tree the validator performs the structural checks only and prints `source=skipped`. To include the source checks — every cited kernel path and symbol is looked up in a Linux 6.18.x tree — point `--kernel-root` (or the `KERNEL_ROOT` environment variable; the flag wins when both are set) at one:

```
python tools/validate.py --all --kernel-root /path/to/linux
```

Adding `--mermaid` also parses every `mermaid` fence with the real Mermaid parser in headless Chrome (requires `bun` or `node` and the optional PDF tooling's dependencies).

Final inventory: 32 root Markdown files (31 chapters plus this README). Total chapter word count: <N>, measured as whitespace-separated tokens (`str.split()`), which includes Markdown syntax, table pipes, and Mermaid tokens, so it is not a prose-only count.
````

- [ ] **Step 3: Verify**

- `grep -nE "D:/|linux-6\.18|local .*tree|workspace|UTLK|chapters\.json|concepts\.json" linux-kernel-internals/README.md` → no output.
- `cd linux-kernel-internals && python tools/validate.py --all --kernel-root ../linux-6.18` → exit 0, `source=checked`; the Final inventory number equals `<N>`.

- [ ] **Step 4: Commit**

```bash
git add linux-kernel-internals/README.md
git commit -m "docs(book): rewrite README validation section for readers"
```

---

### Task 6: Publication leak rule in the validator

**Files:**
- Modify: `linux-kernel-internals/tools/validate.py` (constants after `OBSOLETE_RES` ~line 92; `validate_chapter` before `return reasons, counts`; `check_readme` before `return reasons`)
- Create: `linux-kernel-internals/tools/fixtures/leak-invalid.md`, `linux-kernel-internals/tools/fixtures/url-valid.md`

**Interfaces:**
- Produces: `check_publication(text, include_tooling=False) -> list[str]` returning sorted distinct matched tokens; reasons formatted `publication: <tokens>`.

- [ ] **Step 1: Write the two fixtures**

`tools/fixtures/leak-invalid.md`:

````markdown
# Fixture: publication leak patterns

Validated against: Linux 6.18.x (x86_64)

The source tree lives at `D:/UTLK/linux-6.18`, with a second copy under E:\work\linux. The draft calls the tree the local tree, points at `tools/chapters.json`, and mentions the workspace.

```mermaid
flowchart LR
  A --> B
```
````

`tools/fixtures/url-valid.md`:

````markdown
# Fixture: https URL is not a drive path

Validated against: Linux 6.18.x (x86_64)

The release is announced at https://www.kernel.org/ and mirrored elsewhere.

```mermaid
flowchart LR
  A --> B
```
````

- [ ] **Step 2: Verify the fixtures fail / pass as intended (rule not yet implemented)**

Run: `cd linux-kernel-internals && python tools/validate.py --fixture tools/fixtures/leak-invalid.md`
Expected now: PASS (exit 0) — proving the fixture carries no other violation; after Step 3 it must FAIL.

Run: `python tools/validate.py --fixture tools/fixtures/url-valid.md`
Expected: PASS (exit 0).

- [ ] **Step 3: Add the rule**

After `OBSOLETE_RES = [...]` add:

```python
# Publication rules: reader-facing text must not leak author-machine paths,
# workspace wording, or repository-internal tooling files.
LEAK_RES = [
    re.compile(r"(?<![A-Za-z0-9])[A-Za-z]:[\\/]"),
    re.compile(r"(?<![A-Za-z0-9-])linux-6\.18\b|linux-kernel-internals-6\.18", re.IGNORECASE),
    re.compile(r"\blocal\b(?:\s+\S+){0,4}\s+tree\b", re.IGNORECASE),
    re.compile(r"\bworkspace\b", re.IGNORECASE),
]
CHAPTER_LEAK_RES = [
    re.compile(r"chapters\.json|concepts\.json|book\.json|validate\.py|check-mermaid\.mjs"),
]


def check_publication(text, include_tooling=False):
    """Return sorted distinct publication-leak tokens found in reader-facing text."""
    hits = set()
    for regex in LEAK_RES + (CHAPTER_LEAK_RES if include_tooling else []):
        hits.update(match.group(0) for match in regex.finditer(text))
    return sorted(hits)
```

In `validate_chapter`, before `return reasons, counts` add:

```python
    leak_hits = check_publication(text, include_tooling=True)
    if leak_hits:
        reasons.append("publication: %s" % ", ".join(leak_hits))
```

In `check_readme`, before `return reasons` add:

```python
    leak_hits = check_publication(text)
    if leak_hits:
        reasons.append("publication: %s" % ", ".join(leak_hits))
```

- [ ] **Step 4: Verify**

- `python tools/validate.py --fixture tools/fixtures/leak-invalid.md` → exit 1; `FAIL tools/fixtures/leak-invalid.md` with a single `publication: ...` reason and no other reason.
- `python tools/validate.py --fixture tools/fixtures/url-valid.md` → PASS, exit 0.
- `python tools/validate.py --fixture tools/fixtures/concept-spine-valid.md` → PASS, exit 0.
- `python tools/validate.py --all --kernel-root ../linux-6.18` → exit 0, `source=checked` (book chapters and README now clean).

- [ ] **Step 5: Commit**

```bash
git add linux-kernel-internals/tools/validate.py linux-kernel-internals/tools/fixtures/leak-invalid.md linux-kernel-internals/tools/fixtures/url-valid.md
git commit -m "feat(validator): reject author-machine and repo-internal leaks"
```

---

### Task 7: PDF config reads `tools/book.json`

**Files:**
- Modify: `tools/pdf/src/config.mjs` (typedef ~13–24, `VALUE_FLAGS` ~33–39, `loadConfig` ~80–116)
- Test: `tools/pdf/tests/config.test.mjs`
- Create: `tools/pdf/tests/fixtures/mini-book/tools/book.json`, `tools/pdf/tests/fixtures/meta-broken/tools/book.json`, `tools/pdf/tests/fixtures/meta-missing/tools/book.json`, `tools/pdf/tests/fixtures/meta-blank/tools/book.json`

**Interfaces:**
- Produces: `BuildConfig.covers: string | null`; `--covers` CLI flag; `readBookMeta(root) -> object` (private); field precedence CLI > `<root>/tools/book.json` > `tools/pdf/book.config.json` > default. Error texts: `Failed to parse book metadata: <path> (...)`, `Book metadata must be a JSON object: <path>`, `Book metadata missing required field <key>: <path>`, `Book metadata field subtitle must be a non-empty string: <path>`.
- Consumed by Task 8 (`config.covers` in render) and Task 9 (e2e default filename).

- [ ] **Step 1: Create the fixture metadata files**

`tests/fixtures/mini-book/tools/book.json`:

```json
{
  "title": "Mini Book",
  "subtitle": "A Fixture Guide",
  "covers": "Fixture 6.0 (fixture)"
}
```

`tests/fixtures/meta-broken/tools/book.json`: `{ not json`
`tests/fixtures/meta-missing/tools/book.json`: `{"title": "No Covers"}`
`tests/fixtures/meta-blank/tools/book.json`: `{"title": "Blank", "covers": "  "}`

- [ ] **Step 2: Write failing tests in `tests/config.test.mjs`**

Append:

```js
test('loadConfig reads title, subtitle and covers from <root>/tools/book.json', () => {
  const cfg = loadConfig(['--root', 'tests/fixtures/mini-book']);
  expect(cfg.title).toBe('Mini Book');
  expect(cfg.subtitle).toBe('A Fixture Guide');
  expect(cfg.covers).toBe('Fixture 6.0 (fixture)');
  expect(cfg.outPath).toBe('tests/fixtures/mini-book/build/Mini Book.pdf');
});

test('CLI arguments take precedence over book.json while unspecified fields fall back to it', () => {
  const cfg = loadConfig(['--root', 'tests/fixtures/mini-book', '--title', 'Other', '--covers', 'Other Covers']);
  expect(cfg.title).toBe('Other');
  expect(cfg.covers).toBe('Other Covers');
  expect(cfg.subtitle).toBe('A Fixture Guide');
  expect(cfg.outPath).toBe('tests/fixtures/mini-book/build/Other.pdf');
});

test('book root without book.json falls back to legacy defaults', () => {
  const cfg = loadConfig(['--root', 'no-such-book']);
  expect(cfg.title).toBe('no-such-book');
  expect(cfg.subtitle).toBe(null);
  expect(cfg.covers).toBe(null);
  expect(cfg.outPath).toBe('no-such-book/build/no-such-book.pdf');
});

test('book.json throws on missing or blank required fields and names the file', () => {
  expect(() => loadConfig(['--root', 'tests/fixtures/meta-missing'])).toThrow(/missing required field covers: .*book\.json/);
  expect(() => loadConfig(['--root', 'tests/fixtures/meta-blank'])).toThrow(/missing required field covers: .*book\.json/);
});

test('book.json throws on parse failure and names the file', () => {
  expect(() => loadConfig(['--root', 'tests/fixtures/meta-broken'])).toThrow(/Failed to parse book metadata: .*book\.json/);
});
```

- [ ] **Step 3: Run the tests to watch them fail**

Run: `cd tools/pdf && bun test tests/config.test.mjs`
Expected: the five new tests fail (title missing / covers undefined / missing-field errors not thrown); old tests pass.

- [ ] **Step 4: Implement in `src/config.mjs`**

- Typedef: add `@property {string|null} covers cover baseline line (e.g. Linux 6.18.x (x86_64))`.
- `VALUE_FLAGS`: add `['--covers', 'covers']`.
- Add helper:

```js
// Read optional <root>/tools/book.json; name the file on parse errors or missing fields.
function readBookMeta(root) {
  const metaPath = joinPosix(root, 'tools', 'book.json');
  if (!existsSync(metaPath)) return {};
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(metaPath, 'utf8'));
  } catch (error) {
    throw new Error(`Failed to parse book metadata: ${metaPath} (${error.message})`);
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`Book metadata must be a JSON object: ${metaPath}`);
  }
  for (const key of ['title', 'covers']) {
    if (typeof parsed[key] !== 'string' || parsed[key].trim() === '') {
      throw new Error(`Book metadata missing required field ${key}: ${metaPath}`);
    }
  }
  if (parsed.subtitle !== undefined && (typeof parsed.subtitle !== 'string' || parsed.subtitle.trim() === '')) {
    throw new Error(`Book metadata field subtitle must be a non-empty string: ${metaPath}`);
  }
  return parsed;
}
```

- In `loadConfig`, after the `root` check, add `const meta = readBookMeta(root);` and resolve:

```js
  const title = cli.title ?? meta.title ?? fileConfig.title ?? basenamePosix(root);
  const subtitle = cli.subtitle ?? meta.subtitle ?? fileConfig.subtitle ?? null;
  const covers = cli.covers ?? meta.covers ?? fileConfig.covers ?? null;
  const manifestPath = cli.manifest ?? fileConfig.manifest ?? joinPosix(root, 'tools', 'chapters.json');
  const outPath = cli.out ?? fileConfig.out ?? joinPosix(root, 'build', `${title}.pdf`);
```

Return `{ root, manifestPath, outPath, title, subtitle, covers, tocDepth: 2, headed }`.

- [ ] **Step 5: Run the tests to watch them pass**

Run: `cd tools/pdf && bun test tests/config.test.mjs` → all pass.
Run: `bun test` → all pass (45 existing + 5 new = 50).

- [ ] **Step 6: Commit**

```bash
git add tools/pdf/src/config.mjs tools/pdf/tests/config.test.mjs tools/pdf/tests/fixtures/mini-book/tools/book.json tools/pdf/tests/fixtures/meta-broken tools/pdf/tests/fixtures/meta-missing tools/pdf/tests/fixtures/meta-blank
git commit -m "feat(pdf): read title, subtitle and covers from tools/book.json"
```

---

### Task 8: Cover page renders the baseline line

**Files:**
- Modify: `tools/pdf/src/render.mjs` (title page block ~269–281)
- Test: `tools/pdf/tests/render.test.mjs`

**Interfaces:**
- Consumes: `config.covers` (string | null | undefined) from Task 7.
- Produces: `<p class="book-covers">Covers <covers></p>` on the title page when covers is set; the `book-date` placeholder is gone.

- [ ] **Step 1: Write failing tests in `tests/render.test.mjs`**

Append:

```js
test('renderBook emits the Covers baseline line on the cover and no date placeholder', () => {
  const withCovers = { ...config, covers: 'Linux 6.18.x (x86_64)' };
  const read = () => '# Chapter 1: First chapter\n';
  const { html } = renderBook(chapters, withCovers, anchorMap, read);
  expect(html).toContain('<p class="book-covers">Covers Linux 6.18.x (x86_64)</p>');
  expect(html).not.toContain('Date:');
});

test('renderBook omits the baseline line when covers is absent', () => {
  const read = () => '# Chapter 1: First chapter\n';
  const { html } = renderBook(chapters, config, anchorMap, read);
  expect(html).not.toContain('book-covers');
  expect(html).not.toContain('Date:');
});
```

- [ ] **Step 2: Run the tests to watch them fail**

Run: `cd tools/pdf && bun test tests/render.test.mjs`
Expected: both new tests fail (no `book-covers`; `Date:` still present).

- [ ] **Step 3: Implement in `src/render.mjs`**

Replace the title-page block with:

```js
  const subtitle = config.subtitle === null || config.subtitle === undefined
    ? ''
    : `<p class="book-subtitle">${escapeHtml(config.subtitle)}</p>\n`;
  const covers = config.covers === null || config.covers === undefined
    ? ''
    : `<p class="book-covers">Covers ${escapeHtml(config.covers)}</p>\n`;
  const titlePage = [
    '<div class="title-page">',
    `<h1 class="book-title">${escapeHtml(config.title)}</h1>`,
    subtitle.trimEnd(),
    covers.trimEnd(),
    '</div>',
  ].filter(line => line !== '').join('\n');
```

- [ ] **Step 4: Run the tests to watch them pass**

Run: `cd tools/pdf && bun test tests/render.test.mjs` → all pass.

- [ ] **Step 5: Commit**

```bash
git add tools/pdf/src/render.mjs tools/pdf/tests/render.test.mjs
git commit -m "feat(pdf): print the Covers baseline line on the title page"
```

---

### Task 9: E2E coverage and tool documentation

**Files:**
- Test: `tools/pdf/tests/e2e.test.mjs`
- Modify: `tools/pdf/README.md`

**Interfaces:**
- Consumes: Task 7 metadata defaults and Task 8 cover line through a real build with only `--root`.
- Produces: documented `tools/book.json` convention, `--covers` flag, and new example commands.

- [ ] **Step 1: Add the metadata-only build test to `tests/e2e.test.mjs`**

Append:

```js
test('build with only --root outputs <title>.pdf with title, subtitle and Covers line on the cover', () => {
  const defaultOut = join(root, 'build', 'Mini Book.pdf');
  rmSync(defaultOut, { force: true });

  const r = spawnSync(
    'bun',
    ['run', join(toolsPdfDir, 'build.mjs'), '--root', root],
    { cwd: toolsPdfDir, encoding: 'utf8' },
  );
  if (r.error) throw r.error;
  expect(r.status).toBe(0);
  expect(existsSync(defaultOut)).toBe(true);

  const text = spawnSync(
    'python',
    ['-c', 'import sys, pymupdf; print(pymupdf.open(sys.argv[1])[0].get_text())', defaultOut],
    { encoding: 'utf8' },
  );
  expect(text.status).toBe(0);
  expect(text.stdout).toContain('Mini Book');
  expect(text.stdout).toContain('A Fixture Guide');
  expect(text.stdout).toContain('Covers Fixture 6.0 (fixture)');
  expect(text.stdout).not.toContain('Date:');
}, 180000);
```

- [ ] **Step 2: Run the e2e test**

Run: `cd tools/pdf && bun test tests/e2e.test.mjs`
Expected: 3 pass (the existing two plus the new one).

- [ ] **Step 3: Update `tools/pdf/README.md`**

- Parameter table: after the `--subtitle` row add

```
| `--covers <str>` | No | Cover baseline line, rendered as `Covers <str>`; defaults to `covers` in `<root>/tools/book.json` |
```

- Precedence sentence: change to `Precedence for title, subtitle and cover baseline: CLI > <root>/tools/book.json > book.config.json > defaults.`
- Add a short subsection before "### Example for this book":

````markdown
### Book metadata: `tools/book.json`

A book may place metadata in `<root>/tools/book.json` as the default source for its title, subtitle and baseline line:

```json
{
  "title": "Book title",
  "subtitle": "A short subtitle",
  "covers": "Platform 1.2 (arch)"
}
```

`title` and `covers` are required non-empty strings; `subtitle` is optional. A missing required field or parse error aborts the build and names the file; without the file, legacy defaults apply (title taken from the book root directory name). Default output is `<root>/build/<title>.pdf`, with no version suffix.
````

- Replace the "Example for this book" block with:

````markdown
### Example for this book

```bash
cd tools/pdf
python ../../linux-kernel-internals/tools/validate.py --all --mermaid --kernel-root ../../linux-6.18
bun run build.mjs --root ../../linux-kernel-internals
```

Passing only `--root` is sufficient: title, subtitle and cover baseline all come from `<root>/tools/book.json`, and the output is `linux-kernel-internals/build/Linux Kernel Internals.pdf`.
````

- [ ] **Step 4: Verify**

Run: `cd tools/pdf && bun test` → all pass (50 + 2 render + 1 e2e = 53).
Run: `grep -n "linux-kernel-internals-6.18" README.md` → no output.

- [ ] **Step 5: Commit**

```bash
git add tools/pdf/tests/e2e.test.mjs tools/pdf/README.md
git commit -m "test(pdf): cover metadata-driven build and document book.json"
```

---

### Task 10: Full rebuild, full verification, archive docs

**Files:**
- Archive: `docs/superpowers/specs/2026-12-23-publication-safe-identity-design.md`, `docs/superpowers/plans/2026-12-23-publication-safe-identity.md`
- Generated (gitignored): `linux-kernel-internals/build/Linux Kernel Internals.pdf`

**Interfaces:**
- Consumes: every earlier task.

- [ ] **Step 1: Full validation**

Run from `linux-kernel-internals`:
`python tools/validate.py --all --kernel-root ../linux-6.18 --mermaid`
Expected: exit 0, `PASS --all chapters=31 words=<N> source=checked`.
Run: `python tools/validate.py --all`
Expected: exit 0, `source=skipped`.
Run: `python tools/validate.py --fixture tools/fixtures/leak-invalid.md`
Expected: exit 1, publication reasons only.

- [ ] **Step 2: Real PDF build with defaults**

Run from `tools/pdf`: `bun run build.mjs --root ../../linux-kernel-internals`
Expected: `Build complete: ../../linux-kernel-internals/build/Linux Kernel Internals.pdf`; self-check (verify.py) passes; the directory contains only this one PDF.

Confirm the cover with:

```bash
python -c "import pymupdf; print(pymupdf.open(r'../../linux-kernel-internals/build/Linux Kernel Internals.pdf')[0].get_text())"
```

Expected output contains `Linux Kernel Internals`, `A Source-Grounded Guide`, `Covers Linux 6.18.x (x86_64)`, and no `Date:`.

- [ ] **Step 3: Archive the design and plan**

```bash
cd D:/UTLK
git add docs/superpowers/specs/2026-12-23-publication-safe-identity-design.md docs/superpowers/plans/2026-12-23-publication-safe-identity.md
git commit -m "docs: archive publication-safe identity design and implementation plan"
```

- [ ] **Step 4: Final check**

Run: `git status --short` → empty.
Run (from `D:/UTLK`): `grep -rnE "D:[/\\\\]UTLK|the local (Linux 6\.18 )?tree|linux-kernel-internals-6\.18" --include="*.md" --include="*.py" --include="*.mjs" --include="*.json" linux-kernel-internals tools/pdf/src tools/pdf/tests tools/pdf/README.md`
Expected: no output.
