# Chapter 19: Page cache and writeback

This chapter gives a source-verified, code-level account of the page cache and its dirty-page writeback machinery on x86-64 in Linux 7.4. It explains how file data is held in an inode's address space, how a lookup turns a file offset into a folio with an xarray cursor, how readahead fills the cache ahead of the reader, how dirty state is recorded and later converted into I/O, how dirty throttling slows the writers that outrun the devices, and how the flusher workqueue moves dirty inodes to the block layer. It consumes VFS objects from [18-virtual-filesystem.md](18-virtual-filesystem.md), folios from [13-physical-memory.md](13-physical-memory.md), and RCU from [12-synchronization.md](12-synchronization.md). It owns writeback in full: [16-reclaim-and-swap.md](16-reclaim-and-swap.md) and [21-filesystems.md](21-filesystems.md) link here rather than redefining it. This chapter implements its own material and consumes C4 via [Chapter 15, Process address space](15-process-address-space.md), C6 via [Chapter 12, Synchronization](12-synchronization.md), and C7 via [Chapter 18, Virtual filesystem](18-virtual-filesystem.md).

Validated against: Linux 7.4 (x86_64)

## 19.1 A cache between files and memory

A filesystem stores data on a block device, but a block device is slow compared with main memory and awkward to address at byte granularity. The page cache is the layer that keeps recently used file data in memory and presents it to readers and writers as ordinary memory. Normal reads, writes, and memory mappings go through it; only explicit bypass paths such as direct I/O skip it. The cache is not a copy that exists for its own sake: it is the working set of file data that the kernel can map into a process, search with an offset, and eventually flush back to storage.

> **Concept anchor (C7):** At the operating-system level, the file abstraction turns devices and their storage into named byte streams that applications open, read, and write through one uniform interface, while caching and writeback reconcile the speed of memory with the persistence of storage. The kernel must implement a common object model of inodes, dentries, files, and mounts with operation tables that let generic code move bytes without knowing the underlying device, and it must layer an in-memory cache over that path so that repeated access is fast while dirty data is eventually flushed. The byte-stream view of a file and the rule that VFS owns those objects are established in [Chapter 18, Virtual filesystem](18-virtual-filesystem.md). This chapter begins where that abstraction ends: it takes the inode's address space as given and explains how the cache stores folios, tracks them as dirty, and converts them into I/O, without re-deriving how the file was named, opened, or mounted.

The unit of storage in the 7.4 page cache is the folio, not the single page. A folio is a group of physically contiguous pages treated as one unit of memory management. The address space of an inode owns an xarray that maps a file offset, expressed as a page-index, to a folio. That mapping is the heart of the cache. It is intentionally simple: given a `pgoff_t` index, the xarray returns either a folio pointer or a value entry that encodes a shadow or swap record. Everything else in this chapter is built around that lookup and the state transitions of the object it returns.

Caching is also a coherence problem. A file may be mapped writable into several address spaces, read through descriptors, and modified by a filesystem's own metadata paths. The cache must serialize those views. That is why the address space carries an `invalidate_lock`, why folios carry lock and flags, and why the xarray is protected by its own lock. The cache is not a passive array of bytes; it is a set of objects with lifetime, locking, and state.

The performance argument has a second dimension beyond device speed. A folio in the cache can be mapped into a process's page tables, so a subsequent access needs only a translation-lookaside-buffer hit and a memory load rather than a system call and a copy. This is the reason the page cache and the virtual memory system are so tightly coupled: the same object is both the unit of file I/O and the unit of mapping. `f_mapping` in `struct file` and `i_mapping` in `struct inode` both point to the address space precisely so that the descriptor path and the memory-map path converge on one set of folios. Any design that kept separate copies for these two uses would have to solve a coherence problem that the kernel avoids by construction.

> **Concept anchor (C4):** At the operating-system level, virtual memory gives every address space an authoritative software description of which virtual intervals are valid and what backs them, and hardware translation is only a lazily repaired projection of that description, so a valid address need not yet have a present page-table entry. The kernel must maintain that interval map, install translation entries on demand when the hardware reports a miss, and keep the software and hardware views consistent as mappings change. Chapter 15 owns that page-fault and page-table machinery; see [Chapter 15, Process address space](15-process-address-space.md). This chapter touches the invariant only at its file-backed edge: a page-cache folio is both the unit that file I/O fills and the unit that a process maps into its address space, so a fault on a mapped file region resolves to the same folio the cache tracks. That convergence is why the cache and the virtual-memory system share the address-space object rather than keeping separate copies that would need a coherence protocol.

### 19.1.1 Why writeback is a separate problem

Putting data in memory is cheap; getting it out again is not. A process can dirty pages far faster than a storage device can accept them. If the kernel wrote every dirty folio synchronously at the moment of modification, ordinary workloads would stall on device latency. If it never wrote them, memory would fill with unflushable dirty data and a crash would lose an unbounded amount of work. Writeback is the subsystem that resolves this tension. It batches dirty folios, chooses when to submit them, and applies back pressure to the tasks that are dirtying memory too quickly.

The separation has two consequences that shape the code. First, the moment a folio becomes dirty is not the moment it is written. Dirty state is recorded in two places at once: a flag on the folio and a tag in the xarray. The tag makes the folio findable by a writeback walk without scanning every entry, and the flag makes the state cheap to test on the hot path. Second, the decision to write is distributed. A process that dirties memory calls into throttling; a background workqueue wakes periodically; a sync operation asks for data-integrity guarantees. All of them converge on the same address space and the same set of dirty folios, but they arrive through different entry points and with different writeback controls.

### 19.1.2 Reference build and scope

The source of truth is the Linux 7.4 source tree. The reference configuration is the upstream `arch/x86/configs/x86_64_defconfig`, not a distribution configuration. The build facts that matter here are stated up front and revisited in the configuration summary. The writeback worker lives in `fs/fs-writeback.c`; dirty throttling, dirty-limit calculation, and the folio dirty helpers live in `mm/page-writeback.c`; the page-cache read and writeout helpers live in `mm/filemap.c`; readahead lives in `mm/readahead.c`. These are separate files with separate responsibilities, and this chapter keeps their functions attributed correctly.

Configuration-dependent behavior is always labeled with the exact symbol. In the reference build `CONFIG_MEMCG` is not set, and therefore `CONFIG_CGROUP_WRITEBACK` is not set even though `CONFIG_BLK_CGROUP` is enabled. The compiled branch of the dirty-throttle helpers is the non-cgroup branch. This chapter describes the reference build and does not present the cgroup writeback-domain path as active.

The chapter does not re-explain the VFS object graph, the folio allocator, reclaim, or the block I/O scheduler. It uses the vocabulary established in [18-virtual-filesystem.md](18-virtual-filesystem.md) and [13-physical-memory.md](13-physical-memory.md), and it hands completed I/O requests to the layer described in [20-block-layer.md](20-block-layer.md).

The ownership boundary can be stated precisely. This chapter owns `struct address_space` as a cache, the xarray lookup and tags, the folio dirty and writeback state transitions, the `filemap_fdatawrite*` family, `do_writepages()`, the dirty-limit calculation, `balance_dirty_pages()`, and every function in `fs/fs-writeback.c` that schedules or executes a writeback pass. Chapter 18 owns how a `struct file` is obtained and what `f_mapping` points to, but not what the mapping stores. Chapter 16 owns why a folio is selected for eviction, but not how a dirty folio is cleaned. Chapter 21 owns how a filesystem turns a folio into block requests, but not the generic walk that selects it. Keeping these boundaries explicit is what prevents the same mechanism from being described twice with subtly different claims.

## 19.2 Key data structures

### 19.2.1 The address space

`struct address_space` is defined at `include/linux/fs.h:472`. Its documentation block at `include/linux/fs.h:453-471` describes it as the contents of a cacheable, mappable object. The `host` field points back to the owning inode or block device; `i_pages` is the `struct xarray` that holds the cached folios; `invalidate_lock` serializes page-cache contents against filesystem block-mapping changes and against modification through memory mappings; `gfp_mask` records the allocation flags for new pages; `i_mmap_writable` counts writable shared mappings; `i_mmap` is the tree of private and shared mappings; `nrpages` is the number of page entries; and `writeback_index` is where the next writeback walk starts. The `a_ops` field points to the `struct address_space_operations` table, `flags` holds error and state bits, and `wb_err` carries the most recent writeback error. The `i_private_lock` field is reserved for the owner of the address space, while `i_mmap_rwsem` protects `i_mmap` and `i_mmap_writable` through `i_mmap_lock_write()` and its siblings.

In 7.4 the separate `nr_thps` counter and its `CONFIG_READ_ONLY_THP_FOR_FS` guard are gone. `nrpages` still counts pages, not entries: `__filemap_add_folio()` computes `nr = folio_nr_pages(folio)` at `mm/filemap.c:864` and adds it with `mapping->nrpages += nr` at `mm/filemap.c:918`, so a large folio contributes its full page count. The “Number of page entries” comment on the field is stale.

