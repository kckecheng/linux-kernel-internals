# Design: A Modern "Understanding the Linux Kernel" (x86-64, Linux 6.18)

Date: 2026-12-19
Status: approved by user on 2026-12-19

## Intent and why

`UTLK_en.pdf` is *Understanding the Linux Kernel, 3rd Edition* (Bovet & Cesati, 2005). It
describes Linux 2.6.11 and is built around 32-bit x86. Its lasting value is not its code but
its method: explaining the kernel at the level of real data structures, real functions, and
the path a request takes through them. That method is still the best way to teach kernel
internals, but roughly twenty years of architectural change have made its technical content
obsolete: the O(1) scheduler was replaced by CFS and then EEVDF, 3-level PAE paging by
4/5-level long-mode paging, the legacy block layer by blk-mq, ext2/ext3 by ext4/XFS/btrfs,
the original reclaim algorithm by the modern LRU/MGLRU reclaim path (MGLRU is config-gated
and off in `x86_64_defconfig`), and the book predates cgroups,
namespaces, eBPF, io_uring, folios, and PREEMPT_RT.

The goal is a new book, in English, that covers the same intellectual territory for a modern
kernel: Linux 6.18.x LTS on x86_64. The old book is a **topic map and teaching model**, not a
text to preserve. Outdated material is removed rather than annotated.

## Audience

Readers who already know C and basic Unix semantics and want to understand how the kernel
actually implements them: system programmers, kernel contributors, driver authors, and
advanced operators. This is not a first-course operating-systems text and not a user-space
API reference.

## Goals

1. Deliver an interlinked set of Markdown documents with a single index page.
2. Cover the modern kernel's core subsystems at code level: name the actual structs,
   functions, and source files used in 6.18.
3. Keep the x86_64 scope strict: long mode, 4/5-level paging, APIC/x2APIC, MSI, x86-64 syscall
   ABI and signal frames, UEFI boot. No 32-bit protected-mode, PAE, i386, or other-architecture
   material.
4. Introduce subsystems that did not exist in 2.6 and are now central: cgroups v2,
   namespaces, eBPF/tracing, io_uring, MGLRU, DAMON, IOMMU/DMA, KVM, PREEMPT_RT, kernel
   hardening.
5. Use inline Mermaid diagrams for anything with a flow, layering, state machine, or data
   structure topology that is hard to follow in prose.
6. Make every technical claim checkable: cite kernel-relative source paths (e.g.
   `kernel/sched/core.c`) and official `Documentation/` paths.
7. Stamp every document with the version it was validated against.

## Non-goals

- Exhaustive coverage of individual device drivers or filesystems.
- A man-page-style reference of user-space APIs.
- A from-scratch OS theory tutorial.
- Preserving 2.6-era structure, terminology, or code.
- Reimplementing or quoting large blocks of source; descriptions and short representative
  excerpts only.
- Coverage of architectures other than x86_64.

## Anti-goals (what would make this a failure)

- Inventing plausible-looking function names or paths that do not exist in 6.18.
- Silently mixing behaviors from different kernel versions.
- Reducing the book to a conceptual overview that loses the original's code-level depth.
- Producing an unreadable index or fragments that cannot be read standalone.

## Constraints and decisions already made

| Decision | Value |
|---|---|
| Output language | English (explicit user request, for term accuracy) |
| Architecture | x86_64 only |
| Kernel baseline | Linux 6.18.x LTS (supported to 2028-12-31) |
| Medium | Markdown files + Mermaid diagrams, no external image assets |
| Structure | Reorganized around the modern kernel, not the original chapter order |
| Source of truth | Local Linux 6.18 source tree at `D:/UTLK/linux-6.18`, plus `Documentation/` |
| Output location | `D:/UTLK/linux-kernel-internals-6.18/` (proposed) |
| Workspace | Not a git repository; the design document is written but not committed |
| Depth per document | 10,000–15,000 words, matching the original's code-level depth; split heavier topics rather than exceeding this |
| Reference config | Upstream `x86_64_defconfig` defines the default build, but the 6.18 source tree is the authority for what the kernel can do. Features absent from defconfig (e.g. `CONFIG_LRU_GEN`, DAMON, io_uring, BPF, KVM, PREEMPT_RT, XFS, btrfs, overlayfs) are still documented; each is labeled with its exact `CONFIG_*` symbol and default state. |
| Cross-cutting ownership | One owning chapter per shared mechanism; other chapters link instead of duplicating (table below) |
| Production order | Strict part order as listed below; no parallel drafting, so terminology is fixed before cross-references |

## Approaches considered

**A — Chapter-by-chapter rewrite.** Keep the original 20 chapters and replace their contents.
Familiar mapping to the old book, but it preserves obsolete groupings (an ext2/ext3 chapter,
a 32-bit memory-addressing chapter) and has no natural home for cgroups, eBPF, io_uring, or
containers.

**B — Topic-driven restructure with code-level depth (chosen).** Use the old book's topic set
as a coverage checklist, then regroup into parts matching how the 6.18 kernel is actually
organized. Keep the original's defining strength — real structs, functions, and call paths —
while dropping dead material and adding modern subsystems. Trades a clean old→new mapping for
a coherent, current book. Recommended and accepted by the user.

