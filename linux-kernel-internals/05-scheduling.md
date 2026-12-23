# Chapter 5: Scheduling

This chapter follows an x86-64 task from the moment it becomes runnable to the moment another task is selected in its place, establishing the canonical names — `struct rq`, `struct sched_entity`, `struct sched_class`, `pick_eevdf()`, and `pick_task_fair()` — that later chapters reuse. This chapter owns invariant C3, CPUs shared by time under a distinct scheduling policy, and links to the owners of the other invariants it consumes: C2 in [Chapter 4, Processes and threads](04-processes-and-threads.md) and C6 in [Chapter 12, Synchronization](12-synchronization.md).

Validated against: Linux 6.18.x (x86_64)

## 5.1 Why the scheduler exists

A Linux system almost always has more runnable tasks than CPUs. The scheduler is the component that decides which task occupies each CPU at each instant, and it is the reason the word "process" in user space corresponds to something precise in the kernel: a schedulable `struct task_struct` created by the paths described in [Chapter 4, Processes and threads](04-processes-and-threads.md). Everything else in this chapter follows from three problems that decision has to solve.

> **Concept owner (C3):** Processors are a finite resource divided among runnable contexts over time; the operating system must decide which context advances on which processor, and that decision is a policy distinct from the mechanism that switches one context for another. The 6.18 scheduler classes, runqueues, and policy implementations below implement this invariant.

The first problem is *sharing*. If one CPU is presented with three equal-priority tasks, each should receive roughly one third of its time, and no task should be starved for a long interval. The 6.18 fair scheduler answers this with Earliest Eligible Virtual Deadline First, or EEVDF. Each entity is charged virtual runtime in proportion to its weight, which is derived from its nice value; the charge advances a `vruntime` field. A task whose `vruntime` is behind the average is "owed" service; a task whose `vruntime` is ahead has consumed more than its share. EEVDF adds a virtual deadline to this accounting and chooses the eligible entity with the earliest deadline. The result is both fair in the long run and responsive in the short run, because a task that requests a short slice gets an early deadline without gaining a larger long-term share.

The second problem is *policy diversity*. Not all tasks want the same treatment. A real-time task with a fixed deadline cannot be approximated by fair sharing; a stopper task used during CPU hotplug must preempt everything; the idle task must run only when nothing else can. Linux expresses this through scheduling classes, each an instance of `struct sched_class` with a common set of methods. The core scheduler walks the classes in priority order and asks each in turn for a task. Fair scheduling is one class among several, not a global algorithm with special cases appended to it.

The third problem is *placement*. A runnable task must be put on some CPU's runqueue. Its affinity mask restricts the choices; cgroup CPU allocation and NUMA locality influence them; load balancing moves tasks between runqueues when one CPU is overloaded and another is idle; wakeups try to preserve cache locality without leaving a CPU idle. This is why the scheduler is spread across several files: `kernel/sched/core.c` owns the policy-independent machinery, `kernel/sched/fair.c` owns fair scheduling and balancing, `kernel/sched/rt.c` and `kernel/sched/deadline.c` own the real-time classes, `kernel/sched/idle.c` owns the idle class, and `kernel/sched/ext.c` implements the optional extensible class. The shared declarations live in `kernel/sched/sched.h`.

A reader should keep two distinctions clear from the start. First, a task's *scheduling context* and its *execution context* are not always the same task in 6.18. With proxy execution, a high-priority waiter can lend its scheduling context to a lower-priority lock holder, so a runqueue's `donor` and its `curr` can differ. Most of the fair-scheduler code operates on the donor's `se`; the comments in `update_curr()` call this out explicitly. Second, a *runqueue* is per CPU, but a *scheduling class* is global. The class instances are laid out by the linker in a fixed order, and every runqueue contains one queue per class: `cfs`, `rt`, and `dl`, plus an optional extensible-class queue. Confusing the per-CPU object with the global policy object makes the class walk much harder to follow.

This chapter has firm boundaries. It owns scheduling classes, runqueues, EEVDF, PELT load tracking, SMP balancing, CPU affinity, and the preemption model. It consumes `struct task_struct` from chapter 04 without rederiving its creation. It does not explain RCU or the kernel memory model in detail; those belong to [Chapter 12, Synchronization](12-synchronization.md). It does not explain the cgroup CPU controller's bandwidth accounting; that belongs to [Chapter 26, Namespaces and cgroups](26-namespaces-and-cgroups.md). It mentions timers and the scheduler tick only as inputs to scheduling decisions, leaving timer implementation to [Chapter 11, Time and timers](11-time-and-timers.md). It leaves syscall entry mechanics to [Chapter 6, System calls and entry](06-system-calls-and-entry.md), signal-driven wakeups to [Chapter 7, Signals](07-signals.md), and the tracing of scheduling events to [Chapter 28, Tracing and observability](28-tracing-and-observability.md). The NUMA memory-placement policy that interacts with task placement is owned by [Chapter 17, NUMA and memory policy](17-numa-and-memory-policy.md); this chapter describes only the task-migration side of that interaction.

One final habit will make the source easier to read. The scheduler is full of *lazy* updates: clocks, load averages, virtual runtimes, and deadlines are brought up to date only when someone needs them. A field such as `cfs_rq->min_vruntime` is therefore not a live measurement of the current instant; it is a value that is monotonically advanced whenever the code touches it. Asking "where is this field updated?" is usually more productive than asking "what is its value?" The same applies to `se->avg`: user-visible utilization numbers are produced by decaying sums on demand, not by a periodic thread writing them into every entity.

The cost model behind these choices is worth stating, because it explains several otherwise surprising design decisions. Selecting a task happens extremely often — on every wake-up, every tick that raises a preemption flag, and every blocking sleep — so the hot path must avoid global locks and whole-system scans. The fair class therefore keeps its ordering state in a per-CPU red-black tree, with cached leftmost pointers and subtree minima that turn eligibility checks into a logarithmic search. Load balancing, by contrast, runs rarely and is allowed to take time and to walk several CPUs' domains; it is deliberately placed in the slow path. PELT sits between them: it is updated on each transition of an entity but amortized over time through decay, and its results are cached so that placement decisions can read a number instead of recomputing history. When a piece of scheduler code looks expensive, ask how often it runs; when it looks approximate, ask whether exactness would buy anything at that frequency.

## 5.2 Key data structures

### 5.2.1 The scheduling fields of `struct task_struct`

`struct task_struct` is defined at `include/linux/sched.h:819`; chapter 04 describes its identity, resource, and exit fields. This chapter needs a different subset. The `policy` field holds the scheduling policy (`SCHED_NORMAL`, `SCHED_BATCH`, `SCHED_IDLE`, `SCHED_FIFO`, `SCHED_RR`, or `SCHED_DEADLINE`), `prio` holds the normalized priority, and `normal_prio` holds the priority derived from the static priority and nice value. `sched_class` is a pointer to the class instance that owns the task. A policy change selects a new class through `__setscheduler_class()` at `kernel/sched/core.c:7272`; its callers assign the pointer, notably `__sched_setscheduler()` at `kernel/sched/syscalls.c:513` (assignment at line 710) and `rt_mutex_setprio()` at `kernel/sched/core.c:7327` (assignment at line 7431). `__sched_setaffinity()` at `kernel/sched/syscalls.c:1147` only intersects masks and calls `__set_cpus_allowed_ptr()`; it never changes `sched_class`.

The per-policy scheduling objects are embedded by value: `se` of type `struct sched_entity`, `rt` of type `struct sched_rt_entity`, and `dl` of type `struct sched_dl_entity`. A task carries all three even though only one is active at a time, which is why the size of `struct task_struct` is substantial and why the class-specific fields are deliberately kept in separate structures. The affinity fields are `cpus_ptr`, a pointer to a `struct cpumask`, and `user_cpus_ptr`, which preserves the mask the user requested separately from the mask that cpusets permit; `nr_cpus_allowed` caches the population of the effective mask. `on_cpu` records whether the task is currently executing, and `on_rq` records whether it is queued on a runqueue. The `wakee_flips` and related wake-up heuristics fields support the placement decisions in `select_task_rq_fair()`.

Two details matter for control flow. The `__state` field is the value tested when a task sleeps in `__schedule()`; it is distinct from `exit_state`, which chapter 04 owns. And `sched_class` is not simply derived from `policy`: the extensible class can take over tasks that would otherwise be fair, and `core.c` uses helper predicates such as `scx_switched_all()` when deciding which class owns a task. When reading a switch, always follow the `sched_class` pointer rather than inferring the class from the policy number.

