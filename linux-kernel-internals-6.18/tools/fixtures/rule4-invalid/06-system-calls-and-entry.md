# Fixture: owner chapter carrying its own concept anchor

Validated against: Linux 6.18.x (x86_64)

## 6.1 Owner with its own anchor

> **Concept anchor (C1):** Privilege separates user execution from kernel execution; the system-call boundary is the controlled crossing, and the kernel must implement it as an explicit hardware-mediated entry. This anchor points at its own chapter, [Chapter 6](06-system-calls-and-entry.md).

This chapter also links to [Chapter 10](10-interrupts-and-exceptions.md) and [Chapter 26](26-namespaces-and-cgroups.md) for the concepts it consumes.

```mermaid
flowchart LR
  A --> B
```
