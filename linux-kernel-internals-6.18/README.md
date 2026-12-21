# Understanding the Linux Kernel 6.18 Internals

A modern, source-grounded guide to the Linux 6.18.x kernel internals.

Validated against: Linux 6.18.x (x86_64)

## Scope

This book covers the Linux 6.18.x LTS kernel on the x86_64 architecture only. Descriptions, configuration defaults, source paths, and symbols are checked against the verified 6.18.x source tree. The original *Understanding the Linux Kernel* serves as a topic map only; the technical content here is written afresh against the 6.18.x sources.

## Contents

### I — Foundations

- [Architecture overview](01-architecture-overview.md) — The kernel's overall design and major subsystems.
- [x86-64 hardware foundations](02-x86-64-hardware-foundations.md) — The processor, memory hierarchy, and privilege model.
- [Boot and initialization](03-boot-and-initialization.md) — From firmware handoff to the first userspace process.

### II — Processes and execution

- [Processes and threads](04-processes-and-threads.md) — Process representation, task state, and thread creation.
- [Scheduling](05-scheduling.md) — Task selection, runqueues, and scheduling policy.
- [System calls and entry](06-system-calls-and-entry.md) — The syscall interface and kernel entry/exit paths.
- [Signals](07-signals.md) — Signal generation, delivery, and handling.
- [Interprocess communication](08-interprocess-communication.md) — Pipes, sockets, shared memory, and IPC primitives.
- [Program execution](09-program-execution.md) — The execve path, binary formats, and program loading.

### III — Interrupts, time, concurrency

- [Interrupts and exceptions](10-interrupts-and-exceptions.md) — Interrupt dispatch and exception handling.
- [Time and timers](11-time-and-timers.md) — Clocks, timekeeping, and timer subsystems.
- [Synchronization](12-synchronization.md) — Locks, atomics, and concurrency primitives.

### IV — Memory

- [Physical memory management](13-physical-memory.md) — Page allocation, zones, and the buddy allocator.
- [Slab and object allocators](14-slab-and-object-allocators.md) — SLUB and object-level allocation.
- [Process address space](15-process-address-space.md) — Virtual memory layout, VMAs, and page faults.
- [Reclaim and swap](16-reclaim-and-swap.md) — Page reclaim, LRU lists, and swapping.
- [NUMA and memory policy](17-numa-and-memory-policy.md) — NUMA topology and memory placement policies.

### V — Filesystems and storage

- [Virtual filesystem](18-virtual-filesystem.md) — The VFS layer and its core objects.
- [Page cache and writeback](19-page-cache-and-writeback.md) — Caching, dirtying, and flushing pages.
- [Block layer](20-block-layer.md) — Block I/O, request queues, and the elevator.
- [Filesystems](21-filesystems.md) — On-disk filesystem implementations and mounting.
- [File I/O and io_uring](22-file-io-and-io-uring.md) — Read/write paths and asynchronous I/O.

### VI — Devices and drivers

- [Device model and drivers](23-device-model-and-drivers.md) — The device model, buses, and driver binding.
- [Character and block drivers](24-char-and-block-drivers.md) — Character and block device driver mechanics.
- [IOMMU and DMA](25-iommu-and-dma.md) — DMA mapping and IOMMU translation.

### VII — Isolation and security

- [Namespaces and cgroups](26-namespaces-and-cgroups.md) — Resource isolation and control groups.
- [Security and hardening](27-security-and-hardening.md) — LSM, credentials, and exploit mitigations.

### VIII — Observability and modern subsystems

- [Tracing and observability](28-tracing-and-observability.md) — ftrace, perf, eBPF, and tracing infrastructure.
- [Virtualization](29-virtualization.md) — KVM and the virtualization stack.
- [Modules and livepatch](30-modules-and-livepatch.md) — Loadable modules and live kernel patching.
- [Kernel development and Rust](31-kernel-development-and-rust.md) — Build, contribution workflow, and Rust support.

## How to read this book

The chapters follow a bottom-up path: start with the foundations and hardware background, then move through processes, concurrency, memory, storage, and devices before reaching isolation, observability, and modern subsystems. Each chapter stands on its own, so you can also jump directly to a topic of interest and use the cross-references to fill in context.

## Conceptual spine

[The conceptual spine](01-architecture-overview.md#116-the-conceptual-spine) — the eight operating-system invariants the book assumes, with the one chapter that owns each and the chapters that consume it.

## Validation

Run the whole-book validator from the workspace root (`D:/UTLK`):

```
python linux-kernel-internals-6.18/tools/validate.py --all
```

It checks every manifest chapter and this index. Adding `--mermaid` also parses every `mermaid` fence with the real Mermaid parser in headless Chrome (requires `bun` or `node` and the PDF tool's dependencies under `tools/pdf/`):

```
python linux-kernel-internals-6.18/tools/validate.py --all --mermaid
```

The same Mermaid check is available on its own:

```
bun tools/pdf/check-mermaid.mjs linux-kernel-internals-6.18/*.md
```

Final inventory: 32 root Markdown files (31 chapters plus this README). Total chapter word count: 331,711, measured as whitespace-separated tokens (`str.split()`), which includes Markdown syntax, table pipes, and Mermaid tokens, so it is not a prose-only count.
