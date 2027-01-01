# Chapter 13: Physical memory management

This chapter follows a physical page frame from the moment firmware hands its address range to the kernel, through boot-time reservation and the buddy allocator's free lists, to the point where it is packaged as a folio and handed to a higher-level consumer. This chapter implements its own material and consumes C4 via [Chapter 15, Process address space](15-process-address-space.md) and C6 via [Chapter 12, Synchronization](12-synchronization.md).

Validated against: Linux 7.4 (x86_64)

## 13.1 The gap between address space and addressable RAM

The virtual-memory machinery described in [Chapter 2, x86-64 hardware foundations](02-x86-64-hardware-foundations.md) gives every task the illusion of a private, contiguous address space. That illusion has to be backed by something real: a finite set of physical page frames, each identified by a page frame number (PFN), each of which can be assigned to at most one owner at a time. The physical memory management subsystem is the part of the kernel that owns that finite set. It decides which frames exist, which are usable, which are reserved, which are free, and which order of which free list a particular frame currently sits on.

> **Concept anchor (C4):** At the operating-system level, virtual memory gives each address space an authoritative description of which virtual intervals are valid and what they mean; hardware translation is only a lazily repaired projection of that description, so a valid address need not yet have a present page-table entry. The kernel must therefore maintain that abstract description in software and, separately, own the finite set of physical frames that the hardware projection resolves to. The address-space side — VMAs, page tables, and the fault path that repairs a missing translation — is owned by [Chapter 15, Process address space](15-process-address-space.md). This chapter begins where that description stops: it decides which frames exist, which are usable, and which free list a particular frame sits on, so that a fault has real memory to bind to.

Three properties of real hardware make this harder than a simple bitmap would suggest. First, RAM is not uniformly accessible. On a NUMA machine a CPU reaches local memory through a shorter path than remote memory, so the allocator must know the topology of the machine before it can make a good choice. Second, RAM is not uniformly capable. Some devices can only address the lowest part of the physical address space, so the kernel partitions memory into zones and keeps a separate pool for constrained DMA. Third, physically contiguous memory is a scarce resource even when total free memory is plentiful. A request for sixteen consecutive pages can fail while thousands of individual pages are free, because those pages are scattered across the address space in fragments.

The subsystem therefore has two broad jobs that pull in different directions. It must allocate quickly, because the page allocator sits on the hot path of nearly every kernel operation, and it must allocate wisely, because a poor placement decision today creates fragmentation that forces expensive compaction or reclaim tomorrow. Most of the structures described in this chapter exist to reconcile those two goals: per-CPU caches for speed, migration types and pageblocks for placement discipline, watermarks for safety, and compaction for repair.

### 13.1.1 What the subsystem must provide

Concretely, the physical memory layer is responsible for the following services.

- **Discovery and early reservation.** Before any allocator can exist, the kernel must learn from firmware which physical ranges contain RAM and which ranges are occupied by the kernel image, the initial RAM disk, and other firmware data. This is the job of memblock, described in section 13.3.
- **A description of topology.** Each NUMA node is represented by a `struct pglist_data`, and each node contains one or more `struct zone` objects. Section 13.2 walks through both.
- **A general-purpose runtime allocator.** The buddy allocator in `mm/page_alloc.c` supplies pages of any power-of-two order from a single free page up to the architecture maximum. Section 13.4 follows both its allocation and its free path.
- **Fragmentation control.** The kernel labels groups of pages with a migration type so that movable and unmovable allocations do not interleave. The granularity of that labelling is the pageblock, covered in section 13.5.
- **A higher-level unit of ownership.** Modern kernel code usually deals in folios rather than individual pages. Section 13.6 describes `struct folio` and why it is the currency passed between the allocator, the page cache, and reclaim.
- **Contiguous reserves.** Some devices need large physically contiguous buffers that the ordinary allocator cannot reliably provide. CMA, in section 13.7, addresses that with a reserved pool that is lent back to movable allocations when idle.
- **Repair of fragmentation.** Compaction, in section 13.8, moves pages so that free space is coalesced into higher-order blocks.
- **Runtime capacity changes.** Memory hotplug, in section 13.9, allows physical memory to be added to and removed from a running system.

### 13.1.2 The layering

The layers form a funnel. memblock operates before the page allocator is initialised and is then retired. The buddy allocator is the authoritative owner of all managed pages. In front of the buddy allocator sits a per-CPU pageset (PCP) cache that satisfies the common order-0 request without taking a zone lock. Above the buddy allocator sit the slab caches described in [Chapter 14, Slab and object allocators](14-slab-and-object-allocators.md) and the folio-based users in [Chapter 15, Process address space](15-process-address-space.md) and [Chapter 19, Page cache and writeback](19-page-cache-and-writeback.md).

> **Concept anchor (C6):** At the operating-system level, concurrent contexts need ordering rules; locks, atomics, and memory barriers make shared state predictable. The kernel must therefore state which lock protects each shared structure, what each atomic operation guarantees, and where a barrier is required so that a fast path on one CPU cannot corrupt what another CPU observes. The buddy allocator is a shared structure under pressure from every CPU: `zone->lock` serialises the free lists, while the per-CPU pageset exists precisely to satisfy common order-0 requests without taking that lock. The lock and memory-ordering primitives that make those guarantees real are owned by [Chapter 12, Synchronization](12-synchronization.md); this chapter names where they are taken and why the cache is shaped around them, but does not restate their semantics.

Reclaim and swap, owned by [Chapter 16, Reclaim and swap](16-reclaim-and-swap.md), are invoked by the page allocator when watermarks are breached, but the reclaim algorithm itself is not repeated here. Likewise, memory-policy decisions about which node a task should prefer belong to [Chapter 17, NUMA and memory policy](17-numa-and-memory-policy.md); this chapter describes the node data structures those decisions operate on, not the policy. The locking primitives used by the allocator are owned by [Chapter 12, Synchronization](12-synchronization.md), and the DMA mapping layer that consumes CMA buffers is owned by [Chapter 25, IOMMU and DMA](25-iommu-and-dma.md).

> **Then and now:** The 2.6-era kernel booted with a simple bootmem allocator whose bitmap was handed to the buddy allocator at startup. The 7.4 kernel boots with memblock, which keeps arrays of memory and reserved regions, supports NUMA node assignment from the outset, and remains available for much longer during early initialisation before `memblock_discard()` releases its metadata. The conceptual split between an early allocator and a steady-state allocator is unchanged; the mechanism that implements it is not.

## 13.2 Describing physical memory: nodes, zones, and sections

### 13.2.1 NUMA nodes and `struct pglist_data`

A NUMA node is a contiguous range of physical memory whose access latency is approximately uniform from a set of CPUs. The kernel describes each node with a `struct pglist_data`, typedef'd to `pg_data_t`, defined in `include/linux/mmzone.h`. The object is large and contains fields owned by several subsystems, but the physical-memory fields are the foundation.

The array `node_zones[MAX_NR_ZONES]` holds the zones belonging to this node. The array `node_zonelists[MAX_ZONELISTS]` holds ordered lists of zone references used for fallback allocation: the first entries point at this node's zones, and later entries point at remote nodes. `nr_zones` records how many zones are actually populated. `node_start_pfn`, `node_present_pages`, and `node_spanned_pages` describe the physical extent: *spanned* counts the entire PFN range including holes, while *present* counts only frames that actually exist. On a sparse machine those two numbers can differ dramatically.

The `node_id` field is the node's numeric identity, and `NODE_DATA(nid)` is the macro that maps a node number to its `pg_data_t`. When memory hotplug or deferred page initialisation is compiled in, `node_size_lock` protects changes to the node's size fields; the macros `pgdat_resize_lock()` and `pgdat_resize_unlock()` wrap that lock without requiring callers to know which config option enabled it. The per-node kswapd and kcompactd threads are also anchored here: a `struct task_struct` pointer for each, wait queues, and the highest zone index each is allowed to operate on. The reclaim side of those threads is owned by [Chapter 16, Reclaim and swap](16-reclaim-and-swap.md); the compaction thread is described in section 13.8.

The node object also carries statistics. `vm_stat[NR_VM_NODE_STAT_ITEMS]` holds atomic per-node counters, and `per_cpu_nodestats` points at per-CPU deltas that are folded periodically to avoid cacheline contention. The `memtier` field is a `struct memory_tier __rcu *` pointer, present when `CONFIG_NUMA` is enabled, and belongs to the tiering machinery that memory policy uses; section 13.2.4 returns to it in more detail.

### 13.2.2 Zones and `enum zone_type`

A node is subdivided into zones. The enumeration `enum zone_type` in `include/linux/mmzone.h` lists them in ascending order of "expensiveness", which is also the order in which fallbacks are considered.

`ZONE_DMA` and `ZONE_DMA32` exist for peripherals that cannot address all of physical memory. On x86-64 the 64-bit address space means that most devices can use `ZONE_NORMAL`, but the lower zones remain for devices with narrower DMA masks. `ZONE_NORMAL` is the ordinary directly-mapped region and is where the great majority of allocations land. `ZONE_HIGHMEM` is compiled out on x86-64 because the direct map covers all installed RAM on this architecture. `ZONE_MOVABLE` is a logical zone carved out of the physical address range: it contains only pages that can be migrated, which makes offline attempts far more likely to succeed. `ZONE_DEVICE` exists for device-private memory that has a `struct page` but is not managed by the buddy allocator; it is described briefly in section 13.9.3.

`struct zone` in `include/linux/mmzone.h` is the runtime descriptor. Its fields fall into several groups.

