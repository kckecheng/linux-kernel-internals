# Chapter Opening Headings Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use subagent-driven-development (recommended) or executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Retitle all 31 `## X.1` opening headings to content-bearing titles and collapse the redundant `### X.1.1` layer in Chapters 06–30, merging its prose into `§X.1` without deleting any body content.

**Architecture:** Deterministic, chapter-scoped heading edits plus renumbering of `§X.1.2+` and intra-chapter `section X.1.N` references, followed by whole-book validation, PDF rebuild, and an independent structural review. No prose, concept marker, H1 title, link, diagram, or tooling changes.

**Tech Stack:** Markdown prose; Python validator (`linux-kernel-internals/tools/validate.py`); Bun PDF builder (`tools/pdf/build.mjs`); Linux 6.18.x source tree for optional source-checked validation.

**Spec:** `docs/superpowers/specs/2026-12-24-chapter-opening-headings-design.md`

## Global Constraints

- Working identity: `Linux Kernel Internals` / *A Source-Grounded Guide*; baseline line `Covers Linux 6.18.x (x86_64)` unchanged.
- Book location: `D:/UTLK/linux-kernel-internals/` (31 numbered chapters + `README.md`); English output.
- H1 titles must match `tools/chapters.json` exactly after stripping `# Chapter N:` (enforced by `tools/pdf/src/render.mjs:validateTitle()`); do not edit H1 lines or `tools/chapters.json`.
- `§1.16` heading must keep the phrase "conceptual spine" (enforced by `tools/validate.py:312`); C1–C8 spine table, `> **Concept owner (C#):**` and `> **Concept anchor (C#):**` blockquotes, version stamps, `§X.2+` headings, links, Mermaid fences, and prose stay byte-identical except for the specified `section X.1.N` references.
- **No body prose is deleted.** For Chapters 06–30, remove only the `### X.1.1 …` heading line; keep all lines of its body verbatim in place under the new `## X.1` heading.
- Renumbering scope is strictly `§X.1.*`: in Chapters 06–30, `### X.1.N` → `### X.1.(N−1)` for N ≥ 2, and each intra-chapter prose `section X.1.N` → `section X.1.(N−1)`. Later "Why …" headings that express design rationale (for example `§17.1.9 Why the four mechanisms are kept separate`) are unchanged.
- Dated specs, plans, and audit reports under `docs/superpowers/` are historical records and are not rewritten.
- Publication-safe leak rule stays active: no drive-letter paths, `linux-6.18` directory name, "local tree", `workspace`, or repo-internal tool/registry filenames in reader-facing text.
- Validator gates remain 10,000–15,000 words per chapter and 300,000–600,000 total; no file under `tools/` is modified.

## Review Focus

1. **Accidental prose deletion when collapsing `### X.1.1`** — the heading line is removed, its body paragraphs must remain verbatim. Pinned by the `git diff` deleted-line check in Tasks 2–5 (every removed `-### X.1.1` is the only deleted line in that chapter apart from the `## X.1` line and `section X.1.N` reference lines).
2. **Wrong title promoted verbatim** — generic `### X.1.1` labels ("Where this chapter fits", "Vocabulary and reading scope", "A comparison that fixes the vocabulary", "A source map for navigation") must not become `## X.1` titles. Pinned by exact title assertions in Tasks 1–5.
3. **Missed or over-broad renumbering** — a remaining `### X.1.N` or `section X.1.N` inconsistent with the collapse, or an accidental change to `§X.2+`. Pinned by the heading/reference audit in Tasks 2–5 and Task 6 structural diff.
4. **Broken anchor or spine rule** — H1 mismatch with `tools/chapters.json`, loss of "conceptual spine" in `§1.16`, or altered owner/anchor markers. Pinned by `tools/validate.py` and PDF builder self-check in Tasks 1–6.
5. **Stale README word total or PDF bookmarks** — "Final inventory" must match the validator's new total and the rebuilt PDF must pass its anchor/outline self-check. Pinned by Task 6.

---

## File Structure

- `D:/UTLK/linux-kernel-internals/01-architecture-overview.md` … `31-kernel-development-and-rust.md` — `## X.1` heading lines; plus `### X.1.N` heading lines and 11 in-text `section X.1.N` references in Chapters 06–30.
- `D:/UTLK/linux-kernel-internals/README.md` — "Final inventory" total synchronized in Task 6.
- `D:/UTLK/docs/superpowers/reports/2026-12-24-chapter-opening-headings-report.md` — created in Task 6: old → new `§X.1.N` mapping, word deltas, verification output.
- Files explicitly **not** modified: `tools/**`, `linux-kernel-internals/tools/**`, `linux-kernel-internals/tools/chapters.json`, `docs/superpowers/specs/**`, `docs/superpowers/plans/**`, and all dated reports.