### 5.2.2 `struct rq`: the per-CPU runqueue

`struct rq` is defined at `kernel/sched/sched.h:1119`. There is one per possible CPU, and it is the central object that the runqueue lock protects. Its first field is `__lock`, a `raw_spinlock_t`; nearly all scheduler state transitions happen with this lock held, and the comments in `core.c` explain the lock ordering against `p->pi_lock` that makes wakeup and migration safe. `nr_running` counts runnable tasks on the queue, `nr_switches` counts context switches, and `ttwu_pending` tracks wakeups that have been queued but not yet processed.

The class-specific queues follow: `cfs` of type `struct cfs_rq`, `rt` of type `struct rt_rq`, `dl` of type `struct dl_rq`, and `scx` when the extensible class is enabled. `fair_server` is a `struct sched_dl_entity` embedded directly in the runqueue; `dl_server` points at the active deadline server, which may be `fair_server` or a task's own deadline entity. The presence of both fields is important: the fair server is a deadline-scheduled helper that prevents lower-priority fair tasks from starving deadline tasks, and its existence in 6.18 is not a historical artifact.

The currently selected tasks deserve care. Under `CONFIG_SCHED_PROXY_EXEC`, `donor` and `curr` are separate pointers: `donor` is the task whose scheduling context was selected, and `curr` is the task actually executing. Without that option they are a union over the same two names, so most code sees one pointer under either configuration. `idle` and `stop` point at the per-CPU idle thread and stopper thread respectively. A reader who assumes `rq->curr` is always the task whose `se` is in the fair runqueue will misread `update_curr()`; the comment at `kernel/sched/fair.c:1209` says so directly.

Clock state is grouped together for cache locality. `clock`, `clock_task`, `clock_pelt`, and `clock_idle` are `u64` values in nanoseconds, with `clock_task` explicitly aligned to its own cache line. `clock_task` excludes time the CPU spent asleep and, on virtualized systems, time stolen by the hypervisor; it is the clock that drives fair scheduling. `clock_pelt` is the separate clock used for PELT decay. `last_update_time` style fields and `nr_iowait` support idle accounting. `rd` points to the `struct root_domain`, and `sd` is an RCU-protected pointer to the current `struct sched_domain` used for balancing. `cpu` and `online` identify the queue, while `next_balance` schedules the next periodic balancing pass.

The remaining fields support active balancing and optional features: `active_balance`, `push_cpu`, and `active_balance_work` implement the stopper-based push path; `balance_callback` holds deferred adjustments that must run after a schedule; `misfit_task_load` records a task that would run better on a capacity-rich CPU; `avg_rt`, `avg_dl`, and `avg_irq` hold PELT averages for those classes; and `uclamp` holds utilization-clamp state when `CONFIG_UCLAMP_TASK` is enabled. A `struct rq` is therefore both a set of queues and a cache of everything the scheduler needs without touching other CPUs' memory.

Lock scope is as important as field layout. `__lock` is a raw spinlock because scheduler code runs in contexts where ordinary sleeping locks are not allowed: interrupt return, atomic notifier context, and the stopper path. Most helpers in `fair.c` and `core.c` document whether they require it held; a function that calls `rq_clock()` or `update_rq_clock()` without the lock is either operating on its own CPU with preemption disabled or is a bug. The `rq_flags` structure passed through `pick_next_task()` and the balancing paths records lock-related state such as whether the clock needs updating and whether the lock was already held on entry. Readers who follow only the data structures and ignore the lock annotations will misjudge which updates are atomic with respect to a wake-up on another CPU.

### 5.2.3 `struct cfs_rq`: the fair runqueue

`struct cfs_rq` is defined at `kernel/sched/sched.h:675`. A CPU's `rq->cfs` is the root fair queue; with group scheduling there is one additional `cfs_rq` per task group per CPU, which is how cgroup CPU shares are represented to the fair scheduler. The fields that matter most are:

- `load`, a `struct load_weight`, is the sum of the weights of queued entities and drives the conversion from real time to virtual time.
- `nr_queued`, `h_nr_queued`, `h_nr_runnable`, and `h_nr_idle` count entities at this level and, with group scheduling, recursively across the hierarchy.
- `avg_vruntime` and `avg_load` are the weighted average virtual runtime and total weight used by the eligibility test. They are updated incrementally through `avg_vruntime_update()`, which is why the code avoids recomputing a division on every pick.
- `min_vruntime` is a monotonically increasing floor. New and waking entities are placed relative to it so that a long-sleeping task cannot gain an unfair advantage from virtual time that advanced while it slept.
- `tasks_timeline` is a `struct rb_root_cached` holding the red-black tree ordered by virtual runtime; its cached leftmost pointer makes the earliest entity cheap to find. The root node also stores subtree `min_vruntime` values, which the EEVDF search uses to skip subtrees that cannot contain an eligible entity.
- `curr` points at the selected fair entity, and `next` holds a hint set by wake-up preemption.

`avg` is a `struct sched_avg` tracking the queue's PELT contribution. When `CONFIG_FAIR_GROUP_SCHED` is enabled, `parent`, `my_q`, `tg`, `leaf_cfs_rq_list`, and the `h_load` fields connect this queue to its group and to load balancing. When `CONFIG_CFS_BANDWIDTH` is enabled, `runtime_enabled`, `runtime_remaining`, and the `throttled_*` fields implement quota throttling; the cgroup-facing parts of that mechanism belong to chapter 26, and this chapter mentions only its effect on picking a task.

The relationship between `struct rq` and `struct cfs_rq` is one of containment at the root and of indirection below it: `rq->cfs` is embedded by value, but a group queue lives in a separately allocated `struct task_group` and reaches its CPU through `cfs_rq->rq`. Code that walks from an entity to its runqueue uses `cfs_rq_of()`, and code that needs the physical CPU uses `rq_of()`.

### 5.2.4 `struct sched_entity`: the unit of fair scheduling

`struct sched_entity` is defined at `include/linux/sched.h:570`. It is the object stored in the fair tree, and it is embedded in `struct task_struct` for ordinary tasks and allocated inside group objects for group scheduling. Its fields fall into four groups.

Weight and placement come first: `load` of type `struct load_weight`, `run_node` of type `struct rb_node`, `deadline`, `min_vruntime`, and `min_slice`. `deadline` is the entity's virtual deadline; `min_vruntime` is the minimum virtual runtime in the entity's subtree, maintained so that a subtree can be excluded from the EEVDF search without walking it. `min_slice` supports the slice-protection logic that keeps an entity from being preempted before it has had a reasonable opportunity to run.

State flags follow: `on_rq`, `sched_delayed`, `rel_deadline`, and `custom_slice`. `sched_delayed` is the deferred-dequeue mechanism: a task that sleeps may stay in the tree with its lag decaying, rather than being removed immediately and having its lag frozen. `rel_deadline` marks a deadline that needs recalculation, and `custom_slice` records that the task requested a slice through `sched_setattr()`.

Runtime accounting is the largest group: `exec_start`, `sum_exec_runtime`, `prev_sum_exec_runtime`, `vruntime`, a union of `vlag` and `vprot`, and `slice`. `exec_start` is the timestamp from which the current execution interval is measured; `sum_exec_runtime` is total time consumed; `prev_sum_exec_runtime` is the value at the start of the current slice, used for slice statistics. `vruntime` advances by `calc_delta_fair()` each time the entity runs. The union is subtle: when the entity is off the runqueue, `vlag` holds its saved lag; when it is the current entity, `vprot` holds the protected virtual runtime used by `protect_slice()`. Reading one while the other is live would be a bug, and the code sets `on_rq` and `curr` consistently to make the meaning unambiguous.

Group-scheduling fields — `depth`, `parent`, `cfs_rq`, `my_q`, and `runnable_weight` — exist under `CONFIG_FAIR_GROUP_SCHED`. Finally, `avg` is the per-entity PELT `struct sched_avg`, placed in its own cache line because it is written much more often than the read-mostly fields above it.

A useful mental model is that `vruntime` and `deadline` answer *when* the entity should run, `load` answers *how much* of the CPU it is owed, `vlag` answers *whether* it is currently owed service, and `avg` answers *how much* it has been using recently. Picking a task consults the first three; frequency scaling and load balancing consult the last.