**Watermarks and reserves.** `_watermark[NR_WMARK]` holds the minimum, low, and high watermarks used by allocation and reclaim decisions; `watermark_boost` temporarily raises them after allocation failures. `lowmem_reserve[MAX_NR_ZONES]` protects lower zones from being consumed by allocations that could have used a higher zone. `nr_reserved_highatomic` and `nr_free_highatomic` track the reserve of pages set aside for high-order atomic requests.

**Free lists.** `free_area[NR_PAGE_ORDERS]` is the heart of the buddy allocator: one `struct free_area` per order. `struct free_area` itself contains `free_list[MIGRATE_TYPES]`, an array of list heads indexed by migration type, and `nr_free`, the count of free blocks of that order. The zone lock, `spinlock_t lock`, primarily protects these lists. `trylock_free_pages` is a lock-free staging list for pages freed when the lock could not be taken.

**Per-CPU state.** `per_cpu_pageset` points at the array of `struct per_cpu_pages` objects, one per CPU. `pageset_high_min`, `pageset_high_max`, and `pageset_batch` are cached copies used to initialise each CPU's pageset cheaply.

**Extent and accounting.** `zone_start_pfn` is the first PFN of the zone. `spanned_pages` counts the entire range, `present_pages` counts existing frames, and `managed_pages` counts frames actually handed to the buddy allocator. The distinction matters: watermarks and thresholds are computed from `managed_pages`, whereas hotplug logic looks at the difference between `present_pages` and `managed_pages` to find unmanaged frames. When CMA is enabled, `cma_pages` records the subset reserved for contiguous allocation. `zone_pgdat` points back to the owning node, and `node` duplicates the node number when NUMA is enabled.

**Compaction caches.** `compact_cached_free_pfn` and `compact_cached_migrate_pfn[ASYNC_AND_SYNC]` remember where the two compaction scanners stopped, so a later pass need not start from the beginning of the zone. `compact_considered`, `compact_defer_shift`, and `compact_order_failed` implement deferred compaction after failures. These fields are guarded by `CONFIG_COMPACTION` or `CONFIG_CMA`.

**Statistics.** `vm_stat[NR_VM_ZONE_STAT_ITEMS]` and `vm_numa_event[NR_VM_NUMA_EVENT_ITEMS]` are the atomic zone counters; per-CPU deltas live in `per_cpu_zonestat`. Cacheline padding macros separate read-mostly, write-intensive, and statistical fields so that the hot allocator path does not share a line with fields that other CPUs mutate.

### 13.2.3 Zonelists and fallback order

Allocation does not search an arbitrary zone; it walks a zonelist. `struct zoneref` in `include/linux/mmzone.h` is a small wrapper around a zone pointer, and `struct zonelist` is an array of such references. There are typically two zonelists per node: one for ordinary fallback and one that only includes the preferred node, used when an allocation must stay local.

`build_all_zonelists()` constructs these arrays at boot and rebuilds them when memory hotplug changes the topology. The ordering rule is deliberately subtle: for a request whose `highest_zoneidx` is, say, `ZONE_NORMAL`, the list places the preferred node's `ZONE_NORMAL` first, then that node's lower zones, then the corresponding zones of increasingly distant nodes. This is why the iterator `for_each_zone_zonelist_nodemask()` in `include/linux/mmzone.h` takes both a zonelist and a nodemask: it walks the precomputed order and skips zones whose node is not allowed by the current task's cpuset or explicit nodemask. `first_zones_zonelist()` and `next_zones_zonelist()` are the building blocks used by callers that need only the first suitable zone.

### 13.2.4 Sparse memory and the virtual memmap

The kernel must map every PFN to its `struct page`. On a machine with large physical address holes, allocating one contiguous array of `struct page` objects would waste enormous amounts of memory. `CONFIG_SPARSEMEM` divides physical memory into sections, represented by `struct mem_section`, and assigns a `struct page` array to each populated section. `CONFIG_SPARSEMEM_VMEMMAP` goes further: it reserves a virtual region and maps the memmap array into it so that `pfn_to_page()` and `page_to_pfn()` become simple address arithmetic rather than a table lookup.

Both options are `def_bool y` in `mm/Kconfig` and are enabled in the reference x86-64 build, although neither appears explicitly in `arch/x86/configs/x86_64_defconfig`. That pattern — enabled through architecture selects and Kconfig defaults rather than a defconfig line — is common in this area and is why section 13.12 records both the symbol and the mechanism that turns it on. With `CONFIG_DEFERRED_STRUCT_PAGE_INIT`, initialisation of `struct page` objects on very large machines can be spread across worker threads, and `first_deferred_pfn` in `struct pglist_data` records the frontier.

The practical effect of the virtual memmap is that a PFN-to-descriptor conversion is a base-plus-offset calculation: the memmap virtual region is mapped so that entry `pfn` lands at a fixed offset from the region base. The sparse-model code hides the two-level section lookup behind `pfn_to_page()` and `page_to_pfn()`, and the helpers `section_to_usemap()` and `__pfn_to_section()` in `mm/page_alloc.c` show where the pageblock bitmap lives in this model: it is stored per section rather than per zone. `pfn_to_bitidx()` computes the index of a PFN within its section's bitmap word. That is why the `pageblock_flags` pointer in `struct zone` is compiled out under `CONFIG_SPARSEMEM`, and why section 13.5.3 describes two storage paths for the same logical bits.

**Since 7.4:** The kernel also uses the section granularity for a different optimisation. A huge folio or a device-DAX range needs a `struct page` descriptor for its head, but the descriptors for its tail frames are redundant when the folio is known to be compound. `CONFIG_VMEMMAP_OPTIMIZATION` at `mm/Kconfig:464` lets the kernel free those tail vmemmap pages while recording the compound order in the newly added `compound_page_order` field of `struct mem_section`; the helpers in `include/linux/vmemmap-optimization.h` define that section-level state, including `VMEMMAP_OPTIMIZATION_NR_STRUCT_PAGES`, the number of head descriptors that are always retained. `section_set_compound_order_range()` stamps whole sections at once, and `pfn_to_section_compound_order()` lets `pfn_to_page()` recognise an optimised tail without dereferencing its freed descriptor. `mm/sparse-vmemmap.c:754` calls `section_set_compound_order_range()` when populating a section, `mm/hugetlb_vmemmap.c:684` does so for bootmem huge pages, and `mm/mm_init.c:598` verifies that optimised descriptors stay within one zone. On x86-64 `CONFIG_VMEMMAP_OPTIMIZATION` is selected by `CONFIG_HUGETLB_PAGE_OPTIMIZE_VMEMMAP` (`fs/Kconfig:277`, `def_bool HUGETLB_PAGE`, depending on `ARCH_WANT_OPTIMIZE_HUGETLB_VMEMMAP` selected at `arch/x86/Kconfig:151` and on `SPARSEMEM_VMEMMAP`); `CONFIG_ZONE_DEVICE` selects it for device DAX when `ARCH_WANT_OPTIMIZE_DAX_VMEMMAP` is set at `arch/x86/Kconfig:150`. HugeTLB vmemmap optimization itself defaults off through `CONFIG_HUGETLB_PAGE_OPTIMIZE_VMEMMAP_DEFAULT_ON` (`fs/Kconfig:263`, `default n`) and can be enabled at boot with `hugetlb_free_vmemmap=on`. This is a section-based optimisation layered on top of the virtual memmap, not a change to the `pfn_to_page()` interface described above.

One more node-level structure deserves mention here. When NUMA is enabled, `struct pglist_data` carries a `memtier` field of type `struct memory_tier __rcu *`. Memory tiers group nodes by performance characteristics so that the allocator can prefer faster memory for hot allocations while still using slower memory as capacity. The tier hierarchy is maintained outside the allocator, but the pointer lives in the node descriptor and is updated when hotplug changes the set of online nodes. The policy that decides which tier a task should use belongs to [Chapter 17, NUMA and memory policy](17-numa-and-memory-policy.md).

### 13.2.5 The hierarchy at a glance

The following diagram shows how a node contains zones, how a zone contains free areas indexed by order and migration type, and how pageblocks sit underneath the free lists as the unit of migration-type labelling.

```mermaid
flowchart TD
    A["pg_data_t — NUMA node N"] --> B["struct zone ZONE_DMA32"]
    A --> C["struct zone ZONE_NORMAL"]
    A --> D["struct zone ZONE_MOVABLE"]
    C --> E["struct free_area order 0"]
    C --> F["struct free_area order 1"]
    C --> G["struct free_area order N"]
    E --> H["free_list MIGRATE_UNMOVABLE"]
    E --> I["free_list MIGRATE_MOVABLE"]
    E --> J["free_list MIGRATE_RECLAIMABLE"]
    E --> K["free_list MIGRATE_HIGHATOMIC"]
    C --> L["per_cpu_pages — per-CPU cache"]
    C --> M["pageblock 0 — migratetype label"]
    C --> N["pageblock 1 — migratetype label"]
    M --> O["PB_migrate bits in pageblock_flags"]
    N --> O
    A --> P["node_zonelists — fallback order"]
    P --> C
    P --> B
```

### 13.2.6 The boundary with virtual memory

Everything above is about physical frames and their descriptors. When a task faults in an address, the code that chooses a `struct page` and installs a PTE is owned by [Chapter 15, Process address space](15-process-address-space.md); the page-table walk itself is owned by [Chapter 2, x86-64 hardware foundations](02-x86-64-hardware-foundations.md). This chapter stops at the point where a physical page has been allocated and a reference to it has been returned to the caller. That boundary is worth stating explicitly because the same `struct folio` object appears on both sides of it.

