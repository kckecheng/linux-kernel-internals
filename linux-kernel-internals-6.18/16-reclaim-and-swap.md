# Chapter 16: Reclaim and swap

This chapter gives a code-level account of memory reclaim and swap in Linux 6.18 on x86-64: how the kernel chooses what to evict, how the active and inactive LRU lists are maintained and scanned, how kswapd and direct reclaim drive the shrink paths, how compaction and memory demotion are handed off, how swap-in and swap readahead reconstruct anonymous pages, and how the local DAMON and memory-tier interfaces fit into the same picture. This chapter implements its own material and consumes C4 via [Chapter 15, Process address space](15-process-address-space.md).

Validated against: Linux 6.18.x (x86_64)

## 16.1 Why reclaim exists

### 16.1.1 Reservation is not residence

A virtual address space can be far larger than the physical memory behind it. [Chapter 15, Process address space](15-process-address-space.md) explained the contract: a `struct vm_area_struct` says which intervals a process may use, while page tables say which frames are currently resident. That contract is deliberately incomplete. A `mmap()` creates VMA metadata without allocating frames, a fault allocates a frame on first touch, and the frame remains resident until something explicitly takes it away. Reclaim is that "something". It is the subsystem that turns a temporary surplus of resident pages back into free memory so that future allocations can succeed.

> **Concept anchor (C4):** At the operating-system level, virtual memory gives each address space an authoritative description of which virtual intervals are valid and what they mean; hardware translation is only a lazily repaired projection of that description, so a valid address need not yet have a present page-table entry. The kernel must therefore keep the software description authoritative even as frames come and go beneath it: a `struct vm_area_struct` may permit an interval, a fault may install a present PTE, and reclaim may later remove that PTE while leaving the interval valid. This chapter lives at that seam — it turns resident pages back into free memory and writes swap entries into page-table leaves for the fault path to consume. The VMA model, page tables, and fault dispatch are owned by [Chapter 15, Process address space](15-process-address-space.md); reclaim borrows them without redefining them.

The need is not merely a consequence of overcommit. Even a workload whose total resident set fits in RAM can be defeated by *shape*: free pages may be scattered across zones, a high-order allocation may need physically contiguous blocks, or one NUMA node may be under pressure while another has slack. [Chapter 13, Physical memory management](13-physical-memory.md) describes the buddy allocator and the watermarks that define "enough free memory". The allocator does not invent memory when a watermark fails; it wakes reclaim, and reclaim either frees folios, moves them to a less contested node, or migrates them so that contiguous blocks can form. Reclaim is therefore the pressure valve between the allocator's accounting and the physical machine.

The unit of work is the folio, not the base page. A folio may cover one or many base pages, and every count in the reclaim paths is a page count obtained with `folio_nr_pages()`. This matters for accuracy: a scan target of 32 pages may be satisfied by a single large folio, and the isolation code deliberately accounts all pages in a folio rather than just one. Readers coming from older material that speaks only of "pages" should silently translate those statements into "folios and their page counts" when reading 6.18 source.

### 16.1.2 The three outcomes of pressure

When a folio is examined under pressure, there are three broad outcomes, and they are often confused.

First, the folio can be **reclaimed**: its contents are discarded if clean, or persisted if dirty, and its frame is returned to the allocator. A clean file-backed folio can simply be dropped because the file still holds the data. An anonymous folio needs a swap slot before it can be removed from the address space, because there is no file to re-read it from. A dirty file folio needs writeback; that machinery belongs to [Chapter 19, Page cache and writeback](19-page-cache-and-writeback.md), and reclaim merely requests it and waits when the rules allow.

Second, the folio can be **migrated**. Migration is not reclamation: the folio stays alive and keeps its contents, but moves to a different physical frame. Compaction uses migration to gather free pages into higher-order blocks; memory demotion uses it to move cold folios to a lower-tier node. In both cases reclaim's job is to clear space or to select candidates, and the actual movement is performed by the migration machinery described in [Chapter 13, Physical memory management](13-physical-memory.md) and [Chapter 17, NUMA and memory policy](17-numa-and-memory-policy.md).

Third, the folio can be **kept**. A referenced folio on the active list may be rotated rather than evicted; an `mlock`ed folio is unevictable; a folio under writeback may be skipped this round; a folio in a protected cgroup may be passed over. Keeping is an active decision in the code, not a failure to look. The scan loop counts these outcomes in `struct reclaim_stat` and feeds them back into cost accounting so that the next scan is better targeted.

### 16.1.3 Why there is more than one list

If all resident folios were on one queue, the kernel would have no way to distinguish "used once by a streaming reader" from "used continuously by the working set". The traditional design therefore maintains five lists per `struct lruvec`: inactive anonymous, active anonymous, inactive file, active file, and unevictable. The two-tier split is a filter. A folio is first placed on an inactive list; if it is referenced again before being scanned, it is promoted to the active list; if the active list later fails to see a reference, it is demoted back to inactive. Reclaim takes from the inactive tail, so a folio must survive one full scan pass without a reference before it is normally evicted. That single extra chance is what protects against one-off accesses.

The lists are per-memcg and per-node in general, which is why the array lives in `struct lruvec` rather than in `struct zone` alone. In the reference build memory cgroups are not enabled — `CONFIG_MEMCG` is NOT SET in `x86_64_defconfig` — so the practical object is the node's lruvec, but the source is written for the general case. Cross-refer to [Chapter 26, Namespaces and cgroups](26-namespaces-and-cgroups.md) for the controller itself; this chapter only follows the reclaim paths that consume it.

### 16.1.4 Why swap is part of reclaim

Anonymous memory has no backing file. Overcommit would be meaningless if an anonymous page could never be removed, and a large fraction of a typical process's resident set is anonymous. Swap gives those folios a backing store: a swap entry is written into the page-table leaf in place of a present PTE, and the folio's contents go to a swap device or swap file. A later fault sees the swap entry and reconstructs the folio. Both directions are part of this chapter: reclaim creates the entries, while the fault path consumes them.

`CONFIG_SWAP` is enabled in the reference build: it is `default y` at `mm/Kconfig:12-15`, depends on `MMU && BLOCK && !ARCH_NO_SWAP`, and is absent from `arch/x86/configs/x86_64_defconfig` only because the Kconfig default supplies it. When swap is compiled out, `mm/swap.h` provides inline stubs for the readahead entry points, and reclaim never chooses anonymous folios for swap-out. The important consequence for a reader is that the presence of `swap_cluster_readahead()` in the tree does not by itself mean a swap-enabled kernel; here it does, because `CONFIG_SWAP` is enabled.

### 16.1.5 What reclaim is not

Reclaim is not a garbage collector. It does not know which objects a program "needs"; it knows only recent access, dirtiness, mapping state, and policy inputs such as swappiness. It is not a placement policy: NUMA balancing and cpuset constraints are owned elsewhere. It is not a writeback policy: flusher threads decide when dirty data is written in the ordinary course, and reclaim only nudges and waits. It is not a safety net for arbitrary allocation failure; the OOM killer is the last resort when reclaim and compaction cannot make progress.

> **Then and now:** The original 2.6-era text from which this book descends described the page frame reclaim algorithm as a mostly periodic, priority-driven scan of the zone's inactive and active lists, with a central `try_to_free_pages()` loop and relatively simple heuristics for anonymous versus file pages. In Linux 6.18 the vocabulary and the machinery have both moved on: the unit is the folio, the lists belong to `struct lruvec` in `include/linux/mmzone.h:669`, the scan is shaped by `struct scan_control` in `mm/vmscan.c:75`, the node-level entry point is `shrink_node()` at `mm/vmscan.c:6073`, and reclaim is integrated with writeback throttling, workingset refault detection, memory tiers, compaction, and per-cgroup protection. The old insight — that a second chance is cheaper than a page fault — survives; the implementation has become a policy engine with several explicit handoffs instead of one loop.

### 16.1.6 A worked example: a streaming reader

Suppose a process reads a large file sequentially through a mapping, touching each folio once. The faults populate the file-backed inactive list; `folio_mark_accessed()` may promote a folio that is touched again, but a strict streaming pattern produces no second touch. The file cache grows until an allocation crosses a watermark. kswapd wakes, `balance_pgdat()` finds the affected zone, and `shrink_node()` eventually calls `shrink_lruvec()` on the node's lruvec.

`get_scan_count()` sees that anonymous pages are usable and that `may_swap` is true, but it also sees that the file list is much larger and that the file cost is low, because clean file folios are cheap to discard. It therefore allocates most of the scan budget to `LRU_INACTIVE_FILE` and a small share to `LRU_ACTIVE_FILE`. `shrink_active_list()` first examines the active tail: the streaming folios are not referenced, so they are cleared active and moved to the inactive list. `shrink_inactive_list()` then isolates from the inactive tail and calls `shrink_folio_list()`; clean folios are dropped without I/O, and the reclaimed count that function returns is accumulated by `shrink_lruvec()` at `mm/vmscan.c:5852` and credited to `sc->nr_reclaimed` at `mm/vmscan.c:5912` (`sc->nr_reclaimed += nr_reclaimed;`). The anonymous working set is barely touched because the cost model favored file reclamation.

Now change the example. The workload is a JVM with a large heap of anonymous pages and a small file cache. `sc->file_is_tiny` may become set, and `get_scan_count()` switches toward anonymous scanning. If swappiness is nonzero, clean anonymous folios can be swapped; if swap is exhausted or `may_swap` is false, the code selects `SCAN_FILE` and accepts that anonymous pages are off-limits. The outcome is not a fixed rule such as "always evict file pages"; it is a computed balance from list sizes, costs, permissions, and pressure. This is the single most useful mental model for reading the rest of the chapter.

A third variation shows why the active list matters. If the same file folios were touched repeatedly with short gaps, the active list would hold them. `shrink_active_list()` calls `folio_referenced()` and, for referenced file-backed `VM_EXEC` folios, rotates them back to active. Only after they fail to show a reference in an active scan do they move to inactive, where they receive another chance before eviction. The two passes are deliberately separated in time, so a burst of activity does not immediately expose the working set to the eviction path.

### 16.1.7 The shape of the rest of this chapter

