# Modern UTLK (Linux 6.18, x86_64) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use subagent-driven-development (recommended) or executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Write an English book on Linux 6.18 kernel internals for x86_64, with Mermaid diagrams and a linked index, using the original UTLK as a topic map only. Baseline is 31 chapters at 10,000–15,000 words each (≈310,000–465,000 words). Conceptually heavy chapters may be split, taking the final count toward the spec's 30–40 range and the total toward the spec's 300,000–600,000 envelope (most likely 400,000–500,000, comparable to the original's depth). `tools/chapters.json`, not a fixed count, is authoritative for the final chapter list.

**Architecture:** Each chapter is one self-contained Markdown document in `D:/UTLK/linux-kernel-internals-6.18/`, drafted against the verified local 6.18 source tree at `D:/UTLK/linux-6.18`. A shared validator (`tools/validate.py`) enforces the version stamp, word budget, Mermaid fence balance, link targets, source-path existence, and canonical symbol existence before each chapter is accepted. Chapters are produced in ascending order so terminology is fixed before cross-references are written.

**Tech Stack:** Markdown, Mermaid, Python 3.13 (validator only), Git (one repository at the workspace root `D:/UTLK`; per-chapter commits are made from inside the output directory), GNU tools available in Git Bash.

**Spec:** `D:/UTLK/docs/superpowers/specs/2026-12-19-linux-kernel-internals-6.18-design.md`

## Scope note

One plan is retained rather than one per part because the parts cross-link and share terminology; each chapter is independently verifiable but not independently useful. Source paths and symbol anchors named below were checked against the extracted 6.18 tree before this plan was written.

## Global Constraints

- Output language: English (explicit user request, for term accuracy).
- Architecture: x86_64 only — no i386, protected mode, PAE, or other-architecture coverage.
- Kernel baseline: Linux 6.18.x LTS; source of truth `D:/UTLK/linux-6.18` (Makefile verified `VERSION = 6`, `PATCHLEVEL = 18`).
- Medium: Markdown files + inline ```mermaid blocks; no external image assets.
- Depth per document: 10,000–15,000 words; split heavier topics rather than exceed this.
- Splits are permitted and expected for the named heavy topics (spec Book structure section). To split, replace the single manifest entry with two numbered entries in `tools/chapters.json` (e.g. `05a-...`, `05b-...`), update the index links, and revalidate; the manifest is authoritative for the final list and count. Never leave a split chapter unregistered — `--all` checks only manifest entries and rejects stray chapter files.
- Every document begins with the exact stamp: `Validated against: Linux 6.18.x (x86_64)`.
- Reference config: upstream `arch/x86/configs/x86_64_defconfig` defines the default build; the source tree defines capability. Label config-dependent features with exact `CONFIG_*` symbols and default state (notably `CONFIG_LRU_GEN`, DAMON, io_uring, BPF, KVM, PREEMPT_RT, XFS, btrfs, overlayfs, all absent from defconfig).
- Ownership: one owning chapter per cross-cutting mechanism; other chapters link instead of duplicating (table in spec).
- Production order: strict part order, chapter numbers ascending; no parallel drafting.
- Citation style: kernel-relative paths such as `kernel/sched/fair.c`, `mm/vmscan.c`.
- "Then and now" notes only where a 2.6 mechanism was replaced, and only inside a `> **Then and now:**` blockquote paragraph (wrapped lines are part of the same paragraph).
- Forward-looking notes: for fast-moving subsystems, state 6.18 behavior as fact and, where it differs from later kernels, add a `> **Since 6.18:**` blockquote paragraph. Required in chapters 05, 16, 22, 28, 31; optional elsewhere. Do not blend 6.18 and later behavior into one statement.
- Output location: `D:/UTLK/linux-kernel-internals-6.18/`; index is `README.md`.

## Review Focus

These are the failure modes the spec implies but that no single chapter's content checklist fully exercises. Each is pinned to a validation command below.

1. **Depth below the original** — a 4,000-word explainer would fail the user's explicit depth requirement. Pinned by the word-count gate in `tools/validate.py` on every chapter.
2. **Invented or stale source references** — a plausible-looking function or path that does not exist in 6.18 would silently propagate. Pinned by path-existence and symbol-existence checks in `tools/validate.py`.
3. **Scope leakage to non-x86_64** — i386/protected-mode/PAE content would violate an explicit constraint. Pinned by the forbidden-term check in `tools/validate.py`.
4. **Config-dependent behavior asserted as universal** — MGLRU, io_uring, KVM and others are off in `x86_64_defconfig`. Pinned by the config-label check in `tools/validate.py` and the per-chapter config audit step.
5. **Broken cross-links** — a link to a chapter that does not exist. Pinned by the manifest-based link check and the final `--all` validation. Ownership duplication is governed by the ownership table in the spec and each task's Interfaces section; the validator checks link targets, not semantic duplication, so reviewers must check ownership manually.

---

## Shared Chapter Procedure

Every chapter task (Tasks 2–32) executes this procedure with the inputs listed in that task.

- **Research.** Read each listed source file; run targeted `grep -nF` searches for the listed symbols. Record the exact paths and symbol forms found. If a listed symbol is absent, locate the real 6.18 equivalent and use it — never carry forward an unverified name.
- **Draft.** Write the file at the exact path given. Sections, in order: (1) title and one-sentence scope; (2) the exact version stamp; (3) why the subsystem exists; (4) key data structures with real names, fields, and source paths; (5) control flow through named functions with at least the listed Mermaid diagrams; (6) interactions with other subsystems using relative links drawn only from `tools/chapters.json`; (7) any required `> **Then and now:**` note and, in chapters 05/16/22/28/31, a `> **Since 6.18:**` note; (8) config labels with exact symbols and default state for every gated feature mentioned; (9) further reading with official `Documentation/` paths. Do not include history sections for their own sake.
- **Validate.** Run `python tools/validate.py <file>` from `D:/UTLK/linux-kernel-internals-6.18`. Required output begins `PASS` and includes a word count within 10,000–15,000. If it reports `FAIL`, correct the listed reasons and rerun until it passes.
- **Commit.** From inside the output directory, `git add <file>` then `git commit -m "docs(<chapter>): <topic>"`; the commit is recorded in the root repository at `D:/UTLK`.

`tools/validate.py` interface (fixed for all tasks):

```
python tools/validate.py <chapter.md>          # validate one chapter
python tools/validate.py --fixture <file.md>   # validate a test fixture with word-count gate relaxed
python tools/validate.py --all                 # validate all manifest chapters + README
```

`--fixture` applies every check except words and durability (those depend on real chapter content and length); it exists only for the fixture tests in Task 1 and must not be used on real chapters. Exit 0 on PASS, 1 on FAIL. PASS line format: `PASS <file> words=<n> mermaid=<n> links=<n> paths=<n> symbols=<n>`. FAIL block lists one `  <reason>` line per failed check. Checks applied to a chapter:

- stamp: exact line `Validated against: Linux 6.18.x (x86_64)` present;
- words: 10,000 ≤ word count ≤ 15,000 (the per-chapter gate; total across manifest chapters is checked in `--all` mode);
- mermaid: opening ```mermaid fences balanced against closing fences, and at least one diagram present;
- links: every relative `.md` link target is a filename listed in `tools/chapters.json`;
- paths: every backticked token containing `/` and ending in `.c`, `.h`, `.S`, or `.rst` exists under `D:/UTLK/linux-6.18`;
- symbols: every backticked `struct NAME` and `name()` token resolves by exact search under `D:/UTLK/linux-6.18` (a `name()` token is matched as the identifier `name`);
- forbidden terms: `i386`, `protected mode`, `PAE`, `ARM`, `RISC-V`, `PowerPC` absent unless inside a `> **Then and now:**` blockquote paragraph; the whole consecutive `>` paragraph counts as the exception, not one line, so wrapped lines do not false-fail;
- obsolete mechanisms: the literal phrases `execution domains`, `O(1) scheduler`, `ext2`/`ext3` as the default filesystem appear only inside a `> **Then and now:**` blockquote paragraph. `tasklet` is **not** gated — tasklets are live in 6.18 (`include/linux/interrupt.h`, `kernel/softirq.c`) and chapter 10 describes them as a current mechanism; do not add a check that would reject that;
- config labels: for every keyword present in the chapter, the exact required symbol below must be present as a backticked `CONFIG_*` token, together with its `x86_64_defconfig` default state (one of `absent`, `not set`, `enabled`, `disabled`, `=y`, or `=m`). Keyword→symbol map: `MGLRU`→`CONFIG_LRU_GEN`, `DAMON`→`CONFIG_DAMON`, `io_uring`→`CONFIG_IO_URING`, `eBPF`/`BPF`→`CONFIG_BPF`, `KVM`→`CONFIG_KVM`, `PREEMPT_RT`→`CONFIG_PREEMPT_RT`, `XFS`→`CONFIG_XFS_FS`, `btrfs`→`CONFIG_BTRFS_FS`, `overlayfs`→`CONFIG_OVERLAY_FS`, `CET`/`shadow stack`→`CONFIG_X86_USER_SHADOW_STACK` or `CONFIG_X86_CET`, `KASAN`→`CONFIG_KASAN`, `Rust`→`CONFIG_RUST`. A single unrelated `CONFIG_*` token does not satisfy a keyword's requirement.
- durability notes: chapters 05, 16, 22, 28, and 31 (scheduling, reclaim, io_uring, tracing/eBPF, Rust) each contain at least one `> **Since 6.18:**` blockquote paragraph, per Global Constraints.

