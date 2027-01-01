# Chapter 4: Processes and threads

This chapter follows the x86-64 kernel from the moment a process-creation request enters `kernel/fork.c` through the allocation of a PID, the construction of a thread group, and the eventual exit and reaping of a task, establishing the canonical names — `fork()`, `clone()`, `vfork()`, `copy_process()`, and `alloc_pid()` — that the rest of the book uses as anchors. This chapter owns invariant C2, the process as an address space plus execution contexts, and links to the owners of the other invariants it consumes: C1 in [Chapter 6, System calls and entry](06-system-calls-and-entry.md), C3 in [Chapter 5, Scheduling](05-scheduling.md), C4 in [Chapter 15, Process address space](15-process-address-space.md), C6 in [Chapter 12, Synchronization](12-synchronization.md), and C8 in [Chapter 26, Namespaces and cgroups](26-namespaces-and-cgroups.md).

Validated against: Linux 7.4 (x86_64)

## 4.1 Tasks, address spaces, and the process abstraction

Almost everything the kernel does is done on behalf of a task. Scheduling, system calls, signal delivery, memory faults, file descriptors, and namespace isolation all acquire their meaning from the object that owns them: a `struct task_struct`. The boot chapter established that a valid task — the statically allocated `init_task` — exists before the first C function runs. This chapter explains how every other task comes into being, how tasks are grouped into processes and thread groups, how they are named with PIDs, and how they disappear again. The vocabulary introduced here is reused by every later chapter that touches execution, which is why the names are worth fixing precisely and once.

> **Concept owner (C2):** At the operating-system level a process is a protected address space together with one or more execution contexts running inside it; threads share that address space but each carries its own register set and stack, which is what makes them independently schedulable while remaining a single memory-protection domain. The 7.4 task model below implements this invariant.

The first idea to internalize is that Linux does not have two separate mechanisms called "process" and "thread." It has one mechanism, `struct task_struct`, and one creation path, `copy_process()`, parameterized by a set of clone flags. A thread is a task that shares certain resources with another task; a process is a task that does not. The distinction is expressed by which fields of the child are copied and which are shared, and by whether the child joins an existing thread group or becomes the leader of a new one. The kernel's own naming reflects this: the PID that identifies a thread is the `pid` field, while the PID that identifies the containing process is `tgid`, the thread-group ID. A single-threaded process has `pid == tgid`; a multithreaded process has several distinct `pid` values sharing one `tgid`.

This unification has consequences that are easy to miss if one approaches the material from a user-space mental model. There is no kernel object that is "the process" separate from its threads. There is a `struct signal_struct` that holds resources shared across a thread group, and there is a `struct pid` for each of the group's identifiers, but the schedulable entity is always the task. When a debugger inspects "a process," it is following a `tgid` to a group leader and then walking that leader's thread list. When the scheduler picks something to run, it picks a task, not a process. Keeping this distinction straight is the single most useful habit this chapter can build.

The second idea is that creation is staged. A request arrives as a set of flags in `kernel_clone_args`, is validated and normalized, causes a new `struct task_struct` and kernel stack to be allocated, walks a long sequence of `copy_*` helpers that either duplicate or share each subsystem, allocates a PID in every relevant PID namespace, attaches that PID to the task in the PID hashtables, fixes up the parent and thread-group relationships, and only then becomes visible and runnable. Each of those stages has a failure path, and the ordering of the stages is not arbitrary: a namespace must be decided before a PID can be allocated in it, a PID must exist before it can be attached, and the task must be fully formed before it is published under `tasklist_lock`. The unwinding labels in `copy_process()` are, in effect, a map of these dependencies read backwards.

The third idea is that exit mirrors creation. A task does not simply vanish. It sets `PF_EXITING`, tears down the resources it owned, notifies its parent, reparents any children it had, passes through `EXIT_ZOMBIE`, and is finally reaped by `release_task()` when a waiter calls `wait4()` or `waitid()` — or immediately, if nobody needs to be notified. Between exit and reaping, the task retains a small skeleton: a `struct task_struct`, an exit code, and a PID entry. That skeleton exists so that a parent can observe the child's fate. Understanding when a task is a zombie, when it is `EXIT_DEAD`, and who is allowed to call `release_task()` is the key to reading the exit path without confusion.

The chapter stays within definite boundaries. It describes creation, thread grouping, PID allocation, kernel threads, exit, and reaping. It does not explain how the scheduler chooses which task to run; that is [Chapter 5, Scheduling](05-scheduling.md). It does not describe the entry path from user mode into the kernel; that is [Chapter 6, System calls and entry](06-system-calls-and-entry.md). It does not describe how signals are generated, blocked, or delivered; that is [Chapter 7, Signals](07-signals.md). It mentions the SysV semaphore undo structure and the shared signal pending queue only far enough to say whether they are copied or shared, leaving their mechanisms to [Chapter 8, Interprocess communication](08-interprocess-communication.md) and [Chapter 7, Signals](07-signals.md). It mentions PID namespaces and cgroups only far enough to explain how a PID is allocated in a namespace and how a fork is charged against a cgroup; their internals belong to [Chapter 26, Namespaces and cgroups](26-namespaces-and-cgroups.md). The address-space consequences of `CLONE_VM` are described as sharing versus copying of `mm_struct`; the virtual-memory machinery itself is [Chapter 15, Process address space](15-process-address-space.md). What this chapter provides is the creation-and-destruction spine that connects all of those mechanisms.

A fourth idea is worth stating before the details begin, because it explains why the code is shaped the way it is: creation and exit are not symmetric in time, and the asymmetry is deliberate. Creation is a single-threaded operation. The caller owns the new task exclusively until it calls `wake_up_new_task()`, so most of `copy_process()` can proceed without locks that another CPU would contend on. Exit is inherently concurrent. The exiting task may share a signal struct with other threads, may have children that are also exiting, may have a parent that is waiting, and may be visible through a pidfd held by another process. The exit path therefore takes `tasklist_lock`, uses atomic operations on `signal->live`, and defers the final free through RCU. A reader who expects exit to be the mirror image of creation will keep looking for locks in the wrong place. The right habit is to ask, at each step, who else could be looking at this object, and the answer is almost always different in the two directions.

There is also a useful distinction between a task's *identity* and its *resources*. Identity is the `struct pid` plus the parent and group relationships; resources are the address space, files, signal handlers, namespaces, and credentials. `copy_process()` handles them in that order: it first decides what the child will be, then what the child will own. When a resource is shared, the child holds a reference to the very same object; when it is copied, the child receives a new object with equivalent contents. This is why `clone()` can express such a wide range of behaviors with a flat bitmask: each bit answers one question about one resource. The flags are not a menu of unrelated features; they are a per-resource description of how far the child's independence extends.

One more habit will serve the reader well. The kernel uses several words for "waiting," and they are not interchangeable. A task blocked in `schedule()` is sleeping and will be woken by an event. A zombie is not sleeping; it has already exited and is waiting for its parent to reap it. A vforking parent is sleeping on a `struct completion`, not on a runqueue. A kthread parked with `kthread_park()` is in a third state again. Confusing these leads to questions like "why does a zombie still consume memory?" that have simple answers once the states are separated. Section 4.7 returns to this distinction with the exact state constants.

## 4.2 Key data structures

### 4.2.1 `struct task_struct`

`struct task_struct` is defined at `include/linux/sched.h:836`. It is one of the largest structures in the kernel, and reading it from top to bottom is a poor way to understand it; the fields are ordered partly by cache behavior and partly by historical accident. What matters for this chapter are the groups of fields that creation fills in and exit tears down.

The first field, when `CONFIG_THREAD_INFO_IN_TASK` is set, is `thread_info` of type `struct thread_info`, embedded by value at `include/linux/sched.h:842`. The comment above it says it must be first for reasons of header soup and `current_thread_info()`. On x86-64 this configuration symbol is selected by `arch/x86/Kconfig:322`, so the reference build places `thread_info` inside the task rather than at the bottom of the kernel stack. Next come `__state` and `saved_state`, which hold the task's current and temporarily saved scheduling state; the `stack` pointer, which points to the kernel stack; `usage`, a `refcount_t` that gates the final freeing of the task; and `flags`, the `PF_*` bitmask that includes `PF_EXITING` and `PF_KTHREAD`.

