# Chapter 22: File I/O and io_uring

This chapter follows a byte of file data from the system call boundary down to the point where a block request exists, and then follows the same kind of work through the asynchronous interface that owns the submission and completion rings. It is the I/O chapter of Part V. It consumes the VFS object model of [18-virtual-filesystem.md](18-virtual-filesystem.md), the folio and writeback machinery of [19-page-cache-and-writeback.md](19-page-cache-and-writeback.md), and the bio and request path of [20-block-layer.md](20-block-layer.md). It consumes the concrete filesystem implementations of [21-filesystems.md](21-filesystems.md) only through the mapping operations they register. It links to [15-process-address-space.md](15-process-address-space.md) for the virtual-memory side of `mmap` and to [28-tracing-and-observability.md](28-tracing-and-observability.md) as the later chapter that contrasts asynchronous mechanisms. It owns, for the whole book, the description of `read` and `write` file I/O, the iomap mapping interface, direct I/O, the epoll-versus-io_uring comparison, the io_uring rings, and the io_uring worker machinery. This chapter implements its own material and consumes C1 via [Chapter 6, System calls and entry](06-system-calls-and-entry.md), C6 via [Chapter 12, Synchronization](12-synchronization.md), and C7 via [Chapter 18, Virtual filesystem](18-virtual-filesystem.md).

Validated against: Linux 6.18.x (x86_64)

## 22.1 Why this chapter exists

### 22.1.1 The boundary between a system call and a storage request

A file I/O path has two halves that are easy to conflate. The first half is generic: validate a user buffer, turn a file descriptor into a `struct file`, build a `struct kiocb` and a `struct iov_iter`, choose a method from `struct file_operations`, and account for the bytes moved. That work is the same whether the underlying object lives on an ext4 filesystem, on tmpfs, on a block device, or behind a userspace filesystem daemon. The second half is specific: decide which disk blocks correspond to a file offset, allocate blocks for a write, and turn the resulting extent into a `struct bio` that [20-block-layer.md](20-block-layer.md) can dispatch. The interface between those halves is deliberately narrow, which is why a single call such as `readv` can reach many different storage models through the same function pointer.

> **Concept anchor (C7):** At the operating-system level, the file abstraction turns devices and services into named byte streams opened through a common namespace, and caching and writeback reconcile memory speed with persistence; the kernel implements this as a uniform object model with operation tables so generic code can move bytes without knowing the backing store. Chapter 18 owns the file, inode, dentry, and superblock objects and the VFS operations; see [Chapter 18, Virtual filesystem](18-virtual-filesystem.md). This chapter consumes that abstraction at its I/O edge: it receives a live `struct file`, builds a `struct kiocb` and `struct iov_iter`, and dispatches through `read_iter` or `write_iter`, so the same generic half serves ext4, tmpfs, a block device, or a userspace filesystem. It does not re-derive how the descriptor was opened or how a file offset maps to blocks; it treats the filesystem as a provider of operations and stops where the resulting bio is submitted.

This chapter starts at the generic half and walks across the boundary. It then shows that `io_uring` does not replace the generic half at all. The asynchronous path builds its own `struct kiocb` and `struct iov_iter` and calls the very same `read_iter` and `write_iter` methods that a synchronous `read` calls. What the asynchronous interface changes is who initiates the work, how the request is described, and how the result is delivered. The storage-side mechanisms underneath are unchanged. Keeping that fact in view prevents two common mistakes: treating `io_uring` as a separate storage stack, and treating the synchronous path as a obsolete mechanism that has been removed from the kernel.

### 22.1.2 What this chapter owns and what it consumes

Ownership in this book is assigned per mechanism, not per code path. [18-virtual-filesystem.md](18-virtual-filesystem.md) owns the `struct file`, `struct inode`, `struct dentry`, and `struct super_block` object graph, pathname lookup, and the mount API. This chapter receives a live `struct file` as a given and does not re-derive how it was opened. [19-page-cache-and-writeback.md](19-page-cache-and-writeback.md) owns folios, the xarray that indexes them, readahead policy, dirty tracking, and the flusher workqueue. This chapter names those hooks where a read fills a folio or a write dirties one, but it does not re-explain the writeback algorithm or the LRU. [20-block-layer.md](20-block-layer.md) owns `struct bio`, the request queue, and dispatch. This chapter stops at the point where a bio is submitted with a sector range already decided. [21-filesystems.md](21-filesystems.md) owns the filesystem-specific structures and the mount glue; this chapter treats a filesystem as the provider of an `iomap_ops` table and a set of address-space operations.

The mechanism owned here is the I/O interface itself: the system-call entry points, the `kiocb` and `iov_iter` conventions, the iomap abstraction, the direct-I/O contract, the file-mapping contract, readiness notification through epoll, and the ring-based submission and completion model of `io_uring`. [15-process-address-space.md](15-process-address-space.md) owns the page-fault and page-table machinery that a file mapping uses; this chapter describes only the file-side `mmap` entry point and the `fault` operation a filesystem supplies. [06-system-calls-and-entry.md](06-system-calls-and-entry.md) owns the mechanism by which a user instruction becomes a kernel system call; this chapter starts after that transition. [12-synchronization.md](12-synchronization.md) owns the locks, wait queues, and task-work primitives that both the synchronous and asynchronous paths use. [28-tracing-and-observability.md](28-tracing-and-observability.md) owns the tracing infrastructure; this chapter names a few trace events but does not explain how tracepoints are implemented.

> **Concept anchor (C1):** At the operating-system level, privilege separates untrusted user execution from kernel execution, and the system-call boundary is the single controlled crossing at which a service request can be validated before it reaches privileged state. The kernel must implement that crossing as an explicit, hardware-mediated gate: enter at a fixed point, save the user context in a kernel-controlled frame, check arguments, dispatch only to vetted handlers, and restore state on return. Chapter 6 owns syscall entry, the call tables, and seccomp; see [Chapter 6, System calls and entry](06-system-calls-and-entry.md). This chapter begins after that crossing: it takes the descriptor and user buffer already validated at the boundary and describes the generic file-I/O path above the storage layer. The distinction matters for `io_uring`, whose rings are set up through syscalls but whose submission and completion then proceed with far fewer boundary crossings than a synchronous `read` or `write`.

### 22.1.3 Reference build and the configuration facts that matter here

The source of truth is the Linux 6.18 source tree and the reference configuration is the upstream `arch/x86/configs/x86_64_defconfig`. Four configuration facts should be fixed before any control flow is read.

First, `CONFIG_IO_URING` is enabled in the reference build. It is a boolean with `default y` at `init/Kconfig:1837-1840`, and it selects `IO_WQ`. There is no literal `CONFIG_IO_URING` assignment in `x86_64_defconfig`, but a `default y` does not need one. The correct statement is therefore that `CONFIG_IO_URING` is enabled by its Kconfig default, not that it is absent or not set. This distinction matters because a reader who greps only the defconfig would conclude the opposite. Second, `CONFIG_IO_WQ` is a hidden boolean defined at `fs/Kconfig:422-424` with no prompt and no default of its own; it is enabled because `CONFIG_IO_URING` selects it at `init/Kconfig:1839`. The worker code is therefore compiled into the reference kernel. Third, `CONFIG_EPOLL`, `CONFIG_EVENTFD`, and `CONFIG_AIO` are each `default y` at `init/Kconfig:1784-1786`, `init/Kconfig:1809-1811`, and `init/Kconfig:1829-1831` respectively. All three interfaces are available in the reference build even though none has a literal defconfig line. Fourth, `CONFIG_IO_URING_ZCRX` is declared `def_bool y` at `io_uring/Kconfig:6-11` but is conditioned on `IO_URING`, `PAGE_POOL`, `INET`, and `NET_RX_BUSY_POLL`; zero-copy receive is not treated as baseline behavior in this storage-focused chapter because those networking dependencies are not separately established here. A `select` chain from `CONFIG_BLK_DEV_UBLK` at `drivers/block/Kconfig:331-333` also reaches `IO_URING`, but `CONFIG_BLK_DEV_UBLK` is absent from the reference defconfig and is not the reason the asynchronous interface is enabled.

The mapping layer is also compiled. `CONFIG_FS_IOMAP` is a hidden boolean at `fs/Kconfig:18-19`, selected by `CONFIG_EXT4_FS` at `fs/ext4/Kconfig:8`, and ext4 is `=y` in the reference build. By contrast `CONFIG_FS_DAX` is a defaultless boolean at `fs/Kconfig:58-63` that depends on `ZONE_DEVICE` and is absent from the defconfig, so direct-access mapping fields exist in the source but are not active in the reference kernel. The configuration summary at the end of the chapter collects these states with their evidence.

## 22.2 Key data structures

### 22.2.1 The file operations table and the I/O control block

Every file I/O path meets `struct file_operations`, declared at `include/linux/fs.h:2268`. The members that matter here are `read` and `write` at lines 2272-2273, `read_iter` and `write_iter` at lines 2274-2275, `iopoll` at line 2276, `poll` at line 2279, `mmap` at line 2282, and `uring_cmd` at line 2308. A modern filesystem normally implements `read_iter` and `write_iter` and leaves the older `read` and `write` slots empty. When both styles are present the kernel treats the combination as suspect: `vfs_read` prefers the legacy `read` method if it exists, and the internal `kernel_read` helper rejects a file that wires up both. The `mmap_prepare` member at line 2311 is the newer preparation hook that lets a filesystem validate a mapping before the VM builds the vma. Flags at lines 2315-2316, `FOP_BUFFER_RASYNC` and `FOP_BUFFER_WASYNC`, advertise that a file supports asynchronous buffered reads and writes.

