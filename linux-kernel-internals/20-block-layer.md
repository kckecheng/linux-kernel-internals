# Chapter 20: Block layer

This chapter gives a source-verified, code-level account of the block layer on x86-64 in Linux 7.4. It explains how a `struct bio` produced by a filesystem or by writeback becomes a `struct request`, how that request is assigned a tag and moved from a per-CPU software queue to a hardware queue, how an optional I/O scheduler reorders it, how a driver's `queue_rq` callback hands it to a device, and how completion travels back to the original bio. It consumes the writeback stream described in [19-page-cache-and-writeback.md](19-page-cache-and-writeback.md) and defines the canonical block-layer names that [24-char-and-block-drivers.md](24-char-and-block-drivers.md) uses when it describes the driver side of the same boundary. It owns the generic request path: the bio, the request queue, blk-mq software and hardware contexts, the elevator framework, the request-QoS stack, and the submission path up to the driver callback. This chapter implements its own material and consumes C5 via [Chapter 10, Interrupts and exceptions](10-interrupts-and-exceptions.md) and C7 via [Chapter 18, Virtual filesystem](18-virtual-filesystem.md).

Validated against: Linux 7.4 (x86_64)

## 20.1 The gap between a bio and a device command

A filesystem thinks in logical blocks, folios, and byte ranges. A storage device thinks in commands, tags, submission queues, and completion queues. Neither side can use the other's vocabulary directly, and the gap between them is wider than a simple translation of addresses. Requests from many processes arrive at the same disk, they have different priorities and different latency goals, they may be mergeable with one another, they must be throttled when a cgroup exceeds its budget, and they must be retried or timed out when a device misbehaves. The block layer is the subsystem that owns all of those concerns. It accepts a `struct bio` from an upper layer, turns it into a `struct request`, makes the scheduling and accounting decisions that apply to that request, and finally invokes a driver callback that builds the device-specific command.

> **Concept anchor (C7):** At the operating-system level, the file abstraction turns devices into named byte streams, so a uniform set of operations can move data to and from storage without callers understanding the device; caching and writeback then reconcile the speed of memory with the durability of the medium. The kernel must implement the objects and operation tables that expose that byte-stream view, and it must translate the resulting requests into device commands at a well-defined boundary. Chapter 18 owns the file, inode, and dentry objects and the VFS operations that produce a bio; see [Chapter 18, Virtual filesystem](18-virtual-filesystem.md). This chapter starts on the far side of that boundary, where the bio already carries a vector of pages and a sector range. It does not re-derive how a file offset became that range, but it must preserve the abstraction's guarantees while merging, splitting, scheduling, and dispatching the request, and it must report completion back through the callback the submitter supplied.

The key architectural decision is that the block layer treats the bio and the request as distinct objects with distinct lifetimes. A bio describes a contiguous vector of memory pages and a range of a block device; it is the unit that upper layers allocate, split, clone, and complete. A request is the unit that the driver sees: it carries a tag, a queue context, state flags, accounting timestamps, and a list of bios. One request can hold several bios after merging, and a single large bio can be split into several requests when it exceeds the device's limits. Keeping the two objects separate is what allows the layer to do merging, splitting, scheduling, and throttling without forcing filesystem code or driver code to understand the other's data model.

The boundary is deliberately narrow. This chapter stops at the `queue_rq` callback in `struct blk_mq_ops` and at the completion path that re-enters the block layer from the driver. The code that turns a request into a command descriptor ring entry, that programs doorbells, and that reaps a completion queue belongs to the device driver and is described in [24-char-and-block-drivers.md](24-char-and-block-drivers.md). The reason a disk write eventually becomes a bio is described in [19-page-cache-and-writeback.md](19-page-cache-and-writeback.md); this chapter starts when that bio is already fully formed and ready to be submitted.

> **Concept anchor (C5):** At the operating-system level, asynchronous hardware and software events interrupt the current context, and deferred work separates what must be handled urgently from what can wait; the kernel must provide an event-delivery path that does not lose notifications and a mechanism that runs the late work in a safe context. An I/O completion is exactly such an event: the device signals asynchronously, and the result must reach the submitter without the submitting thread polling or blocking. Chapter 10 owns interrupt delivery and the deferred-work primitives; see [Chapter 10, Interrupts and exceptions](10-interrupts-and-exceptions.md). This chapter consumes only the boundary contract: a driver's completion callback re-enters the block layer, which calls `bio_endio()` so the upper layer learns the request finished. It stops at that callback and leaves the interrupt handler and softirq or workqueue machinery to the driver and to chapter 10, naming them only where the queue path depends on them.

### 20.1.1 Why multiqueue replaced the single queue

The historical block layer serialized all I/O to a device through one request queue and one queue lock. That design was acceptable when a disk could accept only a handful of outstanding commands from a single path. Modern NVMe and SCSI devices expose many hardware submission queues, often one per CPU or per group of CPUs, and can execute thousands of commands concurrently. A single lock and a single dispatch list would turn that parallelism into a bottleneck long before the device was saturated.

blk-mq is the answer. It builds a two-level queue hierarchy. Each submitting CPU owns a software queue, `struct blk_mq_ctx`, declared in the private header `block/blk-mq.h:19`. Each hardware submission queue is represented by a `struct blk_mq_hw_ctx`, declared at `include/linux/blk-mq.h:322`. A mapping table assigns software queues to hardware queues, so a CPU normally deposits a request into a context that is local to it and a hardware queue whose lock is shared with only a few other CPUs. Tags are allocated from bitmaps rather than by searching a linear list, and the per-CPU nature of the software queues means the common insertion path needs no global lock.

The second benefit of the hierarchy is that it gives the I/O scheduler a well-defined place to sit. A scheduler is attached to the request queue as an elevator and is invoked when a batch of requests is ready to be moved from software queues to a hardware queue. It can merge, reorder, and delay requests without the driver knowing that it exists. When no scheduler is active, the layer takes a direct path from the software queue to the hardware dispatch list. Both paths converge on the same `queue_rq` callback, which is why a driver does not need separate code for scheduled and unscheduled I/O.

### 20.1.2 Reference build and scope

The source of truth is the Linux 7.4 source tree. The reference configuration is the upstream `arch/x86/configs/x86_64_defconfig`, not a distribution configuration. Configuration-dependent behavior is labeled with the exact `CONFIG_*` symbol and its state in that build. The most important facts are stated here and revisited in the configuration summary. `CONFIG_BLOCK` is enabled by Kconfig default `y`. `CONFIG_BLK_CGROUP` is `=y` at line 15 of the reference defconfig, overriding its Kconfig default of `n`. `CONFIG_BLK_CGROUP_IOLATENCY` is `=y` at line 58, `CONFIG_BLK_CGROUP_IOCOST` is `=y` at line 59, and `CONFIG_BLK_CGROUP_IOPRIO` is `=y` at line 60 of that file. `CONFIG_BLK_DEV_IO_TRACE` is `=y` at line 269. The exact source locations for all of these symbols are collected in section 20.11.

The I/O scheduler state needs care because two of the schedulers are enabled by Kconfig defaults rather than by explicit defconfig lines. `CONFIG_MQ_IOSCHED_DEADLINE` and `CONFIG_MQ_IOSCHED_KYBER` are `default y` in `block/Kconfig.iosched`, so both are enabled in the reference build even though neither appears in the defconfig. `CONFIG_IOSCHED_BFQ` is a defaultless tristate with no defconfig line and no select chain, so it is NOT SET. `CONFIG_BFQ_GROUP_IOSCHED` has `default y` but depends on `CONFIG_IOSCHED_BFQ`, so it is not effective. Section 20.11 gives the exact Kconfig line ranges for each of these symbols. There is no `CONFIG_IOSCHED_NONE` symbol: the scheduler called "none" in sysfs is simply the path taken when no elevator is attached to the queue.

The NVMe driver is present in the source tree but not built by this reference configuration. `CONFIG_BLK_DEV_NVME` and `CONFIG_NVME_CORE` are NOT SET, as are `CONFIG_NVME_MULTIPATH` and `CONFIG_NVME_HWMON`. Section 20.8 therefore describes the submission path as it exists in the source, labeled accurately as code that would be compiled only when those symbols are enabled. It does not claim that an NVMe device is present in the reference build.

A third structural fact is worth stating before the details. The block layer is a layer, not a single device driver, and many devices are reached through stacked block devices that sit between a filesystem and the hardware. A stacking driver can build a new bio from an incoming one and call `submit_bio()` again on a lower queue; the generic layer sees each submission as an independent event and does not need to know that the caller is itself a block driver. Bio-based stacking preserves the vector description and lets the lower queue make its own splitting and merging decisions. Request-based stacking instead moves an already built `struct request` to another queue, which preserves properties such as the tag and the request's identity but requires the two queues to agree on their limits. Both routes eventually reach a `queue_rq` callback on the real hardware queue. This is why the interfaces described here are defined in terms of bios and requests rather than in terms of one particular device: the same contract has to work at every level of a stack.

Two boundaries matter for this chapter. First, it does not re-derive dirty-page throttling or the flusher workqueue: those belong to [19-page-cache-and-writeback.md](19-page-cache-and-writeback.md), and this chapter receives their output as calls to `submit_bio()`. Second, it does not describe driver queues, interrupt handling, or the registration of a block device with the device model: those belong to [24-char-and-block-drivers.md](24-char-and-block-drivers.md) and [23-device-model-and-drivers.md](23-device-model-and-drivers.md). The generic layer is the subject here, and its ownership is defined by the files under `block/` and the public headers `include/linux/blkdev.h`, `include/linux/blk_types.h`, and `include/linux/blk-mq.h`.