The identity fields are `pid` and `tgid`, both of type `pid_t`, at `include/linux/sched.h:1083` and `include/linux/sched.h:1084`. They are numeric views of two `struct pid` objects, not the objects themselves. A task also carries `thread_pid`, a `struct pid *`, and `pid_links[PIDTYPE_MAX]`, an array of `hlist_node` used to link it into the hashtables of each PID type. The `thread_node` list head links the task into its thread group's list. These three kinds of linkage — numeric fields, PID object pointer, and hashtable nodes — are easy to conflate, but they serve different purposes: the numeric fields are cheap to copy to user space, the PID object is the reference-counted kernel identity, and the hashtable nodes are how a numeric lookup finds a task.

The parentage fields are `real_parent` and `parent`, both `struct task_struct __rcu *`. `real_parent` is the task that actually created this one; `parent` is the task that receives `SIGCHLD` and appears in `wait4()`. They are normally the same, but `ptrace()` can change `parent` without changing `real_parent`, and `CLONE_PARENT` can make both point at the creator's parent. The `children` and `sibling` list heads form the natural-child tree, while `ptraced` and `ptrace_entry` form the parallel tree of traced tasks. `group_leader` points at the task whose `tgid` this task shares; for a group leader it points at itself.

Resource ownership is represented by pointers that are either copied or shared according to the clone flags: `mm` and `active_mm` for the address space, `fs` for filesystem context, `files` for the descriptor table, `nsproxy` for namespaces, `signal` for the thread group's shared signal state, `sighand` for the shared handler table, and `cred` and `real_cred` for credentials. The `comm[TASK_COMM_LEN]` array holds the process name, normally set by `set_task_comm()` during `begin_new_exec()` and writable through `prctl()`. The `alloc_lock` spinlock protects the set of resources that can be replaced or freed while a task is alive — `mm`, `files`, `fs`, and the like — which is why code that changes them takes `task_lock()`.

The exit-related fields are `exit_state`, `exit_code`, `exit_signal`, and `pdeath_signal`. `exit_state` takes `EXIT_ZOMBIE` or `EXIT_DEAD`; `exit_signal` is the signal sent to the parent at exit, forced to `-1` for a non-leader thread; and `pdeath_signal` is the signal sent to a child when this task dies. The `vfork_done` pointer, of type `struct completion *`, is the rendezvous point used by `vfork()`. The `set_child_tid` and `clear_child_tid` user pointers implement `CLONE_CHILD_SETTID` and `CLONE_CHILD_CLEARTID`. Finally, `worker_private` holds kernel-thread-specific state when `PF_KTHREAD` or `PF_IO_WORKER` is set.

A reader who wants the full field list should open `include/linux/sched.h` and read it in place, but the fields named above are the ones that appear in this chapter's control flow. The scheduler-specific fields — `se`, `rt`, `dl`, `sched_class`, `policy`, `prio` — are deliberately not unpacked here; [Chapter 5, Scheduling](05-scheduling.md) owns them.

### 4.2.2 `struct thread_info` on x86-64

`struct thread_info` is defined at `arch/x86/include/asm/thread_info.h:62`. In 7.4 it is small:

- `flags`, an `unsigned long` holding the low-level `TIF_*` flags such as `TIF_NEED_RESCHED`.
- `syscall_work`, an `unsigned long` holding `SYSCALL_WORK_*` flags, which are the modern replacement for the older syscall-trace bits.
- `status`, a `u32` holding thread-synchronous flags.
- `cpu`, a `u32` present when `CONFIG_SMP` is set, recording the current CPU.

The structure is embedded in `task_struct` at `include/linux/sched.h:842`. The macro `task_thread_info()` at `include/linux/sched.h:2012` resolves to `&(task)->thread_info` in this configuration. The practical consequence is that `current_thread_info()` is a simple offset from `current` rather than a mask of the stack pointer. Code that wants to set a `TIF_*` flag uses `set_ti_thread_flag()` and `clear_ti_thread_flag()` in `include/linux/sched.h`, which in turn operate on the embedded structure.

Why does this matter to a process chapter? Because it fixes where the small, frequently accessed per-thread flags live relative to the rest of the task, and because it explains a piece of `copy_process()` that otherwise looks arbitrary. When a task is duplicated, the new task's `thread_info` is part of the copied `task_struct`; the flags start from a clean state, and architecture-specific `copy_thread()` finishes the CPU-context setup. The sharing decisions that matter for threads — address space, files, signal handlers — are made through other fields, not through `thread_info`.

### 4.2.3 `struct signal_struct`

`struct signal_struct` is defined at `include/linux/sched/signal.h:95`. Note the attribution carefully: `include/linux/sched.h` only forward-declares it at line 85, which is enough for the `signal` pointer field but not a definition. Any prose or diagram that places the definition in `sched.h` is wrong.

The structure is the shared state of a thread group. Its first fields are `sigcnt`, a `refcount_t` counting references to the group, and `live`, an `atomic_t` counting live threads. `do_exit()` decrements `live` with `atomic_dec_and_test()`; the result, stored in `group_dead`, tells the exit path whether the last thread of the group is leaving. `nr_threads` and `quick_threads` are additional thread counts, and `thread_head` is the list head onto which each non-leader thread's `thread_node` is linked.

`wait_chldexit` is the `wait_queue_head_t` on which a parent sleeps in `wait4()`. `shared_pending` is the `struct sigpending` queue for signals directed at the whole group rather than one thread. `group_exit_code`, `group_stop_count`, `notify_count`, and `group_exec_task` coordinate group exit, group stop, and multithreaded `exec()`. The `flags` field carries `SIGNAL_*` bits, including `SIGNAL_UNKILLABLE`, which is set on the PID namespace's child reaper. The `pids[PIDTYPE_MAX]` array holds pointers to the group's `struct pid` objects — the TGID, the process-group ID, and the session ID — which is why a leader has PID-type attachments that a non-leader does not.

Two fields govern orphan reparenting. `is_child_subreaper` marks a task that has called `prctl(PR_SET_CHILD_SUBREAPER)`; `has_child_subreaper` is inherited by its descendants so that `find_new_reaper()` can search without walking the entire tree. Both are copied or reset in `copy_process()` under `tasklist_lock`, together with the addition of the child to the parent's `children` list.

Two fields of `signal_struct` are easy to overlook but matter for creation. `curr_target` is a hint used when delivering a group-directed signal, so that successive signals tend to land on the same thread; `wait_chldexit` is the wait queue on which a parent blocks in `wait4()`. When a child exits, `do_notify_parent()` wakes this queue. The `leader` field records whether the group is a session leader, and `tty` records the controlling terminal. A child created with `CLONE_THREAD` inherits all of these by sharing the parent's `signal_struct`; a child created by `fork()` gets a fresh copy in which `live` and `sigcnt` start at one and `thread_head` contains only the new leader. That single decision — fresh `signal_struct` or shared one — is what makes a new process a new process rather than a new thread.

The relationship among the three structures is worth drawing, because the ownership directions are easy to reverse.

```mermaid
classDiagram
    class TaskStruct["struct task_struct"] {
        +pid_t pid
        +pid_t tgid
        +thread_info (embedded)
        +struct pid* thread_pid
        +hlist_node pid_links[PIDTYPE_MAX]
        +list_head thread_node
        +struct task_struct* group_leader
        +struct task_struct* real_parent
        +struct task_struct* parent
        +list_head children
        +list_head sibling
        +struct signal_struct* signal
        +struct sighand_struct* sighand
        +struct mm_struct* mm
        +struct completion* vfork_done
    }
    class ThreadInfo["struct thread_info"] {
        +unsigned long flags
        +unsigned long syscall_work
        +u32 status
        +u32 cpu
    }
    class SignalStruct["struct signal_struct"] {
        +refcount_t sigcnt
        +atomic_t live
        +list_head thread_head
        +wait_queue_head_t wait_chldexit
        +sigpending shared_pending
        +struct pid* pids[PIDTYPE_MAX]
        +int leader
        +is_child_subreaper
        +has_child_subreaper
    }
    class Pid["struct pid"] {
        +refcount_t count
        +unsigned int level
        +hlist_head tasks[PIDTYPE_MAX]
        +struct upid numbers[]
    }
    TaskStruct *-- ThreadInfo : embedded by value (x86-64)
    TaskStruct --> SignalStruct : signal pointer (shared by group)
    TaskStruct --> Pid : thread_pid and pid_links
    SignalStruct --> Pid : pids[PIDTYPE_TGID, PGID, SID]
    TaskStruct --> TaskStruct : group_leader / real_parent / parent
```

### 4.2.4 `struct pid`, `struct upid`, and `struct pid_namespace`