These roles explain why the same physical time can produce different values in different fields. A task that runs for one millisecond with a heavy weight advances its `vruntime` slowly but accumulates `sum_exec_runtime` in real nanoseconds; its `util_avg` rises because the CPU was busy; and its `vlag` falls because it received service. A task that then sleeps keeps its saved lag and its utilization history, but stops advancing virtual runtime because it is no longer charged. The scheduler is consistent only because each field is updated at a defined transition and because the transitions are ordered: runtime before virtual runtime, virtual runtime before deadline, deadline before the eligibility test. When a change to the scheduler seems to make fairness and utilization disagree, the cause is almost always a violation of that ordering rather than a flaw in either formula.

### 5.2.5 `struct sched_avg`: per-entity load tracking

`struct sched_avg` is defined at `include/linux/sched.h:505`. It stores `last_update_time`, the decayed sums `load_sum`, `runnable_sum`, and `util_sum`, the `period_contrib` remainder, and the normalized outputs `load_avg`, `runnable_avg`, and `util_avg`, plus `util_est`. The three averages have distinct meanings even though they are updated together: `load_avg` is the task's contribution weighted by its nice-derived weight, `runnable_avg` is its runnable time independent of weight, and `util_avg` estimates its CPU demand on a 1024 scale. `util_est` is a less-decayed estimate that reacts faster to a task becoming busy.

One entity's `avg` is not the whole story. Group entities and runqueues carry their own `struct sched_avg`, and `propagate_entity_load_avg()` pushes changes up the group tree so that a cgroup's runqueue reflects the sum of its children. Detaching a migrating task subtracts its contribution from the old queue and attaching it adds it to the new one. This is how utilization follows a task across CPUs without a global scan.

### 5.2.6 `struct sched_class` and the class hierarchy

`struct sched_class` is defined at `kernel/sched/sched.h:2398`. It is a table of function pointers, not a state object: the state lives in `struct rq` and in the tasks. The methods fall into recognizable groups. Enqueue and dequeue methods (`enqueue_task`, `dequeue_task`) insert and remove a task from the class's queue. Selection methods (`pick_task`, `pick_next_task`, `put_prev_task`, `set_next_task`) choose and install the next task; `pick_next_task` is optional, and when present it must be equivalent to picking, putting the previous task, and setting the new one. Placement methods (`select_task_rq`, `migrate_task_rq`, `set_cpus_allowed`, `find_lock_rq`) decide where a task runs. Tick and transition methods (`task_tick`, `task_fork`, `task_dead`, `switched_from`, `switched_to`, `reweight_task`, `prio_changed`) update class state as a task's life changes. Finally, `balance`, `update_curr`, `yield_task`, `yield_to_task`, `wakeup_preempt`, and `get_rr_interval` cover the remaining policy hooks.

The five built-in class instances are declared at `kernel/sched/sched.h:2526` through `kernel/sched/sched.h:2530` and defined with `DEFINE_SCHED_CLASS()`: `stop_sched_class` in `kernel/sched/stop_task.c`, `dl_sched_class` in `kernel/sched/deadline.c`, `rt_sched_class` in `kernel/sched/rt.c`, `fair_sched_class` in `kernel/sched/fair.c`, and `idle_sched_class` in `kernel/sched/idle.c`. The extensible class is declared separately: `ext_sched_class` appears at `kernel/sched/sched.h:1752` under `CONFIG_SCHED_CLASS_EXT` and is defined in `kernel/sched/ext.c` when that option is enabled. The macro places each instance in a distinct linker section; `include/asm-generic/vmlinux.lds.h:139` orders those sections, and the `__sched_class_highest` and `__sched_class_lowest` symbols bound the walk. The order is stop, deadline, real-time, fair, extensible, idle. The comment in `sched.h` warns that the sections appear in reverse order in the linker script; the practical rule is simply that `sched_class_above()` compares addresses and lower addresses mean higher priority.

The hierarchy and the walk are worth drawing together:

```mermaid
flowchart TD
    H["__sched_class_highest"] --> S["stop_sched_class<br/>CPU hotplug, highest priority"]
    S --> D["dl_sched_class<br/>SCHED_DEADLINE, CBS"]
    D --> R["rt_sched_class<br/>SCHED_FIFO / SCHED_RR"]
    R --> F["fair_sched_class<br/>SCHED_NORMAL / BATCH / IDLE"]
    F --> X["ext_sched_class<br/>only with CONFIG_SCHED_CLASS_EXT"]
    X --> I["idle_sched_class"]
    I --> L["__sched_class_lowest"]
    W["pick_next_task()"] --> W1["for_each_active_class(class)"]
    W1 --> W2["class->pick_task(rq)"]
    W2 --> W3{"task returned?"}
    W3 -->|yes| W4["switch to it"]
    W3 -->|no| W1
```

`next_active_class()` skips the extensible class when it is disabled and skips the fair class when the extensible class has taken over all fair tasks. That is why the walk is written with `for_each_active_class()` rather than a plain pointer increment in the general case. The fast path in `__pick_next_task()` still checks whether all tasks are fair and iterates only that class, which is the common case on an ordinary desktop or server.

A class does not own a CPU exclusively in the sense of reserving time. Real-time and deadline tasks preempt fair tasks by priority, but the fair class is protected against starvation by the fair server and by real-time throttling. The stopper task preempts everything because it performs operations, such as taking a CPU offline, that cannot safely be interrupted by ordinary work. The idle class is a fallback that always has a task available, so the class walk cannot run out of candidates.

### 5.2.7 `struct sched_dl_entity` and the fair server

`struct sched_dl_entity` is defined at `include/linux/sched.h:643`. Its first group of fields — `dl_runtime`, `dl_deadline`, `dl_period`, `dl_bw`, and `dl_density` — records the parameters accepted by `sched_setattr()`; the second group tracks the current instance's remaining runtime and deadline. `rb_node` links it into the deadline queue. The same type is used for deadline tasks and for servers, which is the point: `fair_server` inside `struct rq` is initialized by `fair_server_init()` in `kernel/sched/fair.c`, and that function calls `dl_server_init()`.

The controller rulings matter here. `dl_server_init()` is *declared* at `kernel/sched/sched.h:411` and *called* at `kernel/sched/fair.c:8971`; its definition is in `kernel/sched/deadline.c:1606`, not in `fair.c`. Describing `fair.c` as the definition site would be wrong. The server is created with `fair_server_pick_task()` as its pick callback, and that callback simply calls `pick_task_fair()` on the server's runqueue. In other words, the deadline class supplies the *timing* for fair tasks when a deadline task is also runnable, while the fair class supplies the *choice* of which fair task runs. `update_curr()` in `fair.c` calls `dl_server_update()` whenever the fair server is active so that time spent by a fair task is charged against the server's budget.

### 5.2.8 SMP topology objects

Scheduling domains describe the CPU hierarchy that balancing walks. `struct root_domain` is defined at `kernel/sched/sched.h:985`; its `span` and `online` cpumasks describe the CPUs that share a root domain, `overloaded` and `overutilized` summarize global pressure, and `dl_bw`, `cpudl`, `dlo_mask`, and `dlo_count` support deadline admission and push logic. `struct sched_domain` is defined at `include/linux/sched/topology.h:73` with `parent`, `child`, `groups`, `min_interval`, `max_interval`, `busy_factor`, `imbalance_pct`, `flags`, `level`, and the runtime fields `last_balance` and `nr_balance_failed`. `struct sched_group` is defined at `kernel/sched/sched.h:2095`; it holds `group_weight`, `next` in a circular list, a variable-length `cpumask[]`, and a pointer to `struct sched_group_capacity`. The domain hierarchy is built from topology information at boot and on CPU hotplug, and it is read under RCU during balancing; the memory-ordering rules for that are chapter 12's subject.

### 5.2.9 `struct affinity_context`

`struct affinity_context` is defined at `kernel/sched/sched.h:2394`, immediately before `struct sched_class`. It carries `new_mask`, `user_mask`, and `flags`. The flags include `SCA_CHECK` and `SCA_USER`, which distinguish an internally corrected mask from a user request. Passing this structure through the affinity path avoids an argument list that grows every time a new constraint is added, and it lets `__set_cpus_allowed_ptr()` see both the desired and the permitted mask at once.

## 5.3 EEVDF: eligibility, lag, and virtual deadlines

### 5.3.1 From virtual runtime to lag