## 20.2 Key data structures

### 20.2.1 The bio

`struct bio` is defined at `include/linux/blk_types.h:210`, not in `include/linux/bio.h`; the comment at `include/linux/bio.h:9` says explicitly that `struct bio`, `struct bio_vec`, and the `BIO_*` flags live in `blk_types.h`. The leading fields are the ones the submission path uses on every request. `bi_next` links the bio into a request's list or a queue's list. `bi_bdev` names the target block device. `bi_opf` is a `blk_opf_t` whose low eight bits encode the operation and whose upper twenty-four bits encode request flags; the split is described by `REQ_OP_BITS` and `REQ_FLAG_BITS` at `include/linux/blk_types.h:311-313`. `bi_flags` holds the `BIO_*` state bits defined at `include/linux/blk_types.h:282`, including `BIO_CLONED`, `BIO_QUIET`, `BIO_CHAIN`, `BIO_REMAPPED`, `BIO_BPS_THROTTLED`, and `BIO_QOS_THROTTLED`. `bi_ioprio` carries the I/O priority, `bi_write_hint` and `bi_write_stream` carry the lifetime and stream hints, and `bi_status` carries the completion status written by the lower layers.

The data itself is described by `bi_iter`, a `struct bvec_iter` that records the current byte offset, the remaining size, and the index of the current vector, and by `bi_io_vec`, a pointer to an array of `struct bio_vec`. `bi_vcnt` is the number of vectors in use and `bi_max_vecs` is the allocated capacity. The fields from `bi_max_vecs` onward are preserved by `bio_reset()` (see the comment at `include/linux/blk_types.h:278`), a fact encoded in `BIO_RESET_BYTES`. `bi_pool` points to the `struct bio_set` from which the bio was allocated, and `__bi_cnt` is the pin count that decides when it is freed. `bi_end_io` and `bi_private` are the completion callback and the caller's private pointer; the callback is the only legitimate way for a submitter to learn that the I/O finished.

A union overlays `bi_cookie`, used for polled completions, with `__bi_nr_segments`, used for plugged zoned writes. Several conditional fields follow. `bi_blkg` and `issue_time_ns` sit inside `#ifdef CONFIG_BLK_CGROUP` at `include/linux/blk_types.h:233-246`, and that symbol is `=y` in the reference build, so these fields are present. `bi_iocost_cost` is nested inside `#ifdef CONFIG_BLK_CGROUP_IOCOST` and is therefore also compiled in this build. `bi_crypt_context` depends on `CONFIG_BLK_INLINE_ENCRYPTION`, which is NOT SET, and `bi_integrity` depends on `CONFIG_BLK_DEV_INTEGRITY`, also NOT SET; neither field exists in the reference build. This is a concrete example of why the exact configuration matters: two readers of the same header see different structures.

### 20.2.2 The vector iterator

A bio does not own a flat buffer; it owns a list of page fragments. `struct bvec_iter` carries `bi_sector`, the starting sector, `bi_size`, the number of bytes remaining, `bi_idx`, the index of the next vector, and `bi_bvec_done`, the offset already consumed inside that vector. The accessors in `include/linux/bio.h` walk the vector list without copying data: `bio_data()` returns a pointer to the current fragment's data, and `bio_next_segment()` advances to the next one. Drivers use these helpers to build scatter-gather lists, and the block layer uses them when it splits a bio against queue limits. The iterator is small enough to live in the bio itself, so advancing it does not require an allocation.

`struct bio_vec` holds the page, the byte offset within the page, and the length. Because the vectors describe pages rather than virtual addresses, the block layer can pass them through stacking drivers and into DMA mapping code without worrying about the submitter's address space. Large folios from the page cache appear as a vector covering several consecutive pages, which is how writeback can submit a multi-page I/O in one bio. The connection to the folio representation is developed in [13-physical-memory.md](13-physical-memory.md); this chapter only needs the fact that the vector is the unit the device layer consumes.

### 20.2.3 The request

`struct request` is defined at `include/linux/blk-mq.h:103`. Its first three fields tie it to the queue hierarchy: `q` points to the owning `struct request_queue`, `mq_ctx` to the software queue that accepted it, and `mq_hctx` to the hardware queue mapped from that software queue. `cmd_flags` carries the operation and common flags, while `rq_flags` carries request-state flags such as `RQF_USE_SCHED` and `RQF_NOWAIT`. `tag` is the tag allocated from the hardware queue's tag set, and `internal_tag` is the tag used internally by the block layer or the scheduler when the driver-visible tag is not suitable.

The payload is described by `__data_len`, the total byte length, and `__sector`, the sector cursor; the leading underscores are a warning that callers should use accessors rather than touching these fields directly. `bio` and `biotail` delimit the list of bios attached to the request, so a merged request can own several bios. The union of `queuelist` and `rq_next` is reused at different stages: while the request waits on a dispatch list, `queuelist` is the list node; while it sits in a tag's request list, `rq_next` is the next pointer. `part` points to the `struct block_device` for the partition, which may differ from the whole disk named by the queue.

Timing fields are central to both scheduling and quality of service. `start_time_ns` records when the request was allocated, `io_start_time_ns` records when it was issued to the device, and `alloc_time_ns` is compiled only under `CONFIG_BLK_RQ_ALLOC_TIME`, which is enabled in the reference build because `CONFIG_BLK_CGROUP_IOCOST=y` selects it. `deadline` is used by deadline-style scheduling and by timeout handling. `state` is an `enum mq_rq_state` tracking the request through allocation, queued, issued, and completed states, and `ref` is an atomic reference count because completion can arrive on a different CPU from submission. `hash` and `ipi_list` share a union: the hash node is used by merge lookup and is destroyed when the request reaches the dispatch list, after which the same storage may hold an inter-processor interrupt completion node. `nr_phys_segments` records the number of DMA segments after physical coalescing, and `stats_sectors` keeps a sector count for statistics even after completion zeroes the cursor.

### 20.2.4 The request queue

`struct request_queue` is defined at `include/linux/blkdev.h:491`. It is the object that represents a block device to the generic layer and the anchor from which most block-layer paths start. `queuedata` is free for the driver's use; NVMe, for example, stores its namespace state there. `elevator` points to the attached `struct elevator_queue`, or is null when no scheduler is active. `mq_ops` points to the driver's `struct blk_mq_ops` table, and `queue_ctx` is a per-CPU array of `struct blk_mq_ctx`. `queue_flags` holds the `QUEUE_*` bits, `queue_depth` and `nr_requests` bound the number of in-flight commands, and `rq_timeout` is the base timeout used by the request timeout work.

The hardware side of the topology is represented by `nr_hw_queues` and `hctx_table`, an xarray indexed by hardware queue number. `q_usage_counter` is a `struct percpu_ref` whose freeze operation lets the kernel quiesce a queue before changing its geometry or elevator; the `bio_queue_enter()` call in the submission path takes a reference from this counter. `queue_lock`, `quiesce_depth`, and `elevator_lock` serialize different classes of change: the first protects queue state, the second tracks nested quiesce calls, and the third protects scheduler switching, which may also change `nr_requests` and hardware-queue tags. `disk` points back to the `struct gendisk`, and `limits` is a `struct queue_limits` describing sector size, maximum sectors per request, maximum segments, alignment, and zoned-device properties.

`rq_qos` is the head of the request-QoS chain and `rq_qos_mutex` protects changes to it; section 20.7 follows that chain. `icq_list` holds the I/O contexts allocated by an elevator. Under `CONFIG_BLK_CGROUP`, which is `=y` here, the queue also carries `blkcg_pols`, `root_blkg`, `blkg_list`, and `blkcg_mutex`, the data needed to associate requests with a cgroup and choose a policy for each hierarchy level. `blk_trace` is compiled under `CONFIG_BLK_DEV_IO_TRACE`, which is `=y` here, so the field is present in the reference build; section 20.9 explains its role. The flush machinery is represented by `fq` and `flush_list`. The comment at `include/linux/blkdev.h:604-613` explains the lock ordering for elevator switches: freeze the queue first, then take `elevator_lock`.

### 20.2.5 The software queue context

`struct blk_mq_ctx` is defined at `block/blk-mq.h:19`, in the private header rather than in `include/linux/blk-mq.h`. Its comment describes it as the state for a software queue facing the submitting CPUs. It is marked `____cacheline_aligned_in_smp`, and its first cacheline contains a `spinlock_t lock` and an array `rq_lists[HCTX_MAX_TYPES]` of request lists. The arrays exist because a device may have more than one hardware queue type, such as a normal queue and a poll queue. `cpu` records the CPU that owns the context, `index_hw[]` records its index within each hardware context, and `hctxs[]` points to those hardware contexts. `queue` points back to the request queue, `ctxs` to the enclosing `struct blk_mq_ctxs`, and `kobj` exposes per-context statistics.

The significance of this structure is that it is per-CPU. A submitter running on CPU n normally inserts into the context for CPU n, so the lock in that cacheline is almost always uncontended. When a hardware queue needs more work, it scans the software contexts mapped to it; the `ctx_map` bitmap on the hardware context tells it which of those contexts have pending requests so that it does not scan empty ones. This arrangement is the reason blk-mq scales with core count in a way the old single-queue design could not.

### 20.2.6 The hardware queue context