In `--all` mode, additionally require that every manifest chapter file exists, that `README.md` contains a relative link to each manifest chapter file, that no chapter file outside the manifest exists in the output root, and that the sum of manifest chapter word counts is between 300,000 and 600,000. `--all` applies the stamp check to `README.md` but applies **none** of the word-count, Mermaid, path, symbol, forbidden-term, obsolete-mechanism, config-label, or durability checks to it (the index is intentionally short and diagram-free). `--all` prints one `PASS <file>` line per chapter plus `PASS README.md`, and exits 1 if any check fails.

---

### Task 1: Output scaffold, chapter manifest, and validator

**Files:**
- Create: `D:/UTLK/linux-kernel-internals-6.18/` (directory)
- Create: `D:/UTLK/linux-kernel-internals-6.18/tools/chapters.json`
- Create: `D:/UTLK/linux-kernel-internals-6.18/tools/validate.py`
- Test: `D:/UTLK/linux-kernel-internals-6.18/tools/_fixture_bad.md` (temporary)

**Interfaces:**
- Consumes: the 31 baseline chapter filenames and titles in the spec's Book structure section.
- Produces: `tools/chapters.json` (baseline array of 31 objects with `number`, `file`, `title`, `part`; splits add entries and are reflected here), and `tools/validate.py` with the CLI and checks specified in Shared Chapter Procedure. All later tasks consume both.

- [ ] **Step 1: Create the output directory and verify the root Git repository**

Run: `mkdir -p "D:/UTLK/linux-kernel-internals-6.18/tools" && git -C "D:/UTLK" rev-parse --is-inside-work-tree`
Expected: `true`. Git is initialized once at the workspace root `D:/UTLK` (done before Task 1); do not create a nested repository in the output directory. The root `.gitignore` excludes the 1.7 GB kernel tree, the tarball, the baseline PDF, and temporary directories.

- [ ] **Step 2: Write `tools/chapters.json`**

Populate it with the 31 baseline objects in ascending `number` order, using the filenames and titles from the spec. Exact first and last entries: `{"number": 1, "file": "01-architecture-overview.md", "title": "Architecture overview", "part": "I — Foundations"}` and `{"number": 31, "file": "31-kernel-development-and-rust.md", "title": "Kernel development and Rust", "part": "VIII — Observability and modern subsystems"}`. All 31 baseline filenames must match the spec exactly, including `08-interprocess-communication.md`. Later splits add numbered entries (e.g. `05a-...`, `05b-...`) in place of the split entry, keeping numbers unique and ascending.

- [ ] **Step 3: Write `tools/validate.py`**

Implement the CLI and checks from Shared Chapter Procedure. Hardcode the kernel root as `D:/UTLK/linux-6.18` and load `tools/chapters.json` relative to the script. Do not add checks beyond those listed; do not omit any.

- [ ] **Step 4: Write a failing fixture and prove the validator rejects it**