The common currency of the iterator-based methods is `struct kiocb`, declared at `include/linux/fs.h:407`. Its first member is the `struct file` pointer, a layout property that the asynchronous read and write code relies on when it embeds a `kiocb` at the head of its own command structure. `ki_pos` is the file position, `ki_complete` is the completion callback and is null for a synchronous I/O control block, `private` carries issuer-private state, and `ki_flags` carries the request modifiers. The flag definitions at lines 351-386 are worth reading closely. `IOCB_HIPRI` through `IOCB_NOSIGNAL` mirror the `RWF_*` bits supplied through `preadv2` and `pwritev2`; `IOCB_DIRECT` at line 363 marks direct I/O; `IOCB_WRITE` at line 364 records direction; `IOCB_WAITQ` at line 366 indicates that `ki_waitq` is valid for an async buffered read; `IOCB_NOIO` at line 367 forbids new I/O; and `IOCB_DIO_CALLER_COMP` at line 383 lets the issuer ask for completion in a safe task context instead of a workqueue. The union at lines 415-431 is where a synchronous buffered read keeps its `wait_page_queue` and where a direct write may receive a `dio_complete` handler. `is_sync_kiocb()` at line 434 simply tests whether `ki_complete` is null.

The second member of the pair is `struct iov_iter`, the direction-aware cursor over a user buffer. Both the synchronous path and the asynchronous path construct one from the user address and length, and both pass the same iterator type to `read_iter` or `write_iter`. This is the strongest structural reason the two interfaces share a storage path: the difference is in the shell around the iterator, not in the iterator itself.

### 22.2.2 Address-space operations and the direct-I/O slot

A filesystem attaches its caching behavior to a `struct address_space` through `struct address_space_operations`, whose definition is visible in `include/linux/fs.h` around lines 430-480. The read side supplies `read_folio` at line 440 and `readahead` at line 448. The buffered write side supplies `write_begin` and `write_end` at lines 450-455, and dirty accounting goes through `dirty_folio` at line 446 and `writepages` at line 443. The invalidation hooks `invalidate_folio`, `release_folio`, and `free_folio` occupy lines 459-461. The member of interest for this chapter is `direct_IO` at line 462, typed as a method taking a `struct kiocb` and a `struct iov_iter` and returning `ssize_t`. It is the kernel's contract for "move bytes without putting them through the page cache." A filesystem that does not support direct I/O leaves it null; the generic code then falls back to buffered I/O rather than failing the call in most cases.

The relationship between `struct address_space` and these operations is owned by [19-page-cache-and-writeback.md](19-page-cache-and-writeback.md). This chapter uses only the fact that the address space is the dispatch object: given a `struct file`, `f_mapping` yields the address space, and its `a_ops` table decides how a folio is filled, how a write is committed, and whether a direct path exists.

### 22.2.3 The iomap mapping object

`struct iomap`, declared at `include/linux/iomap.h:104`, is a description of one contiguous extent of a file. `offset` is the file offset at which the extent begins, `addr` is the corresponding disk offset in bytes, and `length` is the extent length. `type` selects one of five kinds defined at lines 28-32: `IOMAP_HOLE` means no blocks are allocated, `IOMAP_DELALLOC` means blocks are reserved but not yet allocated, `IOMAP_MAPPED` means blocks are allocated at `addr`, `IOMAP_UNWRITTEN` means allocated but not yet initialized, and `IOMAP_INLINE` means the bytes live inside the inode rather than in a separate block. `flags` carries properties such as `IOMAP_F_ANON_WRITE`, `IOMAP_F_SIZE_CHANGED`, and `IOMAP_F_STALE`. `bdev` identifies the block device, `dax_dev` is used when direct access is active, `inline_data` points at the inline bytes, `private` carries filesystem-private state, and `validity_cookie` lets a filesystem detect that its internal extent map changed while iomap was iterating a cached description.

Two helpers show how thin the abstraction is. `iomap_sector()` at line 117 converts a file position to a sector by adding the position minus the extent offset to the extent address and shifting by `SECTOR_SHIFT`; it returns an invalid value for anonymous writes. `iomap_inline_data()` at line 127 computes a pointer into the inline area. The point of iomap is not to hide arithmetic but to standardize the extent description so that buffered reads, buffered writes, direct I/O, faults, and fiemap can all consume the same mapping result.

The operations table is `struct iomap_ops` at `include/linux/iomap.h:200`. It has exactly two members: `iomap_begin` at line 206 returns the existing mapping at a position or reserves space for a write, and `iomap_end` at line 216 commits or unreserves the space after a write. The flags passed to `iomap_begin` are listed at lines 184-198: `IOMAP_WRITE` means blocks may be allocated, `IOMAP_ZERO` allows skipping holes, `IOMAP_REPORT` is for extent reporting, `IOMAP_FAULT` marks a page-fault mapping, `IOMAP_DIRECT` marks direct I/O, `IOMAP_NOWAIT` forbids blocking, `IOMAP_OVERWRITE_ONLY` restricts the operation to pure overwrites, `IOMAP_UNSHARE` supports copy-on-write breaking, `IOMAP_DAX` is conditional on `CONFIG_FS_DAX`, `IOMAP_ATOMIC` requests torn-write protection, and `IOMAP_DONTCACHE` suppresses caching. Iteration state lives in `struct iomap_iter` at line 235: `inode` is fixed for the whole operation, `pos` and `len` advance together, `iter_start_pos` supports incremental advance, `status` records the most recent result, and `iomap` and `srcmap` hold the destination and source extents for copy-on-write. `iomap_iter()` at line 247 advances the iterator. The `srcmap` field is what lets a copy-on-write filesystem read from one extent while writing to another without inventing a second interface.

### 22.2.4 The io_uring ring context and the shared ring

The kernel-side object for one asynchronous interface instance is `struct io_ring_ctx`, declared at `include/linux/io_uring_types.h:258`. The structure is organized as a sequence of cache-line-aligned groups rather than a flat list, and the grouping describes the concurrency model. The first group, lines 260-285, holds read-mostly state: the `flags` word, a set of one-bit decisions such as `restricted`, `task_complete`, `lockless_cq`, `syscall_iopoll`, and `poll_activated`, the `submitter_task`, the `rings` pointer, and a `percpu_ref` for lifetime control. The second group, lines 288-352, is the submission side and is protected by `uring_lock`; it holds `sq_array`, `sq_sqes`, `cached_sq_head`, `sq_entries`, the fixed-resource tables `file_table` and `buf_table`, several `struct io_alloc_cache` objects, the `submit_state` that batches completions and block plugging, the `iopoll_list`, and the cancel tables. The third group, lines 354-368, is the completion cache: `cqe_cached`, `cqe_sentinel`, `cached_cq_tail`, `cq_entries`, and an optional eventfd pointer. The fourth group, lines 374-381, is the task-work and notification cacheline with `work_llist`, `retry_llist`, `cq_wait`, and the check flags. Later fields cover timeouts, `completion_lock`, overflow lists, the SQ-thread data pointer `sq_data`, restriction state, the `zcrx_ctxs` xarray, the buffered-write hash map, accounting, exit and cancellation work, io-wq limits, and the mapped regions.

The shared memory layout is `struct io_rings`, declared at `include/linux/io_uring_types.h:152` and mapped into user space at `IORING_OFF_SQ_RING` and `IORING_OFF_CQ_RING`. It contains two `struct io_uring` objects, `sq` and `cq`; `struct io_uring` itself is just `head` and `tail` at lines 140-143. The comment at lines 153-160 states the ownership rule precisely: the kernel controls the SQ head and the CQ tail, while the application controls the SQ tail and the CQ head. The masks and entry counts at lines 166-168 are constants derived from the ring sizes. `sq_dropped` at line 181 counts invalid indices, `sq_flags` at line 191 carries `IORING_SQ_NEED_WAKEUP` and related bits, `cq_flags` at line 198 is application-owned, and `cq_overflow` at line 212 counts lost completions. The flexible array `cqes` at line 220 is the completion ring itself.

The user-visible descriptors are in `include/uapi/linux/io_uring.h`. `struct io_uring_sqe` at line 30 is a 64-byte description of one operation: `opcode`, `flags`, `ioprio`, `fd`, file offset or `addr2`, buffer address or iovec pointer, `len`, a union of per-opcode flags, `user_data`, buffer-index or buffer-group selection, `personality`, and a final union for splice, fixed-file, and extended-command data. The kernel asserts this layout at boot with the `BUILD_BUG_SQE_ELEM` checks around `io_uring/io_uring.c:3989`. `struct io_uring_cqe` at line 472 is deliberately smaller: `user_data` echoes the submission value, `res` is the result, `flags` carries bits such as `IORING_CQE_F_BUFFER` and `IORING_CQE_F_MORE`, and `big_cqe` supplies the extra space when `IORING_SETUP_CQE32` is selected. `struct io_sqring_offsets` at line 533 and `struct io_cqring_offsets` at line 552 publish the field offsets so an application does not hard-code the layout. `struct io_uring_params` at line 586 is the setup handshake: the caller supplies `sq_entries` and flags, and the kernel returns the negotiated sizes, feature bits, and offsets.

