# Chapter 8: Interprocess communication

This chapter follows the kernel objects behind byte streams, System V semaphore sets, shared memory segments and message queues, POSIX message queues, and the IPC namespaces that give each family its scope, from the syscall entry that names an object through the locks and reference counts that keep it alive to the teardown that finally releases it.

Validated against: Linux 6.18.x (x86_64)

## 8.1 Why interprocess communication exists

A process is an address-space boundary. The `struct mm_struct` described in [Chapter 4, Processes and threads](04-processes-and-threads.md) and [Chapter 15, Process address space](15-process-address-space.md) gives a task the illusion that it owns memory, and the file descriptor table gives it a private set of open files. That isolation is what makes independent programs possible, but programs rarely stay independent. A shell pipeline needs one program's output to become another program's input. A database needs several workers to agree on a counter without each one rewriting the other's copy. A server may want to hand typed work items to a pool of threads without exposing a shared heap. A container runtime needs two unrelated workloads to use the same numeric IPC identifiers without seeing each other's objects.

The kernel answers these needs with several mechanisms that share one design vocabulary but differ sharply in what crosses the boundary. A pipe carries an unformatted byte stream through a file descriptor. A System V semaphore set carries integer state plus blocking and undo semantics. A System V shared memory segment carries pages that several address spaces map at once. A System V message queue carries typed records addressed by an integer key. A POSIX message queue carries prioritized records through a descriptor backed by a small in-kernel filesystem. An IPC namespace decides which of those objects an identifier or a name resolves to. Read together, these mechanisms show how the kernel turns "shared state" into objects with owners, permissions, limits, wakeups, and lifetimes.

Three problems recur in every family, and recognizing them makes the source much easier to read.

First, *naming*. User space must ask for an object without holding a kernel pointer. System V uses a `key_t` plus flags at creation time and receives an integer identifier, which later calls present back to the kernel. POSIX message queues use a slash-prefixed name in the mqueue filesystem and receive a descriptor. Pipes need no name at all because the two descriptors are created together. In each case the kernel keeps a private mapping from the user-visible name to an object and checks that mapping under a namespace-local lock. The mapping is deliberately indirect: a numeric identifier is not a pointer, and a queue name is not a path in the ordinary filesystem.

Second, *lifetime*. An object may be removed while a thread is using it. The kernel's answer is a combination of reference counts, RCU critical sections, and per-object spinlocks. `struct kern_ipc_perm` carries both a `refcount_t` and a `struct rcu_head`; `struct pipe_inode_info` is refcounted through its inode; an mqueue is an inode in a filesystem whose superblock holds a reference to the IPC namespace. Removal makes an object invisible to new lookups but does not immediately free memory that a past lookup may still touch. The `deleted` flag exists precisely so that a lookup which raced with removal can fail with `-EIDRM` instead of using a half-destroyed object.

Third, *blocking*. A full pipe, a semaphore operation that would take a count negative, an empty message queue, and a POSIX queue at its capacity all require a sleeper and a waker. The code consistently tries to do the work on the producer or consumer that can make progress, prepare wakeups while holding the object lock, and deliver the actual wakeups after dropping locks. Understanding that split explains why several functions below end in a queue-scanning helper rather than a direct `wake_up()` call. It also explains why a woken task is often forbidden from touching the object again: the object may already have been removed and freed by the time the task runs.

### 8.1.1 A comparison that fixes the vocabulary

The diagram below places the mechanisms by the abstraction they expose. It is a map of *what* crosses the process boundary, not of implementation layers; the implementation layers are named in the sections that follow.

```mermaid
flowchart TB
    subgraph ByteStream["Byte stream"]
        P["pipe: anonymous pair of descriptors"]
        F["FIFO: named pipe inode on a filesystem"]
        PI["struct pipe_inode_info with ring of pipe_buffer"]
        P --> PI
        F --> PI
    end
    subgraph SysV["System V IPC"]
        SE["semget: semaphores and sem_undo"]
        SM["shmget: mapped shared pages"]
        SQ["msgget: typed records by key"]
        ID["ipc_ids index arrays in ipc_namespace"]
        SE --> ID
        SM --> ID
        SQ --> ID
    end
    subgraph POSIX["POSIX message queue"]
        MQ["mq_open: named priority queue"]
        MI["mqueue inode with priority rb_tree"]
        MQ --> MI
    end
    NS["struct ipc_namespace scopes IDs and mqueue names"]
    ID --- NS
    MI --- NS
    PI --- VFS["VFS inode and file operations"]
```

A pipe and a FIFO are the same kernel object seen through two entry paths: an anonymous pipe is created by `pipe()` and a FIFO is opened through a directory entry. Both converge on `struct pipe_inode_info`. System V mechanisms are three different object types that deliberately share `struct kern_ipc_perm`, the identifier allocator, permission checks, and the `ipcget()` dispatcher. POSIX message queues deliberately do *not* use that shared allocator: they are files in the `mqueue` filesystem, with descriptors and poll support, while still belonging to an IPC namespace.

This distinction matters when reading syscall code. `semget()`, `shmget()`, and `msgget()` look unrelated from user space but enter the same `ipcget()` helper at `ipc/util.c:670`. `mq_open()` enters the virtual filesystem instead. Nothing in this chapter describes any of these families as obsolete: all are live, configured, and exercised in the 6.18 reference build.

The choice between mechanisms is therefore a choice about semantics, not about age. A pipe is the right shape when order and streaming matter more than structure: the kernel does not preserve message boundaries and a reader may consume half of one write. A System V message queue preserves boundaries and types but requires cooperation on both sides to use the same key. A shared memory segment avoids copies entirely, at the price of requiring the participants to implement their own synchronization, usually with a semaphore set. A POSIX message queue adds priority ordering, descriptors, pollability, and asynchronous notification, at the price of a more elaborate inode-backed implementation. The IPC namespace is orthogonal to all four: it changes which objects the same identifiers and names resolve to, not how the objects behave internally.

That orthogonality is easy to miss because the four families reach the namespace differently. For System V objects the namespace is read directly from the task at every syscall entry, and its identifier array is the only place a key or id can be resolved. For POSIX queues the namespace is reached indirectly through the superblock of the mounted `mqueue` filesystem, and a descriptor carries the association forward after `mq_open()`. For pipes there is no namespace lookup at all: the descriptors already point at the object and the namespace has nothing to scope. Seeing these three patterns side by side is the fastest way to understand why the namespace structure has both `ids[3]` and `mq_mnt`.

### 8.1.2 Where this chapter fits

[Chapter 4, Processes and threads](04-processes-and-threads.md) owns `struct task_struct`, `struct nsproxy`, and the clone-time decision to copy or share resources. It explains why `CLONE_NEWIPC` reaches `copy_ipcs()` and why `CLONE_SYSVSEM` affects semaphore undo state; this chapter explains what the resulting objects contain. [Chapter 6, System calls and entry](06-system-calls-and-entry.md) owns the syscall boundary used by every function named here. [Chapter 7, Signals](07-signals.md) owns signal generation and delivery; POSIX message queue notification uses a signal constructed by the queue code, but the rules for pending signals belong there.

[Chapter 12, Synchronization](12-synchronization.md) owns the spinlock, mutex, wait-queue, and RCU primitives that appear in nearly every function below. [Chapter 18, Virtual filesystem](18-virtual-filesystem.md) owns inodes, dentries, superblocks, file operations, and descriptor semantics; both pipes and mqueues are explained here only to the point where they hand control back to that chapter. [Chapter 19, Page cache and writeback](19-page-cache-and-writeback.md) owns the shmem file that backs a System V shared memory segment. [Chapter 26, Namespaces and cgroups](26-namespaces-and-cgroups.md) owns the general namespace framework, `setns()`, and cgroup resource control; it links back here for the IPC-namespace definition rather than repeating it.

The negative scope is equally important. This chapter does not retell task creation, syscall entry, lock implementation, or VFS path lookup. Where a path crosses into one of those subsystems, the call is named and followed only until it re-enters IPC code. A useful reading strategy is to start with the shared objects in section 8.2, then read one family's control flow at a time, and only afterwards read the namespace lifecycle. The lifecycle is the last section because it takes all four object families as inputs: tearing down a namespace means tearing down each of them in a defined order.

## 8.2 Key data structures

### 8.2.1 `struct ipc_namespace`

`struct ipc_namespace` is defined at `include/linux/ipc_namespace.h:31` and is the canonical definition used by this chapter and by [Chapter 26, Namespaces and cgroups](26-namespaces-and-cgroups.md). It is not a wrapper around one mechanism; it is the scope in which all System V identifiers and all POSIX mqueue names are interpreted.