`struct blk_mq_hw_ctx` is defined at `include/linux/blk-mq.h:322` with a thorough kernel-doc comment. Its first cacheline holds `lock`, the `dispatch` list of requests that are ready for the hardware but could not yet be sent, and `state`, the `BLK_MQ_S_*` bits recording whether the queue is active, scheduled to restart, or stopped. `run_work` is a delayed work item used when a queue run must happen later, for instance from a different context. `cpumask` describes the CPUs whose software queues map to this hardware queue, and `next_cpu` with `next_cpu_batch` supports round-robin selection when a driver wants to spread work across those CPUs.

`flags` holds the `BLK_MQ_F_*` behavior bits. `sched_data` is owned by the attached I/O scheduler: mq-deadline and kyber place their per-hardware-queue state there. `queue` points to the owning request queue, `fq` to a flush queue when flushes are in use, and `driver_data` to the driver's matching structure. `ctx_map` is an `struct sbitmap` with one bit per software context, set when that context has pending work. `dispatch_from` names the software queue to use when no scheduler is selected, and `dispatch_busy` is an exponentially weighted moving average that tells the submission path whether this hardware queue is falling behind. `type`, `nr_ctx`, and `ctxs` describe the hardware queue type and the array of software contexts mapped to it. `dispatch_wait_lock` and `dispatch_wait` are the wait channel used when no tag is available.

### 20.2.7 The driver operations table

`struct blk_mq_ops` is defined at `include/linux/blk-mq.h:580` and is the contract between the generic layer and the driver. `queue_rq` is the central callback: `blk_status_t queue_rq(struct blk_mq_hw_ctx *, const struct blk_mq_queue_data *)`. The layer calls it once per request ready for the hardware, and the driver returns a status that tells the layer whether the request was accepted, needs a retry, or failed permanently. `commit_rqs` lets a driver that batches commands kick the hardware when an error prevents the usual last-request kick from happening. `queue_rqs` is an optional bulk entry point for a list of requests known to belong to one queue; if it does not drain the list, the layer queues the remainder one by one.

`timeout` is called when a request exceeds its deadline, `poll` checks completion for a specific tag without an interrupt, and `complete` marks a request complete when a driver wants to control that step itself. `init_hctx` and `exit_hctx` let the driver allocate and release per-hardware-queue state, and `init_request` and `exit_request` do the same for each command in the tag set. `cleanup_rq` frees driver-private data for a request that was never completed. `busy` reports whether the queue is currently busy, and `map_queues` lets a driver override the default CPU-to-queue mapping at setup time. `show_rq` is compiled in because `CONFIG_BLK_DEBUG_FS` is enabled in the reference build. `CONFIG_BLK_DEV_IO_TRACE=y` at `arch/x86/configs/x86_64_defconfig:269` selects debugfs at `kernel/trace/Kconfig:744`. `CONFIG_BLK_DEBUG_FS` is `default y` with `depends on DEBUG_FS` at `block/Kconfig:173-176`, so this field is present here. The callback table is the canonical handoff point: everything before it is generic block layer, and everything after it is driver code.

### 20.2.8 Tag sets and tags

A tag is the integer a device uses to name an outstanding command. `struct blk_mq_tag_set`, declared in `block/blk-mq.h`, is created by the driver at setup time and describes the queue depth, the number of hardware queues, the operation table, and the mapping callback. Each `struct blk_mq_hw_ctx` obtains its tags from that set. When queues share tags, a single bitmap governs all hardware queues; when they do not, each hardware queue has its own bitmap. The queue carries `sched_shared_tags` at `include/linux/blkdev.h:556` for the scheduler's own tag allocation, and `nr_active_requests_shared_tags` counts requests in flight under a shared-tag policy.

Tag allocation is central to flow control. If no tag is free, a request cannot be issued, and the layer either waits or returns `BLK_STS_RESOURCE` for a nowait request. The allocation path uses `blk_mq_get_tag()`, which is called from `block/blk-mq.c:600` and `block/blk-mq.c:783`, and is paired with a free operation on completion. Because tags are finite, a device's queue depth is the real upper bound on concurrency, and a scheduler that holds requests without tags is really deciding which requests get to compete for a scarce resource.

### 20.2.9 The elevator structures

The elevator framework is declared in `block/elevator.h`. `struct elevator_type` at `block/elevator.h:97` is the registration object for a scheduler. It carries `icq_cache`, a slab cache for I/O contexts, and an `ops` member of type `struct elevator_mq_ops` holding the callbacks the scheduler implements. `icq_size` and `icq_align` describe those contexts, `elevator_attrs` points to the sysfs attribute array, `elevator_name` and `elevator_alias` are the names used for selection, and `elevator_owner` holds the module reference. `list` links the type into the global elevator list, which is how `elv_iosched_store()` finds a scheduler by name and how `elv_iosched_load_module()` asks for a module to be loaded.

`struct elevator_queue` at `block/elevator.h:146` is the per-queue instance. `type` points back to the registered type, `elevator_data` is the scheduler's private allocation, and `et` holds the scheduler's tag information. `kobj` exposes the queue's scheduler attributes in sysfs, `sysfs_lock` serializes attribute access, and `flags` records registration and teardown state. `hash` is a hashtable used by merge lookup. A queue with no scheduler has a null `elevator` pointer, which is the "none" state described in section 20.6.2.

### 20.2.10 The request-QoS chain

`struct rq_qos` is defined in `block/blk-rq-qos.h`. It carries `ops`, a pointer to `struct rq_qos_ops`; `disk`, the target gendisk; `id`, an `enum rq_qos_id`; and `next`, the link to the next QoS object. The identifiers are `RQ_QOS_WBT`, `RQ_QOS_LATENCY`, and `RQ_QOS_COST`. `struct rq_qos_ops` is a callback table with `throttle`, `track`, `merge`, `issue`, `requeue`, `done`, `done_bio`, `cleanup`, `queue_depth_changed`, and `exit` members. A QoS layer can therefore observe a bio before throttling, a request when it is tracked or issued, and both requests and bios on completion. The chain is ordered, so latency protection and cost control can both act on the same bio without either knowing about the other.

### 20.2.11 Plugs

`struct blk_plug` is declared in `include/linux/blkdev.h` and lives in `current->plug` while a task is in a section that batches submissions. A plug accumulates requests on a private list instead of sending each one to the hardware immediately. The benefit is merging: several adjacent bios from one task can often be combined into fewer requests before the batch is flushed. `blk_add_rq_to_plug()` places a request on that list, and unplugging walks the list and issues the requests together. The writeback path in [19-page-cache-and-writeback.md](19-page-cache-and-writeback.md) is a natural user of this mechanism because it submits many adjacent folios in one pass. Plugs are per-task rather than per-queue, which means a stacked device sees the batching behavior of the task that submitted it.

### 20.2.12 Queue limits and lifecycle

`struct queue_limits` is embedded in `struct request_queue` as `limits` and is the authoritative description of what a device can accept. Its fields cover the logical and physical block sizes, the maximum sectors in one request, the maximum number of DMA segments, alignment and boundary constraints, discard and write-zeroes capabilities, and the flags that mark a zoned device. The generic layer consults these values rather than asking the driver on each bio: `bio_split_to_limits()` in `block/blk-merge.c` compares a bio against them and cuts it into acceptable pieces, while `submit_bio_noacct()` uses accessor helpers to reject operations the device does not support. A driver declares its limits at setup time and the block layer recomputes derived values when they change; the `limits_lock` mutex protects those updates so that sysfs readers cannot observe a half-updated set.

The lifetime of a queue is controlled by two related operations. `blk_mq_quiesce_queue()` stops dispatch without waiting for already-issued requests to finish; it is used when a short pause is needed, for example while a cgroup controller changes a model. `blk_mq_freeze_queue()` is stronger: it waits for `q_usage_counter`, the percpu reference count embedded in the queue, to drop to zero, which means no bio is in the submission path and no request is outstanding. Freezing is required before changing the number of hardware queues, replacing the elevator, or tearing the queue down, because those operations invalidate state that in-flight requests may be using. The `bio_queue_enter()` call in the submission path takes a percpu reference and therefore participates in the freeze protocol: a submission that is already in progress keeps the counter nonzero, and a new submission made while the queue is frozen sleeps until the freeze is lifted, unless it is a nowait request. The `quiesce_depth` field records nested quiesce calls so that a nested pause does not restart dispatch prematurely.

These two mechanisms explain several otherwise surprising details in the code. The block-layer sysfs attributes that change scheduler or queue geometry begin by freezing the queue. The iocost control path freezes the queue at `block/blk-iocost.c:3396` before updating QoS parameters and at `block/blk-iocost.c:3609` before updating cost-model parameters, then quiesces it at `block/blk-iocost.c:3414` and `block/blk-iocost.c:3611` while reading and applying those parameters. The error paths in `blk_mq_submit_bio()` release the percpu reference with `blk_queue_exit()` so that a failed submission cannot pin a queue forever. Flow control and lifetime are thus enforced by the same counter, which is why the block layer can change its own configuration while devices continue to operate.

## 20.3 From bio to request

### 20.3.1 submit_bio and submit_bio_noacct

The public entry point is `submit_bio()` at `block/blk-core.c:949`. It performs only the duties that are unconditional for every caller: it accounts reads and writes with `task_io_account_read()` and VM events, calls `bio_set_ioprio()` to fill `bi_ioprio` from the task's I/O priority when no priority was supplied, and then calls `submit_bio_noacct()`. The separation is deliberate. Code that already set an I/O priority and already performed accounting can call `submit_bio_noacct()` directly and skip the repeated work.