---

### Task 1: Retitle Chapters 01–05 and 31 (no subsection collapse)

**Files:**
- Modify: `linux-kernel-internals/01-architecture-overview.md`, `02-x86-64-hardware-foundations.md`, `03-boot-and-initialization.md`, `04-processes-and-threads.md`, `05-scheduling.md`, `31-kernel-development-and-rust.md`

**Interfaces:**
- Consumes: spec §5.1 titles for chapters 01–05, 31.
- Produces: six retitled `## X.1` headings; no other line changed in these files.

- [ ] **Step 1: Replace the `## X.1` line in each of the six files with the exact spec §5.1 title**
  - `01-architecture-overview.md`: `## 1.1 What the kernel does and what this book assumes`
  - `02-x86-64-hardware-foundations.md`: `## 2.1 Privilege rings and the hardware contract`
  - `03-boot-and-initialization.md`: `## 3.1 From firmware state to a deterministic boot`
  - `04-processes-and-threads.md`: `## 4.1 Tasks, address spaces, and the process abstraction`
  - `05-scheduling.md`: `## 5.1 Sharing CPUs and the fair-scheduling problem`
  - `31-kernel-development-and-rust.md`: `## 31.1 Where development, build, and Rust fit in the kernel`
  These six chapters have no `### X.1.1` heading; no other line changes.

- [ ] **Step 2: Verify the diff and validator**
  Run: `git diff --stat -- linux-kernel-internals/` and `python linux-kernel-internals/tools/validate.py --all --kernel-root D:/UTLK/linux-6.18`
  Expected: exactly 6 files changed, 6 insertions, 6 deletions; validator exit 0 with all 31 chapter PASS lines and `source=checked`.

- [ ] **Step 3: Commit** `docs: retitle opening headings in chapters 01-05 and 31`

### Task 2: Collapse and renumber Chapters 06–12

**Files:**
- Modify: `linux-kernel-internals/06-system-calls-and-entry.md` … `12-synchronization.md`

**Interfaces:**
- Consumes: spec §5.1 titles and §5.2 transformation rules.
- Produces: seven collapsed `§X.1` sections with renumbered `§X.1.1+` headings and updated intra-chapter `section 12.1.N` references.

- [ ] **Step 1: Apply the exact `## X.1` title from spec §5.1 to each of the seven files**
  - `06`: `The system-call boundary`; `07`: `Asynchronous events and synchronous delivery`; `08`: `Crossing the address-space boundary`; `09`: `Turning an inert file into a live process`; `10`: `Exceptions and interrupts: two streams through one door`; `11`: `Two hardware roles: clocksource and clockevent`; `12`: `The three sources of concurrency`.
  For Ch06–09 the former `§X.1.1` was generic ("Vocabulary and reading scope", "Where this chapter fits", "A comparison that fixes the vocabulary"), so these titles come from the lead prose; for Ch10–12 the titles come from the former `§X.1.1`.

- [ ] **Step 2: Collapse `### X.1.1` and renumber `### X.1.N` (N ≥ 2) → `### X.1.(N−1)` in each of the seven files**
  Delete only the `### X.1.1 …` heading line in each file; keep its body lines verbatim under the new `## X.1`. For `### X.1.N` with N ≥ 2, decrement the number in the heading line only. Do not touch `§X.2` or higher headings. Expected deleted heading lines: 1 (Ch06) + 4 (Ch07) + 2 (Ch08) + 3 (Ch09) + 6 (Ch10) + 5 (Ch11) + 5 (Ch12) = 26 former `### X.1.1` lines plus 7 former `## X.1 Why …` lines.

- [ ] **Step 3: Update the four intra-chapter prose references in `12-synchronization.md`**
  - "decision tree in section 12.1.3" → `section 12.1.2` (two sites: opening `§12.1` prose and SRCU discussion)
  - "context rules in section 12.1.2" → `section 12.1.1` (two sites: lockdep `struct lockdep_map` paragraph and `CONFIG_PROVE_LOCKING` paragraph)

- [ ] **Step 4: Verify**
  Run: `python linux-kernel-internals/tools/validate.py --all --kernel-root D:/UTLK/linux-6.18` (exit 0, `source=checked`) and `git diff -U0 -- linux-kernel-internals/0[6-9]*.md linux-kernel-internals/1[0-2]*.md | grep -E "^[+-]"`.
  Expected: every removed line is either `## X.1 Why …`, `### X.1.1 …`, a renumbered `### X.1.N` heading, or a `section 12.1.N` reference line; no prose paragraph is deleted; no `> **Concept (owner|anchor)` or H1 line changed.

