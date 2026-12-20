Validated against: Linux 6.18.x (x86_64)

## 1.16 The conceptual spine

The conceptual spine records the eight operating-system invariants this book assumes.

| ID | Invariant | Owner chapter |
| --- | --- | --- |
| C1 | Privilege and the controlled crossing | 06-system-calls-and-entry.md |
| C2 | Address spaces and execution contexts | 04-processes-and-threads.md |
| C3 | Time-sharing the CPUs | 05-scheduling.md |
| C4 | The authoritative address-space description | 15-process-address-space.md |
| C5 | Events and deferred work | 10-interrupts-and-exceptions.md |
| C6 | Ordering under concurrency | 12-synchronization.md |
| C7 | The file abstraction and persistence | 18-virtual-filesystem.md |
| C8 | Partitioning and isolation | 26-namespaces-and-cgroups.md |

> **Concept anchor (C1):** Privilege separates user execution from kernel execution; the syscall boundary is the controlled crossing. See [Chapter 06](06-system-calls-and-entry.md) for the owner.

> **Concept owner (C1):** This chapter owns concept C1 and should be named for its owner chapter.

```mermaid
flowchart LR
    A --> B
```