`submit_bio_noacct()` at `block/blk-core.c:816` is the validation boundary. It starts with `might_sleep()` because throttling may block. It rejects a `REQ_NOWAIT` bio on a queue that does not advertise nowait support, invokes fault injection through `should_fail_bio()`, checks read-only devices and end-of-device conditions, and remaps a partition-relative bio to the whole device with `blk_partition_remap()`. It then filters flush bios early so that bio-based drivers need not implement flush handling. A `switch (bio_op(bio))` validates each operation against the device's limits: read and write pass, discard requires a nonzero maximum discard size, secure erase requires secure-erase support, zone append goes through `blk_check_zone_append()`, write zeroes requires the corresponding limit, and zone-management operations require a zoned device. Driver-private operations and `REQ_OP_FLUSH` are rejected on this path because flush requests are synthesized by the request-based flush state machine.

Only after those checks does `submit_bio_noacct()` call `blk_throtl_bio()`. If throttling decides to defer the bio, it queues the bio and returns true, and the submission path stops here; the bio resumes later through the throttling machinery. Otherwise `submit_bio_noacct_nocheck()` is called, which handles the queue-enter step and dispatches to the multiqueue implementation. On any failure the function writes a `blk_status_t` into `bi_status` and calls `bio_endio()`, so every rejected bio still completes. This property matters to upper layers: a filesystem waiting on writeback completion must not be left with a bio that never reports back.

### 20.3.2 Entering the queue and splitting

Before a request can be built, the submitter must hold a reference to the queue usage counter. `bio_queue_enter()` acquires that reference and may sleep if the queue is frozen; it returns an error for a nowait submission that would have to wait. The reference is released on the error path with `blk_queue_exit()`. Holding it across the rest of the submission is what makes it safe to inspect queue limits after entering: a device reconfiguration cannot change the logical block size or the number of poll queues while the submission is in progress.

The next step is `__bio_split_to_limits()` at `block/blk.h:445`, the inline helper behind the public `bio_split_to_limits()` declared at `include/linux/blkdev.h:1034`. It compares the bio's size and vector count with `q->limits` and, if necessary, cuts the bio into pieces that satisfy the maximum sectors, maximum segments, and alignment requirements of the device. The split helper returns the leading piece that the caller should process and leaves the remainder to be resubmitted by the caller's loop. This is where a large folio from the page cache can become several bios, each small enough for the hardware. Integrity metadata is prepared with `bio_integrity_prep()` when that option is compiled in; it is not compiled in the reference build because `CONFIG_BLK_DEV_INTEGRITY` is NOT SET.

### 20.3.3 blk_mq_submit_bio step by step

`blk_mq_submit_bio()` is declared at `block/blk-mq.h:45` and defined at `block/blk-mq.c:3120`. Its comment lists the three reasons a request may not go straight to hardware: it can be merged with another request, it can be placed on the plug queue for later merging, or an I/O scheduler is active on the queue. The function begins by trying `blk_mq_get_cached_request()` on the current plug. A cached request already holds a queue usage reference, so when one is reused the function skips the `bio_queue_enter()` call; on a later error path the request is returned to the plug's `cached_rqs` list rather than being freed. A bio released from a zone write plug is another special case: it was already prepared on an earlier pass, already holds the reference, and goes directly to the `new_request` label.

The ordinary path acquires the queue reference, rejects misaligned and unsupported-polled bios, splits the bio to limits, and prepares integrity metadata. It then calls `blk_mq_bio_issue_init()` and attempts a merge with `blk_mq_attempt_bio_merge()`. A successful merge attaches the bio to an existing request and the function returns without allocating a new one. Zone append bios that need write plugging are handed to `blk_zone_plug_bio()` and similarly return early. Only when none of those shortcuts applies does the function reach request allocation.

At `new_request`, a cached request is reused directly from the plug or a fresh one is obtained from `blk_mq_get_new_requests()`. Failure to allocate a request produces a would-block error for a `REQ_NOWAIT` bio and a silent drop otherwise; the queue reference is released on the error path. With a request in hand, the function traces allocation with `trace_block_getrq()`, calls `rq_qos_track()` to let every QoS layer see the new request, and converts the bio into the request's fields with `blk_mq_bio_to_request()`. Inline encryption, when enabled, obtains a keyslot here; that option is NOT SET in this build. A flush bio goes to `blk_insert_flush()` and returns, because the flush state machine owns it from that point on.

The final decision is between plugging and issuing. If `current->plug` is set, `blk_add_rq_to_plug()` stores the request and the function returns; the batch is flushed when the plug is released. Otherwise the request is sent either through the scheduler or directly. The condition at `block/blk-mq.c:3236` tests `RQF_USE_SCHED`, or a busy hardware queue on a single-queue device or for a non-synchronous operation. In that case `blk_mq_insert_request()` puts the request on a software queue and `blk_mq_run_hw_queue()` schedules a dispatch. Otherwise `blk_mq_try_issue_directly()` attempts the direct path under `blk_mq_run_dispatch_ops()`. A direct attempt can still fall back to the scheduler path if the hardware cannot accept the request immediately.

### 20.3.4 Allocation and tags

`blk_mq_alloc_request()` at `block/blk-mq.c:681` is the general allocation entry point. It selects a hardware context, obtains a tag with `blk_mq_get_tag()`, initializes the request with driver data from `init_request`, and records the allocation time when that option is compiled. The `blk_mq_get_tag()` call sites at `block/blk-mq.c:600` and `block/blk-mq.c:783` correspond to the batch-allocation path in `__blk_mq_alloc_requests()` and the single-request allocation path in `blk_mq_alloc_request_hctx()`. A request that holds a tag owns it until completion or cancellation, which is why the request carries both a driver-visible `tag` and an `internal_tag`.

The tag is also the index the driver uses to describe the command to the device. On NVMe, for example, the tag becomes the command identifier in the submission queue entry; the driver does not invent a separate identifier. This is why tag allocation is part of the block layer rather than the driver: only the layer knows which requests are outstanding and which scheduling decision has priority when the tag pool is exhausted. A scheduler that is out of tags cannot dispatch, no matter how many requests it holds in its internal queues.

## 20.4 Dispatch and completion

### 20.4.1 Running a hardware queue

`blk_mq_run_hw_queue()` at `block/blk-mq.c:2333` is the general mechanism for asking a hardware queue to make progress. The `async` argument decides whether the work may be handed to `run_work` for later execution; a synchronous call from a context that already holds the necessary locks runs the dispatch inline. The function checks the `BLK_MQ_S_*` state bits and skips queues that are stopped or already scheduled. A hardware queue can be stopped by a driver through the block-layer pause helpers, which is how a driver deals with temporary resource exhaustion without losing requests.

Running a queue does not mean sending one request. The dispatcher drains as many requests as the hardware and the QoS layers permit, so a single run can issue a full batch. This batching is what makes the round-robin and busy-queue heuristics worthwhile: the layer amortizes the cost of a dispatch over many requests, and it can stop as soon as a QoS layer asks it to wait.

### 20.4.2 Scheduler dispatch

When an elevator is attached, requests on software queues are collected by `blk_mq_sched_dispatch_requests()` at `block/blk-mq-sched.c:317`. Its helper `__blk_mq_sched_dispatch_requests()` at `block/blk-mq-sched.c:268` pulls batches from software contexts mapped to the hardware queue using the `ctx_map` bitmap, inserts them into the scheduler, and then calls the scheduler's `dispatch_request` callback to obtain requests in scheduler order. The outer function retries when the helper returns `-EAGAIN`, which is how a scheduler signals that it needs another pass to make progress.

A scheduler's insertion callback is where merging and internal ordering happen. mq-deadline sorts by sector and by expiry time; kyber places requests into latency domains; BFQ places them into per-process queues. Their common contract is the dispatch callback: return one request that is ready for the hardware, or null when nothing should be sent. The layer then hands that request to the common dispatch machinery, so the driver sees exactly the same callback regardless of which scheduler produced the request.

### 20.4.3 The dispatch list and queue_rq

`blk_mq_dispatch_rq_list()` at `block/blk-mq.c:2109` walks a list of requests and calls `q->mq_ops->queue_rq()` for each one. The call is visible at `block/blk-mq.c:2141`, and the second call site at `block/blk-mq.c:2718` is the direct-issue path, which is why both routes converge on the same driver callback. The dispatcher accounts each request as it starts, passes a `struct blk_mq_queue_data` containing the request and the `last` hint, and interprets the returned `blk_status_t`. A success means the driver owns the request until completion. `BLK_STS_RESOURCE` or `BLK_STS_DEV_RESOURCE` means the request must be put back on the dispatch list and the queue marked for a later run. A permanent error completes the request with that status.

The `last` hint is an optimization. A driver that batches commands uses it to decide when to ring a doorbell; the layer sets it on the final request of a batch so that the doorbell is rung once rather than once per request. `commit_rqs()` exists for the case where an error interrupts a batch before the final request is sent. Together these two hooks let the generic layer batch without knowing anything about the device's doorbell protocol.

### 20.4.4 Completion