### 13.2.7 From a PFN to a free list

It is useful to trace the lookup chain explicitly, because the same chain is used by the allocator, by compaction, and by the procfs diagnostic interfaces. Given a PFN, `pfn_to_page()` yields the `struct page` descriptor under the virtual memmap. From that descriptor, `page_zone()` recovers the owning `struct zone`, typically by comparing the PFN against the zone ranges stored in the node. With the zone in hand, the allocator indexes `zone->free_area[order]` and then `free_list[migratetype]` to reach the exact `struct list_head` that should supply the block. The migration type used at this point is either the type derived from the caller's GFP flags or one of the fallback types selected by the strategies in section 13.4.4.

The reverse direction matters on free. `page_to_pfn()` recovers the PFN, `get_pfnblock_migratetype()` recovers the block's type from the section bitmap, and the free path chooses between the per-CPU list and the buddy list based on the order and the current context. Every diagnostic that prints buddy information is essentially walking this chain in the other direction, reading `nr_free` from each `struct free_area` and reporting the counts. Keeping this mental model makes the rest of the chapter much easier to follow: the allocator's complexity is mostly about which list to choose, not about how to find a page once the choice is made.

## 13.3 Boot-time allocation with memblock

### 13.3.1 Why an early allocator is necessary

The buddy allocator needs `struct page` objects, zone descriptors, and a fully initialised memory model before it can hand out a single frame. Those structures themselves need memory. The kernel therefore needs a bootstrap allocator that works with nothing more than a list of physical address ranges, and that can hand out small amounts of memory long before the direct map, the page allocator, and the slab caches exist.

`mm/memblock.c` implements that allocator. Its state is a global `struct memblock`, declared in `include/linux/memblock.h`, containing three `struct memblock_type` objects: `memory`, the set of ranges firmware says are usable; `reserved`, the set of ranges already handed out; and `physmem`, the full set of physical ranges reported by firmware. Each `struct memblock_type` is an array of `struct memblock_region` entries, each with a base address, a size, a NUMA node, and a flags word. The arrays start statically allocated and are grown with `memblock_double_array()` when they fill up.

### 13.3.2 Adding, reserving, and freeing ranges

Firmware discovery calls `memblock_add()` to add a usable range and `memblock_reserve()` to mark a subrange as occupied. The distinction is important: memory can be present without being usable, and it can be usable without being free. The kernel image, the initial RAM disk, and ACPI tables are all reserved early so that later initialisation cannot overwrite them. `memblock_free()` returns a previously reserved range to the pool, and `memblock_mark_nomap()` marks a range that should be excluded from the direct map.

Allocation comes in two flavours. The `memblock_phys_alloc*()` family returns a physical address and is used for things that need a known physical location, such as page tables. The `memblock_alloc*()` family returns a virtual address by adding the kernel's direct-map offset and is used for the vast majority of early kernel data structures. Both families ultimately call a common range allocator that scans the `memory` array for a gap not covered by `reserved`, chooses a location according to the `bottom_up` field, and records the result in `reserved`.

For iteration, `for_each_mem_range()` walks merged memory and reserved ranges, which is how early code discovers what will eventually be handed to the page allocator. `memblock_phys_mem_size()` reports the total size of usable memory, while `memblock_start_of_DRAM()` and `memblock_end_of_DRAM()` bound the usable physical range. `memblock_is_memory()` answers whether a given address lies in a usable range at all.

### 13.3.3 Handing memory to the buddy allocator

Once `struct page` objects exist and zones are initialised, the page allocator is populated from memblock. For each usable range, the kernel walks the pages, skips reserved ones, and calls core initialisation routines that put each free page onto the appropriate free list. The migration type assigned at this stage is derived from whether the range is intended for movable use; this is where the `kernelcore` and `movablecore` boot parameters take effect and where `ZONE_MOVABLE` gets its page ranges.

After the handover, memblock's arrays are no longer needed on most configurations. `memblock_discard()` frees the dynamically allocated region arrays and marks the allocator as no longer resizeable. Keeping this step explicit matters because it releases a nontrivial amount of memory on large systems and because it prevents accidental late allocations from an allocator that no longer reflects reality.

## 13.4 The buddy allocator

### 13.4.1 The free-list structure

The buddy allocator keeps, for each zone, an array `free_area[NR_PAGE_ORDERS]`. Entry `n` holds blocks of `2^n` pages. Each entry has one list head per migration type, so a zone has, in effect, a two-dimensional matrix of free lists: order on one axis and migration type on the other. `nr_free` records how many blocks of that order are present across all types.

A free block is represented by its first `struct page`. The page's `lru`, `buddy_list`, or `pcp_list` field is used as the list linkage, depending on where the page currently lives, and the `private` field records the order when the page is on a buddy free list. The `PageBuddy` flag distinguishes a free page from a page whose list head is being used by an owner.

The invariant that gives the allocator its name is that the two halves of any free block of order `n` are *buddies*: their PFNs differ by exactly `2^n`, and they share a common parent of order `n+1`. The allocator can therefore merge blocks by arithmetic rather than by searching, and it can split a larger block deterministically into two smaller ones.

The bookkeeping functions deserve a closer look because they appear in both the allocation and free paths. `account_freepages()` updates the free-page counts by migration type when a block is added or removed. `__add_to_free_list()`, `add_to_free_list()`, `__del_page_from_free_list()`, `del_page_from_free_list()`, and `move_to_free_list()` in `mm/page_alloc.c` are the small primitives that manipulate the `free_list` heads and `nr_free`. They exist in variants because some callers already hold the zone lock and others must take it. `check_new_pages()` is called after a block is removed from the list to verify that the pages passed the appropriate page-initialisation and hardening checks; if they did not, the outer loop in `rmqueue_buddy()` retries rather than returning a dangerous page. When a block is successfully allocated, `zone_statistics()` charges the local-versus-remote statistics that memory policy later reads.

### 13.4.2 The allocation fast path

An allocation begins with `__alloc_pages()`, a macro wrapper around `__alloc_pages_noprof()` declared in `include/linux/gfp.h` that adds the allocation-hook instrumentation. `prepare_alloc_pages()`, defined in `mm/page_alloc.c`, translates the caller's GFP flags into an `struct alloc_context`. That structure, defined in `mm/internal.h`, contains the zonelist to search, the nodemask, a `struct zoneref` pointing at the preferred zone, the migration type, the `highest_zoneidx` that caps which zones may be used, and a `spread_dirty_pages` boolean that asks for placement within dirty limits.

`get_page_from_freelist()` at `mm/page_alloc.c:3811` is the fast path. It walks the zonelist with `for_each_zone_zonelist_nodemask()`. For each candidate zone it performs several checks in sequence: whether the zone is allowed by the task's cpuset, whether the node is within its dirty limit when the caller asked for that, whether the watermark for this allocation is satisfied, and whether the allocation must stay on the preferred node. When a zone passes, the function calls `rmqueue()` with the zone, order, allocation flags, and migration type.

`rmqueue()` at `mm/page_alloc.c:3424` is deliberately small. If the order is small enough for the per-CPU cache, it first tries `rmqueue_pcplist()`. That function produces pages from the local `struct per_cpu_pages` without touching the zone lock. When the per-CPU list is empty, `__rmqueue_pcplist()` calls `rmqueue_bulk()` to move a batch of pages from the buddy lists into the cache under the zone lock, amortising the lock cost over `batch` pages. If the PCP path cannot satisfy the request, `rmqueue()` falls through to `rmqueue_buddy()`.

`rmqueue_buddy()` takes `zone->lock` with `spin_lock_irqsave()`, or `spin_trylock_irqsave()` when the caller set `ALLOC_NOLOCK`, and calls `__rmqueue()`. An `ALLOC_HIGHATOMIC` request tries `MIGRATE_HIGHATOMIC` first. `__rmqueue()` then attempts the requested migration type, with fallback and stealing strategies described below. Once a page is obtained, the lock is released and statistics are charged.

### 13.4.3 Splitting a larger block

`__rmqueue_smallest()` at `mm/page_alloc.c:1903` implements the classic buddy search. It starts at the requested order and walks upward through `zone->free_area`, looking for a non-empty `free_list[migratetype]`. As soon as it finds one, it calls `page_del_and_expand()` to remove the block from its list and repeatedly split it, returning the surplus halves to the free lists of lower orders until a block of exactly the requested order remains. This is the step that converts a single order-4 block into one order-0 page plus three buddies at orders 0, 1, and 2.

### 13.4.4 Migration-type fallback and stealing

The free lists are partitioned by migration type to limit fragmentation, but a rigid partition would waste memory when one type is exhausted. The `fallbacks[][]` table in `mm/page_alloc.c` encodes the compromise:

```c
static int fallbacks[MIGRATE_PCPTYPES][MIGRATE_PCPTYPES - 1] = {
    [MIGRATE_UNMOVABLE]   = { MIGRATE_RECLAIMABLE, MIGRATE_MOVABLE   },
    [MIGRATE_MOVABLE]     = { MIGRATE_RECLAIMABLE, MIGRATE_UNMOVABLE },
    [MIGRATE_RECLAIMABLE] = { MIGRATE_UNMOVABLE,   MIGRATE_MOVABLE   },
};
```

`__rmqueue()` first tries the exact type. If that fails, `__rmqueue_claim()` and `__rmqueue_steal()` implement two increasingly aggressive strategies: claiming a whole pageblock of another type when the block is mostly free, and stealing individual high-order blocks from another type when no suitable pageblock exists. The `enum rmqueue_mode` value threaded through these functions records which strategy succeeded so that the pageblock's type can be updated appropriately. When `CONFIG_CMA` is enabled, `__rmqueue_cma_fallback()` allows a request to dip into `MIGRATE_CMA` lists as a last resort, but only for migration types that are allowed to use movable memory.

