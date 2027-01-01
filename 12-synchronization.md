# Chapter 12: Synchronization

This chapter follows a shared data item from the moment two execution contexts contend for it through the choice of primitive, the ordering rules that make the access correct, and — when the readers are allowed to run without locking — the grace period that makes reclamation safe. This chapter owns invariant C6, ordering rules for concurrent access to shared state, and links to the owners of the other invariants it consumes: C3 in [Chapter 5, Scheduling](05-scheduling.md) and C5 in [Chapter 10, Interrupts and exceptions](10-interrupts-and-exceptions.md).

Validated against: Linux 7.4 (x86_64)

## 12.1 The three sources of concurrency

A kernel is a concurrent program in which the concurrency is not optional. Multiple processors execute kernel code at the same time, a task can be preempted in the middle of a critical section, and an interrupt can arrive between any two instructions. Each of those facts creates a different failure mode, and the kernel's synchronization subsystem is the collection of mechanisms that make those failures tractable without making the kernel unusably slow.

> **Concept owner (C6):** When several contexts touch shared state, the operating system must supply ordering rules that make the outcome predictable; locks, atomics, and memory barriers are the means by which those rules are stated and enforced. The 7.4 primitives below implement this invariant.

The first source is **SMP**. On a machine with more than one CPU, two threads can execute the same function on the same data at the same instant. A plain C read-modify-write such as `counter++` compiles to a load, an add, and a store; two processors can both load the same value and both store the same result, losing an update. The x86-64 cache-coherence protocol guarantees that each processor eventually sees the other's writes, but it does not make the three-instruction sequence atomic. The fix is either a lock that serializes the sequence or an atomic instruction that performs it in one indivisible step.

The second source is **preemption**. Even on a single CPU, the scheduler may switch tasks while one task is halfway through updating a shared structure. If the second task observes the half-updated structure, it can act on inconsistent state. Disabling preemption for the duration of the critical section is one answer, but it is too coarse as a general policy: it delays scheduling decisions and cannot be used while sleeping. The kernel therefore distinguishes primitives that permit a context switch from those that do not, and this distinction is the main axis of the lock-choice decision tree in section 12.1.2.

The third source is **interrupts and bottom halves**. A hardirq handler can interrupt task context on the same CPU, and a softirq can run at the return from an interrupt. Both can touch data that a task was modifying. The classic remedy is to disable interrupts or bottom halves while holding the lock, which is why the spinlock family has `spin_lock_irqsave()` and `spin_lock_bh()` variants. The interrupt and softirq delivery model itself is owned by [Chapter 10, Interrupts and exceptions](10-interrupts-and-exceptions.md); this chapter takes that context model as given and describes only the locking consequences.

There is a fourth, quieter source: **device DMA**. A device can write into memory without any CPU executing instructions. The kernel cannot lock a device out with a spinlock; it uses DMA barriers and cache-coherency rules instead. Those are part of the memory-model discussion in section 12.3.10.

### 12.1.1 The two axes: context and duration

Every kernel lock sits at the intersection of two questions.

The first question is **what contexts may hold the lock**. A sleeping lock such as `struct mutex` cannot be acquired in hardirq or softirq context, because there is no task to put to sleep and no scheduler instance to wake it. A spinning lock such as `spinlock_t` can be acquired in interrupt context, but it must not be held while the holder sleeps, because a contender would spin forever waiting for a task that is not running. The kernel encodes this in lockdep's wait-type taxonomy (`LD_WAIT_SPIN`, `LD_WAIT_SLEEP`, and so on) described in section 12.3.19.

The second question is **how long the critical section runs**. Short, non-sleeping critical sections favor spinning: the waiter burns a few cycles and the lock is available again before a context switch would have completed. Long critical sections, or any section that may sleep, favor blocking: the waiter is placed on a wait queue and the CPU is given to other work. This is why `struct mutex` has an optimistic-spinning fast path but ultimately sleeps, and why `struct rw_semaphore` does the same for readers and writers.

The two axes are not independent. A lock that never sleeps can be used in more contexts, but a lock that spins cannot protect a long operation. The kernel's answer is a family of related primitives rather than one universal lock, and the decision tree below is the practical summary of that family.

### 12.1.2 The lock-choice decision tree

The first required diagram is a decision tree for choosing a primitive. It first asks whether the data fits one of the lockless patterns, then narrows the general case by acquisition context, access pattern, and critical-section length. The leaf nodes are the primitives described in section 12.2.

```mermaid
flowchart TD
    A["Shared data needs protection"] --> Q{"Read-mostly data, or a single updater of a snapshot or counter?"}
    Q -->|"read-mostly, stale reads acceptable"| M["RCU — rcu_read_lock() / synchronize_rcu() or call_rcu()"]
    Q -->|"multi-field snapshot, one writer"| O["seqcount_t / seqlock_t — read_seqcount_begin() / write_seqcount_begin(); seqlock_t serializes writers, a bare seqcount_t needs an external writer-side lock"]
    Q -->|"single counter"| P["atomic_t / refcount_t — atomic_inc() / refcount_inc()"]
    Q -->|"general critical section"| B{"May the holder sleep, allocate with GFP_KERNEL, or wait on I/O?"}
    B -->|"yes"| C{"Mostly one writer at a time?"}
    B -->|"no"| D{"Acquired from hardirq or softirq context?"}
    C -->|"yes"| E["struct mutex — mutex_lock() / mutex_unlock()"]
    C -->|"no, many concurrent readers"| F["struct rw_semaphore — down_read() / down_write()"]
    D -->|"yes"| G{"Only one CPU may touch it, and no nesting with other CPUs?"}
    D -->|"no, task context only"| H{"Critical section very short and never sleeps?"}
    G -->|"yes"| I["this_cpu_* percpu accessor — no lock needed"]
    G -->|"no"| J["raw_spinlock_t with irqsave or bh variant"]
    H -->|"yes, or non-sleeping but longer"| K["spinlock_t — spin_lock() / spin_unlock()"]
```

The tree is deliberately biased toward the simple primitives. RCU, seqlocks, and atomics are asked about first because they are *optimizations* that relax the guarantee: RCU lets readers run concurrently with a writer and delays reclamation, while a seqlock lets a reader retry instead of blocking the writer. Neither is a drop-in replacement for a mutex; both require a specific data discipline described in sections 12.3.12 and 12.3.4. A bare `seqcount_t` does not serialize writers at all; wrapping it in `seqlock_t` adds the spinlock that does, and any other use of a bare `seqcount_t` must supply that serialization externally.

### 12.1.3 Where this chapter fits

This chapter consumes the interrupt context described in [Chapter 10, Interrupts and exceptions](10-interrupts-and-exceptions.md) and the timer context described in [Chapter 11, Time and timers](11-time-and-timers.md). The `rcu_core()` softirq and the RCU grace-period kthread are both driven by machinery introduced there; the grace-period kthread's wait and the callback batching limits use jiffies and the scheduling clock. This chapter does not re-derive softirq dispatch or timer expiry.

It also produces two canonical mechanisms that later chapters link back to. The memory-model rules for `READ_ONCE()`, `smp_load_acquire()`, and `smp_store_release()` are defined here and used by the lockless timekeeper read path in [Chapter 11, Time and timers](11-time-and-timers.md) and the address-space sequence-count reads in [Chapter 15, Process address space](15-process-address-space.md). The RCU definitions — `rcu_read_lock()`, `synchronize_rcu()`, `call_rcu()` — are defined here and used by block-I/O completion in [Chapter 19, Page cache and writeback](19-page-cache-and-writeback.md) and by the tracing subscription paths in [Chapter 28, Tracing and observability](28-tracing-and-observability.md).

Ownership boundaries matter here because synchronization is used everywhere. This chapter does not describe how a sleeping task is queued and selected by the scheduler; that is [Chapter 05, Scheduling](05-scheduling.md). It does not describe syscall or signal entry, even though those paths use RCU; those are [Chapter 06, System calls and entry](06-system-calls-and-entry.md) and [Chapter 07, Signals](07-signals.md). It does not describe address-space implementation, block-I/O completion, or tracing internals; those are [Chapter 15, Process address space](15-process-address-space.md), [Chapter 19, Page cache and writeback](19-page-cache-and-writeback.md), and [Chapter 28, Tracing and observability](28-tracing-and-observability.md).

### 12.1.4 Deadlock, lock ordering, and wait/wound

A lock prevents one class of bugs and introduces another. If two tasks each hold one lock and each tries to acquire the other, both wait forever: a classic deadlock. The kernel's general defense is a **lock order**: every subsystem documents the sequence in which its locks may be taken, and lockdep verifies that the observed order is consistent across the whole system. The `subclass` argument to `mutex_lock_nested()` and `spin_lock_nested()` exists precisely so that genuinely different instances of the same lock class can be assigned distinct levels without defeating the checker.

Lock ordering works when the set of locks is known and stable. It breaks down in transactions that must acquire several objects chosen at runtime, such as a graphics driver that needs to lock two buffers before copying between them. If two threads choose the same pair in opposite order, a fixed rule based on object identity is hard to maintain. The wait/wound mutex family solves this by assigning each transaction a ticket with `ww_acquire_init()`. A thread that fails to acquire a lock it does not yet own does not sleep; it either backs off and retries, or it "wounds" a younger transaction, forcing that transaction to release its locks and retry. `ww_mutex_lock()` returns `-EDEADLK` when the caller must back off, and `ww_acquire_done()` marks the point after which no more locks will be acquired. The implementation is in `kernel/locking/ww_mutex.h`, with the wound/backoff logic shared with the mutex slow path. This is the one locking pattern where a deadlock is resolved by aborting a participant rather than by preventing the cycle in the first place.