The first field, `struct ipc_ids ids[3]`, is an array indexed by the constants `IPC_SEM_IDS`, `IPC_MSG_IDS`, and `IPC_SHM_IDS` from `ipc/util.h:123`. Each entry is a `struct ipc_ids`, defined at `include/linux/ipc_namespace.h:18`, containing `in_use`, `seq`, an `rwsem` named `rwsem`, an `idr` named `ipcs_idr`, `max_idx`, `last_idx`, and a `struct rhashtable key_ht`. The IDR maps the index portion of an IPC identifier to a live object; the rhashtable maps a non-private `key_t` to the same object. `last_idx` exists for wrap-around detection, so the sequence number is advanced only when the allocator returns a lower index than the previous one. Under `CONFIG_CHECKPOINT_RESTORE` there is also a `next_id` field, which pins a chosen identifier for restore.

The next group holds System V limits. `sem_ctls[4]` stores the four semaphore limits; `ipc/sem.c:244` defines the aliases `sc_semmsl`, `sc_semmns`, `sc_semopm`, and `sc_semmni` over its four slots. `used_sems` tracks how many semaphores the namespace has allocated. Message limits are `msg_ctlmax`, `msg_ctlmnb`, and `msg_ctlmni`, paired with two `struct percpu_counter` objects named `percpu_msg_bytes` and `percpu_msg_hdrs` so that a busy machine does not serialize every queue-size check on one cache line. Shared memory limits are `shm_ctlmax`, `shm_ctlall`, `shm_tot`, `shm_ctlmni`, and `shm_rmid_forced`; the last one forces `IPC_RMID` behavior for all segments in the namespace.

These limits are per namespace, not global. `sem_init_ns()` at `ipc/sem.c:249` fills the four semaphore slots from the compile-time defaults and initializes the identifier set; `msg_init_ns()` at `ipc/msg.c:1306` initializes the message limits, the two counters, and the identifier set; `shm_init_ns()` at `ipc/shm.c:110` initializes the shared memory limits and clears `shm_tot`. Every new namespace therefore begins with independent budgets. A process can request a new IPC namespace through `clone()` or `unshare()` and receive a fresh set of identifiers even though the numeric values start at the same place as in the parent namespace.

The POSIX side of the same structure holds `mq_mnt`, a `struct vfsmount *` for the namespace's kernel-mounted mqueue filesystem; `mq_queues_count`; and the sysctl-backed defaults `mq_queues_max`, `mq_msg_max`, `mq_msgsize_max`, `mq_msg_default`, and `mq_msgsize_default`. `mq_set`/`mq_sysctls` and `ipc_set`/`ipc_sysctls` are the per-namespace sysctl tables and their headers. The comment in the header is explicit that these values are set through sysctl. When a namespace is created, its sysctl table entries are re-pointed from the initial namespace's fields to the new namespace's fields, which is why writing a sysctl from inside a namespace does not silently change the host's limits.

Ownership and framework fields close the structure. `user_ns` is the user namespace that owns this IPC namespace, and `ucounts` is the accounting object charged for its creation. `ipcns_nb` is a `struct notifier_block`. `mnt_llist` is a `struct llist_node` used to batch namespaces whose mount must be retired. `ns` is the embedded `struct ns_common`, which is what the generic namespace code sees; `to_ipc_ns()` recovers the enclosing object with `container_of()` at `include/linux/ipc_namespace.h:132`. The structure is marked `__randomize_layout`.

The global `init_ipc_ns`, declared at `include/linux/ipc_namespace.h:83`, is the initial namespace. System V initialization calls `sem_init_ns()`, `msg_init_ns()`, and `shm_init_ns()` on it at boot; POSIX initialization calls `mq_init_ns()` from `create_ipc_ns()` for every new namespace. A task reaches its namespace through `current->nsproxy->ipc_ns`, where `struct nsproxy` declares the pointer at `include/linux/nsproxy.h:35`. The important consequence is that no IPC syscall takes a namespace argument: the namespace is always selected from the calling task.

### 8.2.2 `struct kern_ipc_perm`

`struct kern_ipc_perm` is defined at `include/linux/ipc.h:12` and is the common prefix of every System V object. Its `spinlock_t lock` is the per-object lock; `deleted` is the flag checked by `ipc_valid_object()`; `id` and `key` are the identifier and creation key; `uid`, `gid`, `cuid`, and `cgid` are the owner and creator credentials, stored in kernel `kuid_t`/`kgid_t` form; `mode` carries permissions plus mechanism-specific high bits; `seq` is the sequence half of the identifier; `security` is the LSM blob; `khtnode` is the `struct rhash_head` linking the object into the key hash table; `rcu` and `refcount` drive deferred destruction. The whole structure is cache-line aligned and layout-randomized.

Embedding is how System V specializes the common object. `struct sem_array` begins with `sem_perm`, `struct msg_queue` begins with `q_perm`, and `struct shmid_kernel` begins with `shm_perm`. A lookup returns a `struct kern_ipc_perm *`, and `container_of()` recovers the real type. This is why permission and identifier code can be shared while semaphore operations and shared-memory attachment remain entirely separate. It also explains the lock ordering repeated throughout the IPC files: take the identifier set's `rwsem` when the set of objects can change, take the object's spinlock when its fields can change, and hold an RCU read lock whenever an object is reached by ID without the `rwsem`.

The identifier itself is a composite. `ipc/util.h:19` documents the default layout: bits 0–14 hold the index and bits 15–30 hold the sequence number. In extended mode the split becomes 24 index bits and 7 sequence bits. `ipcid_to_idx()` and `ipcid_to_seqx()` at `ipc/util.h:127` decode it, and `ipc_checkid()` compares the supplied sequence with `ipcp->seq`. Reusing an index after removal therefore does not let an old caller address the new object: the sequence differs. The two counters in `struct ipc_ids` serve different purposes: `in_use` counts live objects for limit enforcement, while `seq` and `last_idx` manage the reuse cycle.

Permissions are also namespace-relative. `ipcperms()` consults `ns->user_ns` when the mode bits do not grant access, so a process with `CAP_IPC_OWNER` in the owning user namespace may override them. The LSM hook `security_ipc_permission()` runs after the mode check, not instead of it. This layering matters for containers: a numeric uid that looks like root inside a namespace is not automatically the creator of a System V object, and the kernel uses the `kuid_t` stored in the object rather than a raw integer comparison.

### 8.2.3 `struct ipc_params` and `struct ipc_ops`

`struct ipc_params` at `ipc/util.h:86` carries `key`, `flg`, and a union holding either `size` for shared memory or `nsems` for semaphores. `struct ipc_ops` at `ipc/util.h:105` holds three function pointers: `getnew`, `associate`, and `more_checks`. Together they let one dispatcher serve three object types without a type switch. Each mechanism declares a static constant table: `ksys_semget()` at `ipc/sem.c:602`, `ksys_msgget()` at `ipc/msg.c:298`, and `ksys_shmget()` at `ipc/shm.c:828` all build one and pass it to `ipcget()`.

For semaphores, `getnew` is `newary()`, `associate` is `security_sem_associate()`, and `more_checks` is `sem_more_checks()`. For messages, `getnew` is `newque()`, `associate` is `security_msg_queue_associate()`, and `more_checks` is absent. For shared memory, `getnew` is `newseg()`, `associate` is `security_shm_associate()`, and `more_checks` is `shm_more_checks()`, which verifies that an existing segment is at least as large as the requested size. The absence of a check is meaningful: a message queue has no size parameter at creation, while a shared memory segment and a semaphore set both do.

A source-ruling correction belongs here. A reader looking for a common helper named `ipc_find_ops` will not find it in 6.18; no such symbol exists in the tree. The real common helper is `ipcget()` at `ipc/util.c:670`, and dispatch is through the `struct ipc_ops` table described above. Searching for the stale name produces no results and should not be used as a navigation anchor. The identifier layout constants are similarly easy to misread: `IPCMNI` at `ipc/util.h:32` is the default maximum index and `IPCMNI_EXTEND` at the next line is the extended one, but the active value is `ipc_mni`, which is a variable only when the System V sysctl option is enabled.

### 8.2.4 Pipes and FIFOs

`struct pipe_inode_info` is defined at `include/linux/pipe_fs_i.h:86`. Its `mutex` serializes operations on the ring; `rd_wait` and `wr_wait` are the wait queues for empty and full pipes. The union of `head_tail` with the two `pipe_index_t` fields `head` and `tail` lets the producer and consumer positions be read as one word on the reference build. `max_usage` and `ring_size` bound the ring, `readers` and `writers` are the live endpoint counts, `files` counts descriptors under the inode lock, and `r_counter`/`w_counter` are monotonic generation counters used to detect partner changes across a blocking open. `bufs` points to the circular array, `user` records the creator for accounting, and `fasync_readers`/`fasync_writers` support asynchronous notification. `alloc_pipe_info()` at `fs/pipe.c:792` allocates and initializes the structure, including the ring.