`struct pid` is defined at `include/linux/pid.h:61`, and the comment above it at lines 12 through 39 explains the design better than any summary. Storing a numeric `pid_t` in the kernel is unsafe because the number can be recycled after the original process exits; holding a reference to `struct task_struct` is expensive because a task plus its stack consumes roughly `THREAD_SIZE + sizeof(struct task_struct)`. A `struct pid` is about 64 bytes, is allocated afresh whenever a numeric value is reused, and can be referenced cheaply. It is therefore the kernel's internal notion of a process identifier, valid for tasks, process groups, and sessions alike.

The fields are `count` (a `refcount_t`), `level` (the depth of the deepest namespace in which the PID is visible), `lock`, a set of pidfs fields (`ino`, `pidfs_hash`, `stashed`, and `attr`), `tasks[PIDTYPE_MAX]` (the hashtables of tasks that use this PID), `inodes`, `wait_pidfd`, `rcu`, and the flexible array `numbers[]` of `struct upid`.

`struct upid`, defined at `include/linux/pid.h:56`, is just an `int nr` and a `struct pid_namespace *ns`. One `upid` exists per namespace on the path from the innermost namespace to the initial one. `numbers[0]` therefore holds the global PID seen from the initial namespace, and `numbers[pid->level]` holds the innermost, most-local number. `pid_nr()` returns `numbers[0].nr`; `pid_vnr()` returns the number visible in the current namespace; `pid_nr_ns()` returns the number visible in a specified namespace. `get_pid()` increments the reference count, and `put_pid()` releases it.

`enum pid_type` is defined at `include/linux/pid_types.h` with the values `PIDTYPE_PID`, `PIDTYPE_TGID`, `PIDTYPE_PGID`, `PIDTYPE_SID`, and `PIDTYPE_MAX`. This is why a task can be attached to several PIDs at once: a group leader has a PID, a TGID, a process-group ID, and a session ID, and each attachment is a separate hashtable entry.

`struct pid_namespace` is defined at `include/linux/pid_namespace.h:26`. Its important fields are `idr`, the ID allocator that hands out numeric PIDs; `pid_allocated`, a counter whose `PIDNS_ADDING` bit marks an active namespace; `child_reaper`, the task that adopts orphans; `pid_cachep`, the slab cache from which `struct pid` objects are allocated; `level`, the namespace depth; `pid_max`, the maximum number; `parent`, the enclosing namespace; `user_ns`, the owning user namespace; `ns`, the common namespace object; and `work`, a work item used during namespace teardown. The global `init_pid_ns` is declared in `include/linux/pid_types.h` and defined in `kernel/pid.c`.

### 4.2.5 `struct kernel_clone_args`

All creation paths converge on `struct kernel_clone_args`, defined at `include/linux/sched/task.h:23`. It is the internal description of a creation request:

- `flags`, a `u64` holding the clone flags. Using 64 bits is what allows `CLONE_CLEAR_SIGHAND` and `CLONE_INTO_CGROUP` to live above bit 31.
- `pidfd`, `child_tid`, and `parent_tid`, the three user pointers used by `CLONE_PIDFD`, `CLONE_CHILD_SETTID`/`CLONE_CHILD_CLEARTID`, and `CLONE_PARENT_SETTID`.
- `name`, used only when the created task is a kernel thread.
- `exit_signal`, the signal to send the parent at exit.
- The bitfields `kthread`, `io_thread`, `user_worker`, and `no_files`, which distinguish internal threads from user tasks.
- `stack`, `stack_size`, and `tls`, for callers that supply a new stack or thread-local storage.
- `set_tid` and `set_tid_size`, used by `clone3()` to request specific PIDs in nested namespaces.
- `cgroup`, `cgrp`, and `cset`, for `CLONE_INTO_CGROUP`.
- `fn` and `fn_arg`, the function and argument for a kernel thread.
- `idle` and `kill_seq`, used by the idle-thread and restart paths.

The structure is the reason the kernel has only one creation function. `fork()`, `vfork()`, `clone()`, `clone3()`, `kernel_thread()`, and `user_mode_thread()` are all thin wrappers that populate a `struct kernel_clone_args` and call `kernel_clone()`. Understanding the fields is therefore a prerequisite for understanding the flag flowchart in section 4.3.2.

## 4.3 The clone flag model

### 4.3.1 What the flags mean

The clone flags are defined in `include/uapi/linux/sched.h`, and they are part of the user-visible ABI. The low eight bits are dominated by `CSIGNAL`, defined at line 10 as `0x000000ff`, a mask holding the exit signal, but `CLONE_NEWTIME` at `0x80` is a documented overlap with that mask and is usable only with `unshare` and `clone3`; the remaining clone flags occupy the higher bits as boolean sharing or creation decisions.

`CLONE_VM` at `include/uapi/linux/sched.h:11` shares the address space: the child's `mm` points at the parent's instead of a copy. `CLONE_FS` at line 12 shares filesystem context, including the root and current working directory; `CLONE_FILES` at line 13 shares the open-file table; `CLONE_SIGHAND` at line 14 shares the signal-handler table. `CLONE_PIDFD` at line 15 asks for a file descriptor referring to the child. `CLONE_PTRACE` at line 16 requests that tracing continue into the child, while `CLONE_UNTRACED` at line 26 prevents a tracer from forcing it. `CLONE_VFORK` at line 17 makes the parent sleep until the child releases its address space, and `CLONE_PARENT` at line 18 makes the child a sibling of the caller rather than its child.

`CLONE_THREAD` at `include/uapi/linux/sched.h:19` is the flag that makes a new task a member of the caller's thread group. `CLONE_NEWNS` at line 20 creates a new mount namespace; `CLONE_NEWCGROUP`, `CLONE_NEWUTS`, `CLONE_NEWIPC`, `CLONE_NEWUSER`, `CLONE_NEWPID`, and `CLONE_NEWNET` at lines 28 through 33 create the corresponding namespaces; `CLONE_NEWTIME` at line 48 creates a time namespace. **Since 7.4:** `CLONE_AUTOREAP`, `CLONE_NNP`, `CLONE_PIDFD_AUTOKILL`, and `CLONE_EMPTY_MNTNS` at lines 39 through 42 are further `clone3()`-only flags for automatic reaping, `no_new_privs`, closing a pidfd killing the child, and an empty mount namespace. `CLONE_SYSVSEM` at line 21 shares the SysV semaphore undo list, `CLONE_SETTLS` at line 22 installs a new thread-local-storage base, `CLONE_PARENT_SETTID` at line 23 writes the child's TID into a parent-provided location, `CLONE_CHILD_CLEARTID` at line 24 clears a location when the child exits, and `CLONE_CHILD_SETTID` at line 27 writes the TID into the child's address space. `CLONE_IO` at line 34 shares the I/O context. `CLONE_CLEAR_SIGHAND` at line 37 resets all signal handlers to `SIG_DFL`, and `CLONE_INTO_CGROUP` at line 38 places the child directly into a specified cgroup.

One flag is deliberately inert: `CLONE_DETACHED` at line 25 is documented as "Unused, ignored." It survives in the header because it was part of the historical ABI, and `copy_process()` explicitly rejects it when combined with `CLONE_PIDFD` so that the bit can potentially be reused later. A reader who finds old material describing detached threads should treat it as obsolete; the 7.4 source is authoritative.

### 4.3.2 Valid combinations and the decision flowchart

The flags are not independent. `copy_process()` at `kernel/fork.c:2013` begins with a sequence of checks that reject impossible combinations before any allocation happens:

- `CLONE_NEWNS` together with `CLONE_FS` is invalid, because a task cannot both share a filesystem context and request a new mount namespace.
- `CLONE_NEWUSER` together with `CLONE_FS` is invalid for the same class of reason.
- `CLONE_THREAD` requires `CLONE_SIGHAND`: threads in a group must share signal handlers.
- `CLONE_SIGHAND` requires `CLONE_VM`: shared handlers imply a shared address space, since the handler code and the signal frame live there.
- `CLONE_PARENT` is refused when the caller is marked `SIGNAL_UNKILLABLE`, which protects the PID namespace's init process from acquiring a sibling.
- `CLONE_THREAD` is refused with `CLONE_NEWUSER` or `CLONE_NEWPID`, or when the caller's active PID namespace differs from the namespace its children would use, because a thread cannot be in a different PID namespace from its group.
- `CLONE_PIDFD` together with `CLONE_DETACHED` is refused.

These rules form a decision tree that is worth drawing explicitly. The flowchart below follows the order of checks in `copy_process()` and then shows the two branches that matter most: joining a thread group and creating a new one.