## 12.2 Key data structures

### 12.2.1 `spinlock_t` and `struct raw_spinlock`

The generic spinlock type is `spinlock_t`, defined in `include/linux/spinlock_types.h:17-30`. In the reference build, where the real-time configuration is absent, it is a union whose first member is `struct raw_spinlock`:

```c
context_lock_struct(spinlock) {
	union {
		struct raw_spinlock rlock;

#ifdef CONFIG_DEBUG_LOCK_ALLOC
# define LOCK_PADSIZE (offsetof(struct raw_spinlock, dep_map))
		struct {
			u8 __padding[LOCK_PADSIZE];
			struct lockdep_map dep_map;
		};
#endif
	};
};
typedef struct spinlock spinlock_t;
```

**Since 7.4:** `context_lock_struct()` is the wrapper used across the locking headers: when context-lock analysis is enabled it declares the structure together with helper hooks such as `__acquire_ctx_lock()`, `__assumes_ctx_lock()`, and `__cond_acquires()` that let the compiler check which lock protects a field; otherwise it collapses to an ordinary `struct` declaration. It does not change the runtime layout.

The second arm of the union is compiled only when `CONFIG_DEBUG_LOCK_ALLOC` is set and overlays a `struct lockdep_map` on the tail of the raw lock, so the same memory serves both the lockdep metadata and the padding. The initializer `___SPIN_LOCK_INITIALIZER()` sets `raw_lock` from `__ARCH_SPIN_LOCK_UNLOCKED` and attaches a `struct lock_class_key` through `SPIN_DEP_MAP_INIT()`. `DEFINE_SPINLOCK(x)` is the static form; `spin_lock_init()` is the dynamic form.

`struct raw_spinlock` lives in `include/linux/spinlock_types_raw.h:18`. Its first field is `arch_spinlock_t raw_lock`, the architecture-specific portion. On x86-64, `config X86` selects `ARCH_USE_QUEUED_SPINLOCKS` at `arch/x86/Kconfig:140`, so `arch/x86/include/asm/spinlock_types.h` includes the queued-spinlock type rather than a two-word ticket encoding. `arch_spinlock_t` is the typedef for `struct qspinlock` in `include/asm-generic/qspinlock_types.h:14-44`: a union over a single `atomic_t val`, with little-endian views `u8 locked`, `u8 pending`, `u16 locked_pending`, and `u16 tail`. There are no `next` or `owner` ticket fields. The `locked` byte is the fast-path acquisition flag, `pending` marks a second contender that has taken over the lock word, and `tail` encodes the queue tail as an index plus a CPU number, so contenders queue on their own locations rather than all spinning on one shared word.

Two debug fields follow `raw_lock`: `magic` and `owner_cpu`/`owner` under `CONFIG_DEBUG_SPINLOCK`, and `dep_map` under `CONFIG_DEBUG_LOCK_ALLOC`. Both are compiled out of the reference build. The distinction between `spinlock_t` and `raw_spinlock_t` is the real-time contract: in a kernel with `CONFIG_PREEMPT_RT` set, `spinlock_t` becomes a `struct rt_mutex_base` and can sleep, while `raw_spinlock_t` remains a true spinning lock for the low-level paths that cannot be threaded. The reference build does not set `CONFIG_PREEMPT_RT`, so the two types behave identically there; the config table in section 12.5 records the exact states.

### 12.2.2 `struct mutex`

`struct mutex` has two definitions in `include/linux/mutex_types.h`. The active one for the reference build is at `include/linux/mutex_types.h:41`:

```c
context_lock_struct(mutex) {
	atomic_long_t		owner;
	raw_spinlock_t		wait_lock;
#ifdef CONFIG_MUTEX_SPIN_ON_OWNER
	struct optimistic_spin_queue osq; /* Spinner MCS lock */
#endif
	struct mutex_waiter	*first_waiter __guarded_by(&wait_lock);
#ifdef CONFIG_DEBUG_MUTEXES
	void			*magic;
#endif
#ifdef CONFIG_DEBUG_LOCK_ALLOC
	struct lockdep_map	dep_map;
#endif
};
```

The `owner` field uses the low bits as flags and the remaining bits as a pointer to the owning `struct task_struct`. The flags are `MUTEX_FLAG_WAITERS` (waiters are queued), `MUTEX_FLAG_HANDOFF` (unlock must hand the lock to the top waiter), and `MUTEX_FLAG_PICKUP` (the handoff has been done and the new owner has not yet claimed the lock) (`kernel/locking/mutex.h:33-35`). There is no owner-died bit in the kernel mutex: `FUTEX_OWNER_DIED` lives in the userspace futex word. Keeping owner identity in an atomic word lets the fast path acquire the mutex with a single compare-and-exchange and lets contenders inspect who holds it without a lock.

`wait_lock` is a raw spinlock protecting the waiter queue, whose head is now the single `first_waiter` pointer rather than an embedded `struct list_head wait_list`; waiters are threaded through their own `struct mutex_waiter` list links, and `__guarded_by(&wait_lock)` states that locking rule to the context analyzer. `osq` is an `optimistic_spin_queue` — an MCS-style lock that contenders use to spin on the owner before sleeping, present because `CONFIG_MUTEX_SPIN_ON_OWNER` is enabled in the reference build. `magic` and `dep_map` are debug-only fields compiled out here. The alternative definition at `include/linux/mutex_types.h:62`, selected when `CONFIG_PREEMPT_RT` is set, replaces the atomic owner with `struct rt_mutex_base` so that priority inheritance is available; that form is not active in the reference build.

Mutexes are initialized by `mutex_init()`, which calls `__mutex_init()` with a static `struct lock_class_key`. The public acquisition family is `mutex_lock()`, `mutex_lock_interruptible()`, `mutex_lock_killable()`, and `mutex_trylock()`. The first three differ only in the task state used while blocking; `mutex_trylock()` never sleeps. A mutex must be released by the task that acquired it, and `mutex_unlock()` contains a debug check for that invariant.

### 12.2.3 `struct rw_semaphore`

`struct rw_semaphore` has two definitions in `include/linux/rwsem.h`, mirroring the mutex split. The non-real-time form at `include/linux/rwsem.h:48` is active in the reference build:

```c
context_lock_struct(rw_semaphore) {
	atomic_long_t count;
	/*
	 * Write owner or one of the read owners as well flags regarding
	 * the current state of the rwsem. Can be used as a speculative
	 * check to see if the write owner is running on the cpu.
	 */
	atomic_long_t owner;
#ifdef CONFIG_RWSEM_SPIN_ON_OWNER
	struct optimistic_spin_queue osq; /* spinner MCS lock */
#endif
	raw_spinlock_t wait_lock;
	struct rwsem_waiter *first_waiter __guarded_by(&wait_lock);
#ifdef CONFIG_DEBUG_RWSEMS
	void *magic;
#endif
#ifdef CONFIG_DEBUG_LOCK_ALLOC
	struct lockdep_map	dep_map;
#endif
};
```

The `count` field packs several values into one atomic word. `RWSEM_UNLOCKED_VALUE` is zero. `RWSEM_WRITER_LOCKED` marks an active writer; the reader count occupies the upper bits, and a guard bit prevents overflow of the reader field. `owner` holds the writer task or, speculatively, one of the readers, together with flags describing the current state. The comment above the structure in the header explains the layout choice: the owner field is the most frequently touched word under contention, so it is kept adjacent to the OSQ that optimistic readers spin on. As with `struct mutex`, the waiter queue is headed by `first_waiter` under `wait_lock` rather than an embedded `wait_list`, and `rwsem_is_contended()` now tests `first_waiter != NULL`.

The reader/writer API is `down_read()`/`up_read()` and `down_write()`/`up_write()`, with `down_read_trylock()` and `down_write_trylock()` for non-blocking acquisition, and interruptible and killable variants that return an error instead of sleeping uninterruptibly. A writer may be downgraded to a reader with `downgrade_write()`, which is useful when a mutation is followed by a read-only phase: it lets waiting readers in without a full release and reacquire. The real-time definition at `include/linux/rwsem.h:153` uses `struct rwbase_rt` (`include/linux/rwbase_rt.h`) instead of a standalone `struct rt_mutex_base`, and is not active here.

### 12.2.4 `seqcount_t` and `seqlock_t`

A sequence counter is not a lock at all; it is a counter that readers sample before and after a critical section to detect whether a writer intervened. `seqcount_t` is a typedef for `struct seqcount` defined in `include/linux/seqlock_types.h:33`:

```c
typedef struct seqcount {
	unsigned sequence;
#ifdef CONFIG_DEBUG_LOCK_ALLOC
	struct lockdep_map dep_map;
#endif
} seqcount_t;
```

The `sequence` field is incremented at both the start and the end of a write section, so an odd value means a writer is active and an even value means the data is stable. A reader calls `read_seqcount_begin()` to sample the value and `read_seqcount_retry()` to check it again after copying the data. If the values differ, or if the first value was odd, the reader discards the copy and tries again.