Each `struct pipe_buffer` at `include/linux/pipe_fs_i.h:26` describes one occupied slot: `page`, `offset`, `len`, `ops`, `flags`, and `private`. `struct pipe_buf_operations` at `include/linux/pipe_fs_i.h:131` provides `confirm()`, `release()`, `try_steal()`, and `get()`, which is what allows a pipe to hold pages owned by another subsystem without copying them. The `confirm()` method must be called before `try_steal()`; ordinary anonymous-pipe buffers use `anon_pipe_buf_ops` at `fs/pipe.c:223`, while splice-like paths may supply filesystem-specific ones. The inode's `i_pipe` field is the anchor: `get_pipe_inode()` at `fs/pipe.c:886` sets it for an anonymous pipe, and `fifo_open()` sets it lazily for a FIFO.

The ring is a bounded queue of page fragments, not a byte array. A small write merges into the tail buffer when `PIPE_BUF_FLAG_CAN_MERGE` is set and there is room on the page; a large write allocates fresh pages and fills them one at a time. A packetized write sets `PIPE_BUF_FLAG_PACKET`, which makes the reader stop at the end of that buffer and preserve the boundary. The distinction between `max_usage` and `ring_size` allows the ring to be physically larger than the number of slots currently permitted to hold data, which is how a pipe can be resized without reallocating the array.

Buffer ownership is equally deliberate. `anon_pipe_buf_ops` supplies `release()` so that consuming a slot returns the page to the pipe's cached page or to the page allocator, and `get()` so that a splice-like operation can take an additional reference before moving the page into another mapping. The `private` word in `struct pipe_buffer` is interpreted only by the owning `pipe_buf_operations`; generic pipe code never reads it. That contract is what allows a pipe to carry a page owned by a filesystem without the pipe code knowing which filesystem produced it.

### 8.2.5 System V semaphores

`ipc/sem.c` defines four related structures. `struct sem` at line 95 is one semaphore: `semval`, the `struct pid *sempid` of the last modifier, a per-semaphore `spinlock_t lock`, the `pending_alter` and `pending_const` lists, and `sem_otime`. It is cache-line aligned. `struct sem_array` at line 114 is the set: `sem_perm`, `sem_ctime`, two pending lists, `list_id` for undo requests, `sem_nsems`, `complex_count`, `use_global_lock`, and the flexible array `sems[]`. `struct sem_queue` at line 130 is one sleeping operation, holding the sleeper, its undo pointer, the `sops` array, the `blocking` operation, status, and flags `alter` and `dupsop`.

`struct sem_undo` at line 146 holds `semid` and a flexible `semadj[]` array of pending adjustments; `struct sem_undo_list` at line 162 has a refcount, a lock, and the per-process list. An undo record is shared across a `CLONE_SYSVSEM` task group and applied by `exit_sem()`. The implementation notes at the top of `ipc/sem.c` record the design goals: FIFO ordering for `semop()`, active handoff of semaphore values to waiters by `update_queue()`, and wakeups performed after locks are dropped.

Two details explain most of the complexity. First, `semncnt` and `semzcnt` are not stored; `count_semcnt()` computes them on demand by scanning the pending lists. That keeps the fast path free of extra updates but makes the slow path responsible for a careful scan. Second, there are two pending lists per array and per semaphore: operations that alter values and operations that only wait for zero. Keeping them separate lets the wakeup logic avoid scanning tasks that cannot possibly be satisfied by a particular change. The worst case is still quadratic in the number of wakeups, which the source comments state plainly.

### 8.2.6 System V shared memory

`struct shmid_kernel` at `ipc/shm.c:54` embeds `shm_perm` and adds the `struct file *shm_file` that owns the backing pages, `shm_nattch`, `shm_segsz`, the three timestamps, creator and last-operator `struct pid *` pointers, `mlock_ucounts`, the `shm_creator` task, the `shm_clist` list link, and a back pointer `ns` to the IPC namespace. `SHM_DEST` and `SHM_LOCKED` are high mode bits defined at `ipc/shm.c:82`. A segment marked `SHM_DEST` is invisible to new lookups but remains mapped until the last detach.

`struct shm_file_data` at `ipc/shm.c:85` is stored in `file->private_data` for mappings created from a segment. It holds `id`, `ns`, the underlying `struct file *`, and the `vm_operations_struct` to install. `shm_file_operations` at `ipc/shm.c:660` and `shm_vm_ops` at `ipc/shm.c:683` connect the segment to the VFS: `shm_open()` and `shm_close()` maintain attachment counts, `shm_fault()` resolves a fault to the backing file, `shm_get_unmapped_area()` honors alignment, and `shm_release()` handles descriptor release. A second operation table supports huge pages.

The back pointer `ns` is not redundant. `do_shm_rmid()` verifies with `WARN_ON(ns != shp->ns)` that the namespace doing the removal owns the segment, and `shm_destroy()` uses the stored namespace when accounting pages back to `shm_tot`. The `shm_clist` link serves a different purpose: it attaches the segment to its creator task, so `shm_destroy_orphaned()` can find segments whose creator has exited without scanning every identifier in every namespace.

### 8.2.7 System V message queues

`struct msg_queue` at `ipc/msg.c:49` embeds `q_perm`, the three timestamps, `q_cbytes`, `q_qnum`, `q_qbytes`, last-sender and last-receiver `struct pid *` values, and the `q_messages`, `q_receivers`, and `q_senders` lists. `struct msg_receiver` at line 71 and `struct msg_sender` at line 88 describe sleepers. A receiver can publish a message directly in `r_msg` using a release store, which is why a successful wakeup path may return without taking any lock at all.

Messages themselves are `struct msg_msg`, defined at `include/linux/msg.h:9`: `m_list`, `m_type`, `size_t m_ts`, `next`, `security`, and the message text immediately after the header. Segments larger than one page chain through `struct msg_msgseg` objects. `load_msg()` at `ipc/msgutil.c:97` copies user data into this representation, `store_msg()` at `ipc/msgutil.c:163` copies it back, and `free_msg()` at `ipc/msgutil.c:182` releases the chain. Keeping the header separate from the text lets the kernel validate a type and size before touching payload bytes.

The queue's byte accounting uses both a simple counter and percpu counters. `q_cbytes` is authoritative under the object lock and is used by `msg_fits_inqueue()`; `percpu_msg_bytes` and `percpu_msg_hdrs` live in the namespace and aggregate usage for sysctl reporting without creating a global cache-line hotspot. `MSG_COPY` adds a further wrinkle: a copy-mode receive must not unlink or account the original message, so `do_msgrcv()` prepares a separate `struct msg_msg` copy and calls `copy_msg()` under the lock.

### 8.2.8 POSIX message queues

`struct mqueue_inode_info` at `ipc/mqueue.c:134` is the per-queue state. It embeds a `struct inode vfs_inode`, a `spinlock_t lock`, and a `wait_queue_head_t wait_q`. Messages are held in a priority-ordered `struct rb_root msg_tree`, with `msg_tree_rightmost` caching the lowest-priority leaf and `node_cache` recycling `struct posix_msg_tree_node` objects; that node type is defined at `ipc/mqueue.c:61` with `rb_node`, `msg_list`, and `priority`. `attr` is the user-visible `struct mq_attr` from `include/uapi/linux/mqueue.h:28`.

Notification state is family-specific: `notify`, `notify_owner`, `notify_self_exec_id`, `notify_user_ns`, `notify_sock`, and `notify_cookie` describe a registered `SIGEV_SIGNAL` or netlink notification. `ucounts` charges the creator. `e_wait_q[2]` holds sleeping senders and receivers using `struct ext_wait_queue` from `ipc/mqueue.c:127`, whose `state` is `STATE_NONE` or `STATE_READY`. The locking comment at `ipc/mqueue.c:69` spells out the release/acquire pairs that make the direct handoff in `r_msg`-style paths safe; a reader interested in those primitives should consult [Chapter 12, Synchronization](12-synchronization.md).

The filesystem side is `struct file_system_type mqueue_fs_type` at `ipc/mqueue.c:1633`, with `mqueue_fill_super()` at line 404, `mqueue_get_tree()` at line 426, and `mqueue_create()` at line 612. Each superblock's `s_fs_info` is the IPC namespace itself, and `__get_ns_from_inode()` at line 175 recovers it with `get_ipc_ns()` under `mq_lock`. That is the structural link between a POSIX queue name and the namespace that owns it. Because the queue is an inode, ordinary descriptor operations apply: poll, asynchronous notification, and descriptor inheritance work without any special IPC code.

### 8.2.9 Limits, accounting, and observability

The limits in `struct ipc_namespace` are not decorative fields; they are consulted on the hot path of each creation and send operation. A compact inventory helps when reading a failure code back to its source:

| Limit | Stored in | Enforced in |
| --- | --- | --- |
| Semaphore count per set | `sem_ctls[0]` (`sc_semmsl`) | `ksys_semget()` at `ipc/sem.c:602` |
| Semaphores per set on an existing ID | `sem_ctls[0]` | `sem_more_checks()` at `ipc/sem.c:591` |
| Operations per `semop()` | `sem_ctls[2]` (`sc_semopm`) | `__do_semtimedop()` at `ipc/sem.c:1983` |
| Message bytes per queue | `msg_ctlmnb` | `msg_fits_inqueue()` in `ipc/msg.c` |
| Message size | `msg_ctlmax` | `do_msgsnd()` at `ipc/msg.c:848` |
| Shared bytes per segment | `shm_ctlmax` | `newseg()` at `ipc/shm.c:702` |
| Shared pages in the namespace | `shm_ctlall` and `shm_tot` | `newseg()` at `ipc/shm.c:702` |
| POSIX queue count and sizes | `mq_queues_max`, `mq_msg_max`, `mq_msgsize_max` | `mqueue_create_attr()` and `do_mq_timedsend()` |

Two accounting styles coexist. System V message queues use `q_cbytes` for the authoritative per-queue count and the namespace's `percpu_msg_bytes` and `percpu_msg_hdrs` for aggregate reporting; the percpu counters are updated with `percpu_counter_add_local()` and `percpu_counter_sub_local()` so that a multi-threaded workload does not contend on one atomic. Shared memory instead charges pages into `shm_tot` inside `newseg()` and returns them in `shm_destroy()`. POSIX queues charge their creator through `ucounts` in `mqueue_inode_info` and the namespace itself through `UCOUNT_IPC_NAMESPACES`.

Observability follows the same split. `ipc_init_proc_interface()` at `ipc/util.c:138` creates the three `/proc/sysvipc` files with a family-specific `show` function; `semctl_info()`, `msgctl_info()`, `shmctl_ipc_info()`, and `shmctl_shm_info()` answer the corresponding `IPC_INFO` and mechanism-specific info commands without taking an object lock. POSIX queues instead expose state through `mqueue_read_file()` and the descriptors returned by `mq_open()`. Neither path defines a new accounting model: both read the same namespace fields described above.

## 8.3 Control flow through named functions

### 8.3.1 The common System V `get` path

All three System V families begin with the same sequence. The syscall wrapper copies scalar arguments, selects the current namespace, builds a `struct ipc_params`, and calls `ipcget()`. That helper at `ipc/util.c:670` makes one decision: `IPC_PRIVATE` keys go to `ipcget_new()`, every other key to `ipcget_public()`.

```mermaid
flowchart TD
    A["ksys_semget / ksys_msgget / ksys_shmget"] --> B["build ipc_params and static ipc_ops"]
    B --> C["ipcget"]
    C -->|"key == IPC_PRIVATE"| D["ipcget_new: down_write ids.rwsem"]
    C -->|"public key"| E["ipcget_public: down_write ids.rwsem"]
    D --> F["ops.getnew: newary / newque / newseg"]
    E --> G["ipc_findkey via key_ht"]
    G -->|"absent"| H["IPC_CREAT ? ops.getnew : ENOENT"]
    G -->|"present"| I["more_checks then ipc_check_perms"]
    I --> J["ops.associate then return ipcp.id"]
    F --> K["ipc_addid: IDR index plus key hash insert"]
    K --> L["return new id with object locked"]
```

`ipcget_new()` at `ipc/util.c:339` takes the identifier set's `rwsem` for writing and calls `ops->getnew()` once. The write lock is required because a new object changes both the IDR and the key hash table. `ipcget_public()` at `ipc/util.c:397` also takes the write lock, because a lookup may turn into an allocation and read locks cannot be upgraded. It calls `ipc_findkey()` at `ipc/util.c:172`, which performs a fast rhashtable lookup and returns the object with `rcu_read_lock()` and the object spinlock already held. If the key is absent, `IPC_CREAT` decides whether `ops->getnew()` is invoked or `-ENOENT` is returned. If the key is present, `IPC_CREAT | IPC_EXCL` yields `-EEXIST`; otherwise `ops->more_checks()` runs first, then `ipc_check_perms()` at `ipc/util.c:365` calls `ipcperms()` and `ops->associate()`. `ipcperms()` at `ipc/util.c:553` audits the object, folds the requested mode into a three-bit mask, selects creator, owner, or other bits, and falls back to `ns_capable(ns->user_ns, CAP_IPC_OWNER)` before consulting `security_ipc_permission()`. On success the helper returns `ipcp->id`; on every path the object is unlocked with `ipc_unlock()` before the `rwsem` is released.

Allocation itself lives in `ipc_addid()` at `ipc/util.c:278`. It initializes the refcount to one, clamps the limit to `ipc_mni`, checks `in_use`, initializes the spinlock, records the current euid and egid as both owner and creator, clears `deleted`, and calls the internal `ipc_idr_alloc()` at `ipc/util.c:202`. That helper uses `idr_alloc_cyclic()` with a bounded maximum index, advances `ids->seq` only when the allocated index wraps, publishes the object with `idr_replace()`, and composes `new->id` from sequence and index. A non-private key is then inserted into `key_ht`. Any failure after publication must follow the full teardown sequence: mark `deleted`, drop the reference with `ipc_rcu_putref()`, and let the RCU callback free the object. The comment at `ipc/util.c:211` is explicit that once the object is in the IDR, lockless preparation for other operations may already be underway, so partial initialization is never permitted.

Removal is the mirror image. `ipc_rmid()` at `ipc/util.c:497` removes the IDR entry, removes the key hash entry, decrements `in_use`, sets `deleted`, and recomputes `max_idx` if the highest index was removed. `ipc_rcu_putref()` at `ipc/util.c:533` drops the refcount and calls `call_rcu()` at zero. `ipc_obtain_object_check()` at `ipc/util.c:647` is the read-side lookup used when a syscall must validate the sequence number. `ipcctl_obtain_check()` at `ipc/util.c:719` adds audit and command-dependent permission checks for `IPC_SET` and `IPC_RMID` paths in all three families. The generic `/proc/sysvipc` interface is built by `ipc_init_proc_interface()` at `ipc/util.c:138`, which takes a pointer to a family-specific `show` function and iterates the same identifier set under the `rwsem`.

The locking scheme is summarized at the top of `ipc/util.c`: enter RCU, obtain the object by ID, perform initial capability and permission checks, take the object lock only for operations that need atomicity or updates, then unlock and leave RCU. Read-only commands such as `SEM_INFO` can complete without the object spinlock. This is why the `*_ctl` functions are split into `stat`, `info`, and `down` variants rather than one large switch under one lock.

`ipcctl_obtain_check()` at `ipc/util.c:719` is the shared helper for the commands that mutate metadata. It looks up the object with the identifier-set read lock held, verifies the sequence number, calls `ipcperms()` with the requested extra permission, and dispatches the audit hook. Its callers — `semctl_down()` at `ipc/sem.c:1601`, `msgctl_down()` at `ipc/msg.c:401`, and `shmctl_down()` at `ipc/shm.c:993` — then take the object lock and apply the family-specific part of the command. That split explains a detail that otherwise looks odd: an `IPC_SET` may pass the generic permission check and still be rejected by a family check, because the generic layer cannot know which high mode bits are meaningful for that object type.

The key hash table has a parallel role that is easy to confuse with the IDR. The IDR is keyed by the index portion of an identifier and is what a later `semop()`, `msgsnd()`, or `shmat()` uses. The key hash is keyed by the user-supplied `key_t` and is used only at creation time to decide whether an existing object should be reused. `ipc_set_key_private()` at `ipc/util.c:522` removes an object from the key hash without removing it from the IDR, which is how a segment marked for destruction can remain attached and addressable by id while becoming impossible to find by key. A shared key therefore identifies an object only until removal begins; the identifier remains valid until the sequence-number check fails or the object is deleted.

### 8.3.2 Pipes and FIFOs

`pipe()` and `pipe2()` converge on `do_pipe2()` at `fs/pipe.c:1032`, which calls `create_pipe_files()` at `fs/pipe.c:926`. That function calls `get_pipe_inode()` at `fs/pipe.c:886`, which allocates a pseudo inode from pipefs, calls `alloc_pipe_info()`, sets `inode->i_pipe`, initializes `files`, `readers`, and `writers` to two, one, and one, and marks the inode `S_IFIFO`. `create_pipe_files()` then allocates a writable descriptor and clones it as a readable descriptor, storing the same `struct pipe_inode_info` pointer in each `private_data`. Both descriptors are passed through `stream_open()`. The descriptors are anonymous; the inode exists only inside pipefs.

A FIFO takes the VFS path instead. Creating a FIFO node sets `S_IFIFO` in the directory entry, and opening it reaches `fifo_open()` at `fs/pipe.c:1121` through `pipefifo_fops`. `fifo_open()` checks `inode->i_pipe`: if present it increments `files`; otherwise it allocates a fresh `struct pipe_inode_info`, installs it under `inode->i_lock`, and handles the race where another opener won. It then takes the pipe mutex and branches on `FMODE_READ`/`FMODE_WRITE`. An `O_RDONLY` opener with no writer waits for a partner unless `O_NONBLOCK` is set; an `O_WRONLY` opener with no reader returns `-ENXIO` under `O_NONBLOCK` and otherwise waits; `O_RDWR` never blocks because the process can supply both ends. The `r_counter` and `w_counter` values distinguish a genuine partner transition from a stale wait.