A task's weight is derived from its nice value; a task with twice the weight should receive twice the CPU time. Virtual runtime converts this into an equalizing coordinate: when a task runs for `dt` nanoseconds, its `vruntime` advances by `calc_delta_fair(dt, se)`, which scales `dt` inversely to its weight. Consequently, a heavyweight task's `vruntime` advances more slowly than a lightweight task's over the same wall time. If all runnable entities have the same `vruntime`, they have all received their weighted share.

EEVDF expresses fairness through *lag*. The kernel's comment above `vruntime_eligible()` in `kernel/sched/fair.c:703` gives the definition: `lag_i = S - s_i = w_i * (V - v_i)`, where `S` is the service an entity should have received, `s_i` is what it did receive, `V` is the average virtual runtime, and `v_i` is the entity's virtual runtime. Positive lag means the entity is owed service; negative lag means it has been over-served. An entity is *eligible* when its lag is non-negative. Because computing `V` as a division would lose precision, the kernel compares in the cross-multiplied form implemented by `vruntime_eligible()` at `kernel/sched/fair.c:718`.

Two runqueue fields make that test cheap. `avg_vruntime` accumulates the weighted average incrementally, and `min_vruntime` is subtracted from all coordinates to keep the numbers small. When the current entity is on the queue, `vruntime_eligible()` adds its weighted key to the average and its weight to the total, so the currently running task is included in the fairness calculation. `entity_eligible()` at `kernel/sched/fair.c:738` is the thin wrapper that feeds an entity's `vruntime` into that test.

Sleeping tasks complicate the picture. If a task with negative lag simply left the queue, its debt would be frozen; on waking after a long sleep it would be denied service for a long time, which looks like a latency bug to applications. The 6.18 solution is deferred dequeue: a sleeping task can remain in the tree marked `sched_delayed`, and its lag decays with virtual runtime. `pick_next_entity()` at `kernel/sched/fair.c:5511` checks this flag; if it finds a delayed entity it queues a dequeue with `DEQUEUE_DELAYED` and returns no entity, causing the caller to pick again. The documentation in `Documentation/scheduler/sched-eevdf.rst` describes the same mechanism from a higher level.

### 5.3.2 Deadlines

Eligibility alone does not say which eligible task should run. EEVDF assigns each entity a virtual deadline `vd_i = ve_i + r_i / w_i`, where `ve_i` is its virtual runtime, `r_i` is its request size, and `w_i` is its weight. In the kernel this is computed by `update_deadline()` at `kernel/sched/fair.c:1041`, which sets `se->deadline = se->vruntime + calc_delta_fair(se->slice, se)`. The request size defaults to `sysctl_sched_base_slice` unless the task set `custom_slice`, which is why a latency-sensitive task can request a short slice and obtain an earlier deadline without changing its long-term weight. The same function returns a boolean indicating whether the entity consumed its request and therefore needs rescheduling.

A deadline is not an absolute wall-clock time; it is expressed in the same virtual-time coordinate as `vruntime`. This is what makes the scheme fair: a task cannot get a larger share merely by asking for a short slice, because its `vruntime` still advances at the rate determined by its weight. Short slices buy *earlier access*, not *more access*.

Deadlines are recomputed only when an entity has consumed its request, which is the condition tested at the start of `update_deadline()` by comparing `vruntime` with `deadline`. Between those points the deadline remains fixed, so an entity that is preempted for a while does not keep pushing its deadline out; it retains the earlier deadline that made it eligible in the first place. This is important for latency: a short-slice task that is repeatedly overtaken still has an early deadline waiting for it. A task that asks for a custom slice through `sched_setattr()` sets `custom_slice`, and `update_deadline()` then keeps that value instead of overwriting it with `sysctl_sched_base_slice`. The deadline formula divides the request by the weight through `calc_delta_fair()`, so a heavier task with the same slice gets a numerically larger deadline offset in virtual units only in proportion to how its virtual clock runs slower; the resulting wall-time request is what the user asked for.

The `min_slice` field in `struct sched_entity` complements this. `protect_slice()` uses it to keep a task running long enough to make progress after it has been selected, preventing a stream of newly woken tasks with marginally earlier deadlines from causing unbounded preemption churn. `pick_eevdf()` consults that protection before it even examines the tree when its `protect` argument is true, which is the normal case. The result is a scheduler that is preemptive in principle but not pathological in practice: responsiveness is preserved without reducing useful work to a sequence of fragments.

### 5.3.3 `update_curr()`: advancing time

`update_curr()` at `kernel/sched/fair.c:1207` is the function that brings the current entity up to date. It first reads `cfs_rq->curr` and returns if there is none. It then calls `update_se()` to compute the elapsed interval `delta_exec` since `exec_start`, using a clock that excludes sleep time. If the interval is positive, it advances `curr->vruntime` by `calc_delta_fair(delta_exec, curr)`, calls `update_deadline()` to refresh the virtual deadline, and calls `update_min_vruntime()` to advance the queue floor.

The rest of the function shows how the fair class interacts with other mechanisms. If the entity is a task and `fair_server` is active, `dl_server_update()` charges the elapsed time against the server budget; this is what prevents fair work from running outside the budget while a deadline task waits. `account_cfs_rq_runtime()` handles bandwidth charging under `CONFIG_CFS_BANDWIDTH`. If there is only one queued entity, the function returns early because there is nobody to preempt. Otherwise, a refreshed deadline or an expired slice protection triggers `resched_curr_lazy()` and `clear_buddies()`, marking the current task for preemption at the next safe point. The lazy variant avoids an immediate interprocessor interrupt when the task will reach a scheduling point on its own soon.

`update_min_vruntime()` at `kernel/sched/fair.c:757` deserves a closer look. It takes the smaller of the current entity's `vruntime` and the leftmost tree entity's `min_vruntime`, then passes the result to `__update_min_vruntime()`, which advances the stored floor only forward and calls `avg_vruntime_update()` to keep the weighted average consistent. The floor never moves backwards, which is why placing a waking task at `min_vruntime` cannot give it time back.

### 5.3.4 `pick_eevdf()`: the eligibility and timeline search

`pick_eevdf()` at `kernel/sched/fair.c:1005` is a one-line wrapper around `__pick_eevdf(..., true)`, where `true` enables slice protection. The real search at `kernel/sched/fair.c:944` proceeds as follows. If there is exactly one queued entity, it returns the current entity if still on the queue, otherwise the leftmost entity. Otherwise it discards the current entity from consideration if it is no longer on the queue or is ineligible, and returns it immediately if slice protection says it must keep running.

Next the leftmost entity in the tree is tested for eligibility. Because the tree is ordered by virtual runtime and the leftmost entity has the earliest deadline among the minimum-virtual-runtime path, an eligible leftmost entity is a strong candidate. If it is not eligible, the function walks the red-black tree. At each node it checks whether the left subtree contains any eligible entity by testing that subtree's stored `min_vruntime` with `vruntime_eligible()`; if so, it descends left, because earlier deadlines are better. Otherwise it tests the node itself with `entity_eligible()` and, failing that, moves right. Finally, the best candidate is compared with the current entity using `entity_before()`, and the earlier deadline wins.

The following diagram shows the decision path and the two coordinates involved. It is a logical timeline, not a drawing of a kernel data structure: virtual runtime increases to the right, and each entity's deadline lies to the right of its virtual runtime by its scaled request.

```mermaid
flowchart TD
    A["cfs_rq has queued entities"] --> B{"nr_queued == 1?"}
    B -->|yes| C["return curr or leftmost entity"]
    B -->|no| D{"curr on rq and eligible?"}
    D -->|no| E["curr = NULL"]
    D -->|yes| F{"slice protected?"}
    F -->|yes| G["return curr"]
    F -->|no| H{"leftmost entity eligible?"}
    E --> H
    H -->|yes| I["candidate = leftmost"]
    H -->|no| J["walk rb tree"]
    J --> K{"left subtree min_vruntime eligible?"}
    K -->|yes| J
    K -->|no| L{"node eligible?"}
    L -->|no| J
    L -->|yes| I
    I --> M{"curr earlier deadline?"}
    M -->|yes| G
    M -->|no| N["return candidate"]

    T["virtual runtime axis"] --- V1["A: v=100 deadline=108"]
    T --- V2["B: v=102 deadline=110"]
    T --- V3["C: v=115 deadline=119"]
    V1 --- W["eligible set: lag >= 0"]
    V2 --- W
    V3 --- X["not yet eligible: lag < 0"]
```

