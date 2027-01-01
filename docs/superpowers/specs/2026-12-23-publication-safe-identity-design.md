# Design: Publication-safe identity and portable references

- Date: 2026-12-23
- Status: Proposed — awaiting approval
- Chosen approach: B (one metadata file, tools read it; leak rule always on)

## 1. Intent and why

The rewritten book may later be published for a wider audience. Two properties block that today:

1. **Author-machine leakage.** Reader-facing text and tooling expose the author's filesystem and workspace: the literal path `D:/UTLK/linux-6.18` (8 chapter sites in 01, 02, 14, 16), "the local tree" / "the local Linux 6.18 tree" phrasing (23 lines across 15 chapters: 01 and 18–31), a workspace-root (`D:/UTLK`) instruction in the README, three chapters that cite repo-internal registries (`tools/chapters.json`, `tools/concepts.json`), and `validate.py` hard-coding `KERNEL_ROOT = Path("D:/UTLK/linux-6.18")`.
2. **Version-bound identity.** The book directory (`linux-kernel-internals-6.18`) and title ("Understanding the Linux Kernel 6.18 Internals") embed the kernel version, so every baseline refresh renames the directory, title, PDF metadata and artifact. The title is also a near-copy of O'Reilly's *Understanding the Linux Kernel*.

**Decision.** Identity is version-free: working title *Linux Kernel Internals*, subtitle *A Source-Grounded Guide*, directory `linux-kernel-internals`. The 6.18 baseline stays exactly where it belongs — as an edition statement ("Covers Linux 6.18.x (x86_64)") on the PDF cover, in the README and in the per-chapter stamp. The body remains a Linux 6.18 book throughout.

Out of scope: the final published title (working name only; settled by the publisher separately), repo restructuring for publication (for example whether `tools/pdf` travels with the book), and historical records under `docs/superpowers/`, `.workbuddy/memory/`, `.superpowers/` (left untouched).

## 2. Goals, non-goals, anti-goals

**Goals**

- No reader-facing file or sentence names the author's filesystem, workspace, or repo-internal registry/tool files.
- One metadata file (`tools/book.json`) drives identity across README, PDF cover, PDF filename and validator.
- Tooling runs from any checkout at any path; no absolute path exists in source.
- A validator rule fails the run if a leak reappears.

**Non-goals**

- Rewriting chapter technical content, section structure, anchors or links.
- Changing the 6.18 baseline statements, the `CONFIG_*` labels, or the conceptual spine.
- Moving `tools/pdf` into the book directory or enclosing repo; touching git history.

**Anti-goals**

- A rename that breaks relative chapter links or heading anchors (links are bare filenames, so `git mv` of the directory preserves them).
- Metadata that can silently disagree with README (validator must fail on title/stamp drift).
- Making `validate.py` unusable without a kernel tree (the reader may not have a 1.5 GB checkout).

## 3. Constraints

- All 31 chapter stamps are the exact line `Validated against: Linux 6.18.x (x86_64)`. They must remain byte-identical, so the stamp is derived from metadata (`"Validated against: " + covers`).
- `validate.py` word gates: 10,000–15,000 per chapter, 300,000–600,000 total. Prose edits must keep every chapter inside; README's "Final inventory" total (currently 331,711) is recomputed and refreshed after the edits.
- `tools/pdf` config precedence today is CLI > `tools/pdf/book.config.json` > defaults; book metadata slots in as CLI > `<root>/tools/book.json` > tool config > defaults.
- Windows development environment: paths in code use `pathlib`/`node:path`; no drive letters in source or fixtures.
- Existing test suites stay green: `bun test` in `tools/pdf` (including the real-PDF e2e), plus the validator fixture runs documented in prior reports.
- README stays hand-written; no generated prose in this pass.

## 4. Approaches considered

- **A — Text and flags only.** Rename, rewrite prose, add `--kernel-root`, pass `--title`/`--subtitle` at build time. Smallest diff, rejected: title and baseline stay duplicated across README, build command and cover, the cover states no baseline, and the next edition repeats the sweep.
- **B — One metadata file, tools read it (chosen).** A plus `tools/book.json` as the single source for title, subtitle and baseline (`covers`); the PDF cover, the output filename (`<title>.pdf`) and the validator stamp/checks all derive from that file; leak rule permanent in `validate.py`.
- **C — Metadata plus generated front matter and a publish profile.** B plus generated README header/cover from metadata and a separate publish mode. Rejected: generated text fights the hand-written README, and it is more machinery than one edition justifies; B is its foundation if it is ever needed.

