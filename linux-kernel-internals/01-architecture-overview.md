# Chapter 1: Architecture overview

This chapter fixes the vocabulary, the source-tree map, the configuration baseline, and the strict x86_64 scope that every later chapter in this book relies on.

Validated against: Linux 7.4 (x86_64)

## 1.1 What the kernel does and what this book assumes

Before a book can explain how a scheduler picks a task, how a page fault is resolved, or how a network packet reaches a socket, it has to agree with the reader on what the kernel *is*, where its code lives, and which kernel is being described. This chapter does that groundwork. It is not a survey of features and it is not a history lesson. Its job is to establish a set of definitions that are precise enough to be used as references later: what we mean by "the kernel," what the Linux 7.4 source tree contains, which version produced it, which build the configuration defaults describe, and which architecture we are willing to discuss.

The method of this book is the same method that made the original *Understanding the Linux Kernel* valuable: name the real data structure, give its real field names, cite the real source file, and follow the real call path. What has changed is the kernel. The original described Linux 2.6.11 and was, in practice, a book about 32-bit x86. Twenty years of development have replaced most of the mechanisms it documented. Rather than annotate obsolete text, this book re-derives each subsystem from the 7.4 source tree. That re-derivation starts here with the map.

There are four specific commitments made in this chapter, and later chapters assume all four:

1. **One architecture.** x86_64 is the only architecture covered. There is no discussion of other instruction-set architectures, and no explanation of 32-bit execution modes. When a 7.4 source file has architecture variants, we cite the long-mode variant and ignore the rest.
2. **One baseline.** The kernel is Linux 7.4, and the source of truth is the upstream Linux 7.4 source tree — obtainable from kernel.org as the `v7.4` tag or the corresponding release tarball. The top-level `Makefile` is the authoritative statement of that version. Where documentation and source disagree, the source wins.
3. **One reference configuration.** The default build is described by `arch/x86/configs/x86_64_defconfig`. Crucially, that file describes the *default*, not the *capability*: a feature can be absent from the defconfig and still be fully implemented in the tree. Every config-dependent feature mentioned in this book is labeled with its exact `CONFIG_*` symbol and its defconfig state.
4. **One owning chapter per mechanism.** Cross-cutting mechanisms such as RCU, seccomp, the vDSO, writeback, and KASAN are explained in full exactly once. Other chapters state only what they need and link to the owner.

The rest of this chapter expands each commitment, maps the source tree, introduces the structures that recur throughout the book, and shows the control flow that carries a user request into the kernel and back.

**Book-level orientation.** Before descending into the source map, a reader who has used Unix but has never read kernel code needs the elementary picture of what the kernel is for. An ordinary user program — an editor, a compiler, a shell — runs with a deliberately limited view of the machine. It cannot directly program a disk controller, transmit a packet on a network card, or choose which physical memory frame it will use. If every program did those things for itself, two programs could overwrite the same disk block at once, one could read another's private data, and a single bug could bring down the whole machine. The kernel is the privileged layer that owns those operations on the programs' behalf: it arbitrates access to hardware, hides the differences between devices behind uniform interfaces, and decides which program may use which resource at which time. A program asks for a service through a controlled entry point; the kernel checks the request, performs it with the privileges it holds, and hands back a result. Much of this book is therefore a study of what happens after a request crosses into the kernel, rather than a user-space API reference.

**Processes and address spaces.** The unit of execution a user sees is a process: it has a program, register and stack state, and an address space — the range of virtual addresses it may use for its code, data, heap, stack, and mapped libraries. Address-translation hardware maps those virtual addresses onto physical memory, so two processes can use the same virtual address for different data, and one process normally cannot even name the memory of another. Each process nevertheless sees the same shared upper portion of the address space, where the kernel's code and data are mapped. That shared kernel half lets the kernel serve any process without rebuilding its own mappings on every request, while the hardware blocks unprivileged code from reading or writing it. Chapter 4 defines the process and thread model precisely, and Chapter 15 owns the software description of an address space; this orientation stops at the idea of a private user view plus a shared kernel view.

**Files, descriptors, and the Unix namespace.** In the Unix interface a file is a named sequence of bytes that can be read, written, and positioned within, regardless of whether the bytes live on a local disk, on a network filesystem, in memory, or are produced or consumed by a device. Programs name files through a hierarchical namespace of directories rather than by physical block numbers. A successful open yields a file descriptor — a small integer that identifies one open file description, which carries the current read/write position and the operations that apply to that object. Two programs that open the same pathname get independent open file descriptions with independent positions, while duplicating a descriptor within a process shares the same description. Because devices, pipes, and sockets can also be reached through descriptors, the same read and write interfaces serve storage, communication, and hardware control. [Chapter 18, Virtual filesystem](18-virtual-filesystem.md) owns the VFS objects behind this view, and [Chapter 6, System calls and entry](06-system-calls-and-entry.md) owns the controlled boundary that carries these requests into the kernel.

**Privilege and the hardware crossing.** The separation between a user program and the shared kernel half is enforced by the processor, not by a software convention. Code executes either at user privilege, where privileged instructions and direct hardware access are unavailable, or at kernel privilege, where the full machine is accessible. A program that needs a kernel service cannot simply jump to kernel code; it must execute an instruction that transfers control through a gate the kernel has configured, at a predefined entry point. That hardware crossing is what makes the boundary checkable: the kernel can save the user context and validate the request before touching privileged state. [Chapter 2, x86-64 hardware foundations](02-x86-64-hardware-foundations.md) describes the machine-level mechanism, and [Chapter 6, System calls and entry](06-system-calls-and-entry.md) owns the dispatch and policy built on top of it.

**Where the eight invariants fit.** These four ideas — a privileged arbiter, private address spaces with a shared kernel half, uniform named byte streams, and a hardware-enforced crossing — are the elementary model that every later chapter assumes. Section 1.16, "The conceptual spine," names the eight cross-cutting operating-system invariants that this book treats as fixed across all chapters, identifies the single owning chapter for each, and links every consumer to its owner. Consult that section as an index before moving on; the invariants themselves are stated and implemented in the chapters that own them.

## 1.2 What this book means by "the kernel"

In everyday usage, "the kernel" can mean the whole Linux distribution, the compressed image on disk, or the privileged layer that implements system calls. This book uses the third meaning, and it is worth being exact about the boundary.

The kernel is a privileged software layer that runs in a single, shared virtual address space, mediates access to hardware, and implements the mechanisms that user processes observe through the system-call ABI. It is entered through a small set of controlled gates: the `syscall` instruction, hardware interrupts and exceptions, and a handful of well-defined entry points used at boot. It is not a set of user-space daemons, and it is not the C library. The C library is the user-side half of the ABI; the kernel is the privileged half.

In Linux 7.4 on x86_64 the kernel image is a single statically linked executable for the built-in code, with optional loadable modules extending it at runtime. The built-in code includes the scheduler, the memory manager, the virtual filesystem, the networking stack, the block layer, the interrupt subsystem, the device model, and the core of every filesystem and driver compiled into the image. Modules are separately compiled object files that are linked into the same address space when loaded. The distinction between built-in and modular is a build-time choice, not an architectural boundary: both kinds of code execute with the same privileges and call the same internal functions.

The kernel's single address space is the defining property of the monolithic design. There is no process boundary between the scheduler and the filesystem, between the memory manager and the block layer, or between a device driver and the network stack. They call each other directly through C function calls. This is why the book can follow a single call path through several "subsystems" without ever crossing a protection domain: a `read()` on a file may pass from the system-call dispatcher into the VFS, into the page cache, into the block layer, and into a driver, all within one kernel context.

That design has consequences that shape the rest of the book. First, most kernel code can call most other kernel code, so the source tree is a graph rather than a strict hierarchy. Second, concurrency is everywhere: any function may be entered from several CPUs or from interrupt context unless it explicitly prevents it. Third, there is no hardware protection between subsystems, so correctness depends on discipline expressed through locking conventions, API boundaries, and code review rather than through memory faults. Chapters 10 through 12 develop those consequences in detail.

The kernel is also, in a specific sense, a library of algorithms with a very long memory. Many structures in 7.4 descend directly from structures in earlier releases, even when the surrounding algorithms have been replaced. `struct task_struct` is the obvious example: it is still the central process descriptor, but its fields and the machinery around it have changed substantially. This book therefore cites the 7.4 definition rather than relying on inherited intuition about what a field means.

### 1.2.1 Execution contexts

A second boundary runs through the kernel that is as important as the subsystem boundaries: the boundary between execution contexts. Code in the kernel does not all run under the same conditions, and the conditions determine which functions may legally be called. Later chapters refer to these contexts constantly, so they are defined here.

Process context is the ordinary state of kernel code executing on behalf of a user thread, typically as the result of a system call. The code has a current task, a valid user address space pointed to by the `mm` field of `struct task_struct`, and a kernel stack. It may sleep: it may call `mutex_lock`, allocate memory with `kmalloc`, and be preempted. Most of the code cited in this book runs in process context.

Interrupt context is the state of code running in response to a hardware interrupt. There is no user thread being serviced in the usual sense, and the code runs on the interrupted task's kernel stack. Interrupt handlers registered through `request_irq` must not sleep, must not call `mutex_lock`, and must complete quickly. The interface is declared in `include/linux/interrupt.h`. Deferred work provides the escape hatch: tasklets and softirqs run in a bottom-half context that is still non-sleeping, while workqueues run in process context through a kernel thread created with `kthread_run`.