Feature negotiation is carried by the `IORING_FEAT_*` bits at `include/uapi/linux/io_uring.h:602-619`. The kernel publishes the mask in `p->features` at `io_uring/io_uring.c:3871`, and the application uses it to discover behaviors such as `IORING_FEAT_SINGLE_MMAP`, `IORING_FEAT_NODROP`, `IORING_FEAT_SUBMIT_STABLE`, `IORING_FEAT_FAST_POLL`, `IORING_FEAT_RSRC_TAGS`, `IORING_FEAT_CQE_SKIP`, `IORING_FEAT_REG_REG_RING`, and `IORING_FEAT_NO_IOWAIT`. The feature word is a compatibility contract: a behavior is safe for the application to rely on only when the kernel advertised it, which is why setup returns a mask rather than leaving the application to infer behavior from a version number. The same pattern applies to the opcode space, where `IORING_REGISTER_PROBE` at line 633 lets an application discover which operations the running kernel supports before it submits any of them.

### 22.2.5 The asynchronous worker pool

Workers live in `struct io_wq`, declared at `io_uring/io-wq.c:114`. It holds the pool state word, a shared `struct io_wq_hash`, worker refcount and completion, a CPU-hotplug node, the owning task, an array of two `struct io_wq_acct` objects, a wait entry, hash-bucket tails, and a CPU mask. `struct io_wq_acct` at line 78 is the per-category accounting record: a raw spinlock protecting worker lists, `nr_workers`, `max_workers`, an atomic running count, a free list and an all-workers list, a second lock protecting the work list, and status flags. The two categories are `IO_WQ_ACCT_BOUND` and `IO_WQ_ACCT_UNBOUND` at lines 105-109, corresponding to the `IO_WQ_BOUND` and `IO_WQ_UNBOUND` values exported in `include/uapi/linux/io_uring.h:700`. Bound workers are limited by the ring's boundedness value; unbound workers are limited by `RLIMIT_NPROC`, as `io_wq_create()` shows at `io_uring/io-wq.c:1248-1250`.

Each pool thread is represented by `struct io_worker` at `io_uring/io-wq.c:46`, which carries a refcount, state flags, list links, the backing `task_struct`, a back pointer to the pool, the accounting category, the current work item, and a creation callback. The work item itself is the small `struct io_wq_work` at `include/linux/io_uring_types.h:54`: a list node, an atomic flag word, and a cancel sequence. The flags in `io_uring/io-wq.h:9-16` include `IO_WQ_WORK_CANCEL`, `IO_WQ_WORK_HASHED`, `IO_WQ_WORK_UNBOUND`, and `IO_WQ_WORK_CONCURRENT`; the upper eight bits beginning at `IO_WQ_HASH_SHIFT` hold a hash key. `io_wq_hash_work()` at `io_uring/io-wq.c:1057` sets that key with `hash_ptr()`, and the comment above it says the purpose is to prevent work items that hash to the same value from running in parallel, which is how buffered writes to the same inode are serialized. The per-task handle is `struct io_uring_task` at `include/linux/io_uring_types.h:112`; its `io_wq` pointer at line 117 is where `io_queue_iowq()` finds the pool to enqueue into.

### 22.2.6 The epoll readiness object

`struct eventpoll`, declared at `fs/eventpoll.c:179`, is stored in the `private_data` of an epoll file descriptor. Its `mtx` at line 186 protects the watched set during event collection, cleanup, and control operations. `wq` at line 189 is the wait queue used by the wait syscall; `poll_wait` at line 192 is the wait queue used by a file's `poll` method. `rdllist` at line 195 is the ready list, `lock` at line 198 protects it and the overflow list, `rbr` at line 201 is the cached rb-tree of watched items, and `ovflist` at line 208 chains items that became ready while the ready list was being transferred without the lock. `user` tracks the creator for quota accounting and `file` points back to the epoll file descriptor. Each watched descriptor is a `struct epitem` declared at line 131; it links the file, the requested `struct epoll_event`, and the ready-list node. The structural point is that epoll holds a set of descriptors and a ready list; it does not hold data buffers and it does not perform I/O.

### 22.2.7 Structure relationship diagram

The figure below places the objects in one view. The synchronous path and the asynchronous path meet at the `struct kiocb` and `struct iov_iter` pair, then diverge only in how completion is reported.

```mermaid
flowchart TB
    U["userspace buffer + fd"] --> IV["struct iov_iter"]
    subgraph SYNC["synchronous shell"]
        SC["read / write syscall"] --> KI1["stack struct kiocb"]
    end
    subgraph ASYNC["io_uring shell"]
        SQ["struct io_uring_sqe"] --> REQ["struct io_kiocb"]
        REQ --> KI2["embedded struct kiocb"]
        CQ["struct io_uring_cqe"] --> APP["application"]
    end
    IV --> KI1
    IV --> KI2
    KI1 --> FOPS["file_operations.read_iter / write_iter"]
    KI2 --> FOPS
    FOPS --> MAP["struct iomap via filesystem iomap_ops"]
    FOPS --> CACHE["page cache folios"]
    MAP --> BIO["struct bio to block layer"]
    CACHE --> WB["writeback to block layer"]
    KI2 --> WQ["struct io_wq worker"]
    WQ --> FOPS
```

## 22.3 The synchronous read path

### 22.3.1 From the system call to the file method

The entry points are `read`, `pread64`, `readv`, and `preadv2`, all in `fs/read_write.c`. The plain `read` system call at line 722 resolves the descriptor and calls `vfs_read`; `readv` at line 1162 builds a `struct iovec` array and calls `vfs_readv`, which ends in `do_iter_readv_writev()`. The difference between the two styles is only how the user buffer is described. `vfs_read()` at line 552 performs the checks shared by all of them: it requires `FMODE_READ` and `FMODE_CAN_READ`, validates the user pointer with `access_ok()`, clamps the count to `MAX_RW_COUNT`, calls `rw_verify_area()` for position and LSM checks, and then dispatches to `read` if present or to `new_sync_read()` otherwise. On success it calls `fsnotify_access()`, adds to the task's read-character count, and increments the syscall counter.

`rw_verify_area()` at line 451 is the common guard. It rejects negative positions unless the file allows unsigned offsets, checks for overflow when position and count are added, calls `security_file_permission()` with the appropriate mask, and calls `fsnotify_file_area_perm()`. Both the synchronous path and the asynchronous read path call it, which is why permission and notification behavior does not depend on which interface issued the request.

### 22.3.2 Building the I/O control block

`new_sync_read()` at `fs/read_write.c:481` is the adapter between the old buffer-based interface and the iterator-based one. It declares a `struct kiocb` on the stack, initializes it with `init_sync_kiocb()`, copies the caller's position into `ki_pos`, builds a destination iterator with `iov_iter_ubuf()`, and calls `filp->f_op->read_iter`. Because the control block is synchronous, `ki_complete` is null and returning `-EIOCBQUEUED` would be a kernel bug; the `BUG_ON` at line 492 states that invariant. On return it writes the advanced `ki_pos` back to the caller's position variable. `do_iter_readv_writev()` at line 812 does the same for the vectored entry points, with the addition of `kiocb_set_rw_flags()` to translate `RWF_*` flags from `preadv2` into `ki_flags`. `vfs_iocb_iter_read()` at line 868 is the variant used when the caller already owns a control block, which is the form the asynchronous machinery would use if it needed a generic helper.

The `struct iov_iter` matters because it is direction-aware: an iterator built with `ITER_DEST` means data flows into user memory, and the copy helper chooses the appropriate user-access primitives. A filesystem's `read_iter` never has to know whether the original call was `read`, `readv`, or an asynchronous submission descriptor.

### 22.3.3 The generic read routine and the page-cache handoff

Most filesystems set `read_iter` to `generic_file_read_iter()`, declared at `mm/filemap.c:2899`. Its doc comment at lines 2878-2897 states two important contracts. `IOCB_NOWAIT` means return `-EAGAIN` rather than wait for I/O, but does not suppress readahead. `IOCB_NOIO` means issue no new I/O at all and return a partial or empty read if the data is not cached. The function first checks for a zero count, then branches on `IOCB_DIRECT`. When direct I/O is requested it takes the direct path described later in this chapter. Otherwise it calls `filemap_read()` at line 2940.

`filemap_read()` at `mm/filemap.c:2711` is the page-cache copy loop. Its doc comment at lines 2698-2710 says it copies from cached folios and uses the `read_folio` and `readahead` address-space operations to fetch data that is not present. It validates the position, truncates the iterator to the filesystem's `s_maxbytes` limit, and enters a loop that calls `filemap_get_pages()` to obtain a batch of folios. Once the folios are known to be up to date, it re-reads the inode size, computes an end offset that prevents zero-filled tail bytes from leaking to user space, and copies each folio into the iterator with `copy_folio_to_iter()`. It marks folios accessed, taking care not to mark the same folio twice for consecutive reads, flushes the dcache for writable mappings with `flush_dcache_folio()`, and releases every folio in the batch with `folio_put()` before the next iteration. At the end it calls `file_accessed()` to update atime and stores the last position in the file's readahead state. Error handling is deliberately asymmetric: bytes already copied are reported as a short read, while an error before any copy is returned as a negative value.

### 22.3.4 Readahead, folios, and why the loop is batched