High-order atomic allocations are special because they cannot reclaim or sleep. The `MIGRATE_HIGHATOMIC` list is fed by `reserve_highatomic_pageblock()`, which marks a pageblock whose free pages are set aside. `rmqueue_buddy()` lets an OOM path or a non-blocking order-0 allocation consume that reserve when the alternative is immediate failure, because failing a routine allocation is worse than depleting a reserve that may never be needed.

### 13.4.5 The per-CPU pageset

`struct per_cpu_pages` in `include/linux/mmzone.h` contains `count`, `high`, `high_min`, `high_max`, `batch`, a `flags` byte, an `alloc_factor`, and an array `lists[NR_PCP_LISTS]` of list heads indexed by migration type. When `CONFIG_NUMA` is enabled it also carries an `expire` byte used to drain remote pagesets.

The `high` watermark decides when the cache is full and should be drained; `batch` decides how many pages move between the cache and the buddy lists in one operation. Both are adapted at runtime according to allocation pressure: `nr_pcp_alloc()` in `mm/page_alloc.c` clamps `high` between `high_min` and `high_max` and scales `batch` by `alloc_factor`. Keeping these values adaptive is what lets the same cache work well on a two-page allocation stream and on a bulk page-cache workload.

### 13.4.6 The free path

Freeing mirrors allocation. `free_pages()` in `mm/page_alloc.c` is the external entry point for order-based freeing; `__free_pages()` handles the case where the caller already holds a reference and knows the page is not on a list. The modern per-CPU path funnels through `free_frozen_pages()` and `__free_frozen_pages()`, which check whether the order is eligible for the PCP cache. Orders above the PCP limit go straight to `__free_pages_ok()`.

For eligible orders, `__free_frozen_pages()` calls `free_pages_prepare()` to reset state and then reads the pageblock's migration type with `get_pfnblock_migratetype()`. Types beyond `MIGRATE_PCPTYPES` are mapped onto `MIGRATE_MOVABLE`, except isolated pages, which are returned directly to the buddy lists. This is why HIGHATOMIC and CMA pages can be recycled through the movable lists: it lets the allocator reclaim them later without permanently stranding the memory. If the per-CPU lock cannot be taken, or a real-time context disallows spinning, the page is handed to the buddy allocator directly; otherwise `free_frozen_page_commit()` places it on the appropriate PCP list. Batches of folios take the parallel route through `free_unref_folios()`, which prepares every folio first and then commits them zone by zone to minimise lock operations.

`free_pages_prepare()` is the gatekeeper at the start of the free path. It verifies that the page is not already free, clears flags that are only meaningful while the page is owned, and performs the appropriate debug checks. Skipping it would allow a double free to corrupt a free list, which is why even the batched folio path prepares every entry before committing any of them.

When the PCP cache exceeds its high watermark, `free_pcppages_bulk()` drains pages back to the buddy allocator. The actual coalescing happens in `__free_one_page()` at `mm/page_alloc.c:940`. Its loop examines the buddy of the current block with `find_buddy_page_pfn()`. If the buddy is free, has the same order, and is mergeable under the pageblock rules, it is removed from its list with `__del_page_from_free_list()` and the combined block moves up one order. The loop repeats until no buddy is available or the maximum order is reached, at which point the block is inserted on the appropriate `free_list`. The `compaction_capture()` call at the top of the loop is the hook that lets compaction capture a free page for immediate use before it is merged.

### 13.4.7 Watermarks and the slow path

`zone_watermark_ok()` in `include/linux/mmzone.h` decides whether a zone has enough free pages for a request, taking into account the allocation flags and the per-zone reserves. The three watermarks have distinct meanings. The min watermark is the point below which the allocator should do almost nothing; the low watermark triggers kswapd; the high watermark is where kswapd stops. `wakeup_kswapd()` is called from `rmqueue()` when a zone has been boosted after failed allocation attempts.

If `get_page_from_freelist()` fails, `__alloc_pages_slowpath()` in `mm/page_alloc.c` takes over. It retries with progressively more aggressive flags, wakes kswapd and kcompactd, may invoke direct reclaim and direct compaction, and ultimately reaches the OOM killer if no memory can be found. Those recovery mechanisms are owned by [Chapter 16, Reclaim and swap](16-reclaim-and-swap.md); the only point to take from this chapter is that the slow path is entered only after the fast path has exhausted the zonelist, and that the flags it passes back into `get_page_from_freelist()` under `retry` allow the fast path to use reserves it previously had to protect.

### 13.4.8 How the watermarks are set

`calculate_min_free_kbytes()` in `mm/page_alloc.c` computes the system-wide minimum free memory from the total number of managed pages and the number of memory zones. `setup_per_zone_wmarks()` then distributes that value across zones, taking `lowmem_reserve` into account so that lower zones keep a protected portion. The accessor macros `min_wmark_pages()`, `low_wmark_pages()`, and `high_wmark_pages()` read the resulting values from `_watermark[NR_WMARK]`.

The three levels form a hysteresis loop. When free pages fall below the low watermark, kswapd is woken. It scans until free pages rise above the high watermark, at which point it sleeps again. The min watermark is the floor: an allocation that would drop the zone below it is either refused in the fast path or the caller is pushed into the slow path with reclaim and compaction allowed. `watermark_boost` temporarily raises the effective watermark after repeated allocation failures, reducing the chance that the same request path is retried against a zone that cannot satisfy it.

Allocation flags modify how strictly the watermarks are applied. `ALLOC_WMARK_LOW` and `ALLOC_WMARK_MIN` select which level is the threshold; `ALLOC_NO_WATERMARKS` bypasses them entirely for the small set of callers that must succeed; `ALLOC_OOM` permits the caller to dip further into reserves before invoking the killer; and `ALLOC_HIGHATOMIC` requests access to the high-atomic reserve described in section 13.4.4. `ALLOC_CPUSET` adds the cpuset check, `ALLOC_NOFRAGMENT` asks the allocator to avoid mixing pageblock types while a local zone is being searched and is cleared once the search reaches a remote zone, and `ALLOC_NOLOCK` changes the zone lock acquisition from a blocking spin to a trylock. Reading the flag set passed to `rmqueue()` is often the quickest way to understand why a particular allocation behaved differently from an apparently identical one.

### 13.4.9 Buddy allocation flowchart

The diagram below traces a single allocation from the GFP flags to a returned page, showing both the per-CPU shortcut and the buddy fallback with its migration-type strategies.

```mermaid
flowchart TD
    A["__alloc_pages(gfp, order, nid)"] --> B["prepare_alloc_pages() — build alloc_context"]
    B --> C["get_page_from_freelist() — walk zonelist"]
    C --> D{"Zone allowed by cpuset and nodemask?"}
    D -->|no| C
    D -->|yes| E{"zone_watermark_ok()?"}
    E -->|no| C
    E -->|yes| F["rmqueue()"]
    F --> G{"pcp_allowed_order(order)?"}
    G -->|yes| H["rmqueue_pcplist() — per-CPU list"]
    H --> I{"Page available?"}
    I -->|yes| Z["Return page"]
    I -->|no| J["rmqueue_buddy() — take zone->lock"]
    G -->|no| J
    J --> K{"ALLOC_HIGHATOMIC?"}
    K -->|yes| L["__rmqueue_smallest(MIGRATE_HIGHATOMIC)"]
    K -->|no| M["__rmqueue() — smallest, CMA, claim, steal"]
    L --> N{"Page found?"}
    M --> N
    N -->|yes| O["Release zone lock, charge stats"]
    O --> Z
    N -->|no| R{"OOM or NON_BLOCK?"}
    R -->|yes| S["Retry HIGHATOMIC reserve"]
    S --> O
    R -->|no| T["Return NULL"]
    T --> U["__alloc_pages_slowpath() — reclaim, compaction, OOM"]
    U --> C
```

### 13.4.10 Observability

The allocator exposes its state through `/proc/buddyinfo`, which prints the per-zone count of blocks at each order, and `/proc/zoneinfo`, which prints watermarks, statistics, and per-CPU pageset information. Tracepoints under the page-allocation and memory-management prefixes record zone lock acquisitions, allocations, and frees. These interfaces are the practical way to confirm that the structures described above behave as expected; they do not require any of the config options discussed in section 13.12 beyond the baseline allocator itself.

### 13.4.11 A worked allocation

Putting the pieces together makes the control flow concrete. Consider an order-zero, movable, sleeping allocation on a machine with two nodes. `prepare_alloc_pages()` builds an `struct alloc_context` whose zonelist starts at the local node and whose migration type is `MIGRATE_MOVABLE`. `get_page_from_freelist()` enters the zonelist loop. For the first zone it checks the cpuset, evaluates `zone_watermark_ok()` against the low watermark, and finds sufficient free memory. It calls `rmqueue()`.

Because order zero is eligible for the PCP cache, `rmqueue_pcplist()` looks at the current CPU's `lists[MIGRATE_MOVABLE]`. If the list is non-empty, a single page is popped under the PCP lock and returned; the zone lock is never touched. If the list is empty, `__rmqueue_pcplist()` calls `rmqueue_bulk()`, which takes `zone->lock` and calls `__rmqueue()` repeatedly to move a batch of pages into the cache. `__rmqueue()` tries the exact movable list first; if that list is empty it follows the `fallbacks` table to reclaimable and then unmovable, and may claim a movable pageblock from another type if the lru heuristics permit it. Each page is split out of a larger block by `__rmqueue_smallest()` and `page_del_and_expand()` if necessary. Once the batch has been cached, one page is handed to the caller.