Atomic context is a broader term covering any state in which sleeping is forbidden: hard interrupt context, softirq context, and code holding a spinlock acquired with `spin_lock`. Such a lock disables preemption on the local CPU and, in some variants, interrupts; code inside the critical section must not call a function that might sleep. `might_sleep` and `cond_resched` are debugging and scheduling aids that mark these boundaries.

The distinction matters architecturally because the same subsystem may be entered from several contexts. The block layer is entered from process context when a filesystem submits I/O and from interrupt context when a device completes it. The scheduler is entered from process context on a blocking call and from interrupt context on a timer tick. Networking receives packets in softirq context but handles socket calls in process context. A description of a kernel subsystem that ignores context is not merely incomplete; it is misleading, because the legal operations differ from one context to another.

This book states the context whenever it is not obvious. When a function is described as callable from interrupt context, that is a constraint on its implementation, not a remark about its frequency. Chapter 10 owns the interrupt and deferred-work mechanisms, chapter 12 owns the locking rules that follow from context, and chapter 11 owns the timer path that frequently bridges them.

## 1.3 Scope: one architecture, one baseline

This book covers **x86_64 only**. That is a deliberate, explicit restriction, not a shorthand. Every address, register, page-table level, entry sequence, exception frame, and boot handoff described in these chapters is the x86_64 implementation. Sections that have architecture-neutral descriptions are written from the x86_64 code as the concrete instance. Material about other architectures is out of scope, and 32-bit execution modes are not explained anywhere in the book.

The restriction matters because the kernel source is organized around a split between architecture-neutral code and architecture-specific code. The `arch/x86/` directory contains the x86 implementation; `include/linux/` and the top-level subsystem directories contain the architecture-neutral code that consumes architecture-specific hooks. When the neutral code needs an operation that depends on the machine — flushing a TLB, reading a clock, entering a syscall — it calls through a macro or a function pointer whose x86_64 definition lives under `arch/x86/`. A reader who understands only the neutral side will miss the point of many call paths, so this book names the x86_64 definitions whenever they matter.

The baseline is **Linux 7.4**. The 7.4 tree's top-level `Makefile` opens with the lines that define the version:

```
VERSION = 7
PATCHLEVEL = 4
SUBLEVEL = 0
EXTRAVERSION =
```

Together these give a kernel version of 7.4.0; stable releases increment `SUBLEVEL` while preserving the 7.4 feature set. The `NAME` field in that file is `Baby Opossum Posse`, a release nickname that carries no technical meaning for this book. Every claim in these chapters was checked against this tree, and the stamp at the head of each chapter records that fact.

The tree is the **source of truth**, not the configuration file. This distinction is easy to blur and expensive to get wrong. A defconfig is a list of choices for a particular build; it is not a catalogue of what the source implements. A feature may be fully present, tested, and documented while having no explicit line in the reference defconfig. If this book said "the kernel does not support io_uring" merely because `CONFIG_IO_URING` is absent from `arch/x86/configs/x86_64_defconfig`, it would be wrong. The correct statement is that io_uring is implemented in the tree and enabled in the resolved 7.4 default build by a Kconfig `default y`, even though the defconfig input has no explicit line for it; Section 1.5.3 states that split precisely. The same reasoning applies to every gated feature we mention, which is why Section 1.5 labels each one explicitly.

The mirror image is also true. Some options are enabled in the reference build and therefore describe the behavior a stock 7.4 x86_64 build will exhibit. `CONFIG_SMP=y`, `CONFIG_MODULES=y`, `CONFIG_NUMA=y`, `CONFIG_CGROUPS=y`, `CONFIG_SYSVIPC=y`, `CONFIG_POSIX_MQUEUE=y`, `CONFIG_AUDIT=y`, `CONFIG_BLK_DEV_INITRD=y`, `CONFIG_EFI=y`, and `CONFIG_SECURITY_SELINUX=y` are all set in the defconfig. When a later chapter describes behavior that depends on one of these, it will say so.

> **Then and now:** The 2.6.11 kernel described by the original *Understanding the Linux Kernel* was, in practical terms, a 32-bit x86 book: it walked through i386 segmentation, the PAE three-level page tables used to address large amounts of physical memory, and the O(1) scheduler, and it treated ext2/ext3 as the default filesystem while describing table-driven execution domains as a live mechanism. The 7.4 kernel described here differs in every one of those dimensions. Long mode is the only execution mode in scope, with four- or five-level paging selected at run time through LA57 and no protected-mode material; the scheduler is EEVDF, with the sched_ext extensible scheduling class available in `kernel/sched/ext/` as a build-time option; ext4 is the filesystem enabled in the reference build with XFS and btrfs available as build-time options; and the old execution-domains table is gone. Where the two eras share a name — a task, a runqueue, an inode, a system call — the 7.4 structure has changed, so this book re-derives each concept from the source rather than annotating the old text.

## 1.4 The source tree as a map of the kernel

The kernel tree is not organized by the features a user sees. It is organized by mechanism and by the layer at which a mechanism operates. Learning the directory layout is therefore the fastest way to learn the kernel's conceptual architecture, because the directory boundaries approximate the API boundaries that the maintainers enforce. This section walks the top level and the most important subdirectories, naming real files that later chapters will cite.

### 1.4.1 Top-level files

The top level contains three files that control the build and a handful of informational files. `Makefile` is the central build definition: besides the version numbers quoted above, it defines the compiler invocation, the linker flags, the set of built-in object files, and the targets that the `make` interface exposes. `Kconfig` is the root of the configuration language; every subdirectory has its own `Kconfig` file that is included into the tree of options, and `make menuconfig` presents the union of those options. `Kbuild` supplies the generic rules that turn source files into objects and objects into images. The `README` file at the root is a short orientation note, not documentation in the sense used later in this book.

Two other top-level entries deserve mention. `COPYING` carries the license text (GPL-2.0 for the kernel proper), and `MAINTAINERS` maps files and subsystems to the people responsible for them. `MAINTAINERS` is more useful than it looks: for a reader trying to decide which mailing list and which documentation directory own a subsystem, it is often the authoritative answer.

### 1.4.2 `arch/`

`arch/` holds architecture-specific code. For this book only `arch/x86/` is relevant. Within it, several directories matter:

- `arch/x86/entry/` implements the gates between user mode and kernel mode. `arch/x86/entry/entry_64.S` contains the low-level syscall and exception entry assembly, including the `entry_SYSCALL_64` symbol. `arch/x86/entry/syscall_64.c` contains `do_syscall_64`, the C dispatcher that takes a `struct pt_regs *` and a system-call number. `arch/x86/entry/syscalls/syscall_64.tbl` is the table that maps system-call numbers to kernel function names. `arch/x86/entry/entry_fred.c` and the corresponding assembly implement the newer event-delivery path. Chapter 6 owns the detailed description of this area.
- `arch/x86/kernel/` contains the x86 kernel implementation: `head64.c` holds the long-mode entry code used at boot, `irq.c` holds architecture-level interrupt handling, `arch/x86/kernel/apic/apic.c` holds the local APIC driver, and `signal.c` holds the x86-64 signal-frame construction used by `do_signal`.
- `arch/x86/mm/` contains x86 memory-management code, including `pti.c` for page-table isolation and the page-table manipulation helpers. Chapter 2 owns the paging terminology, and chapter 27 discusses the hardening aspects.
- `arch/x86/include/asm/` contains architecture-specific headers. When a neutral file includes `<asm/foo.h>`, the include path resolves here on an x86_64 build.
- `arch/x86/configs/` contains the defconfigs, including `arch/x86/configs/x86_64_defconfig`.

`arch/x86/Kconfig` is where architecture-specific configuration symbols such as `CONFIG_X86_USER_SHADOW_STACK` are declared. When this book labels a hardware feature with a config symbol, that declaration is the usual place to confirm the exact spelling.

### 1.4.3 `init/`

`init/` is small and central. `init/main.c` contains `start_kernel`, the architecture-neutral initialization entry point, along with `setup_arch` calls, initcall processing, and `rest_init`. Chapter 3 walks this file in boot order. The directory also contains the code that mounts the initial RAM filesystem and starts the first user process. Nothing in `init/` implements a runtime subsystem; its entire purpose is to bring the runtime subsystems into existence in the right order.

### 1.4.4 `kernel/`

`kernel/` is the largest collection of architecture-neutral core code and is the directory most readers associate with "the kernel" in the narrow sense. Several of its subdirectories and files anchor whole parts of this book:

- `kernel/sched/` contains the scheduler. `kernel/sched/core.c` holds the common scheduling machinery, `kernel/sched/fair.c` holds the fair scheduling class including the EEVDF implementation, and `kernel/sched/sched.h` defines `struct rq` and the per-CPU runqueue state. Chapter 5 owns this area.
- `kernel/fork.c` implements process creation. `copy_process` is the central function, and `kernel_clone` is the common entry used by the clone-family system calls. `kernel/pid.c` implements PID allocation. Chapter 4 owns these.
- `kernel/softirq.c` and `kernel/workqueue.c` implement the two principal deferred-execution mechanisms. Chapter 10 owns them, including the live tasklet interface declared in `include/linux/interrupt.h`.
- `kernel/locking/spinlock.c` and `kernel/rcu/tree.c` are representative files for the synchronization chapter. Chapter 12 owns RCU and the kernel memory model rather than merely describing them here.
- `kernel/time/` contains `timer.c`, `hrtimer.c`, and `clocksource.c`, the core of timekeeping and timers (chapter 11).
- `kernel/cgroup/cgroup.c` implements the cgroup core, while `kernel/nsproxy.c` manages the set of namespaces attached to a task. Chapter 26 owns both, with memory cgroups as its particular responsibility.
- `kernel/module/main.c` and `kernel/livepatch/core.c` implement module loading and live patching (chapter 30).
- `kernel/seccomp.c` and `kernel/signal.c` implement seccomp filtering and signal handling. Seccomp is owned by chapter 6; signals by chapter 7.
- `kernel/exec_domain.c` is a small stub in 7.4 that exposes only the `personality` interface. Chapter 9 explains what disappeared and what remains.