The xarray tags are defined at `include/linux/fs.h:494-496`: `PAGECACHE_TAG_DIRTY` is `XA_MARK_0`, `PAGECACHE_TAG_WRITEBACK` is `XA_MARK_1`, and `PAGECACHE_TAG_TOWRITE` is `XA_MARK_2`. These marks are stored in the radix-tree nodes of the xarray and allow `mapping_tagged()` at `include/linux/fs.h:501` to answer "does this mapping contain any dirty folio?" with a single test rather than a scan. The three tags correspond to three distinct phases of a folio's life: dirtied, being written, and queued for the next tag-based write pass.

### 19.2.2 The folio

`struct folio` is defined at `include/linux/mm_types.h:404`. Its first union overlays the folio with `struct page`, which is why the folio's leading fields are the ones a page already had. The fields most relevant to the page cache are `flags`, `mapping`, `index`, `private`, `_mapcount`, and `_refcount`. `mapping` points to the owning address space; `index` is the offset of the folio within that address space, measured in pages; `flags` holds the page bits such as uptodate, dirty, writeback, and readahead; `private` is filesystem-private data; and the two counters track mappings and references. The `lru` field links the folio into reclaim lists, and `mlock_count` occupies the same union slot for unevictable pages. A `memcg_data` field is compiled only when `CONFIG_MEMCG` is set, which is not the case in the reference build.

The folio is a unit larger than a page, so several helpers take its order into account. `folio_nr_pages()` returns the number of base pages covered by one folio, and `folio_size()` returns its byte size. The page cache uses these when accounting dirty and writeback statistics: a single large folio dirtied by one write contributes `folio_nr_pages()` pages to the dirty counters, and the same count is removed when writeback completes.

The flags stored in the folio's `flags` field are the state machine that the rest of this chapter drives. The ones that matter here are the uptodate bit, meaning the folio's contents match the backing store; the dirty bit, meaning the contents have been modified since the last writeout; the writeback bit, meaning I/O is in flight; the readahead bit, meaning this folio was fetched speculatively; the dropbehind bit, meaning the folio can be reclaimed immediately after the read; and the reclaim bit, a hint used by the VM. The accessor macros are generated in `include/linux/page-flags.h`, and they are designed so that a test, a set, or a test-and-set compiles to a single bit operation where possible. `folio_test_set_dirty()` is the important example: it sets the dirty bit and returns its old value, which is exactly the information `filemap_dirty_folio()` needs to decide whether to do the more expensive xarray and inode work.

Large folios change the granularity of several decisions without changing the protocol. A single xarray entry can now represent several consecutive pages, so a lookup that lands anywhere inside the folio reaches the same object. The `mapping_min_folio_order()` and `mapping_max_folio_order()` helpers bound the order a filesystem is willing to use, and `mapping_align_index()` rounds an index to the required alignment. The writeback tags still live on the xarray entry, so one tag covers the whole folio; this is why the dirty accounting uses the folio's page count rather than one.

### 19.2.3 The xarray cursor

`struct xa_state` is defined at `include/linux/xarray.h:1354`. It is the cursor used for every xarray operation that needs to walk a tree. Its fields include `xa`, a pointer to the `struct xarray`; `xa_index`, the current index; `xa_shift` and `xa_sibs`, which encode the entry's position within a multi-slot node; `xa_node`, the current node; `xa_alloc`, the node to use for allocation; `xa_update`, a callback invoked with the node lock held; and `xa_lru`, the list-lru used for shadow entries. The state object is normally placed on the stack with the `XA_STATE` macro and then advanced by the xarray helpers.

The cursor matters because page-cache lookup is not a single array index. The xarray is a radix tree with retry semantics: a node can be replaced while the reader holds a cursor, so helpers such as `xas_retry()` tell the caller to restart. `xas_load()`, declared at `include/linux/xarray.h:1542`, returns the entry at the cursor and leaves the cursor positioned for a subsequent mark update or step. The same cursor can therefore be used to find a folio, set a tag, and move to the next index under one lock acquisition.

### 19.2.4 The writeback control

`struct writeback_control` is defined at `include/linux/writeback.h:43`. It is the parameter object that every writeback request passes down to the filesystem. The public fields include `nr_to_write`, the budget of pages to write; `pages_skipped`, the count of pages the filesystem declined; `range_start` and `range_end`, a byte-range hint; and `sync_mode`, an `enum writeback_sync_modes` that distinguishes data-integrity from background writeout. The bit fields `for_kupdate`, `for_background`, `tagged_writepages`, `range_cyclic`, `for_sync`, and `unpinned_netfs_wb` describe why the writeback is happening and how to walk the range.

The `sync_mode` distinction is the most important one. `WB_SYNC_ALL` requests data integrity: if a dirty folio is encountered, writeback must wait for it rather than skip it. `WB_SYNC_NONE` requests memory cleansing: it is acceptable to skip a folio that is already under writeback. The internal fields `fbatch`, `index`, and `saved_err` are used by the `writeback_iter()` walker. The fields inside `#ifdef CONFIG_CGROUP_WRITEBACK` at `include/linux/writeback.h:79-90` — `wb`, `inode`, and the foreign-inode candidate counters — are not compiled in the reference build. Because `wbc_to_write_flags()` at `include/linux/writeback.h:93` maps the mode to block-layer flags, the same control object also determines whether the resulting I/O is marked synchronous or background.

### 19.2.5 The backing device and its writeback object

`struct backing_dev_info` is defined at `include/linux/backing-dev-defs.h:171`. It represents a block device from the writeback point of view. It carries `id`, `ra_pages` (the maximum readahead in pages), `io_pages` (the maximum I/O size), `capabilities`, `min_ratio` and `max_ratio`, `tot_write_bandwidth`, and the `wb_waitq` used by callers that wait for work completion. Crucially, it embeds `wb`, a `struct bdi_writeback`, as the root writeback object for the device. The `wb_list` field holds all writeback objects for the device; in the reference build it contains only the embedded root object, because the cgroup writeback tree is not compiled.

`struct bdi_writeback` is defined at `include/linux/backing-dev-defs.h:109`. It is the unit of writeback scheduling and throttling. The fields `b_dirty`, `b_io`, `b_more_io`, and `b_dirty_time` are the inode lists: dirty inodes wait on `b_dirty`, inodes selected for this pass sit on `b_io`, inodes that need another pass sit on `b_more_io`, and inodes with dirty timestamps live on `b_dirty_time`. `list_lock` protects these lists, and `writeback_inodes` counts inodes currently under writeback. The `stat` array is indexed by `enum wb_stat_item` from `include/linux/backing-dev-defs.h:32` and holds the `WB_RECLAIMABLE`, `WB_WRITEBACK`, `WB_DIRTIED`, and `WB_WRITTEN` counters. The bandwidth fields `write_bandwidth` and `avg_write_bandwidth`, together with `dirty_ratelimit` and `balanced_dirty_ratelimit`, drive throttling. The `dwork` and `bw_dwork` delayed-work items are the flusher and bandwidth-estimation work items; `work_list` and `work_lock` manage queued `struct wb_writeback_work` requests. The cgroup-specific fields at `include/linux/backing-dev-defs.h:150-168` — `memcg_completions`, `memcg_css`, `blkcg_css`, and the switching helpers — are inside `#ifdef CONFIG_CGROUP_WRITEBACK` and are absent in the reference build.

The workqueue that runs these work items is `bdi_wq`, declared at `include/linux/backing-dev.h:47` and allocated at `mm/backing-dev.c:494` with `alloc_workqueue("writeback", WQ_MEM_RECLAIM | WQ_UNBOUND, ...)`. The `WQ_MEM_RECLAIM` flag is essential: writeback must be able to make progress during memory reclaim, when ordinary worker pools may themselves be short of memory.

### 19.2.6 Throttle domains

`struct wb_domain` is defined at `include/linux/writeback.h:119`. It represents a domain against which writeback objects are measured. The comment at `include/linux/writeback.h:112-118` explains that there is always one global domain, `global_wb_domain`, and that every writeback object is a member of it. The fields `completions`, `period_timer`, and `period_time` implement a floating proportion over writeout completions, so devices that complete writeout faster can be given a larger share of the dirtyable memory. `dirty_limit_tstamp` and `dirty_limit` track a slowly decaying dirty limit when available memory drops abruptly. The global domain is declared `extern` at `include/linux/writeback.h:337`.