The caller now owns a reference to the page and, in modern code, converts it to a folio with `page_folio()`. When the reference is eventually dropped, `folio_put()` decrements the count and the last put reaches `free_frozen_pages()`. That path checks the pageblock's type, places the page on the movable PCP list, and drains it back to the buddy lists later through `free_pcppages_bulk()` and `__free_one_page()`, where it may merge with its buddy and climb an order. The page has returned to exactly the structure it came from, and the accounting arrays are consistent again.

## 13.5 Pageblocks and migration types

### 13.5.1 Why pageblocks exist

If migration type were recorded per page, every page would need extra bits and the allocator would have to reason about fragmentation at page granularity. The kernel instead records a type per *pageblock*, a contiguous aligned range of `1 << pageblock_order` pages. The value of `pageblock_order` is chosen in `include/linux/pageblock-flags.h`: with variable-sized huge pages it is a runtime variable; with a fixed huge-page size it is the minimum of the huge-page order and `PAGE_BLOCK_MAX_ORDER`; with transparent huge pages it is derived from the PMD order; otherwise it is `PAGE_BLOCK_MAX_ORDER` itself. `pageblock_nr_pages` is then `1UL << pageblock_order`, and the helper macros `pageblock_start_pfn()`, `pageblock_end_pfn()`, and `pageblock_align()` round PFNs to block boundaries.

The benefit is that a pageblock is also the natural unit for compaction and isolation. When compaction decides that a block contains only movable pages, it can migrate the whole block and hand the resulting run of free pages to a single high-order allocation. When memory is about to be offlined, the same granularity is used to isolate the range.

Notice that `pageblock_order` and `MAX_PAGE_ORDER` are not the same thing. `MAX_PAGE_ORDER` bounds what the buddy allocator can represent; `pageblock_order` bounds the unit of migration policy. The kernel guarantees the former is at least the latter with a compile-time check near the top of `include/linux/mmzone.h`. On a system with transparent huge pages enabled, the two are often close, because the allocator wants a pageblock large enough to contain one huge page. On a system with no large-page feature at all, `pageblock_order` collapses to `PAGE_BLOCK_MAX_ORDER` and pageblocks become relatively small. This is why the same source code can serve machines with very different fragmentation characteristics.

The alignment macros are not cosmetic. `pageblock_aligned(pfn)` tests whether a PFN sits on a boundary, and callers use it to skip partial blocks at the start and end of a zone. `pageblock_start_pfn()` and `pageblock_end_pfn()` round outward, ensuring that an isolated or labelled range covers whole blocks. Attempting to change the migration type of an unaligned subrange would leave two labels attached to the same bitmap word and would break the invariant that every page in a block shares a type.

### 13.5.2 The migration types

`enum migratetype` is defined in `include/linux/mmzone.h`. The first four entries are the general-purpose types. `MIGRATE_UNMOVABLE` is for kernel allocations that cannot be moved, such as slab caches and page tables. `MIGRATE_MOVABLE` is for pages that can be relocated by migration, notably anonymous and page-cache folios. `MIGRATE_RECLAIMABLE` is for pages that can be discarded rather than moved. `MIGRATE_PCPTYPES` marks the end of the types tracked on per-CPU lists, and `MIGRATE_HIGHATOMIC` aliases that value, so it is the first type that never appears on a PCP list.

`MIGRATE_CMA` is compiled in only under `CONFIG_CMA` and labels the pageblocks of a contiguous reserved area. Its defining rule is that only movable allocations may be served from it and that the allocator never silently changes the type of such a pageblock. `MIGRATE_ISOLATE` is compiled in under `CONFIG_MEMORY_ISOLATION` (`bool` with no default at `mm/Kconfig:495`; not set in the reference build because its only selectors, `CONFIG_MEMORY_HOTPLUG` at `mm/Kconfig:511` and `CONFIG_CMA` at `mm/Kconfig:1055`, are not set) and marks blocks that must not be allocated from, typically because they are being offlined or migrated. `MIGRATE_TYPES` terminates the enumeration and sizes the `free_list` arrays.

The helper `is_migrate_movable()` treats both `MIGRATE_MOVABLE` and `MIGRATE_CMA` as movable, which is what allows CMA memory to be lent to ordinary movable allocations. The `migratetype_names[]` array in `mm/page_alloc.c` gives each type the string printed by the procfs interfaces.

`gfp_migratetype()` in `mm/page_alloc.c` maps a GFP mask onto one of the types. The dominant rule is that `__GFP_MOVABLE` selects `MIGRATE_MOVABLE`, `__GFP_RECLAIMABLE` selects `MIGRATE_RECLAIMABLE`, and everything else is unmovable. Compaction and CMA both consult this mapping before deciding whether a pageblock is a viable target.

### 13.5.3 Where the labels are stored

The storage depends on the memory model. Without sparse memory, `struct zone` carries a `pageblock_flags` bitmap pointer. With `CONFIG_SPARSEMEM`, which is the x86-64 reference case, the bitmap lives in `struct mem_section`. `mm/page_alloc.c` provides `get_pageblock_bitmap()` to locate the word for a given page, and `include/linux/pageblock-flags.h` defines the bit layout.

`enum pageblock_bits` allocates three low bits, `PB_migrate_0` through `PB_migrate_2`, to the migration type; `PAGEBLOCK_MIGRATETYPE_MASK` covers them. `PB_compact_skip` records that compaction recently failed on the block and should skip it for a while. Under the same not-set `CONFIG_MEMORY_ISOLATION`, `PB_migrate_isolate` is a separate bit so that isolation does not destroy the underlying type. The accessor functions `get_pfnblock_migratetype()`, `set_pfnblock_migratetype()`, and the lower-level bit helpers are implemented in `mm/page_alloc.c`; `get_pageblock_skip()`, `set_pageblock_skip()`, and `clear_pageblock_skip()` are macros in the header when compaction is enabled and no-ops otherwise.

The distinction between a page's flag bits and a pageblock's bits is worth emphasising. A page can be `PageBuddy`, `PageOffline`, or `PageHWPoison`; those are per-page flags in the page's flags word. A migration type is a property of an aligned group of pages stored off to the side. Confusing the two leads to incorrect reasoning about why a particular free list was selected.

`get_pageblock_bitmap()` returns the `unsigned long *` word array for a given PFN, choosing between `section_to_usemap()` under sparse memory and `page_zone(page)->pageblock_flags` otherwise. `pfn_to_bitidx()` returns the bit position within that word. Together they implement the two accessor functions `get_pfnblock_migratetype()` and `set_pfnblock_migratetype()`, which mask with `PAGEBLOCK_MIGRATETYPE_MASK` and update only the three migration bits. The isolation bit, when present, is deliberately separate so that a range being offlined can be made unallocatable without losing the knowledge that its pages are movable.

### 13.5.4 Interaction with free-list merging

The pageblock label constrains buddy merging. In `__free_one_page()`, once the current order reaches `pageblock_order`, the allocator reads the buddy's type with `get_pfnblock_migratetype()` and refuses to merge blocks whose types are not mutually mergeable. Without this check, a CMA pageblock or an isolated pageblock could be merged into an ordinary block, and later allocation from the merged block would violate the fragmentation guarantee. `migratetype_is_mergeable()` in `mm/page_alloc.c` encodes which types participate in such merges.

Compaction interacts with the same bits from the other direction. When a scan fails on a block, `set_pageblock_skip()` marks `PB_compact_skip` so that subsequent scans of the same zone skip it cheaply. `compaction_restarting()` in `mm/compaction.c` decides when enough time or enough allocations have passed to clear those marks, and `__reset_isolation_suitable()` performs the clearing. This is why the `compact_cached_free_pfn` and `compact_cached_migrate_pfn` fields in `struct zone` are useful: combined with the skip bits, they ensure that repeated background compaction passes make progress across the zone instead of repeatedly examining the same unproductive pages.

## 13.6 Folios

### 13.6.1 Why folios were introduced

A `struct page` represents a single physical page frame. That was an adequate unit when most kernel code dealt with one page at a time, but it became awkward once transparent huge pages, huge pages, and large page-cache entries were common. Code had to find the compound head of a page, remember whether an operation applied to the head or a tail, and repeatedly convert between `struct page *` and a size. The folio abstraction makes the multi-page unit first-class: a `struct folio` is a head page together with the promise that the following pages are its tails.

### 13.6.2 The layout of `struct folio`

`struct folio` is defined at `include/linux/mm_types.h:404`. Its first member is a union containing a structure whose leading fields mirror `struct page`: `flags`, a union of `lru`, `mlock_count`, and `pgmap`, `mapping`, `index` or `share`, `private` or `swap`, `_mapcount`, `_refcount`, and optionally `memcg_data` and `virtual`. The union also contains a whole `struct page`, which is the transitional trick that lets a `struct folio *` and a `struct page *` point at the same object.

The second part of the structure holds folio-specific state: `_flags_1`, `_head_1`, `_large_mapcount`, `_nr_pages_mapped`, `_entire_mapcount`, `_pincount`, the `_mm_id_mapcount` and `_mm_id` arrays used by large folio mapcount tracking, `_mapcount_1`, and `_refcount_1`. On x86-64, which is 64-bit, the additional mapcount and pin-count fields are present. These fields are what make it possible to track how many times a large folio is mapped without forcing every consumer to walk every tail page.