The `dep_map` field is present only under `CONFIG_DEBUG_LOCK_ALLOC`. Because a bare `seqcount_t` does not serialize writers, the header offers tied variants: `seqcount_spinlock_t`, `seqcount_mutex_t`, and `seqcount_ww_mutex_t`, each embedding a `struct lock_class_key` and a lockdep map so lockdep can verify that the associated lock is held. The convenience type `seqlock_t` is defined at `include/linux/seqlock_types.h:84-91` as a `seqcount_spinlock_t` plus a `spinlock_t lock`. A writer takes the spinlock and calls `write_seqcount_begin()`; a reader uses the sequence-only protocol and never touches the spinlock.

The header is explicit about the restrictions: a tied sequence counter must be written under the associated lock, write sections must be short, and the protected data must not contain pointers that the writer can invalidate while a reader follows them. The timekeeper in [Chapter 11, Time and timers](11-time-and-timers.md) is the canonical example of a safe use: its protected data is a set of scalar fields and a clocksource pointer that is stable for the lifetime of the read.

### 12.2.5 `atomic_t`, `atomic64_t`, and `refcount_t`

The simplest shared integer is `atomic_t`, defined in `include/linux/types.h:188-190` as a structure with a single `int counter`. `atomic64_t` at `include/linux/types.h:197` holds a signed 64-bit `counter`. Both are typedefs over structures so that the compiler's type checking distinguishes atomic from ordinary operands.

The atomic API lives in `include/linux/atomic/atomic-instrumented.h`. The relaxed operations `atomic_read()`, `atomic_set()`, `atomic_add()`, `atomic_inc()`, and `atomic_dec()` guarantee only that the access itself is atomic; they do not order surrounding memory accesses. The acquire and release variants `atomic_read_acquire()` and `atomic_set_release()` add ordering. The read-modify-write operations `atomic_cmpxchg()` and `atomic_xchg()` map to the x86-64 `lock cmpxchg` and `xchg` instructions in `arch/x86/include/asm/cmpxchg.h`, which are fully ordered on x86-64.

`refcount_t`, defined in `include/linux/refcount_types.h`, is a separate type for reference counts. It differs from `atomic_t` in that it saturates instead of wrapping: incrementing a count that is already at zero warns and leaves it at zero, and decrementing to zero warns rather than wrapping to a huge positive value. `refcount_inc()`, `refcount_dec()`, and `refcount_dec_and_test()` are the common operations. Any object whose lifetime is managed by a reference count should use `refcount_t` rather than `atomic_t`, because the saturation behavior turns use-after-free bugs into detectable warnings.

### 12.2.6 `struct rcu_head`, `struct rcu_data`, `struct rcu_node`, and `struct rcu_state`

RCU's callback bookkeeping begins with `struct rcu_head`. In 7.4 this is not a distinct structure: `include/linux/types.h:258` defines `rcu_head` as an alias for `struct callback_head`, which has exactly two fields, `next` and `func`. A caller embeds a `struct rcu_head` in the object to be reclaimed and passes it to `call_rcu()` with a callback function.

Per-CPU state is held in `struct rcu_data`, defined at `kernel/rcu/tree.h:189`. Its fields fall into seven groups. The quiescent-state group holds `gp_seq`, `gp_seq_needed`, `cpu_no_qs`, `core_needs_qs`, `mynode`, the pointer to this CPU's leaf in the hierarchy, and `defer_qs_pending`, which records whether an irq-work or softirq request for scheduler attention is outstanding. The batch group holds `cblist`, a `struct rcu_segcblist` that partitions callbacks by the grace period they await, together with `n_cbs_invoked` and `blimit`, plus 7.4's `defer_head`, `defer_work`, `defer_lock`, and `defer_draining` fields that defer an NMI or re-entrant `call_rcu()` onto a lockless list and drain it later with irq work. The dynticks group holds `watching_snap`, `rcu_need_heavy_qs`, and `rcu_urgent_qs`, which track whether the CPU is in a quiescent state. The remaining groups cover barriers, callback offloading under `CONFIG_RCU_NOCB_CPU`, priority boosting, and stall diagnostics. `rcu_data` is a percpu variable, so `rcu_core()` obtains its pointer with `raw_cpu_ptr(&rcu_data)`.

`struct rcu_node`, defined at `kernel/rcu/tree.h:41`, is one node in the combining tree. Its `qsmask` has one bit per child node or, at the leaves, one bit per CPU; a bit is cleared when that child reports a quiescent state. `gp_seq` tracks the global grace-period sequence, `gp_seq_needed` records the furthest future grace period any CPU has requested, and `grplo`/`grphi` give the CPU range covered by the node. `parent` points upward. The `blkd_tasks` list and `gp_tasks` pointer handle tasks blocked inside an RCU read-side critical section when `CONFIG_PREEMPT_RCU` is in use. `level` records the node's depth, with the root at zero.

`struct rcu_state`, defined at `kernel/rcu/tree.h:362`, is the single global object. Its `node[]` array holds the entire hierarchy, and `level[]` contains pointers to each level. `gp_seq` is the current grace-period sequence number, guarded by the root node's lock. `gp_kthread` is the grace-period kernel thread, `gp_wq` is the wait queue it sleeps on, and `gp_flags` carries commands. `barrier_mutex`, `exp_mutex`, and `exp_wake_mutex` serialize barrier and expedited-grace-period operations. The `srs_next`, `srs_wait_tail`, and `srs_done_tail` fields at the end implement the `synchronize_rcu()` request list.

### 12.2.7 `struct optimistic_spin_queue` and `struct rcu_segcblist`

Two supporting structures deserve a closer look because they explain behavior that is otherwise surprising. `struct optimistic_spin_queue`, defined at `include/linux/osq_lock.h:10`, is an MCS-style lock used by the optimistic spinning paths of both mutexes and rwsems. It holds only an `atomic_t tail`, a packed value encoding the CPU number of the tail node, or `OSQ_UNLOCKED_VAL` when the queue is empty. A contender encodes its CPU number and exchanges it into `tail` with a compare-and-exchange, then spins on its own per-CPU `struct optimistic_spin_node` (`kernel/locking/osq_lock.c:15-19`, held in the per-CPU `osq_node`), whose `locked` flag the previous holder sets when it passes the lock along rather than writing a shared word. Because each spinner watches its own cache line, the OSQ avoids the cache-line storm that a naive spin on a single owner word would create. The implementation is in `kernel/locking/osq_lock.c`; the mutex and rwsem slow paths enter it only when the owner is observed to be running, and release it before sleeping.

`struct rcu_segcblist`, defined at `include/linux/rcu_segcblist.h:192`, is the per-CPU callback queue inside `struct rcu_data`. It is not a single FIFO: it is a linked list divided into segments by four pointers, so callbacks waiting for different grace periods are kept in separate regions. **Since 7.4:** The per-segment `gp_seq[]` array holds `struct rcu_gp_seq` values with separate `norm` and `exp` fields, so a callback can complete when either a normal or an expedited grace period finishes. `rcu_segcblist_enqueue()` appends a callback at the tail, `rcu_segcblist_advance()` moves callbacks forward as grace periods complete, and `rcu_segcblist_accelerate()` promotes a callback into a later segment when a new grace period is requested. This segmentation is what lets `rcu_core()` invoke only the callbacks whose grace period has elapsed, without scanning the entire queue. `rcu_segcblist_ready_cbs()` tests whether the ready segment is non-empty.

### 12.2.8 `struct percpu_ref` and reference lifetime

`struct percpu_ref`, defined at `include/linux/percpu-refcount.h:105`, is a reference count optimized for the case where most reference operations come from the local CPU. It holds a `struct percpu_ref_data *data` containing a `struct percpu_counter` for the fast path and an atomic `ref` for the slow path and for the zero transition. Readers call `percpu_ref_get()` and `percpu_ref_put()`, which update the local percpu counter; when the count crosses zero or the object is explicitly killed with `percpu_ref_kill()`, the counter is drained into the atomic value and the final transition is performed once. This makes a hot reference-counted object — a block device or a file-descriptor table, for example — scalable without giving up a reliable zero point. The percpu counter approach is described in section 12.3.11 and combines with RCU to support objects that are both reference-counted and looked up locklessly.

### 12.2.9 `struct lockdep_map` and `struct lock_class_key`

Lockdep's runtime state is attached to each lock through `struct lockdep_map`, defined at `include/linux/lockdep_types.h:186`. It holds a `struct lock_class_key *key`, a `class_cache[]` array of cached `struct lock_class` pointers, a `name`, and the `wait_type_outer`, `wait_type_inner`, and `lock_type` fields describing which contexts may use the lock. The per-instance link lives in `struct held_lock`, not in the map (`include/linux/lockdep_types.h:186-198`). The `wait_type_inner` and `wait_type_outer` fields come from `enum lockdep_wait_type` and are the machine-readable form of the context rules in section 12.1.1: `LD_WAIT_SPIN` for spinning locks, `LD_WAIT_SLEEP` for sleeping locks, `LD_WAIT_FREE` for wait-free mechanisms such as RCU.

