# Linux Kernel Internals

*A Source-Grounded Guide*

Covers Linux 7.4 (x86_64)

Validated against: Linux 7.4 (x86_64)

## Scope

This book covers the Linux 7.4 kernel on the x86_64 architecture only. Descriptions, configuration defaults, source paths, and symbols are checked against the upstream Linux 7.4 source tree. The original *Understanding the Linux Kernel* serves as a topic map only; the technical content here is written afresh against the 7.4 sources.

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

### IX — Networking and graphics

- [Networking stack](32-networking-stack.md) — Socket buffers, TCP, congestion control, queueing, and netfilter.
- [GPU and DRM subsystem](33-gpu-and-drm.md) — DRM core, GEM/TTM, display pipelines, and GPU reliability.

## How to read this book

The chapters follow a bottom-up path: start with the foundations and hardware background, then move through processes, concurrency, memory, storage, and devices before reaching isolation, observability, and modern subsystems, and finally networking and graphics. Each chapter stands on its own, so you can also jump directly to a topic of interest and use the cross-references to fill in context.

## Conceptual spine

[The conceptual spine](01-architecture-overview.md#116-the-conceptual-spine) — the eight operating-system invariants the book assumes, with the one chapter that owns each and the chapters that consume it.

## Validation

Run the whole-book validator from the book directory:

```
python tools/validate.py --all
```

Without a kernel tree the validator performs the structural checks only and prints `source=skipped`. To include the source checks — every cited kernel path and symbol is looked up in a Linux 7.4 tree, and explicit "`symbol` ... defined/declared at `path:line`" anchors are checked against the cited source line, with a three-line tolerance for multi-line declarations and for a kernel-doc block immediately preceding the definition — point `--kernel-root` (or the `KERNEL_ROOT` environment variable; the flag wins when both are set) at one:

```
python tools/validate.py --all --kernel-root /path/to/linux
```

Adding `--mermaid` also parses every `mermaid` fence with the real Mermaid parser in headless Chrome (requires `bun` or `node` and the optional PDF tooling's dependencies). Source checks cache the kernel symbol index inside the kernel tree, keyed by the tree path and its Makefile version; pass `--no-cache` to rescan when a tree's contents change without a version bump.

Final inventory: 34 root Markdown files (33 chapters plus this README). Total chapter word count: 382,509, measured as whitespace-separated tokens (`str.split()`), which includes Markdown syntax, table pipes, and Mermaid tokens, so it is not a prose-only count.

## Building the PDF

One-time prerequisites: Bun, Python 3 with PyMuPDF (`pip install pymupdf`), and Google Chrome (stable). Install the PDF tooling dependencies once:

```bash
cd tools/pdf
bun install
```

Then build the book from the repository root:

```bash
bun tools/pdf/build.mjs --root .
```

This writes `build/Linux Kernel Internals.pdf` (gitignored) and runs a PyMuPDF self-check on internal links, outline entries, and link-target integrity; the build reports the page count (the check only rejects an empty PDF). Mermaid diagrams are rendered to vector graphics as part of the build; if any diagram fails to render, the build aborts. To syntax-check all Mermaid fences beforehand, run `python tools/validate.py --all --mermaid` (see [Validation](#validation) for full source checks). For all build flags and troubleshooting, see [`tools/pdf/README.md`](tools/pdf/README.md), the repository-internal PDF tooling guide.

## Repository layout

- `*.md` — the book: 33 numbered chapters plus this README, which serves as the table of contents and entry point.
- `tools/` — the whole-book validator (`tools/validate.py`), manifests and fixtures, and the PDF build tooling (`tools/pdf/`).