```mermaid
flowchart TD
    A["Creation request in kernel_clone_args"] --> B{"NewNS and FS both set?"}
    B -->|yes| ERR["Return -EINVAL"]
    B -->|no| C{"NewUser and FS both set?"}
    C -->|yes| ERR
    C -->|no| D{"CLONE_THREAD set?"}
    D -->|yes| E{"CLONE_SIGHAND set?"}
    E -->|no| ERR
    E -->|yes| F{"CLONE_VM set via SIGHAND rule?"}
    F -->|no| ERR
    F -->|yes| G{"NewUser, NewPID, or PID ns mismatch?"}
    G -->|yes| ERR
    G -->|no| H{"CLONE_PIDFD and CLONE_DETACHED?"}
    D -->|no| I{"CLONE_SIGHAND set?"}
    I -->|yes| J{"CLONE_VM set?"}
    J -->|no| ERR
    I -->|no| H
    H -->|yes| ERR
    H -->|no| K["Allocate task, copy or share resources"]
    K --> L{"CLONE_THREAD?"}
    L -->|yes| M["Join group: tgid = current tgid, group_leader = current group leader, exit_signal = -1"]
    L -->|no| N["New group: tgid = pid, group_leader = self, exit_signal from args"]
    M --> O["alloc_pid in chosen PID namespace; attach PIDTYPE_PID"]
    N --> P["alloc_pid; attach PIDTYPE_PID, TGID, PGID, SID"]
    O --> Q["wake_up_new_task"]
    P --> Q
```

The flowchart makes two points visible. First, the expensive work — allocation, PID lookup, hashtable insertion — happens only after the cheap validation. Second, `CLONE_THREAD` changes only a few fields: `tgid`, `group_leader`, `exit_signal`, and the parent used for reparenting. Almost everything else about thread creation is the *sharing* implied by `CLONE_VM | CLONE_SIGHAND | CLONE_FILES | CLONE_FS`, not a special thread code path. That is the architectural heart of the design.

## 4.4 Process and thread creation control flow

### 4.4.1 The syscall entry points

`fork()` is defined as `SYSCALL_DEFINE0(fork)` at `kernel/fork.c:2884`. It builds a `struct kernel_clone_args` with only `.exit_signal = SIGCHLD` and calls `kernel_clone()`. With no sharing flags at all, the child copies everything: a new address space built by copying the parent's page tables, a new file-descriptor table, a new filesystem context, and a new thread group. The empty flag set is what makes `fork()` the simplest creation primitive.

`vfork()` is `SYSCALL_DEFINE0(vfork)` at `kernel/fork.c:2900`. It sets `.flags = CLONE_VFORK | CLONE_VM` and `.exit_signal = SIGCHLD`. Sharing the address space avoids the cost of copying page tables, and the `CLONE_VFORK` handshake guarantees that the parent does not run until the child has either called `exec()` or exited, so the two cannot corrupt each other's stack and data. In `kernel_clone()`, the handshake is implemented with a local `struct completion` named `vfork`: the address is stored in the child's `vfork_done`, the parent calls `wait_for_vfork_done()`, and the child's `mm_release()` completes the wait when it drops the shared address space.

The distinction between a thread ID and a process ID is visible directly in the return value. `fork()` returns the child's `tgid`, which equals its `pid` because the child leads a new group. A threading library calling `clone()` with `CLONE_THREAD` receives the child's `pid`, a number that is meaningful to the kernel and to `/proc` but is not a process ID in the user-visible sense. User space obtains the group ID from `getpid()`, which reads `tgid`, and the thread ID from `gettid()`, which reads `pid`. Both are implemented through `task_pid_vnr()`-style helpers so that a process in a PID namespace sees numbers local to its own namespace. Keeping these two numbers separate is the reason `struct task_struct` has both `pid` and `tgid` fields and the reason `signal_struct` has a `pids[]` array rather than a single identifier.

The legacy `clone()` syscall is `SYSCALL_DEFINE5(clone, ...)` at `kernel/fork.c:2913`, with alternate argument orders selected by the `CONFIG_CLONE_BACKWARDS*` configuration symbols. It splits the incoming `clone_flags` into the low `CSIGNAL` bits, which become `exit_signal`, and the remaining bits, which become `flags`. The `newsp` argument becomes `stack`, `parent_tidptr` becomes both `parent_tid` and `pidfd`, `child_tidptr` becomes `child_tid`, and `tls` becomes the architecture's thread-local-storage base. Because the legacy interface stores the exit signal in the same word as the flags, a caller that wants a non-default exit signal must place it in the low byte.

`clone3()` is `SYSCALL_DEFINE2(clone3, ...)` at `kernel/fork.c:3085`. It takes a `struct clone_args` from user space, validates the structure size, copies the fields into a `struct kernel_clone_args` on the stack, and calls the same `kernel_clone()`. The important addition is `set_tid`, an array of requested PID values for nested PID namespaces. `clone3()` is the extensible interface; new creation features are added there rather than to the fixed legacy `clone()` argument list.

### 4.4.2 `kernel_clone()`: the common path

`kernel_clone()` is defined at `kernel/fork.c:2749`. It performs four jobs around the call to `copy_process()`.

First, it rejects a specific aliasing hazard: `CLONE_PIDFD` together with `CLONE_PARENT_SETTID` is invalid when both user pointers are the same address, because one location cannot receive both a PID and a file descriptor. Second, it decides which ptrace event to report — `PTRACE_EVENT_VFORK`, `PTRACE_EVENT_CLONE`, or `PTRACE_EVENT_FORK` — unless `CLONE_UNTRACED` is set or the caller is a kernel thread. Third, it calls `copy_process(NULL, trace, NUMA_NO_NODE, args)` and, on success, emits the `trace_sched_process_fork` tracepoint and computes the returned PID with `get_task_pid()` and `pid_vnr()`. That value is what `fork()` returns to the parent and what `CLONE_PARENT_SETTID` writes to user space.

Fourth, it handles the two post-creation actions. If `CLONE_VFORK` is present, it installs the completion handshake before waking the child. It then calls `wake_up_new_task()`, which places the task on a runqueue and makes it eligible to run. This is the exact point at which a newly created task becomes visible to the scheduler; before it, the child exists but cannot execute. The scheduler's decision about what to run next is outside this chapter, as described in [Chapter 5, Scheduling](05-scheduling.md). Finally, if this was a vfork, `kernel_clone()` waits for `wait_for_vfork_done()` to return, and then releases the temporary PID reference with `put_pid()`.

An important detail is that `kernel_clone()` returns the *virtual* PID — the number as seen in the caller's namespace — not the global number. A process inside a PID namespace sees its children numbered from that namespace; the same child has a different number in the initial namespace. This is why `pid_vnr()` rather than `pid_nr()` is used here.

### 4.4.3 `copy_process()`: building the task

`copy_process()` is defined at `kernel/fork.c:2013` and is the longest function in the creation path. It begins with the flag validation described in section 4.3.2, then collects any signals that arrived before the fork into a `struct multiprocess_signals` named `delayed`, so that signals directed at multiple processes are delivered consistently.

It then allocates the new task with `dup_task_struct()`, which copies the parent's `struct task_struct` and allocates a kernel stack. For a kernel thread, `set_kthread_struct()` installs the kernel-thread-specific state. The function checks `max_threads` before proceeding, initializes `vfork_done` to `NULL`, sets `set_child_tid` and `clear_child_tid` from the corresponding flags, and calls `copy_creds()` to establish credentials.

Next comes the sequence of `copy_*` helpers, each of which either duplicates or shares one resource:

- `copy_semundo()` handles `CLONE_SYSVSEM` by either sharing the semaphore undo list or starting a fresh one.
- `copy_files()` either shares the `files_struct` under `CLONE_FILES` or duplicates the descriptor table.
- `copy_fs()` either shares the `fs_struct` under `CLONE_FS` or duplicates the root and working directory.
- `copy_sighand()` either shares the `sighand_struct` under `CLONE_SIGHAND` or duplicates the handler table; `CLONE_CLEAR_SIGHAND` resets handlers to `SIG_DFL`.
- `copy_signal()` either shares the parent's `signal_struct` under `CLONE_THREAD` or allocates a fresh one.
- `copy_mm()` either shares the `mm_struct` under `CLONE_VM` or creates a new address space; this is the most expensive step of a plain `fork()`.
- `copy_namespaces()` creates or shares namespaces according to the `CLONE_NEW*` flags.
- `copy_io()` either shares the I/O context under `CLONE_IO` or duplicates it.
- `copy_thread()` performs the architecture-specific setup of the child's CPU context, including the TLS base when `CLONE_SETTLS` is set.

After that sequence, `alloc_pid()` is called on `p->nsproxy->pid_ns_for_children`. If `CLONE_PIDFD` is set, `pidfd_prepare()` creates the descriptor after the file table has been finalized, so the descriptor does not leak into a child with a copied table. The function then sets `p->pid = pid_nr(pid)` and makes the thread/group decision quoted earlier:

```c
if (clone_flags & CLONE_THREAD) {
    p->group_leader = current->group_leader;
    p->tgid = current->tgid;
} else {
    p->group_leader = p;
    p->tgid = p->pid;
}
```

The parent decision comes next, under `tasklist_lock`. `CLONE_PARENT` and `CLONE_THREAD` both make `real_parent` point at the caller's `real_parent`; a thread additionally gets `exit_signal = -1`, because a non-leader thread must not send `SIGCHLD` when it exits. Otherwise `real_parent` is the caller and `exit_signal` comes from `args->exit_signal`.

The final visibility step initializes the PID links with `init_task_pid_links()` and `init_task_pid()`. A group leader gets `PIDTYPE_TGID`, `PIDTYPE_PGID`, and `PIDTYPE_SID` attachments, is added to the parent's `children` list and the global `tasks` list, and is attached to all four PID types. If it is the child reaper of its namespace — `is_child_reaper(pid)` — it becomes `ns->child_reaper` and gains `SIGNAL_UNKILLABLE`. A non-leader instead increments `signal->nr_threads`, `signal->quick_threads`, and `signal->live`, bumps `sigcnt`, and is linked into `signal->thread_head`. Every task gets a `PIDTYPE_PID` attachment. This is the exact moment the task becomes discoverable by PID lookup, and it is why the code takes `tasklist_lock` and the sighand lock around it.

Failures at any earlier stage unwind through the `bad_fork_*` labels, which release the resources accumulated so far in reverse order. The existence of a label for each `copy_*` step is a compact statement of the dependency order: signal handlers depend on VM having been decided, namespaces depend on credentials, and the PID must be freed before the thread structure is released.

### 4.4.4 Sharing versus copying, summarized

A concrete example makes the model easier to hold. A threading library creating a sibling thread typically requests `CLONE_VM | CLONE_FS | CLONE_FILES | CLONE_SIGHAND | CLONE_THREAD | CLONE_SYSVSEM | CLONE_SETTLS | CLONE_PARENT_SETTID | CLONE_CHILD_CLEARTID` with an exit signal of zero. Reading that list through the flowchart: the address space, filesystem context, descriptor table, handler table, signal struct, and semaphore undo state are all shared; the TLS base is installed from the caller's value; both TID handshakes are requested; and `CLONE_THREAD` places the task in the caller's group with `exit_signal = -1`. Almost no data is copied beyond the task structure and kernel stack. A plain `fork()` requests none of those flags, so every one of those resources is duplicated and a new group is formed. The two calls run the same code with different bits set, which is the entire point of the design.

The practical difference between a process and a thread can be read off a single table of field outcomes. A plain `fork()` copies `mm`, `files`, `fs`, `sighand`, `signal`, and cgroup membership, and creates a new thread group. A typical `pthread_create()` call passes `CLONE_VM | CLONE_FS | CLONE_FILES | CLONE_SIGHAND | CLONE_THREAD | CLONE_SYSVSEM | CLONE_SETTLS | CLONE_PARENT_SETTID | CLONE_CHILD_CLEARTID`, which shares the address space, filesystem context, descriptor table, handler table, signal struct, and semaphore undo state, joins the caller's thread group, and arranges the TID handshakes. `vfork()` shares only the address space and blocks the parent. `clone()` can express any combination the validation rules permit.

The rule to remember is that `CLONE_THREAD` does not itself cause sharing. It causes group membership. Sharing comes from the other flags, and the validation rules force a thread to carry `CLONE_SIGHAND`, which forces `CLONE_VM`. The remaining shares — files, fs, semaphore undo — are choices that the threading library makes because threads are expected to share them, not requirements of the kernel's thread model.

### 4.4.5 Failure unwinding and the point of no return

The long list of `bad_fork_*` labels in `copy_process()` is not defensive decoration; it is a precise record of which resources have been acquired at each point. Reading it backwards gives a reliable inventory of the things a task can own. The earliest labels undo the RCU setup, then the scheduler and cgroup attachments, then the PID file descriptor, then the allocated PID, then the architecture-specific thread state, then the I/O context, namespaces, address space, signal struct, signal handlers, filesystem context, file table, credentials, and finally the duplicated task and stack. Each label calls the inverse of the helper named in the forward path: where `copy_mm()` took references, the corresponding unwind label releases them; where `alloc_pid()` allocated a number, `free_pid()` returns it.

The most interesting boundary is the one at `kernel/fork.c:2509`. The comment there reads "No more failure paths after this point." Before it, a failure can be reported to user space as an error from `fork()` or `clone()`, and the partially built task can be discarded. After it, the child is linked into the parent's `children` list and into the global PID hashtables, so it is visible to other CPUs and to user-space observers. A failure at that stage would leave a half-created task that could be found by PID lookup but never woken. The kernel therefore arranges for everything that can fail — allocation, capability checks, cgroup admission, fatal-signal checks — to happen before the lock is taken, and everything after it is a sequence of operations that cannot fail. The `tasklist_lock` write lock is what makes the transition atomic with respect to readers.

This design also explains the placement of `wake_up_new_task()`. It is called by `kernel_clone()`, not by `copy_process()`, because publication and execution are separate acts. The child is fully formed and visible before it can run; between those two moments it is in a state where a tracer or an observer through `/proc` can see it but no user instruction has executed. The ptrace event is reported after waking, and the vfork parent is released after the child has had the chance to run and release its address space. Keeping publication and wake-up separate is what makes those ordering guarantees expressible.

Another detail worth making explicit is the treatment of `CLONE_PARENT_SETTID`. The value written to user space is the child's virtual PID, obtained through `get_task_pid()` and `pid_vnr()`. The write happens in `kernel_clone()` before the child is woken, so by the time user space observes the returned TID, the child is already knowable by that number. The corresponding `CLONE_CHILD_SETTID` write happens inside the child during `copy_thread()` or early child setup, and `CLONE_CHILD_CLEARTID` arranges for `mm_release()` to clear the location and wake any futex waiter when the thread exits. Those two flags are the mechanism a threading library uses to implement `pthread_join()`: the waiter blocks on the user address, and the exiting thread clears it and wakes the waiter as part of `exit_mm()`.

## 4.5 PID allocation and PID namespaces

### 4.5.1 `alloc_pid()` and the IDR

`alloc_pid()` is defined at `kernel/pid.c:159`. It receives the namespace in which the child will live, an optional `set_tid` array, and `set_tid_size`. It first rejects a `set_tid_size` greater than `ns->level + 1`, because a request cannot name more namespaces than exist on the path to the initial one. **Since 7.4:** It allocates a `struct pid` from `ns->pid_cachep` with `kmem_cache_alloc()` (`kernel/pid.c:188`) and initializes the object before allocating any number: it takes a namespace reference with `get_pid_ns()`, sets the reference count, initializes the lock, the `tasks[]` hash heads, `wait_pidfd`, and the `inodes` list, and calls `pidfs_prepare_pid()` (`kernel/pid.c:192-200`).

The core of the function is a loop from `i = ns->level` down to zero. At each step it reads `tmp->pid_max` from the current namespace and allocates a number from `tmp->idr`, the IDR tree described in `Documentation/core-api/idr.rst`. When a specific TID is requested, `idr_alloc()` is called with an exact range and the function checks that the number is at least one and below `pid_max`; checkpoint-restore capability is also required. Independently of how the number is chosen, every allocation except PID 1 itself is rejected in a namespace whose `child_reaper` is not yet set (`kernel/pid.c:302`), which is why PID 1 must be created first in any PID namespace. When no TID is requested, `idr_alloc_cyclic()` allocates the next free number, with a lower bound of `RESERVED_PIDS` (300) once the cursor has passed that value, so that the early numbers remain available for namespace init processes. The result is stored in `pid->numbers[i].nr` together with `pid->numbers[i].ns`, and `tmp` moves to its parent namespace.

Before the numbers are published, each namespace's `pid_allocated` counter must still have its `PIDNS_ADDING` bit set; otherwise the namespace is being torn down and the allocation fails. Once all numbers are in place, `pidfs_add_pid()` (`kernel/pid.c:340`) registers the object with pidfs, and if that fails `free_pid()` releases the numbers. Earlier failures unwind with `idr_remove()` and `kmem_cache_free()` (`kernel/pid.c:350-356`), not `free_pid()`.