**C — Concise diagram-led handbook.** Short chapters, minimal code detail. Faster to produce
and easier to skim, but discards the implementation-level analysis that made the original
valuable.

## Book structure (proposed)

Approximately 30–40 documents at the original book's depth (10,000–15,000 words each;
total roughly 300,000–600,000 words, most likely 400,000–500,000). Files are named `NN-topic.md` inside a single output directory;
the index is `README.md`. Parts exist as headed sections in the index rather than as separate
files, so navigation stays one click deep. Long or conceptually mixed topics may be split into
two documents; the index is authoritative for the final list.

**Part I — Foundations**
1. `01-architecture-overview.md` — kernel role, monolithic design, source tree layout,
   versioning, x86_64 scope, how to read the book.
2. `02-x86-64-hardware-foundations.md` — long mode, registers, segmentation's residual role
   (FS/GS), 4/5-level paging, TLB/PCID, PAT, MSRs, exception and interrupt hardware.
3. `03-boot-and-initialization.md` — UEFI and boot protocol, decompression, `startup_64()`,
   `start_kernel()`, initcalls, initramfs, first process.

**Part II — Processes and execution**
4. `04-processes-and-threads.md` — `task_struct`, `fork`/`clone`/`vfork`, kernel threads,
   PID allocation and namespaces, exit and reaping.
5. `05-scheduling.md` — scheduling classes, CFS and EEVDF, `sched_entity`, runqueues, PELT,
   SMP balancing, `sched_setaffinity`, PREEMPT_RT.
6. `06-system-calls-and-entry.md` — x86-64 syscall ABI, `entry_SYSCALL_64()`, syscall table,
   wrappers, parameter passing, seccomp, ptrace, vDSO.
7. `07-signals.md` — generation, blocking, delivery, x86-64 signal frame, signalfd.
8. `08-interprocess-communication.md` — pipes and FIFOs, System V semaphores/shared memory/
   message queues (`ipc/sem.c`, `ipc/shm.c`, `ipc/msg.c`), POSIX message queues
   (`ipc/mqueue.c`), IPC namespaces. Covers original Chapter 19; these mechanisms remain live
   in 6.18 (`struct ipc_namespace`, `kern_ipc_perm`).
9. `09-program-execution.md` — ELF, `execve()`, `binfmt_*`, loaders, `personality()` and ABI
   flags. The original's "execution domains" no longer exist as a table-driven mechanism;
   `kernel/exec_domain.c` is a 46-line stub exposing only `personality()`.

**Part III — Interrupts, time, concurrency**
10. `10-interrupts-and-exceptions.md` — IDT, APIC/x2APIC, I/O APIC, MSI/MSI-X, irq domains,
    hardirq, threaded IRQ, softirq, tasklets, workqueues, NMI, FRED.
11. `11-time-and-timers.md` — clocksource/clockevent, hrtimers, tick and NO_HZ, timer wheel,
    POSIX clocks, time namespaces. (vDSO clocks are owned by chapter 06 and only linked here.)
12. `12-synchronization.md` — spinlocks, mutexes, rwsem, seqlock, atomics, memory barriers
    and the kernel memory model, percpu, RCU, lockdep, lockless patterns.

**Part IV — Memory**
13. `13-physical-memory.md` — nodes and zones, memblock, buddy allocator, pageblocks,
    migration types, CMA, folios, memory hotplug.
14. `14-slab-and-object-allocators.md` — SLUB (including sheaves), `kmalloc` size classes,
    `kmem_cache`, percpu allocator, vmalloc, mempool, KASAN interactions.
15. `15-process-address-space.md` — `mm_struct`, VMAs, page tables, fault handling, `mmap`,
    THP, userfaultfd, MMU notifiers.
16. `16-reclaim-and-swap.md` — LRU and MGLRU (`CONFIG_LRU_GEN`, off by default in
    `x86_64_defconfig`, so the traditional active/inactive LRU is the default behavior),
    shrinkers, swap and zswap, OOM killer, DAMON, memory-tiering basics. Reclaim's
    interaction with memory cgroups is stated briefly and linked to chapter 26.
17. `17-numa-and-memory-policy.md` — NUMA topology, automatic balancing, mempolicy,
    memory tiers.

**Part V — Filesystems and storage**
18. `18-virtual-filesystem.md` — superblock/inode/dentry/file, dcache and inode cache,
    new mount API, pathname lookup, idmapped mounts, file locking.
19. `19-page-cache-and-writeback.md` — address space, folios and xarray, readahead, dirty
    tracking, writeback and throttling.
20. `20-block-layer.md` — `bio`, request queue, blk-mq, I/O schedulers (mq-deadline, BFQ,
    kyber, none), iocost, NVMe path.
21. `21-filesystems.md` — ext4, XFS, btrfs, tmpfs, FUSE, overlayfs; on-disk vs in-memory
    structures and the common VFS glue.
22. `22-file-io-and-io-uring.md` — `read`/`write` paths, iomap, direct I/O, `mmap`, `epoll`
    vs io_uring, io_uring rings and workers.