`struct lock_class_key` is declared at `include/linux/lockdep_types.h:75`. A static key of this type is the identity of a lock class; all locks initialized with the same key are treated as the same class by the validator, which is how lockdep detects a single lock being acquired recursively with inconsistent nesting. The inclusion of `struct lockdep_map` in `spinlock_t`, `struct mutex`, `struct rw_semaphore`, and `seqcount_t` is conditional on `CONFIG_DEBUG_LOCK_ALLOC`, which is not set in the reference build; the fields are therefore absent from the compiled structures even though the source definitions show them.

## 12.3 Control flow through named functions

### 12.3.1 Spinlocks

The public `spin_lock()` family is defined in `include/linux/spinlock.h`. The basic form calls `raw_spin_lock()` with preemption disabled; the `spin_lock_irqsave()` macro at `include/linux/spinlock.h:386` additionally saves the interrupt state into a `flags` variable and disables local interrupts; `spin_lock_bh()` disables bottom halves. The `_irq` variants are for callers that know interrupts are already enabled, and `_irqsave` is the safe general form because it restores the previous state rather than blindly enabling interrupts.

The architecture-independent backend is `kernel/locking/spinlock.c`. The `noinline` wrappers `_raw_spin_lock()` at line 171, `_raw_spin_lock_irqsave()` at line 179, `_raw_spin_lock_irq()` at line 187, `_raw_spin_lock_irq_disable()` at line 195, and `_raw_spin_lock_bh()` at line 203 call the corresponding `__raw_spin_*()` inline functions from `include/linux/spinlock.h`. Those in turn disable preemption, call `do_raw_spin_lock()`, and invoke lockdep. On this x86-64 build, `do_raw_spin_lock()` reaches the `arch_spin_lock(l)` macro at `include/asm-generic/qspinlock.h:179`, which maps to `queued_spin_lock()` at line 108. That function first tries a single acquire compare-and-exchange on `val` to set the `locked` byte; when the lock is already held it calls `queued_spin_lock_slowpath()` at `kernel/locking/qspinlock.c:152`, where the contender publishes an MCS queue node through the `tail` word and spins on that node until the previous holder passes the lock along.

Two consequences follow from this queue design. First, because each waiter spins on its own node instead of a single shared word the owner writes, the cache lines carrying the waiters' state stay separate. Second, the design does not relax the rule that spinlocks are appropriate only for short critical sections and must never be held across a sleep or a call that might sleep, because a sleeping owner would leave the whole queue spinning with preemption disabled. `might_sleep()` in the mutex code and the preempt-count checks in the spinlock code are the two guards that make violations visible in a debug build.

### 12.3.2 Mutexes

The mutex fast path is `mutex_lock()`, a macro that expands to `mutex_lock_nested(lock, 0)`. In `kernel/locking/mutex.c:153`, `__mutex_trylock_fast()` attempts a single atomic compare-and-exchange on `owner`, replacing the unlocked value with the current task. If it succeeds, the mutex is acquired with one atomic operation and no wait queue touch. If it fails, `__mutex_lock_slowpath()` at line 1161 is called.

The slow path is `__mutex_lock_common()` at `kernel/locking/mutex.c:609`. It loops through several stages. First it retries `__mutex_trylock()`, because the owner may have released between the fast-path failure and entry. Then, under `CONFIG_MUTEX_SPIN_ON_OWNER`, it tries optimistic spinning: it acquires the OSQ and, while the owner is running on another CPU, spins rather than sleeping. This is profitable when the critical section is short and the owner is making progress. If the owner is not running, or the spin budget is exhausted, `__mutex_add_waiter()` links the task into the waiter chain headed by `first_waiter` under `wait_lock`, sets the waiter bit in `owner`, and puts the task to sleep with the state selected by the caller.

Wakeup is a handoff. `mutex_unlock()` clears the owner bits and, if the waiter bit was set, takes the waiter at `first_waiter` and transfers ownership directly to it before waking it. This avoids a thundering herd: only one waiter is made runnable, and it already owns the mutex when it resumes. The `mutex_lock_interruptible()` and `mutex_lock_killable()` variants use the same slow path with `TASK_INTERRUPTIBLE` or `TASK_KILLABLE`, returning `-EINTR` if a signal arrives before acquisition.

### 12.3.3 rwsem

The rwsem fast paths are inline in `include/linux/rwsem.h`. `__down_read_common()` at `kernel/locking/rwsem.c:1284` checks that no writer holds the lock by testing `RWSEM_WRITER_LOCKED` in `count`, then increments the reader count with an atomic add. `__down_write_common()` at line 1341 compares `count` against `RWSEM_UNLOCKED_VALUE` and, on success, sets `RWSEM_WRITER_LOCKED`. When either fast path fails, it calls `rwsem_down_read_slowpath()` at line 1017 or `rwsem_down_write_slowpath()` at line 1139.

The write slow path also uses optimistic spinning through the OSQ, because a writer blocked behind readers on a running CPU is often better served by spinning than by sleeping. Readers that cannot spin are queued on the chain headed by `first_waiter`, maintained under `wait_lock` by `__rwsem_del_waiter()` and `next_waiter()`. `up_read()` and `up_write()` decrement the appropriate portion of `count` and wake waiters through `__up_read()` at line 1379 and `__up_write()` at line 1403. The wake policy favors writers to avoid writer starvation: once a writer is waiting, new readers are queued rather than allowed to bypass it. `downgrade_write()` converts an active writer into a reader by clearing the writer bit and adding one to the reader count, then waking all waiting readers.

### 12.3.4 Seqlocks

A seqlock reader follows a three-step protocol. It calls `read_seqcount_begin()` to obtain the current `sequence`, reads the protected fields, and calls `read_seqcount_retry()` with the saved value. The retry macro compares the current sequence against the saved value and returns true if they differ or if the saved value was odd. A reader that gets true discards its copy and loops. No lock is taken, so readers never block a writer.

The writer side calls `write_seqcount_begin()` to increment `sequence` to an odd value, with a barrier that prevents the data writes from becoming visible before the counter changes. It then updates the fields and calls `write_seqcount_end()` to increment the counter to an even value, again with a barrier. The barriers are essential: without them, a reader could see the new data with the old sequence and accept a torn snapshot. `raw_write_seqcount_barrier()` is a lighter variant used when the writer only needs to prevent a particular reordering rather than delimit a full section.

The restriction on pointers follows from the retry model. If a writer frees an object that a reader has loaded, the reader's retry does not prevent the use-after-free: the reader may dereference the stale pointer before it rechecks the sequence. Seqlocks are therefore suitable for self-contained scalar data, such as a timekeeper's cycle and nanosecond bases, and unsuitable for structures with externally allocated members.

### 12.3.5 Lockless snapshots with a seqlatch

A variant of the sequence counter removes the retry loop entirely. `seqcount_latch_t`, defined at `include/linux/seqlock.h:610-612`, holds two copies of the protected data and a `seqcount_t`. A writer updates the inactive copy, uses `raw_write_seqcount_latch()` to flip the counter, and never modifies the copy that readers may currently be reading. A reader calls `raw_read_seqcount_latch()` to select the copy whose index matches the current even/odd value of the counter, then reads that copy without a retry. Because there are always two stable copies, a reader never sees a torn value and never has to loop.

The cost is that the writer must maintain two copies and the protected state must be convertible to a pair of values. The latch is used in hot paths where a retry loop would be unacceptable, such as the scheduler's runqueue clock accounting. It is another instance of the general pattern: synchronization can be moved from the reader to the writer by keeping more state. The seqlatch is not a general-purpose mechanism: the header comment (`include/linux/seqlock.h:600-607`) describes it as a variant for read paths, typically NMIs, that must safely interrupt a write-side critical section, and writers must follow its publish protocol exactly.

### 12.3.6 Reader/writer spinlocks and the real-time split

There is also a reader/writer spinlock, `rwlock_t`, declared in `include/linux/rwlock.h`. It allows multiple concurrent readers and one exclusive writer, and like `spinlock_t` it does not sleep. Its read and write acquisition macros are `read_lock()` and `write_lock()`, with the usual `irqsave` and `bh` variants. The implementation is architecture-specific on x86-64 because the queued rwlock must encode reader and writer state in a single word without losing either group of waiters.

The kernel generally prefers `struct rw_semaphore` over `rwlock_t`, and the reason is the real-time split. Under `CONFIG_PREEMPT_RT`, `spinlock_t` and `rwlock_t` both become preemptible priority-inheritance locks, while `raw_spinlock_t` remains a true spinning lock. That transformation is why the kernel distinguishes the two types even in a build where they behave identically: source code that might need to be correct under real-time must choose the right one. Since `CONFIG_PREEMPT_RT` is not set in the reference build, the distinction is invisible at runtime but visible in the type definitions at `include/linux/spinlock_types.h:17-30` and in the use of `struct raw_spinlock` for the low-level scheduler and interrupt paths.

### 12.3.7 Atomic read-modify-write and compare-and-exchange

The workhorse of lock-free code is the compare-and-exchange loop. A caller loads the current value, computes a new one, and calls `atomic_cmpxchg()` to store it only if the current value still matches what was loaded. If it does not, another CPU won the race and the caller retries. This pattern implements a fetch-add without a lock: `atomic_add_return()` is a single locked instruction on x86-64, but a more complex update — setting a flag while preserving other bits — is a compare-and-exchange loop. The 64-bit form `atomic64_cmpxchg()` is used for counters that exceed 32 bits, such as byte counts in block-layer statistics.