Two numeric views deserve emphasis. `pid_nr()` returns `numbers[0].nr`, the global number seen from the initial namespace. `pid_vnr()` returns the number seen from the current namespace, which is what `kernel_clone()` returns to user space. `task_pid_nr()` is a shortcut returning `tsk->pid`, and `task_tgid_nr()` returns the group's PID. A debugger that prints both the TID and the PID of a task is printing two different entries of the same `upid` array.

### 4.5.2 PID lifetime and attachment

A `struct pid` lives as long as any task, file descriptor, or kernel reference points at it. `get_pid()` increments `count`; `put_pid()` decrements it and frees when it reaches zero. `attach_pid()` and `detach_pid()` add and remove a task's `pid_links[type]` from the corresponding `pid->tasks[type]` hashtable, and must be called with `tasklist_lock` held. `find_pid_ns()` looks up a number in a specific namespace, `find_vpid()` looks up a number in the current namespace, and `find_get_pid()` performs a lookup with the reference count elevated. `change_pid()`, `exchange_tids()`, and `transfer_pid()` handle the rare cases where a task's PID attachment changes, notably during multithreaded `exec()`.

The `do_each_pid_task()` and `while_each_pid_task()` macros in `include/linux/pid.h` iterate every task attached to a PID. Because a PID can identify a task, a thread group, a process group, or a session, these macros are the bridge between the numeric identity that user space passes to `kill()` and the set of tasks that must receive the signal. The type argument selects which hashtable to walk. A signal sent to a process group reaches every task whose `PIDTYPE_PGID` attachment matches, and a signal sent to a thread reaches the single task attached under `PIDTYPE_PID`. This is also why the two macros exist in a nested form: a group-directed signal must reach every task of every leader in the group. The `do_each_pid_thread()` macro extends this further to every thread of each such task. The comment above the macros notes that both old and new leaders may be attached to the same PID during `de_thread()`, which is implemented in `fs/exec.c`; that detail is owned by [Chapter 9, Program execution](09-program-execution.md) and is mentioned here only to explain why the iteration macros tolerate a transient duplicate.

### 4.5.3 PID namespaces in creation and exit

A PID namespace forms a tree. `struct pid_namespace.parent` points upward, `level` records the depth, and `child_reaper` names the task that adopts orphans born in that namespace. When a task is created inside a namespace, `alloc_pid()` allocates one number per namespace from the innermost up to the initial one; the kernel therefore always knows the global identity of a task even when the task itself cannot see it. `is_child_reaper()` tests whether `numbers[pid->level].nr == 1`, and `copy_process()` uses that test to install the namespace's reaper and mark it unkillable.

When the init process of a PID namespace exits, `find_child_reaper()` in `kernel/exit.c` detects that the dying task is the namespace's `child_reaper`. If another live thread of that task exists, it becomes the new reaper; otherwise the function releases the pending dead tasks and calls `zap_pid_ns_processes()` from `kernel/pid_namespace.c` to kill every task in the namespace. This is how a container's PID namespace is torn down when its init process dies. The full namespace mechanism, including how namespaces are created and how they interact with user namespaces, is [Chapter 26, Namespaces and cgroups](26-namespaces-and-cgroups.md).

### 4.5.4 PID hashtables and lookup

The reason a `struct pid` carries an array of `hlist_head` objects is that the kernel needs to answer several different lookup questions quickly. Given a number and a namespace, `find_pid_ns()` follows the hash chain to the matching `struct pid`. Given a number in the current namespace, `find_vpid()` does the same after resolving the namespace from `current`. Given a `struct pid` and a type, `pid_task()` returns the single task attached to it; `get_pid_task()` does the same with the reference count elevated. Those four queries cover nearly all of the PID lookup code in the tree.

The hashtables are stored on the `struct pid`, not in a single global table, which is what makes the type dimension work. A process-group leader is attached under `PIDTYPE_PGID` to the same `struct pid` that identifies its process, and a session leader is attached under `PIDTYPE_SID`. A task that is both a group leader and a session leader therefore appears in three lists. `attach_pid()` adds the `pid_links[type]` node; `detach_pid()` removes it. During `de_thread()`, a transient state exists in which both the old and new leaders are attached to the same PID, which is why the iteration macros at `include/linux/pid.h` tolerate a temporary duplicate. That case is owned by [Chapter 9, Program execution](09-program-execution.md).

The lifetime rules are deliberately conservative. A lookup that returns a bare pointer must be performed under `tasklist_lock` or `rcu_read_lock()`. A lookup that needs to keep the object after the lock is dropped must use `find_get_pid()` or `get_pid_task()`. Forgetting to take a reference is a classic source of use-after-free bugs; taking one too many is a slower leak that keeps a PID slot and a task alive. The symmetry with `get_pid()` and `put_pid()` in `include/linux/pid.h` is exact, and the comment at the top of that file explains why a `struct pid` reference is preferable to a `struct task_struct` reference when all that is needed is a stable identity.

## 4.6 Kernel threads

### 4.6.1 `kernel_thread()` and `user_mode_thread()`

`kernel_thread()` is defined at `kernel/fork.c:2852`. It builds a `struct kernel_clone_args` whose flags are the caller's flags plus `CLONE_VM` and `CLONE_UNTRACED`, with the `CSIGNAL` bits removed into `exit_signal`, and sets `.kthread = 1`, `.fn`, `.fn_arg`, and `.name`. Adding `CLONE_VM` means a kernel thread shares the address space of the task that created it; in practice kernel threads have `mm == NULL` and borrow an `active_mm` when they run, so no user address space is duplicated. `CLONE_UNTRACED` prevents ptrace from forcing tracing onto kernel threads. The `kthread` bit causes `copy_process()` to call `set_kthread_struct()` and to mark the new task with `PF_KTHREAD`.

`user_mode_thread()` at `kernel/fork.c:2870` is almost identical but leaves `.kthread` clear and sets `.umh = 1`, so `copy_fs()` applies the `COPY_FS_UMH` rules. It serves user-mode helpers that must run kernel code first and then transition into user mode; PID 1 is no longer created this way. The boot chapter describes how `rest_init()` uses `kernel_clone()` to create `kernel_init()` and `kernel_thread()` to create `kthreadd()`; this chapter owns what those calls create, while [Chapter 3, Boot and initialization](03-boot-and-initialization.md) owns their place in the initialization sequence.

### 4.6.2 `kthreadd` and the kthread API

`kthreadd()` is defined at `kernel/kthread.c:786` and runs as PID 2. It clears its signal mask with `ignore_signals()`, sets `PF_NOFREEZE`, restricts itself to housekeeping CPUs, and enters a loop that sleeps on `kthread_create_list` until a creation request appears. Each request is handled by `create_kthread()` at `kernel/kthread.c:451`, which calls `kernel_thread()` with `CLONE_FS | CLONE_FILES | SIGCHLD` and the `kthread` function. Routing all dynamic kernel-thread creation through one daemon means that thread creation is serialized, that all kernel threads inherit a clean context, and that the creation list can be drained safely during shutdown.

The public API is in `include/linux/kthread.h`. `kthread_create_on_node()` creates a thread on a specified NUMA node; the `kthread_create()` macro calls it with `NUMA_NO_NODE`. `kthread_run()` is a wrapper that creates and wakes the thread in one step. `kthread_bind()` and `kthread_bind_mask()` pin a thread to a CPU, `kthread_park()` and `kthread_unpark()` stop and restart it cooperatively, and `kthread_stop()` sets the stop condition and waits. A thread's body checks `kthread_should_stop()` to learn that it should terminate. `kthread_use_mm()` and `kthread_unuse_mm()` let a kernel thread temporarily borrow a user address space, which is how certain I/O paths access user buffers.

Kernel threads differ from user threads in three ways that matter here: they have no `mm` of their own, they ignore signals by default, and they are marked `PF_KTHREAD` so that the rest of the kernel can treat them specially — for example, they are not frozen by userspace-facing freezes. Their `struct task_struct` is otherwise created by exactly the same code as a user task, which is the clearest demonstration that the process/thread unification is real rather than notational.

## 4.7 Exit and reaping

### 4.7.1 `do_exit()`

`do_exit()` is defined at `kernel/exit.c:900` and is marked `__noreturn`. A task reaches it by returning from its main function, by calling `exit()`, or by a fatal signal that cannot be handled. The first phase is about stopping cleanly: `synchronize_group_exit()` records the group exit code, the `PTRACE_EVENT_EXIT` event is reported, `exit_signals()` sets `PF_EXITING`, and `io_uring_files_cancel()` and `seccomp_filter_release()` tear down subsystems that may hold references to the task.