The batch is not cosmetic. `struct folio_batch` lets one call to `filemap_get_pages()` prepare several adjacent folios, which amortizes the xarray lookup and allows the readahead state to request a larger region. The loop calls `cond_resched()` at the top, so a read spanning many folios does not monopolize a CPU. The comment at lines 2737-2743 handles a subtle asynchronous case: after some bytes have been copied, the kernel must not return `-EIOCBQUEUED`, so it adds `IOCB_NOWAIT` to the control block for the remainder. The size check at lines 2752-2763 is ordered after the folios are known to be up to date, because only then is the value meaningful for deciding how many tail bytes to copy. These details belong to the I/O interface rather than to the folio implementation, which is why they are described here rather than deferred to [19-page-cache-and-writeback.md](19-page-cache-and-writeback.md).

### 22.3.5 Synchronous-read call-path diagram

```mermaid
flowchart TD
    A["read(fd, buf, count)"] --> B["vfs_read() in fs/read_write.c:552"]
    B --> C["rw_verify_area(): position, LSM, fsnotify"]
    C --> D{"f_op->read present?"}
    D -->|"yes"| E["legacy read method"]
    D -->|"no"| F["new_sync_read() in fs/read_write.c:481"]
    F --> G["init_sync_kiocb + iov_iter_ubuf"]
    G --> H["f_op->read_iter()"]
    H --> I{"IOCB_DIRECT?"}
    I -->|"yes"| J["a_ops->direct_IO(); see section 22.6"]
    I -->|"no"| K["generic_file_read_iter() in mm/filemap.c:2899"]
    K --> L["filemap_read() in mm/filemap.c:2711"]
    L --> M["filemap_get_pages(): cached folios + read_folio/readahead"]
    M --> N["copy_folio_to_iter() into user buffer"]
    N --> O["folio_put() batch; file_accessed(); return bytes"]
```

### 22.3.6 Partial reads and the meaning of a return value

A read can return fewer bytes than requested for three distinct reasons: the file ended, an error occurred after some progress, or a non-blocking request could not obtain data without waiting. The code distinguishes them by sign and by the `already_read` argument of `filemap_read()`. A positive value always means bytes were copied and the file position was advanced by exactly that amount. A negative value means nothing was copied and the position is unchanged. `-EIOCBQUEUED` is internal to asynchronous callers and cannot escape a synchronous control block. `-EAGAIN` is meaningful only when `IOCB_NOWAIT` was set. The asynchronous path preserves the same rules, which is why an `io_uring` read completion reports a byte count or a negative errno in the same `res` field.

## 22.4 The synchronous write path

### 22.4.1 Entry and dispatch

The write entry points mirror the read side. `write` at `fs/read_write.c:746` and `writev` at line 1168 lead to `vfs_write()` at line 666 and `vfs_writev()` at line 1028. `vfs_write()` requires `FMODE_WRITE` and `FMODE_CAN_WRITE`, validates the buffer, clamps the count, calls `rw_verify_area()` with `WRITE`, and dispatches to `write` or `new_sync_write()`. `new_sync_write()` at line 583 builds a synchronous `struct kiocb` with an `ITER_SOURCE` iterator and calls `write_iter`. The vectored version goes through `do_iter_readv_writev()`, which uses the same `write_iter` method after translating flags. Success calls `fsnotify_access()` and updates the task's write-character count.

### 22.4.2 Buffered writes through write_begin and write_end

Filesystems that cache writes typically set `write_iter` to `generic_file_write_iter()`, declared at `mm/filemap.c:4389`, which is a thin wrapper around `__generic_file_write_iter()` at line 4342. The latter decides between direct and buffered I/O using the `IOCB_DIRECT` flag. The buffered branch calls `generic_perform_write()` at line 4227, which loops over the iterator, obtains a folio and a filesystem-private cookie through `a_ops->write_begin`, copies bytes into the folio, and commits the range through `a_ops->write_end`. The filesystem uses `write_begin` to reserve space and `write_end` to record the successful length; for a copy-on-write filesystem this is where a shared extent is broken before modification. Dirty accounting happens through `dirty_folio`, and when the dirty ratio crosses a threshold the write path enters the balancing logic owned by [19-page-cache-and-writeback.md](19-page-cache-and-writeback.md). This chapter stops at the boundary: it names the hooks but does not re-derive the flusher algorithm.

### 22.4.3 Synchronization and direct writes

Before a direct write, `generic_file_direct_write()` at `mm/filemap.c:4172` calls `kiocb_invalidate_pages()` to remove cached folios covering the range. A `-EBUSY` result causes a fallback to buffered I/O rather than a failure. It then calls `mapping->a_ops->direct_IO()` at line 4189, updates the file size when the write extends a regular file, and invalidates any clean pages that may have been cached by a racing readahead or by a get-user-pages operation. The comment at lines 4191-4207 explains that `dio_complete()` normally performs this invalidation but a few filesystems, notably the block-device direct path, do not. This is a concrete example of why direct I/O is a contract rather than a single function: the generic layer defines the sequence, and the address-space method implements the transfer.

For buffered writes that must reach stable storage, the `IOCB_DSYNC`, `IOCB_SYNC`, and related flags are translated from `RWF_*` bits and interpreted by the filesystem's write path; [19-page-cache-and-writeback.md](19-page-cache-and-writeback.md) owns the writeback and commit semantics. `kiocb_write_and_wait()` at `mm/filemap.c:2826` is the helper a direct read uses to flush overlapping dirty data first, and it returns `-EAGAIN` under `IOCB_NOWAIT` if a flush would be required.

## 22.5 The iomap mapping interface

### 22.5.1 Why a mapping abstraction exists

A filesystem must answer a recurring question: given a file offset and a length, which blocks hold the data, and may those blocks be modified? Before iomap, each filesystem implemented its own answer and then reimplemented buffered I/O, direct I/O, faults, and extent reporting around that answer. iomap extracts the common part. The filesystem supplies `iomap_begin` and `iomap_end`; the generic layer supplies the loops that iterate extents, copy bytes, allocate folios, submit bios, and handle holes and copy-on-write. The result is that a new filesystem can obtain a complete buffered and direct I/O path by describing its extents, and that the same extent description is available to a page fault.

The ownership boundary is important. This chapter describes the generic loop and the shape of the description. [21-filesystems.md](21-filesystems.md) owns how the concrete filesystems build their extent maps inside the `iomap_begin` callback. [20-block-layer.md](20-block-layer.md) owns what happens after a bio is submitted. Nothing here should be read as a filesystem-specific allocation policy.

### 22.5.2 Iterating an extent

`iomap_iter()` at `include/linux/iomap.h:247` drives the loop. A caller initializes `struct iomap_iter` with an inode, a starting position, a length, and a set of flags, then repeatedly calls the iterator. Each call invokes the filesystem's `iomap_begin` with the current position and remaining length, storing the result in `iomap` and any copy-on-write source in `srcmap`. The caller consumes at most `iomap_length_trim()` bytes from the new mapping, which at line 259 takes the minimum of the destination extent end and, when a source map exists, the source extent end. The caller then advances `pos` and `len` through `iomap_iter_advance()`. On a write, `iomap_end` is called to commit or unreserve the space actually used.

The five mapping types cover the cases a filesystem must express. A hole requires zero-filled bytes and no read. A delayed-allocation extent requires reservation but no immediate block allocation. A mapped extent has a real address. An unwritten extent has an address whose contents are not yet defined, which matters for a read that must return zeroes and for a write that must convert the extent. An inline extent points at bytes inside the inode. Because the type is part of the shared description, every consumer of iomap can handle these cases without filesystem-specific branches.

### 22.5.3 Buffered iomap reads and writes

In `fs/iomap/buffered-io.c`, `iomap_read_folio()` at line 457 is the address-space `read_folio` implementation for iomap filesystems. It builds an iterator over the folio and calls `iomap_read_folio_iter()` at line 443 for each extent, submitting reads for mapped extents and zeroing holes. The `read_folio_range` helper at lines 555-568 is used by the generic layer when only part of a folio must be filled. On the write side, `iomap_file_buffered_write()` at line 1052 is the common buffered-write routine; it obtains folios through an `struct iomap_write_ops` table declared at `include/linux/iomap.h:147`, whose `get_folio` and `put_folio` hooks let different callers share the extent walk, and whose optional `iomap_valid` hook detects that the filesystem's extent map changed during a long write. The comment at lines 170-178 explains that a custom `read_folio_range` may be supplied by a filesystem that wants to read a folio itself, and that such a read must be synchronous.

### 22.5.4 Direct I/O and DAX flags in the mapping

`IOMAP_DIRECT` at `include/linux/iomap.h:188` marks a mapping produced for a direct transfer. The direct-I/O path adds its own flags in `fs/iomap/direct-io.c` and consumes the same `iomap` description to build bio vectors from the user iterator. `IOMAP_DAX` at line 193 is compiled as zero when `CONFIG_FS_DAX` is absent, so the direct-access branch disappears from the reference build even though the field and flag exist in the header. `IOMAP_ATOMIC` at line 197 carries torn-write protection for filesystems that support it. These flags illustrate the design of iomap: a single extent description with optional properties, consumed by loops that decide what a property means for the operation in progress.

### 22.5.5 The common path in practice

A buffered read of an iomap filesystem therefore has this shape: VFS builds a control block, the filesystem's `read_iter` delegates to `filemap_read()`, a cache miss invokes `iomap_read_folio()`, that function calls `iomap_begin` through the filesystem's `iomap_ops`, and the mapped extent is turned into a bio. A buffered write follows the same shape with `iomap_file_buffered_write()` and dirties folios. A direct read skips the page cache but still calls `iomap_begin`. The mapping description is the constant; the surrounding loop changes with the operation. This is why the chapter treats iomap as the seam between the generic I/O layer and the filesystem, and why the filesystem chapter does not duplicate the loop.