**Part VI — Devices and drivers**
23. `23-device-model-and-drivers.md` — kobject/kset, sysfs, uevents, bus/driver/device,
    PCI, device tree vs ACPI, driver binding and probe.
24. `24-char-and-block-drivers.md` — cdev, devtmpfs, major/minor, ioctl, block device
    registration, a minimal driver walk-through.
25. `25-iommu-and-dma.md` — DMA API, IOMMU domains, interrupt remapping, VFIO basics.

**Part VII — Isolation and security**
26. `26-namespaces-and-cgroups.md` — all namespace types, cgroup v2 core and controllers,
    memory cgroups, resource control, how containers are assembled from these primitives.
27. `27-security-and-hardening.md` — capabilities, LSM, audit, KASLR, PTI,
    `CONFIG_X86_USER_SHADOW_STACK` / `CONFIG_X86_CET` shadow stack, lockdown, memory
    encryption overview. Seccomp is owned by chapter 06 and only linked here.

**Part VIII — Observability and modern subsystems**
28. `28-tracing-and-observability.md` — ftrace, tracepoints, perf events, kprobes/uprobes,
    eBPF, BPF verifier, tracefs and trace-cmd, crash and panic diagnostics.
29. `29-virtualization.md` — KVM x86, VMX/SVM, guest memory and virtio, vCPU execution.
30. `30-modules-and-livepatch.md` — module format, loading/unloading, signing, module
    parameters, livepatch basics.
31. `31-kernel-development-and-rust.md` — build and config, coding style, submit patches,
    Rust support and where it fits today.

Merge or split decisions during research are recorded in `README.md`. With a 10,000–15,000
word budget, the following are the first candidates to split into two documents if research
shows they exceed it: scheduling (05: CFS/EEVDF vs balancing and real-time), IPC (08:
traditional System V vs POSIX and namespaces), process address space (15: paging/faults vs
THP/userfaultfd), VFS (18: objects/lookup vs mounts/locking), filesystems (21: ext4/XFS vs
btrfs/tmpfs/FUSE), device model (23: core/driver binding vs PCI/DT/ACPI), tracing (28:
ftrace/perf vs eBPF). The final count may therefore reach the high end of 30–40.

### Ownership of cross-cutting mechanisms

Each shared mechanism has exactly one owning chapter that explains it in full; all other
chapters state only what they need and link to the owner.

| Mechanism | Owning chapter |
|---|---|
| seccomp | 06 (system calls and entry) |
| vDSO | 06 (system calls and entry) |
| IPC namespaces | 08 (interprocess communication) |
| KASAN | 14 (slab and object allocators) |
| RCU and the memory model | 12 (synchronization) |
| writeback | 19 (page cache and writeback) |
| memory cgroups | 26 (namespaces and cgroups) |
| eBPF and the verifier | 28 (tracing and observability) |
| IOMMU | 25 (IOMMU and DMA) |

## Per-document template

Each document follows the same shape so the set reads as one book:

1. Title and one-sentence scope.
2. `Validated against: Linux 6.18.x (x86_64)` stamp.
3. Why this subsystem exists and what problem it solves.
4. Key data structures — real names, real fields, source path for each.
5. Control flow — the path through named functions, with a Mermaid diagram where useful.
6. Interaction with other subsystems, using relative links to sibling documents.
7. "Then and now" note **only** where a 2.6 mechanism was replaced and the contrast clarifies
   the current design (scheduler, reclaim, block layer, filesystems, paging). No historical
   sections for their own sake.
8. Further reading — official `Documentation/` paths and relevant source directories.

Diagrams are inline ```mermaid blocks (flowchart, sequenceDiagram, stateDiagram-v2, or
classDiagram as appropriate) so the Markdown renders on GitHub and most static site tools
without image assets.

## Source-verification method

- Use the locally extracted `D:/UTLK/linux-6.18` tree as the authority for all struct names,
  function names, and paths. Verify with targeted search before writing each section.
- Use `linux-6.18/Documentation/` for design rationale and terminology, and WebFetch to
  `docs.kernel.org` for cross-checks where the local docs are terse.
- Where 6.18 behavior differs from later kernels, state 6.18 behavior as fact and add a short
  labeled note about the later change; do not blend them.
- Cite paths relative to the kernel root, e.g. `kernel/sched/fair.c`, `mm/vmscan.c`.

## Writing order and size

The work is project-sized: roughly 30–40 documents at 10,000–15,000 words each, comparable to
the original book's 958 pages of chapter content. Drafting proceeds in strict part order (Part I
through Part VIII, chapter numbers ascending). Later parts reference earlier concepts, so this
order fixes terminology before cross-references are written into other chapters. Each document
is source-researched, drafted, and verified before the next begins.

## What is left to the builder

- Research each subsystem against the local 6.18 tree and official docs.
- Write the documents following the template, with Mermaid diagrams where they aid clarity.
- Verify every cited symbol and path against the local tree before finishing a document.
- Write `README.md` as the index, with a short description and relative link per document.
- Record any merge/split decisions in the index so the document count stays explainable.