The distinction between `_refcount` and `_mapcount` is fundamental and is easy to miss when reading the code for the first time. The reference count tracks how many owners hold the folio: a page-cache entry, a mapped page table, a slab cache, or a transient operation in progress. The mapcount tracks how many page-table entries point at it. A folio can have a reference count of two and a mapcount of one, or a mapcount of zero and a reference count of one from the page cache alone. `_entire_mapcount` and `_large_mapcount` aggregate the mapping information across a large folio, while `_pincount` records long-term pins that prevent migration. `folio_test_large()` answers the simple question of whether the order is greater than zero, and callers use it to decide whether tail-page handling is needed at all.

`page_folio()` converts a page pointer to its folio by clearing the compound-head bits, and `folio_page()` recovers a particular tail. `folio_order()` returns the log2 size, `folio_nr_pages()` returns the number of pages, and `folio_size()` returns the byte size. `folio_pfn()` returns the PFN of the head. Together these replace the older pattern of inspecting `compound_order()` and `compound_nr()` on an arbitrary page.

### 13.6.3 Folio lifecycle and the allocator

A folio owns references to all of its pages through a single `_refcount`. `folio_get()` and `folio_put()` adjust that count, and the put path ultimately returns the folio to the page allocator. When the folio is a single page, the put path reaches `free_frozen_pages()` through the per-CPU cache; when it is large, it reaches `__free_pages_ok()` directly. `struct folio_batch` is an array of folio pointers with a count, used by batched operations such as `free_unref_folios()` and by the page-cache paths in [Chapter 19, Page cache and writeback](19-page-cache-and-writeback.md).

The allocator itself still works in terms of pages and orders. A large folio is created by allocating a high-order block with `__alloc_pages()` and then initialising the compound-page state on the head. Conversely, splitting a folio returns its tail pages individually. The important consequence for this chapter is that the buddy allocator's order and a folio's order are the same number expressed in different vocabularies: order `n` means `2^n` pages in both cases.

`struct folio_batch` deserves a note because it explains why the free path has a batched variant at all. A workload such as page-cache truncation or mass unmapping can release hundreds of folios in a single operation. Freeing them one at a time would take the per-CPU lock and possibly the zone lock hundreds of times. `free_unref_folios()` calls `free_pages_prepare()` on every entry first, then groups the survivors by zone and commits each group under one lock acquisition. The result is the same set of free lists as the single-page path, reached with far fewer atomic operations. This is a recurring pattern in the memory layer: batch where possible, but never let a batching optimisation change which list a page ends up on.

### 13.6.4 Who consumes folios

The folio is the canonical unit passed between subsystems. Slab uses folios to obtain backing pages, as described in [Chapter 14, Slab and object allocators](14-slab-and-object-allocators.md). Fault handling and anonymous memory use folios throughout [Chapter 15, Process address space](15-process-address-space.md). The page cache stores folios in its xarrays, covered in [Chapter 19, Page cache and writeback](19-page-cache-and-writeback.md), and reclaim scans folios rather than pages, covered in [Chapter 16, Reclaim and swap](16-reclaim-and-swap.md). This chapter therefore defines the terminology but does not repeat those mechanisms.

> **Then and now:** In the 2.6-era code, almost every interface took a `struct page *` and callers manually resolved compound heads before doing anything with a huge page. The 7.4 kernel makes `struct folio` the primary interface for these operations and keeps the union with `struct page` as a migration aid. New code should speak in folios; the page-based interfaces remain for historical callers and for the allocator's internal order arithmetic.

## 13.7 Contiguous memory areas

### 13.7.1 The problem CMA solves

A camera, a video decoder, or a network accelerator may need a multi-megabyte buffer that is physically contiguous from the device's point of view. Reserving such a buffer permanently wastes it for most of the system's uptime. CMA reserves a physical range at boot but marks its pageblocks `MIGRATE_CMA`, allowing ordinary movable allocations to use the memory when the device is idle. When the device needs the buffer, the pages are migrated out, and the contiguous range is handed to the device.

### 13.7.2 The `struct cma` descriptor

`struct cma` is defined in `mm/cma.h`, not in the public `include/linux/cma.h`, because its internals are not meant for general use. The global array `cma_areas[MAX_CMA_AREAS]` in `mm/cma.c` holds all areas. Each descriptor contains `count`, the total number of pages, `available_count`, `order_per_bit` describing how many pages one bitmap bit represents, `lock` and `alloc_mutex`, a `name`, `nranges`, and an array `ranges[CMA_MAX_RANGES]` of `struct cma_memrange` objects holding the PFN and bitmap. Under debug configurations it also holds a list head and an additional lock; under sysfs support it holds counters for successful and failed allocations and released pages.

### 13.7.3 Reservation and initialisation

`cma_declare_contiguous_nid()` in `mm/cma.c` is the main reservation entry point. It accepts a base address, a size, an alignment, a limit, a node, and flags, and either places the area at a fixed address or finds a suitable one. `cma_init_reserved_mem()` registers an area that was already reserved, typically by a reserved-memory node in the device tree, without moving it. Both routes eventually participate in the `cma_init_reserved_areas()` setup pass, which initialises the bitmap and marks the corresponding pageblocks as `MIGRATE_CMA` through a helper such as `__free_pageblock_cma()`.

The ordering matters: CMA areas must be reserved while memblock is still active, before the buddy allocator takes ownership of the pages. Once the area is live, the page allocator sees `MIGRATE_CMA` pageblocks and serves only movable requests from them. `__rmqueue_cma_fallback()` exists for the narrow case where a non-movable allocation genuinely cannot find memory elsewhere and the fallback rules permit borrowing from CMA.

### 13.7.4 Allocation and release

`cma_alloc()` at `mm/cma.c:953` is the exported interface for page-based requests. It delegates to `cma_alloc_frozen()` at `mm/cma.c:928`, which constructs GFP flags and calls `__cma_alloc_frozen()` at `mm/cma.c:870`; when allocation succeeds, `cma_alloc()` calls `set_pages_refcounted()` to make the returned pages normally refcounted. A compound-order variant, `cma_alloc_frozen_compound()` at `mm/cma.c:936`, passes `__GFP_COMP` for callers that want a single high-order compound allocation. The shared `__cma_alloc_frozen()` iterates the area's ranges and calls `cma_range_alloc()` on each, emits `trace_cma_alloc_start()` and `trace_cma_alloc_finish()`, resets per-page address-sanitizer tags across the returned pages, and accounts successes and failures in vmstat and CMA sysfs. `cma_range_alloc()` searches the bitmap for a run of the requested count and alignment, then calls `alloc_contig_range()` to isolate the PFNs, migrate any occupied movable pages away, and return the range as a contiguous block. Failure codes distinguish a busy range from other errors so that the search can continue with the next range. `cma_release()` at `mm/cma.c:1023` reverses the operation: it checks that every page still has a frozen refcount of one, clears the bitmap bits, and makes the range available to movable allocations again.

The `order_per_bit` field is what makes the bitmap scalable. If it is `n`, one bit represents `2^n` pages, so an area of a given size needs proportionally fewer bits and the alignment requirement of a request is naturally expressed in the same units. `available_count` tracks how many pages are currently lendable to ordinary movable allocations, and the tracepoints emitted by `__cma_alloc_frozen()` record the requested count, the available count, the alignment, and the outcome. On configurations with the CMA sysfs interface, `nr_pages_succeeded`, `nr_pages_failed`, and `nr_pages_released` expose the same information as counters.

The important asymmetry is between allocating from CMA and releasing to it. Allocation is synchronous and can fail if a page cannot be migrated; release is effectively free because it only updates the bitmap and returns pages to the ordinary movable pools. That asymmetry is why CMA works well for devices with predictable, long-lived buffers and poorly for devices that need to change buffers constantly. The debug interface `cma_debug_show_areas()` prints the bitmap when an allocation fails, which is the first thing to inspect when a contiguous request mysteriously cannot be satisfied.

The migration step is deliberately not expanded here. It uses the same page-migration machinery that compaction uses, which is described from the reclaim and placement perspective in [Chapter 16, Reclaim and swap](16-reclaim-and-swap.md). The DMA mapping operations a device driver performs on the resulting buffer belong to [Chapter 25, IOMMU and DMA](25-iommu-and-dma.md).

### 13.7.5 Configuration state

`CONFIG_CMA` is declared in `mm/Kconfig` as a boolean with no default and is absent from `arch/x86/configs/x86_64_defconfig`. The select statements that enable it in the upstream tree sit on other architecture and specific device paths that the reference x86-64 defconfig does not select, so none of them apply here. The correct label for this chapter is therefore **not set** in the reference build: the CMA code and its `MIGRATE_CMA` enumeration value are compiled out, and the corresponding free lists do not exist. Chapter text describes the mechanism because it is part of the memory-management design, but a reader inspecting the reference kernel's running system will not see CMA areas. Further reading in `Documentation/mm/physical_memory.rst` and the reserved-memory bindings covers the device-tree side.

## 13.8 Compaction

### 13.8.1 Why compaction is needed

The buddy allocator can split a large block but cannot create one; creation requires moving allocated pages so that free pages become adjacent. Compaction performs that movement. It scans a zone with two cursors: a migration scanner moving upward and collecting movable pages, and a free scanner moving downward and collecting free space. When the two meet, the collected pages are moved into the collected free space, leaving a larger contiguous run behind.

### 13.8.2 The control structure and the main loop