`atomic_dec_and_test()` is the common reference-count release primitive: it decrements and returns true if the result is zero. The pair with `atomic_inc()` gives a race-free lifetime protocol when the object is protected by RCU for lookup, because the final decrement cannot race with a new reference obtained from a pointer that is still published. `xchg()` is the unconditional exchange and is fully ordered; `atomic_xchg()` is its typed wrapper. On x86-64, all of these map to instructions with a `lock` prefix, which are serializing with respect to other memory accesses. This hardware fact is why the `smp_mb__before_atomic()` and `smp_mb__after_atomic()` barrier macros are empty here, but portable code must still include them because the kernel supports weaker architectures.

Atomic operations are not a general replacement for locks. A compare-and-exchange loop can starve under heavy contention, and a sequence of operations on several words cannot be made atomic by applying each word's operation atomically. The kernel's guidance is to use atomics for single-word counters and flags, and a lock when multiple fields must change together with a consistent rule.

### 12.3.8 Atomics and barriers

Atomic operations solve the lost-update problem for single words, but they say nothing about the ordering of *other* memory accesses around them. The memory barriers supply that ordering. On x86-64, `arch/x86/include/asm/barrier.h` defines the primitive barriers: `__mb()` is `mfence`, `__rmb()` is `lfence`, and `__wmb()` is `sfence`. The generic `barrier()` macro is a compiler barrier that prevents the compiler from reordering accesses across it without emitting any hardware instruction.

The SMP barriers are what kernel code normally uses. `smp_mb()` is a full memory barrier between CPUs; on x86-64 it is implemented as `lock addl $0,-4(%rsp)`, a locked read-modify-write that acts as a full fence. `smp_rmb()` and `smp_wmb()` are read and write barriers, both of which are compiler barriers on x86-64 because the architecture already orders loads against loads and stores against stores. `smp_load_acquire()` and `smp_store_release()` are the one-sided barriers: an acquire prevents later accesses from moving before the load, and a release prevents earlier accesses from moving after the store. The x86-64 definitions in `arch/x86/include/asm/barrier.h` use `barrier()` around a `READ_ONCE()` or `WRITE_ONCE()` because the architecture's TSO model already supplies the hardware ordering.

`READ_ONCE()` and `WRITE_ONCE()` themselves are worth distinguishing from barriers. They prevent the compiler from caching a value in a register or splitting a load into multiple accesses, but they emit ordinary load and store instructions. They are the minimum required for any variable that can be changed asynchronously, and they appear throughout the RCU and seqlock code. The `smp_mb__before_atomic()` and `smp_mb__after_atomic()` macros are no-ops on x86-64 because atomic read-modify-write instructions are already fully ordered there.

### 12.3.9 The RCU API family and context variants

The core RCU API has variants for each context. `rcu_read_lock_bh()` and `rcu_read_unlock_bh()` are used by network code where the relevant quiescent state is a bottom-half boundary rather than a task switch; inside such a section, `rcu_dereference_bh()` is the matching accessor. `rcu_read_lock_sched()` and `rcu_read_unlock_sched()` are used where the quiescent state is a context switch or an idle transition, with `rcu_dereference_sched()` as the accessor. All of these nest, and lockdep checks that the accessor matches the enclosing section through `rcu_read_lock_held()` and its variants. Choosing the wrong pair is a real bug: a pointer obtained with `rcu_dereference()` inside a `rcu_read_lock()` section may still be valid, but the grace period that `synchronize_rcu()` waits for is defined over a different set of quiescent states than the one the caller needs.

For objects whose lifetime is tied to task execution rather than to CPU quiescent states, there are `synchronize_rcu_tasks()` and `call_rcu_tasks()`. These wait until every task that was executing in userspace has been scheduled, which is a much stronger condition and correspondingly slower. They are used by code patching and tracing, where the object being freed might be an instruction sequence that a task is currently executing. The ordinary RCU grace period is not sufficient for that case because a preempted task can resume executing old code without ever passing through a normal RCU quiescent state that the patcher observes. The tracing consumer in [Chapter 28, Tracing and observability](28-tracing-and-observability.md) is the reason this variant exists; this chapter names it but does not describe the tracing machinery.

Reclamation helpers are also part of the family. `kfree_rcu()` and `kvfree_rcu()` embed a `struct rcu_head` in the allocation and register a built-in callback that frees the memory after the grace period, avoiding a separate callback function for the common case. These are the idiomatic way to free a small RCU-protected object and are used heavily in the object caches described in [Chapter 14, Slab and object allocators](14-slab-and-object-allocators.md).

### 12.3.10 The kernel memory model

The Linux kernel memory model is the set of rules that determine which values a CPU may observe. It is documented in `Documentation/memory-barriers.txt` and is deliberately stronger than C11 in some places and weaker in others. The model is expressed in terms of **ACQUIRE** and **RELEASE** operations rather than in terms of individual fence instructions. An ACQUIRE operation guarantees that memory operations appearing after it in program order are not observed before it; a RELEASE operation guarantees that operations before it are not observed after it. A RELEASE on one variable paired with an ACQUIRE on the same variable establishes a happens-before relationship: everything the writer did before the release is visible to the reader after the acquire.

This pairing is the reason `smp_store_release()` and `smp_load_acquire()` are the preferred primitives for publishing data. A writer fills a structure, publishes a pointer with `smp_store_release()`, and a reader loads the pointer with `smp_load_acquire()`; the reader is then guaranteed to see the fully initialized structure. Using a plain `WRITE_ONCE()` and `READ_ONCE()` would be sufficient on x86-64 but not on weaker architectures, and the kernel's portable idiom is the acquire/release pair.

The model also defines **consumes**, a weaker form of dependency ordering, and **RCU's graceful guarantee**, which is discussed in section 12.3.12. `Documentation/memory-barriers.txt` is the authoritative source for the detailed rules, including the interaction with interrupts, the effects of `barrier()`, and the distinction between compiler and CPU reordering. This chapter states only the contract that kernel programmers rely on; the document is the specification.

DMA adds a separate concern. Devices are not CPUs and do not participate in the cache-coherence protocol in the same way. `dma_rmb()` and `dma_wmb()` are the device-facing barriers, and their x86-64 definitions are compiler barriers because the platform's I/O coherence handles the hardware ordering. Drivers must use these rather than the SMP barriers when ordering descriptor writes against device reads.

### 12.3.11 percpu

The cheapest synchronization is no sharing at all. A percpu variable has one instance per CPU, so a context running on a given CPU accesses only its own copy and needs no lock. Static declarations use `DEFINE_PER_CPU()` from `include/linux/percpu-defs.h:108`, with variants such as `DEFINE_PER_CPU_READ_MOSTLY()` for data that is written rarely. The type qualifier `__percpu` marks a pointer as referring to this address space rather than a normal address.

Access goes through `this_cpu_ptr()` for a pointer to the local instance and `this_cpu_read()`, `this_cpu_write()`, and `this_cpu_inc()` for direct operations. On x86-64 the percpu base is held in the `fs` or `gs` segment register, so a percpu access is a single segment-relative instruction rather than a table lookup. `get_cpu_ptr()` disables preemption before returning the pointer, which is required if the caller might be migrated to another CPU between obtaining the pointer and using it; `put_cpu_ptr()` re-enables preemption. `raw_cpu_ptr()` skips the preemption check and is used only where the caller has already established that migration cannot occur, as in `rcu_core()`.

Dynamic percpu allocation uses `alloc_percpu()` and `free_percpu()` from `include/linux/percpu.h`. The cost is that each CPU gets a separate cache line, so percpu data trades memory for contention-free access. It is the natural representation for statistics, for `struct rcu_data`, and for any counter that is incremented frequently but read approximately.

### 12.3.12 RCU: publish, subscribe, and reclaim

Read-copy-update solves a different problem from a lock. When readers vastly outnumber writers and the data is predominantly read-only, excluding readers is wasteful. RCU lets readers run concurrently with a writer and gives the writer a way to know when all readers that could have seen an old version have finished. The mechanism has three parts.

**Publish.** A writer allocates a new version, initializes it off to the side, and publishes it with `rcu_assign_pointer()`. That macro is a release barrier followed by a store, so any CPU that sees the new pointer also sees the initialized contents.

**Subscribe.** A reader wraps its access in `rcu_read_lock()` and `rcu_read_unlock()`. The inline `rcu_read_lock()` at `include/linux/rcupdate.h:844` calls `__rcu_read_lock()` to enter the critical section and adds lockdep annotations. Inside the section, the reader obtains the pointer with `rcu_dereference()`, which is an acquire-style load. The critical section must not sleep in the reference build: `CONFIG_PREEMPT_RCU` is not set there, so readers are non-preemptible and an explicit sleep would be illegal. Nesting is allowed.

**Reclaim.** When the writer replaces the pointer, it cannot immediately free the old version, because a reader may still hold a pointer to it. It waits for a **grace period** — a span of time during which every CPU that was in an RCU read-side critical section has passed through a quiescent state. Once the grace period completes, no reader can still hold a reference obtained from the old pointer, and the old version can be freed. The blocking form is `synchronize_rcu()` at `include/linux/rcupdate.h:53`; the asynchronous form is `call_rcu()` at `include/linux/rcupdate.h:51`, which registers a callback on `struct rcu_head` and returns immediately.