The next section names the structures and fields that the code manipulates. The third section follows control flow from a failing allocation through wakeup, scanning, shrink, compaction, and swap-in. The fourth section states the ownership boundaries to sibling chapters. The remaining sections collect the notes, the configuration table, and the official documentation a reader should consult. Throughout, paths are kernel-relative and line numbers identify the definition or dispatch site used during validation, not a promise that the number is stable across releases. Where a line number is omitted, the surrounding function name is the stable anchor for a reader navigating the tree.

## 16.2 Key data structures

### 16.2.1 `struct lruvec` and the list taxonomy

`struct lruvec` is defined at `include/linux/mmzone.h:669` and forward-declared at `include/linux/mmzone.h:451`. Its first field is `lists[NR_LRU_LISTS]`, an array of `struct list_head`. The enumerators are defined at `include/linux/mmzone.h:316`: `LRU_INACTIVE_ANON`, `LRU_ACTIVE_ANON`, `LRU_INACTIVE_FILE`, `LRU_ACTIVE_FILE`, and `LRU_UNEVICTABLE`, followed by `NR_LRU_LISTS`. The inline helpers `is_file_lru()` and `is_active_lru()` at `include/linux/mmzone.h:337` and `:342` are the idiomatic way to classify a list index; code should not open-code comparisons.

The remaining fields explain why reclaim is not purely a queue walk. `lru_lock` serializes list manipulation and much of the per-lruvec accounting. `anon_cost` and `file_cost` record the observed expense of reclaiming each type; `get_scan_count()` uses them to tilt future scans away from an expensive type. `nonresident_age` is driven by LRU movement and feeds workingset logic. `refaults[ANON_AND_FILE]` samples the refault count at the last reclaim cycle. `flags` holds `enum lruvec_flags` bits such as `LRUVEC_CGROUP_CONGESTED` and `LRUVEC_NODE_CONGESTED`, defined at `include/linux/mmzone.h:351`; they communicate that a previous scan encountered congestion. Under `CONFIG_LRU_GEN` the structure grows `lrugen` and, with `CONFIG_LRU_GEN_WALKS_MMU`, `mm_state`; in the reference build those fields are absent because `CONFIG_LRU_GEN` is NOT SET. `zswap_lruvec_state` is present for compressed-swap accounting, and `pgdat` exists under `CONFIG_MEMCG`, which is NOT SET here.

The `struct folio` side of the contract is the `lru` link and the flags manipulated by `folio_add_lru()` at `mm/swap.c:500` and `folio_mark_accessed()` at `mm/swap.c:455`. On a reference kernel, a newly allocated anonymous or file folio enters the inactive list unless an access pattern marks it active; the active bit is the traditional promotion mechanism. `folio_add_lru()` only queues the folio into a per-CPU `folio_batch` via `folio_batch_add_and_move()` at `mm/swap.c:511`; the batch is drained only when it fills (`mm/swap.c:182-196`). The kernel-doc at `mm/swap.c:495-498` is explicit that the inactive-versus-active decision is deferred until that drain, which gives `folio_mark_accessed()` a chance to put the folio on the active list first. That batching is the reason so many reclaim functions call `lru_add_drain()` before taking `lruvec->lru_lock`: without it, a folio that a scanner believes is off-list could still be added by another CPU.

### 16.2.2 The multi-generation alternative in the source tree

`struct lru_gen_folio` is defined at `include/linux/mmzone.h:490`. Its `folios[MAX_NR_GENS][ANON_AND_FILE][MAX_NR_ZONES]` array replaces the five-list taxonomy with age buckets: `max_seq` is advanced by aging, `min_seq[ANON_AND_FILE]` by eviction, and `timestamps[]` records generation birth times. `nr_pages[]` tracks bucket sizes, while `evicted[]`, `refaulted[]`, `protected[]`, `avg_refaulted[]`, and `avg_total[]` feed cost decisions. `struct lru_gen_mm_state` at `include/linux/mmzone.h:531` holds the page-table walk cursor and a pair of Bloom filters for concurrent MMU walks.

These structures compile only under `CONFIG_LRU_GEN`, a defaultless `bool` at `mm/Kconfig:1296-1302` that is absent from `arch/x86/configs/x86_64_defconfig` and has no `select` chain reaching it. MGLRU requires `CONFIG_LRU_GEN` and is OFF in `x86_64_defconfig`; the traditional active/inactive LRU is the reference-build behavior. The real implementation of `lru_gen_shrink_node()` begins at `mm/vmscan.c:5065` inside the `#ifdef CONFIG_LRU_GEN` block opened at `mm/vmscan.c:2688`; the disabled stub that calls `BUILD_BUG()` begins at `mm/vmscan.c:5799` under the `#else /* !CONFIG_LRU_GEN */` at `mm/vmscan.c:5787`, with the `#endif` at `mm/vmscan.c:5804`. Because `CONFIG_LRU_GEN` is NOT SET in the reference build, the compiled form is the `:5799` stub, and the dispatch in `shrink_node()` at `mm/vmscan.c:6081` is guarded by `lru_gen_enabled()` and is a dead branch. When reading the source, do not infer active behavior from the existence of the real function.

### 16.2.3 `struct scan_control`

`struct scan_control` is defined at `mm/vmscan.c:75`. It is the policy context passed down through every shrink layer. `nr_to_reclaim` is the target; `nodemask` restricts nodes; `target_mem_cgroup` identifies the cgroup whose limit was hit; `anon_cost` and `file_cost` carry the lruvec costs into the scan; `proactive_swappiness` is used only with `sc_swappiness()`.

The bitfields encode permissions. `may_writepage` allows dirty file folios to be written; `may_unmap` allows mapped folios to be unmapped; `may_swap` allows anonymous folios to be swapped; `may_deactivate`, `force_deactivate`, and `skipped_deactivate` control active-list deactivation; `proactive` marks a userspace-requested reclaim; `compaction_ready` records that a zone has been pronounced suitable for compaction; `cache_trim_mode` and `file_is_tiny` describe a cache-heavy or file-poor situation; `no_demotion` forces discard rather than tier movement; `hibernation_mode` changes what may be evicted. The `memcg_low_reclaim`, `memcg_low_skipped`, and `memcg_full_walk` bits implement the protected-memory retry described in [Chapter 26, Namespaces and cgroups](26-namespaces-and-cgroups.md).

The scalar fields are equally important. `order` is the allocation order that triggered reclaim; `priority` starts at `DEF_PRIORITY` and falls as pressure persists, increasing the fraction of each list scanned; `reclaim_idx` is the highest zone index eligible for isolation; `gfp_mask` carries the caller's allocation context; `nr_scanned` and `nr_reclaimed` accumulate progress; the anonymous `nr` substructure counts dirty, unqueued dirty, congested, writeback, immediate, file-taken, and taken pages. `prepare_scan_control()` at `mm/vmscan.c:2345` refreshes these inputs at each node, and `consider_reclaim_throttle()` at `mm/vmscan.c:6222` decides whether the scanner must stall.

### 16.2.4 Workingset and reclaim statistics

`struct reclaim_stat` is defined at `include/linux/vmstat.h:17-29` and is the local result parameter of `shrink_folio_list()` at `mm/vmscan.c:1099`. Its fields are exactly `nr_dirty`, `nr_unqueued_dirty`, `nr_congested`, `nr_writeback`, `nr_immediate`, `nr_pageout`, `nr_activate[ANON_AND_FILE]`, `nr_ref_keep`, `nr_unmap_fail`, `nr_lazyfree_fail`, and `nr_demoted`. It has no `nr_reclaimed` and no `nr_deactivate`: the reclaimed total is `shrink_folio_list()`'s `unsigned int` return value, while `nr_deactivate` is a scanner local in `shrink_active_list()` at `mm/vmscan.c:2137`. Those distinctions matter: a folio that was activated is not lost, a demoted folio counts as progress for the node but not as a global eviction, and a folio under writeback may justify throttling rather than another scan.

Workingset tracking supplies the memory that lets a second scan be smarter. `workingset_eviction()` at `mm/workingset.c:381` records shadow state when a folio leaves, and `workingset_refault()` at `mm/workingset.c:534` consumes that state on return. `workingset_activation()` at `mm/workingset.c:589` records promotion. The refault value is compared with the distance since eviction: a folio that comes back quickly was wrongly evicted, and that signal feeds the cost fields in `struct lruvec`. This is why reclaim is not a blind LRU walk; it learns from its mistakes.

### 16.2.5 Swap entries, swap devices, and clusters

A `swp_entry_t` is the compact token stored in a non-present page-table entry. It encodes a type, which indexes `swap_info[]`, and an offset within that device. `struct swap_info_struct` is defined at `include/linux/swap.h:263`; important fields include `prio`, `type`, `max`, `swap_map`, `zeromap`, `cluster_info`, `free_clusters`, `full_clusters`, `nonfull_clusters[]`, `frag_clusters[]`, `pages`, `inuse_pages`, the global cluster fields for rotating media, `swap_extent_root`, `bdev`, `swap_file`, and the `lock` that protects map-scan state. The extent tree is the bridge between a logical swap offset and a physical block range; its construction is in `mm/swapfile.c`, where `add_swap_extent()` is defined at `mm/swapfile.c:2589` and `setup_swap_extents()` at `mm/swapfile.c:2656`. The call at `mm/page_io.c:151` is only a caller.

`struct swap_cluster_info` is defined at `mm/swap.h:30`. It carries `lock`, `count`, `flags`, `order`, an RCU-protected swap-table pointer, and a list link. Clusters group contiguous swap slots so allocation and readahead can amortize I/O and lock cost. `swap_cluster_lock()` at `mm/swap.h:128` and `swap_cluster_get_and_lock()` at `mm/swap.h:155` are the low-level entry points; the `swap_cluster_flags` enum distinguishes free, nonfull, fragmented, full, and discard states. The swap cache is a special address space keyed by swap entry, so a folio being read in or written out can be found by more than one faulting process. `swap_cache_get_folio()` at `mm/swap_state.c:88` is the lookup used by the swap-in path.

### 16.2.6 Memory-tier structures

