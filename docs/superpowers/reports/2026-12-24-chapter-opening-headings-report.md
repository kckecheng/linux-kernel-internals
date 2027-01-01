# Chapter opening heading redesign: closeout report

- Date: 2026-12-24
- Spec: `docs/superpowers/specs/2026-12-24-chapter-opening-headings-design.md` (approach B — collapse the generic `## X.1 Why …` wrapper)
- Plan: `docs/superpowers/plans/2026-12-24-chapter-opening-headings.md`
- Base commit: `58248fd` (`docs: design and plan for content-bearing chapter opening headings`); implementation commits `b047e71`, `5316291`, `f3ce135`, `39e2ec4`, `995af75`, plus this task's inventory/report/PDF closeout.
- Scope: `linux-kernel-internals/01-architecture-overview.md` … `31-kernel-development-and-rust.md`, plus `linux-kernel-internals/README.md` ("Final inventory").
- Outcome: all 31 `## X.1` titles replaced with content-bearing titles; 25 redundant `### X.1.1` heading lines collapsed in Chapters 06–30; 70 remaining `### X.1.N` headings renumbered; 10 intra-chapter prose `section X.1.N` references updated; total chapter word count 341,366 → 341,218 (−148, entirely from replaced/removed heading-label words).

## 1. Old → new `## X.1` title mapping (31 chapters)

| Ch | File | Old `## X.1` | New `## X.1` |
|---|---|---|---|
| 01 | `01-architecture-overview.md` | Why an architecture overview comes first | What the kernel does and what this book assumes |
| 02 | `02-x86-64-hardware-foundations.md` | Why hardware foundations come first | Privilege rings and the hardware contract |
| 03 | `03-boot-and-initialization.md` | Why boot and initialization deserve a chapter | From firmware state to a deterministic boot |
| 04 | `04-processes-and-threads.md` | Why processes and threads deserve a chapter | Tasks, address spaces, and the process abstraction |
| 05 | `05-scheduling.md` | Why the scheduler exists | Sharing CPUs and the fair-scheduling problem |
| 06 | `06-system-calls-and-entry.md` | Why the syscall boundary exists | The system-call boundary |
| 07 | `07-signals.md` | Why the signal subsystem exists | Asynchronous events and synchronous delivery |
| 08 | `08-interprocess-communication.md` | Why interprocess communication exists | Crossing the address-space boundary |
| 09 | `09-program-execution.md` | Why program execution exists | Turning an inert file into a live process |
| 10 | `10-interrupts-and-exceptions.md` | Why interrupts and exceptions exist | Exceptions and interrupts: two streams through one door |
| 11 | `11-time-and-timers.md` | Why time and timers exist | Two hardware roles: clocksource and clockevent |
| 12 | `12-synchronization.md` | Why synchronization exists | The three sources of concurrency |
| 13 | `13-physical-memory.md` | Why physical memory management exists | The gap between address space and addressable RAM |
| 14 | `14-slab-and-object-allocators.md` | Why object allocators exist | The gap between page frames and kernel objects |
| 15 | `15-process-address-space.md` | Why the address-space abstraction exists | The hardware gives protection, not a memory model |
| 16 | `16-reclaim-and-swap.md` | Why reclaim exists | Reservation is not residence |
| 17 | `17-numa-and-memory-policy.md` | Why NUMA exists | The hardware fact that software cannot hide |
| 18 | `18-virtual-filesystem.md` | Why the VFS exists | One set of objects for many storage models |
| 19 | `19-page-cache-and-writeback.md` | Why the page cache and writeback exist | A cache between files and memory |
| 20 | `20-block-layer.md` | Why the block layer exists | The gap between a bio and a device command |
| 21 | `21-filesystems.md` | Why filesystems exist | The layer between VFS and storage |
| 22 | `22-file-io-and-io-uring.md` | Why this chapter exists | The boundary between a system call and a storage request |
| 23 | `23-device-model-and-drivers.md` | Why this chapter exists | The problem the device model solves |
| 24 | `24-char-and-block-drivers.md` | Why this chapter exists | Two node kinds, one registration problem |
| 25 | `25-iommu-and-dma.md` | Why this chapter exists | The address a device uses is not a CPU address |
| 26 | `26-namespaces-and-cgroups.md` | Why this chapter exists | Two orthogonal primitives: namespaces and cgroups |
| 27 | `27-security-and-hardening.md` | Why this chapter exists | Three questions, three layers of machinery |
| 28 | `28-tracing-and-observability.md` | Why this chapter exists | Three questions about a running kernel |
| 29 | `29-virtualization.md` | Why this chapter exists | Two directions of the same problem |
| 30 | `30-modules-and-livepatch.md` | Why this chapter exists | The problem loadable modules solve |
| 31 | `31-kernel-development-and-rust.md` | Scope and how this chapter fits into the book | Where development, build, and Rust fit in the kernel |