The second phase tears down resources. `atomic_dec_and_test(&tsk->signal->live)` computes `group_dead`; if this was the last thread of the group, timers are cancelled, high-water memory statistics are recorded, and — for global init — the kernel panics with `panic("Attempted to kill init!")`. The task then calls, in order, `exit_mm()`, `exit_sem()`, `exit_shm()`, `exit_files()`, `exit_fs()`, `exit_nsproxy_namespaces()`, `exit_task_work()`, `exit_thread()`, `cgroup_task_exit()`, and `exit_tasks_rcu_start()`. Each of these releases one of the resources that `copy_process()` either copied or shared. When `group_dead` is true, the controlling terminal is disassociated and accounting is finalized.

The third phase is notification. `exit_notify()` is called with `group_dead`; it reparents children, sets the exit state, signals the parent, and decides whether the task can be autoreaped. The final phase runs with preemption disabled: `exit_rcu()` and `exit_tasks_rcu_finish()` end the task's RCU read-side critical sections, lockdep forgets the task, and `do_task_dead()` switches away from it forever. The syscall layer never regains control.

### 4.7.2 `exit_notify()`, reparenting, and subreapers

`exit_notify()` is defined at `kernel/exit.c:742`. It takes `tasklist_lock` and calls `forget_original_parent()` first, so that no child is left pointing at a dying parent. `forget_original_parent()` at `kernel/exit.c:703` performs three steps: it calls `exit_ptrace()` to detach tracees, calls `find_child_reaper()` to handle the PID-namespace init case, and calls `find_new_reaper()` to choose a new parent for the remaining children. The comment above `find_new_reaper()` at `kernel/exit.c:641` states the preference order explicitly: another live thread in the same group, then the nearest ancestor that set `PR_SET_CHILD_SUBREAPER`, then PID 1 in the namespace. The `has_child_subreaper` flag copied in `copy_process()` is what makes the second search cheap. Each child's `real_parent` and `parent` are rewritten to the reaper, `pdeath_signal` is delivered if set, and the children list is spliced into the reaper's list.

With children reparented, `exit_notify()` sets `tsk->exit_state = EXIT_ZOMBIE`. It then decides whether to notify the parent. For a traced task or a group leader, `do_notify_parent()` sends `exit_signal` and returns whether the parent can be ignored; for a non-leader thread there is no parent notification, so `autoreap` is true and `do_notify_pidfd()` is called instead. If `autoreap` is true, the state is changed to `EXIT_DEAD` and the task is added to a local `dead` list. After releasing `tasklist_lock`, `exit_notify()` walks that list and calls `release_task()` on each entry.

The distinction between `EXIT_ZOMBIE`, defined at `include/linux/sched.h:114`, and `EXIT_DEAD`, defined at `include/linux/sched.h:113`, is therefore a distinction between "waiting for someone to observe me" and "nobody needs to observe me." A group leader that exits while the parent still cares remains a zombie. A non-leader thread is autoreaped at once, because its own death is not a parent-visible event; the group leader's death conveys the process's status.

### 4.7.3 `release_task()` and the final free

`release_task()` is defined at `kernel/exit.c:243`. It begins by decrementing the `UCOUNT_RLIMIT_NPROC` usage count, calls `pidfs_exit()` and `cgroup_task_release()`, and takes `tasklist_lock`. It calls `__exit_signal()` to detach the task's signal and PID attachments, accumulating the PIDs to free in a `struct release_task_post` object. It then handles a subtle case: if the task was the last non-leader thread of a group whose leader is already a zombie, `release_task()` may notify the leader's parent and set the leader to `EXIT_DEAD`, in which case a `goto repeat` releases the leader too.

After unlocking, it flushes the PID from procfs with `proc_flush_pid()`, calls `free_pids()` to release the `struct pid` references, calls `release_thread()` for architecture cleanup, flushes the task's private and shared pending signal queues, and finally calls `put_task_struct_rcu_user()`. That last call is what eventually frees the `struct task_struct` and kernel stack, after any RCU-protected readers have finished. The order matters: the PIDs must outlive the hashtable removal, and the task must outlive the signal-queue access, so the reverse of the creation order is observed once again.

### 4.7.4 Reaping from user space

A parent reaps a child with `wait4()` or `waitid()`. `wait4()` at `kernel/exit.c:1910` is `SYSCALL_DEFINE4(wait4, ...)`, and `waitid()` at `kernel/exit.c:1818` is `SYSCALL_DEFINE5(waitid, ...)`; `waitpid()` is a libc-level wrapper over `wait4()`, with a compatibility `sys_waitpid()` entry point at `kernel/exit.c:1929`. Both converge on `do_wait()` at `kernel/exit.c:1715`, which scans the parent's children and ptraced tasks. `wait_consider_task()` at `kernel/exit.c:1458` decides whether a given child matches the request; `wait_task_zombie()` at `kernel/exit.c:1178` collects the exit status, updates the parent's cumulative resource counters, and calls `release_task()` to complete the reaping. For in-kernel callers, `kernel_waitid()` at `kernel/exit.c:1800` and `kernel_wait()` at `kernel/exit.c:1894` offer the same service.

A parent that ignores `SIGCHLD` or sets `SA_NOCLDWAIT` causes `do_notify_parent()` to return true, which is what makes `exit_notify()` autoreap the child. A parent that never waits leaves zombies visible in `/proc`, consuming a small amount of memory and a PID slot until the parent itself exits and the children are reparented to a subreaper or to PID 1. That is the mechanism behind the familiar "zombie process" symptom, and it is worth stating plainly: a zombie is not a running process; it is a `struct task_struct` kept alive solely because a parent has not yet collected its status.

The exit path can also be drawn as a sequence, which helps place the reaping step relative to resource teardown.

```mermaid
flowchart TD
    A["Task calls do_exit or takes fatal signal"] --> B["synchronize_group_exit, PF_EXITING"]
    B --> C["atomic_dec_and_test on signal.live -> group_dead"]
    C --> D["exit_mm, exit_files, exit_fs, exit_thread, cgroup_task_exit"]
    D --> E["exit_notify"]
    E --> F["forget_original_parent: find_child_reaper / find_new_reaper"]
    F --> G["exit_state = EXIT_ZOMBIE"]
    G --> H{"Parent notification needed?"}
    H -->|yes| I["do_notify_parent; remain zombie until wait"]
    H -->|no| J["autoreap: exit_state = EXIT_DEAD"]
    I --> K["wait4 / waitid -> do_wait -> wait_task_zombie"]
    K --> L["release_task"]
    J --> L
    L --> M["free_pids, put_task_struct_rcu_user, do_task_dead"]
```

### 4.7.5 Task states and what `/proc` reports

The state constants that a task can carry are defined in `include/linux/sched.h` alongside the exit constants. `TASK_RUNNING`, `TASK_INTERRUPTIBLE`, `TASK_UNINTERRUPTIBLE`, `TASK_STOPPED`, and `TASK_TRACED` describe a task that still has work to do; `EXIT_ZOMBIE` and `EXIT_DEAD` describe a task that has finished. `TASK_REPORT` is a mask used when reporting state to user space, so that internal states are not exposed verbatim. The `set_current_state()` helper writes `__state` with the memory ordering that wakeup paths expect. A task that has entered `do_exit()` sets `PF_EXITING` early, which is how the rest of the kernel learns that sending it more work is pointless.

The distinction between a sleeping task and a zombie is worth repeating in source terms. A sleeping task is still on a wait queue, still referenced by whatever event will wake it, and still has its full set of resources. A zombie has already run `exit_mm()`, `exit_files()`, and `exit_fs()`; it retains a task structure, a PID entry, and an exit code. It is not on a runqueue and cannot be woken. `wake_up_process()` on a zombie is harmless but futile. The only operation that changes a zombie's condition is a wait that matches it, which calls `release_task()` and frees the last of its identity.

This explains a practical observation: `ps` shows a zombie consuming no CPU and no memory beyond a few kilobytes, but it still occupies a PID number. If a parent creates children indefinitely without waiting, the system eventually reaches `pid_max` and `alloc_pid()` begins returning `-EAGAIN`. The fix is not to kill the zombies — they are already dead — but to reap them or to fix the parent. A parent that exits releases its children to a subreaper or to PID 1, which is why zombies normally disappear when their parent dies. The reparenting path in `forget_original_parent()` is therefore also a garbage-collection path for abandoned exit statuses.

The final free is deliberately deferred. `put_task_struct_rcu_user()` does not immediately call the slab destructor; it uses an RCU callback so that any reader holding an RCU-protected reference to the task can finish. This is the same pattern used throughout the kernel for objects reachable through lockless lookups. It is the last reason why a task can appear to linger after `release_task()` returns, and it is why the vfork handshake takes an extra reference to the child with `get_task_struct()` before waking it: the parent must keep the task alive while it waits, because the child might exit and be reaped before the parent resumes.