## 22.6 Direct I/O

### 22.6.1 How a direct request is selected

An application requests direct I/O by opening a file with `O_DIRECT`, or by passing the corresponding flag to a vectored call. `kiocb_set_rw_flags()` translates the request into `IOCB_DIRECT` in `ki_flags`. The file may also set `FMODE_NOWAIT` at `include/linux/fs.h:192`, which advertises that the file can issue I/O without blocking; the asynchronous read code checks the derived `REQ_F_SUPPORT_NOWAIT` flag before attempting a non-blocking issue. Direct I/O is therefore selected by flags on the control block, not by a separate system call.

### 22.6.2 The direct read contract

`generic_file_read_iter()` at `mm/filemap.c:2907` handles `IOCB_DIRECT` before the buffered path. It calls `kiocb_write_and_wait()` to flush overlapping dirty folios, records access for atime, and then calls `mapping->a_ops->direct_IO()` at line 2917. A positive result advances `ki_pos` and reduces the remaining count. `-EIOCBQUEUED` means the transfer is in flight and the iterator must not be rewound. After a short direct read, the code falls through to the buffered path for the rest of the request, unless the result was an error, the request is complete, the inode is a DAX file, or the position has reached end of file. The comment at lines 2925-2933 gives compressed extents on one filesystem as the reason for the short-read fallback. This fallback is a useful reminder that direct I/O is a performance contract, not a promise that the whole range bypasses the cache.

### 22.6.3 The iomap direct engine

`iomap_dio_rw()` is declared at `include/linux/iomap.h:521` and implemented in `fs/iomap/direct-io.c`. It iterates the extents returned by the filesystem's `iomap_begin` and builds bios through `iomap_dio_bio_iter()` at line 326 and `iomap_dio_submit_bio()` at line 68. The internal flags at lines 19-25 describe the completion policy: `IOMAP_DIO_INLINE_COMP`, `IOMAP_DIO_CALLER_COMP`, `IOMAP_DIO_NEED_SYNC`, `IOMAP_DIO_WRITE`, `IOMAP_DIO_DIRTY`, and others. `iomap_dio_complete()` at line 89 finalizes the result, handles size updates for writes, invalidates cached folios when appropriate, and emits the trace event. Completion can be inline, deferred through a work item via `iomap_dio_complete_work()` at line 148, or handed back to the issuer through `iocb->dio_complete`, which is the mechanism behind `IOCB_DIO_CALLER_COMP`. The block requests that emerge from this path are ordinary bios; their dispatch is owned by [20-block-layer.md](20-block-layer.md).

### 22.6.4 Cache coherency and known hazards

Direct I/O deliberately bypasses the page cache, so coherency depends on invalidation. On the read side, overlapping dirty folios must be written back first. On the write side, cached folios covering the range are invalidated before and after the transfer, as `generic_file_direct_write()` shows. A process that maps a file with `mmap` and also writes it with `O_DIRECT` is mixing two paths with different coherency rules; the kernel makes a best effort at invalidation but the generic code explicitly describes the combination as unsupported in the general case. The practical rule for a reader of this chapter is that direct I/O and file mappings must be treated as separate interfaces whose interactions are constrained, not as two views of the same cached data.

### 22.6.5 Direct I/O from the asynchronous interface

The asynchronous interface can issue direct reads and writes through `IORING_OP_READ` and `IORING_OP_WRITE` with `RWF_DIRECT` in the submission event's flags, or through the fixed variants. Those requests still reach a filesystem's `direct_IO` method; the ring changes only the submission and completion shell. This is the clearest demonstration that the asynchronous interface is not a second I/O stack. It also explains why `IOCB_DIO_CALLER_COMP` exists: an asynchronous issuer has a natural task context in which to run a completion callback, and avoiding a workqueue hop reduces latency on the completion side.

## 22.7 Mapping a file into memory

### 22.7.1 The file-side entry point

`mmap` is a `struct file_operations` member at `include/linux/fs.h:2282`. For a cached file the usual implementation is `generic_file_mmap()` at `mm/filemap.c:3920`, with a preparation variant `generic_file_mmap_prepare()` at line 3931; both live inside the `CONFIG_MMU` section that begins at line 3193. The older variant installs `generic_file_vm_ops`, declared at line 3912 with `filemap_fault()`, `filemap_map_pages()`, and `filemap_page_mkwrite()` as its `fault`, `map_pages`, and `page_mkwrite` members, into the new vma; the preparation variant fills the same table through `struct vm_area_desc`. Both reject the mapping when the address space has no `read_folio` operation. The `mmap_prepare` hook at `include/linux/fs.h:2311` lets a filesystem validate a mapping before the vma is committed. The choice between them is a filesystem decision, not a change in the I/O model.

### 22.7.2 Page faults and the file-side fault method

`filemap_fault()` at `mm/filemap.c:3447` is the `fault` operation most cached files install. It looks up the folio for the faulting index, uses the address space's `read_folio` operation to populate it when necessary, and returns a `struct vm_fault` result that the VM turns into a page-table update. For an iomap filesystem the `read_folio` operation is `iomap_read_folio()`, so the same extent mapping used by a read supplies the page fault. A write to a shared mapping dirties the folio through the normal folio interfaces and eventually reaches the writeback machinery owned by [19-page-cache-and-writeback.md](19-page-cache-and-writeback.md). The page-table walk, vma flags, fault accounting, and the distinction between file-backed and anonymous mappings belong to [15-process-address-space.md](15-process-address-space.md); this chapter names only the file-side hook.

### 22.7.3 Why mmap is not an asynchronous I/O mechanism

A file mapping gives the application load and store instructions instead of system calls, but a minor fault still enters the kernel and may issue I/O. That does not make `mmap` an asynchronous submission interface: there is no request descriptor, no completion queue, and no way to express ordering across a batch of operations. It is included in this chapter because it is a third way to move file data and because it shares the folio layer with `read` and `write`. The comparison with epoll and the ring interface below should be read with that distinction in mind.

### 22.7.4 The ring's own use of mmap

`io_uring` uses memory mapping for a different purpose: to expose its rings to the application. `io_uring_mmap()` in `io_uring/memmap.c:321` resolves the vma's page offset to one of the registered regions. The magic offsets are `IORING_OFF_SQ_RING`, `IORING_OFF_CQ_RING`, `IORING_OFF_SQES`, and `IORING_OFF_PBUF_RING`, defined at `include/uapi/linux/io_uring.h:523-526`, and `io_mmap_get_region()` at `io_uring/memmap.c:258` switches on the masked offset to find the right `struct io_mapped_region`. `io_create_region()` at line 190 allocates or pins the backing pages, and `io_region_mmap()` at line 310 maps them into the process. This is a control-plane mapping of ring memory, not a file-data mapping, and it is why the application can observe head and tail updates without a system call.

## 22.8 epoll versus io_uring

### 22.8.1 What epoll actually does

With `CONFIG_EPOLL` enabled by default at `init/Kconfig:1784-1786`, the kernel provides `epoll_create1`, `epoll_ctl`, and `epoll_wait`. `epoll_create1()` at `fs/eventpoll.c:2209` calls `do_epoll_create()` and returns a file descriptor whose `private_data` is a `struct eventpoll`. `epoll_ctl()` at line 2394 adds, modifies, or removes a watched descriptor, inserting a `struct epitem` into the rb-tree and, if the file is already ready, into the ready list. `epoll_wait()` at line 2476 reaches `ep_poll()` at line 1936, which checks `ep_events_available()`, optionally busy-polls, adds a wait entry to `ep->wq` with `ep_autoremove_wake_function`, and sleeps until a wakeup or timeout. When events are available, `ep_send_events()` at line 1763 moves the ready list into a private transaction list, re-polls each item with `ep_item_poll()` at line 1044, and writes the resulting `struct epoll_event` values to user memory.

The wakeup side is `ep_poll_callback()` at line 1247. A watched file's `poll` method registers that callback on its wait queue through `ep_ptable_queue_proc()`; when the file becomes ready, the callback links the item onto the ready list or overflow list and wakes the epoll waiter. The important consequence is that epoll reports readiness only. After `epoll_wait` returns, the application still issues a `read` or `write`, builds its own buffers, and handles its own completion accounting. The kernel has not performed the I/O on the application's behalf.

### 22.8.2 What the ring interface adds

The ring interface changes three things at once. First, the application describes work in an `struct io_uring_sqe` placed in a shared array, rather than calling a system call per operation. Second, the application and kernel exchange indices through shared head and tail counters, so a batch can be submitted with one `io_uring_enter` call or, with a kernel polling thread, with no call at all from the submitting thread. Third, the kernel writes an `struct io_uring_cqe` into a shared completion ring, so the application reaps results by advancing a head counter instead of receiving readiness hints and then issuing more system calls. The unit of exchange is a completed operation with a result code, not a ready descriptor.

The two models also differ in what they can express. epoll's unit is a watched file and a mask of events; it is well suited to a server that waits on many sockets and then performs small operations. The ring interface's unit is an operation with an opcode, flags, a buffer, a file or fixed-file index, ordering flags, and an opaque `user_data` value returned at completion; it is well suited to batching storage operations and to expressing chains with `IOSQE_IO_LINK` and `IOSQE_IO_HARDLINK`. epoll has no concept of a submission queue, a worker pool, or a completion callback. The ring interface has all three.