## 2. General `§X.1.N` renumbering rule

- **Chapters 01–05 and 31** have no `### X.1.N` headings; only the `## X.1` line changed.
- **Chapters 06–30** (25 chapters):
  1. The `### X.1.1 …` heading line is deleted; its body paragraphs remain verbatim immediately under the new `## X.1` heading (or after the existing lead paragraphs and concept markers).
  2. Every remaining `### X.1.N` heading with N ≥ 2 becomes `### X.1.(N−1)` (heading number only).
  3. Every intra-chapter prose reference `section X.1.N` with N ≥ 2 becomes `section X.1.(N−1)`.
  4. `§X.2` and higher headings, H1 titles, concept owner/anchor markers, the `§1.16` conceptual spine, version stamps, links, Mermaid fences, and all other prose remain byte-identical. Later rationale headings containing "Why" keep their wording after their number decrement (for example old `§17.1.9 Why the four mechanisms are kept separate` is now `§17.1.8 Why the four mechanisms are kept separate`).
- Net effect: `### X.1.N` headings drop from 95 to 70; 25 heading lines removed. The old → new mapping is therefore uniform: old `§X.1.1` content is promoted into `§X.1`, and old `§X.1.N` (N ≥ 2) → new `§X.1.(N−1)` in each of Chapters 06–30.

### Updated prose reference sites

Ten `section X.1.N` prose references exist in the corpus and all ten were updated. (The design and plan quote an aggregate "11", but their per-chapter breakdown in the plan is 4 + 1 + 2 + 1 + 2 = 10, matching the corpus; there is no eleventh prose reference.) The spec §3 parenthetical counts (`5+1+3+1+2`) sum to 12, so all three documents overcounted by one, arising from a false-positive `#### 6.3.1.1` substring match during the initial scan. Line numbers are post-edit.

| # | File:line | Old → new | Context |
|---|---|---|---|
| 1 | `12-synchronization.md:15` | `section 12.1.3` → `section 12.1.2` | Lock-choice decision tree (preemption paragraph) |
| 2 | `12-synchronization.md:187` | `section 12.1.2` → `section 12.1.1` | Context rules (`struct lockdep_map` paragraph) |
| 3 | `12-synchronization.md:342` | `section 12.1.3` → `section 12.1.2` | Lock-choice decision tree (SRCU paragraph) |
| 4 | `12-synchronization.md:362` | `section 12.1.2` → `section 12.1.1` | Context rules (`CONFIG_PROVE_LOCKING` paragraph) |
| 5 | `15-process-address-space.md:340` | `section 15.1.4` → `section 15.1.3` | Historical note (scope discipline) |
| 6 | `16-reclaim-and-swap.md:396` | `section 16.1.5` → `section 16.1.4` | Historical note (scope discipline) |
| 7 | `16-reclaim-and-swap.md:402` | `section 16.1.5` → `section 16.1.4` | "Then and now" paragraph |
| 8 | `28-tracing-and-observability.md:304` | `section 28.1.3` → `section 28.1.2` | Configuration boundary |
| 9 | `30-modules-and-livepatch.md:77` | `section 30.1.3` → `section 30.1.2` | Virtualization functions named |
| 10 | `30-modules-and-livepatch.md:438` | `section 30.1.3` → `section 30.1.2` | Canonical names listed |

## 3. Per-chapter word deltas

Word count is `str.split()` on the whole chapter file (validator definition). Deltas are due solely to changed/removed heading-label words and the `section X.1.N` reference numerals.