## 4.8 Interactions with other subsystems

The creation and exit paths are a crossroads: nearly every subsystem has a hook in `copy_process()` or `do_exit()`. This chapter names those hooks but leaves their mechanisms to their owning chapters.

- [Chapter 1, Architecture overview](01-architecture-overview.md) supplies the source-tree vocabulary and the rule that the source tree defines capability while the defconfig defines only the default build.
- [Chapter 3, Boot and initialization](03-boot-and-initialization.md) supplies the boot context: `init_task`, the creation of PID 1 and PID 2, and the point at which `kthreadd` becomes available.
- [Chapter 5, Scheduling](05-scheduling.md) owns what `wake_up_new_task()` does after this chapter hands the child over, and the meaning of the scheduler-specific fields in `task_struct`.
- [Chapter 6, System calls and entry](06-system-calls-and-entry.md) owns the transition from user mode to `SYSCALL_DEFINE0(fork)` and the legacy `clone()` argument handling.
- [Chapter 7, Signals](07-signals.md) owns `shared_pending`, `do_notify_parent()`, `sigaltstack`, and the semantics of `exit_signal` and `pdeath_signal`.
- [Chapter 8, Interprocess communication](08-interprocess-communication.md) owns the SysV semaphore undo semantics shared under `CLONE_SYSVSEM`.
- [Chapter 9, Program execution](09-program-execution.md) owns `begin_new_exec()`, `de_thread()`, and the reason a multithreaded process must kill its other threads before exec.
- [Chapter 12, Synchronization](12-synchronization.md) owns the `struct completion` and `wait_queue_head_t` primitives used by the vfork handshake and `wait_chldexit`.
- [Chapter 15, Process address space](15-process-address-space.md) owns the page-table copying behind `copy_mm()` and the address-space release behind `exit_mm()`.
- [Chapter 26, Namespaces and cgroups](26-namespaces-and-cgroups.md) owns the internals of `copy_namespaces()`, `cgroup_can_fork()`, and PID-namespace teardown.

The canonical names introduced here are reused rather than redefined. When a later chapter says `copy_process()`, it means the function at `kernel/fork.c:2013`. When it says `alloc_pid()`, it means the function at `kernel/pid.c:159`. When it says "thread group," it means the set of tasks sharing a `signal_struct` and a `tgid`. When it says "reaping," it means the `release_task()` call that follows a successful `wait_task_zombie()`. Later chapters link back to this chapter for those definitions and do not repeat them.

## 4.9 Then and now

> **Then and now:** Descriptions written for the 2.6 era often stored a numeric `pid_t` in each task and found processes through a single global PID hash, then held a reference to the `struct task_struct` whenever a kernel object needed to name a process; a `CLONE_DETACHED` flag was also described as a live feature. Linux 7.4 instead uses reference-counted `struct pid` objects allocated from a slab cache with numbers managed by an IDR per PID namespace, records one `struct upid` per namespace level, and treats `CLONE_DETACHED` as unused and ignored. The `thread_info` structure also moved into `task_struct` on x86-64 rather than living at the bottom of the kernel stack. The old material is useful only for understanding why the current names exist; the 7.4 source is the authority for how creation and exit actually work.

## 4.10 Since 7.4

> **Since 7.4:** In 7.4, `struct pid` carries pidfs state — an inode number, a hash-table node, a stashed dentry, and attributes — and `CLONE_PIDFD` through `clone3()` is the supported way for user space to hold a stable reference to a task or thread. The 7.4 clone3 flag set also includes `CLONE_AUTOREAP`, `CLONE_NNP`, `CLONE_PIDFD_AUTOKILL`, and `CLONE_EMPTY_MNTNS`, extending how creation, reaping, and pidfd lifetime are controlled. Pidfs and pidfd semantics continue to evolve beyond this baseline; readers building against a newer kernel should re-check `include/linux/pid.h`, `kernel/pid.c`, and `kernel/fork.c` for the current implementation.

## 4.11 Configuration labels

The config-dependent features mentioned in this chapter are labeled below with their exact symbols and their state in the reference build defined by `arch/x86/configs/x86_64_defconfig`.

- The embedded `thread_info` uses `CONFIG_THREAD_INFO_IN_TASK`, which is defined at `init/Kconfig:14` and selected by `arch/x86/Kconfig:322` for x86-64; it is therefore enabled in the reference build.
- PID namespaces use `CONFIG_PID_NS`, which is absent as an explicit line from `arch/x86/configs/x86_64_defconfig` but defaults to `y` in `init/Kconfig` under `CONFIG_NAMESPACES` (itself `default !EXPERT`), so it is enabled in the reference build. `CONFIG_USER_NS` is a separate option that defaults to `n` and is not set.
- SysV IPC used by `CLONE_SYSVSEM` uses `CONFIG_SYSVIPC`, which is `=y` in the reference build. POSIX interval timers use `CONFIG_POSIX_TIMERS`, which is absent as an explicit line from `arch/x86/configs/x86_64_defconfig` but defaults to `y` in `init/Kconfig`, so it is enabled in the reference build and its fields in `struct signal_struct` are present.
- Futex state initialized during fork uses `CONFIG_FUTEX`, which is absent as an explicit line from `arch/x86/configs/x86_64_defconfig` but defaults to `y` in `init/Kconfig`, so it is enabled in the reference build.
- Cgroup hooks in `copy_process()` and `do_exit()` use `CONFIG_CGROUPS`, which is `=y` in the reference build.
- The `io_uring_files_cancel()` teardown call in `do_exit()` belongs to io_uring, which is gated by `CONFIG_IO_URING`: absent as an explicit line from `arch/x86/configs/x86_64_defconfig` but `default y` in `init/Kconfig`, so it is enabled in the reference build. `CONFIG_SECCOMP` and `CONFIG_SECCOMP_FILTER` are both `def_bool y` in `arch/Kconfig`. The seccomp teardown call is therefore compiled in on x86-64, where `arch/x86/Kconfig:207` selects `HAVE_ARCH_SECCOMP_FILTER` (which selects `HAVE_ARCH_SECCOMP`), and the `NET` dependency is satisfied in the reference build, so both options are enabled.
- SMP state in `struct thread_info`, including its `cpu` field, uses `CONFIG_SMP`, which is `=y` in the reference build. The preemption model is `CONFIG_PREEMPT_VOLUNTARY=y`; `CONFIG_PREEMPT_RT` is absent from the defconfig and not set.
- Process accounting fields in `struct pid_namespace` use `CONFIG_BSD_PROCESS_ACCT`, which is `=y` in the reference build.
- The extended `clone3()` interface and the `set_tid` array are always compiled in; no separate `CONFIG_*` symbol gates them. The `CONFIG_CLONE_BACKWARDS*` symbols select the legacy `clone()` argument order on other architectures and do not apply to x86-64.

As in earlier chapters, the source tree defines capability while the defconfig defines only the default build. A feature absent from the defconfig may still be part of the kernel and may be enabled in a different configuration; the labels above describe the reference build, not the limits of the code.

## 4.12 Further reading

The official documentation in the source tree provides more detail on the topics introduced here:

- `Documentation/process/2.Process.rst` — the basic model of processes, threads, sessions, and process groups.
- `Documentation/core-api/idr.rst` — the IDR allocator used by `alloc_pid()`.
- `Documentation/scheduler/completion.rst` — the completion primitive used by the vfork handshake.
- `Documentation/core-api/kernel-api.rst` — kernel API conventions, including the kthread helpers.
- `Documentation/core-api/workqueue.rst` — the workqueue infrastructure built on kernel threads.
- `Documentation/scheduler/sched-arch.rst` — the scheduler interface called through `wake_up_new_task()`.
- `Documentation/admin-guide/cgroup-v2.rst` — the cgroup hierarchy consulted by `cgroup_can_fork()`.

The corresponding source files are `kernel/fork.c` for creation, `kernel/pid.c` and `include/linux/pid.h` for PID allocation and lifetime, `kernel/exit.c` for exit and reaping, `kernel/kthread.c` and `include/linux/kthread.h` for kernel threads, and the three structure definitions in `include/linux/sched.h`, `include/linux/sched/signal.h`, and `arch/x86/include/asm/thread_info.h`. Reading those files alongside this chapter should make the entire path from a creation request to a reaped task traceable without guesswork. When a later chapter mentions a point in that path, the place to locate it is the call site in `kernel_clone()`, `copy_process()`, `alloc_pid()`, or `do_exit()`, and the place to understand why it is there is the dependency order described in sections 4.4 through 4.7.