The two forms have different uses. `synchronize_rcu()` is simple and is used in teardown paths where the caller can sleep. `call_rcu()` is used in high-rate paths such as memory reclaim and object caches, where waiting for each grace period would be too slow; its callbacks are batched and invoked in `rcu_do_batch()`.

### 12.3.13 An RCU grace period, end to end

The second required diagram traces a normal grace period from a writer's call to `synchronize_rcu()` through the read-side critical sections on several CPUs to the invocation of a callback. It uses the real function names from `kernel/rcu/tree.c`.

```mermaid
sequenceDiagram
    participant W as Writer task
    participant S as synchronize_rcu() / srs list
    participant G as rcu_gp_kthread()
    participant C0 as CPU 0 (rcu_data / rcu_node)
    participant C1 as CPU 1 (rcu_data / rcu_node)
    participant K as rcu_core() softirq

    W->>S: synchronize_rcu() enqueues on srs_next
    S->>G: wake via gp_wq / rcu_gp_kthread_wake()
    G->>G: rcu_gp_init(): gp_seq++, set qsmask bits
    Note over G,C1: Grace period in progress, each CPU must report a quiescent state
    C0->>C0: rcu_read_lock() ... rcu_read_unlock()
    C0->>K: rcu_check_quiescent_state() observes QS
    K->>G: rcu_report_qs_rdp() -> rcu_report_qs_rnp() clears CPU 0 bit
    C1->>C1: rcu_read_lock() ... still inside critical section
    C1->>C1: context switch / RCU quiescent state
    C1->>K: rcu_check_quiescent_state() observes QS
    K->>G: rcu_report_qs_rnp() clears CPU 1 bit, root qsmask now zero
    G->>G: rcu_gp_fqs_loop() ends, rcu_gp_cleanup() advances gp_seq
    G->>S: complete srs_wait_tail, wake waiting synchronize_rcu() callers
    S-->>W: synchronize_rcu() returns
    Note over K: Later: rcu_do_batch() invokes callbacks whose grace period has elapsed
    K->>K: rcu_do_batch() -> callback frees old object
```

The sequence shows why the grace period is not a fixed delay. Its length is determined by the slowest CPU to report a quiescent state, and the state is propagated up the `struct rcu_node` tree one level at a time. `rcu_report_qs_rdp()` at `kernel/rcu/tree.c:2476` records the quiescent state for a CPU, `rcu_report_qs_rnp()` at line 2372 clears the corresponding bit in a node and propagates upward if the node's mask becomes zero, and `rcu_report_qs_rsp()` at line 2348 handles the root. The grace-period kthread at line 2304 runs the three phases — start, quiescent-state forcing, and cleanup — in a loop.

### 12.3.14 RCU implementation details

The tree hierarchy exists to avoid a single global lock on a large machine. With `CONFIG_TREE_RCU` enabled, CPUs are grouped into leaves of `struct rcu_node`, and leaves into higher levels. A quiescent state is first recorded locally in `struct rcu_data`, then folded into the leaf's `qsmask`, then propagated upward. Only the root requires global synchronization. The configuration is `default y if SMP` at `kernel/rcu/Kconfig:8`, and `CONFIG_SMP=y` in the reference build, so the tree implementation is active.

`rcu_core()` at `kernel/rcu/tree.c:2868` is the per-CPU softirq entry point. It obtains `rdp = raw_cpu_ptr(&rcu_data)`, calls `rcu_check_quiescent_state()` at line 2531 to report any quiescent state the CPU has passed through, accelerates callbacks into the appropriate segments of `cblist`, and invokes ready callbacks with `rcu_do_batch()` at line 2573. `rcu_do_batch()` is time-limited: it checks elapsed time with `rcu_do_batch_check_time()` and stops after a budget so that callback storms cannot monopolize a CPU. If callbacks remain, `rcu_core()` re-arms the softirq with `invoke_rcu_core()`.

The grace-period kthread `rcu_gp_kthread()` at line 2304 performs three phases. In `rcu_gp_init()` it advances `gp_seq` and initializes `qsmask` from `qsmaskinit` at every node. In `rcu_gp_fqs_loop()` it waits for quiescent states and periodically forces them with `rcu_force_quiescent_state()` at line 2824 when a grace period is slow. In `rcu_gp_cleanup()` it detects completion and wakes the waiters. `synchronize_rcu_expedited()` provides a lower-latency variant that sends IPIs to prompt quiescent states, at the cost of interrupt overhead.

Callback offloading is controlled by `CONFIG_RCU_NOCB_CPU`, defined at `kernel/rcu/Kconfig:279` with `default n` at line 283. When enabled, it moves callback invocation off the CPUs that registered them to dedicated kthreads, reducing jitter for latency-sensitive workloads. The `nocb_*` fields in `struct rcu_data` are compiled out of the reference build. `rcu_barrier()` waits until all callbacks queued before its call have been invoked, which is the teardown primitive used by module unload paths.

### 12.3.15 RCU stall warnings and expedited grace periods

A grace period is supposed to last a few milliseconds, but a bug can leave a CPU in a read-side critical section indefinitely, or a task can be preempted while holding an RCU read lock in a preemptible build. The stall-warning machinery detects this. `rcu_check_gp_start_stall()` is called from `rcu_core()` with the timeout from `rcu_jiffies_till_stall_check()`. If a grace period exceeds the timeout, the kernel prints a stall warning that lists the CPUs that have not reported, their `struct rcu_data` fields, and the scheduling-clock activity recorded in `rcu_snap_record`. The warning is a diagnostic, not a recovery mechanism: it identifies the CPU that owes a quiescent state so the responsible code can be found. The implementation is split between `kernel/rcu/tree_stall.h` and `kernel/rcu/tree.c`.

When a normal grace period is too slow, `synchronize_rcu_expedited()` requests an expedited grace period. Instead of waiting passively, it sends IPIs to the CPUs that owe quiescent states, asking them to check in immediately. `rcu_force_quiescent_state()` at `kernel/rcu/tree.c:2824` is the normal-grace-period equivalent that nudges lagging CPUs without the full IPI burst. The expedited path uses the `expmask`, `expmaskinit`, and `exp_wq` fields of `struct rcu_node` and serializes itself with `exp_mutex` in `struct rcu_state`. It is deliberately not the default: the IPIs disturb the workload, so `synchronize_rcu()` remains the ordinary choice and the expedited form is reserved for latency-sensitive teardown. The polled API — `get_state_synchronize_rcu()`, `start_poll_synchronize_rcu()`, and `poll_state_synchronize_rcu()` — offers a third option: it lets a caller start a grace period and later check whether it has completed without blocking, which is useful for asynchronous reclamation state machines.

**Since 7.4:** The kernel also carries a deliberately non-production RCU flavor for validating textbook descriptions of preemptible RCU. `CONFIG_TRIVIAL_PREEMPT_RCU` at `kernel/rcu/Kconfig.debug:231-240` is `bool "Textbook trivial preemptible RCU in rcutorture"`, `depends on RCU_EXPERT && RCU_TORTURE_TEST`, `default n`, and explicitly states that its sole purpose is to validate code used in books, papers, and presentations. When enabled, `rcu_torture_read_lock_trivial_preempt()` at `kernel/rcu/rcutorture.c:1145` increments `t->rcu_trivial_preempt_nesting` in `struct task_struct` (`include/linux/sched.h:974`) with `WRITE_ONCE` and a full `smp_mb()`, and `rcu_torture_read_unlock_trivial_preempt()` at `:1154` decrements it with `smp_store_release()`. `trivial_preempt_ops` at `:1161-1173` registers these as the `"trivial-preempt"` torture flavor with `synchronize_rcu_trivial_preempt()` as both `.sync` and `.exp_sync`; `rcu_sync_torture_init_trivial_preempt()` at `:1136` resets `onoff_interval` and `shuffle_interval` to zero because CPU hotplug or shuffling breaks this simple implementation. The grace-period wait in `kernel/rcu/update.c:544` takes `rcu_read_lock()` to protect `tasklist_lock`, walks every process and thread with `for_each_process_thread()`, skips `current`, and spins on `smp_load_acquire(&t->rcu_trivial_preempt_nesting)` until each other task leaves its read-side critical section. Because the wait scans all tasks and has no combining tree or batching, the Kconfig help warns of RCU CPU stall warnings with many tasks or long preemption; `CONFIG_RCU_EXPERT` is not set in the reference build, so this flavor is compiled out.

### 12.3.16 SRCU: sleepable read-side critical sections

Normal RCU read-side critical sections may not sleep in the reference build, because `CONFIG_PREEMPT_RCU` is not set. Some subsystems need RCU-style protection around code that can sleep — for example, a notifier call chain that takes a mutex. Sleepable RCU, or SRCU, provides this. `struct srcu_struct`, defined at `include/linux/srcutree.h:110`, holds a per-CPU `srcu_ctr` pointer for the read-side counters, a per-CPU `srcu_data` array, a `srcu_reader_flavor` byte, and a pointer to `struct srcu_usage`, which carries the update-side `srcu_node` combining tree. In 7.4 the update-side locks in `srcu_data`, `srcu_node`, and `srcu_usage` are `raw_spinlock_t`, and `srcu_usage` carries an `irq_work` field for invoking callbacks from interrupt context. Readers call `srcu_read_lock()` and `srcu_read_unlock()`, which return and consume an index into the counter array. The dual counters allow SRCU to track two overlapping grace periods, so a new reader can enter while the previous epoch's grace period is still completing.