| Ch | File | Before | After | Delta | `### X.1.N` before → after |
|---|---|---:|---:|---:|---:|
| 01 | `01-architecture-overview.md` | 12,321 | 12,324 | +3 | 0 → 0 |
| 02 | `02-x86-64-hardware-foundations.md` | 11,259 | 11,260 | +1 | 0 → 0 |
| 03 | `03-boot-and-initialization.md` | 11,154 | 11,154 | 0 | 0 → 0 |
| 04 | `04-processes-and-threads.md` | 10,422 | 10,422 | 0 | 0 → 0 |
| 05 | `05-scheduling.md` | 11,340 | 11,342 | +2 | 0 → 0 |
| 06 | `06-system-calls-and-entry.md` | 11,202 | 11,194 | −8 | 1 → 0 |
| 07 | `07-signals.md` | 10,333 | 10,327 | −6 | 4 → 3 |
| 08 | `08-interprocess-communication.md` | 10,859 | 10,851 | −8 | 2 → 1 |
| 09 | `09-program-execution.md` | 10,309 | 10,305 | −4 | 3 → 2 |
| 10 | `10-interrupts-and-exceptions.md` | 10,866 | 10,858 | −8 | 6 → 5 |
| 11 | `11-time-and-timers.md` | 10,614 | 10,607 | −7 | 5 → 4 |
| 12 | `12-synchronization.md` | 10,335 | 10,330 | −5 | 5 → 4 |
| 13 | `13-physical-memory.md` | 11,171 | 11,164 | −7 | 3 → 2 |
| 14 | `14-slab-and-object-allocators.md` | 11,050 | 11,044 | −6 | 5 → 4 |
| 15 | `15-process-address-space.md` | 11,356 | 11,349 | −7 | 6 → 5 |
| 16 | `16-reclaim-and-swap.md` | 12,113 | 12,108 | −5 | 7 → 6 |
| 17 | `17-numa-and-memory-policy.md` | 10,951 | 10,946 | −5 | 9 → 8 |
| 18 | `18-virtual-filesystem.md` | 11,516 | 11,510 | −6 | 2 → 1 |
| 19 | `19-page-cache-and-writeback.md` | 10,435 | 10,426 | −9 | 3 → 2 |
| 20 | `20-block-layer.md` | 10,943 | 10,936 | −7 | 3 → 2 |
| 21 | `21-filesystems.md` | 10,553 | 10,548 | −5 | 3 → 2 |
| 22 | `22-file-io-and-io-uring.md` | 12,723 | 12,717 | −6 | 3 → 2 |
| 23 | `23-device-model-and-drivers.md` | 11,088 | 11,082 | −6 | 3 → 2 |
| 24 | `24-char-and-block-drivers.md` | 10,221 | 10,215 | −6 | 3 → 2 |
| 25 | `25-iommu-and-dma.md` | 11,007 | 11,001 | −6 | 3 → 2 |
| 26 | `26-namespaces-and-cgroups.md` | 10,326 | 10,323 | −3 | 3 → 2 |
| 27 | `27-security-and-hardening.md` | 11,517 | 11,511 | −6 | 3 → 2 |
| 28 | `28-tracing-and-observability.md` | 10,346 | 10,340 | −6 | 3 → 2 |
| 29 | `29-virtualization.md` | 11,590 | 11,584 | −6 | 3 → 2 |
| 30 | `30-modules-and-livepatch.md` | 10,224 | 10,218 | −6 | 4 → 3 |
| 31 | `31-kernel-development-and-rust.md` | 11,222 | 11,222 | 0 | 0 → 0 |
| **Total** | **31 chapters** | **341,366** | **341,218** | **−148** | **95 → 70** |

`linux-kernel-internals/README.md` line 94 ("Final inventory") was synchronized from 341,366 to 341,218.

## 4. Historical references in dated documents

Dated specs, plans, and audit reports under `docs/superpowers/` retain their historical `§X.1.N` section numbers as point-in-time records. When cross-checking an old reference against the current book, apply the uniform mapping in §2 above: old `§X.1.1` → current `§X.1` (promoted title), and old `§X.1.N` (N ≥ 2) → current `§X.1.(N−1)` for Chapters 06–30; Chapters 01–05 and 31 have no `§X.1.N` subsections.

## 5. Structural diff check

A strict line classification of `git diff 58248fd..HEAD -- linux-kernel-internals/` found **zero unexpected changed lines**: 31 `## X.1` replacements (31 deletions + 31 insertions), 25 deleted `### X.1.1` heading lines, 25 deleted blank lines left by those deletions, 70 decremented `### X.1.N` heading lines, 10 prose `section X.1.N` reference lines, and 1 `README.md` "Final inventory" line — 112 insertions and 162 deletions in total. No H1, `§X.2+`, concept owner/anchor marker, version stamp, link, Mermaid fence, or `tools/` file changed; no body paragraph was deleted.

## 6. Verification: verbatim validator output