A driver reports completion by calling `blk_mq_complete_request()` at `block/blk-mq.c:1335`, either directly or through a helper that schedules completion on the appropriate CPU. The function handles the case where the request has already been timed out, updates the completion accounting, and invokes the completion path that unwinds the request: the QoS layers see `done` and `done_bio`, the elevator sees `finish_request`, the tag is freed, and each attached bio is completed with `bio_endio()` through the request's `bi_end_io` callback. The original submitter learns of success or failure only at that callback, which is why the `submit_bio()` documentation at `block/blk-core.c:946-957` warns that the bio must not be touched until it fires.

Completion is deliberately decoupled from submission. The completing CPU may be different from the submitting CPU, especially on a device with MSI-X completion vectors, so the request's `ref` count and the cacheline placement of its fields matter. The block layer does not assume that the submitter is still running; it relies entirely on the references held by the request and the bio. RCU and the memory-ordering rules that make this safe are the subject of [12-synchronization.md](12-synchronization.md).

### 20.4.5 Merging and polled completion

Merging is the first optimization in the request path and it is visible in more than one place. `blk_mq_attempt_bio_merge()` at `block/blk-mq.c:3027` tries to attach an incoming bio to an existing request, first through `blk_attempt_plug_merge()` and then through `blk_mq_sched_bio_merge()`. The latter consults the elevator's `bio_merge` callback when an active scheduler supplies one, and otherwise uses the per-software-queue merge path. The shared merge routine in `block/blk-merge.c` calls `elv_merge()` at `block/blk-merge.c:1195`, defined at `block/elevator.c:268`, which asks the elevator whether the bio fits against an existing request. After a successful merge, `elv_merged_request()` updates the scheduler's ordering state so that its sort key is not stale. The elevator's merge callback is part of `struct elevator_mq_ops`, which is why an active scheduler can influence merging without the generic code knowing its policy. A successful merge avoids a tag allocation, avoids a new request, and reduces the number of commands the device has to execute. The `last_merge` field on `struct request_queue` caches the most recent candidate so that a stream of adjacent bios finds the merge target quickly.

Polling is the complementary optimization on the completion side. A request submitted with `REQ_POLLED` is issued to a hardware queue that the driver has declared poll-capable; `blk_mq_submit_bio()` rejects a polled bio when `blk_mq_can_poll()` says the queue cannot support it. Instead of waiting for an interrupt, the submitter calls `bio_poll()` at `block/blk-core.c:984`, which invokes `blk_mq_poll()` at `block/blk-mq.c:5310`; that function calls the driver's `poll` callback from `struct blk_mq_ops` and reaps completions for the request's cookie. Polling trades CPU time for lower latency and is useful only when the device completes quickly; a driver that cannot meet the latency target simply returns no completions and the caller falls back to waiting. The cookie used by the poll path is stored in the `bi_cookie` member of the `struct bio` union described in section 20.2.1, which is why that union exists. Both polled and interrupt-driven requests converge on the same request completion code once the driver identifies the finished command.

### 20.4.6 The full bio-to-device flow

```mermaid
flowchart TD
    SRC["Filesystem, direct I/O, or writeback"] --> S1["submit_bio"]
    S1 --> S2["submit_bio_noacct: validate operation and limits"]
    S2 --> S3{"Throttled now?"}
    S3 -- yes --> HOLD["Queue in throttle path; resume later"]
    S3 -- no --> S4["submit_bio_noacct_nocheck and bio_queue_enter"]
    S4 --> S5["blk_mq_submit_bio"]
    S5 --> S6{"Cached request or merge available?"}
    S6 -- merge --> MERGE["Attach bio to existing request"]
    S6 -- cached --> CACHED["Reuse cached request"]
    S6 -- no --> SPLIT["Split to queue limits, allocate request"]
    SPLIT --> TAG["blk_mq_get_new_requests and blk_mq_get_tag"]
    TAG --> BUILD["rq_qos_track then blk_mq_bio_to_request"]
    CACHED --> BUILD
    S6 -- zone plug --> ZP["Hold in zone write plug"]
    BUILD --> FLUSH{"Flush bio?"}
    FLUSH -- yes --> FQ["blk_insert_flush state machine"]
    FLUSH -- no --> PLUG{"Plug active?"}
    PLUG -- yes --> PL["blk_add_rq_to_plug; flush on unplug"]
    PLUG -- no --> SCHED{"Scheduler or busy queue?"}
    SCHED -- yes --> INS["blk_mq_insert_request on software queue"]
    SCHED -- no --> DIRECT["blk_mq_try_issue_directly"]
    INS --> RUN["blk_mq_run_hw_queue"]
    RUN --> SDS["blk_mq_sched_dispatch_requests"]
    SDS --> DQ["blk_mq_dispatch_rq_list"]
    PL --> RUN
    DIRECT --> DQ
    DQ --> QRQ["blk_mq_ops queue_rq callback"]
    QRQ --> DRV["Driver builds command and rings doorbell"]
    DRV --> DEV["Device executes and posts completion"]
    DEV --> CMP["blk_mq_complete_request"]
    CMP --> QOS["QoS done callbacks and elevator finish"]
    QOS --> FREE["Free tag and complete attached bios"]
    FREE --> END["bio_end_io callback in submitter"]
    MERGE --> DQ
    FQ --> DQ
```

## 20.5 Queue and context topology

### 20.5.1 Mapping CPUs to hardware queues

The topology is built at queue initialization from the tag set's mapping callback. `blk_mq_map_queues()` in `block/blk-mq-cpumap.c` is the default implementation: it produces a mapping from each possible CPU to a hardware queue, grouping CPUs by the node and queue topology that the driver advertised. A driver with a special layout can override it with the `map_queues` member of `struct blk_mq_ops`. The resulting mapping is what `blk_mq_submit_bio()` uses when it reads `rq->mq_hctx`: the hardware context is determined by the submitting CPU, so a request stays within a small group of CPUs for its whole generic-layer lifetime.

The mapping has two levels of indirection. A `struct blk_mq_ctx` holds `index_hw[]` and `hctxs[]` arrays so that one software queue can refer to several hardware queue types. A `struct blk_mq_hw_ctx` holds `ctxs[]` and `nr_ctx` so that it can scan the software queues mapped to it. The `ctx_map` sbitmap is the runtime summary of which of those software queues have work. When a hardware queue is woken, it uses the bitmap to find candidates instead of walking all CPUs, which keeps the cost proportional to the number of active submitters rather than the machine's CPU count. Some drivers prefer to spread dispatch work across the CPUs in `cpumask` rather than always running it on the submitting CPU; `blk_mq_hctx_next_cpu()` selects the next CPU from that mask using the `next_cpu` cursor and the `next_cpu_batch` counter, changing CPUs only after a batch of work. The batch counter matters because moving a hardware queue run to another CPU migrates a lock and a cacheline, which is expensive if done for every request but cheap when amortized. A device with few queues and many CPUs relies on this rotation to avoid concentrating all dispatch and completion work on one core.

### 20.5.2 Schedulers and QoS in the topology

The elevator sits between the software queues and the hardware dispatch list. It is not a separate thread: it is a set of callbacks invoked by `blk_mq_sched_dispatch_requests()` in the context of whichever CPU is running the hardware queue. Its state is split between `elevator_data` on the request queue and `sched_data` on each hardware context, which is how mq-deadline keeps a per-hardware-queue lock and kyber keeps per-hardware-queue domain state.

The QoS chain sits slightly earlier. `rq_qos_track()` is called in `blk_mq_submit_bio()` before the request is assigned to a scheduler. `rq_qos_throttle()` runs on the allocation path in `blk_mq_get_new_requests()` and on the cached-request reuse path in `blk_mq_submit_bio()`. The two call sites are `block/blk-mq.c:3056` and `block/blk-mq.c:3200`. Both run after the validation in `submit_bio_noacct()` has already passed. The chain is therefore independent of scheduler selection: it applies with mq-deadline, with kyber, and with the none path. A driver that uses `queue_rqs` also sees requests that have already passed the QoS hooks. This layering is what makes cgroup cost control usable regardless of which scheduler an administrator chooses.

```mermaid
flowchart TB
    subgraph SUB["Submitting CPUs"]
        CPU0["CPU 0"]
        CPU1["CPU 1"]
        CPU2["CPU 2"]
        CPU3["CPU 3"]
    end
    subgraph SWQ["Per-CPU software queues: blk_mq_ctx"]
        C0["ctx cpu0 with rq_lists and lock"]
        C1["ctx cpu1 with rq_lists and lock"]
        C2["ctx cpu2 with rq_lists and lock"]
        C3["ctx cpu3 with rq_lists and lock"]
    end
    subgraph RQ["struct request_queue"]
        QOS["rq_qos chain: WBT, latency, cost"]
        ELV["elevator_queue with mq-deadline, kyber, BFQ, or none"]
    end
    subgraph HWQ["Hardware queues: blk_mq_hw_ctx"]
        H0["hctx 0 with dispatch list and ctx_map"]
        H1["hctx 1 with dispatch list and ctx_map"]
    end
    TAGS["blk_mq_tag_set with shared or per-hctx tags"]
    DRV["Driver via blk_mq_ops queue_rq"]
    DEV["Device submission and completion queues"]
    CPU0 --> C0
    CPU1 --> C1
    CPU2 --> C2
    CPU3 --> C3
    C0 --> QOS
    C1 --> QOS
    C2 --> QOS
    C3 --> QOS
    QOS --> ELV
    ELV --> H0
    ELV --> H1
    C0 -. none path .-> H0
    C1 -. none path .-> H0
    C2 -. none path .-> H1
    C3 -. none path .-> H1
    H0 --> TAGS
    H1 --> TAGS
    H0 --> DRV
    H1 --> DRV
    DRV --> DEV
    DEV -. completion via blk_mq_complete_request .-> QOS
```