### 1.4.5 `mm/`

`mm/` is the architecture-neutral memory manager. `mm/page_alloc.c` implements the buddy allocator and the allocation fast path including `alloc_pages` and `get_page_from_freelist`. `mm/slub.c` implements the SLUB object allocator and the `kmem_cache` machinery. `mm/memory.c` implements the page-fault path including `handle_mm_fault`. `mm/filemap.c` and `mm/page-writeback.c` implement the page cache and dirty-page writeback. `mm/vmscan.c` implements reclaim, including `shrink_node`. `mm/huge_memory.c` implements transparent huge pages, and `mm/compaction.c` implements compaction.

The ownership split inside `mm/` mirrors the book's chapter split. Physical allocation is chapter 13, object allocation is chapter 14, address spaces and faults are chapter 15, reclaim is chapter 16, and writeback is chapter 19. The page-cache chapter and the reclaim chapter are separate because the call graph crosses in both directions: reclaim evicts folios from the page cache, and writeback makes folios clean so reclaim can evict them.

The structures in `include/linux/mm_types.h` — `struct folio`, `struct page`, `struct mm_struct`, and `struct vm_area_struct` — are defined here rather than in `mm/` because filesystems, drivers, and the scheduler all need them. The distinction between a folio and a page is one of the terminology fixes this book needs: a folio is a physically contiguous group of pages treated as a single unit, and modern code uses folios where older code used `struct page`. Chapter 13 introduces the distinction precisely.

### 1.4.6 `fs/`

`fs/` contains the virtual filesystem and the filesystems. The VFS core lives in files such as `fs/namei.c` (pathname lookup), `fs/namespace.c` (mounts), `fs/dcache.c` (the dentry cache), and `fs/inode.c` (inode lifecycle). `include/linux/fs.h` defines `struct inode`, `struct file`, `struct super_block`, and `struct address_space`, and `include/linux/dcache.h` defines `struct dentry` — the five objects around which the VFS is organized. Chapter 18 owns the VFS and chapter 19 owns the page cache; both cite these definitions.

Individual filesystems are subdirectories. `fs/ext4/super.c` contains the ext4 superblock fill routine `ext4_fill_super`; the corresponding functions for other filesystems live in `fs/xfs/xfs_super.c`, `fs/btrfs/super.c`, `fs/fuse/inode.c`, and `fs/overlayfs/super.c`. Chapter 21 compares them. `fs/binfmt_elf.c` implements ELF loading and belongs to chapter 9 rather than to the filesystem chapter, because executable loading is a process mechanism that happens to use VFS objects.

### 1.4.7 `block/`

`block/` contains the block layer. `block/blk-mq.c` is the multi-queue request path, and `block/blk-core.c` contains the generic bio submission and completion code. `include/linux/blk-mq.h` defines `struct blk_mq_ops`, and `include/linux/blkdev.h` defines `struct request_queue`. Chapter 20 follows a `submit_bio` call through this layer. The directory structure reflects the replacement of the older single-queue design: modern block code is organized around per-CPU or per-NUMA-node queues and hardware dispatch contexts.

### 1.4.8 `net/`, `ipc/`, and `io_uring/`

`net/` contains the networking stack. `include/linux/skbuff.h` defines `struct sk_buff`, the packet descriptor that is passed between protocol layers. Network protocol processing is deliberately outside this book's core path, but the networking stack is drawn into the architecture discussion because sockets are files and therefore pass through the VFS layer; chapter 18 touches that boundary.

`ipc/` contains the traditional interprocess-communication mechanisms. `ipc/sem.c`, `ipc/shm.c`, `ipc/msg.c`, `ipc/mqueue.c`, and `ipc/namespace.c` implement System V semaphores, shared memory, message queues, POSIX message queues, and IPC namespaces. `include/linux/ipc_namespace.h` defines `struct ipc_namespace`. Chapter 8 owns all of these, including the namespace aspect that chapter 26 links to rather than repeats.

`io_uring/` is a top-level directory in 7.4, which is itself a statement about the subsystem's importance. `io_uring/io_uring.c` contains the ring setup and submission machinery around `struct io_ring_ctx`. Chapter 22 owns io_uring. Its presence in the tree corresponds to a Kconfig `default y` that enables it in the reference build even though `arch/x86/configs/x86_64_defconfig` has no explicit line; see Section 1.5.3.

### 1.4.9 `drivers/`, `security/`, `virt/`, and the remaining directories

`drivers/` contains device drivers grouped by bus and function. `drivers/base/core.c` and `drivers/base/bus.c` implement the driver model, and `drivers/pci/pci-driver.c` implements PCI binding. Chapter 23 owns the driver model and chapter 24 owns the character and block device interfaces. `security/` contains the Linux Security Module framework in `security/security.c`; chapter 27 owns capabilities, LSM, audit, and hardening, and links to chapter 6 for seccomp rather than duplicating it. `virt/` contains virtualization support; `arch/x86/kvm/x86.c` is the x86 KVM core that chapter 29 describes.

The remaining directories round out the picture. `lib/` contains generic library routines. `crypto/` contains the crypto API. `include/` contains headers, with `include/uapi/` holding the user-space ABI headers that user programs may include. `scripts/` contains build and configuration tooling. `tools/` contains standalone tools shipped with the kernel, such as perf. `samples/` contains example code. `usr/` contains the initramfs build machinery. `certs/` holds keys used for module signing. `rust/` holds the Rust support layer, which chapter 31 discusses. `Documentation/` holds the official documentation and is the subject of the further-reading list at the end of this chapter.

### 1.4.10 Headers and the user-space boundary

The `include/` tree deserves a closer look because it encodes an API contract that the rest of the book relies on. `include/linux/` contains headers used by the kernel itself. `include/uapi/` contains the user-space API headers: types and constants exposed to user programs through the installed headers. The split is deliberate. A change to a header in `include/linux/` is an internal refactoring; a change to a header in `include/uapi/` is an ABI change that can break user programs.

Architecture-specific headers live under `arch/x86/include/`. The `asm/` subdirectory contains headers that architecture-neutral code refers to as `<asm/...>`. When a neutral file includes such a header, the build resolves it to the x86_64 version. This is the mechanism by which largely neutral code acquires architecture-specific behavior: the neutral code calls a function or uses a macro whose definition is supplied by the architecture. It also explains why this book names the x86_64 definition whenever it matters — the neutral header alone does not tell you what the machine does.

Several headers are worth naming now because they are cited repeatedly. `include/linux/sched.h` defines `struct task_struct` and the scheduling entities. `include/linux/mm_types.h` defines `struct folio`, `struct page`, `struct mm_struct`, and `struct vm_area_struct`. `include/linux/fs.h` defines the inode, file, superblock, and address-space objects, and `include/linux/dcache.h` defines `struct dentry`. `include/linux/interrupt.h` declares the interrupt and tasklet interfaces. `include/linux/skbuff.h` defines `struct sk_buff`. `include/linux/cgroup-defs.h` and `include/linux/bpf_verifier.h` define the cgroup and verifier state owned by chapters 26 and 28. A reader who keeps these paths handy will find that most of this book's structure references resolve to one of them.

The `lib/` directory contains generic helpers that are not tied to a subsystem: string operations, bitmaps, radix and xarray structures, and error-correcting tables. `scripts/` contains the configuration and build tooling that consumes `Kconfig` and generates headers. `usr/` contains the machinery that builds the initial RAM filesystem. `certs/` holds signing keys used by the module-verification path described in chapter 30. `rust/` holds the Rust support crate and bindings described in chapter 31. None of these directories implements a runtime subsystem on its own, but each supports one.

### 1.4.11 A layered view

It is tempting to read the directory list as a strict stack, with user code at the top and hardware at the bottom. The reality is a layered graph: the system-call layer sits above the core subsystems, the core subsystems depend on the memory and synchronization layers, and all of them depend on the architecture layer. The following diagram shows the dependency direction that matters most for reading call paths.

```mermaid
flowchart TD
    SC[System call and entry layer] --> PM[Process management]
    SC --> MM[Memory management]
    SC --> VFS[Virtual filesystem]
    SC --> NET[Networking]
    SC --> IPC[Interprocess communication]
    PM --> SCHED[Scheduler]
    SCHED --> SYNC[Synchronization primitives]
    MM --> SYNC
    VFS --> CACHE[Page cache]
    CACHE --> BLK[Block layer]
    BLK --> DRV[Device drivers]
    NET --> DRV
    PM --> ARCH[arch/x86]
    SYNC --> ARCH
    DRV --> ARCH
```

The diagram is about dependency, not about control flow in a single request. A single request typically touches only a slice of it. Section 1.8 shows the control-flow slice, and Section 1.12 follows one concrete read through several layers.