`struct compact_control` in `mm/compaction.c` carries the zone, the requested order, the highest zone index, the GFP mask, the migration mode, the two scanner cursors, lists of free pages indexed by order, a list of migration pages, and the counts used for deferral decisions. `compact_zone()` at `mm/compaction.c:2562` initialises those lists, checks `compaction_suit_allocation_order()` or `compaction_suitable()` to decide whether the zone is worth compacting, and clears pageblock skip bits when compaction is restarting after a deferral.

The loop calls the isolation and migration helpers that move folios from the migration list to the free list. `compact_finished()` decides when the two scanners have met or when a suitable high-order block has been formed. On success the free pages are returned to the buddy allocator at their new orders, where they can satisfy the allocation that triggered compaction. On failure the zone's `compact_considered`, `compact_defer_shift`, and `compact_order_failed` fields are updated so that repeated futile attempts are throttled.

The `mode` field of `struct compact_control` distinguishes synchronous, asynchronous, and deferred compaction. In synchronous mode the scanner may wait for writeback and may retry a page that failed to migrate; in asynchronous mode it must never sleep and simply skips unsuitable pages. The `migratetype` field, set from `cc->gfp_mask` with `gfp_migratetype()`, limits which pageblocks are candidates: a request for movable memory is interested in movable pageblocks, while an unmovable allocation cannot use a block that is reserved for migration. `nr_migratepages` and `nr_freepages` bound how much work is done in one pass so that a direct compactor does not stall the allocating task indefinitely.

`compaction_suitable()` is the suitability test used by the slow path. It compares the number of free pages above the min watermark with the order being requested and decides whether the zone is fragmented, balanced, or simply out of memory. A zone with plenty of free memory but no high-order blocks returns a positive answer and compaction is attempted; a zone whose free memory is below the watermark returns a negative answer and the caller should reclaim or invoke the OOM killer instead. `compaction_suit_allocation_order()` refines this with the allocation's zone index and flags. The migration itself is delegated to `migrate_pages()`, the shared mechanism described in [Chapter 16, Reclaim and swap](16-reclaim-and-swap.md).

### 13.8.3 Asynchronous and direct compaction

Compaction runs in two modes. Direct compaction is invoked from the allocation slow path, runs in the allocating task's context, and may sleep. Asynchronous compaction runs in the per-node `kcompactd` thread. `wakeup_kcompactd()` in `mm/compaction.c` wakes the thread when an allocation has been delayed; `kcompactd_node_suitable()` checks whether the node has enough fragmented memory to be worth attempting; and `kcompactd_do_work()` selects a zone and calls the compacting path. `kcompactd()` itself is the thread body, started and stopped by `kcompactd_run()` and `kcompactd_stop()` when the node comes online or goes offline.

Proactive compaction is a third trigger: it works in the background without a specific allocation request, using the same scanner but a different suitability test. `CONFIG_COMPACTION` is `default y` in `mm/Kconfig` and, although absent from `arch/x86/configs/x86_64_defconfig`, is enabled in the reference build. That means compaction, its per-node thread, and the pageblock skip bits described in section 13.5.3 are all present on the reference system.

## 13.9 Memory hotplug

### 13.9.1 Purpose and model

Memory hotplug lets the kernel add physical memory to a running machine and remove it again. Removing memory is only practical if the pages in the removed range can be migrated elsewhere, which is why `ZONE_MOVABLE` and `MIGRATE_ISOLATE` matter so much here. The operation is organised around memory blocks, which are exposed in sysfs and can be individually onlined and offlined.

`CONFIG_MEMORY_HOTPLUG` is a `menuconfig` entry at `mm/Kconfig:509` with no default, and it is absent from `arch/x86/configs/x86_64_defconfig`. In the reference build it is therefore **not set**. `CONFIG_MEMORY_HOTREMOVE` at `mm/Kconfig:577` depends on memory hotplug and selects migration, and is likewise absent and **not set**. The consequences are visible in the data structures: `present_early_pages`, `span_seqlock`, and the hotplug-specific locks in `struct zone` and `struct pglist_data` are compiled out of the reference build. The mechanism is described here because it owns part of the physical-memory design, but it is not active in the reference kernel.

### 13.9.2 Adding memory

`add_memory()` in `mm/memory_hotplug.c` is the top-level entry point, taking a node number, a start address, a size, and a set of `mhp_t` flags. It validates the range and calls `add_memory_resource()`, which registers a `struct resource`, creates the memory block devices, and adds the sections to the sparse memory model. `try_online_node()` brings up a `pg_data_t` for a node that has no online memory yet; internally `__try_online_node()` allocates and initialises the node structure and calls the zone-list rebuild so that allocations can see the new node.

The `mhp_t` flags matter because different callers have different expectations. A driver-managed range, added through `add_memory_driver_managed()`, may need the kernel to avoid touching the memory before the driver is ready. Flags such as `MHP_MEMMAP_ON_MEMORY` request that the `struct page` array be stored inside the hot-added range itself rather than elsewhere in system memory, which is attractive when the amount of permanent RAM is small relative to the added capacity. `memory_block_size_bytes()` reports the granularity at which ranges are exposed to userspace; sysfs memory block devices are the interface through which an administrator onlines and offlines individual ranges.

Making the memory usable is a separate step performed by `online_pages()`, which takes a starting PFN and a page count, initialises the corresponding `struct page` objects, and onlines them into a zone. `online_pages_range()` is the lower-level routine that announces the new pages to the surrounding subsystems. The chosen online zone is controlled by a Kconfig choice; the default in the upstream tree is to leave newly added memory offline until userspace explicitly onlines it. That default is deliberate: onlining into `ZONE_MOVABLE` gives the best chance of later removal, but the administrator may have reasons to choose a different zone, and the kernel does not guess.

### 13.9.3 Removing memory

Removal is the reverse sequence with an extra isolation phase. `offline_pages()` in `mm/memory_hotplug.c` first marks the affected pageblocks with `MIGRATE_ISOLATE`, preventing further allocations from them, and then migrates away the pages that are still in use. Any page that cannot be migrated blocks the operation. Once the range is empty, the pages are removed from the buddy allocator and the sections are marked offline.

`remove_memory()` then releases the resource and removes the memory block devices; `try_remove_memory()` is the internal helper that performs the section-level work, and `offline_and_remove_memory()` is the convenience path that performs both phases in one call. `remove_memory_blocks_and_altmaps()` cleans up the device-model representation. `__remove_memory()` is the lower-level variant used when the caller has already completed the necessary isolation.

The role of `MIGRATE_ISOLATE` here is worth restating. Marking a pageblock isolated removes its free lists from ordinary allocation without changing the underlying movable or unmovable label. Migration then copies the contents of any live folios to other pages and updates the mappings that refer to them. Only when every folio has moved can the block be removed from the buddy allocator. This is the same mechanism that compaction uses to prepare a range, which is why the two features share `alloc_contig_range()` and the page-migration core. A single pinned, unmovable folio can therefore block memory removal just as it can block compaction.

`CONFIG_ZONE_DEVICE` at `mm/Kconfig:1220` depends on memory hot remove, selects `VMEMMAP_OPTIMIZATION` when `ARCH_WANT_OPTIMIZE_DAX_VMEMMAP` is set, and is also absent and **not set** in the reference build; without it the kernel cannot create device-private memory ranges of the kind used by persistent-memory and heterogeneous-memory drivers. Pages in that zone have descriptor entries produced by `pfn_to_page()` but are not on the buddy free lists, so they are managed through a `struct dev_pagemap` instead. The descriptor union in `struct page` has a dedicated layout for this case, which is one of the reasons the page structure is a union rather than a single flat record.

### 13.9.4 Interaction with deferred initialisation

`CONFIG_DEFERRED_STRUCT_PAGE_INIT` at `mm/Kconfig:1153` is a bool that depends on `SPARSEMEM`, `!NEED_PER_CPU_KM`, `64BIT`, and `!KMSAN`, with no default; it is absent from the defconfig and **not set** in the x86-64 reference build. When enabled, it allows `struct page` initialisation for newly added or very large ranges to be spread across worker threads rather than performed inline. Its dependence on sparse memory and its interaction with `node_size_lock` were noted in section 13.2.1. The combination of hotplug, deferred initialisation, and the virtual memmap is what allows very large machines to come up in bounded time.

### 13.9.5 Generic CPU cache maintenance for hotplug-like operations

Memory hotplug and device-memory lifetime changes can require flushing data from host caches outside the ordinary coherency protocol. **Since 7.4:** The kernel provides a generic registry for that purpose behind `CONFIG_GENERIC_CPU_CACHE_MAINTENANCE`, a hidden `bool` defined at `lib/Kconfig:529`. The option is selected by architectures that need it, not by `arch/x86/configs/x86_64_defconfig`, so it is NOT SET in the reference build and `lib/Makefile:132` compiles `cache_maint.o` only for configurations that select it. `CACHEMAINT_FOR_HOTPLUG` at `drivers/cache/Kconfig:36-41` depends on `GENERIC_CPU_CACHE_MAINTENANCE` and introduces drivers that flush data from all host caches for memory hotplug-like flows.

