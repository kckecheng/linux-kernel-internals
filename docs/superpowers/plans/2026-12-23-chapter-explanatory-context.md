# Chapter Explanatory Context Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use subagent-driven-development (recommended) or executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add whatever explanatory material each of the 31 chapters needs for a wider reader to understand its problem, prerequisites, design rationale, and code — without teaching C basics — and deliver the audited, validated book plus a durable audit report.

**Architecture:** Audit-driven, in-chapter insertions at comprehension-driven points, executed as one consolidated wave across the existing chapter files. The conceptual spine (C1–C8), heading numbering, links, validator, and publication-safe identity are preserved unchanged.

**Tech Stack:** Markdown prose; Python validator (`tools/validate.py`); local Linux 6.18.x source tree for claim verification.

**Spec:** `docs/superpowers/specs/2026-12-23-chapter-explanatory-context-design.md`

## Global Constraints

- Working identity: `Linux Kernel Internals` / *A Source-Grounded Guide*; baseline `Covers Linux 6.18.x (x86_64)` from `tools/book.json`.
- Baseline and scope: Linux 6.18.x source tree (`D:/UTLK/linux-6.18`), x86_64 only; the original *Understanding the Linux Kernel* is a teaching-method reference only.
- Book location: `D:/UTLK/linux-kernel-internals/` (31 numbered chapters + `README.md`); English output.
- No C or assembly language basics; kernel idioms may be explained as mechanisms/design choices only.
- Content category is unrestricted: add anything that materially helps the reader understand the chapter (OS concepts, hardware prerequisites, Unix interface semantics, idioms, algorithm intuition, worked examples, design alternatives and trade-offs, labeled historical context, brief prerequisite summaries with links).
- No fixed word ceiling on added prose; clarity governs length. Validator gates remain 10,000–15,000 words per chapter and 300,000–600,000 words total, never relaxed. If an addition would exceed a chapter's gate, tighten redundant existing prose first; if still over, flag rather than truncate or raise the cap.
- Conceptual spine C1–C8, `tools/concepts.json`, `tools/validate.py`, and all 31 version stamps stay byte-identical; no heading renumbering, no new part, no new registry.
- One-owner rule governs C1–C8 and 6.18 mechanisms: brief prerequisite summaries may link to the owner, but must not re-derive its implementation.
- Reader-facing text must contain no drive-letter paths, `linux-6.18` directory name, "local tree" phrasing, `workspace`, or repo-internal tool/registry filenames (enforced by the validator leak rule).

## Review Focus

These five failure modes are the most likely to bite a reader and are not all covered by automated word/link checks; each is pinned to a verification step in the owning task.

1. **C/assembly tutorial creep** — a task adds pointer, struct, macro, or assembly syntax explanation; pinned by the style checklist in every edit task (Step 2) and the scoped review in Task 8.
2. **Duplication of C1–C8 invariants or a sibling chapter's mechanism** — an insertion restates an owner's full explanation; pinned by the `git diff` owner/anchor byte-identity check in every edit task (Step 4).
3. **Unsupported 6.18 claim in new prose** — a newly added file path, symbol, or `CONFIG_*` state does not exist in the 6.18 tree; pinned by the source-check step in every edit task (Step 3).
4. **Author-machine or repo-internal leak in new prose** — new prose reintroduces a path or workspace phrase; pinned by the validator leak rule in every edit task (Step 4) and Task 8.
5. **Chapter exceeding the 15,000-word gate** — a clarity-driven addition pushes a chapter over its validator cap; pinned by the per-chapter word check and redundancy-tightening remedy in every edit task (Step 4).

## File Structure