`struct dirty_throttle_control` is defined at `include/linux/writeback.h:308`. It consolidates the parameters used by `balance_dirty_pages()` and its subroutines. The global-domain fields are `avail` (dirtyable memory), `dirty` (total dirty pages), `thresh` (the dirty threshold), `bg_thresh` (the background threshold), `limit` (the hard limit), and `pos_ratio`, a position ratio used to scale the task's dirtying rate. The per-writeback-object counterparts are `wb_dirty`, `wb_thresh`, and `wb_bg_thresh`. The booleans `freerun` and `dirty_exceeded` record whether the system is far below the limit or above the hard limit. The `dom` and `gdtc` fields are compiled only under `CONFIG_CGROUP_WRITEBACK`; in the reference build the structure contains only the global-domain parameters.

### 19.2.7 Readahead state

`struct file_ra_state` is defined at `include/linux/fs.h:1213`. It is embedded in `struct file` as `f_ra` and records the current readahead window: `start`, `size`, `async_size`, `ra_pages`, `order`, `mmap_miss`, and `prev_pos`. The window is a range of page indices; `async_size` marks the tail of the window that is only speculatively fetched. The helper `ra_has_index()` at `include/linux/fs.h:1226` tests membership. `struct readahead_control` is defined at `include/linux/pagemap.h:1404`; it bundles the file, mapping, readahead state, starting index, folio count, batch count, and the `dropbehind` and `_workingset` flags. The `DEFINE_READAHEAD` macro at `include/linux/pagemap.h:1418` initializes one on the stack. Readahead code uses the `readahead_*` accessors rather than touching the private underscore fields directly.

`struct folio_batch` is defined at `include/linux/folio_batch.h:28` (the former page-vector header was split out under its folio name in 7.4). It holds a small array of folio pointers plus `nr` and `i` counters, and it is the vehicle for amortizing lock and reference-count operations across several folios. Both the read path and the writeback iterator use a folio batch to gather entries before processing them.

### 19.2.8 The address-space operations table

`struct address_space_operations` is defined at `include/linux/fs.h:402`. The methods used by this chapter are `read_folio`, `writepages`, `dirty_folio`, `readahead`, `write_begin`, `write_end`, `invalidate_folio`, `release_folio`, `migrate_folio`, and `is_dirty_writeback`. The `read_folio` method fills a folio that was found in the cache but is not uptodate. The `writepages` method is the principal writeback entry point: given a `struct writeback_control`, it submits I/O for dirty folios in the mapping. The `dirty_folio` method returns true if it newly dirtied the folio, letting callers decide whether to mark the inode dirty. A filesystem that does not use buffer heads normally supplies `filemap_dirty_folio()` from `mm/page-writeback.c:2705` as this method.

The split between generic and filesystem-specific work is deliberate. The generic code decides which folios to visit and in what order; the filesystem's `writepages` decides how to translate a folio's contents into block I/O. That is the boundary this chapter crosses but does not duplicate: [21-filesystems.md](21-filesystems.md) describes the filesystem side of the operation table.

### 19.2.9 Inode-side writeback state

The address space is only half of the picture. `struct inode` in `include/linux/fs.h` carries the fields that place the inode on a writeback list and record its dirty state. `i_state` is an `enum inode_state_flags_t` carrying `I_DIRTY`, `I_DIRTY_SYNC`, `I_DIRTY_DATASYNC`, `I_DIRTY_PAGES`, `I_DIRTY_TIME`, `I_SYNC`, `I_NEW`, `I_FREEING`, and `I_WILL_FREE`. `dirtied_when` records the jiffies of the first dirtying and is the key used by the periodic expiry pass; `dirtied_time_when` serves the lazy-time path. `i_io_list` is the list node used for the backing-device I/O lists, and `i_wb_list` is the node for the writeback-object list. The `i_wb` pointer and the foreign-inode detection counters are inside `#ifdef CONFIG_CGROUP_WRITEBACK` in `include/linux/fs.h:828-836`, so they are absent in the reference build.

The inode's `i_mapping` points to the address space, closing the loop with the address space's `host` field. When a folio is dirtied through `filemap_dirty_folio()`, `__mark_inode_dirty()` sets `I_DIRTY_PAGES` and moves the inode to the backing device's dirty list. The worker later finds the inode through that list, not by scanning the superblock's inode list. This is why the VFS chapter stops at the object graph and this chapter starts at the mapping: the two meet at `i_mapping` and at the dirty flag.

## 19.3 Page-cache lookup and the read path

### 19.3.1 The xarray cursor in a lookup

A page-cache lookup begins with an address space and a page index. The canonical example is `filemap_get_entry()` at `mm/filemap.c:1928`. It declares `XA_STATE(xas, &mapping->i_pages, index)`, enters an RCU read-side critical section with `rcu_read_lock()`, and calls `xas_load()` at `mm/filemap.c:1936`. If `xas_retry()` reports that the cursor must restart, the loop resets the cursor and tries again. If the entry is NULL or a value entry, it is returned without taking a reference; a value entry is a shadow record of a recently evicted folio or a swap entry. If it is a real folio, `folio_try_get()` raises the reference count, and `xas_reload()` verifies that the entry has not changed. A mismatch causes the reference to be dropped and the loop to restart. The RCU read-side critical section is what makes this safe without taking the xarray lock on the fast path.

The same pattern appears elsewhere in `mm/filemap.c`: `filemap_get_folios_contig()` at `mm/filemap.c:2301` calls `xas_load()` at line 2312 to walk a batch of folios, and `filemap_get_read_batch()` at `mm/filemap.c:2498` does the same at line 2508. The cursor is thus shared between the read path and the write path, with RCU protection in the lookup case and the xarray lock held in the tag-walk case. The RCU guarantee used here — that an object observed inside a read-side critical section is not freed until the section ends — is developed in [12-synchronization.md](12-synchronization.md).

### 19.3.2 The read path in filemap_read

`filemap_read()` is defined at `mm/filemap.c:2816` and documented at `mm/filemap.c:2804-2815`. It copies data from the page cache, using readahead and the `read_folio` address-space operation when data is not present. It begins by rejecting negative offsets and positions beyond `s_maxbytes`, then truncates the iterator to the remaining file size and initializes a `struct folio_batch`. The main loop performs `cond_resched()`, disables further queued asynchronous reads once some bytes have been copied, and stops at end of file.

The core of each iteration is `filemap_get_pages()` at `mm/filemap.c:2715`. That helper computes `last_index`, the index just beyond the read, and calls `filemap_get_read_batch()` to gather the folios already present. If the batch is empty, it issues synchronous readahead with `page_cache_sync_ra()` and retries the batch. If it is still empty, `filemap_create_folio()` allocates and inserts a folio. The last folio of the batch is examined for the readahead flag; if set, `filemap_readahead()` at `mm/filemap.c:2701` issues asynchronous readahead for the following pages. If the folio is not uptodate, `filemap_update_page()` asks the filesystem to fill it, but only when the batch contains a single folio; otherwise the helper returns `-EAGAIN` so the caller can retry with a smaller request.

Back in `filemap_read()`, the file size is re-read after the folios are known to be uptodate so that the zero-filled tail of a folio is not copied. `mapping_writably_mapped()` determines whether a cache-line flush is needed after a writable mapping, and `folio_mark_accessed()` updates reclaim state, once per folio per read. `copy_folio_to_iter()` performs the actual copy, advancing `ki_pos` and the iterator. The loop releases every folio with `folio_put()` and updates `ra->prev_pos` before returning the total byte count.

Two helpers in this path deserve a closer look because they show how the cache protects itself against concurrent truncation. `filemap_update_page()` at `mm/filemap.c:2592` takes the shared invalidate lock, then tries to lock the folio. If the folio is already locked by a reader that submitted I/O, a normal call waits with `folio_put_wait_locked()` and returns `AOP_TRUNCATED_PAGE`, which makes `filemap_get_pages()` restart the lookup; a non-blocking call instead returns `-EAGAIN`. Once the folio is locked, the helper checks that it still has a mapping and that the requested range is not already uptodate through `filemap_range_uptodate()`. Only then does it call `filemap_read_folio()` with the filesystem's `read_folio` method. The invalidate lock is held across the fill so that a truncate cannot remove the underlying blocks between mapping them and completing the read.

`filemap_create_folio()` at `mm/filemap.c:2648` handles the case where no folio exists at all. It refuses non-blocking calls, allocates a folio at the mapping's minimum order with `filemap_alloc_folio()`, and takes the shared invalidate lock before inserting it with `filemap_add_folio()`. An `-EEXIST` result is translated into `AOP_TRUNCATED_PAGE` because it means another thread won the insertion race. The comment at `mm/filemap.c:2660-2670` explains that the lock is held across the fill for the same reason as in the update path: other code paths, including partially uptodate fills and `readahead`, need the lock while mapping blocks for I/O. On success the folio is added to the batch with `folio_batch_add()`; on failure it is released and the lock is dropped.

### 19.3.3 Page-cache lookup flowchart