Both commands were run after the README synchronization; each exited 0 with 31 chapter PASS lines, `PASS README.md`, and the final summary line.

### `python linux-kernel-internals/tools/validate.py --all --kernel-root D:/UTLK/linux-6.18`

```text
PASS 01-architecture-overview.md words=12324 mermaid=4 links=54 paths=134 symbols=86 source=checked
PASS 02-x86-64-hardware-foundations.md words=11260 mermaid=6 links=15 paths=92 symbols=198 source=checked
PASS 03-boot-and-initialization.md words=11154 mermaid=4 links=10 paths=64 symbols=321 source=checked
PASS 04-processes-and-threads.md words=10422 mermaid=3 links=28 paths=36 symbols=360 source=checked
PASS 05-scheduling.md words=11342 mermaid=4 links=20 paths=35 symbols=275 source=checked
PASS 06-system-calls-and-entry.md words=11194 mermaid=2 links=22 paths=18 symbols=206 source=checked
PASS 07-signals.md words=10327 mermaid=2 links=27 paths=15 symbols=235 source=checked
PASS 08-interprocess-communication.md words=10851 mermaid=4 links=25 paths=13 symbols=470 source=checked
PASS 09-program-execution.md words=10305 mermaid=2 links=25 paths=23 symbols=381 source=checked
PASS 10-interrupts-and-exceptions.md words=10858 mermaid=2 links=20 paths=27 symbols=344 source=checked
PASS 11-time-and-timers.md words=10607 mermaid=2 links=28 paths=33 symbols=271 source=checked
PASS 12-synchronization.md words=10330 mermaid=2 links=34 paths=42 symbols=307 source=checked
PASS 13-physical-memory.md words=11164 mermaid=2 links=36 paths=45 symbols=262 source=checked
PASS 14-slab-and-object-allocators.md words=11044 mermaid=2 links=24 paths=17 symbols=326 source=checked
PASS 15-process-address-space.md words=11349 mermaid=2 links=40 paths=30 symbols=287 source=checked
PASS 16-reclaim-and-swap.md words=12108 mermaid=2 links=26 paths=31 symbols=345 source=checked
PASS 17-numa-and-memory-policy.md words=10946 mermaid=2 links=10 paths=20 symbols=403 source=checked
PASS 18-virtual-filesystem.md words=11510 mermaid=2 links=25 paths=20 symbols=372 source=checked
PASS 19-page-cache-and-writeback.md words=10426 mermaid=2 links=25 paths=20 symbols=279 source=checked
PASS 20-block-layer.md words=10936 mermaid=2 links=28 paths=28 symbols=189 source=checked
PASS 21-filesystems.md words=10548 mermaid=3 links=26 paths=16 symbols=243 source=checked
PASS 22-file-io-and-io-uring.md words=12717 mermaid=3 links=42 paths=28 symbols=323 source=checked
PASS 23-device-model-and-drivers.md words=11082 mermaid=3 links=30 paths=30 symbols=454 source=checked
PASS 24-char-and-block-drivers.md words=10215 mermaid=2 links=22 paths=21 symbols=409 source=checked
PASS 25-iommu-and-dma.md words=11001 mermaid=2 links=22 paths=15 symbols=281 source=checked
PASS 26-namespaces-and-cgroups.md words=10323 mermaid=2 links=37 paths=24 symbols=206 source=checked
PASS 27-security-and-hardening.md words=11511 mermaid=2 links=30 paths=45 symbols=212 source=checked
PASS 28-tracing-and-observability.md words=10340 mermaid=2 links=20 paths=41 symbols=132 source=checked
PASS 29-virtualization.md words=11584 mermaid=2 links=22 paths=47 symbols=253 source=checked
PASS 30-modules-and-livepatch.md words=10218 mermaid=3 links=13 paths=69 symbols=434 source=checked
PASS 31-kernel-development-and-rust.md words=11222 mermaid=2 links=63 paths=81 symbols=1 source=checked
PASS README.md
PASS --all chapters=31 words=341218 source=checked
```

### `python linux-kernel-internals/tools/validate.py --all`