- `D:/UTLK/linux-kernel-internals/01-architecture-overview.md` … `31-kernel-development-and-rust.md` — the only chapter files edited; insertions are unnumbered prose blocks at comprehension-driven points.
- `D:/UTLK/linux-kernel-internals/README.md` — "Final inventory" word total synchronized in Task 8.
- `D:/UTLK/docs/superpowers/reports/2026-12-23-chapter-explanatory-context-audit.md` — created in Task 1, completed in Task 8: 31-row decision table, applied changes with word deltas, verification output.
- Files explicitly **not** modified: `tools/validate.py`, `tools/concepts.json`, `tools/chapters.json`, `tools/book.json`, `tools/pdf/**`, `docs/superpowers/specs/**`, `docs/superpowers/plans/**`.

---

### Task 1: Full-book explanatory-context audit

**Files:**
- Create: `docs/superpowers/reports/2026-12-23-chapter-explanatory-context-audit.md`
- Read: `linux-kernel-internals/01-architecture-overview.md` … `31-kernel-development-and-rust.md`

**Interfaces:**
- Consumes: the approved spec and `2026-12-20-utlk-6.18-baseline-coverage-map.md`.
- Produces: the 31-row audit table consumed by Tasks 2–7. Each row has columns: chapter, T1/T2/T3 triggers, missing knowledge or rationale, exact insertion point (section number and before/after anchor), content outline, source evidence needed, `add`/`skip` decision.

- [ ] **Step 1: Read all 31 chapters' abstracts, opening sections, concept anchors, and section outlines**, plus the mapped original-book sections from `2026-12-20-utlk-6.18-baseline-coverage-map.md` where a counterpart exists. Focus on where a wider reader lacks a prerequisite, a concrete example, an idiom explanation, or design rationale — not merely on short openings.
- [ ] **Step 2: Fill the 31-row decision table** applying T1 (undefined prerequisite of any kind), T2 (missing concrete motivation or rationale), T3 (thin/generic opening diagnostic), with the spec's rule: `add` only when the existing text does not already explain the point clearly for a wider reader; otherwise `skip` with a reason.
- [ ] **Step 3: Save the audit report** with the table and a short summary of expected scope. Verify the table has exactly 31 rows, one per chapter, and every `add` row names a concrete insertion point and content outline.
- [ ] **Step 4: Commit** `docs: audit chapters for explanatory context needs`.

### Task 2: Foundations — Chapters 01–03

**Files:**
- Modify: `linux-kernel-internals/01-architecture-overview.md`, `02-x86-64-hardware-foundations.md`, `03-boot-and-initialization.md`

**Interfaces:**
- Consumes: Task 1 audit rows 01–03.
- Produces: edited chapters 01–03 with insertion locations and word deltas for the final report.

- [ ] **Step 1: Read the Task 1 rows for chapters 01–03 and the target insertion points in the current files.** Chapter 01 §1.1 is explicitly included for the book-level OS orientation pointing forward to §1.16.
- [ ] **Step 2: Insert the specified explanatory context** as unnumbered prose blocks at the audit's insertion points, using descriptive bold run-in labels only where navigation helps. Apply the style checklist: no C/assembly basics; no restatement of C1–C8 or another chapter's mechanism; clarity-driven length; labeled "Then and now" for historical contrast.
- [ ] **Step 3: Source-check every new 6.18 claim** (file path, symbol, `CONFIG_*` state) against `D:/UTLK/linux-6.18`; record evidence in the working notes for the final report.
- [ ] **Step 4: Verify** with `python linux-kernel-internals/tools/validate.py --all --kernel-root D:/UTLK/linux-6.18` (exit 0; chapters 01–03 within 10,000–15,000 words; no `publication:` reasons) and `git diff` confirming no `> **Concept owner` or `> **Concept anchor` line and no heading line changed. If a chapter exceeds 15,000 words, tighten redundant existing prose in that chapter first; flag if still over.
- [ ] **Step 5: Commit** `docs: add explanatory context to chapters 01-03`.

### Task 3: Processes and execution — Chapters 04–09

**Files:**
- Modify: `linux-kernel-internals/04-processes-and-threads.md` … `09-program-execution.md`