The following flowchart summarizes the lookup and fill path. It shows the decision points that matter for ownership: whether the xarray contains a folio, whether readahead is needed, and whether the filesystem must fill the folio.

```mermaid
flowchart TD
    A["filemap_read(iocb, iter, already_read)"] --> B["filemap_get_pages()"]
    B --> C["xas_load() on mapping->i_pages under RCU"]
    C --> D{"entry present?"}
    D -->|"shadow or swap value"| E["value entry: batch stays empty, no refcount raised"]
    D -->|"no"| F["page_cache_sync_ra()"]
    F --> G["filemap_get_read_batch() retry"]
    G --> H{"folio now present?"}
    D -->|"folio"| I["folio_try_get(); xas_reload() verify"]
    H -->|"no"| J["filemap_create_folio(): fill folio and add it to the batch"]
    H -->|"yes"| I
    I --> K{"folio_test_readahead()?"}
    K -->|"yes"| L["filemap_readahead() -> page_cache_async_ra()"]
    K -->|"no"| M{"folio_test_uptodate()?"}
    L --> M
    M -->|"no"| N["filemap_update_page() -> a_ops->read_folio"]
    M -->|"yes"| O["copy_folio_to_iter()"]
    N --> O
    O --> P["folio_put(); update ra->prev_pos"]
    E --> F
    J --> O
```

### 19.3.4 Inserting a folio

`filemap_add_folio()` at `mm/filemap.c:953` inserts a newly allocated folio into the xarray. It takes the xarray lock, checks that the index is still free, handles the case where another thread inserted a folio first, and accounts the mapping's `nrpages`. The insert path must contend with truncation and with direct I/O invalidation, which is why the `invalidate_lock` exists. Readahead uses the same helper, as seen at `mm/readahead.c:288`, after allocating a folio with `ractl_alloc_folio()`.

### 19.3.5 Invalidations and value entries

When a folio is evicted, the xarray slot does not simply become empty. It may be replaced with a shadow entry, a compact value that records that a folio once lived at that index. The comment in `filemap_get_entry()` at `mm/filemap.c:1917-1927` describes both cases: a shadow record of a recently evicted page, and a swap entry from shmem. `xa_is_value()` distinguishes these encoded values from real folio pointers, and the lookup returns them without attempting to raise a reference count. Shadows are useful because readahead can consult them to estimate whether a folio was recently accessed, which feeds the workingset accounting stored in `readahead_control._workingset`.

Invalidation is the mirror of insertion. The address space's `invalidate_lock` is a read-write semaphore: readers take it for the duration of a fill or a readahead pass, and a truncate or hole-punch takes it exclusively so that no new folio can be instantiated while blocks are being removed. This is why `filemap_readahead()` and `filemap_update_page()` both take the shared lock. The xarray lock protects the tree structure itself, while the invalidate lock protects the relationship between cache entries and filesystem block mappings. Confusing the two would allow a read to repopulate a range that truncate is in the middle of discarding.

The retry protocol in `filemap_get_pages()` ties these together. `AOP_TRUNCATED_PAGE` is not an error in the usual sense; it is a request to restart the lookup from the top. The helper's `retry` label at `mm/filemap.c:2729` rechecks for a fatal signal, re-reads the batch, and tries again. The same value is used when a folio loses its mapping during `filemap_update_page()` or when `filemap_create_folio()` loses an insertion race. Treating truncation as a retry rather than a failure is what makes concurrent truncate and read safe without a global lock around the entire read.

## 19.4 Readahead

### 19.4.1 The readahead window

Readahead is the prediction that data near the current offset will be needed soon. The kernel keeps a window per open file in `struct file_ra_state`. `start` and `size` describe the current window, `async_size` marks the speculative tail, `ra_pages` is the device and file-system limit from the backing device's `ra_pages`, and `order` is the folio order to use. Sequential access grows the window up to `ra_pages`; a random access resets it. The window is stored in the `struct file` produced by `open()`, so each opener has independent readahead state even when several processes read the same inode.

The adaptive behavior is what makes readahead useful across access patterns. When a read falls inside the current window and advances toward the sequential tail, the window is expanded and `start` moves forward; the next asynchronous trigger then fetches a larger region. When a read falls outside the window, the state is treated as a miss: `mmap_miss` is advanced for mapped access, and the window is rebuilt around the new position rather than continuing to fetch pages for a pattern that has ended. `async_size` is the lookahead boundary: folios before it are fetched because the reader is expected to reach them, and folios in the tail are marked with the readahead flag so that reaching one triggers the next asynchronous expansion. That is why `filemap_readahead()` is called from the last folio of a batch rather than from the first.

The `order` field interacts with the folio work. A mapping that supports large folios can raise the order so that one allocation covers several pages of the window, reducing the number of xarray entries and I/O submissions. `page_cache_ra_order()` reads this field and clamps it against the mapping's maximum order and the window size. The `readahead_control` object carries `dropbehind` when `IOCB_DONTCACHE` is set, which marks the fetched folios for immediate reclaim after the read instead of leaving them cached. The `VM_READAHEAD_PAGES` constant at `include/linux/pagemap.h:1426` defines the default readahead size as 128 KiB expressed in pages.

### 19.4.2 Synchronous and asynchronous entry points

The two entry points are `page_cache_sync_ra()` at `mm/readahead.c:577` and `page_cache_async_ra()` at `mm/readahead.c:653`. Synchronous readahead is called when the requested folio is absent and the reader is about to wait; it may grow the window and submit I/O for the current range. Asynchronous readahead is triggered by the readahead flag on a folio the reader has just found; it extends the window ahead of the current request without delaying the reader. The distinction is encoded in `filemap_get_pages()`: the empty-batch path calls the synchronous entry point, while the readahead-flag path calls `filemap_readahead()`, which in turn calls the asynchronous entry point.

### 19.4.3 Unbounded readahead

`page_cache_ra_unbounded()` is defined at `mm/readahead.c:222`. It is used when the caller knows exactly how many pages to fetch and does not want the adaptive window logic. It computes the starting index, aligns it to the mapping's minimum folio order, saves the no-fs allocation context with `memalloc_nofs_save()`, and takes `filemap_invalidate_lock_shared()`. It then preallocates folios in a loop: `xa_load()` checks whether each index is already present; a present folio causes the current batch to be submitted with `read_pages()` before continuing. A missing folio is allocated with `ractl_alloc_folio()` and inserted with `filemap_add_folio()`. The `mark` index is where `folio_set_readahead()` is applied, marking the start of the speculative region. After the loop, `read_pages()` submits the I/O, the invalidate lock is released, and the allocation context is restored.

### 19.4.4 Ordered readahead

`page_cache_ra_order()` is defined at `mm/readahead.c:481`. It is the variant that tries to allocate large folios. It first checks `mapping_large_folio_support()`; without it, `ra->order` is set to zero and the function falls back to the ordinary path. With support, the requested order is clamped by `mapping_max_folio_order()`, by the logarithm of the window size, and raised to at least the mapping's minimum order. The loop walks from the starting index to the end of the window, reducing the order when the index is not aligned or when a large folio would cross end of file, and calls `ra_alloc_folio()` for each entry. `read_pages()` submits the batch at the end. If an error left gaps, the function falls through to the regular readahead path so those gaps are still filled. This function is called from `mm/filemap.c:3387` and `mm/filemap.c:3455`, the two mapped-read paths that benefit from large folios.

The readahead material is deliberately concise here. The reader path that consumes these folios is the subject of [15-process-address-space.md](15-process-address-space.md); this chapter's responsibility is to explain how the folios enter the cache.

## 19.5 Dirty tracking

### 19.5.1 Marking a folio dirty

`folio_mark_dirty()` is defined at `mm/page-writeback.c:2774`. It obtains the folio's mapping with `folio_mapping()` and, when the mapping is present, clears the reclaim hint if necessary and calls `mapping->a_ops->dirty_folio(mapping, folio)`. For an anonymous or swap folio with no mapping, it calls `noop_dirty_folio()`. The function returns true if the folio was newly dirtied. `folio_mark_dirty_lock()` at `mm/page-writeback.c:2809` wraps it with `folio_lock()` and `folio_unlock()` for callers that cannot otherwise guarantee the folio is stable.

The generic filesystem implementation is `filemap_dirty_folio()` at `mm/page-writeback.c:2705`. It first uses `folio_test_set_dirty()` to set the folio's dirty flag and detect whether it was already dirty; if it was, the function returns false. For a newly dirty folio it calls `__folio_mark_dirty()` and then `__mark_inode_dirty()` with `I_DIRTY_PAGES` when the mapping has a host inode. `__folio_mark_dirty()` at `mm/page-writeback.c:2665` does the xarray side: it takes `xa_lock_irqsave()` on `mapping->i_pages`, checks that the folio still has a mapping, calls `folio_account_dirtied()` for statistics, and sets `PAGECACHE_TAG_DIRTY` with `__xa_set_mark()` at the folio's index. The lock makes the flag update and the tag update atomic with respect to a writeback walk.