Data movement uses `anon_pipe_read()` at `fs/pipe.c:269` and `anon_pipe_write()` at `fs/pipe.c:431`, wrapped by `fifo_pipe_read()` and `fifo_pipe_write()` for FIFOs. Both take `pipe->mutex`, examine `head` and `tail`, and use `pipe_readable()` and `pipe_writable()` to decide whether to sleep on `rd_wait` or `wr_wait`. A write fills `struct pipe_buffer` slots and wakes readers; a read consumes slots, releases buffer references through `pipe_buf_operations`, and wakes writers. The write path sends `SIGPIPE` and returns `-EPIPE` when `readers` reaches zero; the read path returns whatever bytes were obtained before the pipe became empty, and returns zero only when no writers remain.

The wakeup policy is worth reading closely. A reader wakes writers only if the pipe was full when it began and is no longer full afterwards, using a synchronous wakeup so that the producer can immediately generate more data. A writer wakes readers when the pipe was empty before the write, with a similar synchronous wakeup. Both drop the mutex before sleeping and re-check state after reacquiring it, because a signal may have interrupted the wait. `pipe_poll()` at `fs/pipe.c:660` maps `pipe_readable()` and `pipe_writable()` to poll bits, and `poll_usage` biases the wakeup logic toward epoll's expectation of notification even when no state transition would otherwise warrant one.

Release goes through `pipe_release()` at `fs/pipe.c:725` and `put_pipe_info()` at `fs/pipe.c:709`, which decrements the count of descriptors and frees the ring when the last one goes away. `free_pipe_info()` at `fs/pipe.c:841` releases every buffer through its operations, returns cached pages, and destroys the wait queues. The FIFO wrapper adds a filesystem timestamp update on a successful write, which is the only behavioral difference between the two entry paths.

### 8.3.3 System V semaphores

`ksys_semget()` at `ipc/sem.c:602` first checks `nsems` against `ns->sc_semmsl`, then calls `ipcget()` with `newary`, `security_sem_associate`, and `sem_more_checks`. `newary()` at `ipc/sem.c:531` allocates a `struct sem_array` with the flexible `sems[]` array, initializes each `struct sem`, sets `sem_perm.key` and `mode`, and calls `ipc_addid()` with `ns->sc_semmni`. `sem_more_checks()` at `ipc/sem.c:591` rejects a request whose `nsems` exceeds an existing set's size.

The operation path is `ksys_semtimedop()` at `ipc/sem.c:2256` into `do_semtimedop()` at `ipc/sem.c:2222` and the long body `__do_semtimedop()` at `ipc/sem.c:1983`. It validates `nsops` against `ns->sc_semopm`, converts an absolute timeout into a `ktime_t` deadline, copies the `struct sembuf` array, prefers stack buffers for small operations through `SEMOPM_FAST`, obtains and locks the `struct sem_array`, and enters `sem_lock()` at `ipc/sem.c:389`. While scanning the operations it records whether any has `SEM_UNDO`, whether any alters a value, and whether two operations touch the same semaphore; those three booleans drive the undo allocation, the choice of pending list, and the `dupsop` path in the slow code. That helper is the scalability heart of the mechanism: a single semaphore operation on a set with no complex waiters can use the per-semaphore spinlock, while multiple operations touching the same semaphore, or any operation needing FIFO ordering across the set, force the global `sem_perm.lock` through `use_global_lock`. `complexmode_enter()` and `complexmode_tryleave()` maintain that state.

The fast path in `sem_lock()` reads `use_global_lock` with `READ_ONCE()`, takes the per-semaphore lock, and then rechecks the flag with `smp_load_acquire()`. If the flag changed while the lock was being acquired, the code releases the per-semaphore lock and takes the global one instead. `sem_unlock()` at `ipc/sem.c:460` is the inverse: on the global path it calls `unmerge_queues()` to restore separate per-semaphore waiter lists, tries to leave complex mode, and releases the object lock; on the fast path it simply releases the per-semaphore lock. The `SEM_GLOBAL_LOCK` sentinel is returned instead of a semaphore index so the unlock path knows which branch was taken.

`perform_atomic_semop()` at `ipc/sem.c:719` and its slow variant at line 646 attempt the operation atomically, including `SEM_UNDO` adjustments. Failure builds a `struct sem_queue` and inserts it into both the per-array and per-semaphore pending lists. The task then sleeps. When another task changes a value, `do_smart_update()` at `ipc/sem.c:1029` and `update_queue()` at `ipc/sem.c:949` scan the relevant lists, complete operations that can now succeed, and prepare wakeups with `wake_up_sem_queue_prepare()` at `ipc/sem.c:786`. The waker does all the work, and the woken task may return without touching the array again, which is why `struct sem_queue` carries its own `status`.

```mermaid
flowchart TD
    A["ksys_semtimedop"] --> B["copy sembuf array"]
    B --> C["sem_lock: per-semaphore or global"]
    C --> D["perform_atomic_semop"]
    D -->|"succeeds"| E["update undo and sem_otime"]
    D -->|"would block"| F["allocate sem_queue and link to pending lists"]
    F --> G["sleep on semaphore wait queue"]
    H["another task changes semval"] --> I["do_smart_update and update_queue"]
    I -->|"operation now possible"| J["complete status and prepare wakeup"]
    J --> G
    E --> K["sem_unlock and return"]
```

Control commands go through `ksys_semctl()` at `ipc/sem.c:1651`. Read-only commands such as `SEM_STAT` and `SEM_INFO` use `semctl_stat()` and `semctl_info()`; `SETVAL` and `SETALL` use `semctl_setval()` and `semctl_main()`; `IPC_SET` and `IPC_RMID` use `semctl_down()` at `ipc/sem.c:1601`, which calls `ipcctl_obtain_check()` for the shared permission logic. `freeary()` at `ipc/sem.c:1143` removes the identifier, deletes all undo records attached to the set, and frees the array through RCU. At task exit, `exit_sem()` at `ipc/sem.c:2335` applies outstanding undo adjustments; `copy_semundo()` at `ipc/sem.c:2306` decides whether a child shares its parent's undo list according to `CLONE_SYSVSEM`. The limits in `include/uapi/linux/sem.h` bound `semadj` values on exit: `SEMVMX` at line 84 caps a semaphore value and `SEMAEM` at line 85 caps the exit adjustment, so a crash cannot produce an arbitrarily large undo correction.

### 8.3.4 System V shared memory

`ksys_shmget()` at `ipc/shm.c:828` calls `ipcget()` with `newseg`, `security_shm_associate`, and `shm_more_checks`. `newseg()` at `ipc/shm.c:702` validates the size against `shm_ctlmax`, rounds it to pages, checks the namespace's `shm_tot` against `shm_ctlall`, allocates `struct shmid_kernel`, and chooses the backing file: `hugetlb_file_setup()` for `SHM_HUGETLB` or `shmem_kernel_file_setup()` otherwise. That backing file is the reason a shared memory segment survives the exit of its creator and why its pages are accounted like the shmem objects in [Chapter 19, Page cache and writeback](19-page-cache-and-writeback.md). `newseg()` calls `ipc_addid()` with `shm_ctlmni`, records the creator task and its `shm_clist` link, and copies the segment id into the inode number so that `/proc/pid/maps` reports the value user-space tools expect.

Attachment is `do_shmat()` at `ipc/shm.c:1519`, reached from `shmat()`. It validates the requested address and alignment, translates `SHM_RDONLY` and `SHM_EXEC` into protection and access bits, looks up and locks the `struct shmid_kernel`, and checks `ipc_valid_object()` so that a concurrent `IPC_RMID` cannot be ignored. It then takes a reference to `shp->shm_file` before incrementing `shm_nattch`, because the outer descriptor may outlive the segment during remapping. A `struct shm_file_data` is filled in, an `alloc_file_clone()` is created with either `shm_file_operations` or `shm_file_operations_huge`, and `do_mmap()` installs the mapping under the address-space write lock. The mapping carries `shm_vm_ops`, so `shm_fault()` at `ipc/shm.c:540` redirects a page fault to the backing file's operations.

`shm_open()` at `ipc/shm.c:304` increments `shm_nattch` when a new mapping is installed; `shm_close()` at `ipc/shm.c:399` decrements it and may call `shm_destroy()`. Detachment through `ksys_shmdt()` at `ipc/shm.c:1728` finds the mapping in the address space and removes it; the work of adjusting the attachment count is deliberately done in `shm_close()` so that munmap and explicit `shmdt()` share one path. If `do_shmat()` fails after incrementing `shm_nattch`, it re-locks the segment and reverses the increment, calling `shm_destroy()` if `shm_may_destroy()` says the segment was meanwhile marked for destruction.