- [ ] **Step 5: Commit** `docs: collapse opening subsections in chapters 06-12`

### Task 3: Collapse and renumber Chapters 13–17

**Files:**
- Modify: `linux-kernel-internals/13-physical-memory.md` … `17-numa-and-memory-policy.md`

**Interfaces:**
- Consumes: spec §5.1 titles and §5.2 rules.
- Produces: five collapsed `§X.1` sections with renumbered `§X.1.1+` headings and updated `section 15.1.N` / `section 16.1.N` references.

- [ ] **Step 1: Apply the exact `## X.1` title from spec §5.1 to each of the five files**
  - `13`: `The gap between address space and addressable RAM`; `14`: `The gap between page frames and kernel objects`; `15`: `The hardware gives protection, not a memory model`; `16`: `Reservation is not residence`; `17`: `The hardware fact that software cannot hide`.

- [ ] **Step 2: Collapse `### X.1.1` and renumber `### X.1.N` (N ≥ 2) → `### X.1.(N−1)` in each of the five files**
  Delete only each `### X.1.1` heading line, keeping its body verbatim. Former `§X.1.1` heading counts: 3 (Ch13), 5 (Ch14), 6 (Ch15), 7 (Ch16), 9 (Ch17).

- [ ] **Step 3: Update the three intra-chapter prose references**
  - `15-process-address-space.md` ("historical note in section 15.1.4") → `section 15.1.3`
  - `16-reclaim-and-swap.md` ("historical note in section 16.1.5") → `section 16.1.4` (two sites: scope-discipline paragraph and "Why the notes are separated from the control flow" paragraph)

- [ ] **Step 4: Verify**
  Run: `python linux-kernel-internals/tools/validate.py --all --kernel-root D:/UTLK/linux-6.18` and the `git diff -U0` deleted-line check used in Task 2 Step 4, scoped to `linux-kernel-internals/1[3-7]*.md`.
  Expected: exit 0 with `source=checked`; no prose deleted; no H1, `§X.2+`, concept owner/anchor, or stamp line changed.

- [ ] **Step 5: Commit** `docs: collapse opening subsections in chapters 13-17`

### Task 4: Collapse and renumber Chapters 18–24

**Files:**
- Modify: `linux-kernel-internals/18-virtual-filesystem.md` … `24-char-and-block-drivers.md`

**Interfaces:**
- Consumes: spec §5.1 titles and §5.2 rules.
- Produces: seven collapsed `§X.1` sections with renumbered `§X.1.1+` headings; no in-text `section X.1.N` references in this range.

- [ ] **Step 1: Apply the exact `## X.1` title from spec §5.1 to each of the seven files**
  - `18`: `One set of objects for many storage models`; `19`: `A cache between files and memory`; `20`: `The gap between a bio and a device command`; `21`: `The layer between VFS and storage`; `22`: `The boundary between a system call and a storage request`; `23`: `The problem the device model solves`; `24`: `Two node kinds, one registration problem`.

- [ ] **Step 2: Collapse `### X.1.1` and renumber `### X.1.N` (N ≥ 2) → `### X.1.(N−1)` in each of the seven files**
  Delete only each `### X.1.1` heading line, keeping its body verbatim. Former `§X.1.1` heading counts: 2 (Ch18), 3 each (Ch19–Ch24).

- [ ] **Step 3: Verify**
  Run: `python linux-kernel-internals/tools/validate.py --all --kernel-root D:/UTLK/linux-6.18` and the Task 2 Step 4 `git diff -U0` deleted-line check scoped to `linux-kernel-internals/1[89]*.md`, `linux-kernel-internals/2[0-4]*.md`.
  Expected: exit 0 with `source=checked`; no prose deleted; no H1, `§X.2+`, concept owner/anchor, or stamp line changed.

- [ ] **Step 4: Commit** `docs: collapse opening subsections in chapters 18-24`

### Task 5: Collapse and renumber Chapters 25–30

**Files:**
- Modify: `linux-kernel-internals/25-iommu-and-dma.md` … `30-modules-and-livepatch.md`

**Interfaces:**
- Consumes: spec §5.1 titles and §5.2 rules.
- Produces: six collapsed `§X.1` sections with renumbered `§X.1.1+` headings and updated `section 28.1.N` / `section 30.1.N` references.