The writer calls `synchronize_srcu()`, which waits until every reader that was active at the time of the call has exited, regardless of which CPU it ran on or whether it slept. The asynchronous form is `call_srcu()`. The cost is that SRCU read-side operations are more expensive than ordinary RCU: they involve a per-CPU counter increment and decrement rather than a single preempt-disable. SRCU is therefore used only where sleeping readers are genuinely required, and its implementation lives in `kernel/rcu/srcutree.c`, separate from the tree RCU described in section 12.3.14. The choice between RCU and SRCU is part of the lock-choice decision tree in section 12.1.2: if the protected code can sleep, plain RCU is not an option.

### 12.3.17 Futexes: the user/kernel boundary

The mutexes and spinlocks described so far are kernel-internal. Userspace has its own locking through the `futex` family of syscalls, and the kernel's side is worth mentioning because it is a deliberate hybrid. A userspace mutex is a word in shared memory. The fast path — an atomic compare-and-exchange in userspace — takes no syscall at all. Only when contention is detected does the program call `futex()` to sleep or wake, and the kernel then uses a `struct futex_hash_bucket` and a `struct futex_q` to queue the waiter. The kernel does not own the mutex word; it only provides a wait queue keyed by the address.

The reason this matters here is that it explains the boundary of this chapter's ownership. The futex wait and wake paths use RCU and hash-bucket spinlocks internally, but the locking protocol itself lives in userspace and is owned by the C library and runtime. The syscall dispatch and the task state transitions are described in [Chapter 06, System calls and entry](06-system-calls-and-entry.md) and [Chapter 05, Scheduling](05-scheduling.md). This chapter stops at the observation that the kernel's futex implementation is a user of the primitives described above, not a new primitive of its own. Robust futexes, which recover a lock whose owner died, record the owner-died condition in the userspace futex word; the kernel mutex described in section 12.2.2 knows nothing of it, and the futex code is the one place where the two layers meet directly.

### 12.3.18 Lockless patterns

RCU and seqlocks are the two principal lockless patterns, but they are not the only ones. A **percpu counter** avoids sharing entirely by keeping one counter per CPU and summing on read; this is the pattern behind the statistics in `struct rcu_data`. A **reference count** uses `refcount_t` atomics to manage lifetime without a lock, at the cost of saturating rather than wrapping on misuse. A **publish/subscribe pair** uses `smp_store_release()` and `smp_load_acquire()` to hand a fully initialized object between CPUs without a mutex.

All of these patterns share a discipline: the data must have a clear ownership rule, the ordering must be explicit, and the failure mode must be detectable. RCU's rule is that a pointer obtained inside a read-side critical section is valid only until `rcu_read_unlock()`. A seqlock's rule is that a copy is valid only if the sequence is unchanged at the end. A percpu counter's rule is that a value is approximate unless preemption is disabled for the whole update. Violating these rules produces bugs that are far harder to diagnose than a deadlock, which is why lockdep annotations and the `Documentation/` files are part of the mechanism rather than optional documentation.

### 12.3.19 Lockdep

Lockdep is a runtime validator that checks locking rules rather than just detecting deadlocks after they happen. It records, for each lock class, the contexts in which the lock has been acquired and the other locks held at the time. If a new acquisition pattern could participate in a circular wait, it reports the full chain before the deadlock occurs. It also checks context rules: acquiring a sleeping lock in interrupt context, or a spinning lock while holding a sleeping lock, is reported immediately.

`lockdep_assert_held()` and `lockdep_assert_in_rcu_read_lock()` are the assertion macros used to state preconditions in code. The latter is defined at `include/linux/rcupdate.h:419` and warns when code that requires RCU protection is called outside a read-side critical section. The underlying `struct lockdep_map` is embedded in each lock type under `CONFIG_DEBUG_LOCK_ALLOC`, and lock classes are registered with `lockdep_register_key()` and `struct lock_class_key`.

Lockdep is enabled by `CONFIG_PROVE_LOCKING`, which has `default n` and selects `CONFIG_DEBUG_SPINLOCK`, `CONFIG_DEBUG_MUTEXES`, `CONFIG_DEBUG_RWSEMS`, and `CONFIG_DEBUG_LOCK_ALLOC`. None of these appear in the reference defconfig, so lockdep is **not set** in the reference build and the `dep_map` fields are compiled out. The design of `enum lockdep_wait_type` in `include/linux/lockdep_types.h` — with `LD_WAIT_SPIN`, `LD_WAIT_CONFIG`, and `LD_WAIT_SLEEP` — is what lets the validator reason about the context rules in section 12.1.1 even though a given build may compile the annotations away.

### 12.3.20 A note on debug annotations and build variants

Many of the structures described in this chapter contain fields that are compiled out of the reference build. The `dep_map` fields in `spinlock_t`, `struct mutex`, `struct rw_semaphore`, and `seqcount_t` are present only with `CONFIG_DEBUG_LOCK_ALLOC`; the `magic` field of `struct mutex` requires `CONFIG_DEBUG_MUTEXES`; and the `osq` field requires optimistic spinning. A reader of the source who assumes every field is present in every build will misread both the size of the structures and the code paths that access them. The convention is that debug fields are placed near the end of a structure and guarded by `#ifdef`, so the production layout is compact and the debug layout carries bookkeeping.

The real-time variants are the other major build split. With `CONFIG_PREEMPT_RT` absent, `spinlock_t` maps to `struct raw_spinlock` and `struct mutex` uses its atomic-owner form. With it present, both become priority-inheritance locks, and the low-level paths that cannot sleep must use `raw_spinlock_t` explicitly. This chapter describes the non-real-time behavior because that is the reference build, but the type definitions in `include/linux/spinlock_types.h` and `include/linux/mutex_types.h` are written so that the same source compiles under both. Section 12.5 gives the exact states for every symbol involved.

## 12.4 Interactions with other subsystems

### 12.4.1 What this chapter consumes

The interrupt-context constraints come from [Chapter 10, Interrupts and exceptions](10-interrupts-and-exceptions.md). The `spin_lock_irqsave()` variant exists because hardirq handlers can preempt task context, and the `spin_lock_bh()` variant exists because softirqs run at interrupt return. The `irq_exit_rcu()` path described there is also where RCU's quiescent-state accounting is notified of interrupt entry and exit. This chapter does not re-derive those paths; it states the locking rules they impose.

The timer and jiffies context comes from [Chapter 11, Time and timers](11-time-and-timers.md). The grace-period kthread sleeps on `gp_wq` and uses jiffies for stall detection, and `rcu_do_batch()` uses a time budget measured against the scheduling clock. The timekeeper's `struct tk_read_base` read path is the worked example of a seqlock that this chapter's memory-model rules make valid.

### 12.4.2 What this chapter produces

The canonical definitions produced here are used throughout the book. `rcu_read_lock()`, `synchronize_rcu()`, `call_rcu()`, and the resource-management rule "a pointer obtained under `rcu_read_lock()` is valid until `rcu_read_unlock()`" are the contract that [Chapter 15, Process address space](15-process-address-space.md) uses for page-table and VMA lifetime, that [Chapter 19, Page cache and writeback](19-page-cache-and-writeback.md) uses for block-I/O completion objects, and that [Chapter 28, Tracing and observability](28-tracing-and-observability.md) uses for probe subscription lists.

The memory-model rules for `READ_ONCE()`, `smp_load_acquire()`, and `smp_store_release()` are likewise owned here. The lockless timekeeper read in [Chapter 11, Time and timers](11-time-and-timers.md), the sequence-count reads of address-space fields in [Chapter 15, Process address space](15-process-address-space.md), and the lockless ring buffers described in [Chapter 28, Tracing and observability](28-tracing-and-observability.md) all depend on the acquire/release pairing defined in section 12.3.10.

### 12.4.3 Boundaries that are easy to cross by mistake

Three boundaries are worth stating explicitly. First, this chapter does not describe the scheduler's wait-queue and wakeup implementation, even though mutex and rwsem slow paths call it; that is [Chapter 05, Scheduling](05-scheduling.md). Second, it does not describe syscall or signal entry, even though those paths are heavy RCU users; those are [Chapter 06, System calls and entry](06-system-calls-and-entry.md) and [Chapter 07, Signals](07-signals.md). Third, it does not describe address-space, block-I/O, or tracing internals; those are [Chapter 15, Process address space](15-process-address-space.md), [Chapter 19, Page cache and writeback](19-page-cache-and-writeback.md), and [Chapter 28, Tracing and observability](28-tracing-and-observability.md).

A fourth boundary is internal. The memory model described here is the kernel's contract for ordinary kernel code. The x86-64 implementation of the barriers is described only where it clarifies the contract; the architecture-specific details of segment-relative percpu access and the queued-spinlock instruction sequence are named but not derived. This book is x86-64 only, and the source anchors reflect that.

### 12.4.4 A worked example: freeing a network-style object