### 22.8.3 Comparison table

| Property | epoll | io_uring |
|---|---|---|
| Kernel object | `struct eventpoll` in `fs/eventpoll.c` | `struct io_ring_ctx` in `io_uring/io_uring.c` |
| Application-visible state | ready list read through a syscall | SQ and CQ rings mapped into the process |
| Work description | `struct epoll_event` mask per watched fd | `struct io_uring_sqe` per operation |
| Result description | `struct epoll_event` with readiness bits | `struct io_uring_cqe` with `res` and `flags` |
| System calls in the hot path | `epoll_wait`, then `read`/`write` | `io_uring_enter` for a batch, optionally none for submission |
| Who performs the I/O | the application after readiness is reported | the kernel, inline, in a poll thread, or in a worker |
| Ordering control | none beyond application sequencing | links, drains, fixed files, and buffer groups |
| Completion notification | wakeup on the epoll wait queue | CQ tail update, wait queue, or registered eventfd |
| Reference config state | `CONFIG_EPOLL` enabled (`default y`) | `CONFIG_IO_URING` enabled (`default y`) |

`CONFIG_EVENTFD`, enabled at `init/Kconfig:1809-1811`, is part of the completion story. `io_eventfd_register()` in `io_uring/eventfd.c:115` associates an eventfd with a ring, and `io_eventfd_signal()` at line 75 signals it when completions are posted. An application can therefore integrate ring completions into an existing event loop without polling the CQ head. This is the one place where the two notification models meet: epoll can watch the eventfd, while the ring writes completions.

Completion flags deserve a closer reading because they define the contract between one submission and possibly several completions. `IORING_CQE_F_BUFFER` at `include/uapi/linux/io_uring.h:510` means the upper sixteen bits of `flags` hold a buffer index, which is how a provided-buffer receive reports which buffer the kernel chose. `IORING_CQE_F_MORE` at line 511 means the parent submission will produce further completions, which is the basis of multishot requests. `IORING_CQE_F_NOTIF` marks a notification entry, `IORING_CQE_F_BUF_MORE` indicates incremental buffer consumption, `IORING_CQE_F_32` marks a 32-byte completion in a mixed-size ring, and `IORING_CQE_F_SKIP` fills a wrap-around gap without conveying an event. The `user_data` field is not interpreted by the kernel at all; it is the application's correlation token, and its opacity is what lets one ring carry heterogeneous operations without a type tag in the completion record.

### 22.8.4 When one is preferable to the other

The choice is not a matter of one interface being universally better. Readiness notification is simple, composes naturally with existing descriptor loops, and requires no ring setup. It remains the right tool when the number of operations after a wakeup is small and when the application already has an epoll-based architecture. The ring interface pays a setup cost in exchange for batching, fewer transitions, explicit ordering, and the ability to hand blocking work to a worker pool. It is the right tool when many operations can be described in advance and when completion can be consumed in batches. [28-tracing-and-observability.md](28-tracing-and-observability.md) returns to this comparison when it contrasts asynchronous mechanisms from an observability perspective; this chapter owns the I/O-specific part of it.

## 22.9 The rings: setup, submission, and completion

### 22.9.1 Setup and access control

`io_uring_setup()` at `io_uring/io_uring.c:3924` is the static setup helper. The syscall wrapper `SYSCALL_DEFINE2(io_uring_setup, ...)` at line 3963 first calls `io_uring_allowed()` and then calls the helper at line 3972. `io_uring_setup()` copies `struct io_uring_params` from user memory, rejects nonzero reserved fields and unknown setup flags, and calls `io_uring_create()`. `io_uring_allowed()` at line 3941 implements the runtime gate: a sysctl value of two disables the interface entirely; a value of zero or `CAP_SYS_ADMIN` allows it; otherwise the caller must belong to the configured group. It finishes with the LSM hook `security_uring_allowed()`. Build-time enablement and runtime availability are therefore different questions: `CONFIG_IO_URING` is enabled in the reference build, but a system administrator can still disable the syscall at runtime.

### 22.9.2 Creating the context and the shared regions

`io_uring_create()` at `io_uring/io_uring.c:3787` sanitizes and fills the parameters, allocates the context through `io_ring_ctx_alloc()` at line 317, sets the clock, derives several performance flags such as `task_complete`, `lockless_cq`, and `syscall_iopoll`, and records the submitter task for single-issuer rings. It then calls `io_allocate_scq_urings()` at line 3596, which computes the combined ring size with `rings_size()`, creates the ring region through `io_create_region()`, and sets `ctx->rings` to the resulting `struct io_rings` pointer. The masks and entry counts are stored in the shared ring at lines 3626-3629. A second region holds the `struct io_uring_sqe` array, and the `sq_array` of indices is placed inside the ring region unless `IORING_SETUP_NO_SQARRAY` was requested. The application-visible handle is an anonymous inode created by `io_uring_get_file()` at line 3671 with the `[io_uring]` name and `io_uring_fops`; the file descriptor is installed last so that a partially initialized context is never reachable. `io_is_uring_fops()` at line 3591 lets other code recognize that descriptor.

### 22.9.3 Setup flags

The setup flags in `include/uapi/linux/io_uring.h:172-232` determine which execution model a ring uses. `IORING_SETUP_IOPOLL` asks the kernel to poll device completion queues instead of taking interrupts; `IORING_SETUP_SQPOLL` enables a kernel thread that consumes the SQ; `IORING_SETUP_SQ_AFF` pins that thread to a CPU; `IORING_SETUP_CQSIZE` lets the application choose a CQ size; `IORING_SETUP_CLAMP` clamps oversized requests; `IORING_SETUP_ATTACH_WQ` shares a worker pool; `IORING_SETUP_R_DISABLED` starts the ring disabled; and `IORING_SETUP_SUBMIT_ALL` continues after an invalid entry. The task-run family at lines 187-206 includes `IORING_SETUP_COOP_TASKRUN`, `IORING_SETUP_TASKRUN_FLAG`, `IORING_SETUP_DEFER_TASKRUN`, and `IORING_SETUP_SINGLE_ISSUER`, which control where completion task work runs and whether only one task may submit. `IORING_SETUP_SQE128` and `IORING_SETUP_CQE32` enlarge descriptors, `IORING_SETUP_NO_MMAP` and `IORING_SETUP_REGISTERED_FD_ONLY` support pre-registered memory, `IORING_SETUP_NO_SQARRAY` removes the indirection array, and `IORING_SETUP_HYBRID_IOPOLL` and `IORING_SETUP_CQE_MIXED` at lines 226 and 232 extend the polling and completion modes. `io_uring_sanitise_params()` at `io_uring/io_uring.c:3678` rejects incompatible combinations, for example a task-run flag with SQPOLL, or deferred task work without a single issuer.

### 22.9.4 Submission

The application writes SQEs into the mapped array, writes their indices into `sq_array`, and advances the SQ tail. The kernel reads the tail with `smp_load_acquire()` in `io_sqring_entries()` at `io_uring/io_uring.h:430`, which also clamps the count to the ring size. `io_uring_enter()` at `io_uring/io_uring.c:3455` is the submission syscall. It validates flags, resolves the ring file descriptor, rejects a disabled ring, and takes one of two branches. Under `IORING_SETUP_SQPOLL` it does not submit; it wakes the polling thread if asked and returns the requested count. Otherwise it takes `ctx->uring_lock` and calls `io_submit_sqes()` with the requested number of entries.

`io_submit_sqes()` at `io_uring/io_uring.c:2420` is the batch loop. It takes the minimum of the requested count and the available entries, starts a submission state for batching, and for each slot allocates a request with `io_alloc_req()`, fetches the descriptor with `io_get_sqe()`, and hands it to `io_submit_sqe()` at line 2290. The latter initializes the request, handles link chains, and either queues the chain for asynchronous submission or calls `io_queue_sqe()` at line 2069 for immediate issue. After the loop, `io_submit_state_end()` flushes deferred completions and block plugging, and `io_commit_sqring()` at line 2368 publishes the cached head with `smp_store_release()`. The acquire on the tail and the release on the head are the two halves of the shared-ring protocol; the comment at line 2372 explains that the release is needed because the application may reuse an SQ entry as soon as the head moves.

### 22.9.5 Completion

Issue begins with `io_issue_sqe()` at `io_uring/io_uring.c:1841`, which resolves the file, calls the opcode-specific handler through `io_issue_defs` in `io_uring/opdef.c:54`, and either completes the request or records that completion is deferred. Completion writes an entry with `io_fill_cqe_req()` in `io_uring/io_uring.h:264`, which copies the request's cached `struct io_uring_cqe` into the ring; if the ring is full, `io_cqe_overflow()` at `io_uring/io_uring.c:883` stores the entry on an overflow list. `io_commit_cqring()` at `io_uring/io_uring.h:381` publishes the cached tail with `smp_store_release()`. The application reads the tail with an acquire, consumes entries, and advances the CQ head. The `cq_overflow` counter in the shared ring tells it whether entries were lost.

When the application wants to wait, `io_cqring_wait()` at `io_uring/io_uring.c:2644` clamps the requested minimum to the CQ size, runs pending task work, flushes overflow entries, and adds a wait entry to `ctx->cq_wait` with `io_wake_function()`. It supports timeouts, signal masks, and the `IORING_ENTER_NO_IOWAIT` and busy-poll paths. A registered eventfd provides an alternative wakeup source. The completion contract is therefore identical in shape to the submission contract: shared indices, explicit barriers, and a syscall only when the application needs to sleep.

