# Design: Content-bearing opening headings for all 31 chapters

- Date: 2026-12-24
- Status: Proposed — awaiting approval
- Chosen approach: B (collapse the generic `## X.1 Why …` wrapper; promote a content-bearing title to `## X.1`; drop the redundant `### X.1.1` and renumber its siblings)

## 1. Intent and why

The rewritten book (`Linux Kernel Internals`, 31 chapters, 341,366 words) has clean H1 chapter titles that match `tools/chapters.json` (`Chapter 1: Architecture overview`, `Chapter 18: Virtual filesystem`, etc.). The defect is one level down: every `## X.1` opening heading uses a meta-commentary "Why X exists / comes first / deserves a chapter" framing, with nine consecutive chapters (22–30) literally titled "Why this chapter exists".

Two things make this unsuitable for a published book:

1. **The table of contents reads as editorial self-justification, not technical content.** "Why hardware foundations come first" tells a reader nothing about rings, DPL checks, `_PAGE_USER`, or privilege transitions.
2. **The 2026-12-23 explanatory-context pass changed what `§X.1` contains.** Eleven chapters now carry substantive prerequisite orientation or worked scenarios in `§X.1` (book-level OS orientation in Ch01, rings in Ch02, E820 in Ch03, a two-task EEVDF example in Ch05, a `cp` trace through six VFS objects in Ch18, and more). The "Why … comes first" titles actively conceal that material.

Keeping only a handful of "comes first / deserve a chapter" titles fixed would leave roughly 20 "Why X exists" headings in the book, so the defect would remain. The user therefore rejected the partial approach and selected approach B for a consistent, whole-book opening hierarchy.

## 2. Goals, non-goals, anti-goals

**Goals**

1. Give every `## X.1` heading a content-bearing title that names the prerequisite, abstraction, or problem the section actually delivers.
2. Eliminate the redundant `### X.1.1` layer created by stacking a generic `## X.1 Why …` above a descriptive `### X.1.1 …`, so the two-level outline is clean.
3. Preserve all prose, concept owner/anchor markers, the C1–C8 conceptual spine (`§1.16`), H1 chapter titles, version stamps, links, diagrams, word counts, and publication-safe identity byte-identically apart from heading lines and the specified in-text section-number references.
4. Keep the table of contents, PDF bookmarks, and internal cross-references consistent; rebuild the PDF and verify the whole book.

**Non-goals**

- Changing H1 chapter titles or `tools/chapters.json` (the PDF builder enforces exact equality between the H1 after `# Chapter N:` and the manifest title).
- Adding, removing, or rewriting chapter prose, explanatory context, or technical claims.
- Renumbering anything outside `§X.1.*` (all `§X.2` and higher headings stay fixed), or rewriting dated specs, plans, and audit reports.
- Changing `tools/validate.py`, `tools/concepts.json`, `tools/book.json`, or `tools/pdf/**`.

**Anti-goals (what would make this a failure)**

- Leaving any `## X.1` heading that merely justifies the chapter's existence.
- Promoting a generic `### X.1.1` such as "Where this chapter fits" verbatim to `## X.1`.
- Breaking the 11 in-text `section X.1.N` references or the two internal anchor links.
- Letting `§1.16`'s "conceptual spine" heading (required by `tools/validate.py`) change.

## 3. Constraints and evidence from the current text