## 20.6 I/O schedulers

### 20.6.1 The elevator framework

A scheduler registers an `struct elevator_type` through `elv_register()`. The registration puts the type on a global list and creates a slab cache of size `icq_size` for its I/O contexts. Attaching a scheduler to a queue creates an `struct elevator_queue`, allocates the scheduler's `elevator_data`, and initializes the per-hardware-queue `sched_data`. The switch is driven from sysfs: `elv_iosched_store()` at `block/elevator.c:786` parses the requested name, freezes the queue, loads the module if necessary, and swaps the elevator. The companion `elv_iosched_show()` reports the current name. Because the swap changes queue limits and tag counts, the lock ordering documented at `include/linux/blkdev.h:604-613` must be respected.

`elevator_set_default()` at `block/elevator.c:729` implements the boot-time choice. Its comment states the rule: use default elevator settings, and fall back to none if initialization fails. It looks up `mq-deadline` and attaches it only when the device has a single hardware queue or uses shared tags. For a multi-queue device with independent tag sets, it leaves the queue with no scheduler. This is a deliberate performance decision: mq-deadline's sorting is useful for a single rotating queue, but on a device with many parallel queues the hardware already provides the concurrency that a scheduler would try to synthesize.

### 20.6.2 The none path

"none" is not a compiled scheduler and has no configuration symbol. It is the state of a queue whose `elevator` pointer is null, created either by the default rule above or explicitly by `elevator_set_none()` at `block/elevator.c:762`. On the none path, `blk_mq_submit_bio()` sets neither `RQF_USE_SCHED` nor a scheduler-owned busy condition, so `blk_mq_try_issue_directly()` normally issues the request. If the hardware is busy, `blk_mq_insert_request()` still places the request on a software queue and `blk_mq_run_hw_queue()` drains it through `blk_mq_dispatch_rq_list()` without calling any elevator callback. The `dispatch_from` field on the hardware context names the software queue used on this path.

The important consequence is that the none path is not "no queueing". It is "no reordering layer". Requests still wait for tags, still pass through the QoS chain, still sit on per-CPU software queues, and still batch through plugs. It is the correct default for most NVMe-class devices because their internal schedulers and parallel queues already provide the fairness and latency control that a host-side elevator would add. Readers who expect a scheduler to be present on every block device are looking at an assumption from an earlier era.

### 20.6.3 mq-deadline

mq-deadline is registered as `struct elevator_type mq_deadline` at `block/mq-deadline.c:1021`, with `elevator_name` set to `mq-deadline` and `elevator_alias` to `deadline`. Its module alias is `mq-deadline-iosched`. `CONFIG_MQ_IOSCHED_DEADLINE` is `default y` in `block/Kconfig.iosched:4-6` and is therefore enabled in the reference build even though it has no defconfig line. The elevator implementation is compiled in and can be selected at runtime.

`dd_init_sched()` at `block/mq-deadline.c:526` allocates the per-queue `struct deadline_data`, sets up the per-priority FIFO lists and sorted red-black trees, and initializes the per-hardware-queue locks stored in `sched_data`. Requests are inserted into both a sorted tree, for efficient sector-ordered pickup, and a FIFO list, for deadline enforcement. `dd_dispatch_request()` at `block/mq-deadline.c:449` is the callback invoked by the generic dispatcher; it selects an I/O priority class and calls `__dd_dispatch_request()` at `block/mq-deadline.c:322`.

The heart of the policy is visible in that helper. It first drains a per-priority dispatch list. Otherwise it tries to continue a batch of one data direction while `batching` is below `fifo_batch`, which avoids seeking back and forth between reads and writes. When a batch ends, it prefers reads unless writes have been starved `writes_starved` times. Within the chosen direction it uses `deadline_check_fifo()` to decide whether the oldest request's deadline has expired; if so it takes the head of the FIFO list, and if not it takes the sector-ordered next request. The combination is the classic deadline design: sorting for throughput, with an expiry check that prevents starvation. The difference from the historical implementation is that all of this now runs per hardware queue under a per-hardware-queue lock.

### 20.6.4 kyber

Kyber is registered as `kyber_sched` at `block/kyber-iosched.c:1001`, with `elevator_name` set to `kyber`. `CONFIG_MQ_IOSCHED_KYBER` is `default y` in `block/Kconfig.iosched:10-12` and is enabled in the reference build. Its stated purpose in Kconfig is to be a low-overhead scheduler for multiqueue and fast devices: given target latencies for reads and synchronous writes, it self-tunes queue depths to meet them.

`kyber_dispatch_request()` at `block/kyber-iosched.c:790` shows the mechanism. It reads `kyber_queue_data` from the elevator's `elevator_data` and `struct kyber_hctx_data` from the hardware context's `sched_data`, takes the hardware context's lock, and tries to continue dispatching from the current latency domain while the batch limit allows. When the batch is exhausted or the current domain has no requests or no tokens, it advances `cur_domain` through `KYBER_NUM_DOMAINS` and tries the next one. Tokens are the control variable: each domain has a queue depth that is adjusted from measured completion latency, so a domain that is too slow is given fewer outstanding requests. Kyber therefore controls latency by limiting concurrency rather than by sorting sectors.

### 20.6.5 BFQ

BFQ is registered as `iosched_bfq_mq` at `block/bfq-iosched.c:7602`, with `elevator_name` set to `bfq` and a module alias of `bfq-iosched`. `bfq_init_queue()` at `block/bfq-iosched.c:7196` allocates the queue's control structures, and `bfq_dispatch_request()` at `block/bfq-iosched.c:5298` is the dispatch callback, which delegates to `__bfq_dispatch_request()` at `block/bfq-iosched.c:5157`. The design distributes device bandwidth among processes according to weights and tries to give interactive and soft real-time applications low latency, using per-process queues and a budget-based scheduling scheme.

The configuration state is the part most likely to be misread. `CONFIG_IOSCHED_BFQ` is a defaultless tristate; it is absent from the reference defconfig and no other symbol selects it, so it is NOT SET in the reference build. `CONFIG_BLK_CGROUP` is enabled in the reference build. `CONFIG_BFQ_GROUP_IOSCHED` has `default y` but depends on both of the preceding symbols; with one dependency false it is not effective, and none of its hierarchical behavior is compiled. The source is present and the code is worth reading, but this chapter does not describe BFQ as an active scheduler in the reference configuration. An administrator who builds a kernel with `CONFIG_IOSCHED_BFQ=m` can load it and select `bfq` through sysfs; that is a different build.

### 20.6.6 Choosing and comparing schedulers

The scheduler is selected through the `queue/scheduler` sysfs attribute implemented by `elv_iosched_store()`. `Documentation/block/switching-sched.rst` describes the user-visible interface, and `Documentation/block/ioprio.rst` describes the priority classes that mq-deadline and BFQ interpret. The available names in a reference build are `mq-deadline`, `kyber`, and `none`; `bfq` appears only when its symbol is enabled. There is no `iosched-none` module and no `CONFIG_IOSCHED_NONE`.

The three active policies solve different problems. mq-deadline bounds the age of requests and sorts within a direction, which suits devices where seek or command-ordering cost still matters. kyber uses latency targets and token-limited domains, which suits fast devices where queue depth is the dominant latency variable. The none path adds no host-side reordering, which suits devices that already expose multiple queues and schedule internally. BFQ, when built, adds fairness between processes rather than optimizing a single device metric. All four share the same callback surface in `struct elevator_mq_ops`, which is why the driver side never has to know which one is attached.

## 20.7 Request QoS and iocost

### 20.7.1 The QoS chain

The request-QoS chain is the layer where resource control happens independently of scheduling. `rq_qos_add()` in `block/blk-rq-qos.h` links a new `struct rq_qos` onto `q->rq_qos` under `rq_qos_mutex`. The three identifiers correspond to writeback throttling, latency protection, and cost control. Each layer can install callbacks that run on the bio before throttling, on the request when it is tracked or issued, and on completion. `rq_qos_track()` in `blk_mq_submit_bio()` walks the chain at allocation time, and the completion path walks it again.

This design has two useful properties. Layers compose without referencing one another, so iocost can coexist with latency protection. And layers attach to the queue rather than to the scheduler, so switching from mq-deadline to none does not change accounting. The `queue_depth_changed` callback lets a layer rescale its model when a device's queue depth changes, and `exit` unwinds the state when a disk is removed.

### 20.7.2 Cost control

`struct rq_qos_ops ioc_rqos_ops` is defined at `block/blk-iocost.c:2999`. Its throttle callback is `ioc_rqos_throttle`, its merge callback is `ioc_rqos_merge`, its completion callbacks are `ioc_rqos_done_bio` and `ioc_rqos_done`, and it also supplies `queue_depth_changed` and `exit`. `blk_iocost_init()` at `block/blk-iocost.c:3008` allocates an `struct ioc`, allocates per-CPU statistics, and initializes the model. The layer is attached with `rq_qos_add(&ioc->rqos, disk, RQ_QOS_COST, &ioc_rqos_ops)` at `block/blk-iocost.c:3057`. Initialization is triggered from the cgroup control interface, for example at `block/blk-iocost.c:3408` and `block/blk-iocost.c:3603`, rather than unconditionally at device registration.