### 22.9.6 SQ/CQ interaction sequence diagram

```mermaid
sequenceDiagram
    participant App as Application
    participant SQ as Shared SQ ring
    participant Kernel as io_uring_enter / io_submit_sqes
    participant Issue as io_issue_sqe / opcode handler
    participant CQ as Shared CQ ring
    App->>SQ: write SQE(s), write indices, store SQ tail
    App->>Kernel: io_uring_enter(to_submit, min_complete)
    Kernel->>SQ: smp_load_acquire(sq.tail)
    Kernel->>SQ: io_get_sqe() reads descriptor by cached head
    Kernel->>Issue: io_submit_sqe() -> io_queue_sqe() -> io_issue_sqe()
    alt completes inline
        Issue->>CQ: io_fill_cqe_req() writes CQE
        Issue->>CQ: io_commit_cqring() store-release cq.tail
    else needs async work
        Issue->>Kernel: io_queue_async() -> io_req_queue_iowq()
        Kernel->>Issue: io_wq_submit_work() on a worker
        Issue->>CQ: fill and commit CQE from task work
    end
    Kernel->>SQ: io_commit_sqring() store-release sq.head
    Kernel-->>App: io_uring_enter returns submitted count
    App->>CQ: acquire cq.tail, read CQE(s), store cq.head
```

### 22.9.7 Fixed resources and ordering

Registration is the mechanism that removes repeated setup work from the hot path. `IORING_REGISTER_BUFFERS`, `IORING_REGISTER_FILES`, and their tagged variants in `include/uapi/linux/io_uring.h:624-697` let an application pin buffers and install files once, then refer to them by index. The context stores them in `file_table` and `buf_table` inside the submission group of `struct io_ring_ctx`. `IORING_REGISTER_IOWQ_AFF` and `IORING_REGISTER_IOWQ_MAX_WORKERS` control the worker pool, `IORING_REGISTER_RESTRICTIONS` installs an opcode and flag whitelist used by `io_check_restriction()` at `io_uring/io_uring.c:2112`, and `IORING_REGISTER_EVENTFD` connects notification. Ordering comes from `IOSQE_IO_LINK` and `IOSQE_IO_HARDLINK` bits in the SQE: linked requests are collected into `struct io_submit_link` and submitted only when the chain is complete, with failure semantics that differ between soft and hard links. `IORING_REGISTER_RESIZE_RINGS` and `IORING_REGISTER_QUERY` at lines 685 and 690 are handled through the registration interface rather than setup, which is why the ring geometry can change after creation.

## 22.10 Issue paths and the worker pool

### 22.10.1 Inline issue and the issue table

`io_queue_sqe()` at `io_uring/io_uring.c:2069` issues a request with `IO_URING_F_NONBLOCK` and `IO_URING_F_COMPLETE_DEFER`, meaning the handler must not block and completion should be batched under the ring lock. If the handler returns an error, `io_queue_async()` decides whether to arm polling or hand the request to a worker. The opcode dispatch table `io_issue_defs` in `io_uring/opdef.c:54` maps each `IORING_OP_*` value to a preparation function, an issue function, and flags describing file requirements and pollability. `struct io_issue_def` is therefore the bridge between the UAPI opcode space and kernel handlers.

### 22.10.2 Read and write handlers

`io_read()` at `io_uring/rw.c:1029` and `io_write()` at line 1129 are the handlers for the ordinary read and write opcodes. Their command object is `struct io_rw` at line 30, whose first member is a `struct kiocb`; the comment explicitly notes the layout dependency. `__io_read()` at line 914 imports the buffer, calls `io_rw_init_file()` at line 850 to check `FMODE_READ` and translate `rwf_t` flags into `ki_flags`, calls `rw_verify_area()` at line 950, and then calls `io_iter_do_read()` at line 832. That helper calls `file->f_op->read_iter` when present and falls back to a loop over `read` otherwise. The write handler is the mirror image. The shared code path is exact: the same file method, the same position validation, and the same error conventions as the synchronous path. The only differences are that the control block lives in a request object and that a non-blocking attempt may be reissued from a worker.

`io_file_supports_nowait()` at `io_uring/rw.c:38` shows the decision rule for inline issue. A file with `FMODE_NOWAIT`, recorded as `REQ_F_SUPPORT_NOWAIT`, can be attempted without blocking. Otherwise, if the file can be polled, the kernel inspects the current poll mask. If neither condition holds, the request is punted. This is the precise sense in which asynchronous I/O can still perform synchronous work underneath: a blocking file is executed on a worker thread so that the submitting thread and the ring are not stalled.

### 22.10.3 Async punt and task work

When a request cannot be issued inline, `io_req_queue_iowq()` at `io_uring/io_uring.c:532` installs `io_req_queue_iowq_tw()` as the request's task-work function and calls `io_req_task_work_add()`. Task work runs in a context where the ring lock can be taken, and `io_queue_iowq()` then calls `io_wq_enqueue()` at line 524 on the task's pool. The comment at line 520 checks that the task belongs to the same thread group before enqueueing. This indirection exists because an arbitrary completion or issue context cannot safely manipulate the ring's submission state; task work provides a serialized, lock-aware handoff. The task-work primitive itself is owned by [12-synchronization.md](12-synchronization.md).

### 22.10.4 Worker creation and execution

`io_wq_enqueue()` at `io_uring/io-wq.c:1003` determines the accounting category from the work flags, inserts the work item under `acct->lock`, clears the stalled bit, and tries to activate a free worker under RCU. If none is free and the work is concurrent or no worker is running, it calls `io_wq_create_worker()`. `io_wq_create()` at line 1228 initializes both accounting categories, sets the bound limit from the argument and the unbound limit from `RLIMIT_NPROC`, allocates the CPU mask, and registers a CPU-hotplug callback. A worker thread executes `io_wq_worker()` at line 680, which names itself `iou-wrk-<pid>`, repeatedly pulls work through `io_acct_run_queue()` and `io_worker_handle_work()`, and sleeps on a timeout when idle. `io_wq_submit_work()` at `io_uring/io_uring.c:1902` recovers the `struct io_kiocb` from the work item, issues it with `IO_URING_F_UNLOCKED | IO_URING_F_IOWQ`, and handles `-EAGAIN` by arming a poll handler, retrying, or failing. The worker thread is therefore a general execution context for requests that could not make progress inline, not a separate I/O engine.

Hashing is the mechanism that preserves ordering where it is needed. `io_wq_hash_work()` at `io_uring/io-wq.c:1057` stores a hash key in the upper bits of the work flag word, and the comment says the result is that hashed items are not executed in parallel, which is how buffered writes to the same inode avoid corrupting each other. `IORING_REGISTER_IOWQ_AFF` and `IORING_REGISTER_IOWQ_MAX_WORKERS` change the pool's affinity and size, while the UAPI `enum io_wq_type` values distinguish bound from unbound work.

### 22.10.5 The SQ polling thread

With `IORING_SETUP_SQPOLL`, submission moves to a kernel thread created by `io_sq_offload_create()`. `io_sq_thread()` at `io_uring/sqpoll.c:292` names the thread `iou-sqp-<pid>`, optionally pins it to the CPU supplied in `sq_thread_cpu`, and loops over the contexts attached to the shared `struct io_sq_data`. It calls `__io_sq_thread()` to consume SQ entries, runs task work, and handles NAPI busy polling when configured. Before sleeping it sets `IORING_SQ_NEED_WAKEUP` in every context's `sq_flags` at lines 377-379, performs a barrier, rechecks the SQ tails, and only schedules when no context has work. On wakeup it clears the flag at lines 404-406. `sq_thread_idle`, defaulted to one second at lines 476-478, controls how long the thread spins before sleeping. The application can therefore submit by writing the ring without entering the kernel, as long as it checks the wakeup flag and calls `io_uring_enter` with `IORING_ENTER_SQ_WAKEUP` when the thread has slept.

### 22.10.6 Polled completion and hybrid polling

`IORING_SETUP_IOPOLL` selects polled completion instead of interrupt-driven completion. The `iopoll` member of `struct file_operations` at `include/linux/fs.h:2276` is the file-side hook; a request that supports it is placed on `ctx->iopoll_list`, and `io_iopoll_check()` is called from `io_uring_enter()` when `IORING_ENTER_GETEVENTS` is set. When both IOPOLL and SQPOLL are selected, `io_uring_create()` sets `syscall_iopoll` only when SQPOLL is absent, because the polling thread reaps completions itself. `IORING_SETUP_HYBRID_IOPOLL`, defined at `include/uapi/linux/io_uring.h:226`, adds a time-bounded form of polling; `struct io_ring_ctx` carries a `hybrid_poll_time` field for it at `include/linux/io_uring_types.h:351`. Polling trades CPU time for lower completion latency and is most useful on fast devices, which is why it is a setup-time choice rather than a per-request default.

### 22.10.7 Multishot, provided buffers, and cancellation

Several features change the one-SQE-one-CQE assumption. A multishot request, such as `io_read_mshot()` at `io_uring/rw.c:1043`, posts multiple completions from one submission and uses `IORING_CQE_F_MORE` to tell the application that the request is still armed. Provided buffers let the kernel choose a buffer from a group at issue time, with `IORING_CQE_F_BUFFER` returning the selected index. Fixed files and fixed buffers remove per-request reference counting and pinning. Cancellation is handled through the `cancel_table` and the `io_uring_register` sync-cancel opcode; the details of task_work and cancellation semantics belong to [12-synchronization.md](12-synchronization.md), and this chapter names only the ring-side structures.