## 1.5 The configuration baseline

### 1.5.1 How to read a defconfig

`arch/x86/configs/x86_64_defconfig` is the upstream default configuration for x86_64 builds. It is a plain text file of `CONFIG_NAME=value` assignments plus `# CONFIG_NAME is not set` lines. It is consumed by the Kconfig machinery to produce a `.config`, which in turn drives the build. The file is 273 lines long in 7.4, which is itself informative: the default build is comparatively lean. It enables a broad set of drivers and filesystems, but it does not enable every feature the source implements.

Three states matter in this book:

- **enabled** (`=y`): compiled into the kernel image.
- **module** (`=m`): built as a loadable module.
- **absent**: the symbol does not appear in the defconfig (often appearing as `# CONFIG_X is not set`, or not appearing at all).

When this book says a feature is "absent from `arch/x86/configs/x86_64_defconfig`", it means the stock upstream default does not turn it on. It does not mean the code is missing. A reader building a kernel for a real machine will almost certainly start from a distribution configuration that differs substantially from this defconfig, so the label is about the reference build, not about what any particular machine runs.

A defconfig is an input to Kconfig, not a complete configuration. Kconfig resolves dependencies and selections: an option may be forced on by another option, forced off by a conflict, or defaulted to a value when the user leaves it unset. The resolved result is written to `.config` in the build directory, and that file generates a header that the C sources include. The set of compiled code is therefore not always the literal set of lines in `arch/x86/configs/x86_64_defconfig`. When this book labels a feature as absent from the defconfig, it is making a statement about the input to that resolution, which is the conventional way kernel developers describe a default build.

Two practical rules follow. First, if you want to know whether a feature is compiled into a particular kernel, read that kernel's `.config`, not the upstream defconfig. Second, if you want to know whether the feature exists in 7.4 at all, read the source and its `Kconfig` declaration. The first question is about a build; the second is about capability. Confusing them is the most common source of incorrect claims about kernel features.

The `Kconfig` declarations also explain why some options appear in the defconfig with a value of `=m` while others are `=y`. A module is compiled separately and loaded at runtime, but its code is in the tree and its interfaces are the same as built-in code. Chapter 30 explains the mechanism. For the architecture overview, the only point to retain is that `=m` is a build choice, not a lesser form of support.

### 1.5.2 Features enabled in the reference build

The defconfig sets several options that shape default behavior in ways a later chapter may rely on. Among the most relevant:

- `CONFIG_SMP=y` — symmetric multiprocessing is on, so all scheduler and locking discussion assumes multiple CPUs.
- `CONFIG_PREEMPT_VOLUNTARY=y` — the default preemption model is voluntary preemption, not `CONFIG_PREEMPT_RT`. When chapter 5 discusses real-time preemption, it labels that as a separate build choice.
- `CONFIG_MODULES=y` plus `CONFIG_MODULE_UNLOAD=y` and `CONFIG_MODULE_FORCE_UNLOAD=y` — loadable modules are enabled and removable.
- `CONFIG_CGROUPS=y` and a long list of `CONFIG_CGROUP_*` options — cgroup v2 support is present, along with the controllers the default build uses.
- `CONFIG_NUMA=y` — NUMA support is enabled, so node-local allocation is part of the default behavior.
- `CONFIG_SYSVIPC=y`, `CONFIG_POSIX_MQUEUE=y`, `CONFIG_AUDIT=y`, `CONFIG_BLK_DEV_INITRD=y`, `CONFIG_EFI=y`, `CONFIG_KPROBES=y`, `CONFIG_JUMP_LABEL=y`, and `CONFIG_HIGH_RES_TIMERS=y` — each of these turns on a mechanism that a later chapter describes.
- `CONFIG_EXT4_FS=y` — ext4 is built in, which is why the reference build can mount an ext4 root without an initramfs driver module.
- `CONFIG_SECURITY=y` and `CONFIG_SECURITY_SELINUX=y` — the LSM framework and SELinux are enabled.

### 1.5.3 Features with no explicit defconfig line

The following table is the canonical config-label reference for this book. Every keyword that triggers a configuration requirement in the validator is listed here with its exact symbol and whether it appears as an explicit line in the reference defconfig. Later chapters link back to this table rather than redefining the states.

| Capability | Exact symbol | Explicit line in `arch/x86/configs/x86_64_defconfig` | Owning chapter |
|---|---|---|---|
| Multi-gen LRU reclaim (MGLRU) | `CONFIG_LRU_GEN` | absent | [16 — Reclaim and swap](16-reclaim-and-swap.md) |
| DAMON | `CONFIG_DAMON` | absent | [16 — Reclaim and swap](16-reclaim-and-swap.md) |
| io_uring | `CONFIG_IO_URING` | absent | [22 — File I/O and io_uring](22-file-io-and-io-uring.md) |
| BPF / eBPF | `CONFIG_BPF` | absent | [28 — Tracing and observability](28-tracing-and-observability.md) |
| KVM | `CONFIG_KVM` | absent | [29 — Virtualization](29-virtualization.md) |
| PREEMPT_RT | `CONFIG_PREEMPT_RT` | absent | [5 — Scheduling](05-scheduling.md) |
| XFS | `CONFIG_XFS_FS` | absent | [21 — Filesystems](21-filesystems.md) |
| btrfs | `CONFIG_BTRFS_FS` | absent | [21 — Filesystems](21-filesystems.md) |
| overlayfs | `CONFIG_OVERLAY_FS` | absent | [21 — Filesystems](21-filesystems.md) |
| CET shadow stack | `CONFIG_X86_USER_SHADOW_STACK` | absent | [27 — Security and hardening](27-security-and-hardening.md) |
| KASAN | `CONFIG_KASAN` | absent | [14 — Slab and object allocators](14-slab-and-object-allocators.md) |
| Rust | `CONFIG_RUST` | absent | [31 — Kernel development and Rust](31-kernel-development-and-rust.md) |

The practical consequence of this table is that a stock 7.4 x86_64 defconfig build uses the traditional active/inactive LRU rather than MGLRU, enables io_uring by default through its Kconfig `default y` even though the defconfig has no explicit `CONFIG_IO_URING` line, has no BPF program loader, no KVM, no real-time preemption, no XFS or btrfs or overlayfs, no user shadow stack, no KASAN, and no Rust code. Every one of those mechanisms is still documented in this book, because the source tree defines capability and readers will encounter these features in distribution kernels. The label tells the reader which behavior is the default and which requires a different build.

Here "absent" describes only the defconfig input column, not the resolved build state. `config IO_URING` at `init/Kconfig:1768-1771` carries `default y`, so omitting it from `arch/x86/configs/x86_64_defconfig` still leaves io_uring enabled in the reference build; Section 1.5.1 explains that resolution rule.

The BPF row follows the same distinction between a defconfig line and a resolved build state: `CONFIG_BPF_SYSCALL` is defined by `config BPF_SYSCALL` at `kernel/bpf/Kconfig:31` with `default n` at `kernel/bpf/Kconfig:41`, so the claim that there is no BPF program loader remains correct.

Core BPF support is a separate matter: `CONFIG_BPF` is defined by `config BPF` at `kernel/bpf/Kconfig:4` and turned on by the `select BPF` inside `menuconfig NET` at `net/Kconfig:6-10`, so `CONFIG_NET=y` in the defconfig enables it. For any feature, the authoritative account of the running kernel is its `.config` rather than the defconfig input.

A second consequence concerns the ownership table. Each gated feature has one chapter that explains it in full, and that chapter repeats the exact symbol and default state at the point of explanation. This chapter does not duplicate those explanations; it only fixes the labels.

### 1.5.4 Capability versus default, restated

It is worth stating the rule in one sentence because later chapters depend on it: **the Linux 7.4 source tree defines what the kernel can do; `arch/x86/configs/x86_64_defconfig` defines what the reference build actually does.** When the two appear to conflict, the tree is the authority for capability and the defconfig is the authority for default behavior. A feature absent from the defconfig is described in this book as a present-but-gated capability, never as a nonexistent feature.

## 1.6 Key data structures

The structures introduced here are the ones that recur in more than one chapter. Each is a real 7.4 definition at the cited path. Full treatment belongs to the owning chapter; the point here is to fix names and fields so later references are unambiguous.

### 1.6.1 `struct task_struct`

`struct task_struct` is defined in `include/linux/sched.h` and is the kernel's process descriptor. There is one for every thread, not one for every process; a multi-threaded program has several `struct task_struct` objects linked through thread-group fields. The definition is large, and its fields are grouped by the subsystem that uses them.

Fields that will recur throughout this book include:

- `void *stack` — the kernel stack for this task.
- `struct thread_info thread_info` — architecture-specific low-level state embedded in the descriptor.
- `struct sched_entity se`, `struct sched_rt_entity rt`, and `struct sched_dl_entity dl` — the scheduling-class-specific entities that hang off the task.
- `const struct sched_class *sched_class` — a pointer to the scheduling class that currently owns the task.
- `int prio`, `int static_prio`, `int normal_prio` — the dynamic, static, and normalized priorities.
- `int on_rq` — whether the task is currently queued on a runqueue.
- `struct mm_struct *mm` and `struct mm_struct *active_mm` — the task's address space and the address space currently active on its CPU. Kernel threads have a null `mm` but a non-null `active_mm`.
- `pid_t pid` and `pid_t tgid` — the thread ID and the thread-group ID.
- `struct task_struct *group_leader` — the descriptor representing the thread group.
- `struct pid *thread_pid` — the PID object used for this thread.
- `struct fs_struct *fs` and `struct files_struct *files` — the current directory and root, and the open-file table.
- `struct nsproxy *nsproxy` — the set of namespaces the task belongs to.
- `struct signal_struct *signal`, `struct sighand_struct __rcu *sighand`, `sigset_t blocked`, and `struct sigpending pending` — shared signal state, handlers, blocked mask, and pending signals.
- `struct seccomp seccomp` — the seccomp filter state, owned by chapter 6.
- `spinlock_t alloc_lock` and `raw_spinlock_t pi_lock` — locks protecting allocation-related and priority-inheritance state.

The descriptor is intentionally a single large object rather than a collection of smaller ones. That choice makes `current` — the macro that yields the descriptor of the running task — extremely cheap, at the cost of a large per-task memory footprint. Chapter 4 explains the thread/group distinction and the creation path in `kernel/fork.c`; chapter 5 explains how `se` and `sched_class` are used.

### 1.6.2 `struct rq`, `struct sched_entity`, and the scheduling classes

`struct rq` is defined in `kernel/sched/sched.h` and is the per-CPU runqueue. It contains `struct cfs_rq cfs`, `struct rt_rq rt`, and `struct dl_rq dl` for the scheduling classes, plus `struct task_struct __rcu *curr` and `struct task_struct *idle` for the currently running and idle tasks. It also carries clock fields such as `clock`, `clock_task`, and `clock_pelt`, and a `raw_spinlock_t __lock` that protects runqueue state.

`struct sched_entity` is defined in `include/linux/sched.h` and is embedded in `struct task_struct` as `se`. It contains a `parent` pointer, a `struct sched_avg avg` used by load accounting, and the virtual-time bookkeeping used by the fair scheduling class. Chapter 5 owns the details, including how the EEVDF implementation in `kernel/sched/fair.c` uses these fields.

### 1.6.3 `struct mm_struct` and `struct vm_area_struct`

`struct mm_struct` is defined in `include/linux/mm_types.h` and represents an address space. Its fields include `pgd_t *pgd`, the pointer to the top-level page table; `mmap_base`, the base address for memory mappings; and `struct vm_area_struct` linkage describing the mapped regions. `struct vm_area_struct`, also in `include/linux/mm_types.h`, describes one contiguous mapped region with fields such as `vm_start`, `vm_end`, `vm_flags`, `vm_ops`, `vm_file`, and `vm_pgoff`.

The relationship is one-to-many: a single `struct mm_struct` owns a set of VMAs, and each VMA describes a range of virtual addresses with common permissions and backing. `struct task_struct` points to an `mm_struct` through `mm`. Address space creation happens at fork time; address space population happens at fault time through `handle_mm_fault`. Chapter 15 owns both structures and the fault path.

### 1.6.4 `struct folio` and `struct page`

`struct folio` and `struct page` are defined in `include/linux/mm_types.h`. A `struct page` describes a single physical page frame; a `struct folio` describes a physically contiguous group of pages treated as one unit. Modern kernel code prefers folios because they reduce the number of objects the kernel must track for large allocations and for the page cache. Chapter 13 introduces the folio/pageblock terminology, and chapter 19 explains how folios are stored in the page cache.

### 1.6.5 The five VFS objects

`include/linux/fs.h` and `include/linux/dcache.h` define the objects that connect the filesystem layers:

- `struct super_block` — a mounted filesystem instance, with fields such as `s_dev`, `s_type`, `s_op`, `s_root`, and `s_flags`.
- `struct inode` — a filesystem object, with `i_ino`, `i_mode`, `i_size`, `i_sb`, `i_mapping`, `i_op`, and `i_fop`.
- `struct dentry` — defined in `include/linux/dcache.h`; a directory entry caching a name-to-inode lookup, with `d_name`, `d_inode`, `d_parent`, `d_sb`, and `d_op`.
- `struct file` — an open file description, with `f_path`, `f_inode`, `f_op`, `f_pos`, and `f_flags`.
- `struct address_space` — the mapping between an inode's pages and its backing store, which is the bridge from the VFS to the page cache.

Chapter 18 owns the VFS and explains how these five objects relate. Chapter 19 owns `struct address_space` as the page-cache interface. This book deliberately splits them: the VFS chapter stops at the point where a folio is looked up in an address space, and the page-cache chapter starts there.

### 1.6.6 I/O structures

`struct bio` is the block-layer I/O descriptor; `struct request_queue` in `include/linux/blkdev.h` describes a block device's queue; and `struct blk_mq_ops` in `include/linux/blk-mq.h` is the set of callbacks a driver supplies to the multi-queue block layer. `struct sk_buff` in `include/linux/skbuff.h` is the network packet descriptor. Chapter 20 follows `submit_bio` through the block structures; the networking structures appear only at the socket/VFS boundary in chapter 18.

### 1.6.7 Interrupt, time, and concurrency structures

`struct irq_desc` is the interrupt descriptor; `struct clocksource` and `struct hrtimer` are the timekeeping and high-resolution timer types; and the mutex and RCU machinery are defined in the synchronization headers. Chapter 10 owns interrupt descriptors, chapter 11 owns clocksource and hrtimer, and chapter 12 owns RCU and the memory model. This chapter names them only to establish that the corresponding code has a concrete home.

### 1.6.8 Isolation, security, and module structures

`struct nsproxy` and `struct cgroup_subsys` (defined in `include/linux/cgroup-defs.h`) are the namespace and cgroup anchors, owned by chapter 26. `struct security_hook_list` is the LSM hook descriptor, owned by chapter 27. `struct module` is the loaded-module descriptor, owned by chapter 30. `struct kvm` and `struct kvm_vcpu` are the virtualization descriptors, owned by chapter 29. `struct io_ring_ctx` is the io_uring ring descriptor, owned by chapter 22. `struct bpf_verifier_env` in `include/linux/bpf_verifier.h` is the eBPF verifier state, owned by chapter 28. `struct kernel_siginfo` is the signal information type, owned by chapter 7. `struct ipc_namespace` and `struct kern_ipc_perm` are owned by chapter 8.

The repetition of "owned by" in this subsection is intentional. It is the ownership rule made visible in the data structures: each structure is defined once in the source tree and explained once in this book.

### 1.6.9 Reading kernel names

Kernel identifiers carry conventions that help a reader predict behavior. Knowing them makes an unfamiliar call path easier to follow, and this book uses them without explanation in later chapters.

A function prefixed with `do_` is usually the implementation of an operation whose entry point is elsewhere. `do_syscall_64` is the x86-64 C dispatcher for system calls; `do_signal` is the architecture-specific signal-delivery routine. A double underscore prefix, as in `__schedule` or `__alloc_pages`, marks a lower-level entry that assumes the caller has already acquired the required locks or disabled the required preemption. The unprefixed wrapper is the safe public interface.

A leading underscore is not a promise of stability. Kernel-internal names change between releases, which is one reason this book verifies each name against the 7.4 tree before citing it. A suffix such as `_irq`, `_bh`, or `_atomic` signals a context restriction: the function is intended for interrupt handlers, bottom halves, or atomic contexts respectively. A suffix such as `_node` indicates locality awareness, as in an allocation that takes a NUMA node.

Structure names are similarly informative. A `*_ops` type is a table of function pointers, as with `struct blk_mq_ops` and `struct file_operations`; it is the kernel's ordinary mechanism for polymorphism. A `*_info` type usually carries descriptive state. A structure whose name ends in `_head` is typically an intrusive list or hash anchor. Recognizing these patterns lets a reader navigate a new subsystem without a guide.

The book adopts one presentational convention of its own. When a name is introduced, it is given in full with its source path. On later mentions, the short name is used. When a name is config-gated, the exact `CONFIG_*` symbol and defconfig state accompany the first mention, as in Section 1.5. This discipline is what makes the chapters independently readable while keeping the cross-references short.

## 1.7 Monolithic, but modular

Linux is monolithic in the sense that the kernel subsystems share one address space and call each other directly. It is modular in the sense that a large fraction of its code can be compiled as loadable modules and inserted at runtime. These two properties are compatible, and understanding why they are compatible is important for reading the source.

A loadable module is an ELF object compiled against the kernel's exported symbol table. When loaded, its code is placed in kernel memory and its exported symbols are registered so other modules can use them. From that point on, a function inside a module calls functions in the built-in kernel with an ordinary `CALL` instruction, with no transition and no marshalling. The module becomes part of the monolith. `struct module` tracks the loaded object, and `kernel/module/main.c` implements loading and unloading. The `module_init` macro declares a module's entry point. Chapter 30 owns this mechanism.

Modularity affects the source map in a practical way. A driver that is compiled as a module still lives under `drivers/` and still calls the same block or character-device registration functions as a built-in driver. The defconfig decides which form it takes. When a later chapter cites a file under `drivers/`, the description applies to both built-in and modular builds.

The monolithic design also explains the style of the kernel API. Because there is no IPC cost between subsystems, kernel interfaces are ordinary C function calls with pointers to shared structures. There is no serialization layer and no remoting layer. The cost of this design is that a bug in one subsystem can corrupt another, which is why debugging facilities, sanitizers, and hardening features are cross-cutting concerns. KASAN, which is owned by chapter 14, is one example: it instrument memory accesses globally rather than within a single subsystem.