| Item | Measured state |
|---|---|
| `## X.1` headings | 31, all in the "Why …" family except `§31.1 Scope and how this chapter fits into the book` |
| `### X.1.N` headings | 95, in Chapters 06–30; Chapters 01–05 and 31 have none |
| In-text `section X.1.N` references | 11 genuine prose references, all intra-chapter (Ch12 x5, Ch15 x1, Ch16 x3, Ch28 x1, Ch30 x2) |
| Internal Markdown anchor links | 2 book-wide: `README.md` → `01-architecture-overview.md#116-the-conceptual-spine` and `15-process-address-space.md` → `16-reclaim-and-swap.md#16211-reverse-mapping-how-a-folio-finds-its-ptes`; neither targets `§X.1.*` |
| Validator heading rule | `tools/validate.py` requires a level-2 heading containing "conceptual spine" in Ch01 (`§1.16`) and checks owner/anchor markers; no rule constrains `§X.1` wording |
| PDF builder heading rule | `tools/pdf/src/render.mjs:validateTitle()` requires H1 (minus `# Chapter N:`) to equal `tools/chapters.json` title; PDF anchors are generated from headings at build time |
| Prior approved design | `2026-12-23-chapter-explanatory-context-design.md` fixed "no existing heading number changes". This design explicitly supersedes that rule **only for `§X.1.N` headings in Chapters 06–30**; all other structural boundaries remain in force. |

## 4. Approaches considered

**A — Retitle all 31 `## X.1` headings, keep every `### X.1.N` and all numbering.** Zero renumbering risk; smallest diff. Rejected: Chapters 06–30 would carry adjacent near-duplicate headings (for example, `§22.1 The boundary between a system call and a storage request` immediately followed by `§22.1.1 The boundary between a system call and a storage request`), so the outline would remain clumsy.

**B — Collapse the generic wrapper (chosen).** Replace `## X.1 Why …` with a content-bearing title, delete the `### X.1.1` heading line (its body stays as opening prose under the new `§X.1`), and renumber `### X.1.N` (N≥2) to `### X.1.(N-1)` with matching in-text reference updates. Chapters 01–05 and 31, which have no `### X.1.1`, simply receive a new `§X.1` title. Produces a clean two-level hierarchy with no duplicate adjacent headings. Cost is mechanical renumbering in 25 chapters; measured linkage shows no external link or anchor depends on `§X.1.N`.

## 5. The design

### 5.1 Exact new `## X.1` titles

Where the existing `### X.1.1` is already substantive, it is promoted (occasionally with a short clarifying suffix). Where `### X.1.1` is generic ("Vocabulary and reading scope", "Where this chapter fits", "A comparison that fixes the vocabulary", "A source map for navigation"), a title is composed from the `§X.1` lead prose instead and the generic heading is removed.

| Chapter | New `## X.1` title | Source of title |
|---|---|---|
| 01 | What the kernel does and what this book assumes | `§1.1` lead + added book-level orientation / commitments |
| 02 | Privilege rings and the hardware contract | `§2.1` lead + added hardware context |
| 03 | From firmware state to a deterministic boot | `§3.1` lead + added E820 context |
| 04 | Tasks, address spaces, and the process abstraction | `§4.1` lead and C2 owner |
| 05 | Sharing CPUs and the fair-scheduling problem | `§5.1` lead and C3 owner |
| 06 | The system-call boundary | `§6.1` lead and C1 owner (former `§6.1.1 Vocabulary and reading scope` was generic) |
| 07 | Asynchronous events and synchronous delivery | `§7.1` lead (former `§7.1.1 Where this chapter fits` was generic) |
| 08 | Crossing the address-space boundary | `§8.1` lead (former `§8.1.1 A comparison that fixes the vocabulary` was generic) |
| 09 | Turning an inert file into a live process | `§9.1` lead (former `§9.1.1 A comparison that fixes the vocabulary` was generic) |
| 10 | Exceptions and interrupts: two streams through one door | promoted `§10.1.1` |
| 11 | Two hardware roles: clocksource and clockevent | promoted `§11.1.1` |
| 12 | The three sources of concurrency | promoted `§12.1.1` |
| 13 | The gap between address space and addressable RAM | promoted `§13.1.1` |
| 14 | The gap between page frames and kernel objects | promoted `§14.1.1` |
| 15 | The hardware gives protection, not a memory model | promoted `§15.1.1` |
| 16 | Reservation is not residence | promoted `§16.1.1` |
| 17 | The hardware fact that software cannot hide | promoted `§17.1.1` |
| 18 | One set of objects for many storage models | promoted `§18.1.1` |
| 19 | A cache between files and memory | promoted `§19.1.1` |
| 20 | The gap between a bio and a device command | promoted `§20.1.1` |
| 21 | The layer between VFS and storage | promoted `§21.1.1` |
| 22 | The boundary between a system call and a storage request | promoted `§22.1.1` |
| 23 | The problem the device model solves | promoted `§23.1.1` |
| 24 | Two node kinds, one registration problem | promoted `§24.1.1` |
| 25 | The address a device uses is not a CPU address | promoted `§25.1.1` |
| 26 | Two orthogonal primitives: namespaces and cgroups | promoted `§26.1.1` with clarifying suffix |
| 27 | Three questions, three layers of machinery | promoted `§27.1.1` |
| 28 | Three questions about a running kernel | promoted `§28.1.1` |
| 29 | Two directions of the same problem | promoted `§29.1.1` |
| 30 | The problem loadable modules solve | promoted `§30.1.1` |
| 31 | Where development, build, and Rust fit in the kernel | `§31.1` lead + added Rust motivation |