## 5. The design

### 5.1 Rename

- `git mv linux-kernel-internals-6.18 linux-kernel-internals` (directory only; chapter filenames and internal links unchanged).
- Live path references updated: `.gitignore` (`linux-kernel-internals/build/`), `tools/pdf/README.md` examples, book `README.md` commands.
- Historical records (`docs/superpowers/**`, `.workbuddy/memory/**`, `.superpowers/**`) keep the old names.
- The stale generated PDF under the old `build/` moves with the directory and is removed; a fresh build produces the new artifact.

### 5.2 Book metadata — `linux-kernel-internals/tools/book.json`

```json
{
  "title": "Linux Kernel Internals",
  "subtitle": "A Source-Grounded Guide",
  "covers": "Linux 6.18.x (x86_64)"
}
```

- Required non-empty strings: `title`, `covers`. Optional string: `subtitle`. No `edition` field: the baseline line is `covers`, and the artifact filename stays version-free (user decision, 2026-12-23).
- Malformed JSON, non-object, or missing/blank required field: both tools fail with a message naming the file.
- Consumers: `validate.py` (stamp = `"Validated against: " + covers`; README H1 must equal `title`) and `tools/pdf` (defaults for title, subtitle, covers).
- A future edition edits `covers` here; the body text refresh is separate, later work.

### 5.3 Reader-facing text

Vocabulary: chapter 1 (§1.1) names the baseline once as "the upstream Linux 6.18.x source tree" (obtainable from kernel.org as the release tarball or the `v6.18` tag); elsewhere the text says "the 6.18 source tree" or "the 6.18 tree". Citations stay kernel-relative (`kernel/sched/fair.c`), stamps unchanged.

- Replace all 8 `D:/UTLK/linux-6.18` sites (ch01 ×5, ch02, ch14, ch16) and all "local tree" / "local Linux 6.18 tree" / "local 6.18 tree" phrases (regex: 23 lines in ch01 and ch18–ch31) with that vocabulary. The sweep is regex-driven over every match, not over a fixed list: the leak rule is the acceptance test. The word "local" itself stays where it is ordinary English ("local variable", "local interface").
- Rewrite the three repo-internal mentions as reader-facing statements without `tools/*.json` names: ch01 §1.16 ("The registry in `tools/concepts.json` is the canonical source…"), ch15 and ch18 ("…listed in `tools/chapters.json`").
- Book `README.md`:
  - H1 `# Linux Kernel Internals`; italic subtitle line; `Covers Linux 6.18.x (x86_64)` line; unchanged stamp line.
  - Scope paragraph: drop "verified 6.18.x source tree" in favour of "the upstream Linux 6.18.x source tree".
  - Validation section rewritten for a reader: `python tools/validate.py --all` from the book root (the validator resolves the book from its own location, so any cwd works); the complete check is `python tools/validate.py --all --kernel-root /path/to/linux` (or `KERNEL_ROOT=/path/to/linux` in the environment; the path is wherever the reader unpacked a 6.18.x tree) and `--mermaid` adds the Mermaid parse when the PDF tooling is available. The standalone `bun tools/pdf/check-mermaid.mjs …` line is dropped from the book README (the tool README keeps it). No workspace root, no `D:/UTLK`, no old directory name — and no `linux-6.18` either: the example path uses `/path/to/linux` precisely so the README passes the leak rule it documents.
  - "Final inventory" word count refreshed to the recomputed total.

### 5.4 Validator — `linux-kernel-internals/tools/validate.py`