`struct memory_tier` is defined at `mm/memory-tiers.c:13`. It contains `list`, `memory_types`, `adistance_start`, `dev`, and `lower_tier_mask`. Tiers are ordered by abstract distance ranges, with `MEMTIER_CHUNK_SIZE` and `MEMTIER_ADISTANCE_DRAM` defined in `include/linux/memory-tiers.h`. A `struct memory_dev_type`, defined in `include/linux/memory-tiers.h`, represents a class of memory with a given abstract distance; `struct node_memory_type_map` and `struct demotion_nodes` in `mm/memory-tiers.c` map nodes to types and describe demotion targets.

Tiers are built into the reference kernel because `mm/Makefile:99` compiles `memory-tiers.o` under `CONFIG_NUMA`, and `CONFIG_NUMA=y` appears at `arch/x86/configs/x86_64_defconfig:37`. The local interfaces are `alloc_memory_type()` at `mm/memory-tiers.c:614`, `mt_find_alloc_memory_type()` at `mm/memory-tiers.c:663`, `find_create_memory_tier()` at `mm/memory-tiers.c:197`, `set_node_memory_tier()` at `mm/memory-tiers.c:532`, and `mt_calc_adistance()` at `mm/memory-tiers.c:865`. `next_demotion_node()` at `mm/memory-tiers.c:329` and `node_get_allowed_targets()` at `mm/memory-tiers.c:302` are the functions reclaim calls when it has candidates to move. NUMA placement policy itself is [Chapter 17, NUMA and memory policy](17-numa-and-memory-policy.md).

### 16.2.7 DAMON structures in this tree

DAMON is present in the source but not in the reference kernel: `CONFIG_DAMON` is NOT SET in `x86_64_defconfig`, and `mm/Makefile:134` compiles `damon/` only under that symbol. The core structures are nevertheless worth reading because they show how access monitoring is represented. `struct damon_ctx` is defined in `include/linux/damon.h:756`; it holds `attrs`, timing counters, `kdamond`, `kdamond_lock`, the selected `ops`, `addr_unit`, `min_sz_region`, `adaptive_targets`, and `schemes`. `struct damon_target` at `include/linux/damon.h:100` identifies a monitored address space; `struct damon_region` at `include/linux/damon.h:76` holds an address range and access counters; `struct damos` at `include/linux/damon.h:516` binds `pattern`, `action`, `apply_interval_us`, `quota`, `wmarks`, `filters`, and statistics.

`struct damon_operations` at `include/linux/damon.h:615` is the abstraction boundary. Its `init`, `update`, `prepare_access_checks`, `check_accesses`, `get_scheme_score`, `apply_scheme`, `target_valid`, `cleanup_target`, and `cleanup` callbacks let the core operate over virtual or physical address spaces without embedding either. `damon_register_ops()` at `mm/damon/core.c:73` and `damon_select_ops()` at `mm/damon/core.c:100` manage that selection. Because `CONFIG_DAMON` is NOT SET, none of these objects exist at runtime in the reference build; they are described here as source-visible local interfaces, not as active behavior.

### 16.2.8 Two list structures side by side

The following diagram puts the traditional lists and the multi-generation structure in one frame. The left half is the compiled behavior of the reference build; the right half is guarded by `CONFIG_LRU_GEN`, which is NOT SET here.

```mermaid
flowchart LR
    subgraph TRAD["Traditional lruvec — ACTIVE in reference build"]
        direction TB
        LV["struct lruvec.lists[NR_LRU_LISTS]"]
        IA["NR_LRU_LISTS[0]: LRU_INACTIVE_ANON"]
        AA["NR_LRU_LISTS[1]: LRU_ACTIVE_ANON"]
        IF["NR_LRU_LISTS[2]: LRU_INACTIVE_FILE"]
        AF["NR_LRU_LISTS[3]: LRU_ACTIVE_FILE"]
        UE["NR_LRU_LISTS[4]: LRU_UNEVICTABLE"]
        LV --> IA
        LV --> AA
        LV --> IF
        LV --> AF
        LV --> UE
        IA -->|"reference on second access"| AA
        AA -->|"shrink_active_list deactivates"| IA
        IF -->|"folio_mark_accessed"| AF
        AF -->|"deactivation scan"| IF
    end
    subgraph MULTI["Multi-generation lrugen — NOT ACTIVE, CONFIG_LRU_GEN absent"]
        direction TB
        LG["struct lru_gen_folio in lruvec, compiled only with CONFIG_LRU_GEN"]
        G0["folios[MAX_NR_GENS][ANON_AND_FILE][MAX_NR_ZONES]"]
        G1["max_seq: aging increments youngest generation"]
        G2["min_seq[ANON_AND_FILE]: eviction increments oldest"]
        G3["nr_pages and refault counters per generation and tier"]
        LG --> G0
        LG --> G1
        LG --> G2
        LG --> G3
    end
    TRAD -. "reference build takes this path" .-> MULTI
```

The dotted edge is not a runtime transition. It means that the same source file contains both implementations and that the build choice decides which one is compiled and dispatched.

### 16.2.9 Zones, nodes, and watermarks as reclaim inputs

Reclaim decisions are made against `struct zone` and `struct pglist_data`, both defined in `include/linux/mmzone.h`. A zone carries `watermark[]` with entries for `WMARK_MIN`, `WMARK_LOW`, `WMARK_HIGH`, `WMARK_PROMO`, and `NR_WMARK`, plus `watermark_boost`, `compact_defer_shift`, and the per-zone vmstat array. A node carries `__lruvec` and the list of zones. The helper `min_wmark_pages()` and `high_wmark_pages()` translate the array into page counts, and `zone_watermark_ok()` at `mm/page_alloc.c:3597` checks a specific allocation against them.

The watermarks are not merely thresholds; they are a control system. `WMARK_LOW` is the point at which kswapd is awakened, `WMARK_MIN` is the reserve that ordinary allocations may not cross, and `WMARK_HIGH` is the target that kswapd tries to restore so that it does not immediately wake again. `WMARK_PROMO` participates in promotion decisions for higher-order allocations. When reclaim has been heavy, `zone->watermark_boost` raises the effective target temporarily; `balance_pgdat()` subtracts the boost when it decides whether the node is healthy again. This hysteresis is why a kswapd run often continues past the point that first triggered it.

`sc->reclaim_idx` is computed from the zonelist and determines which folios `isolate_lru_folios()` is allowed to take. A folio in a zone above the reclaim index is skipped and spliced back to the head of the list. That rule prevents low-zone reclaim from draining folios that can only satisfy higher-zone allocations. The skipped count is bounded by `SWAP_CLUSTER_MAX_SKIPPED` so that a list full of ineligible folios cannot cause a hard lockup; the comment in `isolate_lru_folios()` is explicit about this motivation.

`struct pglist_data` also carries `flags` such as `PGDAT_WRITEBACK`, which kswapd uses to coordinate with writeback, and node-level vmstat counters such as `NR_ISOLATED_ANON` and `NR_ISOLATED_FILE`. Those counters are incremented on isolation and decremented when folios return to the LRU or are freed. They are the global counterpart to the per-lruvec statistics and are what `too_many_isolated()` consults. A reader should therefore expect three levels of accounting in one reclaim pass: per-folio flags, per-lruvec costs, and per-node counters.

### 16.2.10 Batching and the path into the LRU

Folios do not normally jump straight from a fault handler onto `lruvec->lists[]`. They enter a per-CPU `struct folio_batch`, and `lru_add_drain()` flushes those batches under the appropriate lruvec lock. This design reduces lock contention on allocation-heavy workloads, but it creates a visibility window: a folio that a scanner believes is still in a batch may be added to the LRU by another CPU at any moment. That is why `shrink_active_list()`, `shrink_inactive_list()`, and the multi-generation path all begin with `lru_add_drain()` before taking the lock.

`folio_add_lru()` at `mm/swap.c:500` makes the traditional promotion rule explicit. If the folio is already marked active, it is placed on the active list; otherwise it is placed on inactive. `folio_mark_accessed()` at `mm/swap.c:455` implements the transition in the other direction: a referenced folio on the inactive list is promoted, while a referenced folio already on the active list may be rotated to the tail. Rotation matters because the active list is scanned from the tail; a rotated folio receives another full pass before it can be demoted. Under the multi-generation implementation the active bit is not the whole story, and the code branches on `lru_gen_enabled()` in `mm/swap.c`, but that branch is inactive in the reference build.

The practical consequence is that "LRU order" is approximate in two ways. Batching delays insertion, and reference-based promotion can move a folio without changing its address-space metadata. Reclaim does not pretend to have a total order by recency; it has five lists whose tails are scanned and whose heads receive promoted folios. The cost model exists partly to compensate for that approximation. When a type of folio repeatedly proves expensive to reclaim, the scanner shifts budget rather than trying to reconstruct a perfect order.

### 16.2.11 Reverse mapping: how a folio finds its PTEs