### 5.2 Mechanical transformation rules

1. **Chapters 01–05 and 31:** replace only the `## X.1` line with the title in §5.1. No other line in those chapters changes.
2. **Chapters 06–30:**
   - Replace the `## X.1 Why …` line with the title in §5.1.
   - Delete the `### X.1.1 …` heading line only; keep all lines of its body immediately after the new `## X.1` heading (or after the existing lead paragraphs and concept markers that precede it).
   - For every remaining `### X.1.N` heading (N ≥ 2) in the same chapter, decrement N by 1 in the heading number only.
   - For every intra-chapter prose reference `section X.1.N` with N ≥ 2, decrement N by 1. (The 11 references are in Ch12, Ch15, Ch16, Ch28, Ch30.)
   - Leave later rationale headings that contain "Why" (for example `§17.1.9 Why the four mechanisms are kept separate`) intact; those name genuine design rationale, not chapter justification.
3. **Byte-identical content:** no change to H1 lines, `## X.2` and higher headings, `### X.2.*` and higher headings, concept owner/anchor blockquotes, the `§1.16` conceptual spine table, version stamps, links, Mermaid fences, or prose outside the specified `section X.1.N` references. Word count per chapter is unchanged (except the removed heading-label words, which reduce total word count slightly).

### 5.3 Documentation and verification

- Dated specs, plans, and audit reports under `docs/superpowers/` stay unchanged as historical records. The final closeout report (created during implementation) includes an old → new `§X.1.N` mapping note so historical section references remain interpretable.
- `README.md` needs no change: it does not reference any `§X.1` heading, and its "Final inventory" word total must be synchronized to the validator's new total if heading-label words change the count.
- Verify with `python linux-kernel-internals/tools/validate.py --all --kernel-root D:/UTLK/linux-6.18` (exit 0, 31 chapter PASS lines, `source=checked`) and `python linux-kernel-internals/tools/validate.py --all` (`source=skipped`), plus `bun test` in `tools/pdf`.
- Rebuild `linux-kernel-internals/build/Linux Kernel Internals.pdf` with `bun tools/pdf/build.mjs` and confirm its self-check passes (outline count drops by 25 — one collapsed `### X.1.1` heading line per chapter in Chapters 06–30 — from 1,353 to 1,328; exact figure determined by the build).
- Run a structural `git diff` check proving no H1, `§X.2+`, concept owner/anchor, version stamp, or `tools/` line changed.

## 6. What is left to the planner

Translate the 31-title table and mechanical rules into ordered, verifiable tasks: heading edits grouped by chapter range, prose reference updates, README inventory synchronization, closeout report with old → new section mapping, full validation, PDF rebuild, and an independent diff review against the five structural invariants in §5.3. The planner may settle mechanical sequencing details that do not change the title table, the collapse rule, or the acceptance criteria.