- **Metadata.** `BOOK_META_PATH = SCRIPT_DIR / "book.json"`; loaded once. `STAMP = "Validated against: " + covers`. `check_readme` also requires the first line to be `# {title}`.
- **Kernel root.** Remove the `KERNEL_ROOT` constant. New option `--kernel-root DIR`, env fallback `KERNEL_ROOT`, CLI wins, no default. If given, it must be an existing directory or the run fails with a clear message. If omitted, path-existence and symbol checks are skipped; every PASS line and the `--all` summary carry `source=skipped` (otherwise `source=checked`), so a skipped run cannot be mistaken for a full one. All other checks always run.
- **Leak rule** (`publication:` reasons), applied in `validate_chapter`, `check_readme` and fixture mode:
  - drive-letter path: `(?<![A-Za-z0-9])[A-Za-z]:[\\/]` (anchored so URL schemes such as `https://` do not match `s:/`)
  - local directory names: `linux-6.18` (word-bounded), `linux-kernel-internals-6.18`
  - author-local phrasing: `\blocal\b(\s+\S+){0,4}\s+tree\b`
  - `\bworkspace\b` (case-insensitive)
  - chapters only (not README): repo tooling file names `chapters.json`, `concepts.json`, `book.json`, `validate.py`, `check-mermaid.mjs`
  - Failure lists the matched token(s) in a `publication: …` reason.
- **Fixtures.** Existing fixtures still pass. Add `tools/fixtures/leak-invalid.md` (stamp + balanced mermaid + no other violations) containing one instance of a drive path, a local-tree phrase and a registry name; expected outcome: exit 1 with `publication:` reasons only.

### 5.5 PDF builder — `tools/pdf`

- `src/config.mjs`: new `--covers` value flag; read `<root>/tools/book.json` when present. Per field: CLI > book metadata > tool `book.config.json` > default. `BuildConfig` gains `covers` (string|null). Missing metadata file is fine; malformed or missing required field is an error naming the file.
- Default output path stays `<root>/build/<title>.pdf` (`--out` still overrides): `build/Linux Kernel Internals.pdf`, with no version in the filename. 6.18 appears on the cover line only.
- `src/render.mjs`: title page shows title, subtitle, then the baseline line `Covers Linux 6.18.x (x86_64)` (rendered as `Covers {covers}`). The `Date: ____________` placeholder line is removed — it is an author fill-in and a Chinese string on an English cover. `<html lang="zh-CN">` is left alone in this pass (font-fallback risk across 490 pages).
- `tools/pdf/README.md`: documents `tools/book.json` convention, `--covers`, the new default filename, and the new directory name in examples.

### 5.6 Tests

- `tools/pdf/tests`: config tests for metadata loading and precedence (CLI > book.json > tool config), malformed metadata error, default output filename derived from metadata title; render test for the baseline line present/absent and the placeholder gone; e2e covers a fixture `tools/book.json`.
- `validate.py`: fixture checks for the leak rule; manual verification commands in the plan for `--kernel-root` / `KERNEL_ROOT` / skipped mode.

### 5.7 Verification

- `python tools/validate.py --all --kernel-root ../linux-6.18 --mermaid` passes (31 chapters + README).
- `python tools/validate.py --all` (no kernel root) passes with `source=skipped`; `--kernel-root` pointing at a nonexistent directory fails.
- `python tools/validate.py --fixture tools/fixtures/leak-invalid.md` fails with `publication:` reasons only; prior fixtures keep their expected outcomes.
- `cd tools/pdf && bun test` passes; rebuild from the book root produces `build/Linux Kernel Internals.pdf` with the covers line on the title page.

## 6. Designer calls made (check these while reading)

1. Working identity: "Linux Kernel Internals" / "A Source-Grounded Guide" / directory `linux-kernel-internals`; final published title deferred.
2. Metadata lives at `tools/book.json`, next to `chapters.json`/`concepts.json`; `title` and `covers` required, `subtitle` optional, no `edition` field.
3. Stamp derived as `"Validated against: " + covers` so all 31 chapter stamps stay byte-identical.
4. Validator without a kernel tree skips only source checks and says `source=skipped`; a provided-but-invalid root fails.
5. `--kernel-root` with `KERNEL_ROOT` env fallback, no baked default.
6. Leak patterns as listed (drive-letter pattern anchored so `https://` never matches); tooling-file names forbidden in chapters but allowed in README (`tools/validate.py` is a legitimate reader instruction).
7. The standalone `check-mermaid.mjs` command leaves the book README and stays in `tools/pdf/README.md`.
8. Cover placeholder `Date: ____________` is removed and the `Covers …` line takes its place; default artifact name is `<title>.pdf` — `Linux Kernel Internals.pdf` — with no version in the filename (user decision, 2026-12-23).
9. Historical docs and memory logs are not rewritten.
10. The README's kernel-tree example path is `/path/to/linux`, not `/path/to/linux-6.18`, so the README itself passes the directory-name rule.