Create `tools/_fixture_bad.md` containing: no version stamp; one unbalanced ```mermaid block; a link to `99-missing.md`; a path reference to `kernel/sched/no-such-file.c`; a symbol `struct no_such_struct`; the term `i386`; and the word `io_uring` with no `CONFIG_IO_URING` token. (Word count is exercised separately on real chapters; `--fixture` relaxes it.)
Run: `python tools/validate.py --fixture tools/_fixture_bad.md`
Expected: exit 1 and a `FAIL` block naming all seven defects (stamp, mermaid, links, paths, symbols, forbidden term, config label).

- [ ] **Step 5: Prove the validator accepts a conforming fixture**

Rewrite the same fixture to satisfy every fixture-applicable check: add the exact stamp, balance the Mermaid block, link to `06-system-calls-and-entry.md` (a manifest filename), use verified path `kernel/sched/fair.c`, use verified symbol `struct rq`, remove `i386`, and add `CONFIG_IO_URING` with its `x86_64_defconfig` state (`absent`).
Run: `python tools/validate.py --fixture tools/_fixture_bad.md`
Expected: exit 0 and `PASS tools/_fixture_bad.md ...`.
Delete the fixture afterwards.

- [ ] **Step 6: Commit the scaffold**

`git add tools/chapters.json tools/validate.py && git commit -m "docs: add book scaffold and chapter validator"`

---

### Task 2: Chapter 01 — Architecture overview

**Files:** Create `D:/UTLK/linux-kernel-internals-6.18/01-architecture-overview.md`

**Interfaces:**
- Consumes: `tools/chapters.json`, `tools/validate.py`.
- Produces: canonical definitions of "kernel", "source tree layout", "6.18.x LTS", and the x86_64 scope used by later chapters.

Research sources: `D:/UTLK/linux-6.18/Makefile`; `arch/x86/configs/x86_64_defconfig`; directory list of the kernel root. Canonical anchors: `struct task_struct` (`include/linux/sched.h`). Required diagrams: one flowchart showing user space → syscall boundary → core subsystems.

- [ ] **Step 1: Research** the listed files and confirm the exact version lines and defconfig defaults.
- [ ] **Step 2: Draft** `01-architecture-overview.md` per Shared Chapter Procedure. Include the source-tree map, the defconfig baseline with explicit statement that the tree defines capability, and a `> **Then and now:**` note contrasting 2.6.11 scope with 6.18 scope.
- [ ] **Step 3: Validate** — `python tools/validate.py 01-architecture-overview.md` → `PASS`.
- [ ] **Step 4: Commit** — `git add 01-architecture-overview.md && git commit -m "docs(ch01): architecture overview"`.

---

### Task 3: Chapter 02 — x86-64 hardware foundations

**Files:** Create `D:/UTLK/linux-kernel-internals-6.18/02-x86-64-hardware-foundations.md`

**Interfaces:**
- Consumes: terminology from chapter 01.
- Produces: canonical paging terminology (4/5-level, PML4/PML5, PCID, TLB, PAT) and the hardware exception model used by chapters 06, 09, 15.

Research sources: `arch/x86/kernel/head64.c`; `arch/x86/mm/pti.c`; `arch/x86/kernel/fred.c`; `arch/x86/Kconfig` (exact `X86_CET` and `X86_USER_SHADOW_STACK` symbols at lines 1767/1874). Canonical anchors: `entry_SYSCALL_64()` (`arch/x86/entry/entry_64.S`), `struct folio` (`include/linux/mm_types.h`). Required diagrams: one address-translation flowchart and one table-to-diagram of page-table levels.

- [ ] **Step 1: Research** the listed files; grep `pgd`, `p4d`, `pud`, `pmd`, `pte` in `arch/x86/include/asm/pgtable*.h` and record the actual 6.18 level names.
- [ ] **Step 2: Draft** per Shared Chapter Procedure. Explicitly state that segmentation in long mode is vestigial except FS/GS base, and that 32-bit protected-mode/PAE material is out of scope.
- [ ] **Step 3: Validate** — `python tools/validate.py 02-x86-64-hardware-foundations.md` → `PASS`.
- [ ] **Step 4: Commit** — `git add 02-x86-64-hardware-foundations.md && git commit -m "docs(ch02): x86-64 hardware foundations"`.

---

### Task 4: Chapter 03 — Boot and initialization

**Files:** Create `D:/UTLK/linux-kernel-internals-6.18/03-boot-and-initialization.md`

**Interfaces:**
- Consumes: paging terms from chapter 02.
- Produces: canonical boot sequence names (`startup_64()`, `start_kernel()`, initcalls, `init/main.c`) referenced by chapter 30.

Research sources: `init/main.c`; `arch/x86/kernel/head64.c`; `Documentation/arch/x86/boot.rst` (verify exists before citing; if absent use `Documentation/arch/x86/` directory). Canonical anchors: `start_kernel()` in `init/main.c`. Required diagrams: one sequence diagram from firmware handoff to first userspace process.

- [ ] **Step 1: Research** the listed files; grep `start_kernel`, `setup_arch`, `arch_call_rest_init`.
- [ ] **Step 2: Draft** per Shared Chapter Procedure, covering UEFI handover, decompression, `startup_64()`, `start_kernel()`, initcall levels, initramfs, and `/sbin/init` exec.
- [ ] **Step 3: Validate** — `python tools/validate.py 03-boot-and-initialization.md` → `PASS`.
- [ ] **Step 4: Commit** — `git add 03-boot-and-initialization.md && git commit -m "docs(ch03): boot and initialization"`.

---

### Task 5: Chapter 04 — Processes and threads

**Files:** Create `D:/UTLK/linux-kernel-internals-6.18/04-processes-and-threads.md`

**Interfaces:**
- Consumes: `struct task_struct` definition from chapter 01.
- Produces: canonical process-creation names (`fork`, `clone`, `vfork`, `copy_process`) used by chapters 05, 07, 08, 26.

Research sources: `kernel/fork.c`; `include/linux/sched.h`; `kernel/pid.c` (verify before citing). Canonical anchors: `struct task_struct` (`include/linux/sched.h`), `copy_process()` (`kernel/fork.c`). Required diagrams: one class diagram of `task_struct`/`thread_info`/`signal_struct` relationships and one clone-flag decision flowchart.

- [ ] **Step 1: Research** the listed files; grep `copy_process`, `CLONE_THREAD`, `CLONE_VM` in `kernel/fork.c` and `include/uapi/linux/sched.h`.
- [ ] **Step 2: Draft** per Shared Chapter Procedure, covering `task_struct`, PID allocation and `pid_namespace`, `fork`/`clone`/`vfork`, kernel threads, exit and reaping, and the thread/group distinction.
- [ ] **Step 3: Validate** — `python tools/validate.py 04-processes-and-threads.md` → `PASS`.
- [ ] **Step 4: Commit** — `git add 04-processes-and-threads.md && git commit -m "docs(ch04): processes and threads"`.

---

### Task 6: Chapter 05 — Scheduling

**Files:** Create `D:/UTLK/linux-kernel-internals-6.18/05-scheduling.md`

**Interfaces:**
- Consumes: `struct task_struct` from chapter 04.
- Produces: canonical scheduler names (`struct rq`, `struct sched_entity`, `pick_eevdf()`, `pick_task_fair()`, scheduler classes) used by chapters 11, 12, 26.

Research sources: `kernel/sched/core.c`; `kernel/sched/fair.c`; `kernel/sched/sched.h`; `kernel/sched/ext.c`. Canonical anchors verified in 6.18: `struct rq` (`kernel/sched/sched.h`), `struct sched_entity` (`include/linux/sched.h`), `pick_eevdf()` at `kernel/sched/fair.c:1005`, `pick_task_fair()` at `kernel/sched/fair.c:8832`. Required diagrams: one scheduler-class hierarchy and one EEVDF eligibility/timeline diagram.

- [ ] **Step 1: Research** the listed files; grep `pick_eevdf`, `pick_task_fair`, `enqueue_entity`, `update_curr`, `dl_server_init` and record real line numbers.
- [ ] **Step 2: Draft** per Shared Chapter Procedure, covering classes, CFS→EEVDF replacement, runqueues, PELT, SMP balancing, `sched_setaffinity()`, and PREEMPT_RT with its exact `CONFIG_PREEMPT_RT` label. Include one `> **Then and now:**` note for O(1)→CFS→EEVDF and one `> **Since 6.18:**` note on later scheduler changes (e.g. `sched_ext`); state 6.18 behavior as fact, not as pending change.
- [ ] **Step 3: Validate** — `python tools/validate.py 05-scheduling.md` → `PASS`.
- [ ] **Step 4: Commit** — `git add 05-scheduling.md && git commit -m "docs(ch05): scheduling"`.

---

### Task 7: Chapter 06 — System calls and entry

**Files:** Create `D:/UTLK/linux-kernel-internals-6.18/06-system-calls-and-entry.md`

**Interfaces:**
- Consumes: `entry_SYSCALL_64()` from chapter 02, task model from chapter 04.
- Produces: owning definitions of seccomp and vDSO; chapters 11 and 27 link here and do not duplicate them.

Research sources: `arch/x86/entry/entry_64.S`; `arch/x86/entry/syscalls/syscall_64.tbl`; `kernel/seccomp.c`; `include/linux/compat.h`. Canonical anchors: `entry_SYSCALL_64()` at `arch/x86/entry/entry_64.S:87`, `struct kernel_siginfo`. Required diagrams: one syscall entry/exit sequence diagram and one seccomp filter decision flowchart.

- [ ] **Step 1: Research** the listed files; grep `SYSCALL_DEFINE`, `do_syscall_64`, `seccomp_run_filters`.
- [ ] **Step 2: Draft** per Shared Chapter Procedure, covering the x86-64 syscall ABI, register conventions, syscall table, wrappers, parameter passing, `ptrace`, and the owned seccomp and vDSO sections with `CONFIG_SECCOMP` and vDSO notes.
- [ ] **Step 3: Validate** — `python tools/validate.py 06-system-calls-and-entry.md` → `PASS`.
- [ ] **Step 4: Commit** — `git add 06-system-calls-and-entry.md && git commit -m "docs(ch06): system calls and entry"`.

---

### Task 8: Chapter 07 — Signals

**Files:** Create `D:/UTLK/linux-kernel-internals-6.18/07-signals.md`

**Interfaces:**
- Consumes: `struct task_struct` and signal fields from chapter 04; `struct kernel_siginfo` from chapter 06.
- Produces: canonical signal-delivery names used by chapters 04, 09, 10.

Research sources: `kernel/signal.c`; `arch/x86/kernel/signal.c`; `include/linux/signal_types.h` (`struct kernel_siginfo` is defined here, line 12); `include/linux/compat.h`; `include/linux/signal.h` (verify before citing). Canonical anchors: `struct kernel_siginfo`, `do_signal()` in `arch/x86/kernel/signal.c`. Required diagrams: one signal lifecycle state diagram (generate → pending → deliver → handler) and one x86-64 signal-frame layout diagram.

- [ ] **Step 1: Research** the listed files; grep `do_signal`, `prepare_signal`, `__send_signal`, `setup_rt_frame`.
- [ ] **Step 2: Draft** per Shared Chapter Procedure, covering signal generation, blocking and pending sets, delivery on return to user mode, the x86-64 `rt_sigframe` layout, and `signalfd()`.
- [ ] **Step 3: Validate** — `python tools/validate.py 07-signals.md` → `PASS`.
- [ ] **Step 4: Commit** — `git add 07-signals.md && git commit -m "docs(ch07): signals"`.

---

### Task 9: Chapter 08 — Interprocess communication

**Files:** Create `D:/UTLK/linux-kernel-internals-6.18/08-interprocess-communication.md`

**Interfaces:**
- Consumes: task concepts from chapter 04 only. Chapter 26 is drafted later and consumes this chapter's IPC-namespace definition, not the reverse.
- Produces: owning definition of IPC namespaces; chapter 26 links here for the namespace aspect.

Research sources: `ipc/sem.c`; `ipc/shm.c`; `ipc/msg.c`; `ipc/mqueue.c`; `ipc/namespace.c`; `include/linux/ipc_namespace.h`. Canonical anchors: `struct ipc_namespace`, `struct kern_ipc_perm` (grep to confirm exact definition site). Required diagrams: one IPC mechanism comparison diagram and one `ipc_namespace` ownership diagram.

- [ ] **Step 1: Research** the listed files; grep `struct ipc_namespace`, `struct kern_ipc_perm`, `ipc_find_ops`.
- [ ] **Step 2: Draft** per Shared Chapter Procedure, covering pipes and FIFOs (with VFS link to chapter 18), System V semaphores/shared memory/message queues, POSIX message queues with `CONFIG_POSIX_MQUEUE`, and IPC namespaces. Do not describe any of these as deprecated by 6.18.
- [ ] **Step 3: Validate** — `python tools/validate.py 08-interprocess-communication.md` → `PASS`.
- [ ] **Step 4: Commit** — `git add 08-interprocess-communication.md && git commit -m "docs(ch08): interprocess communication"`.

---

### Task 10: Chapter 09 — Program execution

**Files:** Create `D:/UTLK/linux-kernel-internals-6.18/09-program-execution.md`

**Interfaces:**
- Consumes: syscall path from chapter 06, address space from chapter 15.
- Produces: canonical ELF-exec names used by chapters 03, 15, 22.

Research sources: `fs/binfmt_elf.c`; `kernel/exec_domain.c` (46-line stub — verify), `include/linux/binfmts.h` (verify before citing). Canonical anchors: `struct linux_binprm`, `personality()` at `kernel/exec_domain.c:38`. Required diagrams: one `execve()` call-path flowchart and one ELF segment-to-VMA mapping diagram.

- [ ] **Step 1: Research** the listed files; grep `struct linux_binprm`, `load_elf_binary`, `personality`.
- [ ] **Step 2: Draft** per Shared Chapter Procedure, covering ELF loading, `binfmt_*` registration, interpreter handling, and `personality()`/ABI flags. Include one `> **Then and now:**` note recording that table-driven execution domains no longer exist in 6.18.
- [ ] **Step 3: Validate** — `python tools/validate.py 09-program-execution.md` → `PASS`.
- [ ] **Step 4: Commit** — `git add 09-program-execution.md && git commit -m "docs(ch09): program execution"`.

---

### Task 11: Chapter 10 — Interrupts and exceptions

**Files:** Create `D:/UTLK/linux-kernel-internals-6.18/10-interrupts-and-exceptions.md`

**Interfaces:**
- Consumes: hardware exception model from chapter 02.
- Produces: canonical interrupt names used by chapters 11, 12, 19, 23.

Research sources: `arch/x86/kernel/irq.c`; `arch/x86/kernel/apic/apic.c`; `kernel/irq/manage.c`; `kernel/softirq.c`; `kernel/workqueue.c`; `arch/x86/kernel/fred.c`. Canonical anchors: `struct irq_desc` (grep for definition), `request_irq()`. Required diagrams: one interrupt-path flowchart from APIC to handler to return, and one softirq/workqueue context diagram.

- [ ] **Step 1: Research** the listed files; grep `x2apic`, `msi`, `request_irq`, `__do_softirq`, `queue_work`.
- [ ] **Step 2: Draft** per Shared Chapter Procedure, covering IDT, APIC/x2APIC, I/O APIC, MSI/MSI-X, irq domains, hardirq, threaded IRQ, softirq, tasklets (with an explicit `> **Then and now:**` note if contrasted with 2.6), workqueues, NMI, and FRED.
- [ ] **Step 3: Validate** — `python tools/validate.py 10-interrupts-and-exceptions.md` → `PASS`.
- [ ] **Step 4: Commit** — `git add 10-interrupts-and-exceptions.md && git commit -m "docs(ch10): interrupts and exceptions"`.

---

### Task 12: Chapter 11 — Time and timers

**Files:** Create `D:/UTLK/linux-kernel-internals-6.18/11-time-and-timers.md`

**Interfaces:**
- Consumes: interrupt context from chapter 10; links to vDSO in chapter 06 (does not redefine it).
- Produces: canonical timekeeping names used by chapters 05, 12, 19.

Research sources: `kernel/time/clocksource.c`; `kernel/time/hrtimer.c`; `kernel/time/timer.c`. Canonical anchors: `struct clocksource`, `struct hrtimer` (grep for definition sites). Required diagrams: one clocksource/clockevent selection flowchart and one timer-expiry path diagram.

- [ ] **Step 1: Research** the listed files; grep `clocksource_register`, `hrtimer_start`, `tick_nohz`, `timer_base`.
- [ ] **Step 2: Draft** per Shared Chapter Procedure, covering clocksource/clockevent, hrtimers, tick and NO_HZ modes, the timer wheel, POSIX clocks, and time namespaces. Link to chapter 06 for vDSO clocks.
- [ ] **Step 3: Validate** — `python tools/validate.py 11-time-and-timers.md` → `PASS`.
- [ ] **Step 4: Commit** — `git add 11-time-and-timers.md && git commit -m "docs(ch11): time and timers"`.

---

### Task 13: Chapter 12 — Synchronization

**Files:** Create `D:/UTLK/linux-kernel-internals-6.18/12-synchronization.md`

**Interfaces:**
- Consumes: interrupt and timer context from chapters 10–11.
- Produces: owning definitions of RCU and the kernel memory model; chapters 15, 19, 28 link here.

Research sources: `kernel/locking/spinlock.c`; `kernel/locking/mutex.c`; `kernel/rcu/tree.c`; `Documentation/memory-barriers.txt` (verify before citing). Canonical anchors: `struct mutex`, `rcu_read_lock()` (grep for real implementation sites). Required diagrams: one lock-choice decision tree and one RCU grace-period sequence diagram.

- [ ] **Step 1: Research** the listed files; grep `spin_lock`, `mutex_lock`, `rcu_read_lock`, `synchronize_rcu`, `smp_mb`.
- [ ] **Step 2: Draft** per Shared Chapter Procedure, covering spinlocks, mutexes, rwsem, seqlock, atomics, memory barriers and the kernel memory model, percpu, RCU, lockdep, and lockless patterns.
- [ ] **Step 3: Validate** — `python tools/validate.py 12-synchronization.md` → `PASS`.
- [ ] **Step 4: Commit** — `git add 12-synchronization.md && git commit -m "docs(ch12): synchronization"`.

---

### Task 14: Chapter 13 — Physical memory management

**Files:** Create `D:/UTLK/linux-kernel-internals-6.18/13-physical-memory.md`

**Interfaces:**
- Consumes: paging terms from chapter 02.
- Produces: canonical folio/pageblock terminology used by chapters 14, 15, 19.

Research sources: `mm/page_alloc.c`; `mm/compaction.c`; `include/linux/mm_types.h`. Canonical anchors: `struct folio` (`include/linux/mm_types.h`), `struct page`. Required diagrams: one zone/node/pageblock hierarchy and one buddy-allocator allocation flowchart.

- [ ] **Step 1: Research** the listed files; grep `rmqueue`, `get_page_from_freelist`, `MIGRATE_MOVABLE`, `struct folio`.
- [ ] **Step 2: Draft** per Shared Chapter Procedure, covering nodes and zones, memblock, the buddy allocator, pageblocks and migration types, CMA, folios, and memory hotplug.
- [ ] **Step 3: Validate** — `python tools/validate.py 13-physical-memory.md` → `PASS`.
- [ ] **Step 4: Commit** — `git add 13-physical-memory.md && git commit -m "docs(ch13): physical memory management"`.

---

### Task 15: Chapter 14 — Slab and object allocators

**Files:** Create `D:/UTLK/linux-kernel-internals-6.18/14-slab-and-object-allocators.md`

**Interfaces:**
- Consumes: folio/page concepts from chapter 13.
- Produces: owning definition of KASAN interaction; chapter 27 links here for KASAN.

Research sources: `mm/slub.c` (sheaves present — 328 matches), `mm/slab.h`; `include/linux/kmem_cache.h` if present, otherwise `include/linux/slab.h` (verify before citing). Canonical anchors: `struct kmem_cache` (`mm/slab.h`), `kmalloc()`. Required diagrams: one allocator-selection flowchart and one SLUB cpu-slab/sheaf diagram.

- [ ] **Step 1: Research** the listed files; grep `sheaf`, `kmem_cache_alloc`, `slab_alloc_node`, `vmalloc`.
- [ ] **Step 2: Draft** per Shared Chapter Procedure, covering SLUB including sheaves, `kmalloc` size classes, `kmem_cache`, the percpu allocator, vmalloc, mempool, and KASAN interaction with its exact `CONFIG_KASAN` label.
- [ ] **Step 3: Validate** — `python tools/validate.py 14-slab-and-object-allocators.md` → `PASS`.
- [ ] **Step 4: Commit** — `git add 14-slab-and-object-allocators.md && git commit -m "docs(ch14): slab and object allocators"`.

---

### Task 16: Chapter 15 — Process address space

**Files:** Create `D:/UTLK/linux-kernel-internals-6.18/15-process-address-space.md`

**Interfaces:**
- Consumes: `struct task_struct` (chapter 04), folios (chapter 13), `execve()` mapping (chapter 09).
- Produces: canonical VMA/page-fault names used by chapters 16, 19, 22.

Research sources: `mm/memory.c`; `include/linux/mm_types.h`; `mm/huge_memory.c` (verify before citing). Canonical anchors: `struct vm_area_struct` and `struct mm_struct` (`include/linux/mm_types.h`). Required diagrams: one address-space layout diagram and one page-fault decision flowchart.

- [ ] **Step 1: Research** the listed files; grep `handle_mm_fault`, `find_vma`, `do_anonymous_page`, `vma_merge`.
- [ ] **Step 2: Draft** per Shared Chapter Procedure, covering `mm_struct`, VMAs, page tables, fault handling, `mmap`, THP, userfaultfd, MMU notifiers, and the split boundary: deeper reclaim goes to chapter 16.
- [ ] **Step 3: Validate** — `python tools/validate.py 15-process-address-space.md` → `PASS`.
- [ ] **Step 4: Commit** — `git add 15-process-address-space.md && git commit -m "docs(ch15): process address space"`.

---

### Task 17: Chapter 16 — Reclaim and swap

**Files:** Create `D:/UTLK/linux-kernel-internals-6.18/16-reclaim-and-swap.md`

**Interfaces:**
- Consumes: VMA and folio terminology from chapters 13 and 15; links to writeback in chapter 19 and memory cgroups in chapter 26.
- Produces: canonical reclaim names used by chapters 17, 19, 26.

Research sources: `mm/vmscan.c`; `mm/compaction.c`; `mm/damon/core.c`; `mm/memory-tiers.c`. Canonical anchors: `struct lruvec` (grep for definition site), `shrink_node()` in `mm/vmscan.c`. Required diagrams: one reclaim-target selection flowchart and one LRU/MGLRU list-structure diagram.

- [ ] **Step 1: Research** the listed files; grep `shrink_node`, `LRU_GEN`, `lruvec`, `isolate_lru_folios`, `swap_cluster_readahead`.
- [ ] **Step 2: Draft** per Shared Chapter Procedure. State that MGLRU requires `CONFIG_LRU_GEN` and is off in `x86_64_defconfig`, so traditional active/inactive LRU is the default behavior; label DAMON with `CONFIG_DAMON`. Include one `> **Then and now:**` note for the original PFRA and one `> **Since 6.18:**` note on later reclaim/DAMON changes.
- [ ] **Step 3: Validate** — `python tools/validate.py 16-reclaim-and-swap.md` → `PASS`.
- [ ] **Step 4: Commit** — `git add 16-reclaim-and-swap.md && git commit -m "docs(ch16): reclaim and swap"`.

---

### Task 18: Chapter 17 — NUMA and memory policy

**Files:** Create `D:/UTLK/linux-kernel-internals-6.18/17-numa-and-memory-policy.md`

**Interfaces:**
- Consumes: zones/nodes from chapter 13, reclaim from chapter 16.
- Produces: canonical NUMA names used by chapters 05, 13, 16.

Research sources: `mm/memory-tiers.c`; `arch/x86/kernel/cpu/topology.c` and `arch/x86/kernel/cpu/topology_amd.c` for topology enumeration (not `fred.c`, which implements the FRED event-delivery stack levels and belongs to chapter 10); `include/linux/mempolicy.h` (verify before citing); `Documentation/admin-guide/mm/numa_memory_policy.rst` (verify before citing). Canonical anchors: `struct mempolicy` (grep for definition site). Required diagrams: one NUMA node/CPU topology diagram and one automatic-NUMA-balancing feedback loop.

- [ ] **Step 1: Research** the listed files; grep `mbind`, `set_mempolicy`, `migrate_misplaced_folio`, `memory_tier`.
- [ ] **Step 2: Draft** per Shared Chapter Procedure, covering NUMA topology enumeration on x86-64, automatic balancing, `mempolicy`, and memory tiers with exact `CONFIG_*` labels for any gated feature.
- [ ] **Step 3: Validate** — `python tools/validate.py 17-numa-and-memory-policy.md` → `PASS`.
- [ ] **Step 4: Commit** — `git add 17-numa-and-memory-policy.md && git commit -m "docs(ch17): NUMA and memory policy"`.

---

### Task 19: Chapter 18 — Virtual filesystem

**Files:** Create `D:/UTLK/linux-kernel-internals-6.18/18-virtual-filesystem.md`

**Interfaces:**
- Consumes: file descriptors from chapter 06, `mmap` from chapter 15.
- Produces: canonical VFS object names used by chapters 19, 20, 21, 22, 26.

Research sources: `fs/namei.c`; `fs/namespace.c`; `fs/dcache.c`; `fs/inode.c`; `include/linux/fs.h`. Canonical anchors: `struct address_space` (`include/linux/fs.h`), `struct inode`, `struct dentry`, `struct file` (grep definition sites). Required diagrams: one VFS object relationship diagram and one pathname-walk flowchart.

- [ ] **Step 1: Research** the listed files; grep `path_lookupat`, `dentry`, `open_tree`, `move_mount`, `locks_lock_inode_wait`.
- [ ] **Step 2: Draft** per Shared Chapter Procedure, covering superblock/inode/dentry/file, dcache and inode cache, the new mount API, pathname lookup, idmapped mounts with `CONFIG_IDMAPPED_MOUNTS`, and file locking. Leave writeback to chapter 19.
- [ ] **Step 3: Validate** — `python tools/validate.py 18-virtual-filesystem.md` → `PASS`.
- [ ] **Step 4: Commit** — `git add 18-virtual-filesystem.md && git commit -m "docs(ch18): virtual filesystem"`.

---

### Task 20: Chapter 19 — Page cache and writeback

**Files:** Create `D:/UTLK/linux-kernel-internals-6.18/19-page-cache-and-writeback.md`

**Interfaces:**
- Consumes: VFS objects from chapter 18, folios from chapter 13, RCU from chapter 12.
- Produces: owning definition of writeback; chapters 16 and 21 link here.

Research sources: `mm/filemap.c`; `mm/page-writeback.c`; `include/linux/fs.h`. Canonical anchors: `struct address_space` (`include/linux/fs.h`), `struct folio`. Required diagrams: one page-cache lookup flowchart and one dirty-page writeback sequence diagram.

- [ ] **Step 1: Research** the listed files; grep `filemap_read`, `__filemap_writeback`, `balance_dirty_pages`, `wb_writeout`.
- [ ] **Step 2: Draft** per Shared Chapter Procedure, covering address space, folios and xarray, readahead, dirty tracking, writeback and throttling. Include one `> **Then and now:**` note if contrasting with the original's buffer-head model.
- [ ] **Step 3: Validate** — `python tools/validate.py 19-page-cache-and-writeback.md` → `PASS`.
- [ ] **Step 4: Commit** — `git add 19-page-cache-and-writeback.md && git commit -m "docs(ch19): page cache and writeback"`.

---

### Task 21: Chapter 20 — Block layer

**Files:** Create `D:/UTLK/linux-kernel-internals-6.18/20-block-layer.md`

**Interfaces:**
- Consumes: writeback from chapter 19.
- Produces: canonical block-layer names used by chapter 24.

Research sources: `block/blk-mq.c`; `block/blk-core.c`; `block/bfq-iosched.c`; `block/mq-deadline.c`; `block/blk-iocost.c`; `include/linux/blk-mq.h`. Canonical anchors: `struct request_queue` (`include/linux/blkdev.h`), `struct blk_mq_ops` (`include/linux/blk-mq.h`). Required diagrams: one bio→request→device flowchart and one blk-mq queue/context diagram.

- [ ] **Step 1: Research** the listed files; grep `submit_bio`, `blk_mq_submit_request`, `blk_mq_ops`, `elevator`.
- [ ] **Step 2: Draft** per Shared Chapter Procedure, covering `bio`, request queues, blk-mq, mq-deadline/BFQ/kyber/none schedulers with exact config labels, iocost, and the NVMe path. Include one `> **Then and now:**` note for the legacy block layer and I/O scheduler.
- [ ] **Step 3: Validate** — `python tools/validate.py 20-block-layer.md` → `PASS`.
- [ ] **Step 4: Commit** — `git add 20-block-layer.md && git commit -m "docs(ch20): block layer"`.

---

### Task 22: Chapter 21 — Filesystems

**Files:** Create `D:/UTLK/linux-kernel-internals-6.18/21-filesystems.md`

**Interfaces:**
- Consumes: VFS from chapter 18, block layer from chapter 20, page cache from chapter 19.
- Produces: canonical filesystem names used by chapters 22, 26.

Research sources: `fs/ext4/super.c`; `fs/xfs/xfs_super.c`; `fs/btrfs/super.c`; `fs/fuse/inode.c`; `fs/overlayfs/super.c`. Canonical anchors: `struct super_block` (`include/linux/fs.h`), `struct ext4_sb_info` (grep definition site). Required diagrams: one on-disk-to-incore structure mapping diagram and one filesystem-feature comparison table rendered as a Mermaid diagram or Markdown table (Mermaid preferred where comparison is visual).

- [ ] **Step 1: Research** the listed files; grep `ext4_fill_super`, `xfs_fs_fill_super`, `btrfs_fill_super`, `fuse_fill_super`, `ovl_fill_super`.
- [ ] **Step 2: Draft** per Shared Chapter Procedure, covering ext4, XFS, btrfs, tmpfs, FUSE, and overlayfs, with `CONFIG_XFS_FS`, `CONFIG_BTRFS_FS`, `CONFIG_FUSE_FS`, `CONFIG_OVERLAY_FS` labels and their defconfig-absent state. Include one `> **Then and now:**` note for ext2/ext3.
- [ ] **Step 3: Validate** — `python tools/validate.py 21-filesystems.md` → `PASS`.
- [ ] **Step 4: Commit** — `git add 21-filesystems.md && git commit -m "docs(ch21): filesystems"`.

---

### Task 23: Chapter 22 — File I/O and io_uring

**Files:** Create `D:/UTLK/linux-kernel-internals-6.18/22-file-io-and-io-uring.md`

**Interfaces:**
- Consumes: VFS (18), page cache (19), block layer (20).
- Produces: owning definition of io_uring; chapter 28 links here when contrasting async mechanisms.

Research sources: `io_uring/io_uring.c`; `mm/filemap.c`; `include/linux/fs.h`. Canonical anchors: `struct io_ring_ctx` (grep definition site), `io_uring_setup()`. Required diagrams: one synchronous-read call path and one io_uring SQ/CQ ring interaction sequence diagram.

- [ ] **Step 1: Research** the listed files; grep `io_ring_ctx`, `io_uring_setup`, `io_submit_sqes`, `filemap_read`, `direct_IO`.
- [ ] **Step 2: Draft** per Shared Chapter Procedure, covering `read`/`write` paths, iomap, direct I/O, `mmap`, `epoll` versus io_uring, io_uring rings and workers. Label io_uring with `CONFIG_IO_URING` and state its defconfig-absent status. Include one `> **Since 6.18:**` note on later io_uring changes.
- [ ] **Step 3: Validate** — `python tools/validate.py 22-file-io-and-io-uring.md` → `PASS`.
- [ ] **Step 4: Commit** — `git add 22-file-io-and-io-uring.md && git commit -m "docs(ch22): file I/O and io_uring"`.

---

### Task 24: Chapter 23 — Device model and drivers

**Files:** Create `D:/UTLK/linux-kernel-internals-6.18/23-device-model-and-drivers.md`

**Interfaces:**
- Consumes: sysfs exposure of block devices from chapter 20.
- Produces: canonical driver-model names used by chapter 24.

Research sources: `drivers/base/core.c`; `drivers/base/bus.c`; `drivers/pci/pci-driver.c`; `drivers/base/platform.c`. Canonical anchors: `struct device`, `struct device_driver`, `struct bus_type` (grep definition sites). Required diagrams: one bus/device/driver binding diagram and one probe sequence diagram.

- [ ] **Step 1: Research** the listed files; grep `device_register`, `driver_register`, `device_driver`, `of_match_table`, `acpi_match_table`.
- [ ] **Step 2: Draft** per Shared Chapter Procedure, covering kobject/kset, sysfs, uevents, bus/driver/device, PCI, device tree vs ACPI, and binding/probe.
- [ ] **Step 3: Validate** — `python tools/validate.py 23-device-model-and-drivers.md` → `PASS`.
- [ ] **Step 4: Commit** — `git add 23-device-model-and-drivers.md && git commit -m "docs(ch23): device model and drivers"`.

---

### Task 25: Chapter 24 — Character and block drivers

**Files:** Create `D:/UTLK/linux-kernel-internals-6.18/24-char-and-block-drivers.md`

**Interfaces:**
- Consumes: driver model from chapter 23, block layer from chapter 20.
- Produces: canonical registration names used in chapter 30's development guidance.

Research sources: `drivers/base/core.c`; `block/blk-core.c`; `include/linux/cdev.h` (verify before citing). Canonical anchors: `struct cdev`, `alloc_chrdev_region()`, `register_blkdev()` (grep definition sites). Required diagrams: one char-device registration flowchart and one block-device open path.

- [ ] **Step 1: Research** the listed files; grep `cdev_init`, `cdev_add`, `register_blkdev`, `alloc_chrdev_region`.
- [ ] **Step 2: Draft** per Shared Chapter Procedure, covering cdev, devtmpfs, major/minor numbers, ioctl, block-device registration, and a minimal driver walkthrough using only verified functions.
- [ ] **Step 3: Validate** — `python tools/validate.py 24-char-and-block-drivers.md` → `PASS`.
- [ ] **Step 4: Commit** — `git add 24-char-and-block-drivers.md && git commit -m "docs(ch24): character and block drivers"`.

---

### Task 26: Chapter 25 — IOMMU and DMA

**Files:** Create `D:/UTLK/linux-kernel-internals-6.18/25-iommu-and-dma.md`

**Interfaces:**
- Consumes: device model from chapter 23, MSI from chapter 10.
- Produces: owning definition of IOMMU; chapter 29 links here for virtio-IOMMU interaction.

Research sources: `drivers/iommu/iommu.c`; `arch/x86/kernel/pci-dma.c`; `include/linux/dma-mapping.h` (verify before citing). Canonical anchors: `struct iommu_domain` (grep definition site), `dma_map_single()`. Required diagrams: one DMA-address-translation diagram and one IOMMU domain allocation flowchart.

- [ ] **Step 1: Research** the listed files; grep `iommu_domain_alloc`, `dma_map_single`, `intel_iommu`, `amd_iommu`, `interrupt remapping`.
- [ ] **Step 2: Draft** per Shared Chapter Procedure, covering the DMA API, IOMMU domains, interrupt remapping, and VFIO basics with exact `CONFIG_*` labels.
- [ ] **Step 3: Validate** — `python tools/validate.py 25-iommu-and-dma.md` → `PASS`.
- [ ] **Step 4: Commit** — `git add 25-iommu-and-dma.md && git commit -m "docs(ch25): IOMMU and DMA"`.

---

### Task 27: Chapter 26 — Namespaces and cgroups

**Files:** Create `D:/UTLK/linux-kernel-internals-6.18/26-namespaces-and-cgroups.md`

**Interfaces:**
- Consumes: task model (04), IPC namespaces (08), reclaim (16), VFS (18).
- Produces: owning definition of memory cgroups; chapters 16 and 05 link here.

Research sources: `kernel/nsproxy.c`; `kernel/cgroup/cgroup.c`; `kernel/cgroup/cgroup-v1.c`; `include/linux/cgroup-defs.h`. Canonical anchors: `struct cgroup_subsys` (`include/linux/cgroup-defs.h`), `struct nsproxy`. Required diagrams: one namespace tree diagram and one cgroup v2 controller hierarchy diagram.

- [ ] **Step 1: Research** the listed files; grep `struct nsproxy`, `copy_namespaces`, `cgroup_subsys`, `css_set`, `memory controller`.
- [ ] **Step 2: Draft** per Shared Chapter Procedure, covering all namespace types, cgroup v2 core and controllers, memory cgroups as the owned topic, resource control, and how containers are assembled from these primitives. Link to chapter 08 for IPC namespaces and chapter 06 for seccomp rather than duplicating them.
- [ ] **Step 3: Validate** — `python tools/validate.py 26-namespaces-and-cgroups.md` → `PASS`.
- [ ] **Step 4: Commit** — `git add 26-namespaces-and-cgroups.md && git commit -m "docs(ch26): namespaces and cgroups"`.

---

### Task 28: Chapter 27 — Security and hardening

**Files:** Create `D:/UTLK/linux-kernel-internals-6.18/27-security-and-hardening.md`

**Interfaces:**
- Consumes: syscall entry (06), KASAN owner (14), cgroups (26).
- Produces: canonical hardening symbols used by chapters 02 and 29.

Research sources: `security/security.c`; `security/commoncap.c`; `kernel/audit.c`; `arch/x86/mm/pti.c`; `arch/x86/Kconfig` (lines 1767 and 1874 for `X86_CET` / `X86_USER_SHADOW_STACK`). Canonical anchors: `struct security_hook_list` (grep definition site), `security_init()`. Required diagrams: one LSM hook-flow diagram and one hardening-feature map.

- [ ] **Step 1: Research** the listed files; grep `security_hook_heads`, `capable`, `audit_log`, `pti`, `shadow_stack`.
- [ ] **Step 2: Draft** per Shared Chapter Procedure, covering capabilities, LSM, audit, KASLR, PTI, `CONFIG_X86_USER_SHADOW_STACK`/`CONFIG_X86_CET`, lockdown, and memory encryption. Link to chapter 06 for seccomp and chapter 14 for KASAN instead of duplicating them.
- [ ] **Step 3: Validate** — `python tools/validate.py 27-security-and-hardening.md` → `PASS`.
- [ ] **Step 4: Commit** — `git add 27-security-and-hardening.md && git commit -m "docs(ch27): security and hardening"`.

---

### Task 29: Chapter 28 — Tracing and observability

**Files:** Create `D:/UTLK/linux-kernel-internals-6.18/28-tracing-and-observability.md`

**Interfaces:**
- Consumes: synchronization (12), interrupts (10), file I/O (22).
- Produces: owning definition of eBPF and the verifier; chapter 22 links here for io_uring observability.

Research sources: `kernel/trace/ftrace.c`; `kernel/trace/trace_events.c`; `kernel/bpf/verifier.c`. Canonical anchors: `struct bpf_verifier_env` (`include/linux/bpf_verifier.h`), `struct trace_event_call` (grep definition site). Required diagrams: one tracing-subsystem overview and one eBPF verification pipeline.

- [ ] **Step 1: Research** the listed files; grep `bpf_verifier_env`, `bpf_check`, `register_ftrace_function`, `tracepoint`, `kprobe`.
- [ ] **Step 2: Draft** per Shared Chapter Procedure, covering ftrace, tracepoints, perf events, kprobes/uprobes, eBPF and its verifier, tracefs and trace-cmd, and crash/panic diagnostics. Label BPF with `CONFIG_BPF`. Include one `> **Since 6.18:**` note on later eBPF/tracing changes.
- [ ] **Step 3: Validate** — `python tools/validate.py 28-tracing-and-observability.md` → `PASS`.
- [ ] **Step 4: Commit** — `git add 28-tracing-and-observability.md && git commit -m "docs(ch28): tracing and observability"`.

---

### Task 30: Chapter 29 — Virtualization

**Files:** Create `D:/UTLK/linux-kernel-internals-6.18/29-virtualization.md`

**Interfaces:**
- Consumes: hardware foundations (02), IOMMU (25).
- Produces: canonical KVM names used by chapter 30.

Research sources: `arch/x86/kvm/x86.c`; `drivers/virtio/virtio_pci_common.c`. Canonical anchors: `struct kvm` (grep definition site), `kvm_arch_vcpu_ioctl_run()` (grep exact name). Required diagrams: one VMX/SVM world-switch diagram and one virtio device/queue diagram.

- [ ] **Step 1: Research** the listed files; grep `struct kvm`, `vcpu_run`, `vmx`, `svm`, `virtio_pci`.
- [ ] **Step 2: Draft** per Shared Chapter Procedure, covering KVM x86, VMX/SVM, guest memory and virtio, and vCPU execution with `CONFIG_KVM` and `CONFIG_KVM_INTEL`/`CONFIG_KVM_AMD` labels.
- [ ] **Step 3: Validate** — `python tools/validate.py 29-virtualization.md` → `PASS`.
- [ ] **Step 4: Commit** — `git add 29-virtualization.md && git commit -m "docs(ch29): virtualization"`.

---

### Task 31: Chapter 30 — Modules and livepatch

**Files:** Create `D:/UTLK/linux-kernel-internals-6.18/30-modules-and-livepatch.md`

**Interfaces:**
- Consumes: driver model (23), symbol/version stamp conventions from chapters 01–29.
- Produces: canonical module names used by chapter 31.

Research sources: `kernel/module/main.c`; `kernel/livepatch/core.c`. Canonical anchors: `struct module` (grep definition site), `module_init()`, `klp_patch`. Required diagrams: one module load/unload state diagram and one livepatch patch-application sequence.

- [ ] **Step 1: Research** the listed files; grep `struct module`, `load_module`, `do_init_module`, `klp_register_patch`.
- [ ] **Step 2: Draft** per Shared Chapter Procedure, covering module format, loading/unloading, signing with `CONFIG_MODULE_SIG`, parameters, and livepatch basics with `CONFIG_LIVEPATCH`.
- [ ] **Step 3: Validate** — `python tools/validate.py 30-modules-and-livepatch.md` → `PASS`.
- [ ] **Step 4: Commit** — `git add 30-modules-and-livepatch.md && git commit -m "docs(ch30): modules and livepatch"`.

---

### Task 32: Chapter 31 — Kernel development and Rust

**Files:** Create `D:/UTLK/linux-kernel-internals-6.18/31-kernel-development-and-rust.md`

**Interfaces:**
- Consumes: all earlier chapters; no later chapter consumes this one.
- Produces: reading and contribution guidance for the book's audience.

Research sources: `D:/UTLK/linux-6.18/Makefile`; `rust/` directory (verify exists and list contents); `Documentation/process/` (verify before citing). Canonical anchors: use only verified identifiers; confirm `CONFIG_RUST` in `init/Kconfig` before citing. Required diagrams: one patch-submission flow and one Rust/C boundary diagram.

- [ ] **Step 1: Research** the listed files; grep `CONFIG_RUST`, `rust/` entry points, and the build targets in the top-level Makefile.
- [ ] **Step 2: Draft** per Shared Chapter Procedure, covering build and config, coding style, patch submission, and Rust support with exact `CONFIG_RUST` label and its defconfig-absent status. Include one `> **Since 6.18:**` note on later Rust-for-Linux changes.
- [ ] **Step 3: Validate** — `python tools/validate.py 31-kernel-development-and-rust.md` → `PASS`.
- [ ] **Step 4: Commit** — `git add 31-kernel-development-and-rust.md && git commit -m "docs(ch31): kernel development and Rust"`.

---

### Task 33: Index and full-book validation

**Files:**
- Create: `D:/UTLK/linux-kernel-internals-6.18/README.md`
- Modify: `D:/UTLK/linux-kernel-internals-6.18/tools/validate.py` (only if `--all` needs fixes found during validation)

**Interfaces:**
- Consumes: every chapter file listed in `tools/chapters.json` (31 baseline, more if any split was registered).
- Produces: the index page the user requested; final deliverable is complete.

- [ ] **Step 1: Write `README.md`**

Include: book title; scope statement (Linux 6.18.x LTS, x86_64 only); the exact version stamp; a note that the original UTLK serves as a topic map only; a short one-line description and relative link for every chapter in `chapters.json`, grouped under the eight parts; a short "How to read this book" paragraph; and a "Validation" section showing `python tools/validate.py --all`. The index is intentionally short and diagram-free, so chapter-only validator checks do not apply to it.

- [ ] **Step 2: Run full validation**

Run: `cd "D:/UTLK/linux-kernel-internals-6.18" && python tools/validate.py --all`
Expected: exit 0, one `PASS` line per chapter and a final `PASS README.md` line. If any chapter fails, fix that chapter in its own task before proceeding — do not weaken the validator to make it pass.

- [ ] **Step 3: Verify the deliverable inventory**

Run: `find "D:/UTLK/linux-kernel-internals-6.18" -maxdepth 1 -name '*.md' | wc -l`
Expected: `chapters.json` entry count + 1 (README). With the baseline and no splits that is 32. `--all` already enforces that every root `.md` is a manifest chapter or `README.md`, and that the sum of chapter word counts is 300,000–600,000; confirm the printed totals. Record the final count and total in the "Validation" section of the README if they differ from the baseline.

- [ ] **Step 4: Commit and report**

`git add README.md && git commit -m "docs: add book index"`. Report the final file count, total word count, and validation output to the user.