The numbered values are illustrative. The invariant that matters is that eligibility is a property of the lag, while selection among eligible entities is a property of the deadline. An entity with an early virtual runtime but negative lag is skipped even though it sits at the left edge of the tree; the tree's `min_vruntime` annotations let the search skip whole subtrees whose earliest member cannot be eligible.

### 5.3.5 `pick_task_fair()`: from tree to task

`pick_task_fair()` at `kernel/sched/fair.c:8832` is the method the core scheduler calls. It starts at `rq->cfs`. If nothing is queued it returns `NULL`, allowing the class walk to continue to a lower-priority class. Otherwise it loops: if the queue has a current entity, it calls `update_curr()`; it checks runtime throttling with `check_cfs_rq_runtime()`; and it calls `pick_next_entity()` to get an entity.

With group scheduling the picked entity may represent a task group rather than a task. The loop uses `group_cfs_rq()` to descend into that group's queue and repeats, calling `update_curr()` and `pick_next_entity()` at each level, until the entity is a task. Only then does `task_of()` convert it to a `struct task_struct`. If any level was throttled, `task_throttle_setup_work()` arranges the follow-up work. This descent is why a single `pick_task_fair()` call may update several runqueues, and why the class-level interface returns a task rather than an entity.

`pick_next_task_fair()` at `kernel/sched/fair.c:8869` wraps `pick_task_fair()` and handles the transition from the previous task. When the previous task belongs to the fair class, it tries to change only the part of the group hierarchy that actually differs between the old and new entities; this avoids putting and setting every ancestor cgroup. If there is no fair task at all and the caller supplied a runqueue-flags pointer, it calls `sched_balance_newidle()` to try pulling work from another CPU before declaring the CPU idle. That call may release and reacquire the runqueue lock, so the function is prepared to retry the whole pick.

### 5.3.6 Enqueue, dequeue, and placement

`enqueue_entity()` at `kernel/sched/fair.c:5239` shows the ordering that the rest of the fair code relies on. If the entity being enqueued is already the current entity, it is placed first so that `update_curr()` sees a consistent position; otherwise `update_curr()` runs first. Then `update_load_avg()` brings both entity and runqueue PELT state up to date, `se_update_runnable()` adjusts the group's runnable weight, and `update_cfs_group()` recomputes the entity's weight from its group's share. Only after the weight is final does `place_entity()` position it in virtual time, `account_entity_enqueue()` add its weight to the queue, and `__enqueue_entity()` insert it into the tree. The `on_rq` flag is set last. A migrated entity also has `exec_start` cleared so that time on the old CPU is not charged here.

`place_entity()` at `kernel/sched/fair.c:5125` is where lag is expressed as a position. A newly created task is placed near `min_vruntime` with a small offset so that it gets a chance to run promptly; a waking task uses its saved `vlag` to reconstruct the position that corresponds to its debt. Both paths clamp the result so that a task cannot exploit the tree by arriving with an extreme virtual runtime. The clamping limit is derived from the task's slice and the tick length, as the comment above `vruntime_eligible()` notes.

Dequeue mirrors this ordering: PELT state is updated, the entity's lag is saved into `vlag` when it leaves the queue, its weight is removed, and the tree node is unlinked. With deferred dequeue, a sleeping entity can remain linked while flagged `sched_delayed`; its lag then decays as virtual runtime advances, and the eventual dequeue happens through the path in `pick_next_entity()` described above. This is the mechanism that makes short sleeps harmless without giving long-sleeping tasks a permanent credit.

## 5.4 Control flow through a context switch

### 5.4.1 The scheduler tick

`struct sched_class::task_tick` is invoked from `sched_tick()` at `kernel/sched/core.c:5573`, the 6.18 name for the periodic scheduling tick. The fair method `task_tick_fair()` at `kernel/sched/fair.c:13114` updates runtime accounting, checks whether the current entity has consumed its slice, and calls `check_preempt_wakeup_fair()` when a wake-up hint makes another task a better choice. It also triggers `sched_balance_domains()` periodically through the runqueue's `next_balance` field. Under `CONFIG_NO_HZ_IDLE` the tick may be stopped on an idle CPU and restarted by a remote wake-up; the tick state machine in `core.c` coordinates this with `sched_tick_remote()`. Timer delivery itself is chapter 11's subject.

### 5.4.2 `schedule()` and `__schedule()`

`__schedule()` at `kernel/sched/core.c:6784` is the single place where a task is switched out. It disables preemption, takes `rq->lock`, records the previous task, and calls `update_curr_common()` and the previous class's `put_prev_task()` so that all accounting is current before selection. It then calls `pick_next_task()` at `kernel/sched/core.c:6042`. With proxy execution enabled, if the selected task is blocked it calls `find_proxy_task()` to choose an executing task that can make progress on its behalf; if no such task exists, it restarts selection. The chosen task becomes `rq->donor`, and possibly `rq->curr` as well. `clear_tsk_need_resched()` removes the pending reschedule flag, `nr_switches` is incremented, `rq->curr` is published with RCU initialization, and `context_switch()` performs the architecture-specific register and address-space switch. The memory barriers around that publication are part of chapter 12's material; this chapter notes only that they exist.

`pick_next_task()` first checks `sched_core_enabled()`. When core scheduling is off, `__pick_next_task()` at `kernel/sched/core.c:5950` takes the fast path: if every task on the queue is fair and the previous task was fair, it calls only the fair class's `pick_next_task()`. Otherwise it walks `for_each_active_class()` and calls each class's `pick_task()`. When core scheduling is on, selection is coordinated across SMT siblings so that siblings run tasks with a matching trust cookie; that logic uses the same class walk through `core.c`'s helper functions.

The selection path can be summarized as a sequence:

```mermaid
sequenceDiagram
    participant T as current task
    participant C as core.c
    participant F as fair.c
    participant R as runqueue
    T->>C: schedule()
    C->>R: lock rq, put_prev_task()
    C->>F: update_curr_fair()
    F->>R: advance vruntime, deadline, min_vruntime
    C->>C: pick_next_task()
    C->>F: pick_task_fair()
    F->>F: pick_eevdf(), descend groups
    F-->>C: selected task_struct
    C->>R: set donor / curr, nr_switches++
    C->>T: context_switch()
```

### 5.4.3 Wake-up and placement

A sleeping task becomes runnable through `try_to_wake_up()`. It selects a CPU, disables interrupts, takes the task's `pi_lock` and then the target runqueue lock, checks that the task is still in a sleeping state, calls `ttwu_queue()` or `ttwu_do_wakeup()`, and sets `TIF_NEED_RESCHED` on the target if the newly woken task should preempt. The fair class's `select_task_rq_fair()` chooses among the CPUs permitted by the task's affinity mask using wake-up heuristics: previous CPU, task-group CPU, idle CPUs in the domain hierarchy, and cache affinity. `wakeup_preempt` via `check_preempt_wakeup_fair()` decides whether the woken task's virtual deadline is early enough to displace the current one.

An important 6.18 detail is the `ttwu_pending` count on `struct rq`. Remote wake-ups can be batched, so the target CPU may discover work only when it next schedules or receives an interrupt. This reduces lock contention at the cost of a little latency, and it is another reason to treat runqueue state as lazily updated.

### 5.4.4 Sleeping, preemption flags, and the return path

A task stops running for two different reasons, and the kernel treats them differently. A *blocking* sleep sets `__state` to a value such as `TASK_INTERRUPTIBLE` or `TASK_UNINTERRUPTIBLE` and calls `schedule()` voluntarily; the task's scheduling class then dequeues it, and a later wake-up is the only thing that makes it runnable again. A *preempted* task remains runnable and queued: `resched_curr()` sets `TIF_NEED_RESCHED` in its `thread_info`, and the task returns to `__schedule()` at the next preemption point. This distinction explains why a task can disappear from a runqueue in one case and merely move to the back of the decision in the other.

The need-resched flag is checked at several points. On return from an interrupt or exception, the architecture's entry code examines it; on return to user mode, the syscall-exit path examines it; and a task that explicitly calls `preempt_disable()` defers the check until `preempt_enable()` notices that preemption is wanted again. The flag itself is only a hint: it says that a reevaluation is necessary, not that a switch will occur. `pick_next_task()` may select the same task again if no better candidate exists, in which case `clear_tsk_need_resched()` removes the hint and execution continues. The lazy variant used by `update_curr()` is a further optimization for cases where the current task will naturally reach a scheduling point soon, so sending an interprocessor interrupt immediately would be wasted work.