The model assigns a cost to each I/O based on measured device performance and the request's size and direction. A cgroup's budget is expressed as a rate and a ratio within a weight hierarchy, and a bio that would exceed its group's budget is delayed in `ioc_rqos_throttle`. On completion, `ioc_rqos_done` feeds actual service time back into the model so that the estimated cost tracks the device as it fills or as the workload changes. The per-CPU statistics exist because the measurement path is hot and must not introduce a global counter contention point. This is a control mechanism, not a scheduler: it decides whether a bio may enter the block layer, not which queued request runs next.

The configuration is enabled in the reference build. `CONFIG_BLK_CGROUP` is `=y` in the reference defconfig, as are `CONFIG_BLK_CGROUP_IOLATENCY`, `CONFIG_BLK_CGROUP_IOCOST`, and `CONFIG_BLK_CGROUP_IOPRIO`; section 20.11 records the exact defconfig line for each. The `bi_blkg`, `issue_time_ns`, and `bi_iocost_cost` fields described in section 20.2.1 are therefore compiled into `struct bio`. The cgroup-v2 interface through which an administrator configures weights and limits is documented in `Documentation/admin-guide/cgroup-v2.rst`. The broader cgroup hierarchy itself belongs to [26-namespaces-and-cgroups.md](26-namespaces-and-cgroups.md); this chapter only describes the block controller's use of it.

### 20.7.3 Latency and writeback throttling

`RQ_QOS_LATENCY` is the latency-protection layer enabled by `CONFIG_BLK_CGROUP_IOLATENCY=y`. It gives a cgroup a target latency for read or direct-write requests and, when the target is at risk, gives those requests priority over background traffic in both the throttle path and the scheduler dispatch path. `RQ_QOS_WBT` is writeback throttling. `CONFIG_BLK_WBT` is a defaultless boolean absent from the reference defconfig, so it is NOT SET, and the `BLK_WBT_MQ` default that depends on it is not effective; the writeback-throttling QoS layer is therefore not compiled in this build. This matters for the interaction with [19-page-cache-and-writeback.md](19-page-cache-and-writeback.md): dirty throttling in that chapter is the VM's dirty-limit mechanism, not the block layer's writeback throttling, and the latter is absent here.

### 20.7.4 I/O priorities

`bi_ioprio` is filled by `bio_set_ioprio()` at `block/blk-core.c:937` from the submitting task's priority when the caller did not set one, and `blkcg_set_ioprio()` applies a cgroup override. `CONFIG_BLK_CGROUP_IOPRIO=y` makes that override available in the reference build. I/O priority classes and their meaning are documented in `Documentation/block/ioprio.rst`. mq-deadline groups requests by priority through its `per_prio` arrays, so a priority assignment made at submission has an effect on dispatch order when that scheduler is active. With the none path, the priority may still be consumed by the device or by the QoS layer, but the generic layer does not reorder on it.

## 20.8 The NVMe submission path

### 20.8.1 Configuration status

The NVMe driver sources are present in `drivers/nvme/host/`, but the reference configuration does not build them. `CONFIG_BLK_DEV_NVME` is a defaultless tristate in `drivers/nvme/host/Kconfig` that depends on `PCI` and `BLOCK`; it has no defconfig line and no active select chain, so it is NOT SET. `CONFIG_NVME_CORE` is likewise NOT SET because it is only selected by the NVMe PCI, fabrics, or target paths, all absent from the defconfig. `CONFIG_NVME_MULTIPATH` and `CONFIG_NVME_HWMON` depend on `NVME_CORE` and are also NOT SET. Section 20.11 records the exact Kconfig line ranges for all four symbols. The following description is therefore a source-level account of the path that exists in the tree, not a claim about devices in the reference build.

### 20.8.2 From queue_rq to a command

`nvme_queue_rq()` is defined at `drivers/nvme/host/pci.c:1663` and is the driver's implementation of the `queue_rq` callback in `struct blk_mq_ops`. It is invoked by `blk_mq_dispatch_rq_list()` at the point described in section 20.4.3, with a `struct blk_mq_hw_ctx` and a `struct blk_mq_queue_data` that points to the request. The driver reads the request's `tag`, obtains the command slot for that tag, and builds a submission queue entry. The call at `drivers/nvme/host/pci.c:1637` invokes `nvme_setup_cmd()` at `drivers/nvme/host/core.c:1107`, which translates the request's operation into an NVMe command: read, write, flush, discard, write zeroes, zone management, or a pass-through admin command. This split is intentional. The PCI driver owns queue mechanics and doorbells, while `core.c` owns the mapping from generic request operations to the NVMe command set.

Once the entry is built, the driver sets the command identifier to the block-layer tag, makes the entry visible to the controller, and rings the submission queue doorbell. No second identifier is allocated, which is why the tag allocator discussed in section 20.3.4 is part of the generic layer. Completion arrives through a completion queue and an MSI-X vector; the driver maps the command identifier back to the request and calls `blk_mq_complete_request()`. Polled I/O uses the `poll` callback instead, checking the completion queue from the submitting context. Both routes end at the same completion path in `block/blk-mq.c`.

### 20.8.3 What the driver does not do

The NVMe driver does not decide which bio becomes a request, does not merge requests, does not choose a scheduler, does not apply cgroup cost control, and does not own the request's lifetime. All of those happen before `nvme_queue_rq()` is entered. Conversely, the generic block layer does not know how to build a submission queue entry, how to ring a doorbell, or how to handle an NVMe status field. The boundary at `struct blk_mq_ops` is what keeps these two bodies of knowledge separate. The device-model side of registering the PCI function and exposing the block device is covered in [23-device-model-and-drivers.md](23-device-model-and-drivers.md); the character and block device node mechanics are covered in [24-char-and-block-drivers.md](24-char-and-block-drivers.md). There is no verified NVMe documentation file under `Documentation/driver-api/nvme/` in this tree, so none is cited here.

## 20.9 Block-layer tracing

`CONFIG_BLK_DEV_IO_TRACE` is `=y` at `arch/x86/configs/x86_64_defconfig:269`. The `struct request_queue` defined at `include/linux/blkdev.h:491` carries a `blk_trace` pointer. The pointer is declared at `include/linux/blkdev.h:596`. The block layer emits trace events at the points described in this chapter: `trace_block_getrq()` in `blk_mq_submit_bio()`, and events for merge, insert, dispatch, completion, and throttle. Because the events are placed at the layer's own decision points, a trace shows not only device activity but also which queue and which scheduler callback was involved. `Documentation/block/blk-mq.rst` describes the debugfs and trace interfaces that expose this information. The debugfs attributes are present in the reference build. `CONFIG_BLK_DEV_IO_TRACE=y` at `arch/x86/configs/x86_64_defconfig:269` selects debugfs at `kernel/trace/Kconfig:744`. Block debugfs support is `default y` with `depends on DEBUG_FS` at `block/Kconfig:173-176`, so block debugfs attributes are compiled in. The tracing infrastructure that consumes the events belongs to [28-tracing-and-observability.md](28-tracing-and-observability.md).

### 20.9.1 Configurable block-layer error injection

Linux 7.4 adds a configurable fault-injection ABI that can hold a bio back and/or complete it with an arbitrary `blk_status_t` for a chosen sector range. `CONFIG_BLK_ERROR_INJECTION` at `block/Kconfig:224-230` is `bool "Enable block layer error injection"` with `select JUMP_LABEL if HAVE_ARCH_JUMP_LABEL`; it has no default and no defconfig line, so `block/Makefile:16` does not compile `error-injection.o` in the reference build. The feature is a source-tree capability for kernels that enable it, and `Documentation/block/error-injection.rst` specifies the user interface.

The hot path gate is `blk_error_inject()` in `block/error-injection.h:12-19`, called from `submit_bio_noacct_nocheck()` at `block/blk-core.c:763` before cgroup accounting and `trace_block_bio_queue()`. It returns false unless `IS_ENABLED(CONFIG_BLK_ERROR_INJECTION)` is true, the static key `blk_error_injection_enabled` (`DEFINE_STATIC_KEY_FALSE` at `block/error-injection.c:49`) is enabled, `BIO_ERROR_INJECTED` is not already set on the bio, and `GD_ERROR_INJECT` is set on `bio->bi_bdev->bd_disk->state`. The static key is incremented by `error_inject_add()` at `block/error-injection.c:209-211` when a disk's rule list becomes non-empty and decremented by `error_inject_removeall()` at `:225-233` when it becomes empty, so a system with no active rules pays only one unlikely static-key branch per submitted bio.

Rules are stored per `struct gendisk` on `disk->error_injection_list`, protected by `disk->error_injection_lock` and read under RCU. `struct blk_error_inject` at `block/error-injection.c:20-32` holds `struct list_head entry`, `sector_t start` and `end`, `enum req_op op`, `blk_status_t status`, `unsigned int chance` (inject once in `chance` submissions), and `unsigned int delay_us`. `__blk_error_inject()` at `:120-159` walks the list under `rcu_read_lock()`, matching `bio_op(bio) == inj->op` and overlapping sectors via `bio->bi_iter.bi_sector > inj->end || bio_end_sector(bio) <= inj->start`; zero-sized bios such as pure flushes never match. With `inj->chance > 1`, `(get_random_u32() % inj->chance) != 0` skips the rule. The first matching rule sets `BIO_ERROR_INJECTED` and breaks, so newer rules added at the head of the list (`list_add_rcu()` at `:211`) can partially override older ones. If `delay_us` is zero and `status` is `BLK_STS_OK`, nothing is injected; otherwise `blk_error_inject_fail()` at `:51-58` logs the injection and completes the bio with `bio_endio_status(bio, status)`.