`folio_account_dirtied()` at `mm/page-writeback.c:2605` is where the accounting and the throttling handoff live. It calls `inode_attach_wb()` to associate the inode with a writeback object, updates `NR_FILE_DIRTY`, `NR_ZONE_WRITE_PENDING`, and `NR_DIRTIED` node statistics, updates the writeback object's `WB_RECLAIMABLE` and `WB_DIRTIED` counters, accounts the write to the task, and increments `current->nr_dirtied`. That last field is what later drives `balance_dirty_pages_ratelimited()`.

### 19.5.2 Dirty tags and inode state

Dirty state has two representations because they serve different purposes. The folio flag is cheap to test and is the authoritative bit used by `folio_clear_dirty_for_io()`. The xarray tag is a search index: `mapping_tagged(mapping, PAGECACHE_TAG_DIRTY)` lets a caller skip a mapping entirely when it has no dirty folios. `filemap_writeback()` at `mm/filemap.c:369` uses exactly this test before calling into the filesystem. On the inode side, `I_DIRTY_PAGES` is the corresponding flag; `__mark_inode_dirty()` places the inode on the appropriate writeback list. The three levels — folio flag, xarray tag, inode flag — are kept consistent by the helpers described here, and the consistency protocol is why `__writeback_single_inode()` re-checks the xarray tag after clearing the inode flags.

The accounting performed while marking dirty is more than a counter increment. `folio_account_dirtied()` at `mm/page-writeback.c:2605` updates `NR_FILE_DIRTY` through `lruvec_stat_mod_folio()` and `NR_ZONE_WRITE_PENDING` through `__zone_stat_mod_folio()`, using the folio's page count so a large folio contributes all of its pages. It records `NR_DIRTIED` at the node level and updates the writeback object's `WB_RECLAIMABLE` and `WB_DIRTIED` counters. It accounts the write to the task with `task_io_account_write()` and increments `current->nr_dirtied`, which is the counter that the ratelimited throttle checks. The corresponding cleanup happens in `folio_clear_dirty_for_io()` at `mm/page-writeback.c:2868`, which subtracts the same statistics at lines 2916-2920 under the writeback object's lock.

The tag-based write pass has its own helper. `tag_pages_for_writeback()` at `mm/page-writeback.c:2347` walks a range of the xarray and moves the `PAGECACHE_TAG_DIRTY` mark to `PAGECACHE_TAG_TOWRITE`, so that a subsequent pass writes only the folios present at the start of the pass. The `tagged_writepages` flag in `struct writeback_control` tells the filesystem to use this mechanism, which avoids a livelock where a folio redirtied during writeback would be written again indefinitely. The `TOWRITE` mark is cleared when `folio_start_writeback()` is called without `keep_write`, closing the loop. The same tag walk is used by the `range_cyclic` mode, where `mapping->writeback_index` is advanced to the next folio after each batch so that successive passes sweep the whole mapping without restarting at index zero every time.

### 19.5.3 Clearing dirty for I/O

Before a folio is submitted, the filesystem calls `folio_clear_dirty_for_io()` at `mm/page-writeback.c:2868`. The function requires the folio to be locked. For a mapping that can write back, it calls `folio_mkclean()` to clear dirty bits in any page tables that map the folio, and if that changed a mapping it calls `folio_mark_dirty()` so the filesystem can observe the dirty state through its own method. It then obtains the writeback object with `unlocked_inode_to_wb_begin()`, clears the folio's dirty bit with `folio_test_clear_dirty()`, decrements the dirty statistics, and updates the `WB_RECLAIMABLE` counter. It deliberately leaves the xarray `PAGECACHE_TAG_DIRTY` tag set while the folio is locked, so that a concurrent data-integrity writeback can still find the folio. The comment at `mm/page-writeback.c:2854-2867` explains this intentional incoherence.

### 19.5.4 Writeback tags and completion accounting

When I/O actually starts, the filesystem calls `folio_start_writeback()`, which is the public macro at `include/linux/page-flags.h:843` mapping to `__folio_start_writeback()` at `mm/page-writeback.c:2991`. That function sets the folio's writeback flag, sets `PAGECACHE_TAG_WRITEBACK` in the xarray under `xas_lock_irqsave()`, updates the `WB_WRITEBACK` counter, and clears the dirty tag if the folio is no longer dirty. It also clears `PAGECACHE_TAG_TOWRITE` unless the `keep_write` argument is true, which is how a tag-based write pass avoids revisiting the same folio.

On completion, `__folio_end_writeback()` at `mm/page-writeback.c:2954` clears `PAGECACHE_TAG_WRITEBACK`, decrements `WB_WRITEBACK`, and calls `__wb_writeout_add()` with the number of pages. `__wb_writeout_add()` at `mm/page-writeback.c:572` updates the `WB_WRITTEN` counter and calls `wb_domain_writeout_add()` for the global domain. The cgroup-domain part of that function is guarded by `mem_cgroup_wb_domain()`, which is the stub at `include/linux/memcontrol.h:1649` returning NULL when `CONFIG_CGROUP_WRITEBACK` is not set, so the reference build records only the global completion. In 7.4 `__folio_end_writeback()` passes the folio's page count directly, so there is no separate single-page writeout-increment wrapper; writeout-completion accounting is consolidated in `__wb_writeout_add()`.

## 19.6 Writeback submission

### 19.6.1 The filemap writeout family

`filemap_writeback()` at `mm/filemap.c:369` is the common internal entry point. It builds a `struct writeback_control` with the caller's `sync_mode`, byte range, and optional page budget; checks `mapping_can_writeback()` and `mapping_tagged(mapping, PAGECACHE_TAG_DIRTY)`; attaches the inode with `wbc_attach_fdatawrite_inode()`; calls `do_writepages()`; and detaches the inode. The early return on an untagged mapping is important: a data-integrity sync on a clean file does no I/O at all. In 7.4 the earlier split between a writeback-control entry and a range helper has been folded into this single static helper.

Five thin wrappers call it. `filemap_fdatawrite_range()` at `mm/filemap.c:408` covers a byte range with `WB_SYNC_ALL`; `filemap_fdatawrite()` at `mm/filemap.c:415` covers the whole file with `WB_SYNC_ALL`. `filemap_flush_range()` at `mm/filemap.c:432` uses `WB_SYNC_NONE` for a range; `filemap_flush()` at `mm/filemap.c:448` covers the whole file with `WB_SYNC_NONE` and is described as a mostly non-blocking flush that is not suitable for data-integrity purposes. `filemap_flush_nr()` at `mm/filemap.c:459` additionally passes a `nr_to_write` budget and is exported only to the btrfs module (`CONFIG_BTRFS_FS` is NOT SET in the reference build). The older non-integrity range-kick helper name is gone in 7.4; callers choose the mode, range, and budget explicitly through these wrappers.

### 19.6.2 do_writepages and the filesystem handoff

`do_writepages()` at `mm/page-writeback.c:2551` is the generic dispatcher. It returns immediately if `nr_to_write` is exhausted, obtains the writeback object with `inode_to_wb_wbc()`, and calls the bandwidth-estimation start hook. In a loop it calls `mapping->a_ops->writepages(mapping, wbc)` when that method exists, or returns success for mappings without one. If the filesystem returns `-ENOMEM` in `WB_SYNC_ALL` mode, the loop calls `reclaim_throttle()` on the local node and retries; in other modes it breaks. Finally, it refreshes the bandwidth estimate when the sampling interval has elapsed. The `writeback_iter()` helper at `mm/page-writeback.c:2462` is what a filesystem's `writepages` method uses to walk the tagged folios; it advances `mapping->writeback_index` when `range_cyclic` is set and releases the folio batch on completion.

### 19.6.3 Waiting and error reporting

Submitting I/O is not the same as completing it. `filemap_fdatawait_range()` at `mm/filemap.c:554` walks the folios under writeback in a byte range, waits on each with `folio_wait_writeback()`, and returns the address space's error status via `filemap_check_errors()`. The error status is cleared by this call, so the caller must handle the returned value. `filemap_fdatawait_range_keep_errors()` at `mm/filemap.c:576` is the variant for system-wide and filesystem-wide flushers that must not consume the error. `filemap_fdatawait()` is the whole-file static inline at `include/linux/pagemap.h:48`, implemented as `filemap_fdatawait_range(mapping, 0, LLONG_MAX)`. The writeback error itself is stored in `mapping->wb_err` and is also mirrored into `struct file` as `f_wb_err` so that each descriptor can observe errors relative to the point at which it was opened.

### 19.6.4 Data-integrity synchronization