Consider an object that is looked up frequently and deleted rarely. The lookup path does `rcu_read_lock()`, obtains a pointer with `rcu_dereference()`, uses the object, and calls `rcu_read_unlock()`. The delete path unlinks the object with `rcu_assign_pointer()` to replace it, then calls `call_rcu()` with a callback that frees the memory. Between the unlink and the callback, a reader that started before the unlink may still be using the old object; the grace period guarantees that the callback waits until that reader has called `rcu_read_unlock()`. No reader ever takes a lock, and the writer never waits for a specific reader — it waits for a global quiescent condition. If the delete path instead called `synchronize_rcu()`, it would block until the same condition was met and then free the object inline.

## 12.5 Configuration labels

The reference build is `arch/x86/configs/x86_64_defconfig`. A symbol absent from that file may still be enabled by a `default y` statement or a `select` in Kconfig; the state below describes the resulting reference build.

| Symbol | Definition and default state | State in reference build | Where it matters here |
| --- | --- | --- | --- |
| `CONFIG_SMP` | `bool` in `init/Kconfig`, `=y` explicit at `arch/x86/configs/x86_64_defconfig:31` | `=y` explicit | Enables the tree RCU implementation and optimistic spinning |
| `CONFIG_PREEMPT_VOLUNTARY` | `bool` in `kernel/Kconfig.preempt`, `=y` explicit at `arch/x86/configs/x86_64_defconfig:7` | `=y` explicit | The selected preemption model; it does not enable preemptible RCU |
| `CONFIG_PREEMPT_RT` | `bool "Fully Preemptible Kernel (Real-Time)"` at `kernel/Kconfig.preempt:92`, depends on `EXPERT`, `ARCH_SUPPORTS_RT`, and `!COMPILE_TEST` | **Not set** — absent from `arch/x86/configs/x86_64_defconfig` | `spinlock_t` and mutexes use their non-real-time forms |
| `CONFIG_TREE_RCU` | `bool` at `kernel/rcu/Kconfig:8`, `default y if SMP` | Enabled by that default because `CONFIG_SMP=y`; absent as an explicit defconfig line | The combining-tree RCU implementation in `kernel/rcu/tree.c` |
| `CONFIG_PREEMPT_RCU` | `bool` at `kernel/rcu/Kconfig:19`, `default y if (PREEMPT || PREEMPT_RT || PREEMPT_DYNAMIC)` | **Not set** — none of those conditions holds; `CONFIG_PREEMPT_VOLUNTARY=y` is not `PREEMPT` | Read-side critical sections are non-preemptible; blocked-task tracking is compiled out |
| `CONFIG_RCU_EXPERT` | `bool "Make expert-level adjustments to RCU configuration"` at `kernel/rcu/Kconfig:41`, `default n` | **Not set** — absent from `arch/x86/configs/x86_64_defconfig` | Locks out the detailed RCU tuning options |
| `CONFIG_TRIVIAL_PREEMPT_RCU` | `bool "Textbook trivial preemptible RCU in rcutorture"` at `kernel/rcu/Kconfig.debug:231-240`, `depends on RCU_EXPERT && RCU_TORTURE_TEST`, `default n` | **Not set** — absent from the defconfig and blocked by `CONFIG_RCU_EXPERT=n` | Compiles `synchronize_rcu_trivial_preempt()` and the `"trivial-preempt"` rcutorture flavor |
| `CONFIG_RCU_NOCB_CPU` | `bool "Offload RCU callback processing from boot-selected CPUs"` at `kernel/rcu/Kconfig:279`, `default n` at line 283, depends on `TREE_RCU` and `RCU_EXPERT || NO_HZ_FULL` | **Not set** — absent from the defconfig, and neither expert RCU tuning nor full dynticks is enabled | The `nocb_*` fields in the per-CPU RCU data are compiled out |
| `CONFIG_MUTEX_SPIN_ON_OWNER` | `def_bool y` at `kernel/Kconfig.locks:227`, depends on `SMP && ARCH_SUPPORTS_ATOMIC_RMW` | Enabled by the default on x86-64; absent as an explicit defconfig line | The `osq` field in mutexes and optimistic spinning on the owner |
| `CONFIG_RWSEM_SPIN_ON_OWNER` | `def_bool y` at `kernel/Kconfig.locks:231`, depends on `SMP && ARCH_SUPPORTS_ATOMIC_RMW` | Enabled by the default on x86-64; absent as an explicit defconfig line | The `osq` field in rwsems and the write slow path |
| `CONFIG_PROVE_LOCKING` | `bool "Lock debugging: prove locking correctness"` at `lib/Kconfig.debug:1438`, `default n` at line 1450 | **Not set** — absent from the defconfig | Lockdep is disabled in the reference build |
| `CONFIG_DEBUG_LOCK_ALLOC` | `bool "Lock debugging: detect incorrect freeing of live locks"` at `lib/Kconfig.debug:1565`, selected by `PROVE_LOCKING` | **Not set** — absent from the defconfig and not selected | The `dep_map` fields in all lock types are compiled out |
| `CONFIG_DEBUG_MUTEXES` | `bool "Mutex debugging: basic checks"` at `lib/Kconfig.debug:1533`, depends on `DEBUG_KERNEL && !PREEMPT_RT` | **Not set** — absent from the defconfig | The `magic` field of a mutex is compiled out |
| `CONFIG_DEBUG_SPINLOCK` | `bool "Spinlock and rw-lock debugging: basic checks"` at `lib/Kconfig.debug:1523`, no explicit default line, depends on `DEBUG_KERNEL` | **Not set** — absent from `arch/x86/configs/x86_64_defconfig`; implicit `n` | The `magic` and `owner_cpu`/`owner` debug fields in a raw spinlock are compiled out |
| `CONFIG_DEBUG_RWSEMS` | `bool "RW Semaphore debugging: basic checks"` at `lib/Kconfig.debug:1558`, no explicit default line, depends on `DEBUG_KERNEL && !PREEMPT_RT` | **Not set** — absent from `arch/x86/configs/x86_64_defconfig`; implicit `n` | The `magic` field of an rwsem is compiled out |

Two distinctions are easy to get wrong. `CONFIG_TREE_RCU` is enabled even though it has no defconfig line, because its Kconfig default is `y` when `CONFIG_SMP` is set. `CONFIG_PREEMPT_RCU` is not enabled, because `CONFIG_PREEMPT_VOLUNTARY=y` does not satisfy the `PREEMPT` condition in its default expression; that is why the reference build has non-preemptible read-side critical sections. Likewise, optimistic spinning is enabled through `def_bool y` entries in `kernel/Kconfig.locks` rather than through defconfig lines.

There is no `CONFIG_RCU` symbol in this tree. The implemented RCU flavors are selected by `CONFIG_TREE_RCU`, `CONFIG_PREEMPT_RCU`, and `CONFIG_TINY_RCU` in `kernel/rcu/Kconfig`. There is also no `CONFIG_SPINLOCK` symbol; spinlocks are always built, and the configuration choices affect their debug fields and their real-time mapping, not their existence.

## 12.6 Further reading

These documents are part of the kernel source tree and describe adjacent contracts. They are starting points rather than substitutes for the source files cited above; the code remains authoritative where a document lags a change.

- `Documentation/memory-barriers.txt` — the authoritative statement of the Linux kernel memory model, including ACQUIRE and RELEASE semantics, the effects of barriers, and the RCU ordering guarantees.
- `Documentation/locking/locktypes.rst` — the taxonomy of kernel lock types, their context rules, and the distinction between spinning and sleeping primitives.
- `Documentation/locking/spinlocks.rst` — when to use which spinlock variant, the interrupt-disabling rules, and the reader/writer spinlock forms.
- `Documentation/locking/mutex-design.rst` — the design of `struct mutex`, the owner word, optimistic spinning, and the handoff wakeup.
- `Documentation/locking/seqlock.rst` — the sequence-counter protocol, the tied variants, and the restrictions on protected data.
- `Documentation/locking/lockdep-design.rst` — how lockdep models lock classes, nesting, and context rules, and how to interpret its reports.
- `Documentation/RCU/whatisRCU.rst` — the conceptual introduction to publish/subscribe, grace periods, and the RCU API family.
- `Documentation/RCU/listRCU.rst` — the recipe for converting a linked list to RCU protection, including the delete and traversal patterns.

For the lock-free reader, the most useful experiment is to read one lockless path in full — the timekeeper read in `kernel/time/timekeeping.c` is a good choice — and to identify, for each field it touches, which of the three guarantees applies: percpu ownership, RCU grace-period protection, or a seqlock retry. That exercise makes the abstract rules concrete faster than reading the memory-model document from end to end.

A final orientation note for readers moving between the source and this chapter. The synchronization code is spread across several trees that are worth reading in this order: `include/linux/spinlock_types.h` and `kernel/locking/spinlock.c` for the spinning primitives; `kernel/locking/mutex.c` for the mutex fast and slow paths; `kernel/locking/rwsem.c` for reader/writer semantics; `include/linux/seqlock.h` for the sequence-counter protocol; `include/linux/rcupdate.h` for the RCU API; and `kernel/rcu/tree.h` and `kernel/rcu/tree.c` for the tree implementation. The architecture-specific barrier definitions in `arch/x86/include/asm/barrier.h` and the atomic implementations in `arch/x86/include/asm/cmpxchg.h` can be read last, once the portable contracts they satisfy are clear.