**Interfaces:**
- Consumes: Task 1 audit rows 04–09.
- Produces: edited chapters 04–09 with insertion locations and word deltas.

- [ ] **Step 1: Read the Task 1 rows for chapters 04–09 and the target insertion points.**
- [ ] **Step 2: Insert the specified explanatory context** per the style checklist in Task 2 Step 2, including concrete worked scenarios where the audit identifies an abstract prerequisite (for example, syscall versus libc API semantics, clone-flag intuition, signal generation/delivery split, exec's security ordering).
- [ ] **Step 3: Source-check every new 6.18 claim** against `D:/UTLK/linux-6.18` and record evidence.
- [ ] **Step 4: Verify** with `python linux-kernel-internals/tools/validate.py --all --kernel-root D:/UTLK/linux-6.18` (exit 0; all chapters within word gates; no `publication:` reasons) and `git diff` confirming owner/anchor lines and heading lines are unchanged. Apply the redundancy-tightening remedy if any chapter exceeds 15,000 words.
- [ ] **Step 5: Commit** `docs: add explanatory context to chapters 04-09`.

### Task 4: Interrupts, time, concurrency — Chapters 10–12

**Files:**
- Modify: `linux-kernel-internals/10-interrupts-and-exceptions.md`, `11-time-and-timers.md`, `12-synchronization.md`

**Interfaces:**
- Consumes: Task 1 audit rows 10–12.
- Produces: edited chapters 10–12 with insertion locations and word deltas.

- [ ] **Step 1: Read the Task 1 rows for chapters 10–12 and the target insertion points.**
- [ ] **Step 2: Insert the specified explanatory context** per the style checklist in Task 2 Step 2; where the existing opening is already strong, restrict additions to missing concrete examples, idiom explanations (for example, barrier or atomic reasoning), or hardware prerequisites.
- [ ] **Step 3: Source-check every new 6.18 claim** against `D:/UTLK/linux-6.18` and record evidence.
- [ ] **Step 4: Verify** with `python linux-kernel-internals/tools/validate.py --all --kernel-root D:/UTLK/linux-6.18` and `git diff` owner/anchor/heading check; apply the redundancy-tightening remedy if needed.
- [ ] **Step 5: Commit** `docs: add explanatory context to chapters 10-12`.

### Task 5: Memory — Chapters 13–17

**Files:**
- Modify: `linux-kernel-internals/13-physical-memory.md` … `17-numa-and-memory-policy.md`

**Interfaces:**
- Consumes: Task 1 audit rows 13–17.
- Produces: edited chapters 13–17 with insertion locations and word deltas.

- [ ] **Step 1: Read the Task 1 rows for chapters 13–17 and the target insertion points.**
- [ ] **Step 2: Insert the specified explanatory context** per the style checklist in Task 2 Step 2; where the audit identifies a missing intuition (for example, why page granularity shapes the buddy allocator, why overcommit forces early reclaim, why NUMA distance and memory tier are different questions), explain it with a concrete scenario before the structures.
- [ ] **Step 3: Source-check every new 6.18 claim** against `D:/UTLK/linux-6.18` and record evidence.
- [ ] **Step 4: Verify** with `python linux-kernel-internals/tools/validate.py --all --kernel-root D:/UTLK/linux-6.18` and `git diff` owner/anchor/heading check; apply the redundancy-tightening remedy if needed.
- [ ] **Step 5: Commit** `docs: add explanatory context to chapters 13-17`.

### Task 6: Filesystems and storage — Chapters 18–22

**Files:**
- Modify: `linux-kernel-internals/18-virtual-filesystem.md` … `22-file-io-and-io-uring.md`

**Interfaces:**
- Consumes: Task 1 audit rows 18–22.
- Produces: edited chapters 18–22 with insertion locations and word deltas.

- [ ] **Step 1: Read the Task 1 rows for chapters 18–22 and the target insertion points.**
- [ ] **Step 2: Insert the specified explanatory context** per the style checklist in Task 2 Step 2; include a concrete end-to-end scenario where the audit finds the VFS-to-block-to-file-I/O chain hard to picture, without duplicating another chapter's mechanism.
- [ ] **Step 3: Source-check every new 6.18 claim** against `D:/UTLK/linux-6.18` and record evidence.
- [ ] **Step 4: Verify** with `python linux-kernel-internals/tools/validate.py --all --kernel-root D:/UTLK/linux-6.18` and `git diff` owner/anchor/heading check; apply the redundancy-tightening remedy if needed.
- [ ] **Step 5: Commit** `docs: add explanatory context to chapters 18-22`.

### Task 7: Devices, isolation, and remaining topics — Chapters 23–31

**Files:**
- Modify: `linux-kernel-internals/23-device-model-and-drivers.md` … `31-kernel-development-and-rust.md`

**Interfaces:**
- Consumes: Task 1 audit rows 23–31.
- Produces: edited chapters 23–31 with insertion locations and word deltas.

- [ ] **Step 1: Read the Task 1 rows for chapters 23–31 and the target insertion points.**
- [ ] **Step 2: Insert the specified explanatory context** per the style checklist in Task 2 Step 2; where openings are generically titled ("Why this chapter exists"), add the missing prerequisite or motivating context identified by the audit (for example, what a container is assembled from, how DMA differs from CPU addressing, what virtualization isolation buys over namespace isolation, why signed modules matter).
- [ ] **Step 3: Source-check every new 6.18 claim** against `D:/UTLK/linux-6.18` and record evidence.
- [ ] **Step 4: Verify** with `python linux-kernel-internals/tools/validate.py --all --kernel-root D:/UTLK/linux-6.18` and `git diff` owner/anchor/heading check; apply the redundancy-tightening remedy if needed.
- [ ] **Step 5: Commit** `docs: add explanatory context to chapters 23-31`.

### Task 8: Whole-book verification, report completion, and independent review

**Files:**
- Modify: `linux-kernel-internals/README.md` (Final inventory total), `docs/superpowers/reports/2026-12-23-chapter-explanatory-context-audit.md`

**Interfaces:**
- Consumes: insertion locations, word deltas, and source evidence recorded in Tasks 2–7.
- Produces: final audit report, synchronized README, and a clean whole-book validation result.

- [ ] **Step 1: Run full validation** with `python linux-kernel-internals/tools/validate.py --all --kernel-root D:/UTLK/linux-6.18` → exit 0, 31 chapter PASS lines, `PASS README.md`, `PASS --all chapters=31 words=<new total> source=checked`; and `python linux-kernel-internals/tools/validate.py --all` → exit 0 with `source=skipped`.
- [ ] **Step 2: Synchronize `README.md` "Final inventory"** to `<new total>` and re-run the full validation to confirm the README matches.
- [ ] **Step 3: Complete the final report**: 31-row decision table, applied changes with before/after word counts per chapter, source-evidence notes, and verbatim validation output.
- [ ] **Step 4: Dispatch one fresh read-only reviewer** on the full diff from the task-1 base to HEAD, checking the five Review Focus items and correctness of new prose; fix any Critical or Important finding and re-verify with the full validator.
- [ ] **Step 5: Commit** `docs: complete explanatory context audit report and README inventory`.

## Self-Review

- **Spec coverage:** §1–§6 of the design map to Tasks 1–8; no-fixed-word-limit and clarity-first rules appear in Global Constraints and Task 2–7 Step 2/4; the `README` and report deliverables are in Task 8.
- **Step scan:** every step is a single checkable action (read, insert, source-check, verify, commit); no step contains code transcription or placeholder language.
- **Consistency:** the validator command, kernel root path, report path, and chapter ranges are identical across all tasks.
- **Review Focus:** all five items are pinned to Task 2–7 Steps 2–4 and Task 8 Step 4.
- **Proportion:** the plan is shorter than the design plus the book it modifies, with no copied chapter prose.