Sleeping has an additional subtlety in the fair class. Dequeueing a task records its lag in `vlag` so that the debt or credit follows it across the sleep. If the task is expected to wake soon, it may be left in the tree with `sched_delayed` set instead of being unlinked, allowing its lag to decay with virtual time. The decision is made in the fair dequeue path and consumed by `pick_next_entity()` as described in section 5.3.6. A reader tracing a task through `schedule()` should therefore not assume that a sleeping task is absent from `tasks_timeline`; the flag records the truth.

Finally, the switch itself is only half of the transition. The outgoing task's registers and stack pointer are saved by the architecture code, the incoming task's are restored, and `finish_lock_switch()` releases the runqueue lock after the new task is running. For tasks with different address spaces the page-table base is changed as part of `context_switch()`; for threads sharing an address space that step is skipped. The x86-64 implementation lives in `arch/x86/kernel/process_64.c`, while the generic sequence is in `kernel/sched/core.c`. Keeping the architecture-specific register save separate from the policy decision is what allows the same class walk to serve every architecture the kernel supports, and it is why this book describes only the x86-64 instantiation of that interface.

## 5.5 PELT: per-entity load tracking

PELT is the mechanism that turns a task's recent history into numbers the rest of the kernel can use. It is not part of the pick decision — `pick_eevdf()` never reads `se->avg` — but it drives load balancing, capacity-aware placement, and CPU frequency selection. The entry point is `update_load_avg()` at `kernel/sched/fair.c:4716`, an inline wrapper that takes a `struct cfs_rq` and a `struct sched_entity`. It reads the PELT clock from `cfs_rq_clock_pelt()` and calls `__update_load_avg_se()` on the entity, `update_cfs_rq_load_avg()` on the runqueue, and `propagate_entity_load_avg()` to push the change up the group hierarchy. Flags control special cases: `UPDATE_TG` propagates to task groups, `DO_ATTACH` attaches a newly migrated entity, and `SKIP_AGE_LOAD` avoids aging a task whose history should be preserved.

The underlying math is a geometric decay with a fixed period. The sums `load_sum`, `runnable_sum`, and `util_sum` decay according to the elapsed time since `last_update_time`, with `period_contrib` carrying the remainder across periods. Dividing the decayed sums by the period length yields `load_avg`, `runnable_avg`, and `util_avg`. The 1024-scale `util_avg` is what capacity-aware scheduling and the schedutil governor consume. `util_est` reacts faster than `util_avg` for tasks that alternate between busy and idle, and the `UTIL_AVG_UNCHANGED` flag coordinates its update at dequeue time.

An entity's average changes on every meaningful transition: enqueue, dequeue, tick, migration, throttling, and group reweighting. `attach_entity_load_avg()` and its detach counterpart ensure that the sum of a runqueue's children equals its own average; without that invariant, migrating a task would leave a phantom contribution on the old CPU. Under `CONFIG_FAIR_GROUP_SCHED`, a group entity's average is the sum of its children's averages, and `h_load` extends that to hierarchical load distribution used by balancing.

Two clocks matter here and should not be confused. `rq_clock_task()` returns the clock that excludes sleep and stolen time, and it is the basis for virtual runtime and deadlines. The PELT clock is derived from `rq->clock_pelt` and advances only while the CPU is busy; when a runqueue goes idle, `update_idle_rq_clock_pelt()` records the transition so that the decay does not continue through idle time. This separation is why a task that sleeps for a long time does not have its utilization averaged away as if the CPU had been idle with the task runnable, and why the fairness coordinate and the utilization coordinate can move at different rates. Code that mixes them produces bugs that look like fairness problems but are actually accounting problems.

PELT also interacts with throttling. When a cgroup has exhausted its CPU quota, the runqueue is throttled and its PELT clock is stopped; the `throttled_clock_pelt` fields in `struct cfs_rq` record the interval so that utilization does not decay during a period in which the task could not run at all. When the quota is replenished, the clock resumes from the saved point. This is another example of the general rule stated in section 5.1: scheduler state is advanced lazily and only when the code has established that the interval being accounted is meaningful.

The boundary with other chapters is worth restating. This chapter explains how PELT values are produced and consumed by the scheduler. It does not explain how a cpufreq governor turns `util_avg` into a frequency request, nor how cgroup bandwidth throttling is configured; the former is a policy consumer outside the scheduler's ownership and the latter belongs to chapter 26. What matters here is that the numbers exist, that they follow entities across migrations, and that they are an input to capacity-aware placement rather than to `pick_eevdf()` itself.

## 5.6 SMP load balancing

On an SMP system, fair sharing within one runqueue is not enough: work must be spread across CPUs. Linux builds a hierarchy of scheduling domains from CPU topology. `struct sched_domain` at `include/linux/sched/topology.h:73` represents one level — for example, SMT siblings, a cache domain, or a NUMA node — and its `groups` list holds the `struct sched_group` objects covering that level. `struct root_domain` at `kernel/sched/sched.h:985` is shared by all CPUs in the root domain and holds global flags and deadline bandwidth state.

Periodic balancing begins in `sched_balance_domains()` at `kernel/sched/fair.c:12192`. It walks `for_each_domain(cpu, sd)` from the lowest domain upward, computes an interval from `get_sd_balance_interval()` scaled by the `busy_factor`, and calls `sched_balance_rq()` when `sd->last_balance` is old enough. The `SD_SERIALIZE` flag uses an atomic to avoid multiple CPUs balancing the same domain at once. After the walk, the runqueue's `next_balance` is set to the earliest upcoming deadline, which is how `task_tick_fair()` knows when to try again.

`sched_balance_rq()` at `kernel/sched/fair.c:11736` is the 6.18 name for the classic load-balancing routine. It builds a `struct lb_env` describing the destination CPU, the idle type, the domain span, and a list of tasks to move. It finds the busiest group and then the busiest runqueue within it, using `imbalance_pct` to ignore small differences. It computes how much load can be moved without making the source worse, detaches candidate tasks with `detach_one_task()`, and attaches them to this CPU with `attach_one_task()`. The `SCHED_NR_MIGRATE_BREAK` bound limits how much work is done in one pass so that balancing does not monopolize the CPU.

Two other paths matter. `sched_balance_newidle()` at `kernel/sched/fair.c:12786` runs when a CPU is about to go idle; it uses `avg_idle` and `max_idle_balance_cost` to bound the search, and it can release the runqueue lock while scanning. Active balancing uses `active_load_balance_cpu_stop()` and the per-runqueue `push_cpu` field to push work from an overloaded CPU through the stopper thread, which is useful when a task is pinned by affinity and cannot be pulled by the target. NUMA balancing adds a memory-placement dimension: `numa_migrate_on` on `struct rq` and the fields under `CONFIG_NUMA_BALANCING` record preferred nodes. This chapter describes the migration hook only; the policy that decides which node's memory should be preferred is [Chapter 17, NUMA and memory policy](17-numa-and-memory-policy.md).

```mermaid
flowchart TD
    A["sched_tick() on CPU n"] --> B["task_tick_fair()"]
    B --> C["sched_balance_domains()"]
    C --> D{"for_each_domain: interval due?"}
    D -->|no| Z["set rq->next_balance"]
    D -->|yes| E["sched_balance_rq()"]
    E --> F["find busiest group / busiest rq"]
    F --> G{"imbalance above threshold?"}
    G -->|no| Z
    G -->|yes| H["detach_one_task() into lb_env.tasks"]
    H --> I["attach_one_task() on this rq"]
    I --> Z
    J["about to idle"] --> K["sched_balance_newidle()"]
    K --> E
```

Capacity awareness modifies the basic algorithm. A `misfit_task_load` on a small CPU signals that a task would run better on a bigger one, and `cpu_capacity` from `struct rq` is compared with the task's utilization during group selection. Utilization clamping, when `CONFIG_UCLAMP_TASK` is enabled, raises or lowers the effective utilization used in these comparisons without changing the task's nice value. Detailed cgroup bandwidth behavior is chapter 26's ownership.