A useful mental model is that the kernel is a single program with a pluggable set of device and filesystem backends. The core of that program is built into the image; the pluggable parts may be built in or loaded. The system-call boundary is the stable edge of the program, and everything inside it is subject to direct calls.

It is useful to contrast this arrangement with the alternative designs a reader may have encountered. In a microkernel, filesystem and driver code runs in separate address spaces and communicates through message passing; a fault in a driver does not corrupt the memory manager. Linux made the opposite trade. The direct-call design is fast and allows optimizations that cross nominal subsystem boundaries: the page cache can call directly into the block layer, and the scheduler can wake a task without an intervening context switch. The price is that isolation must be enforced by discipline and tooling rather than by hardware. Much of the kernel's debugging and hardening machinery exists because of that price.

For the reader, the practical consequence is that source code is the specification. There is no interface definition language and no generated IPC stub documenting the boundary between two subsystems. The boundary is the set of functions that one directory calls in another, and those calls are visible in the source. This is why this book cites files and functions rather than abstract interfaces: the file and the function are the interface.

## 1.8 Control flow: from a user process to a kernel subsystem and back

The most important control-flow fact about a monolithic kernel is that the same thread of execution crosses the user/kernel boundary, runs kernel code, and returns. There is no kernel "process" assigned to handle the request. The user thread becomes a kernel thread of execution by executing the `syscall` instruction, and it returns to user mode on the same CPU.

The x86_64 path begins with a user program calling a libc wrapper. The wrapper places the system-call number in a register and executes `syscall`. Control transfers to the kernel entry point `entry_SYSCALL_64` in `arch/x86/entry/entry_64.S`, which saves the user registers into a `struct pt_regs` on the kernel stack, switches to the kernel stack, and calls the C dispatcher. That dispatcher is `do_syscall_64` in `arch/x86/entry/syscall_64.c`. It validates the system-call number, looks up the handler in the table defined by `arch/x86/entry/syscalls/syscall_64.tbl`, calls the handler, and stores the result in the saved register state. The return path restores the user registers and executes `sysret`. Chapter 6 owns every step of this path, including the seccomp filter point and the vDSO mechanism that lets some calls avoid the boundary entirely.

The following flowchart is the required architectural picture for this chapter: user space, the syscall boundary, and the core subsystems it reaches.

```mermaid
flowchart TD
    U[User process] --> L[libc wrapper]
    L --> S[syscall instruction]
    S --> E[entry_SYSCALL_64]
    E --> D[do_syscall_64]
    D --> T[syscall_64.tbl dispatch]
    T --> P[Process management]
    T --> M[Memory management]
    T --> V[Virtual filesystem]
    T --> N[Networking]
    T --> I[Interprocess communication]
    T --> X[Signals and timers]
    P --> R[Kernel exit path]
    M --> R
    V --> R
    N --> R
    I --> R
    X --> R
    R --> U
```

The diagram shows fan-out from the dispatcher into the core subsystems and fan-in at the exit path. It does not imply that a single call reaches all of them; a `getpid` reaches process management and returns, while a `read` reaches the VFS and possibly the block layer. The fan-in at the exit path is the point that matters: every system call, whatever it touched, returns through the same kernel exit code.

A second entry path runs in parallel with system calls. Hardware interrupts and exceptions arrive through the x86-64 interrupt descriptor table and are handled by architecture code in `arch/x86/kernel/irq.c` and `arch/x86/kernel/apic/apic.c`, then by generic code in `kernel/softirq.c` and `kernel/workqueue.c`. Timers, rescheduling, and deferred work use this path. Chapter 10 owns it, and chapter 11 builds on it for timers.

The sequence diagram below makes the register-saving and return steps explicit. The names are the actual symbols in `arch/x86/entry/entry_64.S` and `arch/x86/entry/syscall_64.c`.

```mermaid
sequenceDiagram
    participant P as User process
    participant E as entry_SYSCALL_64
    participant D as do_syscall_64
    participant H as System call handler
    participant R as Kernel exit path
    P->>E: syscall instruction with number in register
    E->>E: save registers into pt_regs
    E->>D: call with pt_regs and number
    D->>D: validate number and index syscall table
    D->>H: dispatch to handler
    H-->>D: return value or error
    D-->>E: store result in pt_regs
    E->>R: prepare return
    R->>P: sysret with result in register
```

Two details in the sequence are worth remembering because later chapters rely on them. First, the register save into `struct pt_regs` is what makes a system call look like a function call to the handler: the handler receives typed C arguments derived from the saved state. Second, the return path is a single choke point. This is why signals, syscall tracing, and seccomp results can all be applied on the way out without each subsystem implementing its own return logic.

The system-call table itself is a generated artifact. `arch/x86/entry/syscalls/syscall_64.tbl` lists the system-call number, the ABI class, the kernel function name, and the compatibility entry where applicable. A build script turns those rows into the dispatch tables compiled into `arch/x86/entry/syscall_64.c`. This is why the handler for a system call is named in a table rather than in the dispatcher: adding a system call means adding a row and implementing the function, not editing the dispatch logic.

The register convention is part of the ABI and is therefore stable in a way that internal kernel names are not. The system-call number and arguments are passed in registers, and the `struct pt_regs` saved by entry code records their incoming values. `do_syscall_64` extracts typed arguments from that saved state and calls the handler. The reverse direction is equally constrained: the return value is placed in the saved state so the exit path can restore it into the architectural register that user code expects. A negative return value in the kernel's internal convention is translated into the user-visible error form on the way out.

Chapter 6 covers these details in full, including the vDSO path in which a user program reads kernel-provided data without executing a system call at all. That path is the reason a statement like "every kernel transition is a system call" is false, and it is one of the mechanisms this architecture chapter deliberately leaves to its owner.

Not every transition into the kernel uses the system-call gate. Page faults, general protection faults, and other exceptions use the same low-level entry machinery but different dispatch tables. Deferred work such as softirqs and workqueue callbacks runs in kernel context without any user-mode transition. This book keeps those separate from the system-call path and points to the owning chapter at each mention.

## 1.9 The x86_64 entry points

"Entry point" is used in two senses in kernel code, and it is worth distinguishing them because both appear in this book. The first sense is the set of transitions from user mode to kernel mode. On x86_64 the principal ones are the system-call entry `entry_SYSCALL_64`, the exception and interrupt entries in the same assembly file, and the FRED event-delivery entries handled by `arch/x86/entry/entry_fred.c`. These are the gates described in Section 1.8 and owned by chapter 6 and chapter 10.

The second sense is the set of functions at which the kernel begins executing at boot or when a module is loaded. The architecture-specific boot path starts in `arch/x86/kernel/head64.c` and reaches the architecture-neutral `start_kernel` in `init/main.c`. `start_kernel` calls `setup_arch` to establish architecture state, then initializes subsystems in order, and finally reaches `rest_init`, which starts the first user process. Chapter 3 owns this sequence.

The distinction matters because a call path that starts at a system-call entry and a call path that starts at boot can end at the same function. The scheduler, for example, is initialized during boot and is entered on every return to user mode. The code is the same; the entry point differs. This book always names the entry point when it matters, because it determines which context and which locks are in play.

A third entry point category is the module initialization function declared with `module_init`. It is called when a module is loaded, in process context, with the same privileges as built-in code. Chapter 30 owns it.

## 1.10 The subsystems and their relationships

The kernel can be described as a set of subsystems with characteristic responsibilities and characteristic call paths. The map below is the one this book uses; the part and chapter numbers refer to the links in Section 1.11.

- **Process management** creates, tracks, and destroys tasks. It owns `copy_process` and `kernel_clone` in `kernel/fork.c`, PID allocation in `kernel/pid.c`, and the `struct task_struct` descriptor. Chapter 4.
- **Scheduling** decides which task runs. It owns `struct rq`, `struct sched_entity`, the scheduling classes, and the EEVDF implementation in `kernel/sched/fair.c`. Chapter 5.
- **System calls and entry** implement the user/kernel boundary. It owns `entry_SYSCALL_64`, `do_syscall_64`, seccomp, and the vDSO. Chapter 6.
- **Signals** implement asynchronous notification within a process. It owns `do_signal` and the x86-64 signal frame. Chapter 7.
- **Interprocess communication** implements pipes, System V objects, POSIX message queues, and IPC namespaces. Chapter 8.
- **Program execution** implements `execve` and ELF loading through `fs/binfmt_elf.c`. Chapter 9.
- **Interrupts and exceptions** implement hardware event delivery, softirqs, tasklets, and workqueues. Chapter 10.
- **Time and timers** implement clocksources, hrtimers, and the timer wheel. Chapter 11.
- **Synchronization** implements locks, atomics, memory barriers, and RCU. Chapter 12.
- **Memory management** spans physical allocation (chapter 13), object allocation (chapter 14), address spaces (chapter 15), reclaim (chapter 16), and NUMA policy (chapter 17).
- **Filesystems and storage** span the VFS (chapter 18), the page cache (chapter 19), the block layer (chapter 20), concrete filesystems (chapter 21), and file I/O (chapter 22).
- **Devices and drivers** span the driver model (chapter 23), character and block devices (chapter 24), and IOMMU and DMA (chapter 25).
- **Isolation and security** span namespaces and cgroups (chapter 26) and hardening (chapter 27).
- **Observability and modern subsystems** span tracing and eBPF (chapter 28), virtualization (chapter 29), modules and livepatch (chapter 30), and development practice including Rust (chapter 31).