A data-integrity operation such as `fsync()` is not satisfied by submission alone. The canonical sequence is: start writeback with `WB_SYNC_ALL`, then wait for completion, then check errors. The `filemap_fdatawrite()` wrapper uses `WB_SYNC_ALL` over the whole file, and the matching `filemap_fdatawait()` waits over the whole file. The `WB_SYNC_ALL` mode changes the behavior of the writeback walk in two ways. First, `writeback_chunk_size()` at `fs/fs-writeback.c:1989` sets the page budget to `LONG_MAX`, because an integrity pass must not stop after a partial batch. Second, a folio already under writeback is waited upon rather than skipped, so the walk cannot return while dirty data is still in flight.

The same mode is used inside `__writeback_single_inode()` at `fs/fs-writeback.c:1803`: after `do_writepages()` returns, a `WB_SYNC_ALL` pass that is not part of `sync(2)` calls `filemap_fdatawait()` so that data I/O completes before the filesystem writes inode metadata. The exception for `sync(2)` is deliberate, because that path has its own external completion and uses the filesystem's `sync_fs` method to guarantee metadata consistency. The ordering rule — data before metadata — is what prevents a crash from leaving an inode pointing at blocks that were never written.

Error reporting is deliberately sticky. A writeback failure sets an error bit in `mapping->flags` through the error path, and `filemap_check_errors()` at `mm/filemap.c:345` maps `AS_EIO` to `-EIO` and `AS_ENOSPC` to `-ENOSPC`. The `wb_err` sequence counter records the error in a way that multiple waiters can each observe it once, and the per-file cursor means a descriptor that opened before the error can still report it. This is why the non-consuming wait variant exists for system flushers: consuming an error in a background pass would hide it from the application that actually needs to know its write failed.

## 19.7 Dirty throttling

### 19.7.1 Thresholds and ratios

Throttling is driven by two global thresholds and one hard limit. `global_dirty_limits()` at `mm/page-writeback.c:419` fills a `struct dirty_throttle_control` with `GDTC_INIT_NO_WB`, sets `avail` from `global_dirtyable_memory()`, and calls `domain_dirty_limits()` at `mm/page-writeback.c:346` to produce `bg_thresh` and `thresh`. The defaults in `mm/page-writeback.c` are a background ratio of 10, a dirty ratio of 20, a writeback interval of 500 centiseconds, and an expire interval of 3000 centiseconds. The ratio and byte forms are counterparts; writing one clears the other. `node_dirty_ok()` at `mm/page-writeback.c:466` checks whether a NUMA node is within its dirty limit by summing `NR_FILE_DIRTY` and `NR_WRITEBACK`. The sysctl interface that exposes these tunables is documented in `Documentation/admin-guide/sysctl/vm.rst`.

### 19.7.2 The ratelimited entry point

Processes that dirty memory call `balance_dirty_pages_ratelimited()` at `mm/page-writeback.c:2102`, which forwards to `balance_dirty_pages_ratelimited_flags()`. That function periodically checks the global dirty state and calls `balance_dirty_pages()` only when `current->nr_dirtied` has reached a computed ratelimit. The ratelimit adapts to the number of dirtying tasks and to leaked dirty pages from exited tasks, so that many short-lived writers cannot escape throttling. The per-task counter is incremented in `folio_account_dirtied()` and reset after a throttle pause. This arrangement keeps the common dirty path cheap while still bounding how far a task can outrun the flusher.

### 19.7.3 balance_dirty_pages

`balance_dirty_pages()` is defined as a static function at `mm/page-writeback.c:1793`. It builds a global dirty-throttle control and a memcg control; under the reference build `mdtc_valid()` returns false, so only the global control is used. In its loop it reads `NR_FILE_DIRTY`, calls `balance_domain_limits()`, and starts background writeback with `wb_start_background_writeback()` when the count exceeds the background threshold and writeback is not already in progress. If the system is in the free-running region below the thresholds, it sets `current->nr_dirtied_pause` from the domain poll interval and returns without sleeping.

When throttling is needed, it computes the task's dirtying rate from `wb->dirty_ratelimit` and the control's `pos_ratio`, then derives a period and a pause. `wb_max_pause()` at `mm/page-writeback.c:1557` bounds the pause using the estimated write bandwidth and the object's dirty count, with a safety ratio that keeps a small pool of dirty pages from leaving the device idle. `wb_min_pause()` at `mm/page-writeback.c:1576` sets a lower bound based on the logarithm of the average write bandwidth and the dirty ratelimit, scaled up for concurrent dirtiers so that CPU time is not wasted on very short sleeps. If the pause is below the minimum, the function compensates through virtual time and exits; otherwise it sets the task state to `TASK_KILLABLE`, records `bdi->last_bdp_sleep`, and calls `io_schedule_timeout()`. The `BDP_ASYNC` flag makes the function return `-EAGAIN` instead of sleeping, which is used by asynchronous write paths. The loop repeats while the writeback object still has too much dirty data, a fatal signal is pending, or the task's rate is zero, and it breaks once the task's rate is nonzero and the object is under its error margin.

The ratelimit that decides when to call the throttler is itself adaptive. `ratelimit_pages` starts at 32 near the top of `mm/page-writeback.c`, and `writeback_set_ratelimit()` at `mm/page-writeback.c:2196` recalculates it at line 2204 from the global dirty threshold divided by the number of online CPUs and a factor of 32, with a floor of 16. The function and its comment at `mm/page-writeback.c:2188-2208` explains why: if the per-task ratelimit were too high, many CPUs dirtying at once would collectively overshoot the dirty threshold before any of them checked in. The per-CPU `bdp_ratelimits` counter accumulates pages dirtied by tasks on that CPU and is reset when a task reaches its limit; the `dirty_throttle_leaks` counter absorbs pages dirtied by tasks that exited before throttling, so short-lived processes cannot escape their share of the back pressure.

The important structural point is that throttling is per writeback object and per domain, but only the global domain exists in the reference build. The memcg-domain comparisons that would choose the lower position ratio are present in the source but are unreachable because `mdtc` is NULL. Bandwidth estimates are refreshed with `__wb_update_bandwidth()` when the sampling interval elapsed.

### 19.7.4 wb_over_bg_thresh

`wb_over_bg_thresh()` at `mm/page-writeback.c:2146` answers whether background writeback should continue for a writeback object. It builds a global control and a memcg control, calls `domain_over_bg_thresh()` on the global control, and only consults the memcg control when `mdtc_valid()` is true. In the reference build that second check is skipped. `domain_over_bg_thresh()` compares both the domain-wide dirty count against the background threshold and the per-object dirty count against the object's background threshold, so a device can stop writing when its own queue is clean even if the machine as a whole is still dirty.

### 19.7.5 Tunables and their meaning

`dirty_background_ratio` and `dirty_background_bytes` set the point at which flusher threads start; `dirty_ratio` and `dirty_bytes` set the point at which a dirtying task throttles itself; `dirty_expire_centisecs` defines when dirty data is old enough for periodic writeback; and `dirty_writeback_centisecs` defines the flusher wakeup interval, where zero disables periodic writeback. These are declared in `mm/page-writeback.c` and exposed through the sysctl handlers under `#ifdef CONFIG_SYSCTL`. In 7.4 `CONFIG_SYSCTL` is a boolean at `fs/proc/Kconfig:83-84` with `default y` and a dependency on the proc filesystem.

The older proc-sysctl symbol is no longer defined in the tree; `CONFIG_PROC_FS` is defined at `fs/proc/Kconfig:2-31`. The documentation for each tunable is in `Documentation/admin-guide/sysctl/vm.rst`.

## 19.8 The writeback worker

### 19.8.1 Work items and the workqueue

Writeback work is described by `struct wb_writeback_work` at `fs/fs-writeback.c:38`. It carries a page budget `nr_pages`, an optional superblock pointer, the `sync_mode`, the `for_kupdate`, `for_background`, `for_sync`, `range_cyclic`, and `tagged_writepages` flags, and a `reason` from `enum wb_reason` at `include/linux/backing-dev-defs.h:46`. The reasons include `WB_REASON_BACKGROUND`, `WB_REASON_PERIODIC`, `WB_REASON_SYNC`, and `WB_REASON_VMSCAN`, which is how an operator can tell why a writeback pass was started.

Requests are queued on `wb->work_list` and run by `wb_workfn()` on `bdi_wq`. The worker is a delayed work item, `wb->dwork`, so it can be scheduled both immediately and after the writeback interval. A separate delayed item, `wb->bw_dwork`, handles bandwidth estimation. The comment at `mm/backing-dev.c:35` states that `bdi_wq` serves all asynchronous writeback tasks, and the `WQ_MEM_RECLAIM` flag at `mm/backing-dev.c:494` is what allows it to run during reclaim.