`shmctl()` splits commands. `shmctl_stat()` and the info helpers read state; `shmctl_do_lock()` implements `SHM_LOCK`/`SHM_UNLOCK`; `shmctl_down()` at `ipc/shm.c:993` handles `IPC_SET` and `IPC_RMID` under the identifier-set write lock. `do_shm_rmid()` at `ipc/shm.c:124` sets `SHM_DEST` and calls `ipc_set_key_private()` when attachments remain, or calls `shm_destroy()` immediately when none do. `shm_destroy_orphaned()` at `ipc/shm.c:433` walks the creator's `shm_clist` at exit so that `shm_rmid_forced` can take effect. Namespace teardown calls `shm_exit_ns()`, which frees every remaining segment through `free_ipcs()` and destroys the IDR and key hash table.

### 8.3.5 System V message queues

`ksys_msgget()` at `ipc/msg.c:298` supplies `newque`, `security_msg_queue_associate`, and no `more_checks`. `newque()` at `ipc/msg.c:144` allocates `struct msg_queue`, initializes the three lists and timestamps, calls `ipc_addid()` with `msg_ctlmni`, and returns the id. Sending begins in `ksys_msgsnd()` and reaches `do_msgsnd()` at `ipc/msg.c:848`: `load_msg()` creates the `struct msg_msg` chain from user memory, the queue is locked, and `msg_fits_inqueue()` checks `q_cbytes` against `q_qbytes`. If space exists, the message is appended and `pipelined_send()` at `ipc/msg.c:816` can hand it directly to a sleeping receiver. Otherwise a `struct msg_sender` is queued and the task sleeps.

The send loop is a careful exercise in race handling. It re-checks permissions and `ipc_valid_object()` on every iteration, because a sender can wake after `IPC_RMID`; in that case it returns `-EIDRM`. It takes an IPC reference with `ipc_rcu_getref()` before dropping the object lock and RCU read lock to sleep, and releases that reference with `ipc_rcu_putref()` after waking. `IPC_NOWAIT` turns a full queue into `-EAGAIN`, and a pending signal turns a wake into `-ERESTARTNOHAND`. On success, `ipc_update_pid()` records the sender's tgid, `q_stime` is updated, and either the message is handed to a receiver or appended to `q_messages` with the namespace's percpu counters adjusted.

Receiving begins in `ksys_msgrcv()` and reaches `do_msgrcv()` at `ipc/msg.c:1098`. `convert_mode()` derives a search mode from `msgtyp` and `MSG_EXCEPT`, and `find_msg()` at `ipc/msg.c:1074` applies `SEARCH_ANY`, `SEARCH_EQUAL`, `SEARCH_NOTEQUAL`, `SEARCH_LESSEQUAL`, and `SEARCH_NUMBER` to `m_type`. A blocking receiver registers a `struct msg_receiver` with `r_msg` initialized to `-EAGAIN`, sets the task interruptible, and sleeps without holding the object lock. A sender can publish a message in `r_msg` and wake it without taking further locks; the receiver uses `READ_ONCE()` and `smp_acquire__after_ctrl_dep()` to consume that publication, and takes the lock only if the value is still `-EAGAIN`. This is the "lockless receive" path documented in the function.

`do_msg_fill()` at `ipc/msg.c:1026` calls `store_msg()` to copy the payload to user space and `free_msg()` to release the chain. `MSG_COPY` uses `prepare_copy()` and `copy_msg()` so that the queued message remains untouched. A buffer smaller than the message returns `-E2BIG` unless `MSG_NOERROR` is set. Queue limits live in the namespace: `msg_init_ns()` at `ipc/msg.c:1306` initializes the percpu counters and identifier set, and `msg_exit_ns()` at `ipc/msg.c:1330` frees all messages, destroys the indexes, and destroys the counters.

`msgctl()` separates read-only commands from destructive ones in the same way as the other families. `ksys_msgctl()` at `ipc/msg.c:597` calls `msgctl_info()` or `msgctl_stat()` for queries and `msgctl_down()` at `ipc/msg.c:401` for `IPC_SET` and `IPC_RMID`; the latter uses `ipcctl_obtain_check()` and the shared `ipcperms()` rule. `freeque()` at `ipc/msg.c:273` calls `expunge_all()` to wake sleeping senders and receivers with `-EIDRM`, frees every message, and removes the identifier.

### 8.3.6 POSIX message queues

A POSIX queue is reached through the filesystem, so namespace setup creates a mount. `mq_init_ns()` at `ipc/mqueue.c:1645` initializes the six queue defaults, calls `mq_create_mount()` at `ipc/mqueue.c:469` to create a long-term kernel mount of the `mqueue` filesystem, and stores it in `ns->mq_mnt`. `mqueue_init_fs_context()` at `ipc/mqueue.c:449` captures the current namespace when a user mounts the filesystem, while `mqueue_get_tree()` uses `get_tree_keyed()` so that a namespace maps to one superblock; `mqueue_fill_super()` stores the namespace in `s_fs_info` and creates the root directory.

`mq_open()` reaches `do_mq_open()` at `ipc/mqueue.c:895`, which validates the name and attributes, audits the request, and performs a path-based open in the namespace's mqueue mount. Creation reaches `mqueue_create_attr()` at `ipc/mqueue.c:567`, which enforces `mq_queues_max` under `mq_lock`, allocates a `struct mqueue_inode_info`, and installs the inode. `msg_insert()` at `ipc/mqueue.c:191` inserts a message into the priority tree, grouping equal `m_type` values under one `struct posix_msg_tree_node`; `msg_get()` at `ipc/mqueue.c:248` removes the highest-priority message.

`do_mq_timedsend()` at `ipc/mqueue.c:1062` and `do_mq_timedreceive()` at `ipc/mqueue.c:1167` take `info->lock`, try the operation, and call `wq_sleep()` at `ipc/mqueue.c:715` when the queue is full or empty. `wq_add()` and `wq_get_first_waiter()` maintain `e_wait_q[SEND]` and `e_wait_q[RECV]`; when a sleeper can be satisfied, the producer stores the message pointer in `wait.msg`, sets `wait.state` to `STATE_READY` with a release store, and prepares the wakeup. The timeout parameter is converted from user timespec form before the call, which is why the native and time32 syscall entries share one body.

Both paths validate the descriptor before touching queue state: the descriptor must be present, its `f_op` must be `mqueue_file_operations`, and the access mode must include write or read respectively. Message size is checked against `mq_msgsize` for sending and against the caller's buffer for receiving. Both allocate a spare `struct posix_msg_tree_node` before taking the lock, so that `msg_insert()` can normally avoid a `GFP_ATOMIC` allocation inside the critical section. On a successful send to a waiting receiver, `pipelined_send()` hands over the already-built `struct msg_msg` and records the wakeup; otherwise `msg_insert()` queues it and `__do_notify()` fires any registered notification. A successful receive removes the highest-priority message, calls `pipelined_receive()` to wake a blocked sender, and then copies the payload with `store_msg()`.

`mq_notify()` reaches `do_mq_notify()` at `ipc/mqueue.c:1291`, which registers a `struct sigevent` and allocates the notification state, including a netlink socket for `SIGEV_THREAD` semantics. `do_mq_getsetattr()` at `ipc/mqueue.c:1412` validates new attributes against the namespace limits before updating `info->attr`. Unlinking removes the dentry; the inode's `evict_inode` path releases the messages and notification state, and `mq_clear_sbinfo()` clears the superblock pointer during namespace teardown.

Notification is edge-triggered in a specific sense: `__do_notify()` at `ipc/mqueue.c:784` is called when a message is inserted into an otherwise empty queue, and `notify_owner` is cleared after the notification is sent. A process that wants another notification must register again. The registered `notify_user_ns` is used when translating the signal's credentials, and `notify_self_exec_id` prevents a notification from surviving an `exec()` in the wrong execution context. The netlink path stores its socket and cookie in `notify_sock` and `notify_cookie`; user space reads the message from that socket rather than from a signal handler. None of this changes the queue's ordering rules: notification says only that a transition occurred.

### 8.3.7 IPC namespace creation and teardown

`copy_process()` in [Chapter 4, Processes and threads](04-processes-and-threads.md) calls `copy_namespaces()`, which reaches `copy_ipcs()` at `ipc/namespace.c:109`. Without `CLONE_NEWIPC`, `copy_ipcs()` merely takes a reference with `get_ipc_ns()`; with the flag it calls `create_ipc_ns()` at `ipc/namespace.c:39`. That function charges `UCOUNT_IPC_NAMESPACES` against the owning user namespace, allocates `struct ipc_namespace` with `GFP_KERNEL_ACCOUNT`, initializes `ns_common`, records `user_ns` and `ucounts`, and then initializes each family in a careful order: `mq_init_ns()`, the two sysctl setups, `msg_init_ns()`, `sem_init_ns()`, `shm_init_ns()`, and finally `ns_tree_add()`. A failure at any step unwinds exactly the resources already acquired.