A nonzero delay uses `struct blk_error_inject_delay` at `:41-45` (`struct delayed_work dwork`, `struct bio *bio`, `blk_status_t status`) and the dedicated `blk_error_inject_wq` workqueue created with `WQ_MEM_RECLAIM | WQ_UNBOUND` by `blk_error_injection_init_wq()` at `:428-436`. `blk_error_inject_delay()` at `:88-118` rejects delays above `BLK_ERROR_INJECT_MAX_DELAY_US` (600 seconds, `:18`) and fails `REQ_NOWAIT` bios with `bio_wouldblock_error()`, mirroring a real queue that cannot block. Otherwise it queues `blk_error_inject_delay_work()` at `:60-86`, which checks `GD_DEAD`, fails the bio if `status != BLK_STS_OK`, or resubmits it with `submit_bio_noacct_nocheck(bio, false)`; because `BIO_ERROR_INJECTED` is set, the resubmitted bio skips all rules on that disk, including after internal splits. The rule does not hold a queue usage counter, so it does not block a queue freeze, and the submitter holds the block-device open until completion.

User space configures rules through the `error_injection` debugfs file created at `mode 0600` in `disk->queue->debugfs_dir` by `blk_error_injection_init()` at `block/error-injection.c:417-421`, invoked from `block/blk-sysfs.c:970` during gendisk registration; `blk_error_injection_exit()` at `block/error-injection.c:423` removes all rules on teardown. `blk_error_injection_write()` at `:363` parses `add` and `removeall` commands plus `op=`, `status=`, `start=`, `nr_sectors=`, `chance=`, and `delay_us=` via `blk_error_injection_parse_options()` at `:291`, and `blk_error_injection_show()` at `:381` lists the active rules. Because delayed bios sit above the driver, a delay never reaches the blk-mq timeout handler or SCSI error handling, and delaying writes on zoned devices can break sequential write ordering.

## 20.10 Interactions with other subsystems

The block layer is a consumer and a producer, and the ownership boundaries are precise. It consumes bios from [19-page-cache-and-writeback.md](19-page-cache-and-writeback.md), which owns dirty folio selection, the flusher workqueue, and dirty throttling. This chapter begins at `submit_bio()` and does not restate why a folio was chosen for writeback. It also consumes memory from [13-physical-memory.md](13-physical-memory.md), because the vector array in a bio points at folios, and synchronization primitives from [12-synchronization.md](12-synchronization.md), because the software and hardware queue locks, the percpu reference count, and the completion refcount are all built from them. Timers from [11-time-and-timers.md](11-time-and-timers.md) drive request timeout handling.

It produces the canonical request and queue vocabulary used by [24-char-and-block-drivers.md](24-char-and-block-drivers.md). That chapter refers to `struct request`, `struct request_queue`, `struct blk_mq_ops`, `struct blk_mq_hw_ctx`, tags, and the `queue_rq` callback as already defined here; it does not redefine them. The device-model context for a block device, including the gendisk and the sysfs hierarchy, belongs to [23-device-model-and-drivers.md](23-device-model-and-drivers.md). The cgroup hierarchy through which iocost weights are expressed belongs to [26-namespaces-and-cgroups.md](26-namespaces-and-cgroups.md). Keeping these boundaries explicit prevents the same mechanism from being described twice with subtly different claims.

The layer also has a deliberate non-interaction. It is not the place where filesystems map file offsets to blocks; that is [21-filesystems.md](21-filesystems.md). A filesystem calls `submit_bio()` with a bio whose sectors have already been decided, and the block layer only checks that those sectors satisfy the device's limits. Likewise, the DMA mapping of the bio's pages into device-visible addresses is described in [25-iommu-and-dma.md](25-iommu-and-dma.md); the block layer hands out vectors and lets the driver map them.

## 20.11 Configuration summary

The table below records the exact symbols and states used in this chapter. States are those of `arch/x86/configs/x86_64_defconfig` combined with Kconfig defaults where the defconfig has no line. A defaultless option with no defconfig line and no select chain is NOT SET; a satisfied dependency does not enable a defaultless symbol.

| Symbol | State | Basis |
|---|---|---|
| `CONFIG_BLOCK` | enabled | `default y` at `block/Kconfig:5-7` |
| `CONFIG_BLK_CGROUP` | `=y` | `arch/x86/configs/x86_64_defconfig:15`, overriding Kconfig default `n` |
| `CONFIG_BLK_CGROUP_IOLATENCY` | `=y` | `arch/x86/configs/x86_64_defconfig:58` |
| `CONFIG_BLK_CGROUP_IOCOST` | `=y` | `arch/x86/configs/x86_64_defconfig:59` |
| `CONFIG_BLK_CGROUP_IOPRIO` | `=y` | `arch/x86/configs/x86_64_defconfig:60` |
| `CONFIG_BLK_DEV_IO_TRACE` | `=y` | `arch/x86/configs/x86_64_defconfig:269` |
| `CONFIG_MQ_IOSCHED_DEADLINE` | enabled | `default y` at `block/Kconfig.iosched:4-6` |
| `CONFIG_MQ_IOSCHED_KYBER` | enabled | `default y` at `block/Kconfig.iosched:10-12` |
| `CONFIG_IOSCHED_BFQ` | NOT SET | defaultless tristate, no defconfig line, no select chain |
| `CONFIG_BFQ_GROUP_IOSCHED` | NOT SET | depends on `CONFIG_IOSCHED_BFQ`, which is not set |
| `CONFIG_BLK_DEV_NVME` | NOT SET | defaultless tristate, absent from defconfig |
| `CONFIG_NVME_CORE` | NOT SET | selected only by NVMe paths absent from defconfig |
| `CONFIG_NVME_MULTIPATH` | NOT SET | depends on `CONFIG_NVME_CORE` |
| `CONFIG_NVME_HWMON` | NOT SET | depends on `CONFIG_NVME_CORE` |
| `CONFIG_BLK_WBT` | NOT SET | defaultless boolean, absent from defconfig |
| `CONFIG_BLK_DEBUG_FS` | enabled | `default y` at `block/Kconfig:173-176`, depends on `CONFIG_DEBUG_FS` defined at `lib/Kconfig.debug:713-714` |
| `CONFIG_DEBUG_FS` | enabled | defined at `lib/Kconfig.debug:713-714` and selected by `CONFIG_BLK_DEV_IO_TRACE=y` at `kernel/trace/Kconfig:744` |
| `CONFIG_BLK_DEV_INTEGRITY` | NOT SET | defaultless boolean, absent from defconfig |
| `CONFIG_BLK_INLINE_ENCRYPTION` | NOT SET | defaultless boolean, absent from defconfig |
| `CONFIG_BLK_ICQ` | NOT SET | selected only by `CONFIG_IOSCHED_BFQ`, which is not set |
| `CONFIG_BLK_ERROR_INJECTION` | NOT SET | defaultless bool at `block/Kconfig:224-230`, absent from defconfig; `block/Makefile:16` compiles `error-injection.o` only when enabled |

The practical effect is that the reference build has mq-deadline, kyber, and none as its selectable schedulers; has the cgroup IO controller with latency, cost, and priority support; has block tracing; and does not have BFQ, writeback throttling, integrity metadata, inline encryption, or the NVMe driver. Block debugfs attributes are present in the reference build because `CONFIG_BLK_DEBUG_FS` is enabled through the `CONFIG_BLK_DEV_IO_TRACE=y` → `CONFIG_DEBUG_FS` select chain.

## 20.12 Then and now

> **Then and now:** The 2.6-era block layer described in the original *Understanding the Linux Kernel* was built around one request queue per device guarded by a single queue lock, with a classic elevator that chose among noop, anticipatory, deadline, and CFQ schedulers and dispatched one request at a time through a single helper. Requests were allocated from a per-queue mempool, the queue's lock serialized insertion, merging, and dispatch, and the scheduler sat directly on that one ordered list. Linux 7.4 keeps the vocabulary of a request queue and an elevator but replaces the mechanism underneath it. The queue now holds per-CPU software queues of type `struct blk_mq_ctx` mapped to per-hardware `struct blk_mq_hw_ctx` objects, tags come from bitmaps, dispatch is batched through `blk_mq_dispatch_rq_list()`, and the driver boundary is the `queue_rq` callback of `struct blk_mq_ops`. The scheduler names have changed with the architecture: mq-deadline and kyber are the schedulers enabled by default, BFQ is optional, and "none" is a no-scheduler path rather than a built elevator. The old single-lock queue and the classic four-way scheduler choice should not be used as navigation anchors for this tree; the names that survived describe different structures now.

## 20.13 Further reading

The official documentation in the 7.4 source tree that matches this chapter is `Documentation/block/blk-mq.rst` for the multiqueue design and its debug interfaces, `Documentation/block/biovecs.rst` for the vector layout, `Documentation/block/deadline-iosched.rst` and `Documentation/block/kyber-iosched.rst` for the two enabled schedulers, `Documentation/block/bfq-iosched.rst` for the optional scheduler, `Documentation/block/switching-sched.rst` for runtime selection, `Documentation/block/ioprio.rst` for priority classes, `Documentation/block/error-injection.rst` for the configurable error-injection debugfs ABI, and `Documentation/admin-guide/cgroup-v2.rst` for the IO controller's weight and cost interface. These documents describe the user-visible behavior; the source paths cited throughout this chapter remain the authority for the implementation.