The topology objects are read under RCU because they can be rebuilt when CPUs come online or go offline. `for_each_domain()` walks the `child` links from the lowest domain, and `sched_domain_span()` returns the CPUs covered at that level. A domain's `flags` encode which events trigger balancing there — wake-ups, fork, exec, or the periodic tick — so `select_task_rq_fair()` consults a different subset of the hierarchy than `sched_balance_domains()` does. This is why balancing looks like two algorithms in the source: one chooses a CPU at task placement time, and the other repairs imbalances after they have appeared. They share the same domain objects and the same utilization inputs, but they optimize different things: placement preserves locality, while periodic balancing preserves equality.

Migration itself is deliberately conservative. A task with a warm cache on its current CPU should not be moved for a small imbalance, which is what `imbalance_pct` and `cache_nice_tries` express. A task that has just run is less attractive to move than one that has been queued, because its cache lines are live. The `nr_balance_failed` counter in `struct sched_domain` lets a domain that repeatedly fails to move work try harder on subsequent passes. `migrate_task_rq_fair()` updates the entity's PELT contribution and virtual-runtime position when a move is actually performed, so the task arrives on the new runqueue with its history intact. Once attached, `enqueue_entity()` handles placement with `ENQUEUE_MIGRATED`, clearing `exec_start` as described in section 5.3.6.

## 5.7 CPU affinity and `sched_setaffinity()`

A task's affinity mask is the set of CPUs on which it is allowed to run. The syscall is `SYSCALL_DEFINE3(sched_setaffinity, ...)` at `kernel/sched/syscalls.c:1273`; it copies the user bitmask with `get_user_cpu_mask()` and calls `sched_setaffinity()` at `kernel/sched/syscalls.c:1208`. That function resolves the pid, rejects `PF_NO_SETAFFINITY` tasks, checks ownership or `CAP_SYS_NICE`, runs the security hook `security_task_setscheduler()`, and allocates a `user_cpus_ptr` mask. It then builds a `struct affinity_context` with `SCA_USER` and calls `__sched_setaffinity()`.

`__sched_setaffinity()` at `kernel/sched/syscalls.c:1147` is where constraints intersect. It intersects the requested mask with the cpuset's allowed mask obtained through `cpuset_cpus_allowed()`, checks deadline bandwidth with `dl_task_check_affinity()`, and calls `__set_cpus_allowed_ptr()` in `kernel/sched/core.c`. Afterward it re-reads the cpuset mask: if a concurrent cpuset change invalidated the result, it restores a permitted mask and returns `-EINVAL` so that user space knows the request did not take effect exactly. This two-phase check is why a successful-looking affinity change can still race with cgroup configuration.

`__set_cpus_allowed_ptr()` takes the task's `pi_lock`, builds an `rq` pointer for the destination, and uses `set_cpus_allowed_ptr()` to change `cpus_ptr` and `nr_cpus_allowed`. If the task is runnable and now points at a different CPU, a migration is arranged, either synchronously or through a work item, and the task is kicked so that it re-evaluates its placement. The class method `set_cpus_allowed` lets each class reject or adjust a mask: deadline tasks must keep enough bandwidth on the target CPUs. The read side, `sched_getaffinity()` at `kernel/sched/syscalls.c:1289`, returns the effective mask, which may be narrower than what the user requested because of cpuset restrictions.

Affinity is also a load-balancing constraint. `cpumask_and(cpus, sched_domain_span(sd), cpu_active_mask)` at the start of `sched_balance_rq()` ensures that only active CPUs in the domain are considered, and a task's own mask is tested before any migration. A task pinned to one CPU cannot be balanced at all, which is why an overloaded pinned task is handled by the active push path rather than by pulling work to a target.

The `user_cpus_ptr` field deserves a second look because it is easy to mistake for a redundant copy of `cpus_ptr`. It exists so that a cpuset restriction that temporarily narrows the effective mask does not destroy the user's original request. When the cpuset is widened again, the kernel can rebuild the effective mask from `user_cpus_ptr` instead of restoring all CPUs. `__sched_setaffinity()` deliberately treats a race with a cpuset update as an error return rather than silently applying the narrower mask, because a caller such as a runtime or a container manager needs to know that its request was not fully honored. The `SCA_CHECK` flag tells the lower-level `core.c` code that the mask has already passed this validation, while `SCA_USER` marks a request that should update `user_cpus_ptr`.

The read side has the same two-layer structure. `sched_getaffinity()` returns the effective mask derived from `cpus_ptr`, which is the intersection of the user request and the cpuset mask, not the raw user mask. A task that appears to have changed affinity after a cgroup update is therefore showing correct behavior: the cpuset is a hard constraint that the scheduler must enforce regardless of what a task asked for. The cgroup side of cpusets, including how masks are propagated down a hierarchy, belongs to chapter 26; this chapter only follows the result into the scheduler's placement and migration decisions.

## 5.8 The real-time classes and the extensible class

The deadline class implements `SCHED_DEADLINE` using Constant Bandwidth Server logic in `kernel/sched/deadline.c`. Each `struct sched_dl_entity` carries a runtime, period, and deadline; the class admits a new task only if `dl_bw` on the root domain has capacity, and it uses `struct cpudl` to find a CPU that can host it. A deadline task that overruns its budget is throttled until its next period. The fair server described in section 5.2.7 exists so that fair work does not starve while a deadline task is waiting for its next instance.

The real-time class in `kernel/sched/rt.c` implements `SCHED_FIFO` and `SCHED_RR` with priority-ordered lists in `struct rt_rq`. `SCHED_FIFO` runs until it blocks, yields, or is preempted by a higher-priority task; `SCHED_RR` adds a time slice. RT throttling limits the fraction of CPU that real-time tasks may consume so that fair tasks are not starved indefinitely. Group scheduling for this class is controlled by `CONFIG_RT_GROUP_SCHED`, which is not set in the reference build.

The extensible class in `kernel/sched/ext.c` supplies `ext_sched_class` when `CONFIG_SCHED_CLASS_EXT` is enabled. It exposes the scheduler's enqueue, dequeue, pick, and balancing operations to a program-defined policy while retaining the kernel's safety checks: a stall or an error reverts to the default behavior. In the class ordering it sits between fair and idle, and `next_active_class()` either skips it entirely or skips fair when the extensible policy has taken over all fair tasks. Its internal state is `struct scx_rq`, embedded in `struct rq` as `scx`. Because the option is not enabled in the reference build, this chapter treats it as a capability of the tree rather than a behavior of the default kernel.

Proxy execution is a separate mechanism selected by `CONFIG_SCHED_PROXY_EXEC`. It lets a task that owns a contended mutex inherit the scheduling context of a waiting task, so that the lock holder gets enough CPU to release the lock quickly. The split between `rq->donor` and `rq->curr` in `struct rq`, and the `find_proxy_task()` call in `__schedule()`, are its visible interfaces. Its dependencies exclude real-time builds and the extensible class in 6.18, which is why it is not active in the reference configuration.

Reading a class implementation is easier with a fixed set of questions. What does its queue look like, and where does that queue live — in `struct rq`, in the task, or in a group object? What does its `enqueue_task` method do to placement state, and does the entity carry a saved position for sleep? What does `pick_task` return, and can it return nothing so that the core walk continues downward? Which hooks adjust placement on wake-up (`select_task_rq`) and which adjust it on affinity change (`set_cpus_allowed`)? Finally, which class-specific fields in `struct task_struct` does it use, and are they ever valid at the same time as another class's fields? Answering those questions once for each of the classes named in section 5.2.6 yields a complete picture of the scheduler's policy surface without treating `struct sched_class` as an abstract interface detached from the data it manipulates.

## 5.9 PREEMPT_RT

`CONFIG_PREEMPT_RT` is defined at `kernel/Kconfig.preempt:89` and is absent from `arch/x86/configs/x86_64_defconfig` and not set in the reference build; the selected model there is `CONFIG_PREEMPT_VOLUNTARY=y` at defconfig line 7. The x86-64 architecture advertises `ARCH_SUPPORTS_RT` at `arch/x86/Kconfig:133`, so the option can be selected with `EXPERT` but is not the default. The Kconfig help text describes the change accurately: spinlocks and rwlocks become preemptible, priority-inheritance-aware variants, interrupt handlers are threaded where possible, and long non-preemptible sections are broken up so that nearly all kernel code comes under scheduler control.