This partitioning is a bookkeeping device, not a claim about kernel boundaries. The subsystems are deeply interconnected. Scheduling depends on timers and synchronization; reclaim depends on the page cache and writeback; the VFS depends on the page cache, which depends on the block layer; cgroups cut across scheduling, memory, and block I/O; tracing cuts across all of them. The next diagram shows the relationships that a reader will encounter most often.

```mermaid
flowchart LR
    SYSC[System calls and entry] --> PROC[Processes]
    SYSC --> SCHED[Scheduling]
    PROC --> SCHED
    SCHED --> SYNC[Synchronization]
    SCHED --> TIME[Time and timers]
    MM[Memory management] --> SCHED
    VFS[Virtual filesystem] --> PC[Page cache]
    PC --> BLK[Block layer]
    BLK --> DRV[Device drivers]
    VFS --> MM
    PROC --> MM
    CG[Namespaces and cgroups] --> SCHED
    CG --> MM
    CG --> BLK
    TR[Tracing and observability] --> SYSC
    TR --> SCHED
    TR --> VFS
    SEC[Security and hardening] --> SYSC
```

The graph has two notable properties. First, synchronization and memory management are near the bottom: almost every subsystem depends on them. Second, cgroups and tracing are cross-cutting: they attach to several subsystems rather than sitting in one layer. This is why the ownership rule matters. Without it, the cgroup and tracing chapters would repeat large parts of the scheduling, memory, and block chapters.

## 1.11 How this book maps onto the subsystems

The book is organized into nine parts, each with a short set of chapters. The parts follow the dependency direction: foundations first, then processes and execution, then the concurrency primitives, then memory, then storage, then devices, then isolation and observability, and finally networking and graphics. The links below are the canonical relative links for these chapters.

**Part I — Foundations.** This chapter sets the map. [x86-64 hardware foundations](02-x86-64-hardware-foundations.md) establishes the long-mode execution environment, registers, and paging. [Boot and initialization](03-boot-and-initialization.md) walks from firmware handoff to the first user process.

**Part II — Processes and execution.** [Processes and threads](04-processes-and-threads.md) owns `struct task_struct` and creation. [Scheduling](05-scheduling.md) owns runqueues and EEVDF. [System calls and entry](06-system-calls-and-entry.md) owns the boundary, seccomp, and the vDSO. [Signals](07-signals.md) owns signal delivery. [Interprocess communication](08-interprocess-communication.md) owns IPC namespaces. [Program execution](09-program-execution.md) owns ELF loading.

**Part III — Interrupts, time, concurrency.** [Interrupts and exceptions](10-interrupts-and-exceptions.md) owns hardirq, softirq, tasklets, and workqueues. [Time and timers](11-time-and-timers.md) owns clocksources and hrtimers, and links to chapter 6 for vDSO clocks. [Synchronization](12-synchronization.md) owns RCU and the kernel memory model.

**Part IV — Memory.** [Physical memory management](13-physical-memory.md) owns nodes, zones, the buddy allocator, and folios. [Slab and object allocators](14-slab-and-object-allocators.md) owns SLUB, sheaves, and KASAN interactions. [Process address space](15-process-address-space.md) owns VMAs and page faults. [Reclaim and swap](16-reclaim-and-swap.md) owns the LRU and MGLRU paths and links to chapter 19 for writeback. [NUMA and memory policy](17-numa-and-memory-policy.md) owns topology and memory policy.

**Part V — Filesystems and storage.** [Virtual filesystem](18-virtual-filesystem.md) owns the VFS objects and pathname lookup. [Page cache and writeback](19-page-cache-and-writeback.md) owns writeback. [Block layer](20-block-layer.md) owns blk-mq. [Filesystems](21-filesystems.md) owns the concrete filesystem implementations. [File I/O and io_uring](22-file-io-and-io-uring.md) owns io_uring and links to chapter 28 for observability.

**Part VI — Devices and drivers.** [Device model and drivers](23-device-model-and-drivers.md) owns the bus/device/driver model. [Character and block drivers](24-char-and-block-drivers.md) owns registration interfaces. [IOMMU and DMA](25-iommu-and-dma.md) owns the IOMMU.

**Part VII — Isolation and security.** [Namespaces and cgroups](26-namespaces-and-cgroups.md) owns memory cgroups and links to chapter 8 for IPC namespaces and chapter 6 for seccomp. [Security and hardening](27-security-and-hardening.md) owns capabilities, LSM, audit, and hardening, and links to chapter 14 for KASAN.

**Part VIII — Observability and modern subsystems.** [Tracing and observability](28-tracing-and-observability.md) owns eBPF and the verifier. [Virtualization](29-virtualization.md) owns KVM. [Modules and livepatch](30-modules-and-livepatch.md) owns module loading. [Kernel development and Rust](31-kernel-development-and-rust.md) covers build, style, submission, and Rust support.

**Part IX — Networking and graphics.** [Networking stack](32-networking-stack.md) owns socket buffers, TCP congestion control, queueing, and netfilter. [GPU and DRM subsystem](33-gpu-and-drm.md) owns the DRM core, GEM/TTM, display pipelines, and GPU reliability.

The cross-cutting ownership table is short enough to reproduce here. seccomp and the vDSO belong to chapter 6. IPC namespaces belong to chapter 8. KASAN belongs to chapter 14. RCU and the memory model belong to chapter 12. Writeback belongs to chapter 19. Memory cgroups belong to chapter 26. eBPF and the verifier belong to chapter 28. The IOMMU belongs to chapter 25. When a chapter needs one of these mechanisms, it states the minimum necessary fact and links to the owner.

## 1.12 A worked example: one read across the stack

A single example ties the map together. Consider a process calling `read()` on a file that is not yet in the page cache and resides on a block device.

The process executes the libc `read` wrapper, which issues the `syscall` instruction. Entry code in `arch/x86/entry/entry_64.S` saves registers into `struct pt_regs`, and `do_syscall_64` in `arch/x86/entry/syscall_64.c` dispatches through `arch/x86/entry/syscalls/syscall_64.tbl` to the `read` handler. Chapter 6 owns this part.

The VFS handler resolves the file descriptor to a `struct file` and calls the file's `read` method. Pathname resolution and the dentry cache live in `fs/namei.c` and `fs/dcache.c`; the object definitions live in `include/linux/fs.h` and `include/linux/dcache.h`. Chapter 18 owns this part. Because the file is regular and the data is not cached, the method reaches the page-cache path in `mm/filemap.c` via `filemap_read`. Chapter 19 owns this part.

The page cache determines that the needed folio is not resident. It allocates a folio through the allocation path in `mm/page_alloc.c` — `get_page_from_freelist` on the fast path — and submits I/O through `submit_bio`. Chapter 13 owns allocation and chapter 20 owns the block path that follows `submit_bio` into `block/blk-mq.c` and eventually into a driver registered through the interfaces described in chapter 24.

While the process waits, the scheduler is entered. The current task is marked blocked, `schedule` in `kernel/sched/core.c` selects another task from a `struct rq`, and the context switch runs. Chapter 5 owns this part. When the device completes the I/O, an interrupt is delivered through the path described in chapter 10, the waiting task is awakened with `wake_up_process`, and it eventually resumes.

On return, the result is written into the saved `struct pt_regs`, the seccomp and signal checks are applied at the exit choke point, and `sysret` returns to user mode with the byte count in a register. Chapter 6 owns the exit path, and chapter 7 owns the signal check.

This one example crosses nine chapters. It is typical: kernel work is organized by mechanism, but runtime behavior cuts across mechanisms. The ownership table exists so that each mechanism is explained once and the example can link to the explanation instead of repeating it.

## 1.13 Validation, terminology, and what is deliberately absent

Every technical claim in this book was checked against the upstream Linux 7.4 source tree. A chapter-stamp line records that fact at the head of every chapter. Paths are cited in kernel-relative form, such as `kernel/sched/fair.c` and `mm/vmscan.c`, and structure and function names are cited exactly as they appear in the source. Where a name in older documentation differs from the 7.4 name, the 7.4 name wins.

Several categories of material are deliberately absent. There is no coverage of other architectures. There is no explanation of 32-bit execution modes; the long-mode entry points in `arch/x86/entry/entry_64.S` are the only ones described. There is no general-purpose user-space API reference; the system-call chapters explain implementation, not calling conventions for application authors. There is no exhaustive catalogue of individual drivers or filesystems. And there is no attempt to preserve the chapter structure of the original book, which was organized around a kernel that no longer exists in this form.

The absence of a topic is not a claim that the topic is unimportant. It is a consequence of scope. A reader who needs the implementation of a specific device driver should read the driver source under `drivers/` and the documentation under `Documentation/`; the driver model that makes such code intelligible is chapter 23.

The verification method is worth recording because it is reusable. For each subsystem, this book identifies the canonical structure definitions, the canonical functions, and the canonical source files, then checks each name with an exact search in the 7.4 source tree before writing prose. Line-level citations are checked against the 7.4 files themselves, and the configuration labels are checked against the 273-line 7.4 `arch/x86/configs/x86_64_defconfig` together with the relevant `Kconfig` defaults and `select` chains. A chapter is accepted only when the stamp, the source paths, the symbol names, the cross-links, and the configuration labels all pass an automated check. That is why the citations in this chapter are unusually dense for an overview: every path and every name has been checked against Linux 7.4, and the density is the visible result.