The LRU lists hold folios, not page-table entries. A folio sitting on a list has no direct pointer to the virtual addresses that reference it; that knowledge lives on the address-space side, in VMAs and page tables. Reclaim nevertheless has to ask three questions of a *mapped* folio: has any referencing PTE been accessed recently, which PTEs must be invalidated if the folio is evicted or moved, and which PTEs must receive a swap entry when an anonymous folio is written out. Reverse mapping (`rmap`) is the index that answers those questions by walking from the physical folio back to every referencing PTE. [Chapter 15, section 15.2.2](15-process-address-space.md#1522-struct-vm_area_struct-the-description-of-one-interval) names the two VMA fields that support this index; this subsection delivers the mechanism it delegates here. Without it, the `folio_referenced()` decision in section 16.3.15, the swap-entry installation in section 16.3.11, and safe unmap would all be impossible.

For anonymous and privately copy-on-write mappings, the hub is `struct anon_vma`, defined at `include/linux/rmap.h:32`. The source comment states the reason for its existence: the VMAs related by `fork()` or by a split (for example, `mprotect()`) come and go, so a folio cannot point directly at a VMA. It points instead at an `anon_vma` whose list of related VMAs can be linked and unlinked cheaply. Its `root` field identifies the root of an `anon_vma` tree, its `rwsem` allows concurrent walks and excludes modification, and its refcount protects a walk that cannot guarantee the lifetime of the VMAs it is about to traverse. The last detail matters because reclaim runs concurrently with exit and mapping changes.

`struct anon_vma_chain`, defined at `include/linux/rmap.h:83`, is the edge object in both directions. Its `vma` and `anon_vma` fields name the two ends; `same_vma` links all chains belonging to one VMA, while the `rb` interval-tree node indexes all VMAs belonging to one `anon_vma` by file offset. This is how a single copy-on-write folio can be found through the page tables of a parent and its children: each child instantiates its own `anon_vma` for new pages, and the chains keep the sharing relationship reachable from either side. A walk does not scan every VMA in the system; it descends an interval tree keyed by the folio's page offset.

File-backed folios use a different hub. There is no `anon_vma`: `folio->mapping` points at the owning `address_space`, whose `i_mmap` interval tree at `include/linux/fs.h:516` holds both shared and private mappings of that object, protected by `i_mmap_rwsem`. The VMA-side counterpart is `shared.rb`, described in Chapter 15. In both cases the interval-tree ordering is by file offset, so a folio with a known `folio_pgoff()` and `folio_nr_pages()` can locate candidate VMAs without a linear scan; the candidate set is then narrowed to actual PTEs by the per-VMA walk.

`rmap_walk()` at `mm/rmap.c:2955` is the dispatcher: a KSM folio goes to the KSM walk, an anonymous folio to `rmap_walk_anon()` at `mm/rmap.c:2824`, and everything else to `rmap_walk_file()` at `mm/rmap.c:2937`. Both walks take a `struct rmap_walk_control`, whose `rmap_one` callback does the work for each mapping, and whose optional `invalid_vma` callback filters mappings that should not count. The anonymous walk computes the folio's page-offset range, locks the `anon_vma` unless the caller already holds the relevant lock, iterates `anon_vma->rb_root` with `anon_vma_interval_tree_foreach()`, derives the virtual address with `vma_address()`, and calls `rmap_one()` for that VMA. The file walk requires the folio lock, takes the `address_space` read lock (or tries it when the caller permits a non-blocking attempt), iterates `mapping->i_mmap` with `vma_interval_tree_foreach()`, and applies the same callback. Both hold their lock only for the walk and can report contention back through the control structure instead of stalling the allocator.

`folio_referenced()` at `mm/rmap.c:968` is the consumer that matters most here. It builds a control structure with `folio_referenced_one()` as `rmap_one`, `folio_lock_anon_vma_read()` as the anonymous lock helper, `try_lock` set, and `invalid_folio_referenced_vma()` as the filter. The callback uses `page_vma_mapped_walk()` to find each PTE or PMD, clears the accessed bit, counts references, and accumulates the VMA flags. A zero count means no referenced mapping; `-1` means the walk backed off because a lock was contended, which the scanner treats differently from a genuine cold folio. The filter skips VMAs without recency and mappings from other memory cgroups when reclaim is balancing a particular cgroup. Section 16.3.15 consumes this result when it chooses between activating and evicting a mapped folio.

When eviction actually proceeds, `try_to_unmap_one()` at `mm/rmap.c:1865` visits the same PTEs, clears or changes their protection, and installs a swap entry for an anonymous folio. Once the PTE no longer references the folio, `folio_remove_rmap_ptes()` at `mm/rmap.c:1789` removes the reverse-mapping record for the page range: it delegates to `__folio_remove_rmap()` with `PGTABLE_LEVEL_PTE`, updates the mapcount and mapping flags, and requires the caller to hold the page-table lock. Ordinary unmap paths call it too — for example `mm/memory.c:1652` and `mm/mmu_gather.c:66` — because any removal of a PTE must keep the reverse map consistent. When the mapcount reaches zero, no PTE can reach the folio and reclaim may free it or leave it in the swap cache until writeout completes.

The practical lesson is that reverse mapping is not an optimization layered on top of reclaim; it is the bridge between the reclaim subsystem's physical view and the address-space subsystem's virtual view. Chapter 15 owns the VMA fields and the rule that split/merge code must preserve them. This chapter owns the folio-side walks that turn those fields into the answers reclaim needs: who references this folio, has it been used, and which page-table entries must change when it moves.

## 16.3 Control flow through named functions

### 16.3.1 From allocation pressure to reclaim

The normal entry into reclaim is an allocation that cannot be satisfied at an acceptable watermark. The page allocator checks zones, sets `sc->order` and `sc->reclaim_idx`, and calls `wakeup_kswapd()` at `mm/vmscan.c:7407` for background reclaim. `kswapd_run()` at `mm/vmscan.c:7494` creates one kernel thread per node, and `kswapd()` at `mm/vmscan.c:7326` is its body. If allocation context permits sleeping, the allocator can also call `try_to_free_pages()` at `mm/vmscan.c:6612` directly; that is direct reclaim, charged to the allocating process.

The distinction is not cosmetic. `kswapd()` may reclaim folios that are mapped and dirty, because it runs in the background and can wait; direct reclaim is constrained by the caller's GFP flags and by latency. `current_is_kswapd()` appears in several hot paths for exactly this reason. `struct scan_control` carries `gfp_mask` so that permissions such as `may_writepage` and `may_swap` can be derived from the allocation context rather than from a global constant.

### 16.3.2 Reclaim-target selection

Target selection happens at three levels: which node and zones to scan, which type of folio to favor, and which specific folios to isolate. The flowchart below summarizes the decision order followed by the source. It is a flow of *policy*, not a literal call graph; the functions named in the boxes are the real decision sites.

```mermaid
flowchart TD
    A["Allocation fails a watermark"] --> B{"Sleeping context allowed?"}
    B -->|"yes, background"| C["wakeup_kswapd schedules kswapd thread"]
    B -->|"yes, caller waits"| D["try_to_free_pages sets up struct scan_control"]
    C --> E["balance_pgdat picks zones by reclaim_idx and watermarks"]
    D --> F["do_try_to_free_pages calls shrink_zones with priority loop"]
    E --> G["kswapd_shrink_node calls shrink_node"]
    F --> G
    G --> H{"MGLRU path enabled?"}
    H -->|"no: reference build"| I["shrink_node_memcgs calls shrink_lruvec per lruvec"]
    H -->|"yes: CONFIG_LRU_GEN set"| J["lru_gen_shrink_node ages and evicts generations"]
    I --> K["get_scan_count sets nr[INACTIVE_ANON..ACTIVE_FILE]"]
    K --> L{"may_swap and anon usable?"}
    L -->|"no"| M["SCAN_FILE: skip anonymous LRUs"]
    L -->|"yes"| N["Balance anon and file using swappiness, costs, file_is_tiny, priority"]
    N --> O["shrink_active_list deactivates or rotates"]
    O --> P["shrink_inactive_list isolates and calls shrink_folio_list"]
    J --> P
    P --> Q{"Enough reclaimed?"}
    Q -->|"no"| R["Lower priority and rescan"]
    R --> K
    Q -->|"yes"| S["Return progress; consider compaction handoff"]
```

The crucial branch for this book is labeled explicitly. MGLRU requires `CONFIG_LRU_GEN`, which is NOT SET in `x86_64_defconfig`, so the branch marked "no" is the one a reference kernel executes. The branch marked "yes" is present in the source and is documented here for completeness only.

### 16.3.3 kswapd and node-level balance

`balance_pgdat()` at `mm/vmscan.c:6997` is the kswapd policy loop. It computes boost-affected watermarks, walks zones from the highest eligible index downward, and decides whether a zone needs reclaim. `pgdat_watermark_boosted()` at `mm/vmscan.c:6774` accounts for historical pressure: after a node has been reclaimed aggressively, its watermarks are temporarily raised so that the next allocation is directed to less fragmented memory. When kswapd wakes, it does not immediately scan every list; it first establishes which zones are actually below their targets.

For each eligible node state, `kswapd_shrink_node()` at `mm/vmscan.c:6924` sets `sc->nr_to_reclaim` based on high watermarks and calls `shrink_node()`. If the node has all zones above high watermarks, kswapd stops and sleeps. If reclaim made no progress, `kswapd()` may set `PGDAT_WRITEBACK` and stall, which is the mechanism by which excessive dirty folios under writeback throttle the allocating workload. This is a deliberate design choice: allowing direct reclaim to spin on dirty folios would waste CPU and starve the flusher threads that could make progress.

### 16.3.4 Direct reclaim

`try_to_free_pages()` builds a `struct zonelist` and a `struct scan_control`, sets `nr_to_reclaim` to `SWAP_CLUSTER_MAX`, and calls `do_try_to_free_pages()` at `mm/vmscan.c:6383`. That function is the priority loop. It calls `shrink_zones()` at `mm/vmscan.c:6260`, which walks the zonelist, checks watermarks with `zone_watermark_ok()`, and invokes `shrink_node()` for nodes that need work. If the target was not met and compaction is suitable, it sets `sc->compaction_ready` and gives the allocator another chance; otherwise priority is decremented, which increases the scan fraction on the next pass.

Direct reclaim is also where `pfmemalloc_reserve` and `__GFP_MEMALLOC` matter. A reclaim context is allowed to dip into reserves that ordinary allocations cannot touch, because it is working on behalf of freeing memory. The code at `mm/vmscan.c:6502` computes the reserve accordingly. This is a subtle but important correctness property: if reclaim were subject to the same reserve checks as the allocation that triggered it, many pressure events would deadlock with no progress.

### 16.3.5 `shrink_node()` and its dispatch

`shrink_node()` at `mm/vmscan.c:6073` is the node-level hub. It begins with the MGLRU check at `mm/vmscan.c:6081`: if `lru_gen_enabled()` and this is root reclaim, it clears the per-scan counters, calls `lru_gen_shrink_node()`, and returns. On the reference build `lru_gen_enabled()` is false because `CONFIG_LRU_GEN` is NOT SET, so execution continues into the traditional path.

`target_lruvec` is computed from `sc->target_mem_cgroup` and the node's `pgdat`. The `again:` label marks a retry loop around `prepare_scan_control()` and `shrink_node_memcgs()`. After each pass, `vmpressure()` reports efficiency and `flush_reclaim_state()` publishes the reclaimed-slab count. If kswapd sees `PGDAT_WRITEBACK` and too many immediate-reclaim folios, it stalls; if direct reclaim sees repeated failure, the priority loop above handles the escalation. `shrink_node_memcgs()` at `mm/vmscan.c:5994` walks the cgroup tree when `CONFIG_MEMCG` is enabled; with `CONFIG_MEMCG` NOT SET it still provides the single-root path through the lruvec. The cross-chapter owner for cgroup behavior is [Chapter 26, Namespaces and cgroups](26-namespaces-and-cgroups.md).

### 16.3.6 `shrink_lruvec()` and `get_scan_count()`

`shrink_lruvec()` at `mm/vmscan.c:5806` begins with its own MGLRU check for non-root reclaim, then calls `get_scan_count()` at `mm/vmscan.c:2556`. That function fills `nr[NR_LRU_LISTS]`, with `nr[0]` through `nr[3]` corresponding to inactive anonymous, active anonymous, inactive file, and active file. The decision sequence is readable directly from the source:

- If `!sc->may_swap` or `can_reclaim_anon_pages()` says no, the balance is `SCAN_FILE`; anonymous lists are skipped entirely.
- If cgroup reclaim is active and swappiness is zero, the balance is again `SCAN_FILE`.
- A proactive request with `SWAPPINESS_ANON_ONLY` selects `SCAN_ANON`.
- At priority zero with nonzero swappiness, near-OOM conditions select `SCAN_EQUAL` rather than continuing to balance costs.
- If `sc->file_is_tiny`, anonymous folios are forced into the scan because the file cache cannot supply enough victims.

Otherwise the function computes fractions from swappiness, the sizes of the lists, `anon_cost`, and `file_cost`, and divides the total scan budget accordingly. Each `nr[]` value is then scaled by `sc->priority`: a larger priority means a smaller fraction of the list is examined. `shrink_lruvec()` saves the original values in `targets[]` so that proportional adjustment can be applied after a partial pass. It also watches for congestion and for situations where scanning more would be futile, which is why a single node reclaim can end early even though `nr_to_reclaim` was not reached.

### 16.3.7 Isolation, active-list scanning, and inactive-list scanning

`shrink_inactive_list()` at `mm/vmscan.c:2005` is the eviction path. It first calls `too_many_isolated()` at `mm/vmscan.c:1881` and may call `reclaim_throttle()` to avoid a storm of concurrent reclaimers isolating more folios than can be processed. It drains per-CPU LRU batches, takes `lruvec->lru_lock`, and calls `isolate_lru_folios()` at `mm/vmscan.c:1738`.

`isolate_lru_folios()` walks from the tail of the chosen list. It accounts `nr_pages` for each folio, skips folios in zones above `sc->reclaim_idx`, skips mapped folios when `may_unmap` is false, takes a reference with `folio_try_get()`, and clears the LRU bit with `folio_test_clear_lru()` before moving the folio to the private list. Clearing the bit is the ownership transfer: after that point the folio is no longer visible to a concurrent scanner on the LRU. Skipped folios are spliced back to the head of the source list, which intentionally perturbs order rather than risking an endless rescan of the same ineligible tail.

Back in `shrink_inactive_list()`, the isolated folios are charged to `NR_ISOLATED_ANON` or `NR_ISOLATED_FILE` and passed to `shrink_folio_list()` at `mm/vmscan.c:1099`. That function is the per-folio decision engine: it checks pinning, mapping state, writeback, dirtiness, swap capacity, and cgroup constraints. Folios that survive are returned on the list and put back by `move_folios_to_lru()` at `mm/vmscan.c:1923`; folios that were evicted or demoted are removed. `lru_note_cost_unlock_irq()` then feeds the observed cost back into the lruvec. If every isolated folio was dirty but not queued for I/O, `wakeup_flusher_threads()` is called, because the flusher is falling behind the reclaim rate.

`shrink_active_list()` at `mm/vmscan.c:2126` is a different kind of scan. It isolates from an active list but does not try to evict directly. It calls `folio_referenced()` for each folio; a referenced file-backed `VM_EXEC` folio is rotated back to the active list so that executable code survives moderate pressure, while most other folios are cleared active, marked as workingset, and placed on the inactive list. `nr_deactivate` and `nr_activate` are returned so the caller can scale subsequent scans. The active list is therefore a protection buffer, not a faster path to reclamation.

### 16.3.8 The reclaim loop and termination

`should_continue_reclaim()` at `mm/vmscan.c:5942` decides whether another pass is worthwhile. It considers the number of pages still to reclaim, writeback congestion, and whether inactive pages were recently scanned. The loop in `do_try_to_free_pages()` lowers priority only when a pass fails, so the common case is a single scan at the starting priority. Termination is therefore adaptive: light pressure ends quickly, while sustained pressure escalates toward scanning a larger fraction of every list.

The loop also interacts with the `compaction_ready` bit. When reclaim frees enough contiguous memory, `compaction_suitable()` at `mm/compaction.c:2387` can report that the failure was fragmentation rather than shortage. Direct reclaim then returns to the allocator, which retries the high-order allocation through compaction before invoking the OOM killer. This is the handoff described next.

### 16.3.9 Compaction handoff

Compaction is enabled in the reference build: `CONFIG_COMPACTION` has `default y` at `mm/Kconfig:616-623` and is absent from the defconfig for that reason. Its source is `mm/compaction.c`, and its policy is owned by [Chapter 13, Physical memory management](13-physical-memory.md); this chapter follows only the handoff.

`compaction_suitable()` uses `fragmentation_index()` to distinguish a shortage of free memory from external fragmentation. If the fragmentation index is strongly positive and the order exceeds `PAGE_ALLOC_COSTLY_ORDER`, compaction is suppressed because the failure is not a fragmentation problem. `compaction_zonelist_suitable()` at `mm/compaction.c:2432` performs the analogous check for direct reclaim across a zonelist. `compact_zone_order()` at `mm/compaction.c:2749` prepares a `struct compact_control` and calls `compact_zone()` at `mm/compaction.c:2511`, which does the two-sided scan: one cursor finds migration candidates, another finds free pages, and `migrate_pages()` moves the former to the latter. The result codes — `COMPACT_SUCCESS`, `COMPACT_CONTINUE`, `COMPACT_PARTIAL_SKIPPED`, `COMPACT_COMPLETE`, and `COMPACT_CONTENDED` — are returned up the call chain so that direct reclaim can decide whether to retry or fall through to OOM.

The handoff from reclaim is state, not a direct call from `shrink_node()` into `compact_zone()`. Reclaim sets `sc->compaction_ready` and frees pages; the allocator then calls `wakeup_kcompactd()` at `mm/compaction.c:3135` for asynchronous compaction or enters direct compaction. `kcompactd()` at `mm/compaction.c:3165` is the per-node daemon. This separation keeps reclaim's policy about *what to evict* independent of compaction's policy about *where to move*.

### 16.3.10 Memory demotion as a reclaim outcome

A tiered system has a third option between eviction and retention: move a cold folio to slower but still usable memory. In `shrink_folio_list()`, candidates selected for demotion are collected on a local list. `demote_folio_list()` at `mm/vmscan.c:1044` asks `next_demotion_node()` for a target, builds a `struct migration_target_control` with `MR_DEMOTION` as its reason, calls `node_get_allowed_targets()`, and invokes `migrate_pages()`. `alloc_demote_folio()` at `mm/vmscan.c:1009` first tries `__GFP_THISNODE` on the target node so that hot pages are not pushed further down the hierarchy when the target is under pressure; only then does it relax the node constraint.

A successful demotion increments `stat.nr_demoted` and is counted as reclaimed progress for the node. A failed demotion leaves the folio on the list, and the code may retry eviction from the top tier in ordinary reclaim while disabling that fallback for proactive reclaim. The comment at `mm/vmscan.c:1616` explains the asymmetry: reclaiming from the top tier breaks LRU order, but forbidding it entirely would create avoidable OOMs when lower tiers are unreclaimable. That is a policy decision made in the local reclaim path, not in the NUMA policy layer.

### 16.3.11 Swap-out and the creation of swap entries

For an anonymous folio, `shrink_folio_list()` must arrange a swap slot before it can remove the mapping. It calls `pageout()` at `mm/vmscan.c:683`, which handles the dirty folio through `__swap_writepage()` in `mm/page_io.c:447` and the swap cache. The write path chooses between filesystem-backed swap files and block devices: `swap_writepage_fs()` at `mm/page_io.c:374` handles the former, while `swap_writepage_bdev_sync()` and `swap_writepage_bdev_async()` at `mm/page_io.c:410` and `mm/page_io.c:430` handle the latter. The swap entry is then installed in each referencing page-table entry by the reverse-mapping machinery, and the folio can be freed once I/O and reference counts permit. The swap cache keeps a folio identity associated with the entry so that a fault arriving during writeout finds the same object rather than starting a duplicate read.

`struct swap_info_struct` supplies the device-side state: `swap_map` counts slot users, `zeromap` records zero pages, clusters group slots, and `swap_extent_root` maps offsets to blocks. The `lock` field protects the map-scan state, while swapon/swapoff-time fields are protected by the global swap lock. `get_swap_device()` and `put_swap_device()` in `include/linux/swap.h` bracket access to a device so that a concurrent swapoff cannot invalidate it. Those lifetime rules are part of the local swap interface and are why readahead code takes a device reference before walking entries.

### 16.3.12 Swap-in through `do_swap_page()`

The fault path is owned by [Chapter 15, Process address space](15-process-address-space.md) up to the point where the leaf is recognized as a swap entry. `do_swap_page()` is defined at `mm/memory.c:4582`. It first validates the original PTE with `pte_unmap_same()` and decodes the entry with `pte_to_swp_entry()`. Migration and device-exclusive entries are distinguished from ordinary swap entries; only the latter are handled by the swap-in path described here.

The function then looks in the swap cache with `swap_cache_get_folio()`. A hit can use the folio already being read or written; a shadow value from `swap_cache_get_shadow()` is passed to `workingset_refault()` so that the refault signal is recorded. On a miss, `do_swap_page()` calls `swapin_readahead()` at `mm/memory.c:4714`. The returned folio is inserted into the swap cache, the PTE is replaced with a present entry pointing at the new frame, and fault accounting is completed. The VMA was never changed: it authorized the address, and the swap entry carried the state needed to reconstruct the page.

### 16.3.13 Readahead: cluster and VMA strategies

`swapin_readahead()` is defined at `mm/swap_state.c:816`. It obtains the VMA policy with `get_vma_policy()` and selects between two strategies based on `swap_use_vma_readahead()` at `mm/swap_state.c:361-364`, which returns `READ_ONCE(enable_vma_readahead) && !atomic_read(&nr_rotate_swap)`. `enable_vma_readahead` is initialized to `true` at `mm/swap_state.c:45`, so the default in this tree is VMA-based readahead, not cluster-based; the cluster strategy still exists and is selected when that flag is false. The choice is exposed through sysfs under `CONFIG_SYSFS`, a `bool` with `default y` at `fs/sysfs/Kconfig:2` that is absent from `arch/x86/configs/x86_64_defconfig` and is therefore enabled by Kconfig default; the read and write handlers for the `vma_ra_enabled` attribute are at `mm/swap_state.c:836` and `mm/swap_state.c:844`.

`swap_cluster_readahead()` is DEFINED at `mm/swap_state.c:622`, declared at `mm/swap.h:267`, and has an inline stub at `mm/swap.h:377` for configurations without swap. It must not be attributed to the header: the header only declares the real function or provides a stub. Its algorithm is explicitly documented in the source: read an aligned block of `1 << page_cluster` entries around the faulting offset. `swapin_nr_pages()` at `mm/swap_state.c:583` sizes the window from recent history, `start_offset` and `end_offset` align it to the cluster, offset zero is skipped because it holds the swap header, and `si->max` bounds the upper end. A `struct blk_plug` batches the I/O, `__read_swap_cache_async()` at `mm/swap_state.c:405` creates or finds each folio, and `swap_read_folio()` at `mm/page_io.c:609` queues the read. Folios other than the target are marked with `folio_set_readahead()` and counted as `SWAP_RA`. `lru_add_drain()` at the end pushes the new folios onto the LRU before the target is returned.

The VMA strategy uses `swap_vma_readahead()` at `mm/swap_state.c:730`. It records the previous fault address and a window in `vma->swap_readahead_info`, computes a window from locality and hit counts with `__swapin_nr_pages()` at `mm/swap_state.c:543`, and clamps the range to the VMA and the containing PMD. It then reads the corresponding entries, which may not be contiguous on the swap device but are likely to be needed soon in virtual address order. Both strategies converge on the same primitives: `__read_swap_cache_async()`, `swap_read_folio()`, and the swap cache.

There is a second caller worth naming. `swap_cluster_readahead()` is called from `mm/shmem.c:1725` for shmem/tmpfs swap entries, where the "fault" is a file-map lookup rather than an anonymous PTE. The same cluster primitive therefore serves both anonymous swap and shmem swap, which is why it lives in `mm/swap_state.c` rather than in the fault code. The call at `mm/swap_state.c:826` is the `swapin_readahead()` dispatch described above.

### 16.3.14 The local DAMON interface

DAMON is not enabled in the reference build: `CONFIG_DAMON` is NOT SET in `x86_64_defconfig`, and `mm/Makefile:134` gates the whole `mm/damon/` directory on that symbol. The interfaces below are therefore source-visible local APIs, not active runtime behavior. They matter because they show how 6.18 separates access monitoring from the reclaim policy described earlier.

`damon_new_ctx()` at `mm/damon/core.c:524` allocates a `struct damon_ctx`; `damon_add_target()` at `mm/damon/core.c:485` and `damon_add_scheme()` at `mm/damon/core.c:428` attach `struct damon_target` and `struct damos` objects; `damon_set_attrs()` at `mm/damon/core.c:713` sets sampling, aggregation, and update intervals. `damon_register_ops()` and `damon_select_ops()` bind a `struct damon_operations` implementation. `damon_start()` at `mm/damon/core.c:1345` launches the monitoring thread, and `damon_stop()` at `mm/damon/core.c:1400` stops it. `damon_commit_ctx()` at `mm/damon/core.c:1235` applies a user-configured context to a running one, which is the mechanism used by administrative interfaces.

The thread body is `kdamond_fn()` at `mm/damon/core.c:2590`. Each iteration waits for activation, calls `ops.prepare_access_checks()`, sleeps for `attrs.sample_interval`, calls `ops.check_accesses()`, periodically merges and splits regions, services `damon_call()` requests, and applies schemes through `kdamond_apply_schemes()` at `mm/damon/core.c:2196`. `damos_apply_scheme()` at `mm/damon/core.c:1857` is the point where a scheme's action is handed to `ops.apply_scheme()`. This is a *local* interface: it monitors and applies actions, but it does not replace the `shrink_node()` machinery. A DAMOS reclaim action would be a caller of reclaim facilities, not a rewrite of them.

If an administrative DAMON interface is named, its own option must be labeled separately; this chapter deliberately stops at the core API and does not describe the sysfs tree, whose build gate is a distinct DAMON sub-option. That boundary keeps the discussion source-accurate without asserting runtime behavior that the reference kernel cannot exhibit.

### 16.3.15 The per-folio decision inside `shrink_folio_list()`

The isolation functions decide *which* folios enter a batch; `shrink_folio_list()` at `mm/vmscan.c:1099` decides *what happens to each one*. Walking its body is the most direct way to understand why reclaim is not a simple LRU pop.

The first checks are about whether the folio may be examined at all. A folio that is pinned, under sparse-memory hotplug manipulation, or on the uneventful side of an eviction restriction is skipped and returned to the caller's list. `folio_evictable()` separates `LRU_UNEVICTABLE` folios from evictable ones; `mlock`ed folios are the common case. If the folio is mapped, the decision depends on `sc->may_unmap` and on the result of `folio_referenced()`, which consults reverse mapping and Young bits. A mapped folio that was recently referenced is typically activated rather than evicted, because unmapping and faulting it back would be expensive.

The next checks concern cleanliness and I/O state. A dirty folio can be written only if `may_writepage` is set and the caller's GFP mask permits filesystem access. `folio_test_writeback()` distinguishes a folio already queued for I/O: if it is under writeback, the scanner may skip it and count it in `stat.nr_writeback`, or wait if the allocation context allows. A folio that is dirty but not queued is counted in `stat.nr_unqueued_dirty`, which is why `shrink_inactive_list()` can wake the flusher threads after the batch. These counters are not bookkeeping decoration; they are the signals that drive throttling and the wakeup decisions described earlier.

File-backed and anonymous folios then diverge. A clean file folio can be removed from the page cache and freed directly, with a shadow value preserved by `workingset_eviction()` if a shadow index is available. A dirty one goes through `pageout()` and the writeback machinery of [Chapter 19, Page cache and writeback](19-page-cache-and-writeback.md). An anonymous folio requires swap space: the code consults swappiness, `may_swap`, and the availability of swap slots. If no slot is available, it cannot be evicted and is put back, which is why exhausting swap changes the shape of reclaim without necessarily changing the LRU lists.

The last group of checks handles races and policy. A folio in the swap cache may have another faulting process waiting for it; the code must not free an object that another path is about to use. A folio selected for demotion is moved to the demotion list instead of being freed, as described in section 16.3.10. A folio that survives all checks is reactivated or simply returned to the caller's list, and `move_folios_to_lru()` puts survivors back under the lruvec lock. The function therefore returns a structured result, not a boolean: reclaimed, activated, demoted, congested, writeback, and immediate are all separate outcomes.

This structure also explains why reclaim latency is hard to bound. A clean file folio can be dropped in a few instructions; an anonymous folio may wait for swap allocation, a dirty folio may wait for storage, and a folio under writeback may force the allocator to stall. The priority loop amortizes that variability by attempting cheap targets first at high priority and escalating only when the target is not met.

### 16.3.16 Swap-cache races and the refault signal

The swap cache exists to resolve a race that is inherent in swap-out and swap-in. Suppose reclaim has written an anonymous folio to a swap slot and is removing the PTE, while another thread faults the same address. The fault finds a swap entry and looks for a folio. Without a cache, the two paths could allocate two frames for the same slot, with one stale. With the cache, `swap_cache_get_folio()` finds the single authoritative folio, and the fault waits on its lock until the writer is done.

`__read_swap_cache_async()` at `mm/swap_state.c:405` implements the lookup-or-create protocol. It calls `swap_cache_get_folio()` first, checks that the entry is still in use with `swap_entry_swapped()`, allocates a folio with `folio_alloc_mpol()`, and marks the slot with `SWAP_HAS_CACHE` before inserting into the cache. If another context wins the race, the loop restarts and the loser uses the winner's folio. `read_swap_cache_async()` at `mm/swap_state.c:517` wraps this with device lifetime and VMA policy setup; `swap_cluster_readahead()` calls the inner form because it already has policy and device context.

The shadow value stored with a swap entry is the other half of the story. When a folio is reclaimed, `workingset_eviction()` can store a short description of its access history in the swap entry or file shadow. When the folio returns, `swap_cache_get_shadow()` retrieves it and `workingset_refault()` compares the current time with the eviction time. A quick return means the eviction was premature, so the lruvec's cost fields are adjusted. Repeated premature refaults eventually change the anon/file balance computed by `get_scan_count()`. This is how a scanner with no knowledge of application semantics can still learn that a particular type of page is too expensive to evict.

`CONFIG_SWAP` is enabled in the reference build, so these functions are the compiled forms. If it were not, `mm/swap.h` would substitute stubs that return `NULL`, and the anonymous scan branch would be disabled before any of this code ran. That is another reason to check the configuration before interpreting a source path: the same call site can be live in one build and a no-op in another.

### 16.3.17 Putting the paths together

It is useful to trace one complete pressure event from end to end. An allocation of order zero fails the low watermark. `wakeup_kswapd()` marks the node's kswapd thread, which enters `balance_pgdat()` and selects zones whose free pages are below the boost-adjusted target. For each such node, `kswapd_shrink_node()` calls `shrink_node()`. The MGLRU dispatch is false because `CONFIG_LRU_GEN` is NOT SET, so `shrink_node_memcgs()` reaches `shrink_lruvec()`.

`get_scan_count()` divides the budget across the four evictable lists. `shrink_active_list()` demotes unreferenced active folios; `shrink_inactive_list()` isolates a batch, calls `shrink_folio_list()`, and credits progress. Clean file folios are dropped; cold anonymous folios get swap slots and are written; dirty folios either go through writeback or cause a stall. Survivors return to the LRU. Costs are recorded, and `should_continue_reclaim()` ends the loop when the target is met or further scanning is futile.

If the original allocation was high-order and the failure was fragmentation, the allocator is told that compaction is ready. `compact_zone()` moves the remaining live folios into lower addresses, creating contiguous blocks; kcompactd may do the same asynchronously. If the allocation was for a page that a process later touches, and that page was swapped out, `do_swap_page()` decodes the entry, calls `swapin_readahead()`, obtains a folio through the swap cache, and installs a present PTE. The reader who has followed these four paragraphs has followed the whole chapter's control flow.

### 16.3.18 The memory-tier local interface during reclaim

The tier interface is local in a different sense: it is compiled in this build and is called directly from the reclaim path. `struct memory_tier` objects are created during `set_node_memory_tier()` at `mm/memory-tiers.c:532`, which calls `mt_calc_adistance()` and `find_create_memory_tier()` to map a node's abstract distance into a tier. `memory_tier_init()` at `mm/memory-tiers.c:896` registers the subsystem, and `memory_tier_late_init()` at `mm/memory-tiers.c:697` assigns nodes after all distance algorithms have had a chance to register. The result is a list of tiers ordered by abstract distance, with `lower_tier_mask` answering the question "where can this node demote to?".

Reclaim does not walk that list itself. It calls `next_demotion_node()` and `node_get_allowed_targets()` from `include/linux/memory-tiers.h`, and `demote_folio_list()` turns the answer into a migration. This is why the tier code is a local interface rather than a duplicate policy: it owns the topology and the distance arithmetic, while reclaim owns the decision that a particular folio is cold enough to move. NUMA placement and automatic balancing remain [Chapter 17, NUMA and memory policy](17-numa-and-memory-policy.md).

### 16.3.19 Priority, cost, and why scanning is progressive

`sc->priority` is the mechanism that converts persistent pressure into increasingly aggressive scanning. At the starting priority, each list contributes only a fraction of its entries to the scan budget. Each time a pass fails to reach `nr_to_reclaim`, `do_try_to_free_pages()` lowers the priority, which increases the fraction. At priority zero the lists are scanned in full, and `get_scan_count()` switches to `SCAN_EQUAL` when swappiness permits. The progression is deliberately gradual: light pressure should be handled by the cold tail of the inactive lists, while sustained pressure eventually reaches folios that would otherwise be retained.

The cost fields in `struct lruvec` work on a different timescale. `lru_note_cost_unlock_irq()` records the ratio of pages written out to pages scanned after each batch, and `workingset_refault()` records premature returns. Those signals persist across reclaim invocations and bias the anon/file split computed by `get_scan_count()`. Priority answers "how much of each list now"; cost answers "which list deserves more attention next time". Confusing the two leads to a common misreading: a high-priority scan is not evidence that the kernel considers anonymous pages expensive, and a cost skew is not a change in priority.

`cache_trim_mode` and `file_is_tiny` are short-lived policy states that modify the same decision. Cache trim mode recognizes that a node has easily reclaimable cold cache and avoids more aggressive measures while that cache lasts. `file_is_tiny` says the opposite: the file cache is too small to supply the needed folios, so anonymous pages must be considered even when cost balancing would favor file pages. `prepare_scan_control()` at `mm/vmscan.c:2345` refreshes these inputs at node boundaries, which is why two adjacent `shrink_node()` calls in one kswapd wakeup can make different anon/file choices.

Termination is similarly layered. `should_continue_reclaim()` can stop after one list because the remainder would be unlikely to yield folios; `do_try_to_free_pages()` can stop the whole pass because progress was sufficient; `balance_pgdat()` can stop kswapd because zone watermarks have been restored. None of these conditions is a simple comparison against `nr_to_reclaim`. The reader who follows all three will see why reclaim can return "success" without having freed exactly the requested number of pages, and why a subsequent allocation can wake kswapd again almost immediately if boost or writeback conditions still hold.

## 16.4 Interactions with other chapters

The chapter boundaries are chosen so that each mechanism has one owner.

- **Physical memory and folios.** [Chapter 13, Physical memory management](13-physical-memory.md) owns the buddy allocator, watermarks, the folio abstraction, and migration internals. Reclaim consumes `struct folio`, calls `migrate_pages()`, and reacts to watermarks; it does not define them. Compaction and demotion are described here only at the handoff.
- **Slab and object allocators.** [Chapter 14, Slab and object allocators](14-slab-and-object-allocators.md) is not the place to look for LRU objects; lruvecs are embedded in node and cgroup metadata. Slab reclaim is visible through `reclaim_state` in `struct scan_control`, but its implementation belongs to the allocator chapter.
- **Process address space.** [Chapter 15, Process address space](15-process-address-space.md) owns `struct mm_struct`, `struct vm_area_struct`, and the fault dispatch up to `do_swap_page()`. Reclaim consumes VMA vocabulary through `folio_referenced()` and reverse mapping, and it hands swap-in back to the fault path.
- **NUMA and memory policy.** [Chapter 17, NUMA and memory policy](17-numa-and-memory-policy.md) owns placement, `get_vma_policy()`, and balancing. Swap readahead calls `get_vma_policy()` and passes an interleave index, but this chapter does not derive the policy itself.
- **Page cache and writeback.** [Chapter 19, Page cache and writeback](19-page-cache-and-writeback.md) owns dirty-folio flushing, the flusher threads, and the file-backed cache. Reclaim calls `wakeup_flusher_threads()` and waits under defined conditions; it does not implement writeback.
- **Block layer.** [Chapter 20, Block layer](20-block-layer.md) owns the request and plug machinery used by `swap_read_folio()` and `__swap_writepage()`. The swap code uses `struct blk_plug` as a client and does not implement the block request path.
- **Namespaces and cgroups.** [Chapter 26, Namespaces and cgroups](26-namespaces-and-cgroups.md) owns `CONFIG_MEMCG` and the memory controller. With `CONFIG_MEMCG` NOT SET in the reference build, the cgroup branches in `shrink_node_memcgs()` reduce to the root path.
- **Tracing and observability.** [Chapter 28, Tracing and observability](28-tracing-and-observability.md) owns the infrastructure behind the `PGSCAN_*`, `PGSTEAL_*`, and compaction trace events named in this chapter.

A useful rule follows from this list: if a function changes *which* folio is evicted, it belongs here; if it changes *where a page should live* or *how data reaches storage*, it belongs to the owning chapter. The source does not always respect that rule at the file level, but the control flow does.

The dependency direction is worth stating explicitly. Reclaim is a *client* of the allocator's watermarks, writeback's flusher threads, the migration engine, the block layer's plug API, and the memory-tier topology. It is a *provider* to the allocator: the whole point of the pressure path is to return free memory to the code that called it. It is also a provider to the fault path, because swap-in depends on swap entries and swap-cache state that reclaim created. This asymmetry explains why `mm/vmscan.c` contains calls into many subsystems but almost no callbacks from them: it is an orchestrator that runs when memory is scarce, not a service that other subsystems invoke for their own purposes.

It also explains the ownership of configuration state. `CONFIG_MEMCG` is NOT SET here, so the cgroup-protection bits in `struct scan_control` are structurally present but do not affect a reference run. `CONFIG_NUMA=y` makes memory tiers real, so demotion is not merely theoretical. `CONFIG_SWAP` is enabled by default, so the anonymous side of the balance is available. `CONFIG_LRU_GEN` and `CONFIG_DAMON` are NOT SET, so the multi-generation implementation and the monitoring framework are source-visible alternatives. A reader comparing this chapter with a distribution kernel should re-evaluate all six rows rather than assuming the reference states.

Finally, the handoffs are a check against a common misreading of the source. When `shrink_folio_list()` calls `pageout()`, it is not implementing writeback; it is requesting it under a particular allocation context. When `demote_folio_list()` calls `migrate_pages()`, it is not choosing a NUMA policy; it is asking the tier layer for the next node and then moving folios there. When `compact_zone()` runs, it is not evicting anything; it is rearranging survivors so that a future high-order allocation can succeed. Keeping these distinctions intact is what makes the large `mm/vmscan.c` file readable.

## 16.5 Required notes

**Traditional LRU is the reference behavior.** The presence of the multi-generation implementation in `mm/vmscan.c` is not evidence that a reference kernel uses it. `CONFIG_LRU_GEN` is NOT SET, the stub at `mm/vmscan.c:5799` is the compiled form, and the dispatch at `mm/vmscan.c:6081` is false. All "active and inactive list" statements in this chapter describe what actually runs.

**Swap is compiled in.** `CONFIG_SWAP` is enabled by its `default y` at `mm/Kconfig:12-15`. The inline stubs in `mm/swap.h:377` are therefore not the compiled readahead implementation; the definition at `mm/swap_state.c:622` is.

**DAMON is source-visible only.** `CONFIG_DAMON` is NOT SET in `x86_64_defconfig`. The core API in `mm/damon/core.c` is described as local source, not as a feature a reference kernel can start.

**Source locations.** `struct lruvec` is at `include/linux/mmzone.h:669`, `struct scan_control` at `mm/vmscan.c:75`, `shrink_node()` at `mm/vmscan.c:6073`, `isolate_lru_folios()` at `mm/vmscan.c:1738`, `shrink_inactive_list()` at `mm/vmscan.c:2005`, and `shrink_active_list()` at `mm/vmscan.c:2126`. `swap_cluster_readahead()` is defined at `mm/swap_state.c:622`; `mm/swap.h:267` is a declaration and `mm/swap.h:377` is a stub. Its call sites are `mm/shmem.c:1725` and `mm/swap_state.c:826`. The two `lru_gen_shrink_node()` definitions at `mm/vmscan.c:5065` and `mm/vmscan.c:5799` are the real implementation and the disabled stub respectively; the dispatch at `mm/vmscan.c:6081` selects between them at build time.

**Source fidelity.** Every struct name, function name, and kernel-relative path in this chapter was checked against the Linux 6.18 tree at `D:/UTLK/linux-6.18`. Line numbers identify the definition or dispatch site used during that check. Where a name appears in a comment but is not a live definition — as with the older "page"-centred language in surrounding comments — the chapter follows the live code instead. This is why the text consistently says folio where the original 2.6-derived prose would have said page.

**Scope discipline.** This is an x86-64 account. Other architectures appear only inside the explicitly labelled historical note in section 16.1.5, and 6.18 behavior is stated as fact elsewhere.

**Locking discipline.** Most list manipulation in this chapter happens under `lruvec->lru_lock`, usually with interrupts disabled through `spin_lock_irq()`. Isolation transfers ownership of a folio from the LRU to a private list by clearing the LRU bit under that lock; folios returning through `move_folios_to_lru()` take the same lock again. The per-folio work in `shrink_folio_list()` happens *outside* the LRU lock, which is why the code can sleep on writeback or swap allocation there. A reader should not assume that a folio observed in a private list is stable merely because isolation succeeded: folio locks, page-table locks, and the swap-cache lock each protect a different part of the transaction.

**Observability.** The scan paths count events with `PGSCAN_*`, `PGSTEAL_*`, `PGREFILL`, and `SWAP_RA`, and the compaction path emits `trace_mm_compaction_suitable()`. These are the local hooks a reader can use to confirm that the code path described here is the one that ran. The tracing infrastructure itself is [Chapter 28, Tracing and observability](28-tracing-and-observability.md); this chapter names the events but does not explain how tracepoints are implemented.

**Why the notes are separated from the control flow.** Later-kernel claims are kept inside the `> **Since 6.18:**` paragraph below, and historical contrasts are kept inside the `> **Then and now:**` paragraph in section 16.1.5. This is not a stylistic quirk. A book whose authority is a specific kernel version must never let a later feature leak into a description of a current function, because the reader may go looking for a branch that does not exist in the tree being described.

> **Since 6.18:** Later kernels after this reference point have continued to separate proactive reclaim policy from the fixed priority loop, with DAMON-based schemes gaining more expressive targeting and quota controls, and with the multi-generation LRU path receiving further aging and cost-model refinements. Those developments are not part of Linux 6.18: `CONFIG_DAMON` is NOT SET in this build, and MGLRU requires `CONFIG_LRU_GEN`, which is NOT SET here, so none of the later behavior should be read back into the functions and fields listed above. The durable idea is the separation itself — monitoring and policy on one side, folio-level shrinking on the other — which is already visible in the 6.18 source even when the optional code is compiled out.

## 16.6 Configuration summary

States are derived from `arch/x86/configs/x86_64_defconfig`, the relevant Kconfig definitions, and any `select` chains in the tree. "Not set" means the symbol has no defconfig line, no reachable default, and no selector that would enable it.

| Symbol | Reference state | Evidence and consequence |
| --- | --- | --- |
| `CONFIG_LRU_GEN` | NOT SET | Defaultless `bool` at `mm/Kconfig:1296-1302`; absent from defconfig; no selector. MGLRU is OFF; the traditional active/inactive LRU in `struct lruvec.lists` is active. |
| `CONFIG_DAMON` | NOT SET | Defaultless `bool` at `mm/damon/Kconfig:5`; absent from defconfig; `mm/Makefile:134` gates `damon/`. The core API is source-visible only. |
| `CONFIG_SWAP` | enabled | `default y` at `mm/Kconfig:12-15`, depends on `MMU && BLOCK && !ARCH_NO_SWAP`; absent from defconfig because the default supplies it. Swap-in and readahead are compiled. |
| `CONFIG_SYSFS` | enabled | `bool` with `default y` at `fs/sysfs/Kconfig:2`; absent from defconfig because the default supplies it. The `vma_ra_enabled` control at `mm/swap_state.c:836` and `mm/swap_state.c:844` is compiled, so the VMA-based readahead default can be changed at runtime. |
| `CONFIG_MEMCG` | NOT SET | Defaultless `bool` at `init/Kconfig:1026-1033`; absent from defconfig; no selector. `target_mem_cgroup` is still a field, but the cgroup walk reduces to the root path. |
| `CONFIG_NUMA` | `=y` | Explicit line at `arch/x86/configs/x86_64_defconfig:37`; `mm/Makefile:99` compiles `memory-tiers.o` under it. Memory-tier demotion is compiled. |
| `CONFIG_COMPACTION` | enabled | `default y` at `mm/Kconfig:616-623`; absent from defconfig because the default supplies it; selects `MIGRATION`. Compaction handoff is compiled. |

Two traps are worth naming. A `default y` does not require a defconfig line: that is why `CONFIG_SWAP` and `CONFIG_COMPACTION` are enabled despite not appearing in the file. Conversely, a source file can exist and still be absent from the kernel: that is why `CONFIG_LRU_GEN` and `CONFIG_DAMON` must be checked before describing their control flow as active. The validator's rule that `CONFIG_LRU_GEN` accompanies every MGLRU mention and `CONFIG_DAMON` accompanies DAMON discussion encodes exactly this discipline.

There is a third trap that is specific to memory management. A symbol can be enabled but its *policy* can still be inactive on a particular machine. `CONFIG_NUMA=y` compiles the tier code, but a single-node x86-64 system has no lower tier to demote to, so `next_demotion_node()` returns no target and `demote_folio_list()` returns immediately. Similarly, `CONFIG_SWAP` being enabled does not mean a swap device is configured; without one, `can_reclaim_anon_pages()` and the swap-slot checks make `get_scan_count()` favor file folios and eventually select `SCAN_FILE`. Build-time state and runtime state are different questions, and this chapter answers both where the source makes the distinction.

The practical summary is short. On the reference x86-64 build, the active/inactive LRU in `struct lruvec.lists` is the working replacement policy; swap-in and both readahead strategies are compiled, with VMA-based readahead the default and cluster-based readahead selectable; compaction and tier demotion are compiled; cgroup-aware reclaim paths are reduced to the root path; and the multi-generation and monitoring frameworks are present as source but are not dispatchable. Every control-flow statement above should be read with that summary in mind, because the reference build is the authority for this book even when the source tree offers other possibilities.

## 16.7 Further reading

- `Documentation/mm/page_reclaim.rst` — the canonical overview of reclaim design, LRU lists, and the terms used throughout section 16.2.
- `Documentation/mm/swap.rst` — swap devices, swap cache, and the swap-in path; pair with section 16.3.12.
- `Documentation/mm/swap-table.rst` — the cluster and swap-table machinery behind `struct swap_cluster_info`.
- `Documentation/mm/multigen_lru.rst` — the multi-generation design; read with the explicit caveat that `CONFIG_LRU_GEN` is NOT SET in the reference build.
- `Documentation/admin-guide/mm/multigen_lru.rst` — administrative controls for the same optional path.
- `Documentation/mm/damon/index.rst` and `Documentation/admin-guide/mm/damon/index.rst` — the core and administrative DAMON documentation; `CONFIG_DAMON` is NOT SET here.
- `Documentation/mm/numa.rst` — placement and tier vocabulary that complements [Chapter 17, NUMA and memory policy](17-numa-and-memory-policy.md).
- `Documentation/mm/unevictable-lru.rst` — why `LRU_UNEVICTABLE` exists and how folios enter and leave it.
- `Documentation/mm/page_cache.rst` — the file-backed side of the eviction decision, owned in detail by [Chapter 19, Page cache and writeback](19-page-cache-and-writeback.md).
- `Documentation/mm/oom.rst` — the last resort after reclaim and compaction have failed; it defines the boundary of the subject rather than extending it.
- `Documentation/admin-guide/sysctl/vm.rst` — the tunable surface for swappiness, watermarks, and compaction behaviour; useful for relating sysctl names back to the fields in `struct scan_control`.

These documents are not equally authoritative for this chapter. `Documentation/mm/page_reclaim.rst` and `Documentation/mm/swap.rst` are the right starting points because they describe concepts that the code implements directly. The multi-generation and DAMON documents describe optional subsystems whose presence in the tree must not be confused with their state in the reference build; read them with the configuration table in section 16.6 open alongside. The NUMA and page-cache documents are complementary because they own the policy and storage halves that reclaim calls into.

A productive reading order is to start with the two diagrams in section 16.2, then read `get_scan_count()` in `mm/vmscan.c:2556`, then `shrink_inactive_list()` at `mm/vmscan.c:2005`, and only then `shrink_folio_list()` at `mm/vmscan.c:1099`. Starting with the last function is usually a mistake: it contains so many special cases that its structure is invisible until the reader knows which lists supplied the folios and what the caller will do with the result. The same advice applies to swap: read `swapin_readahead()` at `mm/swap_state.c:816` before `swap_cluster_readahead()` at `mm/swap_state.c:622`, so the strategy switch is clear before the cluster arithmetic is examined.

Finally, compare the source with the running kernel deliberately. The presence of a function in `mm/vmscan.c` proves only that the file is compiled; it does not prove that the branch is reachable. Check `CONFIG_LRU_GEN`, `CONFIG_DAMON`, `CONFIG_SWAP`, and `CONFIG_MEMCG` first, then check whether a swap device and more than one NUMA node actually exist. That habit turns the source into a reliable guide rather than a catalogue of possibilities.

For a focused exercise, follow one counter through a complete cycle. Start with `PGSCAN_KSWAPD` in `shrink_inactive_list()`, compare it with `PGSTEAL_KSWAPD` at the end of the same function, and then look at `PGREFILL` in `shrink_active_list()`. The difference between scanned and stolen pages is the cost that `lru_note_cost_unlock_irq()` records; the refill count shows how much work went into maintaining the two-tier filter before any eviction was attempted. Adding `SWAP_RA` from the readahead path shows the I/O side of the same workload. This is a compact way to verify that the abstractions described in section 16.2 correspond to observable behavior in a running reference kernel, and it avoids the mistake of treating the scan and the steal as the same event.