### 19.8.2 wb_workfn and wb_do_writeback

`wb_workfn()` at `fs/fs-writeback.c:2506` is the workqueue callback. It sets a worker description with `set_worker_desc()`, then in the normal path loops on `wb_do_writeback()` until the work list is empty. If the worker is a rescuer and the writeback object is still registered, it instead performs a bounded pass of 1024 pages through `writeback_inodes_wb()` so it does not monopolize the emergency worker. At the end it re-arms itself: if work remains it calls `wb_wakeup()`; otherwise, if the object still has dirty I/O and periodic writeback is enabled, it calls `wb_wakeup_delayed()`.

`wb_do_writeback()` at `fs/fs-writeback.c:2470` sets `WB_writeback_running`, drains the work list with `get_next_work_item()`, calling `wb_writeback()` for each item and `finish_writeback_work()` afterwards. It then checks three implicit sources of work: `wb_check_start_all()` for a flush-everything request, `wb_check_old_data_flush()` for the periodic expiry pass, and `wb_check_background_flush()` for the threshold-driven pass. The last of these builds a `WB_SYNC_NONE` work with `for_background` set when `wb_over_bg_thresh()` reports dirty data. The function clears `WB_writeback_running` before returning.

### 19.8.3 wb_writeback

`wb_writeback()` at `fs/fs-writeback.c:2253` executes one work item. It starts a block plug with `blk_start_plug()` so that the I/O submitted by several inodes can be merged, then loops while `work->nr_pages` remains positive. Background and kupdate work yield to other queued work so that a synchronous request can proceed. Background work stops once `wb_over_bg_thresh()` is false. Under `wb->list_lock`, an empty `b_io` list is refilled from `b_dirty` with `queue_io()`; for kupdate work the cutoff is `dirty_expire_interval` in the past, and for background work it is the current time. It then calls `writeback_sb_inodes()` when the work names a superblock, or `__writeback_inodes_wb()` otherwise. Progress is measured by the reduction in `work->nr_pages`; if no progress was made and `b_more_io` is empty the loop exits, otherwise it waits on an inode with `inode_sleep_on_writeback()`. The plug is flushed with `blk_finish_plug()` on exit.

### 19.8.4 Walking the inode lists

`__writeback_inodes_wb()` at `fs/fs-writeback.c:2182` walks `wb->b_io`, takes a shared superblock lock for each inode, and calls `writeback_sb_inodes()`. A failure to take the superblock lock causes the inode to be moved back to the dirty tail with `redirty_tail()` rather than busy-retried. `writeback_inodes_wb()` at `fs/fs-writeback.c:2216` is the caller-facing wrapper that builds a `WB_SYNC_NONE` work, plugs, locks the list, queues I/O if needed, and calls `__writeback_inodes_wb()`.

The movement between lists is done by `queue_io()` at `fs/fs-writeback.c:1610`. It requires `wb->list_lock` to be held, splices `b_more_io` back onto the front of `b_io`, and calls `move_expired_inodes()` twice: once on `b_dirty` with the work's `dirtied_before` cutoff, and once on `b_dirty_time` with the lazytime cutoff, which is `jiffies` minus `dirtytime_expire_interval * HZ` unless the work is a sync. Any movement calls `wb_io_lists_populated()` to mark the object as having work. The `redirty_tail()` helper at `fs/fs-writeback.c:1503` updates an inode's `dirtied_when` and moves it to the tail of `b_dirty`, which both avoids a busy loop and preserves the ordering that the expiry pass depends on. `requeue_io()` at `fs/fs-writeback.c:1513` moves an inode to `b_more_io` so it can be retried after the current scan.

The per-inode page budget comes from `writeback_chunk_size()` at `fs/fs-writeback.c:1989`. For `WB_SYNC_ALL` or tagged writeback it returns `LONG_MAX`, because an integrity pass must finish the inode in one go. For ordinary background writeback it takes the minimum of half the estimated write bandwidth and a fraction of the global dirty limit, clamps it to the work's remaining budget, and rounds down to `MIN_WRITEBACK_PAGES`. This keeps a single fast device from monopolizing the flusher and gives each pass a bounded amount of work.

`writeback_sb_inodes()` at `fs/fs-writeback.c:2026` is where an inode is selected and prepared. It builds a `struct writeback_control` from the work item, computing the `dirtied_before` cutoff for kupdate work. While `b_io` is non-empty it examines the tail inode: inodes from another superblock are redirtied or cause a break, inodes that are new or being freed are redirtied, and inodes already under `I_SYNC` are either requeued with `requeue_io()` for non-integrity writeback or waited on for `WB_SYNC_ALL`. The chosen inode gets `I_SYNC`, is attached to the writeback control with `wbc_attach_and_unlock_inode()`, and is passed to `__writeback_single_inode()`. The work's page budget is reduced by the pages actually written, and the loop continues until the budget or the list is exhausted.

### 19.8.5 The single-inode handoff

`__writeback_single_inode()` at `fs/fs-writeback.c:1803` is the point where the worker enters the generic page-cache writeout code. It calls `do_writepages(mapping, wbc)` first. For `WB_SYNC_ALL` writeback that is not part of `sync(2)`, it then calls `filemap_fdatawait()` so that data is complete before metadata is written. It handles lazy-time inode expiration, clears the inode's dirty flags under `i_lock`, and re-checks `mapping_tagged(mapping, PAGECACHE_TAG_DIRTY)` before deciding whether `I_DIRTY_PAGES` must be reinstated. Finally it calls the filesystem's `write_inode()` method when flags other than `I_DIRTY_PAGES` were set. The ordering — data first, then metadata, then flag reconciliation — is the core correctness rule of the whole writeback path.

### 19.8.6 Dirty-page writeback sequence diagram

The following sequence diagram shows one background writeback pass from the workqueue callback to the block layer and back. It names the functions that own each step and the file that defines each one.

```mermaid
sequenceDiagram
    participant WQ as bdi_wq worker
    participant WB as wb_workfn (fs/fs-writeback.c)
    participant DO as wb_do_writeback (fs/fs-writeback.c)
    participant WD as wb_writeback (fs/fs-writeback.c)
    participant SI as writeback_sb_inodes (fs/fs-writeback.c)
    participant ONE as __writeback_single_inode (fs/fs-writeback.c)
    participant DP as do_writepages (mm/page-writeback.c)
    participant FS as a_ops->writepages (filesystem)
    participant MM as folio writeback helpers (mm/page-writeback.c)
    participant BLK as block layer (ch20)

    WQ->>WB: run delayed_work wb->dwork
    WB->>DO: wb_do_writeback(wb)
    DO->>DO: get_next_work_item() drains work_list
    DO->>WD: wb_writeback(wb, work)
    WD->>WD: queue_io() moves b_dirty to b_io
    WD->>SI: writeback_sb_inodes(sb, wb, work)
    SI->>SI: set I_SYNC, wbc_attach_and_unlock_inode()
    SI->>ONE: __writeback_single_inode(inode, wbc)
    ONE->>DP: do_writepages(mapping, wbc)
    DP->>FS: mapping->a_ops->writepages(mapping, wbc)
    FS->>MM: folio_clear_dirty_for_io()
    FS->>MM: folio_start_writeback()
    FS->>BLK: submit dirty folios as I/O
    BLK-->>MM: I/O completion -> __folio_end_writeback()
    MM->>MM: __wb_writeout_add(wb, nr)
    FS-->>DP: writepages returns
    DP-->>ONE: pages written
    ONE->>ONE: reconcile I_DIRTY_PAGES, write_inode()
    ONE-->>SI: done, clear I_SYNC
    SI-->>WD: total_wrote
    WD-->>DO: pages written
    DO-->>WB: wrote
    WB->>WB: wb_wakeup_delayed() if dirty I/O remains
```

### 19.8.7 Backing-device registration and worker lifecycle

`bdi_init()` at `mm/backing-dev.c:1008` initializes a `struct backing_dev_info`—its refcount, ratio limits, list heads, wait queue, and timestamp—and then calls `cgwb_bdi_init(bdi)`. Under the reference build, where `CONFIG_CGROUP_WRITEBACK` is not set, `cgwb_bdi_init()` at `mm/backing-dev.c:989` calls `wb_init(&bdi->wb, bdi, GFP_KERNEL)` on the embedded root writeback object; it therefore initializes that root wb rather than being a no-op, and no cgroup writeback hierarchy is created. The no-op backing device is the statically allocated global `noop_backing_dev_info` object in `mm/backing-dev.c`, which `inode_to_bdi()` at `mm/backing-dev.c:1203` returns when no inode is supplied. `default_bdi_init()` at `mm/backing-dev.c:492-500` is a `subsys_initcall` that creates the global `bdi_wq` workqueue with `WQ_MEM_RECLAIM | WQ_UNBOUND | WQ_SYSFS`; it does not create a default backing device. `WQ_UNBOUND` matters because writeback is per device, not per CPU; a worker should not be pinned to the CPU that happened to queue the work. `WQ_MEM_RECLAIM` reserves a worker so that writeback can run while memory is under pressure.