- [ ] **Step 1: Apply the exact `## X.1` title from spec §5.1 to each of the six files**
  - `25`: `The address a device uses is not a CPU address`; `26`: `Two orthogonal primitives: namespaces and cgroups`; `27`: `Three questions, three layers of machinery`; `28`: `Three questions about a running kernel`; `29`: `Two directions of the same problem`; `30`: `The problem loadable modules solve`.

- [ ] **Step 2: Collapse `### X.1.1` and renumber `### X.1.N` (N ≥ 2) → `### X.1.(N−1)` in each of the six files**
  Delete only each `### X.1.1` heading line, keeping its body verbatim. Former `§X.1.1` heading counts: 3 each (Ch25–Ch29), 4 (Ch30).

- [ ] **Step 3: Update the three intra-chapter prose references**
  - `28-tracing-and-observability.md` ("configuration boundary described in section 28.1.3") → `section 28.1.2`
  - `30-modules-and-livepatch.md` ("functions named in section 30.1.3" and "canonical names listed in section 30.1.3") → `section 30.1.2` (two sites)

- [ ] **Step 4: Verify**
  Run: `python linux-kernel-internals/tools/validate.py --all --kernel-root D:/UTLK/linux-6.18` and the Task 2 Step 4 `git diff -U0` deleted-line check scoped to `linux-kernel-internals/2[5-9]*.md`, `linux-kernel-internals/30-*.md`.
  Expected: exit 0 with `source=checked`; no prose deleted; no H1, `§X.2+`, concept owner/anchor, or stamp line changed.

- [ ] **Step 5: Commit** `docs: collapse opening subsections in chapters 25-30`

### Task 6: Whole-book verification, README inventory, report, PDF rebuild, and independent review

**Files:**
- Modify: `linux-kernel-internals/README.md` ("Final inventory" word total)
- Create: `docs/superpowers/reports/2026-12-24-chapter-opening-headings-report.md`

**Interfaces:**
- Consumes: the committed diffs of Tasks 1–5.
- Produces: synchronized README, closeout report with old → new `§X.1.N` mapping, rebuilt PDF, and clean validation output.

- [ ] **Step 1: Run full validation in both modes**
  Run `python linux-kernel-internals/tools/validate.py --all --kernel-root D:/UTLK/linux-6.18` (expected: exit 0, 31 chapter PASS lines, `PASS README.md`, `PASS --all chapters=31 words=<new total> source=checked`) and `python linux-kernel-internals/tools/validate.py --all` (expected: exit 0, `source=skipped`).

- [ ] **Step 2: Synchronize `README.md` "Final inventory"** to `<new total>` and re-run both validations to confirm the README matches.

- [ ] **Step 3: Write the closeout report**
  Include: the 31 old → new `## X.1` title mapping; the general old → new `§X.1.N` renumbering rule and the 11 updated prose reference sites; per-chapter word deltas; verbatim validation output; and a note that dated specs, plans, and audit reports retain their historical section numbers.

- [ ] **Step 4: Rebuild the PDF and check its self-check**
  Run `bun tools/pdf/build.mjs` (from `D:/UTLK`). Expected: `Linux Kernel Internals.pdf` rebuilt with no error; heading/outline count drops by 25 (one collapsed `### X.1.1` heading line per chapter in Chapters 06–30; the remaining 70 `§X.1.N` headings are renumbered and the 31 `## X.1` titles are replaced, not added), from 1,353 to 1,328; anchor self-check and `bun test` in `tools/pdf` pass. If the observed outline delta differs, investigate before accepting the build.

- [ ] **Step 5: Dispatch one fresh read-only reviewer** on the full diff from the Task 1 base to HEAD, checking the five Review Focus items and confirming that no body paragraph was deleted. Fix any Critical or Important finding and re-verify with both validator modes and the PDF build.

- [ ] **Step 6: Commit** `docs: complete chapter opening heading redesign and rebuild PDF`

## Self-Review

- **Spec coverage:** §5.1 title table maps to Tasks 1–5; §5.2 mechanical rules map to Tasks 2–5 Steps 2–3; §5.3 documentation and verification map to Task 6.
- **Step scan:** each step is one checkable action (replace exact lines, delete exact heading lines, update named references, run a validator or diff check, commit).
- **Consistency:** title strings, heading numbers, reference counts (11 prose sites: 4 in Ch12, 1 in Ch15, 2 in Ch16, 1 in Ch28, 2 in Ch30), and validator commands are identical across tasks.
- **Review Focus:** all five items are pinned to Tasks 2–5 Step 4 and Task 6 Steps 4–5.
- **Proportion:** the plan carries the exact decisions (titles, renumbering rule, reference sites, checks) without transcribing chapter prose.