The framework in `lib/cache_maint.c` keeps a singly protected `LIST_HEAD(cache_ops_instance_list)` at `:25` and a `DECLARE_RWSEM(cache_ops_instance_list_lock)` at `:26`. A coherency driver embeds `struct cache_coherency_ops_inst` (defined at `include/linux/cache_coherency.h:27-31`, carrying `struct kref kref`, `struct list_head node`, and `const struct cache_coherency_ops *ops`) in its own device structure, typically through the `cache_coherency_ops_instance_alloc()` macro at `include/linux/cache_coherency.h:51-58` backed by `_cache_coherency_ops_instance_alloc()` at `lib/cache_maint.c:85`, which requires `ops->wbinv` and initialises the reference count. `struct cache_coherency_ops` at `include/linux/cache_coherency.h:21-25` supplies `int (*wbinv)(struct cache_coherency_ops_inst *, struct cc_inval_params *)` and an optional `int (*done)(struct cache_coherency_ops_inst *)`; `struct cc_inval_params` at `:14-17` carries a physical `addr` and `size`. Registration and unregistration use `cache_coherency_ops_instance_register()` at `lib/cache_maint.c:105` and `cache_coherency_ops_instance_unregister()` at `:114`, both under the write side of `cache_ops_instance_list_lock`, with `cache_coherency_ops_instance_put()` at `:35` releasing the kref.

Consumers call `cpu_cache_invalidate_memregion()` at `lib/cache_maint.c:121`, which delegates to `cache_invalidate_memregion()` at `:60`. That helper takes the read side of the semaphore and makes two ordered passes over `cache_ops_instance_list`: the first calls `cache_inval_one()` at `:41` to kick off each instance's `wbinv` on `struct cc_inval_params`, and the second calls `cache_inval_done_one()` at `:49` to wait for each instance's `done` callback, returning `-ENXIO` when no instance is registered. `cpu_cache_has_invalidate_memregion()` at `:133` reports whether any instance is registered, allowing callers to skip the operation on machines such as virtual machines with no coherency driver; the comment at `:9-12` notes that concurrent unregistration can race with this check, which is no worse than a region whose driver has not yet registered. Because no operations instance is compiled into the x86-64 reference build, this framework is a source-tree capability for the affected hotplug and device-memory configurations rather than a behavior of the default kernel.

## 13.10 Huge pages and their relationship to pageblocks

`CONFIG_HUGETLBFS` is explicitly `y` at line 248 of `arch/x86/configs/x86_64_defconfig`, so the reference build includes huge page support. Huge pages are not allocated from the ordinary movable free lists; they are carved out at boot or reserved at runtime and drawn from a separate pool. The connection to this chapter is twofold. First, `pageblock_order` is derived from the huge-page order when huge pages are compiled with a constant size, which means the fragmentation-control granularity tracks the largest allocation the system expects to make. Second, the `hugetlbfs_reserv.rst` document describes how reservations persist across boot and affect what the buddy allocator sees as free.

The huge-page fault path and the reservation accounting are outside this chapter's ownership; the page-table aspects belong to [Chapter 2, x86-64 hardware foundations](02-x86-64-hardware-foundations.md), and the user-visible mapping behaviour belongs to [Chapter 15, Process address space](15-process-address-space.md). What matters here is only that a huge page is a high-order folio whose backing frames were set aside before general allocation began, and that the pageblock machinery exists in part to make later high-order requests feasible.

## 13.11 Interactions with other subsystems

The table below summarises the ownership boundary. Each row names a mechanism that touches physical memory and the chapter that owns its internal behaviour.

| Consumer | What it takes from this chapter | Owning chapter |
| --- | --- | --- |
| Page-table walks and the direct map | PFNs, `pfn_to_page()`, zone layout | [Chapter 2, x86-64 hardware foundations](02-x86-64-hardware-foundations.md) |
| Slab caches | Pages and folios from the buddy allocator | [Chapter 14, Slab and object allocators](14-slab-and-object-allocators.md) |
| Fault handling and anonymous memory | Folios, migratetype placement | [Chapter 15, Process address space](15-process-address-space.md) |
| Reclaim, swap, and page migration | Watermarks, folios, pageblock labels | [Chapter 16, Reclaim and swap](16-reclaim-and-swap.md) |
| NUMA policy and memory tiers | Nodes, zonelists, node statistics | [Chapter 17, NUMA and memory policy](17-numa-and-memory-policy.md) |
| Page cache and writeback | Folios and batched folio freeing | [Chapter 19, Page cache and writeback](19-page-cache-and-writeback.md) |
| DMA mapping | CMA areas and contiguous ranges | [Chapter 25, IOMMU and DMA](25-iommu-and-dma.md) |
| Locking rules for allocator paths | `zone->lock`, per-CPU locks, seqlocks | [Chapter 12, Synchronization](12-synchronization.md) |

The direction of dependency is mostly outward: the physical-memory layer supplies pages and descriptors, and other subsystems decide what to put in them. The one significant dependency inward is that reclaim and compaction feed pages back to the buddy allocator and influence the slow path, which is why `__alloc_pages_slowpath()` calls into machinery owned elsewhere.

## 13.12 Configuration summary

The following table records every config symbol mentioned in this chapter with its exact state in the reference x86-64 build. Where the symbol is absent from `arch/x86/configs/x86_64_defconfig`, the mechanism that nevertheless enables it is named.

| Symbol | Definition site | Reference-build state | Basis |
| --- | --- | --- | --- |
| `CONFIG_NUMA` | `arch/x86/configs/x86_64_defconfig` | `=y` | Explicit defconfig line 37 |
| `CONFIG_HUGETLBFS` | `arch/x86/configs/x86_64_defconfig` | `=y` | Explicit defconfig line 248 |
| `CONFIG_SPARSEMEM` | `mm/Kconfig` | enabled | `def_bool y` at line 422; absent from defconfig |
| `CONFIG_SPARSEMEM_VMEMMAP` | `mm/Kconfig` | enabled | `def_bool y` at line 456; absent from defconfig |
| `CONFIG_COMPACTION` | `mm/Kconfig` | enabled | `default y` at line 637; absent from defconfig |
| `CONFIG_CMA` | `mm/Kconfig` | not set | bool with no default at line 1051; absent from defconfig; no x86-64 select chain |
| `CONFIG_MEMORY_HOTPLUG` | `mm/Kconfig` | not set | `menuconfig` with no default at line 509; absent from defconfig |
| `CONFIG_MEMORY_HOTREMOVE` | `mm/Kconfig` | not set | depends on `CONFIG_MEMORY_HOTPLUG`; no default at line 577; absent from defconfig |
| `CONFIG_DEFERRED_STRUCT_PAGE_INIT` | `mm/Kconfig` | not set | bool depending on `SPARSEMEM`, `!NEED_PER_CPU_KM`, `64BIT`, `!KMSAN` at `mm/Kconfig:1153-1168`; no default; absent from defconfig |
| `CONFIG_ZONE_DEVICE` | `mm/Kconfig` | not set | bool with no default at line 1220; absent from defconfig |
| `CONFIG_MEMORY_ISOLATION` | `mm/Kconfig` | not set | bool with no default at line 495; selected only by `CONFIG_MEMORY_HOTPLUG` (line 511) and `CONFIG_CMA` (line 1055), both not set; absent from defconfig |
| `CONFIG_VMEMMAP_OPTIMIZATION` | `mm/Kconfig` | enabled | selected by `CONFIG_HUGETLB_PAGE_OPTIMIZE_VMEMMAP` at `fs/Kconfig:281` (`def_bool HUGETLB_PAGE` at `fs/Kconfig:277`); `bool` at `mm/Kconfig:464`; absent from defconfig |
| `CONFIG_HUGETLB_PAGE_OPTIMIZE_VMEMMAP_DEFAULT_ON` | `fs/Kconfig` | not set | `default n` at `fs/Kconfig:263`; HugeTLB vmemmap optimization is compiled in but off until enabled via `hugetlb_free_vmemmap=on` |
| `CONFIG_GENERIC_CPU_CACHE_MAINTENANCE` | `lib/Kconfig:529` | not set | Hidden `bool` selected by architectures that need generic cache maintenance; `lib/Makefile:132` builds `cache_maint.o`; absent from defconfig, no x86-64 select chain |

Two consequences follow for a reader reproducing this chapter against the reference build. The `MIGRATE_CMA` and `MIGRATE_ISOLATE` branches of `enum migratetype` are compiled out, and with them the `PB_migrate_isolate` bit; the hotplug-specific fields in `struct zone` are absent. The code is still worth understanding because it determines how the allocator is designed, but its runtime effects cannot be observed on that build without changing the configuration.

## 13.13 Notes on change over time

> **Then and now:** The old allocator exposed a single `free_area` array per zone with no migration-type partition, so an unmovable kernel allocation and a movable user allocation could land in the same pageblock and permanently pin it. The 7.4 allocator keeps `free_list[MIGRATE_TYPES]` in every `struct free_area`, labels pageblocks through `PB_migrate_*` bits, and uses fallback and stealing rules to trade a small amount of strictness for much better memory utilisation. The buddy arithmetic is the same; the fragmentation policy around it is not.

> **Then and now:** A high-order allocation in the old kernel could only trigger reclaim. The 7.4 slow path can trigger compaction as well, and the per-node `kcompactd` thread works in the background so that fragmentation is repaired before an allocation fails. This is why `struct zone` now carries cached scanner positions and deferral counters.

## 13.14 Further reading

- `Documentation/mm/physical_memory.rst` — the kernel's overview of nodes, zones, pageblock migration types, and the memory model.
- `Documentation/mm/page_allocation.rst` — allocation flags, GFP semantics, and watermarks in more detail.
- `Documentation/mm/page_migration.rst` — the migration mechanism used by compaction, CMA, and hotplug.
- `Documentation/mm/hugetlbfs_reserv.rst` — huge-page reservation behaviour and its boot-time interaction with the allocator.
- `Documentation/core-api/memory-allocation.rst` — guidance for callers choosing allocation flags and orders.
- `Documentation/mm/page_reclaim.rst` — the reclaim side of the slow path, owned in this book by [Chapter 16, Reclaim and swap](16-reclaim-and-swap.md).