A wakeup goes through `wb_wakeup()` at `fs/fs-writeback.c:132`, which queues the object's `dwork` on `bdi_wq` with zero delay, or `wb_wakeup_delayed()` at `fs/fs-writeback.c:154`, which uses `dirty_writeback_interval`. The delayed form is what `wb_workfn()` uses at the end of a pass when dirty I/O remains, so periodic flushing emerges from the worker rescheduling itself rather than from a separate timer for each device. `wb_start_background_writeback()` at `include/linux/backing-dev.h:39` is called from `balance_dirty_pages()` when the background threshold is crossed; it wakes the flusher immediately so that a dirtying task does not have to wait for the periodic interval.

The worker also has a safety behavior for the rescuer case. When the workqueue cannot get enough ordinary workers and the callback runs from the emergency rescuer, `wb_workfn()` deliberately limits itself to a bounded pass of 1024 pages through `writeback_inodes_wb()` and then re-queues if needed. This prevents a single saturated device from consuming the workqueue's emergency capacity, which is reserved for recovery paths. The same function sets a worker description with `set_worker_desc()` so that a hung writeback worker is identifiable in a kernel dump.

## 19.9 Interactions with other subsystems

### 19.9.1 VFS objects

The page cache is reached through the VFS object graph developed in [18-virtual-filesystem.md](18-virtual-filesystem.md). A `struct file` carries `f_mapping`, which normally points to the inode's `i_mapping`; a descriptor-based read therefore reaches the same `struct address_space` as a memory mapping of the same inode. The `host` field of the address space points back to the inode, and that link is what lets a dirty folio cause the inode to be placed on a writeback list. This chapter does not redefine superblocks, dentries, or mounts; it starts from the already-resolved file and follows its mapping.

### 19.9.2 Folios and physical memory

The unit cached here is defined in [13-physical-memory.md](13-physical-memory.md). Folio allocation, order selection, and the relationship between a folio and its base pages belong to that chapter; this chapter uses `folio_nr_pages()`, `folio_size()`, and the folio flags as given. The reclaim side of the relationship is in [16-reclaim-and-swap.md](16-reclaim-and-swap.md): reclaim chooses folios to evict, while writeback chooses dirty folios to clean, and the two meet through the `PAGECACHE_TAG_WRITEBACK` flag and the `WB_RECLAIMABLE` statistics.

### 19.9.3 RCU

The lookup path in `filemap_get_entry()` uses `rcu_read_lock()`, `xas_load()`, and `xas_reload()` to observe a folio without taking the xarray lock on the hot path. The guarantee that an RCU-protected object is not freed while a read-side critical section is active is the synchronization primitive described in [12-synchronization.md](12-synchronization.md). This is a consumer relationship: the page cache uses RCU but does not define it.

### 19.9.4 Reclaim and swap

Reclaim and writeback are distinct subsystems with a shared boundary. When reclaim evicts a clean folio, the xarray entry becomes a shadow entry that readahead can use to reconstruct access history. When reclaim evicts a dirty folio, it must first write it back, and that request enters the writeback machinery through the same backing device. Swap folios are a special case: `__folio_mark_dirty()` warns against swap-cache and shmem mappings because swap writeback is LRU-based rather than using the dirty tag. The full reclaim policy is in [16-reclaim-and-swap.md](16-reclaim-and-swap.md).

### 19.9.5 The block layer

The last generic step before storage is `blk_start_plug()` in `wb_writeback()` and the filesystem's `writepages` submission. The block layer merges, schedules, and completes those requests; its own data structures and I/O scheduler are the subject of [20-block-layer.md](20-block-layer.md). Completion returns through the folio writeback helpers, which decrement `WB_WRITEBACK` and add writeout completions to the global domain.

### 19.9.6 Filesystems

Every filesystem that caches file data supplies a `struct address_space_operations` table. The quality of its `writepages` method determines how efficiently the generic writeback machinery can be used. Filesystem-specific layout, journaling, and allocation are covered in [21-filesystems.md](21-filesystems.md); this chapter stops at the generic interface and the state transitions that the filesystem must honor.

### 19.9.7 File I/O and syscall context

A read or write system call first resolves a descriptor to a `struct file` and then invokes the file operations that lead to `filemap_read()` or the write path; that entry sequence is described in [06-system-calls-and-entry.md](06-system-calls-and-entry.md). Asynchronous descriptor-based I/O builds on the same objects and is the subject of [22-file-io-and-io-uring.md](22-file-io-and-io-uring.md). This chapter owns the cache and writeback behavior that those paths ultimately rely on.

### 19.9.8 Then and now

> **Then and now:** The original 2.6-era account of the page cache described an array of `struct page` objects indexed by a radix tree, with dirty state tracked by per-page flags and, for many filesystems, individual buffer heads marking which blocks of a page needed writeout. In 7.4 the unit of caching is the folio, a group of contiguous pages treated as one object, and the radix tree has been replaced by the xarray with its explicit cursor and mark API. The writeout helpers have been renamed and split by purpose: the generic entry point is now `filemap_writeback()` behind the `filemap_fdatawrite*` and `filemap_flush*` wrappers with explicit `WB_SYNC_ALL` or `WB_SYNC_NONE` modes, and writeout-completion accounting is consolidated in `__wb_writeout_add()`. The conceptual sequence — find the entry, mark it dirty, find it again in a tag walk, submit it, wait for it — is unchanged; the objects and the names that implement it are not.

## 19.10 Configuration summary

The following table states the configuration facts used in this chapter. All states are for the upstream `arch/x86/configs/x86_64_defconfig` on x86-64 and were checked against the 7.4 source tree.

| Symbol | Definition or build anchor | Reference state | Meaning here |
|---|---|---|---|
| `CONFIG_MEMCG` | `init/Kconfig:881-890`, defaultless `bool` | not set | Absent from the defconfig and no select chain enables it; therefore the cgroup writeback domain does not exist. |
| `CONFIG_BLK_CGROUP` | `init/Kconfig:922-943`, `default n` | =y | Set explicitly at `arch/x86/configs/x86_64_defconfig:15`; enables the block I/O controller, but is not sufficient for cgroup writeback. |
| `CONFIG_CGROUP_WRITEBACK` | `init/Kconfig:944-948`, `default y`, depends on `MEMCG && BLK_CGROUP` | not set | The `default y` is ineffective because its `MEMCG` dependency is not set; the compiled branch is the non-cgroup branch at `mm/page-writeback.c:182-216`. |
| `CONFIG_TRANSPARENT_HUGEPAGE` | absent from the defconfig | not set | Named only to explain that the older read-only THP-for-page-cache counter and its config guard were removed in 7.4. |
| `CONFIG_SYSCTL` | `fs/proc/Kconfig:83-84`, depends on the proc filesystem | enabled by `default y` | Replaces the former proc-sysctl symbol in 7.4; the sysctl handlers in `mm/page-writeback.c` are compiled. |
| `CONFIG_PROC_FS` | `fs/proc/Kconfig:2-31` | enabled by `default y` | Required by the sysctl option; provides `/proc` including `/proc/sys`. |

The conditional polarity was checked directly rather than inferred. The `#ifdef CONFIG_CGROUP_WRITEBACK` branch in `mm/page-writeback.c` defines `mdtc_valid()` at line 135 and the other memcg-domain helpers through line 180; the `#else` at line 182 opens the compiled branch at lines 184-215, where `mdtc_valid()` returns false, `dtc_dom()` returns `&global_wb_domain`, `wb_memcg_completions()` returns NULL, and `wb_min_max_ratio()` uses the backing device ratio directly. The `#endif` is at line 216. The corresponding cgroup fields in `struct bdi_writeback` at `include/linux/backing-dev-defs.h:109` (lines 150-168) are not compiled. No writeback behavior in this chapter depends on the inactive branch.

## 19.11 Further reading

- `Documentation/mm/page_cache.rst` — canonical overview of the page cache and the folio as its unit.
- `Documentation/filesystems/vfs.rst` — VFS object and operation-table overview, including address spaces.
- `Documentation/filesystems/locking.rst` — locking rules for address-space and filesystem operations.
- `Documentation/admin-guide/sysctl/vm.rst` — definitions of the dirty ratios, byte limits, expiry, and writeback interval tunables.
- `Documentation/mm/page_reclaim.rst` — how reclaim interacts with mapped and dirty folios.
- `Documentation/admin-guide/mm/concepts.rst` — background on mapping and cache terminology.
- `Documentation/block/writeback_cache_control.rst` — device writeback-cache control and why data-integrity operations flush it.