What this means for scheduling is narrower than the Kconfig description might suggest. The scheduler's own critical sections still run with interrupts and preemption disabled under the runqueue lock; what changes is that a task holding a lock elsewhere can be preempted and can inherit the priority of a waiter through the rtmutex implementation in `kernel/locking/rtmutex.c`. Real-time tasks therefore see lower worst-case latency because an unrelated task holding a sleeping lock no longer blocks preemption for the duration of its critical section. Wake-up preemption becomes more important, and the `TIF_NEED_RESCHED` flag is checked at more return points.

Two consequences are worth stating precisely. First, `PREEMPT_RT` is a build-time choice of preemption model, not a scheduling policy: it does not add a class, change `pick_eevdf()`, or alter EEVDF eligibility. Second, because it is not set in the reference build, the descriptions of `struct rq`, the class walk, and the affinity path in this chapter describe the non-real-time configuration. The RCU and memory-model implications of a fully preemptible kernel are chapter 12's material.

## 5.10 Interactions with other subsystems

The scheduler is a hub, and the ownership rule keeps this chapter from absorbing mechanisms that belong elsewhere. The consumer relationship with task creation is [Chapter 4, Processes and threads](04-processes-and-threads.md): `wake_up_new_task()` hands a newly built task to the scheduler, and this chapter starts from that handoff. Syscall entry and the return-to-user path that checks `TIF_NEED_RESCHED` are [Chapter 6, System calls and entry](06-system-calls-and-entry.md). Signal delivery can wake a task and influence its placement; that is [Chapter 7, Signals](07-signals.md). The tick that drives `sched_tick()` and the hrtimer-based preemption tick are [Chapter 11, Time and timers](11-time-and-timers.md). Runqueue publication, `rcu_read_lock()` around domain walks, and the full memory model are [Chapter 12, Synchronization](12-synchronization.md). The address-space switch performed by `context_switch()` is [Chapter 15, Process address space](15-process-address-space.md). NUMA memory-placement policy is [Chapter 17, NUMA and memory policy](17-numa-and-memory-policy.md). Cgroup CPU allocation, cpusets, and bandwidth control are [Chapter 26, Namespaces and cgroups](26-namespaces-and-cgroups.md). Scheduling tracepoints and the events used to analyze latency are [Chapter 28, Tracing and observability](28-tracing-and-observability.md). Each of those chapters owns its mechanism; this chapter links to them rather than repeating them.

## 5.11 Then and now

> **Then and now:** Accounts of the 2.6-era scheduler describe an O(1) scheduler with per-CPU priority arrays and a runqueue bitmap that selected the highest-priority task in constant time, often alongside an execution-domain abstraction for SMP load balancing. Linux 6.18 has neither: the fair class stores entities in a time-ordered red-black tree and selects with `pick_eevdf()`, which tests lag-based eligibility and then chooses the earliest virtual deadline, while SMP balancing walks scheduling domains and groups through `sched_balance_rq()`. The intermediate Completely Fair Scheduler replaced the O(1) scheduler by minimizing virtual runtime; 6.18 keeps that virtual-runtime accounting but adds deadlines and slice protection so that short requests get prompt service. Old descriptions of `min_vruntime`, of a single `curr` field with no proxy-execution split, or of fairness as "always pick the smallest virtual runtime" reflect those earlier designs and should not be used to read the 6.18 source.

## 5.12 Since 6.18

> **Since 6.18:** In 6.18 the fair class uses EEVDF with deferred dequeue, the fair server is embedded in every `struct rq`, and `CONFIG_SCHED_CLASS_EXT` exists but is not set in the reference build, so `ext_sched_class` is not part of the default class walk. Scheduling remains an active area: later kernels have continued to refine lag handling for sleeping tasks, slice protection, and the extensible class, and the names and fields shown here — including `pick_eevdf()`, `pick_task_fair()`, and the `donor`/`curr` split — should be rechecked against the source before being applied to a different release. This chapter states 6.18 behavior as fact and does not describe later changes as if they were already present.

## 5.13 Configuration labels

- `CONFIG_SMP` is `=y` at `arch/x86/configs/x86_64_defconfig:31`, so multiple runqueues and scheduling domains are present. `CONFIG_NUMA` is `=y` at defconfig line 37, but `CONFIG_NUMA_BALANCING` is absent from the defconfig and not set by default because it depends on `ARCH_SUPPORTS_NUMA_BALANCING` in addition to SMP and NUMA.
- `CONFIG_PREEMPT_VOLUNTARY` is `=y` at `arch/x86/configs/x86_64_defconfig:7`. `CONFIG_PREEMPT_RT` is defined at `kernel/Kconfig.preempt:89`, is absent from the defconfig and not set in the reference build, and depends on `EXPERT` and `ARCH_SUPPORTS_RT`; the latter is selected at `arch/x86/Kconfig:133`.
- `CONFIG_SCHED_CLASS_EXT` is defined at `kernel/Kconfig.preempt:166` and is absent/not set in the reference build because its dependencies are not selected by `arch/x86/configs/x86_64_defconfig`. The `scx` field in `struct rq` and `ext_sched_class` are therefore not compiled into the default kernel described here.
- `CONFIG_CGROUPS` is `=y` at defconfig line 14 and `CONFIG_CGROUP_SCHED` at line 16, so `CONFIG_FAIR_GROUP_SCHED` defaults to `y` through `init/Kconfig:1108` and group entities exist. `CONFIG_CFS_BANDWIDTH` defaults to `n` at `init/Kconfig:1118` and `CONFIG_RT_GROUP_SCHED` defaults to `n` at `init/Kconfig:1129`, so the throttling fields compiled under those symbols are absent from the reference build.
- `CONFIG_UCLAMP_TASK` is absent from the defconfig and defaults to `n` because its dependency `CPU_FREQ_GOV_SCHEDUTIL` is not set; the clamp fields in `struct rq` are therefore not compiled. `CONFIG_SCHED_PROXY_EXEC` is absent and not set: it depends on `EXPERT`, on `!PREEMPT_RT`, and on `!SCHED_CLASS_EXT` at `init/Kconfig:902`, so the separate `donor` and `curr` pointers are replaced by the union in the reference build.
- `CONFIG_NO_HZ` is `=y` at defconfig line 5, enabling tickless idle operation and the `NO_HZ_COMMON` fields in `struct rq`. `CONFIG_SCHEDSTATS` is `=y` at line 267, so the scheduler-statistics fields used by tracing are present. `CONFIG_HAVE_SCHED_AVG_IRQ` is selected by `init/Kconfig:595` when IRQ-time accounting is enabled, adding `avg_irq` to `struct rq`.
- `CONFIG_SCHED_SMT` is selected by `arch/x86/Kconfig:332` when `CONFIG_SMP=y`, so it is enabled in the reference build; `CONFIG_SCHED_CORE` itself is absent from `arch/x86/configs/x86_64_defconfig` and defaults to disabled in `kernel/Kconfig.preempt`, so `sched_core_enabled()` returns false and `pick_next_task()` takes the fast path in the common case. `CONFIG_PREEMPT_DYNAMIC` is absent as an explicit line from the defconfig and is a different Kconfig choice from `CONFIG_PREEMPT_RT`; it does not change the class selection described here.

## 5.14 Further reading

- `Documentation/scheduler/sched-eevdf.rst` — the kernel's own explanation of eligibility, lag, and virtual deadlines.
- `Documentation/scheduler/sched-design-CFS.rst` — the earlier virtual-runtime design that EEVDF generalizes.
- `Documentation/scheduler/sched-domains.rst` — how scheduling domains and groups are constructed.
- `Documentation/scheduler/sched-capacity.rst` — capacity-aware task placement.
- `Documentation/scheduler/sched-util-clamp.rst` — utilization clamping inputs to placement.
- `Documentation/scheduler/sched-deadline.rst` — deadline admission and the constant bandwidth server.
- `Documentation/scheduler/sched-rt-group.rst` — real-time group scheduling.
- `Documentation/scheduler/sched-arch.rst` — the architecture interface used by the context switch.
- `Documentation/scheduler/sched-stats.rst` — scheduler statistics and their tracepoints.
- `Documentation/scheduler/completion.rst` — the completion primitive used by several wake-up paths.
- `Documentation/scheduler/sched-ext.rst` — the extensible scheduling class, available when its option is enabled.
- `Documentation/admin-guide/cgroup-v2.rst` — the CPU controller interface that configures the group structures described here.
- `Documentation/core-api/workqueue.rst` — kernel threads that appear as ordinary tasks to the scheduler.