Readers who want to extend the book to another kernel version should follow the same order. Start with the top-level `Makefile` to establish the version, then the defconfig to establish the build, then the directory list to establish the map, and then the canonical structure and function names for the subsystem of interest. Only after those anchors are verified should prose be written. Applying that method to a source tree is a reliable way to avoid the accumulated folklore that makes older kernel books unreliable.

## 1.14 Further reading

The official documentation in the kernel tree is the right next stop after a chapter has fixed the names. The following paths exist in this tree and are organized by area:

- General orientation: `Documentation/admin-guide/index.rst` and `Documentation/core-api/index.rst`.
- Architecture and boot: `Documentation/arch/x86/index.rst` and `Documentation/arch/x86/boot.rst`.
- Scheduling: `Documentation/scheduler/index.rst`.
- Locking and RCU: `Documentation/locking/index.rst` and `Documentation/rcu/index.rst`.
- Memory: `Documentation/mm/index.rst` and `Documentation/admin-guide/mm/index.rst`, plus `Documentation/admin-guide/mm/numa_memory_policy.rst` for chapter 17.
- Filesystems: `Documentation/filesystems/index.rst`.
- Tracing and BPF: `Documentation/trace/index.rst` and `Documentation/bpf/index.rst`.
- Virtualization: `Documentation/virt/kvm/index.rst`.
- Memory-model background: `Documentation/memory-barriers.txt`, used by chapter 12.
- Development process: `Documentation/process/development-process.rst`, `Documentation/process/coding-style.rst`, `Documentation/process/submitting-patches.rst`, and `Documentation/kernel-hacking/hacking.rst`, used by chapter 31.
- Documentation contribution: `Documentation/doc-guide/index.rst`.

For the configuration baseline, the definitive references are the root `Makefile`, `arch/x86/configs/x86_64_defconfig`, and the `Kconfig` files in the directories whose options they describe. `arch/x86/Kconfig` is the place to confirm the spelling of the architecture-specific symbols in Section 1.5.

## 1.15 How to read this book

Read the foundations in order. Chapters 1 through 3 fix the map, the hardware, and the boot sequence that every later chapter assumes. Chapters 4 through 12 establish the process, scheduling, entry, signal, IPC, execution, interrupt, time, and synchronization vocabulary. From chapter 13 onward, the parts become more independent, and a reader with a specific interest can enter at the corresponding part while using the links in Section 1.11 to pick up prerequisites.

When a chapter names a structure, open the cited source file and read the definition before continuing. The descriptions in this book are written to prepare that reading, not to replace it. When a chapter names a function, follow it in the cited file to see the actual call sites; the book describes the path, but the source shows the conditions and the edge cases. When a chapter labels a feature with a `CONFIG_*` symbol and a default state, check the table in Section 1.5 to see whether the behavior being described is the default or requires a different build.

The stamp at the top of each chapter is a promise about provenance. If you are reading this book against a different kernel version, treat the stamp as the boundary of what was verified. The mechanisms described here are the mechanisms of 7.4 on x86_64, and the upstream Linux 7.4 source tree is the authority for every name in them.

## 1.16 The conceptual spine

Section 1.10 answers the question "which chapter explains which mechanism?" A reader also needs a shorter answer to a different question: "which ideas does the whole book assume, and where is each one defined once?" This section provides that answer. The book is organized around eight invariants, operating-system-level facts that hold no matter how the 7.4 kernel happens to implement them. Each invariant has exactly one owner chapter, where it is defined and implemented in full, and a set of consumer chapters, which state only the minimum fact they need and link to the owner. The table below is the canonical statement of the mapping in this book; the chapters that own and consume each invariant carry the matching concept markers and links.

| ID | Invariant | Owner chapter | Consumers |
| --- | --- | --- | --- |
| C1 | Privilege separates user execution from kernel execution; the syscall boundary is the controlled crossing | [06-system-calls-and-entry.md](06-system-calls-and-entry.md) | 02-x86-64-hardware-foundations.md, 03-boot-and-initialization.md, 04-processes-and-threads.md, 07-signals.md, 22-file-io-and-io-uring.md, 27-security-and-hardening.md, 32-networking-stack.md, 33-gpu-and-drm.md |
| C2 | A process is an address space plus execution contexts; threads share the address space but have separate register and stack state | [04-processes-and-threads.md](04-processes-and-threads.md) | 03-boot-and-initialization.md, 05-scheduling.md, 07-signals.md, 09-program-execution.md, 15-process-address-space.md, 26-namespaces-and-cgroups.md, 32-networking-stack.md, 33-gpu-and-drm.md |
| C3 | CPUs are shared by time; scheduling policy decides which runnable context advances and on which CPU | [05-scheduling.md](05-scheduling.md) | 04-processes-and-threads.md, 10-interrupts-and-exceptions.md, 11-time-and-timers.md, 12-synchronization.md, 26-namespaces-and-cgroups.md |
| C4 | Virtual memory gives each address space an authoritative description of valid intervals; hardware translation is a lazily repaired projection of it | [15-process-address-space.md](15-process-address-space.md) | 02-x86-64-hardware-foundations.md, 04-processes-and-threads.md, 09-program-execution.md, 13-physical-memory.md, 14-slab-and-object-allocators.md, 16-reclaim-and-swap.md, 19-page-cache-and-writeback.md, 25-iommu-and-dma.md, 32-networking-stack.md, 33-gpu-and-drm.md |
| C5 | Asynchronous hardware and software events interrupt the current context; deferred work separates urgent from late work | [10-interrupts-and-exceptions.md](10-interrupts-and-exceptions.md) | 02-x86-64-hardware-foundations.md, 06-system-calls-and-entry.md, 11-time-and-timers.md, 12-synchronization.md, 20-block-layer.md, 28-tracing-and-observability.md, 32-networking-stack.md, 33-gpu-and-drm.md |
| C6 | Concurrent contexts need ordering rules; locks, atomics, and memory barriers make shared state predictable | [12-synchronization.md](12-synchronization.md) | 04-processes-and-threads.md, 05-scheduling.md, 10-interrupts-and-exceptions.md, 13-physical-memory.md, 19-page-cache-and-writeback.md, 22-file-io-and-io-uring.md, 28-tracing-and-observability.md, 32-networking-stack.md, 33-gpu-and-drm.md |
| C7 | The file abstraction turns devices into named byte streams; caching and writeback reconcile speed with persistence | [18-virtual-filesystem.md](18-virtual-filesystem.md) | 19-page-cache-and-writeback.md, 20-block-layer.md, 21-filesystems.md, 22-file-io-and-io-uring.md, 23-device-model-and-drivers.md, 24-char-and-block-drivers.md, 32-networking-stack.md |
| C8 | Kernel primitives partition and account resources; namespaces and cgroups turn those primitives into isolation | [26-namespaces-and-cgroups.md](26-namespaces-and-cgroups.md) | 04-processes-and-threads.md, 06-system-calls-and-entry.md, 15-process-address-space.md, 27-security-and-hardening.md, 29-virtualization.md, 32-networking-stack.md |

Stated at the operating-system level, before any 7.4 mechanism, the eight invariants mean the following.

**C1 — Privilege and the controlled crossing.** An operating system must keep untrusted user programs away from privileged kernel state while still giving them a way to request kernel services. The invariant is that this request path is one explicit, hardware-mediated boundary rather than a matter of convention, so every service request can be checked at a single choke point.

**C2 — Address spaces and execution contexts.** At the operating-system level a process is a protected address space together with one or more execution contexts running inside it. Threads share that address space but each carries its own register set and stack, which is what makes them independently schedulable while remaining a single memory-protection domain.

**C3 — Time-sharing the CPUs.** Processors are a finite resource divided among runnable contexts over time. The operating system must decide which context advances on which processor, and that decision is a policy distinct from the mechanism that switches one context for another.

**C4 — The authoritative address-space description.** An address space must have a single authoritative description of which intervals are valid and what each one means. Hardware translation is only a cached projection of that description, repaired on demand whenever the projection and the description disagree.

**C5 — Events and deferred work.** Hardware and software events arrive without waiting for the current context to finish. The operating system must interrupt that context to handle urgent work immediately and defer less urgent work to a later, safer point.

**C6 — Ordering under concurrency.** When several contexts touch shared state, the operating system must supply ordering rules that make the outcome predictable. Locks, atomics, and memory barriers are the means by which those rules are stated and enforced.

**C7 — The file abstraction and persistence.** The operating system presents storage and devices as named byte streams so that one interface serves many different backing stores. Caching and writeback reconcile the speed of that interface with the durability of the device underneath it.

**C8 — Partitioning and isolation.** The operating system must partition and account for resources so that workloads can be separated and held to limits. Namespaces and cgroups turn the kernel's existing resource primitives into that isolation and accounting.

Read the table as an index, not as a second pass through the material. When a chapter states a borrowed invariant, it gives the minimum fact required, marks the point with a concept anchor, and links to the owner chapter for the full treatment; the owner chapter in turn carries a concept-owner marker stating the invariant at this same operating-system level before descending into 7.4 mechanisms. That convention is what keeps a fact about privilege, address spaces, or ordering written exactly once even though it is relied on almost everywhere. The invariant titles, owner chapters, and consumer lists in this table are the ones fixed in this chapter, so the table and the markers scattered through the book cannot silently drift apart.