The order is not arbitrary. The mqueue mount must exist before the sysctl tables are re-pointed, because the defaults it initialized are what those tables expose. The identifier sets must be ready before any object can be created. The namespace becomes visible in the namespace tree only after every family has succeeded, so a partially constructed namespace cannot be found by `setns()`. If creation fails because the ucount limit is reached, `create_ipc_ns()` calls `flush_work()` on the deferred free work queue and retries once, because other namespaces may be in the process of being freed.

The unwind labels in `create_ipc_ns()` mirror that order in reverse: retire the System V sysctls, retire the mqueue sysctls, release the user namespace reference, free `ns_common`, release the ucount, and free the allocation. This is the same pattern seen in task creation in [Chapter 4, Processes and threads](04-processes-and-threads.md): a constructor is readable from the sequence of its failure labels. A reader who wants to know which resources a namespace truly owns need only read those labels; there is no hidden state outside the structure.

```mermaid
flowchart TD
    T["struct task_struct"] --> NP["struct nsproxy"]
    NP --> INS["current ipc_ns"]
    INS --> U["user_ns owner and ucounts"]
    INS --> IDS["ids[SEM, MSG, SHM]"]
    IDS --> K["embedded kern_ipc_perm objects"]
    INS --> MQMNT["mq_mnt: mqueue superblock"]
    MQMNT --> MQI["mqueue inodes"]
    INS --> SYS["per-namespace sysctl tables"]
    INS --> NS["ns_common for generic namespace code"]
    P["put_ipc_ns"] --> Z["refcount zero: clear sbinfo and ns_tree_remove"]
    Z --> W["free_ipc_work"]
    W --> F["free_ipc_ns: exit families, retire sysctls, free"]
```

The namespace operations table `ipcns_operations` at `ipc/namespace.c:249` defines `ipcns_get()`, `ipcns_put()`, `ipcns_install()`, and `ipcns_owner()`. `ipcns_install()` at `ipc/namespace.c:231` is the `setns()` hook: it requires `CAP_SYS_ADMIN` in both the target namespace's user namespace and the caller's user namespace before swapping the pointer in `nsproxy`. Neither this chapter nor the namespace chapter treats the ownership rule as a detail to skip; it is what prevents an unprivileged process from entering an IPC namespace and reading its objects. `ipcns_get()` reads `task->nsproxy` under `task_lock()` and returns the embedded `ns_common`; `ipcns_owner()` reports the owning user namespace for resource-control purposes.

Teardown is deliberately deferred. `put_ipc_ns()` at `ipc/namespace.c:200` uses `ns_ref_put_and_lock()` with `mq_lock`, because a task in another mount namespace may still be accessing an mqueue inode through the VFS. At zero it calls `mq_clear_sbinfo()`, removes the namespace from the namespace tree, and adds `mnt_llist` to `free_ipc_list`; the first addition schedules `free_ipc_work`. `free_ipc()` at `ipc/namespace.c:169` marks the mounts short-term, waits for one RCU grace period with `synchronize_rcu()`, and then calls `free_ipc_ns()` at `ipc/namespace.c:148`. That function drops the mqueue mount, calls `sem_exit_ns()`, `msg_exit_ns()`, and `shm_exit_ns()`, retires both sets of sysctls, returns the ucount and user-namespace reference, releases `ns_common`, and frees the structure. `free_ipcs()` at `ipc/namespace.c:125` is the common walker used by the three `*_exit_ns()` helpers: it holds `ids->rwsem` for writing and calls each family's free function under the object lock and an RCU read lock.

### 8.3.8 A worked sequence across the namespace boundary

A concrete sequence ties the families together. Suppose a service process is started with `CLONE_NEWIPC` so that it owns a fresh `struct ipc_namespace`. `copy_process()` reaches `copy_ipcs()`, which calls `create_ipc_ns()`; the new namespace gets its own mqueue mount, its own three identifier sets, and its own copy of the limits. A child forked without `CLONE_NEWIPC` shares that namespace by taking a reference, so it sees the same identifiers and the same mqueue names. A child forked with another `CLONE_NEWIPC` receives a different namespace, and a numeric identifier that is valid in the parent may refer to nothing, or to a different object, in the child.

Inside the shared namespace, the service calls `shmget()` with a private key to obtain a segment. `ksys_shmget()` builds `struct ipc_params` with the size and calls `ipcget()`; because the key is private, `ipcget_new()` takes the identifier-set write lock and `newseg()` allocates a shmem file, initializes `struct shmid_kernel`, and calls `ipc_addid()`. The returned id is meaningful only in this namespace. A worker in the same namespace calls `shmat()`; `do_shmat()` looks up the id in `shm_ids(ns)`, checks the mode bits with `ipcperms()`, takes a reference to the backing file, increments `shm_nattch`, and installs a mapping. The worker never sees the `struct shmid_kernel` itself; it sees a virtual address whose faults are redirected by `shm_fault()`.

The service also creates a semaphore set to guard the shared data and a System V message queue to hand out work descriptions. Both creations go through `ipcget()`, but their objects differ: the semaphore set is a `struct sem_array` with a flexible array of `struct sem`, while the queue is a `struct msg_queue` with three list heads. A worker executing `semop()` enters `sem_lock()` and either takes the per-semaphore fast path or the global path, depending on the shape of the operation; a worker executing `msgrcv()` may register a `struct msg_receiver` and sleep, to be satisfied by `pipelined_send()` from a later `msgsnd()`. The shared mapping and the two IPC objects are independent kernel objects that happen to be scoped by the same namespace.

Now consider a POSIX queue in the same workload. `mq_open()` resolves the name through the namespace's mqueue mount, not through the System V identifier sets. The descriptor points to an inode whose private data is `struct mqueue_inode_info`; `do_mq_timedsend()` and `do_mq_timedreceive()` use priority order and descriptor flags rather than `key_t` and `ipcget()`. The only shared element is the namespace: the superblock's `s_fs_info` points to it, and `mq_init_ns()` created the mount when the namespace was created.

Finally, the service exits. Each semaphore undo record is applied by `exit_sem()` unless the task group shares it through `CLONE_SYSVSEM`; each shared mapping is unmapped, driving `shm_close()` and eventually `shm_destroy()`; the message queues and semaphore sets remain until explicitly removed or until the namespace itself is destroyed. When the last task leaves the namespace, `put_ipc_ns()` reaches zero, the mqueue mount is made inaccessible, one RCU grace period passes, and `free_ipc_ns()` calls all three `*_exit_ns()` helpers before retiring sysctls and freeing the structure. That sequence is why the namespace is the unit of IPC lifetime even though the objects have individual removal commands.

## 8.4 Interactions with other subsystems

The IPC layer is a consumer of task, VFS, memory, and namespace state and a producer of wakeups and signals. The following links name the owning chapter for each cross-cutting mechanism; this chapter does not redefine them.

- [Chapter 4, Processes and threads](04-processes-and-threads.md) owns `struct task_struct`, `struct nsproxy`, `CLONE_NEWIPC`, and `CLONE_SYSVSEM`; this chapter consumes the namespace pointer and undo-list decision they establish.
- [Chapter 6, System calls and entry](06-system-calls-and-entry.md) owns the syscall boundary. The multiplexed `ksys_ipc()` at `ipc/syscall.c:20` remains present for the native 64-bit entry convention, but the individual `semget`, `shmget`, `msgget`, `mq_open`, and pipe calls are the paths described here.
- [Chapter 7, Signals](07-signals.md) owns pending signals and delivery; POSIX message queue notification constructs a `struct sigevent`-driven signal but does not define signal state.
- [Chapter 12, Synchronization](12-synchronization.md) owns the spinlocks, mutexes, wait queues, wake queues, and RCU primitives used by every object in this chapter.
- [Chapter 15, Process address space](15-process-address-space.md) owns `mm_struct` and `vm_area_struct`; `do_shmat()` installs a mapping but does not define mapping machinery.
- [Chapter 18, Virtual filesystem](18-virtual-filesystem.md) owns pipefs, the mqueue filesystem, inodes, dentries, superblocks, poll, and descriptor lifetime.
- [Chapter 19, Page cache and writeback](19-page-cache-and-writeback.md) owns the shmem backing file that stores System V shared memory pages.
- [Chapter 26, Namespaces and cgroups](26-namespaces-and-cgroups.md) owns the namespace framework and `setns()`; it links here for the canonical `struct ipc_namespace` definition and lifecycle.