Polling is the other way a request avoids a worker. `io_arm_poll_handler()` arms the file's `poll` method through the polling machinery in `io_uring/poll.c`, registering the request on the file's wait queue; when the file becomes ready, `io_poll_issue()` at `io_uring/io_uring.c:1870` reissues the operation with `IO_URING_F_NONBLOCK | IO_URING_F_MULTISHOT | IO_URING_F_COMPLETE_DEFER`. A multishot read that returns `-EAGAIN` recycles its selected buffer and returns `IOU_RETRY`, leaving the poll handler armed for the next readiness event, as `io_read_mshot()` shows at `io_uring/rw.c:1064-1097`. If polling is unavailable, `-EAGAIN` from a non-blocking issue is the signal that `io_queue_async()` must send the request to the worker pool. Inline completion, poll arm, and worker punt are the complete set of choices the issue path has, and all three preserve the same `user_data` correlation and result conventions described above.

### 22.10.8 Teardown

`io_ring_ctx` owns a `struct llist_head` of fallback work, a `delayed_work` for fallback processing, an `exit_work` item, and a `struct completion` used while dropping references. `io_ring_ctx_wait_and_kill()` is called from the setup error path, and `io_wq_put_and_exit()` at `io_uring/io-wq.c:1351` tears down a worker pool. `io_sq_thread_finish()` at `io_uring/sqpoll.c:101` parks the shared polling data, unlinks the context from its list, recomputes the idle timeout, unparks it, and drops the reference to that shared data; the thread exits only when the last attached context is gone. The ordering matters: the file descriptor is installed last at setup and the ring is made unreachable first at teardown, so that no entry point can observe a half-constructed or half-destroyed context.

## 22.11 Interactions with other subsystems

[18-virtual-filesystem.md](18-virtual-filesystem.md) owns the descriptor, inode, and superblock objects that this chapter receives; the `struct file` passed to a read handler and the `fget()` performed by `io_file_get_normal()` at `io_uring/io_uring.c:2017` are consumers of that machinery. [19-page-cache-and-writeback.md](19-page-cache-and-writeback.md) owns the folio batch, dirty accounting, and flusher behavior; `filemap_read()` and `generic_perform_write()` are the I/O-side callers. [20-block-layer.md](20-block-layer.md) owns the `struct bio` built by `iomap_dio_submit_bio()` and by the buffered read path; this chapter stops once a sector range is handed over. [21-filesystems.md](21-filesystems.md) owns the `iomap_begin` implementations that the generic loops call. [15-process-address-space.md](15-process-address-space.md) owns the VM side of a file mapping, including page tables and fault accounting. [06-system-calls-and-entry.md](06-system-calls-and-entry.md) owns the entry transition that precedes both `vfs_read` and `io_uring_setup`. [12-synchronization.md](12-synchronization.md) owns the spinlocks, mutexes, wait queues, and task work used throughout. [28-tracing-and-observability.md](28-tracing-and-observability.md) is the later consumer that contrasts this asynchronous interface with other mechanisms; it owns the tracing implementation.

The non-interactions are equally important. This chapter does not describe how a bio becomes a request or how a request is merged and dispatched; that is chapter 20. It does not describe how dirty folios are selected by the flusher or how memory pressure forces writeback; that is chapter 19. It does not describe how a pathname is resolved to a dentry; that is chapter 18. It does not describe page-table manipulation, the reverse map, or reclaim of mapped pages; that is chapters 15 and 16. It does not describe the implementation of tracepoints or the tracing framework; that is chapter 28. Keeping these edges explicit is what allows each mechanism to have one authoritative description.

## 22.12 Then and now

> **Then and now:** The 2.6-era description of file I/O centered on the `read` and `write` system calls, a buffer head layered over a page, and a POSIX asynchronous I/O interface whose submission and completion were separate system calls carrying arrays of control blocks. A typical high-performance server used readiness notification and a pool of threads to overlap operations. Linux 6.18 keeps the synchronous system calls and the readiness model but has replaced the buffer-head view with folios, the indirect block map with iomap extents, and the old asynchronous interface with shared submission and completion rings that let an application describe a batch of operations and reap results without a system call per event. The old navigation anchors — buffer heads, indirect blocks, and an asynchronous path built from arrays of `struct iocb` — should not be used to read this tree. The structures named in this chapter are the ones that exist now, and the older asynchronous interface remains compiled as `CONFIG_AIO` without being the mechanism that modern applications build on.

## 22.13 The later-kernel boundary

The control flow above is stated for the 6.18 source tree. Later-kernel observations are deliberately isolated below so that a reader never mistakes a subsequent feature for a field or opcode in this tree. The separation is a source-fidelity rule rather than a stylistic choice: a book whose authority is one kernel version must not send the reader looking for a branch that does not exist in the code being described.

> **Since 6.18:** Development after this reference point has continued along the same axes that are already visible in the 6.18 source: the registration surface has grown, ring resizing and querying have been refined, task-run and single-issuer completion paths have been tuned, and provided-buffer and multishot semantics have been extended. Those later developments are not part of Linux 6.18. In this tree the opcode table, setup flags, and registration opcodes are exactly those in `include/uapi/linux/io_uring.h`, the ring layout is the one in `include/linux/io_uring_types.h`, and the worker implementation is the one in `io_uring/io-wq.c`. The durable idea is the split between a shared submission interface, a kernel-side execution engine, and a shared completion interface; that split is already fully present in 6.18, and later refinements should be read as changes within it rather than as a different architecture.

## 22.14 Configuration summary

The table records the exact symbols and states used in this chapter. States combine the upstream defconfig with Kconfig defaults and select chains where the defconfig has no line.

| Symbol | Reference state | Evidence and consequence |
|---|---|---|
| `CONFIG_IO_URING` | enabled (`default y`) | `init/Kconfig:1837-1840`; no literal line in `arch/x86/configs/x86_64_defconfig`, but the `default y` supplies it. The ring interface is compiled. |
| `CONFIG_IO_WQ` | enabled | Hidden bool at `fs/Kconfig:422-424`, selected by `CONFIG_IO_URING` at `init/Kconfig:1839`. Worker threads are compiled. |
| `CONFIG_EPOLL` | enabled (`default y`) | `init/Kconfig:1784-1786`; readiness notification is compiled. |
| `CONFIG_EVENTFD` | enabled (`default y`) | `init/Kconfig:1809-1811`; ring-to-event-loop notification is compiled. |
| `CONFIG_AIO` | enabled (`default y`) | `init/Kconfig:1829-1831`; the older asynchronous interface remains compiled but is not the subject of this chapter. |
| `CONFIG_FS_IOMAP` | enabled | Hidden bool at `fs/Kconfig:18-19`, selected by `CONFIG_EXT4_FS` at `fs/ext4/Kconfig:8`; ext4 is `=y` in the defconfig, so iomap is compiled. |
| `CONFIG_FS_DAX` | NOT SET | Defaultless bool at `fs/Kconfig:58-63`, depends on `ZONE_DEVICE`, absent from defconfig; `IOMAP_DAX` expands to zero in the reference build. |
| `CONFIG_IO_URING_ZCRX` | gated by dependencies | `def_bool y` at `io_uring/Kconfig:6-11` with `IO_URING`, `PAGE_POOL`, `INET`, and `NET_RX_BUSY_POLL`; not treated as baseline behavior here. |
| `CONFIG_BLK_DEV_UBLK` | NOT SET | Defaultless tristate absent from the defconfig; it selects `CONFIG_IO_URING` at `drivers/block/Kconfig:331-333` but is not the reason the ring interface is enabled. |

Two traps are worth naming. A missing defconfig line does not imply a missing feature: `CONFIG_IO_URING`, `CONFIG_EPOLL`, `CONFIG_EVENTFD`, and `CONFIG_AIO` are all enabled by defaults. Conversely, a source file can exist while its compiled behavior is absent: `CONFIG_FS_DAX` is defaultless and dependent on `ZONE_DEVICE`, so the direct-access branch in `include/linux/iomap.h` is not active in the reference build. The `CONFIG_IO_URING_ZCRX` case combines both ideas: the symbol has a `def_bool y`, but four dependencies decide whether the condition is satisfied, so this chapter describes zero-copy receive as gated rather than as a baseline storage feature.

## 22.15 Further reading

The official documentation in the 6.18 source tree that matches this chapter is `Documentation/filesystems/vfs.rst` for the generic object model consumed from chapter 18, `Documentation/block/ublk.rst` for the userspace block driver that selects the ring interface, and `Documentation/networking/iou-zcrx.rst` for the gated zero-copy receive interface. This tree has no general io_uring documentation directory under Documentation and no Documentation/filesystems/iomap.rst file, so the authoritative descriptions of the submission and completion structures and of the iomap interface are the source headers `include/uapi/linux/io_uring.h`, `include/linux/io_uring_types.h`, and `include/linux/iomap.h`. The implementation files `io_uring/io_uring.c`, `io_uring/io-wq.c`, `io_uring/rw.c`, `io_uring/sqpoll.c`, `io_uring/memmap.c`, `fs/iomap/buffered-io.c`, `fs/iomap/direct-io.c`, `mm/filemap.c`, and `fs/eventpoll.c` remain the final authority for the control flow described above.