```text
PASS 01-architecture-overview.md words=12324 mermaid=4 links=54 paths=0 symbols=0 source=skipped
PASS 02-x86-64-hardware-foundations.md words=11260 mermaid=6 links=15 paths=0 symbols=0 source=skipped
PASS 03-boot-and-initialization.md words=11154 mermaid=4 links=10 paths=0 symbols=0 source=skipped
PASS 04-processes-and-threads.md words=10422 mermaid=3 links=28 paths=0 symbols=0 source=skipped
PASS 05-scheduling.md words=11342 mermaid=4 links=20 paths=0 symbols=0 source=skipped
PASS 06-system-calls-and-entry.md words=11194 mermaid=2 links=22 paths=0 symbols=0 source=skipped
PASS 07-signals.md words=10327 mermaid=2 links=27 paths=0 symbols=0 source=skipped
PASS 08-interprocess-communication.md words=10851 mermaid=4 links=25 paths=0 symbols=0 source=skipped
PASS 09-program-execution.md words=10305 mermaid=2 links=25 paths=0 symbols=0 source=skipped
PASS 10-interrupts-and-exceptions.md words=10858 mermaid=2 links=20 paths=0 symbols=0 source=skipped
PASS 11-time-and-timers.md words=10607 mermaid=2 links=28 paths=0 symbols=0 source=skipped
PASS 12-synchronization.md words=10330 mermaid=2 links=34 paths=0 symbols=0 source=skipped
PASS 13-physical-memory.md words=11164 mermaid=2 links=36 paths=0 symbols=0 source=skipped
PASS 14-slab-and-object-allocators.md words=11044 mermaid=2 links=24 paths=0 symbols=0 source=skipped
PASS 15-process-address-space.md words=11349 mermaid=2 links=40 paths=0 symbols=0 source=skipped
PASS 16-reclaim-and-swap.md words=12108 mermaid=2 links=26 paths=0 symbols=0 source=skipped
PASS 17-numa-and-memory-policy.md words=10946 mermaid=2 links=10 paths=0 symbols=0 source=skipped
PASS 18-virtual-filesystem.md words=11510 mermaid=2 links=25 paths=0 symbols=0 source=skipped
PASS 19-page-cache-and-writeback.md words=10426 mermaid=2 links=25 paths=0 symbols=0 source=skipped
PASS 20-block-layer.md words=10936 mermaid=2 links=28 paths=0 symbols=0 source=skipped
PASS 21-filesystems.md words=10548 mermaid=3 links=26 paths=0 symbols=0 source=skipped
PASS 22-file-io-and-io-uring.md words=12717 mermaid=3 links=42 paths=0 symbols=0 source=skipped
PASS 23-device-model-and-drivers.md words=11082 mermaid=3 links=30 paths=0 symbols=0 source=skipped
PASS 24-char-and-block-drivers.md words=10215 mermaid=2 links=22 paths=0 symbols=0 source=skipped
PASS 25-iommu-and-dma.md words=11001 mermaid=2 links=22 paths=0 symbols=0 source=skipped
PASS 26-namespaces-and-cgroups.md words=10323 mermaid=2 links=37 paths=0 symbols=0 source=skipped
PASS 27-security-and-hardening.md words=11511 mermaid=2 links=30 paths=0 symbols=0 source=skipped
PASS 28-tracing-and-observability.md words=10340 mermaid=2 links=20 paths=0 symbols=0 source=skipped
PASS 29-virtualization.md words=11584 mermaid=2 links=22 paths=0 symbols=0 source=skipped
PASS 30-modules-and-livepatch.md words=10218 mermaid=3 links=13 paths=0 symbols=0 source=skipped
PASS 31-kernel-development-and-rust.md words=11222 mermaid=2 links=63 paths=0 symbols=0 source=skipped
PASS README.md
PASS --all chapters=31 words=341218 source=skipped
```

## 7. PDF rebuild and self-check

Command (from the worktree root, targeting the worktree's book root):

```bash
bun tools/pdf/build.mjs --root D:/UTLK/.worktrees/chapter-opening-headings/linux-kernel-internals
```

Verbatim build output:

```text
Self-check passed: PDF has 500 pages, 1328 outline entries, 352 unique internal link targets (1331 raw annotations).
Build complete: D:/UTLK/.worktrees/chapter-opening-headings/linux-kernel-internals/build/Linux Kernel Internals.pdf
```

The outline count dropped from 1,353 to **1,328** (delta −25), exactly matching the 25 collapsed `### X.1.1` heading lines in Chapters 06–30; all 31 `## X.1` titles and 70 remaining `### X.1.N` headings were replaced/renumbered, not added. The rebuilt outline contains zero `Why this chapter exists` entries. `bun test` in `tools/pdf` passed (`53 pass, 0 fail, 118 expect() calls`). The PDF artifact is gitignored; the controller rebuilds the main-checkout PDF after integration.