The boundary is strict in both directions. When a subsystem needs a wakeup, it calls the owning synchronization primitive; when a synchronization primitive returns, IPC code re-checks `deleted`, limits, and signal state rather than assuming the world is unchanged. When the VFS needs to know whether a descriptor is still usable, it asks the file operations owned by pipes or mqueues; the IPC code supplies those operations but does not implement generic descriptor behavior. When a namespace is created or destroyed, the generic namespace framework supplies the lifetime transition and this chapter supplies the per-family initialization and teardown.

A second boundary is worth stating explicitly: this chapter owns the object model, not the policy that decides which tasks may reach it. Credentials, capability checks in a user namespace, and LSM hooks are consulted at the points named above, but their semantics belong to [Chapter 27, Security and hardening](27-security-and-hardening.md). Similarly, resource limits expressed through `ucounts` and cgroups are interpreted by [Chapter 26, Namespaces and cgroups](26-namespaces-and-cgroups.md); IPC code only charges and releases them. Keeping these boundaries separate is what makes it possible to describe a semaphore or a POSIX queue without restating the entire security architecture.

A third boundary separates notification from data. A pipe can be polled and can deliver `SIGIO` through its fasync state, a POSIX queue can register a `struct sigevent`, and a System V operation can be interrupted by a signal. None of those paths turns IPC into a signal-delivery mechanism. The data stays in a pipe ring, a `struct msg_msg` chain, a semaphore value, or a mapped page; the notification only says that something changed. [Chapter 7, Signals](07-signals.md) owns what happens after that notification reaches a task.

Finally, the observability surface is shared but not uniform. The System V families appear in `/proc/sysvipc` and answer `IPC_INFO` commands through family-specific `show` and `stat` helpers; POSIX queues appear as files in the mqueue filesystem. Both are read-only views of state already defined here, and neither defines a separate object model that another chapter might need to duplicate.

> **Then and now:** Readers of 2.6-era System V IPC will remember identifier lookup through a growable pointer array that had to be reallocated as the table grew, with key lookup performed by scanning that array. 6.18 replaces both with the `struct idr` index `ipcs_idr` and the `struct rhashtable` index `key_ht` inside `struct ipc_ids`, initialized by `ipc_init_ids()` at `ipc/util.c:115`; the stale helper name `ipc_find_ops` does not exist in this tree, and the shared dispatcher is `ipcget()` at `ipc/util.c:670`.

## 8.5 Configuration labels

The reference build is `arch/x86/configs/x86_64_defconfig`. A symbol absent from that file may still be enabled by a `default y` or a `select` in Kconfig; the state below describes the resulting reference build. `CONFIG_SYSVIPC` and `CONFIG_POSIX_MQUEUE` are both explicit lines at `arch/x86/configs/x86_64_defconfig:2` and `:3`, so every mechanism described in this chapter is built in the reference configuration.

| Symbol | Definition and default state | State in reference build | Where it matters here |
| --- | --- | --- | --- |
| `CONFIG_SYSVIPC` | `bool "System V IPC"` at `init/Kconfig:439` | `=y` explicit at `arch/x86/configs/x86_64_defconfig:2` | `sem.c`, `msg.c`, `shm.c`, and `util.c` are built by `ipc/Makefile` |
| `CONFIG_POSIX_MQUEUE` | `bool "POSIX Message Queues"`, depends on `NET`, at `init/Kconfig:464` | `=y` explicit at `arch/x86/configs/x86_64_defconfig:3` | `mqueue.c` and its syscall entries |
| `CONFIG_IPC_NS` | `bool "IPC namespace"`, depends on `(SYSVIPC || POSIX_MQUEUE)`, `default y` at `init/Kconfig:1372` | Enabled by default; absent as an explicit line in the defconfig | `ipc/namespace.c` and `CLONE_NEWIPC` handling |
| `CONFIG_SYSVIPC_SYSCTL` | Hidden bool, depends on `SYSVIPC` and `SYSCTL`, `default y` at `init/Kconfig:454` | Enabled by default; absent as an explicit line in the defconfig | Tunable `ipc_mni`, semaphore limits, and `ipc_sysctl.c` |
| `CONFIG_POSIX_MQUEUE_SYSCTL` | Hidden bool, depends on `POSIX_MQUEUE` and `SYSCTL`, `default y` at `init/Kconfig:480` | Enabled by default; absent as an explicit line in the defconfig | `mq_sysctl.c` and per-namespace queue tables |
| `CONFIG_PROC_FS` | `bool "/proc file system support" if EXPERT`, `default y` at `fs/proc/Kconfig:2` | Enabled by default; absent as an explicit line in the defconfig | `/proc/sysvipc/sem`, `/msg`, and `/shm` |
| `CONFIG_SHMEM` | `bool "Use full shmem filesystem" if EXPERT`, `default y` at `init/Kconfig:1818` | Enabled by default; absent as an explicit line in the defconfig | `shmem_kernel_file_setup()` in `newseg()` |
| `CONFIG_HUGETLBFS` | Huge-page filesystem option | `=y` explicit at `arch/x86/configs/x86_64_defconfig:247` | `SHM_HUGETLB` backing file in `newseg()` |
| `CONFIG_USER_NS` | `bool "User namespace"`, `default n` at `init/Kconfig:1380` | Disabled; absent from the defconfig | `ipc_namespace.user_ns` ownership and `setns()` capability checks |
| `CONFIG_PROC_SYSCTL` | `bool "Sysctl support (/proc/sys)" if EXPERT`, `select SYSCTL`, `default y` at `fs/proc/Kconfig:83` | Enabled by default; absent as an explicit line in the defconfig | Selects the `CONFIG_SYSCTL` dependency of both hidden IPC sysctl options |
| `CONFIG_CHECKPOINT_RESTORE` | `bool "Checkpoint/restore support"`, depends on `PROC_FS`, at `init/Kconfig:1412` | Disabled; absent from the defconfig | Optional `next_id` field in `struct ipc_ids` and identifier restore |

With `CONFIG_SYSVIPC_SYSCTL` disabled, `ipc/util.h:43` replaces the tunable `ipc_mni` with the compile-time `IPCMNI` constant; with it enabled, `ipc_mni` and the extended identifier layout are runtime variables. With `CONFIG_POSIX_MQUEUE` disabled, `mq_init_ns()` becomes an inline no-op at `include/linux/ipc_namespace.h:128`, so a namespace can still be created for System V objects alone. With `CONFIG_IPC_NS` disabled, `copy_ipcs()` returns `-EINVAL` for `CLONE_NEWIPC` at `include/linux/ipc_namespace.h:162`. These are build-time shapes of the same structures, not different mechanisms.

The two sysctl options deserve a final note because they are hidden symbols: neither appears in the defconfig, yet both are enabled by their `default y` statements as long as `CONFIG_SYSCTL` is enabled. That is why the per-namespace limit fields described in section 8.2.1 are meaningful in the reference build. Conversely, `CONFIG_USER_NS` defaults off in this reference build, but the `user_ns` field remains part of `struct ipc_namespace` and the capability checks still consult it; a kernel configured with user namespaces enabled uses the same code path with a non-initial owner.

`CONFIG_CHECKPOINT_RESTORE` is not enabled in the reference build, yet it changes a structure that this chapter describes: `struct ipc_ids` gains `next_id`, and `ipc_idr_alloc()` honors it so that a restored object receives its original identifier. The field is absent from the compiled layout in the reference build, which is why the discussion of identifier allocation above distinguishes the default sequence behavior from the checkpoint case. No other configuration option in this chapter changes the shape of the objects; the remaining options enable or disable whole families.

## 8.6 Further reading

These documents are part of the kernel source tree and describe adjacent contracts. They are starting points rather than substitutes for the source files cited above; the code remains authoritative where a document lags a change. For navigation, the sysctl documents are the quickest way to find the user-visible names of the limits in `struct ipc_namespace`, while the procfs document explains the format of the read-only views. The compatibility list is the authoritative statement of which namespace types a process can create and enter, and the resource-control document explains how those types interact with limits outside the IPC code. Read together, they delimit the boundary between the object definitions here and the framework that hosts them. The namespace documents describe the framework that calls `ipcns_operations`; this chapter describes what those operations do. A reader tracing a single syscall should begin with the relevant `ksys_*` function named in section 8.3 and follow the calls in order, rather than starting from the documentation.

- `Documentation/admin-guide/sysctl/kernel.rst` — the `sem`, `msgmni`, `msgmax`, `msgmnb`, `shmmax`, `shmall`, and `shmmni` knobs reflected in `struct ipc_namespace`.
- `Documentation/admin-guide/sysctl/fs.rst` — the `fs.mqueue` limits that initialize the POSIX queue defaults.
- `Documentation/filesystems/proc.rst` — the `/proc/sysvipc` interfaces that expose System V object state.
- `Documentation/admin-guide/namespaces/compatibility-list.rst` — which namespace types are supported, including the IPC namespace.
- `Documentation/admin-guide/namespaces/resource-control.rst` — the resource-control model that complements per-namespace IPC limits.
